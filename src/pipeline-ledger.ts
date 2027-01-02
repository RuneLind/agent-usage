// The shipping-pipeline LEDGER: what the marker events of src/pipeline-markers.ts
// mean once they are put next to each other.
//
// The extractor records atomic, order-independent facts ("this entry contains
// this marker"). Everything relational is deliberately deferred to here: which
// gate belongs to which merge, whether a gate is ABSENT, campaign vs ad-hoc,
// composed-but-never-merged, reviewed vs launched-and-crashed. This module is
// the one place those rules live, and it is PURE — it takes rows and returns a
// ledger, so the association rule can be tested against fixtures without a
// database, a filesystem or a clock.
//
// WHY NOT A SQL VIEW. The plan asked for views. Two of the three rules are
// views and live in `SCHEMA` (`pipeline_merge_event`, `pipeline_gate_event` —
// the merge-ok join and the noise defense). The third is not expressible: the
// gate association is a GLOBAL nearest-first assignment with a direction-weighted
// cost, in which each gate event is consumed by at most one merge and each merge
// takes at most one gate per kind. A correlated subquery cannot express
// consumption, and a per-merge "nearest gate" without it swaps the gates of two
// merges 90 seconds apart — measured on a real session, see
// `PIPELINE_ASSOC_MEASURED` case (2). So the SQL half selects the rows and this
// half assigns them.

// The ONE import, and it does not cost the purity above: `stripWorktree` is a
// string function. It is imported rather than respelled because a repo key and a
// project key must fold worktree copies onto their checkout the SAME way, and
// two regexes agreeing is a coincidence rather than a contract.
import { formerRepoKeyer, type FormerRepos } from "./former-repos";
import { stripWorktree } from "./project";

/**
 * THE ASSOCIATION WINDOW, in seconds, calibrated 2026-08-07 against the
 * production corpus over 2026-07-30 → 2026-08-07: 91 deduplicated merges in 43
 * sessions carrying 89 before-the-merge and 21 after-the-merge gate events.
 *
 * Both the size and the direction weighting below are measured, not chosen:
 *
 * (1) SIZE — the per-merge gate classification is FLAT from 600 s to 3600 s
 *     (38 merges with a review floor, 41 with a split check, at every W in
 *     between). It is still climbing below 600 s (34/34 at 300 s) and does not
 *     move again until 7200 s. The reason is a bimodal gap: the furthest gate
 *     that changes a merge's classification sits at 452 s, and the next
 *     candidate on either side is at 3775 s. 1200 s is the middle of that empty
 *     band on a log scale, so it is the setting least sensitive to the corpus
 *     growing in either direction.
 *
 * (2) DIRECTION — the mandated shape is "state the gate, then merge", and the
 *     corpus agrees: 81% of gate events PRECEDE their nearest merge. But the
 *     closing summary restates them AFTER the merge tool call in the other 19%,
 *     so the window has to be two-directional, and an after-the-merge gate is
 *     structurally FURTHER from its own merge (median 157 s) than a before-the-
 *     merge one (median 27 s). Two real sessions pin the weight from both sides:
 *       * session f04e659e merged muninn#408 and mimir#1 53 s apart, with each
 *         merge's gate stated in the gap. Unweighted |Δ| gives the "session's
 *         2nd PR" line to #408 (+21 s) instead of mimir#1 (−31 s) and the two
 *         merges end up with each other's gates. Correct only if k > 1.41.
 *       * session efb4704d states #405's closing review floor 53 s after that
 *         merge and 649 s before the next one; a strict before-the-merge
 *         preference gives it to the wrong merge. Correct only if k < 12.2.
 *     k = 2 sits inside (1.41, 12.2) and reads as one sentence: a gate stated
 *     after the merge counts as twice as far away as one stated before it.
 *
 * The penalty applies to the WINDOW as well as to the ranking, so the effective
 * after-the-merge window is `PIPELINE_ASSOC_WINDOW_SEC / PIPELINE_AFTER_PENALTY`
 * = 600 s. Nothing is lost by that: the furthest after-the-merge gate that
 * changes a classification is at 230 s.
 */
export const PIPELINE_ASSOC_WINDOW_SEC = 1200;

/** See `PIPELINE_ASSOC_WINDOW_SEC` (2) — the direction weight, measured. */
export const PIPELINE_AFTER_PENALTY = 2;

/**
 * The corpus the two constants above were calibrated on, so a re-measurement has
 * one date to compare against — the same convention as
 * `PIPELINE_CORPUS_MEASURED` in the extractor.
 *
 * Three further facts measured in the same pass, each of which decided a rule
 * in this file rather than a number:
 *
 * - A gate event NEVER shares a transcript entry with a merge event: 0 of 2,918
 *   rows. The plan's "prefer the same assistant turn" tie-break is therefore
 *   inoperable on the stored columns (the CLI writes one entry per content
 *   block, and `pipeline_event` carries no message id) — and unnecessary, since
 *   same-turn events are seconds apart and already win on distance.
 * - The session-id fallback the plan held in reserve is NOT needed. Of the 623
 *   in-window events that have a `message_text` row for the same uuid, 0 carry a
 *   divergent session id; and of the 53 merges with no in-session review-floor
 *   gate, exactly 1 has a same-host gate in another session within the window —
 *   a different project 989 s away, i.e. a coincidence the fallback would turn
 *   into a false "covered". Session id stays the join key.
 * - 216 review launches in the window resolve to 213 `agent_links` rows and 204
 *   `review_run` verdicts. The 12 launches with no verdict are the
 *   "launched, no verdict" state below; orphan verdicts (a run with no linkable
 *   launch) are 0 today, and are still handled, because that is the direction in
 *   which losing a review would understate the alarm.
 */
export const PIPELINE_ASSOC_MEASURED = "2026-08-07";

/**
 * The skill span that means "this session is running a campaign", used as the
 * FALLBACK for `mode` when no `gate-campaign` line was associated. The marker is
 * primary because a skill span closes at the next real user turn while a
 * campaign runs for hours — so the span proves a campaign started and says
 * nothing about how far it reached.
 */
export const CAMPAIGN_SKILL = "fable-orchestrate";

/**
 * THE TYPED-REVIEW WINDOW, in seconds — how long before a merge a typed
 * `/code-review` still counts as that merge's review. Before the merge ONLY: a
 * review typed after a merge reviewed the next thing, not the one that landed.
 *
 * A separate constant from `PIPELINE_ASSOC_WINDOW_SEC`, because the two measure
 * different objects. A gate is a LINE stated next to the merge (median 27 s
 * before it). A typed `/code-review` is an agent RUN: the user types it, it
 * takes minutes, its findings are then applied, and only then does the merge
 * happen. Measured over the whole local corpus — 43 typed invocations, 42 with a
 * later merge in the same session — the six current-era ones sit 720, 911, 933,
 * 948, 1216 and 2291 s before their merge, so the gate's 1200 s window drops two
 * of them (claude-usage #50 and #49, both merges that WERE reviewed).
 *
 * SIZE, measured the same way the gate window was: over 2026-07-30 → 2026-08-07
 * the number of merges that get a typed review is 5 at 1200 s, 6 at 1800 s, and
 * then FLAT at 7 from 2400 s all the way to 5400 s. The whole-corpus deltas say
 * where the next move is: 2836, 3335, 3505 and 3573 s, and then a jump to 5483 s
 * and beyond — a review typed one day and the PR merged the next, which is not
 * the same review. 3600 s sits inside the plateau and below that jump, and reads
 * as one sentence: a review typed within the hour before a merge is that merge's
 * review.
 *
 * Association is still per merge and consuming, so a wider window cannot spread
 * one typed review across a session — it can only reach further back for the one
 * merge that has no nearer candidate.
 *
 * Since markers v22 the window holds only runs whose arguments named no PR, and
 * since v37 no run with a target block. A run naming a PR is placed on that PR's
 * row (`codeReviewArgsTarget`).
 */
export const PIPELINE_REVIEW_TYPED_WINDOW_SEC = 3600;

/**
 * How far FORWARD from a review launch the merge of the PR it names may lie
 * (markers v16, round-11 R11-2), in any session, its own included — the reach
 * is `[launch, launch + this]`, so a launch never reaches a merge that happened
 * before it. A review before a handoff and a merge after it is the
 * PR-per-session shape; the window's longest real gap is meadow-api #3508,
 * reviewed 2026-09-17 → 09-22 and composed 09-24. Fourteen days, the ledger's
 * default report window: further on is a PR number reused by a repo's next
 * life, which the repo check alone cannot tell apart.
 */
export const PIPELINE_REVIEW_CROSS_SESSION_DAYS = 14;

/**
 * How long an OPEN head stays usable after GitHub last answered OPEN for it
 * (`PrHeadRef.seenAt`; round 15, fix round 1). The mini re-asks an open PR at
 * most `HEAD_ASK_BACKOFF_MAX_MS` (24 h) apart and the laptop exports hourly, so
 * seven days covers a laptop left off for a week; an older head may be a PR
 * since closed. The export drops a failed repo's open list past the same age.
 */
export const PIPELINE_OPEN_HEAD_MAX_AGE_DAYS = 7;

/**
 * How far a typed `/code-review`'s `review-fork` event may follow the typed
 * command and still be its fork (fix round 1). The CLI writes the
 * `<forked-skill-launch>` entry 4 ms after the command in session 30e3ee02;
 * a minute leaves room for a slow write and none for a second command.
 */
export const REVIEW_FORK_LINK_SEC = 60;

/**
 * How far back the ledger looks when no window is given — shared by
 * `report --pipeline` and `GET /api/pipeline` so the CLI and the API cannot
 * default to two different reports.
 *
 * 14 days rather than "everything": the ledger audits the CURRENT pipeline,
 * whose gate phrases were standardized in the round-5 fixes, and a report
 * reaching further back would measure the extractor against sessions that
 * predate the rules it looks for.
 */
export const PIPELINE_DEFAULT_DAYS = 14;

/**
 * The furthest back a `?days=` may reach, and why it is not a year.
 *
 * The ledger scores sessions against the gate phrases the round-5 fixes
 * standardized. Reaching further back does not measure compliance, it measures
 * how many sessions predate the rules: `?days=365` on the production corpus
 * reported 666 "silently unreviewed" merges, essentially all of them from before
 * any of these phrases were mandated. 90 days is a quarter — long enough for any
 * real audit question, short enough that the number stays about the current
 * pipeline. A window that still reaches past `PIPELINE_RULES_STANDARDIZED`
 * carries `preStandardization` in the payload rather than being refused.
 */
export const PIPELINE_MAX_DAYS = 90;

/**
 * When the gate phrases this ledger looks for became the mandated ones. Merges
 * before it are scored against rules that did not exist when they happened, so
 * every surface that can reach past it says so.
 *
 * AN INSTANT, not a date, and the timezone is the point: the rules were written
 * on 2026-07-30 in Europe/Oslo (UTC+2 in July), while every timestamp compared
 * against this is UTC. As a bare `2026-07-30` it drew the line two hours late
 * and scored the sessions of that Oslo evening — 22:00 to 24:00 local — against
 * rules that were in force when they ran. `Z`-normalized ISO strings compare
 * lexicographically, which is how every caller uses it.
 */
export const PIPELINE_RULES_STANDARDIZED = "2026-07-29T22:00:00.000Z";

/** ...and the local date it is the start of, for the surfaces that SAY it. */
export const PIPELINE_RULES_STANDARDIZED_DATE = "2026-07-30";

/**
 * When the COMPRESSED CAMPAIGN LINE ("campaign gate PR N/M: reviewed by …;
 * split check: …") became the mandated shape — claude-skills b1f080f, the same
 * commit `PIPELINE_MARKERS_SOURCE` pins.
 *
 * Later than `PIPELINE_RULES_STANDARDIZED`, and the two are different events: the
 * review-floor and split-check phrasings were standardized on 2026-07-30, the
 * campaign line a week after. Campaigns before this wrote "**Pre-merge gate**"
 * and "Landing gate:", so the anchor this ledger looks for scores 1 row EVER
 * (itself a false positive) and the closing gate 0. That is not 0% compliance,
 * it is NO DATA, and every surface that counts campaign gates has to say which
 * one it means — see `CampaignCard.preStandardPhrase`. Widening the anchor to
 * the historical wordings is deliberately NOT the fix: the phrase contract is
 * versioned, and a marker that matches every shape a gate line has ever had
 * cannot tell a compliant campaign from a narrated one.
 *
 * An INSTANT for the same reason as `PIPELINE_RULES_STANDARDIZED`: Europe/Oslo
 * midnight on 2026-08-07 is 22:00Z on the 6th, and the bare date compared
 * against UTC timestamps marked the campaigns of that evening "no data" while
 * the phrase was already mandated.
 */
export const PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED = "2026-08-06T22:00:00.000Z";

/** ...and the local date, for the surfaces that print it. */
export const PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE = "2026-08-07";

/**
 * Whether the gate-event PRECISION of this extractor has been measured to meet
 * the ≥95% bar — one of the TWO conditions that let a compliance number be shown
 * as a PERCENTAGE. The other is the population, and it lives one constant down:
 * **`PRECISION_BEARING_GATE_KINDS` is the canonical account of this rule**, what
 * was measured and what was left out. Read it rather than this.
 *
 * A percentage is a claim about a denominator. "Review floor stated on 86% of
 * merges" is only true if a gate event means what the extractor says it means:
 * at 90% precision the same corpus is somewhere between 77% and 86% and the
 * page has no way to say so. Counts survive that ("12 of 14 landed merges
 * carried a floor line") because a reader can see the population and disagree
 * with a row; a rounded percentage cannot be disagreed with.
 *
 * While this is false EVERY coverage tile on the Pipeline page renders as a
 * COUNT of a stated population; while it is true, only the tiles whose gate kind
 * is in `PRECISION_BEARING_GATE_KINDS` may render a percentage.
 *
 * The SILENT-UNREVIEWED tile is not gated by this and never will be: it is a
 * count, it is the alarm the audits exist to raise, and gating an alarm behind
 * a measurement of its own precision is how an alarm gets turned off.
 */
export const PIPELINE_PRECISION_BAR_MET = true;

/** The gate kinds this ledger associates with a merge, in report order. */
export const ASSOCIABLE_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "gate-campaign",
  "gate-closing",
  "triviality",
  "ceremony-check",
] as const;

export type AssociableGateKind = (typeof ASSOCIABLE_GATE_KINDS)[number];

/**
 * THE CANONICAL ACCOUNT OF THE PERCENTAGE RULE. Every other surface that gates a
 * percentage — `PIPELINE_PRECISION_BAR_MET` above, `coverageBig` below and the
 * tiles in `pipelineview.ts`, `docs/api.md`, `docs/dashboard.md` — points here instead of
 * restating it. Five copies of this rationale is how the arithmetic below drifted
 * out of agreement with the list beside it in the first place.
 *
 * These are the gate kinds a PRECISION measurement was actually taken over, and
 * therefore the only kinds a percentage tile may be rendered for. A STRICT SUBSET
 * of `ASSOCIABLE_GATE_KINDS`, and the two things it leaves out are left out for
 * two different reasons.
 *
 * MEASURED 2026-08-07 (acceptance run, hand-classified against the transcripts):
 *
 *   | kind                | events sampled | strict precision |
 *   |---------------------|---------------:|-----------------:|
 *   | `gate-review-floor` |             14 |             100% |
 *   | `gate-split-check`  |             13 |             100% |
 *   | `triviality`        |              4 |             100% |
 *   | `ceremony-check`    |              6 |             100% |
 *
 * 37 events on this population, all four kinds clean, against a ≥95% bar — so
 * `PIPELINE_PRECISION_BAR_MET` is true and a tile counted over one of these four
 * may print a percentage.
 *
 * LEFT OUT (1) — `ci-paused`, which is not even associable. It is a SESSION fact
 * ("this repo's CI is off, review is the only gate"), stated once and true for
 * every merge in the session, which is why this module never associates it with a
 * merge and why it rides on `PipelineMerge` as its own boolean rather than inside
 * `gates`. It is also the whole of the earlier miss: pooling its 12 events into
 * the same sample takes the 49-event pooled number to 93.8%, under the bar. It
 * scored 33% strict on the round-5 audit's sample (83% on a full re-count of the
 * window's rows, 94% after the phrase was tightened) — three numbers about one
 * marker, which is its own argument for keeping it out of a per-merge population.
 *
 * LEFT OUT (2) — `gate-campaign` and `gate-closing`, which are associable and
 * would belong here on the day they are measured. They have NO MEASURED
 * POPULATION, which is not the same claim as "no population": when this note was
 * written the corpus held 0 real events of either (the compressed campaign line
 * was mandated on 2026-08-07, see `PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`), and
 * on 2026-08-25 it holds 12 `gate-campaign` and 18 `gate-closing`. NOBODY HAS
 * HAND-CLASSIFIED THEM, so the bar they would be measured against still has no
 * measurement behind it and "100% of nothing" has merely become "100% of
 * something nobody counted". Their absence here is what keeps the campaign-gate
 * tile — and the R7-4 gated tile, three of whose four shapes rest on these two
 * kinds — a COUNT. Do not add them on the strength of an unclassified sample;
 * the population now exists, so the way in is to classify it.
 *
 * THE READERS are the dashboard's compliance TILES (`renderTiles` in
 * `pipelineview.ts`) and the CLI report's compliance table
 * (`renderPipelineMarkdown` below), both through `coverageBig` — which is where a
 * percentage gets a bar to be measured against. Each measure names the gate kind
 * its numerator is counted over and `coverageBig` checks that kind against this
 * list, so neither surface can render a percentage over a population the
 * precision run never covered — they read this list rather than re-deriving one,
 * which is the point of a list that ships with its measurement.
 */
export const PRECISION_BEARING_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "triviality",
  "ceremony-check",
] as const satisfies readonly AssociableGateKind[];

/**
 * The subset union — a kind a percentage may be rendered for. `AssociableGateKind`
 * minus the two above, expressed as a type so a call site cannot quietly widen it.
 */
export type PrecisionBearingGateKind = (typeof PRECISION_BEARING_GATE_KINDS)[number];

/**
 * Whether a percentage may be rendered over this gate kind — the membership check
 * as a type guard, so the caller's `kind` narrows instead of being asserted.
 * MODULE-PRIVATE since `coverageBig` moved in beside it: it was exported for the
 * tiles, and the tiles now ask the question through `coverageBig` instead.
 */
function isPrecisionBearing(kind: AssociableGateKind): kind is PrecisionBearingGateKind {
  return (PRECISION_BEARING_GATE_KINDS as readonly AssociableGateKind[]).includes(kind);
}

/**
 * The BIG number of a coverage tile — AND the Share cell of the same measure in
 * `renderPipelineMarkdown`: a percentage only when the precision bar has been met
 * FOR THE GATE KIND THIS MEASURE COUNTS, a bare `n/of` count until then, and
 * `n/a` over an empty population. `kind` is a parameter and not a comment because
 * that second condition is per-kind; `PRECISION_BEARING_GATE_KINDS` above is the
 * one account of it, and this is only where the check is made. FLOORED, never
 * rounded — `Math.round` prints "100%" at 199/200.
 *
 * IT LIVES HERE, not beside the tiles that were its first caller, because the CLI
 * report renders the same compliance measures and used to divide them by hand.
 * One helper, two readers.
 */
export function coverageBig(
  n: number,
  of: number,
  precisionBarMet: boolean,
  kind: AssociableGateKind,
): string {
  if (of <= 0) return "n/a";
  if (!precisionBarMet || !isPrecisionBearing(kind)) return `${n}/${of}`;
  return `${Math.floor((n / of) * 100)}%`;
}

/**
 * A measure that is a COUNT on every surface, whatever the precision bar says —
 * `n/of`, or `n/a` over an empty population.
 *
 * Two measures read it, for two different reasons. The R7-4 `gatedMerges` verdict
 * folds four shapes, three of which rest on gate kinds `PRECISION_BEARING_GATE_KINDS`
 * leaves out, so `coverageBig` would refuse it whatever the window; dividing it by
 * hand is that same refusal with the check taken out. The SILENTLY UNREVIEWED
 * alarm is a count because it is the alarm: one is a finding, "3%" is not.
 */
export function coverageCount(n: number, of: number): string {
  return of > 0 ? `${n}/${of}` : "n/a";
}

/** ΣI/ΣK as `n/of (0.33)`, or `n/a` over no items (v33). */
export function perItem(injected: number, items: number): string {
  return items > 0 ? `${injected}/${items} (${(injected / items).toFixed(2)})` : "n/a";
}

/**
 * THE WINDOW HALF of the percentage gate, for both surfaces at once. A window
 * reaching back past the day a gate phrase was standardized has a denominator
 * partly made of merges that could not have obeyed the rule: that is NO DATA
 * rather than a violation, so the measure renders as a count.
 *
 * TWO booleans because there are two standardization dates — `rules` for the
 * review-floor and split-check phrasings, `campaignPhrase` for the compressed
 * campaign line a week later. One function so `renderTiles` in `pipelineview.ts`
 * and `renderPipelineMarkdown` below cannot answer it differently: the report
 * grew its own copy, and a copy whose only caller is a kind no percentage is
 * allowed for anyway is a copy nothing can observe going wrong.
 *
 * PRECONDITION: `sinceIso` is full `Date.prototype.toISOString()` output, which is
 * what both callers pass. The comparisons are LEXICOGRAPHIC on the string, not on
 * a parsed instant, so they are only an ordering over that one spelling — a bare
 * `2026-08-01`, a `+00:00` offset or a year outside 0000-9999 (`toISOString` then
 * emits the expanded `+275760-…` form, the trap `docs/api.md` documents) sorts by
 * its first differing character rather than by time.
 */
export function coverageWindowGates(sinceIso: string): {
  rules: boolean;
  campaignPhrase: boolean;
} {
  return {
    rules: sinceIso >= PIPELINE_RULES_STANDARDIZED,
    campaignPhrase: sinceIso >= PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
  };
}

/** One row of `pipeline_merge_event` / `pipeline_gate_event`, as read. */
export interface LedgerEvent {
  host: string;
  sessionId: string | null;
  uuid: string;
  toolUseId: string;
  seq: number;
  timestamp: string;
  project: string;
  kind: string;
  prNumber: number | null;
  repo: string | null;
  quote: string;
  /** `pipeline_event.provider` (v23); absent reads as `claude`. */
  provider?: string;
  /** `pipeline_merge_event.merge_ok` — 0/1 as SQLite stores it. */
  mergeOk?: number;
  /** `pipeline_merge_event.merge_queued` (markers v27) — 0/1. */
  mergeQueued?: number;
  /**
   * A gate hook refused this event's call (markers v39, a `hook-refused` row
   * on its `tool_use_id` in its session) — 0/1, on merge events only. E11
   * reads it (fix round 2 batch 1, finding 3). Absent reads as not refused.
   */
  hookRefused?: number;
  /**
   * A numberless `merge-cmd`'s `verb-flags` quote, whose first line since v31
   * carries the PR node ids an API verb's whole command named
   * (`resolveNodeIdMerges`). Absent on
   * every other row.
   */
  flags?: string | null;
  /**
   * The agent a `review-skill` event's call launched, through `agent_links`
   * (v22): a forked `/code-review`'s own agent id, which its finders name as
   * their `parentAgentId`. Absent on every other kind.
   */
  agentId?: string | null;
}

/** A reviewer launch joined through `agent_links` to its verdict, if any. */
export interface LedgerReview {
  /** The launching `review-launch` event's tool_use_id; "" for an orphan run. */
  toolUseId: string;
  sessionId: string | null;
  /** The launch's own timestamp, or the verdict's for an orphan run. */
  timestamp: string;
  /** The PR the launch prompt named (`#N` or URL), or null when it named none. */
  prNumber: number | null;
  /**
   * The repo the launch prompt named its PR in — a URL's `owner/repo`, or the
   * word before a bare `#N` — else null (v16); a leading `+` marks a ref
   * list-joined to the one before it. See `launchPrRefs`, `parseLaunchRepoToken`.
   */
  repo?: string | null;
  /** The LAUNCHING session's project, the repo of a ref that names none. */
  project?: string | null;
  /**
   * The launch event's `seq`: one launch naming several PRs is several events
   * under one `tool_use_id`, and `seq` orders them as the text did.
   */
  seq?: number;
  agentId: string | null;
  /** Null when the launch produced no verdict — see `ReviewState`. */
  findingsCount: number | null;
  empirical: boolean;
  verdictQuote: string;
  /** Whether a `review_run` row exists at all. False = crashed / 529'd. */
  hasVerdict: boolean;
  /**
   * The run's launching subagent (`review_run.parent_agent_id`, v22). When it
   * is a forked `/code-review`, an orphan run takes that run's placement — see
   * `associateReviews`.
   */
  parentAgentId?: string | null;
  /** The launch prompt's stored quote (v22), read by the weak-target fallback. */
  quote?: string | null;
  /** `review_run.is_fork` (fix round 1): an orphan fork's verdict credits nothing. */
  isFork?: boolean;
  /**
   * When the launch's agent handed its report back (v43): `review_run.timestamp`
   * through `agent_links`: the agent's latest report with a `Verdict:` line, else
   * its latest report. Null or absent when none is recorded. Read by `separateVerifyLines`.
   */
  handedBackAt?: string | null;
  /** How `associateReviews` placed this launch on its row (v29) — see `ReviewPlacement`. */
  placedBy?: ReviewPlacement;
}

/**
 * How a review launch reached the merge row it credits (v29, round-14 R14-3):
 * `url` a declared PR target (`Review target:` URL or slug, a `/code-review`
 * argument); `head` a declared branch target, through the PR whose GitHub head
 * it was; `clock` the order fallback; `ref` a PR the brief's prose named, with
 * no target line; `inherited` a forked `/code-review`'s clock row.
 */
export type ReviewPlacement = "url" | "head" | "clock" | "ref" | "inherited";

/** What `readVerifyLines` reads of a review launch. */
export type VerifyLaunchRow = Pick<LedgerReview, "toolUseId" | "sessionId" | "timestamp" | "quote" | "handedBackAt">;

/** A `merge_confirm` row, keyed the same way the table is. */
export interface LedgerConfirm {
  project: string;
  prNumber: number;
  sha: string;
  subject: string;
  confirmedAt: string;
  /**
   * Where the confirmation came from (v19, round-12 R12-2): `git` — the
   * checkout's history, the only source through v18 and what a NULL column
   * means — or `gh`, GitHub's own record of the PR (`gh pr view --json
   * state,mergedAt,mergeCommit`) for a repo with no checkout on this host. A
   * `gh` row's `subject` is the PR title in squash-subject shape, not a commit
   * subject read from history. `remote-gh` is the same GitHub record
   * read on ANOTHER machine — a pushed `gh pr list` export (`confirm-export.ts`)
   * for an owner this host's `gh` may not ask — and is read exactly like `gh`.
   */
  source?: "git" | "gh" | "remote-gh";
  /**
   * When the PR MERGED (round-20 P4, E10; `merge_confirm.merged_at`):
   * GitHub's `mergedAt` wherever it was had (the export, `gh`, the backfill),
   * else the confirming commit's committer date, flagged `mergedAtApprox`
   * (−67 to +61 min off in a merge-queue repo, measured). Null or absent for a row no
   * refresh or backfill has dated. `confirmedAt` is when the scrape ran.
   */
  mergedAt?: string | null;
  /** `mergedAt` is a committer date, not GitHub's (round-20 P4). */
  mergedAtApprox?: boolean;
}

/**
 * A confirmation whose subject is a PR TITLE rather than a commit subject —
 * `gh` and `remote-gh` — and is therefore held to `confirmFor`'s loose subject
 * match (`subjectsAgreeLoosely`) instead of an exact one.
 */
export function confirmIsPrTitle(c: Pick<LedgerConfirm, "source">): boolean {
  return c.source === "gh" || c.source === "remote-gh";
}

/**
 * How OLD the rows this ledger read are, in extractor terms.
 *
 * `pipeline_event.markers_version` and (since the same round) `review_run`'s
 * have always been WRITTEN and never READ, so a table half-filled by a v2
 * extractor reported byte-identically to one rebuilt at v4 — measured on a
 * deliberately mixed database: 2/3/4 rows in `pipeline_event`, and a report that
 * said nothing about it. The stamp only means something if a reader compares it,
 * so every surface that shows these numbers shows this too.
 *
 * A NULL floor means "no rows at all". A row with no stamp counts as 0: the
 * column post-dates it, which is exactly the case the caveat is for.
 */
export interface MarkersVersionSpread {
  /** Lowest `markers_version` among the `pipeline_event` rows in the window. */
  events: number | null;
  /** ...and among the `review_run` rows. */
  runs: number | null;
  /** `PIPELINE_MARKERS_VERSION` in the code that produced this report. */
  current: number;
}

/**
 * The one-line caveat for a ledger built from rows an older extractor wrote, or
 * null when every row is current. Spelled once so the report, the API and (next)
 * the dashboard cannot each phrase it differently.
 */
export function markersVersionCaveat(v: MarkersVersionSpread | null): string | null {
  if (!v) return null;
  const stale = [
    v.events !== null && v.events < v.current ? `pipeline_event at v${v.events}` : "",
    v.runs !== null && v.runs < v.current ? `review_run at v${v.runs}` : "",
  ].filter(Boolean);
  if (!stale.length) return null;
  return (
    `Some rows below were extracted by an OLDER marker version (${stale.join(", ")}; ` +
    `this code is v${v.current}). Insert-if-absent means a re-walk does not ` +
    `re-extract them — run \`make rebuild-pipeline\` to bring them up to date.`
  );
}

/** Everything the ledger is built from. Rows in, ledger out; no I/O. */
export interface LedgerInput {
  /** `cfg.formerRepos`, for a launch's bare repo name; the rows here are split already. */
  formerRepos?: FormerRepos;
  merges: LedgerEvent[];
  gates: LedgerEvent[];
  /**
   * `review-typed` events — the typed `/code-review`. Placed by the PRs its
   * arguments name, by the clock when they name none (v22,
   * `codeReviewArgsTarget`), and nowhere when a target block declares nothing
   * (v37, `TARGET_DECLARES_NOTHING`).
   */
  reviewTyped: LedgerEvent[];
  /**
   * `review-skill` events — the MODEL-started `/code-review` (markers v18),
   * placed like `reviewTyped` by its `reviewSkillTargets`, in its own pool.
   * Optional, so a caller that predates the kind reads as "none".
   */
  reviewSkill?: LedgerEvent[];
  /**
   * `review-skill-target` events (v22): what a model-started `/code-review`'s
   * `args` named, joined to its `review-skill` by `toolUseId`. A run with none
   * is placed by the clock; one whose target declares nothing, nowhere (v37).
   */
  reviewSkillTargets?: LedgerEvent[];
  /**
   * `review-fork` events (fix round 1): a typed `/code-review` that forked,
   * `toolUseId` holding the fork's agent id. Its verdict and its finders'
   * inherit the typed run's placement.
   */
  reviewForks?: LedgerEvent[];
  /**
   * The head branch of merged PRs (v26): what a branch target (`Review
   * target: owner/repo@branch`) is credited through. See `branchTargetPr`
   * and `PrHeadRef` for the source contract.
   */
  prHeads?: PrHeadRef[];
  /**
   * `branch-rename` events (v41) that RAN (a `branch-rename-ok`, no
   * `hook-refused`; the store filters): `repo` is `<old>:<new> <repo key>`
   * (`parseBranchRename`). A branch target is followed through the renames
   * its launch's session made in the target's repo at or after the launch,
   * to the chain's end (`renamedBranches`). Optional: a caller that predates
   * the kind reads as "none".
   */
  branchRenames?: LedgerEvent[];
  /**
   * When the ledger is generated (round 15, fix round 1): an OPEN head's
   * stand-in merge time for the reach rule, and the clock its staleness is read
   * against. Absent, `ledgerNowMs(input)`: the newest timestamp of the input
   * itself, never the process clock (fix round 2).
   */
  nowIso?: string;
  reviews: LedgerReview[];
  confirms: LedgerConfirm[];
  /** Sessions with a fable-orchestrate skill span — the campaign fallback. */
  campaignSessions: Set<string>;
  /**
   * Repo key → the key it is an ALIAS of, from `config.repoPaths`. One real
   * merge is routinely recorded under two keys — `gh pr merge 313 --repo
   * acme-org/acme-platform-e2e` in one Bash block and the squash message composed
   * in `/Users/rune/source/work/acme-platform-e2e` in another — and keying on the
   * raw string then splits it into two rows, one of which holds all the gates
   * and the other none. Applied before ANY keying, including `merge_confirm`'s.
   */
  repoAliases?: Map<string, string>;
  /**
   * `config.repoUrls` — repo key → the `owner/repo` coordinate GitHub knows it
   * by, read in REVERSE (fix round 1).
   *
   * A `-R owner/repo` slug resolves today through `repoAliases`, which is
   * `repoPaths` — the map whose KEYS are usually those slugs. The clickable-link
   * rule then made every PR reference in prose a full URL, and a URL carries the
   * same coordinate; `repoUrls` is where it is already configured, the other way
   * round. Without the reverse read a checkout named in `repoUrls` and not in
   * `repoPaths` makes every URL reference in an enumerated closing gate resolve
   * to nothing, which is the fail-CLOSED direction but still a lost gate.
   *
   * Matched case-insensitively, like every other GitHub coordinate here.
   */
  repoUrls?: Record<string, string>;
  /** session_id -> harvested title, for the report's session column. */
  sessionTitles?: Map<string, string>;
  /** See `MarkersVersionSpread` — the age of the rows, carried to every surface. */
  markersVersion?: MarkersVersionSpread;
  /**
   * Each loaded session's own floor, every row of the session (round-20 P4,
   * review finding a). When present, the ledger's `markersVersion` is the
   * lowest over the sessions holding a REPORTED row, and `markersVersion`
   * above supplies only `current`: a session loaded as context (the same-PR
   * closure, a review's session, a verify launch) builds no reported row, and
   * its October rows held round 20's caveat at v26 against main's v37.
   */
  markersVersionBySession?: ReadonlyMap<string, { events: number | null; runs: number | null }>;
  /**
   * The window's `gate-verify` rows — the fix-round verify statements.
   *
   * NOT A GATE, and read on a different scope from everything above it. It is
   * never associated with a merge (it is a fact about a fix ROUND, and a round
   * is not a merge), so it is not in `pipeline_gate_event` and does not join the
   * session-membership read: it is queried straight off `pipeline_event`,
   * bounded by the REPORTED window alone, which is both what `docs/ingest.md`
   * says of the kind and how the round-9 audit counted its 301 rows. Scoping it
   * by "sessions that merged something" would drop every fix round whose PR
   * lands in the next session — the PR-per-session campaign shape.
   */
  verifyEvents?: LedgerVerifyEvent[];
  /**
   * The window's `class-check` and `rebuild-check` rows (v21) — fix-loop
   * decisions, read on the same scope as `verifyEvents` and for the same reason.
   */
  fixLoopEvents?: LedgerFixLoopEvent[];
  /**
   * The window's `fix-recheck` rows (v33). Counted, never required: the
   * `recheck-unstated` flag they used to answer was retired in v39 (round-20
   * D1), when the line became optional.
   */
  recheckEvents?: LedgerRecheckEvent[];
  /**
   * The window's verify-brief launches from EVERY session (v31), on the
   * `verifyEvents` scope and for its reason: `verify-unstated` asks whether a
   * verify launch was answered in its own session, and a fix loop whose PRs
   * merge in another session (or in the UI) has no merge to load it by.
   * opencode session ses_eed20c89 ran four 8337 verify rounds, merged
   * nothing, and was never read. `readVerifyLines` reads these beside `reviews`.
   */
  verifyLaunches?: VerifyLaunchRow[];
  /**
   * GitHub node ids → PRs, from the pushed confirm export (`indexPrNodeIds`,
   * v31): a numberless merge command that names its PR by node id alone
   * (an `enqueuePullRequest` mutation) takes that PR's number and repo.
   */
  prNodeIds?: LedgerPrNodeId[];
  /** Merges before this instant are context only and are not reported. */
  sinceIso?: string;
  /**
   * ...and merges at or after this one (round-20 P4): a window has two ends.
   * Absent, the window runs to the newest row, as before. A row is placed in
   * the window by `PipelineMerge.windowAt`.
   */
  untilIso?: string;
  /**
   * Merge events of the PRs the loaded launches name, from ANY session within
   * reach (markers v16, fix round 1) — association targets only, never
   * reported. What makes a row's review verdict independent of which sessions
   * the caller loaded: the rule picks THE row of a (repo, PR), and it has to
   * see the rows it is choosing between. See `associateReviews`.
   */
  reachMerges?: LedgerEvent[];
  /**
   * Every repo key and project the merge table has ever named — the known
   * repos a launch's repo token must resolve to (fix round 1). Read whole for
   * the same route-independence reason.
   */
  knownRepos?: string[];
  /**
   * PRs the pushed confirm export says the user MERGED (`exportedMergesByUser`,
   * R13-3). Each one in the window with no merge event under its canonical
   * (repo, PR) becomes a `landed-unledgered` row. Absent reads as none.
   */
  exportedMerges?: LedgerExportedMerge[];
  /**
   * Every (repo, PR) any merge event names, read whole — what "the ledger has
   * a row" means for `exportedMerges`, so a merge whose session sits outside
   * the window's session set is not reported as unledgered. `repo` is the
   * event's `repo`, and its `project` only when `repo` is null (fix round 1):
   * `gh pr merge 355 -R example-org/billing-component` run from the
   * meadow-e2e-tests checkout is no row for meadow-e2e-tests #355.
   */
  ledgeredPrs?: { repo: string; prNumber: number }[];
  /**
   * Every `project` a merge event was recorded in — the keys `confirmFor`
   * treats as repositories that never borrow another repo's confirmation (see
   * `buildConfirmIndex`). Read whole, like `knownRepos`, and for the same
   * reason; `store.mergesForSessions` reads the same set.
   */
  repoProjects?: string[];
}

/** One PR node id, as the ledger reads it — `confirm-export.ts`'s `PrNodeId`. */
export interface LedgerPrNodeId {
  nodeId: string;
  repo: string;
  prNumber: number;
}

/**
 * A GitHub pull-request node id, as `gh` answers `id` and an enqueue mutation
 * names it — ONE spelling for the export's check (`PR_NODE_ID_RE`) and the
 * token read out of a command (`prNodeIdsIn`). Real ids are 19–25 characters
 * (170 in the confirm export, 2026-10-13).
 */
const PR_NODE_ID_SRC = "PR_[A-Za-z0-9_-]{8,64}";
export const PR_NODE_ID_RE = new RegExp(`^${PR_NODE_ID_SRC}$`);
const PR_NODE_ID_TOKEN_RE = new RegExp(`(?<![\\w-])${PR_NODE_ID_SRC}(?![\\w-])`, "g");

/** The distinct PR node ids a text names, in order. */
export function prNodeIdsIn(text: string): string[] {
  if (!text.includes("PR_")) return [];
  return [...new Set([...text.matchAll(PR_NODE_ID_TOKEN_RE)].map((m) => m[0]))];
}

/**
 * A numberless `merge-cmd` row that names exactly one exported PR by its node
 * id takes that PR's number and repo (v31). opencode session ses_ee8ed60a
 * enqueued meadow-e2e-tests #372 as `enqueuePullRequest(input:
 * {pullRequestId:"PR_kw…"})` from the meadow-console checkout; the row was
 * keyed to that cwd with no number and could never confirm. Two ids, or an id
 * no export lists, leave the row as it was.
 */
export function resolveNodeIdMerges<E extends Pick<LedgerEvent, "prNumber" | "kind" | "quote" | "repo" | "flags">>(
  events: E[],
  nodeIds: readonly LedgerPrNodeId[] | undefined,
): E[] {
  if (!nodeIds?.length) return events;
  const byId = new Map(nodeIds.map((n) => [n.nodeId, n]));
  return events.map((e) => {
    if (e.prNumber !== null || e.kind !== "merge-cmd") return e;
    // The quote is a 512-byte window; the flags row's FIRST line holds every
    // id an API verb's whole command named (v31 fix round 1), so an id past the
    // window still reads. Its `landed` line (v32) holds the `--subject`, whose
    // text names no PR to merge, so it is not read.
    const hits = new Set<LedgerPrNodeId>();
    for (const id of [...prNodeIdsIn(e.quote), ...prNodeIdsIn((e.flags ?? "").split("\n", 1)[0]!)]) {
      const hit = byId.get(id);
      if (hit) hits.add(hit);
    }
    if (hits.size !== 1) return e;
    const [hit] = hits;
    return { ...e, prNumber: hit!.prNumber, repo: hit!.repo };
  });
}

/** One exported merge, as the ledger reads it — `confirm-export.ts`'s `ExportedMerge`. */
export interface LedgerExportedMerge {
  slug: string;
  prNumber: number;
  mergedAt: string;
  sha: string;
  subject: string;
  host: string;
  listedAt: string;
}

/**
 * How far a numberless merge row (`gh pr merge --squash` on the current
 * branch, a `for n in 335 334; do gh pr merge $n` loop) reaches to hold an
 * exported merge of its repo as ledgered (fix round 1): from 15 minutes
 * before GitHub's `mergedAt` — the loop that merged meadow-e2e-tests #335
 * ran 6 minutes before it — to 60 s after, for clock skew between the
 * transcript's host and GitHub. A command runs before the merge it causes.
 * Read off the ledger's own rows: 15 minutes is inside the 20-minute context
 * margin `pipelineLedgerInput` loads sessions with, so such a row's session
 * is always loaded for an in-window merge.
 */
export const NUMBERLESS_MERGE_REACH_BEFORE_MS = 15 * 60_000;
export const NUMBERLESS_MERGE_REACH_AFTER_MS = 60_000;

/** `repoUrls` read backwards: a lower-cased slug → the checkout keys that name it. */
function slugsToUrlKeys(repoUrls: Record<string, string> | undefined): Map<string, string[]> {
  const urlKeys = new Map<string, string[]>();
  for (const [k, v] of Object.entries(repoUrls ?? {})) {
    const list = urlKeys.get(v.toLowerCase()) ?? [];
    list.push(k);
    urlKeys.set(v.toLowerCase(), list);
  }
  return urlKeys;
}

/**
 * The export's confirmation of a node-id-resolved row (v31 fix round 1):
 * the export lists `(repo, prNumber)` merged no earlier than the enqueue at
 * `atMs`, less `NUMBERLESS_MERGE_REACH_AFTER_MS` of clock skew. One lookup
 * for the ledger and `store.mergesForSessions`, so `/api/merges` agrees.
 */
export function exportConfirmLookup(
  exported: readonly LedgerExportedMerge[],
  canon: (repo: string) => string,
  repoUrls?: Record<string, string>,
): (repo: string, prNumber: number, atMs: number) => LedgerConfirm | null {
  const byKey = new Map<string, LedgerExportedMerge>();
  const urlKeys = slugsToUrlKeys(repoUrls);
  for (const x of exported) {
    for (const k of [x.slug, ...(urlKeys.get(x.slug.toLowerCase()) ?? [])]) {
      byKey.set(`${canon(k).toLowerCase()}\x1f${x.prNumber}`, x);
    }
  }
  return (repo, prNumber, atMs) => {
    const x = byKey.get(`${repo.toLowerCase()}\x1f${prNumber}`);
    if (!x || !(Date.parse(x.mergedAt) >= atMs - NUMBERLESS_MERGE_REACH_AFTER_MS)) return null;
    return {
      project: repo,
      prNumber,
      sha: x.sha,
      subject: x.subject,
      confirmedAt: x.listedAt,
      source: "remote-gh",
      mergedAt: x.mergedAt,
    };
  };
}

/**
 * `repoPaths` as the extractor's `ParseContext.repoKeyOf`: a path or slug to
 * its canonical checkout, worktree folds and aliases applied — the ledger's
 * own `canonRepoKey`. Undefined with no `repoPaths`.
 */
export function repoKeyResolver(repoPaths?: Record<string, string>): ((repo: string) => string) | undefined {
  if (!repoPaths || !Object.keys(repoPaths).length) return undefined;
  const aliases = repoAliasMap(repoPaths);
  const roots = repoFoldRoots(aliases, []);
  // No `<known>-<suffix>` fold here (fix round 1 batch 2): E6 is a ledger
  // rule, and the extractor keys `meadow-e2e-tests-claude` as itself.
  const noCheckouts = new Set<string>();
  return (repo) => canonRepoKey(repo, aliases, roots, noCheckouts);
}

/**
 * The `landed-unledgered` rows (R13-3): every exported merge in the window
 * whose canonical (repo, PR) no ledger row and no merge event holds. The
 * export's slug resolves through the same `canon` the rows were keyed with,
 * and through `repoUrls` read backwards (a checkout whose slug only
 * `repoUrls` names), and through `opts.repoOf` (`exportRepoResolver`, the
 * sha join `landedPrIndex` moves rows by); a match on any of those keys holds
 * the merge.
 */
export function landedUnledgeredRows(
  exported: readonly LedgerExportedMerge[],
  ledgered: Iterable<{ repo: string; prNumber: number | null; timestamp?: string; state?: string }>,
  canon: (repo: string) => string,
  opts: {
    sinceIso?: string;
    /** The window's other end (round-20 P4): a merge at or after it is not reported. */
    untilIso?: string;
    repoUrls?: Record<string, string>;
    repoAliases?: Map<string, string>;
    /** `exportRepoResolver`: also look the merge up under the slug's resolved repo. */
    repoOf?: (slug: string, prNumber: number, sha: string) => string;
  } = {},
): PipelineMerge[] {
  const keyOf = (repo: string, pr: number) => `${canon(repo).toLowerCase()}#${pr}`;
  const have = new Set<string>();
  // Numberless merge commands, per canonical repo: their times (fix round 1).
  const numberless = new Map<string, number[]>();
  for (const r of ledgered) {
    if (r.prNumber !== null) {
      have.add(keyOf(r.repo, r.prNumber));
      continue;
    }
    // A numberless QUEUED row holds nothing (fix round 1): an enqueue by node
    // id (opencode ses_f189…, 2026-09-28) hid meadow-e2e-tests #348, and an
    // enqueue is not the merge the export reports.
    if (r.state === "queued") continue;
    const ms = r.timestamp ? Date.parse(r.timestamp) : NaN;
    if (Number.isNaN(ms)) continue;
    const k = canon(r.repo).toLowerCase();
    const list = numberless.get(k) ?? [];
    list.push(ms);
    numberless.set(k, list);
  }
  const numberlessNear = (repo: string, atMs: number) =>
    (numberless.get(canon(repo).toLowerCase()) ?? []).some(
      (ms) => ms >= atMs - NUMBERLESS_MERGE_REACH_BEFORE_MS && ms <= atMs + NUMBERLESS_MERGE_REACH_AFTER_MS,
    );
  const urlKeys = slugsToUrlKeys(opts.repoUrls);
  const out: PipelineMerge[] = [];
  const seen = new Set<string>();
  for (const x of exported) {
    const atMs = Date.parse(x.mergedAt);
    if (Number.isNaN(atMs)) continue;
    const timestamp = new Date(atMs).toISOString();
    // Parsed, never string-compared (round-20 P4, review finding 6).
    if (opts.sinceIso && atMs < Date.parse(opts.sinceIso)) continue;
    if (opts.untilIso && atMs >= Date.parse(opts.untilIso)) continue;
    const keys = [x.slug, ...(urlKeys.get(x.slug.toLowerCase()) ?? [])];
    if (opts.repoOf) keys.push(opts.repoOf(x.slug, x.prNumber, x.sha));
    if (keys.some((k) => have.has(keyOf(k, x.prNumber)) || numberlessNear(k, atMs))) continue;
    const repo = canon(x.slug);
    const own = keyOf(x.slug, x.prNumber);
    if (seen.has(own)) continue;
    seen.add(own);
    out.push({
      repo,
      repoKeyUnresolved: slugKeyUnresolved(repo, opts.repoAliases),
      prNumber: x.prNumber,
      sessionId: null,
      sessionTitle: null,
      host: x.host,
      provider: "unknown",
      project: repo,
      timestamp,
      windowAt: timestamp,
      via: "export",
      state: "landed-unledgered",
      confirm: {
        project: repo,
        prNumber: x.prNumber,
        sha: x.sha,
        subject: x.subject,
        confirmedAt: x.listedAt,
        source: "remote-gh",
      },
      mode: "ad-hoc",
      campaignIndex: null,
      gates: {},
      floorStatedBy: null,
      gated: false,
      gatedBy: null,
      gateChannel: null,
      ciPaused: false,
      review: {
        verdicts: 0,
        launchedNoVerdict: 0,
        findings: 0,
        verdictMissing: 0,
        placedBy: {},
        empirical: false,
        typed: false,
        typedDeltaSec: null,
        modelRun: false,
        modelRunDeltaSec: null,
      },
      reviewed: false,
      unreviewed: false,
      silentUnreviewed: false,
      rebuildCheckMissing: false,
      rebuildUnmatched: false,
      indexInSession: 0,
    });
  }
  return out;
}

/** One `class-check` / `rebuild-check` row. */
export interface LedgerFixLoopEvent {
  sessionId: string | null;
  kind: "class-check" | "rebuild-check";
  quote: string;
  /** When it was stated (fix round 1): a merge between two class checks keeps them apart. */
  timestamp?: string;
}

/** One `fix-recheck` row (markers v33). */
export interface LedgerRecheckEvent {
  sessionId: string | null;
  quote: string;
  timestamp?: string;
}

/** One `gate-verify` row: the columns the verify counts are derived from. */
export interface LedgerVerifyEvent {
  sessionId: string | null;
  quote: string;
  /**
   * When it was stated (v21). Absent, no landed merge can separate two
   * statements of one key, which is the pre-v21 fold.
   */
  timestamp?: string;
}

/**
 * How a merge ended up in the ledger, and how sure we are that it landed.
 *
 * `merged` — a `gh pr merge` whose own tool_use_id got a non-error result, or a
 *   composition whose subject is in the repo's git history.
 * `queued` — the merge's own result said the PR was ENQUEUED (a merge-queue
 *   notice, `--auto`, an enqueue or auto-merge mutation; markers v27) and no
 *   confirmation that does not predate the enqueue says it landed. A queue run
 *   can still fail: meadow-api #3543–#3545 were enqueued and closed unmerged.
 * `merge-unconfirmed` — the command ran, no result was paired with it and git
 *   confirms nothing: the merge failed or was refused, or its result was lost
 *   where the v15 increment seed cannot reach (rows written before v15, a
 *   resumed file not named after its session).
 * `composed-unconfirmed` — a squash message was composed and nothing else. Never
 *   rendered as a merge: it is either a UI merge this box cannot see or an
 *   abandoned PR, and the two are only told apart by `merge_confirm`.
 * `landed-unledgered` — no session recorded it: GitHub says (through the pushed
 *   confirm export) that the user merged this PR, and no merge event of any
 *   session sits under its canonical (repo, PR) — a UI merge from a shared
 *   compose, a merge script, a merge nobody stated (round-13 R13-3). Counted on
 *   its own (`PipelineCompliance.landedUnledgered`) and in no other number.
 */
export type MergeState = "merged" | "queued" | "merge-unconfirmed" | "composed-unconfirmed" | "landed-unledgered";

/** An associated gate, with the signed distance that won it. */
export interface AssociatedGate {
  kind: AssociableGateKind;
  quote: string;
  /** Gate timestamp minus merge timestamp, in seconds. Negative = stated first. */
  deltaSec: number;
  /** The campaign INDEX for `gate-campaign` (from "PR 3/6"), else null. */
  campaignIndex: number | null;
  /**
   * WHICH CHANNEL(S) STATED IT (round-10 R10-1) — DERIVED, never handed in.
   *
   * The two channels are INDEPENDENT FACTS about one (merge, kind) pair, and
   * this field is read off which of them are present:
   *
   * `command` — the gate rode on one of this merge's OWN `gh pr merge` commands,
   *   as the leading `# gate:` comment the R9-1 deny hook reads. It carries that
   *   command's `tool_use_id`, so it is an identity rather than an association:
   *   no window, no ordering, and `deltaSec` is 0 by construction.
   * `prose` — an assistant turn, associated by the clock, the PR-scoped rescue
   *   or the enumeration. Still the mandated channel for a person reading the
   *   session, and still counted on its own (`PipelineCompliance.gatedByProse`).
   * `both` — the compliant shape: the mandate says to write the line on the
   *   command AND in the reply prose, so one kind is routinely stated twice.
   *   `quote` and `deltaSec` then describe the PROSE statement — the human
   *   channel, and the evidence every round before v13 was audited from.
   *
   * IT WAS AN ARGUMENT FOR TWO FIX ROUNDS, and that is what this rebuild
   * removed. A pass that has to name the channel it is placing can name the
   * wrong one, and each round's patch found another way to: a command gate
   * reported on the neighbour the clock moved it to, a `both` mark made by a
   * pass that consumed the prose event to make it. Derived from the two facts,
   * there is no argument to misplace.
   */
  channel: GateChannel;
}

/** See `AssociatedGate.channel`. */
export type GateChannel = "command" | "prose" | "both";

/**
 * ONE PROSE ASSOCIATION, before the channel is derived — what the two passes
 * place. It is `AssociatedGate` minus the derived half, so a pass cannot state
 * a channel even by accident.
 */
type ProseGate = Omit<AssociatedGate, "channel">;

/** What is known about the reviews aimed at one merge. */
export interface ReviewState {
  /** Verdicts that actually landed — the only positive evidence of a review. */
  verdicts: number;
  /** Launches with no verdict: crashed, 529'd, or still running. NOT reviewed. */
  launchedNoVerdict: number;
  /** Total findings across the verdicts' closing `Verdict: N findings` lines (v29). */
  findings: number;
  /**
   * Verdicts whose report has no closing `Verdict: N findings` line (v29,
   * ruling E3): reviews, counted in `verdicts`, whose count is not guessed.
   */
  verdictMissing: number;
  /**
   * Every credit placed on this row, by how (`ReviewPlacement`, v29): its
   * review launches, and its typed and model-run `/code-review` runs — one
   * per run placed by its arguments, `clock` for a clock pick.
   */
  placedBy: Partial<Record<ReviewPlacement, number>>;
  /** Whether any verdict claimed the mandated empirical pass. */
  empirical: boolean;
  /**
   * A typed `/code-review` was ASSOCIATED WITH THIS MERGE — counts as reviewed.
   *
   * Per merge, never per session. A session fact here would mean one typed
   * review at 09:00 clears the alarm on every merge of the day, which is
   * precisely the silence the floor exists to catch; the event carries a
   * timestamp and is associated and consumed like a gate. Since v22 only a run
   * whose arguments named no PR is; one naming a PR lands on that PR's row
   * (in any session within reach).
   */
  typed: boolean;
  /** The nearest typed run's distance from the merge, in seconds (≤ 0). */
  typedDeltaSec: number | null;
  /**
   * The MODEL started `/code-review` (a `Skill` tool call, markers v18) and that
   * run was associated with this merge — counts as reviewed. Same built-in,
   * same window, same before-only, consuming association as `typed`, but its
   * own pool and its own field, so `typed` keeps meaning the user typed it. A
   * merge can carry both: each pool is consumed separately, so neither form
   * steals the other's merge. WITHIN one pool the typed rule's known spill is
   * inherited: two model-runs before one PR leave one of them free to land on
   * the session's next merge — measured, the earlier one, on a cost tie (see
   * `modelRunFor`). Since v22 that clock covers only a call whose `args` named
   * nothing; the rest are placed by their `review-skill-target` events, as for
   * `typed`.
   */
  modelRun: boolean;
  /** The nearest model-run's distance from the merge, in seconds (≤ 0). */
  modelRunDeltaSec: number | null;
}

/** One row of the ledger: a merge, and everything the pipeline said around it. */
export interface PipelineMerge {
  /** The repo key: an owner/repo coordinate, or a normalized checkout path. */
  repo: string;
  /**
   * THE KEY NAMES NO REPOSITORY — a directory holding one, or several (round-9
   * R9-5). Reported rather than repaired, because repairing it would be a guess.
   *
   * `cd /Users/rune/source/private && gh pr merge 513 …` keys a merge to the
   * parent of a dozen checkouts. Where the SESSION'S OWN PROJECT sits under that
   * directory the extractor already resolves it (`mergeRepo`, markers v12) and
   * this is false; what reaches here is the rest — a key that is a strict parent
   * of a `repoPaths` checkout from a session working somewhere else,
   * and every stored row extracted before v12, which keeps its old key until
   * `make rebuild-pipeline`.
   *
   * A FLAG AND NOT A REWRITE: two checkouts under one parent are two candidate
   * answers, and picking either would fold a merge into a repo nobody can show
   * it belongs to. The row keeps the key it was recorded under, and this says
   * the key is unusable — for `merge_confirm`, which will confirm nothing
   * against it, and for any group-by that would otherwise report the parent as
   * a repository.
   */
  repoKeyUnresolved: boolean;
  prNumber: number | null;
  sessionId: string | null;
  sessionTitle: string | null;
  host: string;
  /**
   * The agent CLI the merging session ran in — `claude`, or `opencode` for a
   * `gh pr merge` read out of opencode's database (markers v23). Its session
   * id is opencode's own (`ses_…`), never a Claude transcript's.
   */
  provider: string;
  project: string;
  timestamp: string;
  /**
   * The instant that places this row in a window (round-20 P4): its
   * confirmation's `mergedAt` when it has one, else `timestamp`. A compose
   * made on the 16th for a PR merged on the 21st is reported in the window
   * holding the 21st. `timestamp` still orders the session (review reach,
   * split counts, rebuild checks); this is window membership only. The
   * display surfaces still read `timestamp` too: the newest-first sort of
   * `merges`, the CLI table's date column, the `/pipeline` When column,
   * campaign cards' `startedAt`/`endedAt`, and plans' `PlanPr.mergedAt`.
   */
  windowAt: string;
  /** Which marker kind this row was built from (the precedence winner); `export` for `landed-unledgered`. */
  via: "merge-cmd" | "squash-composed" | "export";
  state: MergeState;
  /** Present when git confirmed the PR number in the repo's history. */
  confirm: LedgerConfirm | null;
  mode: "campaign" | "ad-hoc";
  /** "PR 3/6" from an associated campaign gate — an INDEX, never a PR number. */
  campaignIndex: number | null;
  gates: Partial<Record<AssociableGateKind, AssociatedGate>>;
  /**
   * HOW the review floor was stated for this merge, or null for not at all.
   *
   * `floor` — the long form, a `review floor:` line.
   * `campaign` — the MANDATED COMPRESSED campaign line, which states the
   *   mechanism inside itself ("campaign gate PR 3/6: reviewed by …"). It is
   *   the sanctioned shape for a campaign merge, so scoring it "floor not
   *   stated" would mark every compliant campaign merge a violation and fire
   *   the alarm on any of them whose reviewer crashed.
   * `skip` — a stated triviality ("review skipped: docs-only"), the floor's own
   *   exemption, which is a decision and not a silence.
   * `closing` — a closing gate that covers THIS merge, in one of two shapes.
   *   Narrow on purpose, because this is the only value here that widens what
   *   suppresses the alarm.
   *
   *   (1) THE PR-PER-SESSION COMBINED LINE: a campaign session with exactly
   *   ONE merge that stated a closing gate. The shape is
   *   `claude-skills global/CLAUDE.md` mandated (see `PIPELINE_MARKERS_SOURCE`):
   *   in a single-merge session the per-merge gate and the closing gate ARE the
   *   same statement, and it states the mechanism inside itself exactly as the
   *   compressed campaign line does — "Closing gate (campaign session): PR 2/4 —
   *   muninn #468 — reviewed by 3-angle opus-finder fan-out … CI paused". Without
   *   it that sanctioned line reads as a violation, which is the R7-3b defect
   *   class over again: a compliant statement scored as silence. The three
   *   conditions are all required, and each removes a way of being wrong — two
   *   merges and one closing gate cannot say WHICH merge it covers, and an
   *   ad-hoc session's closing gate is not the sanctioned combined line at all.
   *
   *   (2) THE ENUMERATING CLOSING GATE (round-9 R9-3), which answers the first
   *   of those two objections directly rather than by being narrow: a line that
   *   names this PR AND a mechanism for it says which merge it covers, in the
   *   line itself. It carries no session-shape condition for that reason. See
   *   `PipelineMerge.gatedBy`'s `closing-enumerated` for the grammar and for
   *   why a PR the line merely lists takes the quote but not this value.
   *
   *   IT CLEARS NO ALARM, which is worth stating because it is the only value
   *   here that widens what suppresses one. All SEVEN corpus merges that reach
   *   `closing` (muninn #426, #428, #467, #468, #469, #470, #476 — measured
   *   2026-09-05 over the ledger's 90-day ceiling; four when this note was
   *   written) are `reviewed: true` and so were never `silentUnreviewed`; the
   *   window's one cleared alarm comes from the PR-scoped rescue, not from this.
   *   What it buys against the alarm is that the shape cannot raise a false one
   *   as the practice keeps moving toward it — not a row it fixes.
   *
   *   It does MOVE A DISPLAYED NUMBER, since the shared `reviewFloorStated`
   *   predicate: the campaign cards count it now instead of keeping their own
   *   copy that dropped it, and five of the live dashboard's cards went from
   *   "Floor stated 0/1" to "1/1" — measured 2026-09-05 on the default 14-day
   *   window, seven on the 90-day ceiling. A PR-per-session campaign was
   *   reporting the mandated combined line as an unstated floor while the
   *   window's own tile counted it.
   */
  floorStatedBy: "floor" | "campaign" | "skip" | "closing" | null;
  /**
   * WHETHER A GATE WAS STATED FOR THIS MERGE AT ALL, in any of the four shapes
   * the practice actually uses — the round-7 R7-4 metric, and the number the
   * round-8 target (≥80%) is set on.
   *
   * It exists because the per-merge counters beside it measured a shape the
   * practice evolved past. `campaignGateStated` counts the compressed
   * `campaign gate PR N/M:` line and nothing else, and scored 6 of 43 campaign
   * merges over 2026-08-13..25 — while adjudication of those same transcripts
   * found the gates' entire CONTENT present, moved into closing gates by a
   * topology change: the dominant campaign form is now ONE PR PER SESSION,
   * chained by `/checkpoint-handoff`, and in a single-merge session the per-merge
   * gate and the closing gate are the same statement, reasonably said once.
   *
   * The four shapes, in the order `gatedBy` reports them — see there for what
   * each one is and why it counts.
   *
   * THE PER-MERGE COUNTERS ARE KEPT, not replaced: `campaignGateStated` and
   * `splitCheckStated` are how rounds 5 through 7 are comparable to round 8, and
   * a metric that changes definition and name in the same round cannot be
   * compared to its own history. This is a fourth number, not a redefinition.
   */
  gated: boolean;
  /**
   * WHICH of the four shapes gated this merge, or null for none.
   *
   * `gate` — an ASSOCIATED per-merge gate line: `gate-campaign`,
   *   `gate-review-floor` or `gate-split-check`. The mandated per-merge form,
   *   and what the existing counters count.
   * `closing-single` — the merge is the ONLY merge of its session, the session
   *   is a campaign, and it stated a CLOSING gate. The PR-per-session form: one
   *   combined line ("Closing gate (campaign session): PR 2/4 — muninn #468 …
   *   reviewed by 3-angle opus-finder fan-out … Only PR landed this session"),
   *   which is a sanctioned shape rather than a waiver — claude-skills'
   *   `global/CLAUDE.md` mandates it for these sessions, see
   *   `PIPELINE_MARKERS_SOURCE`. Session-scoped by construction: with two merges
   *   in the session a single closing gate cannot say which one it is for, so it
   *   counts for NEITHER and both fall back to the associated line.
   *   `rows.length` is the session's WHOLE merge history, not the window's slice
   *   of it — the same population `indexInSession` is counted over, so a window
   *   boundary cannot turn a two-merge session into a one-merge one.
   * `triviality` — an associated triviality line. The floor's own stated
   *   exemption is a decision about this merge, which is what a gate is.
   *
   * `closing-enumerated` — a CLOSING gate that enumerates several PRs and names
   *   a MECHANISM beside this one: "closing gate: acme #10 reviewed by
   *   code-reviewer (empirical); acme #11 reviewed by a 3-angle opus-finder
   *   fan-out". It is the STRONGER form of the per-merge line, not a weaker one
   *   — it says what reviewed each PR, by name, in one auditable sentence — and
   *   the ledger used to throw it away: the PR-scoped rescue admits only a line
   *   naming exactly ONE `#N`, so a line naming four scoped to nothing and all
   *   four merges read as ungated. Six merges in the round-9 window are this
   *   shape (mimir `blogs/2026-09-10-shipping-pipeline-review-9.mdx`, finding 2),
   *   counted across BOTH hosts; this laptop's corpus holds three of them
   *   (huginn #129, muninn #531 and huginn #131 — the third recovered in fix
   *   round 1, when the item split stopped cutting `incl.` in half).
   *   Unlike `closing-single` it is not session-scoped and puts no bound on the
   *   session's merge count — the enumeration says WHICH merges it covers, which
   *   is exactly what a single closing gate in a two-merge session cannot.
   *   The mechanism requirement is per PR, not per line: a PR the enumeration
   *   merely lists takes the association (so the quote is on the row and the
   *   auditor can read it) and NOT the gated verdict.
   *
   * `ceremony-check` is NOT one of them, for the reason it is a separate kind at
   * all: "ceremony check: 11 lines of behavior" is a CHANGE-SIZE decision and
   * says nothing about whether this merge was gated.
   */
  gatedBy: "gate" | "closing-single" | "closing-enumerated" | "triviality" | null;
  /**
   * WHICH CHANNEL THE GATE WAS STATED IN — `command`, `prose`, `both`, or null
   * for a merge with no gate at all (v13, round-10 R10-1).
   *
   * The R9-1 deny hook put the mandated line on the merge command as a leading
   * `# gate:` comment. The round-10 audit measured the adoption on the macpro +
   * mini population as 43 of 43 merge invocations carrying it (mimir
   * `blogs/2026-09-18-shipping-pipeline-review-10.mdx`); re-measured on this
   * laptop's own transcripts over the same window it is 39 of 51 `merge-cmd`
   * rows, which is what a single-host rebuild will read. Either way the ledger,
   * reading prose only, scored a coverage the mechanism was already meeting.
   *
   * REPORTED, NEVER SUMMED AWAY. The prose statement stays mandatory: it is
   * what a person reading the session sees, and it is the channel the older
   * rounds' numbers were built from. So the compliance counts carry both shares
   * (`gatedByCommand`, `gatedByProse`) beside `gatedMerges` rather than one
   * total, and a merge gated in both channels is in both counts. The mandate
   * asks for both, so `both` is the compliant answer and the common one.
   *
   * A command gate is an IDENTITY, not an association: it carries the merge's
   * own `tool_use_id`, so it needs no window and cannot be handed to a
   * neighbouring merge. It is read off the events BEFORE anything is associated
   * and never enters the association at all (`buildPipelineLedger`), which is
   * what keeps the prose side identical to v12.
   *
   * READ OFF THE GATES THIS ROW'S VERDICT RESTS ON, so it is null wherever
   * `gatedBy` is. The channel's own adoption share is `gatedByCommand` /
   * `gatedByProse`, which count every stated gate — see there for the one shape
   * the two readings disagree on.
   *
   * IT COUNTS TOWARD `gated` ONLY ON A `merge-cmd` ROW THAT MERGED (fix rounds
   * 1 and 3). A comment on an invocation whose `gh pr merge` was denied or
   * failed states a gate for a merge that did not happen; the PR may well have
   * been merged in the UI afterwards, and git confirming it does not make the
   * denied command's comment its gate. The gate stays on the row as evidence and
   * is not counted.
   */
  gateChannel: GateChannel | null;
  /** A session-level fact, not an associated one — see `buildPipelineLedger`. */
  ciPaused: boolean;
  review: ReviewState;
  /** A verdict landed, or a typed /code-review was associated with this merge. */
  reviewed: boolean;
  /** Landed with no review evidence and no stated exemption. */
  unreviewed: boolean;
  /**
   * `unreviewed` AND the review floor was never stated in any of its forms. The
   * alarm — and the only number here that must never be wrong in the quiet
   * direction, which is why every input to it is a per-merge association.
   */
  silentUnreviewed: boolean;
  /**
   * The `rebuild-check-missing` silence flag (v24): a merge carrying a campaign
   * gate with no rebuild-check row for its PR earlier in its session. See
   * `silenceFlags`.
   */
  rebuildCheckMissing: boolean;
  /**
   * The `rebuild-unmatched` silence flag (v30): the same campaign merge, whose
   * only fix-round evidence pairs weakly (unscoped, branch, commit or targetless).
   * Exclusive with `rebuildCheckMissing`.
   */
  rebuildUnmatched: boolean;
  /**
   * 1-based position of this merge within its session's WHOLE merge history, by
   * time — not within the report's window. "The session's 2nd PR" is what the
   * split check is triggered by, and a window-relative index made the same merge
   * the session's 6th under one `--since` and its 4th under another.
   */
  indexInSession: number;
}

/**
 * WHETHER THE REVIEW FLOOR WAS STATED FOR THIS MERGE — the one predicate behind
 * every "floor stated" number, on every surface.
 *
 * It exists because there were two copies of it. The compliance tile counted
 * `floor`, `campaign` and `closing`; the campaign CARD counted `floor` and
 * `campaign` and silently omitted the third, so a PR-per-session campaign whose
 * combined closing gate the ledger accepted read "Floor stated 0/1" on its card
 * while the same merge sat inside the window's numerator. Two numbers, one
 * question, and the card's was the one an auditor reads per campaign.
 *
 * STATED-OR-NOT, and `skip` is deliberately not stated: a triviality line is the
 * floor's own EXEMPTION, a decision not to review rather than the floor being
 * met. Folding it in here would make "floor stated" unable to distinguish a
 * reviewed merge from a merge someone decided not to review. The window-level
 * surfaces give it a bucket of its own (`PipelineCompliance.reviewFloorSkipped`,
 * the tile and the report row beside the floor's), and so does the card
 * (`CampaignCard.reviewFloorSkipped`, printed beside "Floor stated").
 *
 * The three forms and why each one counts are on `PipelineMerge.floorStatedBy`.
 * Not every `floorStatedBy` comparison in this codebase is this question:
 * `renderPipelineMarkdown`'s floor CELL and `pipelineview.ts`'s `byCampaign` both
 * ask which FORM was used, which is a different question with a different answer.
 */
export function reviewFloorStated(m: Pick<PipelineMerge, "floorStatedBy">): boolean {
  return (
    m.floorStatedBy === "floor" || m.floorStatedBy === "campaign" || m.floorStatedBy === "closing"
  );
}

/**
 * Whether this merge's exemption was stated INSIDE its campaign gate
 * (`campaign gate PR 4/4: review skipped: …`, v30) rather than on a standalone
 * triviality line. The floor cells print `campaign + skip` for it, after the
 * floor line's mark when the merge has one: the `gates.triviality` row they
 * key the exemption mark on is empty here.
 */
export function campaignGateSkipped(m: Pick<PipelineMerge, "floorStatedBy" | "gates">): boolean {
  const g = m.gates["gate-campaign"];
  return m.floorStatedBy === "skip" && !!g && CAMPAIGN_GATE_SKIP_RE.test(g.quote);
}

/** One campaign's card: the merges of one fable-orchestrate session. */
export interface CampaignCard {
  sessionId: string;
  sessionTitle: string | null;
  project: string;
  startedAt: string;
  endedAt: string;
  merges: number;
  /** The highest "PR N/M" index and its stated total, when one was stated. */
  campaignIndex: number | null;
  campaignTotal: number | null;
  /**
   * This campaign's merges that stated the floor — counted with the SAME
   * predicate as the window-level number beside it (`reviewFloorStated`), which
   * is the point: the card omitted the `closing` form until PR5 and read 0/1 on
   * exactly the PR-per-session campaigns the compliance tile counted as stated.
   */
  reviewFloorStated: number;
  /** Merges exempted by a stated triviality, standalone or inside the campaign gate. */
  reviewFloorSkipped: number;
  splitCheckStated: number;
  reviewed: number;
  silentUnreviewed: number;
  /**
   * Findings across every verdict associated with this campaign's merges.
   *
   * A verdict that reported no count contributes 0 (see `ReviewState.findings`),
   * so a low number is "the reviewers found little OR did not say", never
   * "nobody reviewed" — `reviewed` is the field that answers that.
   */
  findings: number;
  /** Verdicts with no closing `Verdict: N findings` line (v29) — see `ReviewState.verdictMissing`. */
  verdictMissing: number;
  closingGate: boolean;
  /**
   * Whether this campaign ran entirely BEFORE the compressed campaign line was
   * standardized (`PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`). While true, "no
   * campaign gate" and "no closing gate" mean the phrase did not exist yet, and
   * every surface must render them as NO DATA rather than as a violation.
   */
  preStandardPhrase: boolean;
  ciPaused: boolean;
}

/** The three compliance numbers the audit rounds were spent computing by hand. */
export interface PipelineCompliance {
  merges: number;
  /**
   * Merges the ledger knows landed — the DENOMINATOR for every review number
   * below it. A composition that was never confirmed and a merge whose result
   * was lost cannot be reviewed-or-not; counting them in the denominator
   * understated every review percentage by whatever share of the window they
   * happened to be.
   */
  landed: number;
  /** Same as `landed`; kept because callers and tests already read this name. */
  merged: number;
  mergeUnconfirmed: number;
  /** Merges whose own result said ENQUEUED and nothing has confirmed yet (v27). */
  mergeQueued: number;
  composedUnconfirmed: number;
  /**
   * PRs the confirm export says the user merged in the window that no session
   * recorded (`landed-unledgered`, R13-3). BESIDE `merges`, never in it or in
   * any other count (fix round 1): the ledger has no gate or review evidence
   * about them, and `merges` divides the landed and unconfirmed shares.
   */
  landedUnledgered?: number;
  /**
   * Review launches in the window credited to no row although a PR their
   * target names landed (round-16 R16-2, `placeOnUnledgered`). Absent from an
   * older payload.
   */
  reviewLaunchesUncredited?: number;
  /** The floor stated in any of its forms — see `reviewFloorStated`, the predicate. */
  reviewFloorStated: number;
  /** ...and the floor's stated EXEMPTION ("review skipped: docs-only"), separately. */
  reviewFloorSkipped: number;
  splitCheckStated: number;
  reviewed: number;
  unreviewed: number;
  silentUnreviewed: number;
  /** Sessions that reached a 2nd merge — the split check's countable trigger. */
  sessionsPast2ndPR: number;
  /** ...of which stated a split check at or after that 2nd merge. */
  sessionsWithSplitCheck: number;
  /**
   * Landed merges made in campaign mode — the DENOMINATOR of the campaign gate
   * line, which is a rule about campaign merges only. An ad-hoc merge that never
   * stated one is compliant, so counting it here would make every ad-hoc week
   * look like a campaign violation.
   */
  campaignLanded: number;
  /**
   * ...of which carried the mandated compressed campaign line (`gate-campaign`).
   * Counted from the ASSOCIATED gate rather than from `floorStatedBy`, which
   * reports `floor` when a campaign merge stated the long form as well — both
   * are compliant for the review floor, but only the compressed line satisfies
   * the per-merge campaign statement this counts.
   */
  campaignGateStated: number;
  /**
   * Landed merges with a gate stated in ANY of its four shapes — see
   * `PipelineMerge.gated`, which is the canonical account. Counted over
   * `landed`, like every other review-side number here.
   *
   * A COUNT and not a percentage on any surface, and `gatedMerges` beside
   * `landed` is what a tile prints. Three of the four shapes rest on
   * `gate-campaign` and `gate-closing`, which are the two associable kinds with
   * NO measured precision population — see `PRECISION_BEARING_GATE_KINDS` for
   * why that bars a percentage, and note that a derived verdict cannot borrow a
   * bar its own inputs were never measured against.
   */
  gatedMerges: number;
  /**
   * ...AND THE CHANNELS BESIDE IT (round-10 R10-1), which is the whole point of
   * splitting them: the gate moved onto the merge COMMAND while these numbers
   * read prose only, so a window can say how much each channel carries instead
   * of losing one of them.
   *
   * `gatedByCommand` — landed merges holding CREDITED command evidence of any
   *   gate kind: a `# gate:` comment on one of the row's own `gh pr merge`
   *   commands, on a row that is a `merge-cmd` and landed — or, since v19, on
   *   the `pbcopy` command that composed a confirmed composed row's message.
   * `gatedByProse` — landed merges holding an ASSOCIATED prose gate of any kind.
   *
   * "ANY KIND" IS THE VERDICT'S KINDS (fix round 4) — `GATING_GATE_KINDS`, i.e.
   * every associable kind but `ceremony-check`, which is a change-SIZE decision
   * and is not one of the four shapes `gatedBy` folds. Counted over all of
   * `gates` instead, a landed merge whose only gate was a ceremony check scored
   * in a channel and in no verdict, which is a disagreement shape nothing below
   * declares and nothing above intends: these count a different QUESTION about
   * the same population, not a different population.
   *
   * THEY OVERLAP AND DO NOT SUM TO `gatedMerges`. A merge whose campaign line
   * rode on its command and whose split check was stated in prose is in both,
   * and a sum would count it twice.
   *
   * ...AND THEY ARE NOT SUB-SHARES OF IT EITHER (fix round 3). They count the
   * CHANNEL'S ADOPTION over landed merges — "how is the practice stating its
   * gates" — while `gatedMerges` counts the VERDICT. So they disagree on EXACTLY
   * ONE shape: a landed merge whose only gate is a closing gate that covers no
   * merge (a session that merged twice, where a single closing gate cannot say
   * which merge it is for) states a gate in a channel and is not gated by it.
   * Measured over this laptop's whole corpus at the round-3 rebuild, 996 rows
   * (996 on the 2026-09-19 rebuild): ONE such row on the prose side (muninn
   * #466) and none on the command side.
   */
  gatedByCommand: number;
  gatedByProse: number;
  /**
   * THE FIX-ROUND VERIFY NUMBERS (round-9 R9-2), all four over the same
   * deduplicated population and none of them per-merge.
   *
   * `verifyStatements` — the RAW count, before any deduplication: every verify
   *   statement parsed out of the window's rows, passes and skips alike. It is
   *   here because the dedup below got stricter in v13 and a fold nobody can
   *   see is a number nobody can check — the gap between this and
   *   `verifyRounds + verifySkips` IS the over-statement.
   * `verifyRounds` — stated verify PASSES in the window, counted per STATEMENT
   *   rather than per row (`parseVerifyStatements`: a recap line restates
   *   several rounds and each one is a round) and deduplicated per (session,
   *   normalized PR scope, round, pass-or-skip, findings, defects) with the
   *   LAST statement winning — see `verifyStatementKey`. Since v43 a line that
   *   ties an earlier one and answers another pass counts too
   *   (`separateVerifyLines`). A session recap
   *   re-emits its verify lines and each re-emission is its own
   *   `pipeline_event` row.
   * `verifySkips` — stated SKIPS ("verify pass skipped: comments only", and the
   *   same decision wearing the pass branch's bracket), deduplicated the same
   *   way. A separate number rather than a subtraction: a skip is a stated
   *   decision, not a round that found nothing.
   * `verifyWithDefectSlot` — passes whose statement states `X findings, D
   *   defects` in the mandated adjacency (`parseVerifyStatements`).
   * `verifyDefectRounds` — ...of which state D > 0.
   * `verifyInertFolded` — ...of which reached their D by ABSORBING a separately
   *   stated inert-fix count (`0 defects, 2 inert fixes`). The contract counts
   *   an inert fix inside D, so the fold is correct and it is also invisible:
   *   without this number a reader cannot tell a round that stated `2 defects`
   *   from one the parser summed to 2. `docs/api.md` promises it is observable.
   *
   * THE INJECTION RATE IS `verifyDefectRounds / verifyWithDefectSlot`, and it
   * is UNDEFINED while the slot is empty — which is the number's whole point.
   * The round-9 audit could not measure it at all: the line's first number is
   * *findings*, a verify pass returns findings essentially always (217 of 218
   * parsed lines), and 121 of 221 lines said neither "a defect was injected"
   * nor "no production defect" in any form a regex reads. So the denominator
   * here is deliberately NOT `verifyRounds`: dividing by every round would
   * report a falling injection rate as the slot rolls out, which is the
   * instrument measuring its own adoption.
   */
  verifyStatements: number;
  verifyRounds: number;
  verifySkips: number;
  verifyWithDefectSlot: number;
  verifyDefectRounds: number;
  verifyInertFolded: number;
  /**
   * v15 (round-11 R11-5): passes stating `D defects (I injected)`, and of
   * those the ones with I > 0. THE INJECTION RATE ON I is
   * `verifyInjectedRounds / verifyWithInjectedSlot`, undefined while the slot
   * is empty for the reason `verifyDefectRounds` gives; the D-rate beside it
   * keeps counting pre-existing defects a pass found, which is what made it
   * overstate injection. A round whose restatements disagree about the slot
   * keeps the last slotted I, whatever the order (fix round 2).
   */
  verifyWithInjectedSlot: number;
  verifyInjectedRounds: number;
  /**
   * INJECTION PER ITEM (v33, ruling E2), over the passes stating both `K
   * items` and `(I injected)`: `verifyItemRounds` of them, ΣK
   * `verifyItemsSum`, ΣI `verifyInjectedSum`. ΣI/ΣK is the per-item rate,
   * undefined while ΣK is 0. The two breakdowns split the same population by
   * `batch B` (`none`, `1`–`4`, `5+`) and by K (`1`, `2`, `3`, `4–6`, `7+`).
   * The per-round rate above is unchanged.
   *
   * A PAGE CORRECTION (v37, round-17 D2) stays out of ΣK, ΣI and both breakdowns:
   * its K counts claims with no cap, not findings a fix set out to close. It stays
   * in every per-round count above, as any stated pass does, and is counted apart
   * in `verifyPageCorrectionRounds`, with its ΣK and ΣI over the lines stating them.
   */
  verifyItemRounds: number;
  verifyItemsSum: number;
  verifyInjectedSum: number;
  verifyByBatch: InjectionBucket[];
  verifyByItems: InjectionBucket[];
  verifyPageCorrectionRounds: number;
  verifyPageCorrectionItems: number;
  verifyPageCorrectionInjected: number;
  /**
   * The fix loop's two stated decisions (v21, round-12 R12-5), each counted
   * per DECISION over the window (`countFixLoopDecisions`): a reworded
   * restatement of one decision counts once. `classChecks` — "class check:
   * round 3 on … — enumerating the state space / deferring to follow-up";
   * `rebuildChecks` — "rebuild check: PR N — D decisions, S slice-changing —
   * …". Counts, never shares: neither has a population it is a rate over yet.
   */
  classChecks: number;
  rebuildChecks: number;
  /**
   * v24 (ruling C2): rounds stating a scope (`<repo> #N` or a slice), and
   * rounds stating `K items`, over the deduplicated rounds and skips.
   */
  verifyScoped: number;
  verifyWithItems: number;
  /** The two silence flags (v24), counted — see `silenceFlags`. */
  verifyUnstated: number;
  rebuildCheckMissing: number;
  /**
   * v30 (issue #251): verify launches and campaign merges whose only evidence
   * is a weak or targetless pair, reported instead of flagged or cleared.
   */
  verifyUnmatched: number;
  rebuildUnmatched: number;
  /**
   * v33 (ruling E1): re-check lines parsed (`recheckStatements`) and the same
   * deduplicated per (session, scope, round, batch) (`rechecks`). The line is
   * optional since v39 (round-20 D1), so no flag counts a missing one.
   */
  recheckStatements: number;
  rechecks: number;
}

/** One bucket of `verifyByBatch` / `verifyByItems` (v33). */
export interface InjectionBucket {
  bucket: string;
  /** Passes in the bucket, each stating K and I. */
  rounds: number;
  /** ...of which state I > 0. */
  injectedRounds: number;
  /** ΣK. */
  items: number;
  /** ΣI. */
  injected: number;
}

/** The bucket labels, in print order. */
export const INJECTION_BATCH_BUCKETS = ["none", "1", "2", "3", "4", "5+"] as const;
export const INJECTION_ITEM_BUCKETS = ["1", "2", "3", "4–6", "7+"] as const;
const batchBucket = (b: number | null): string => (b === null ? "none" : b >= 5 ? "5+" : String(b));
const itemsBucket = (k: number): string => (k >= 7 ? "7+" : k >= 4 ? "4–6" : String(k));

export interface PipelineLedger {
  merges: PipelineMerge[];
  campaigns: CampaignCard[];
  compliance: PipelineCompliance;
  windowSec: number;
  afterPenalty: number;
  /** Null only when the caller did not measure it — see `MarkersVersionSpread`. */
  markersVersion: MarkersVersionSpread | null;
  /** What a fix loop left unsaid (v24) — see `silenceFlags`. */
  silences: SilenceFlag[];
}

/**
 * One stated-nothing fact (v24): a verify brief or a campaign merge with no
 * line — or (v30) one whose evidence pairs only weakly, `*-unmatched`.
 */
export interface SilenceFlag {
  kind: "verify-unstated" | "rebuild-check-missing" | "verify-unmatched" | "rebuild-unmatched";
  sessionId: string | null;
  /** The verify launch's or the merge's. */
  timestamp: string;
  /**
   * A merge-keyed flag's row `windowAt` (round-20 P4), present only where it
   * differs from `timestamp`: the flag is windowed by it, so a row reported
   * in its merge's window keeps its flags.
   */
  windowAt?: string;
  /** The verify brief's `Review target:` refs, or the merge's `#N`. */
  target: string;
}

/**
 * How a merge's gate/review classification reads in one cell of the report.
 * Exported so the CLI and (later) the dashboard cannot invent two vocabularies
 * for the same three states.
 */
export const GATE_MARKS = {
  present: "yes",
  absent: "—",
  exempt: "skip",
} as const;

const CAMPAIGN_TOTAL_RE = /\bPR\s*\d+\s*(?:\/|\s+of\s+)\s*(\d+)\b/i;

/**
 * A campaign gate whose first clause is the triviality line (v30): `campaign
 * gate PR 4/4: review skipped: <why>; split check: …` (example-org meadow-muninn
 * #11). The merge is exempt, as under a standalone `review skipped:`.
 */
const CAMPAIGN_GATE_SKIP_RE =
  /\bcampaign[ \t]+gate[ \t]+PR[ \t]*\d+[ \t]*\/[ \t]*\d+(?:[ \t]*\([^()\n]{0,80}\))?[*_]{0,3}[ \t]*:[ \t]*[*_]{0,3}[ \t]*(?:review[ \t]+skipped|triviality(?:[ \t]+line)?)[*_]{0,3}[ \t]*:/i;

/**
 * The merge VERB as the three words it is — spelled once, and read both as the
 * locator regexes derived from it (where the scan below starts) and as the span
 * the scan skips before it looks at anything.
 *
 * Deliberately NOT the extractor's verb reader: that one is `mergeVerbs` in
 * `pipeline-markers.ts` (markers v27), which also reads the number, and which
 * cannot live here (this module is the one the markers module imports, not the
 * other way round). What IS mirrored is a COMMAND-POSITION anchor, because the
 * ledger needs the same rule for the same reason — see `MERGE_VERB_AT_CMD_RE`.
 */
const MERGE_VERB = ["gh", "pr", "merge"] as const;
/** The verb starting exactly at the offset a caller handed in. */
const MERGE_VERB_HERE_RE = new RegExp(`^${MERGE_VERB.join("\\s+")}`);
/**
 * The verb at COMMAND POSITION — line start, after `;` `&&` `||` `|` `(`
 * `` ` `` `{`, or after a `then`/`do`/`else` keyword — the anchor the
 * extractor's verb regex spelled through markers v26, mirrored rather than
 * imported. Since v27 a stored `merge-cmd` may be a `gh api` call or have a
 * flag between the words; this anchor finds no verb there, so no `--subject`
 * is read off such a row (a `gh api` merge takes none).
 *
 * Used only when no `verbAt` was handed in, i.e. by the ledger's own confirm
 * side over a stored 512-byte quote. Taking the FIRST literal `gh pr merge` in
 * that window instead took PROSE: a quote whose ~64-byte lead reads "…the row a
 * gh pr merge writes" made the real verb look like a SECOND merge, the walk
 * stopped on it, and the subject was lost — which drops `confirmMerge` back to
 * `(repo, prNumber)` alone, exactly the reuse class the subject comparison
 * exists to catch. Latent when found (0 of the 751 stored quotes are affected)
 * and wrong regardless.
 */
const MERGE_VERB_AT_CMD_RE = new RegExp(
  `(?:^|[\\n;&|(\`{]|\\b(?:then|do|else)[ \\t])[ \\t]*${MERGE_VERB.join("\\s+")}`,
);

/** Whitespace, the token separator of the scan below. */
const WS_RE = /\s/;

/** The glued spelling of the subject flag, `--subject=VALUE`. */
const SUBJECT_EQ = "--subject=";

/** Shell metacharacters that END one command stage and begin the next. */
const STAGE_BREAK_CHARS = ";&|";

/**
 * The end of the command SUBSTITUTION starting at `at` (`$(…)` or a backtick
 * pair), or null when nothing starts there.
 *
 * A substitution is ONE word to the shell however many stage characters,
 * newlines and quotes it contains, so both the token scan and the stage test
 * have to jump it whole. `--body $(git log | head -1) --subject "Real (#9)"`
 * otherwise reads the `|` as the end of the merge's arguments and answers NULL
 * for a subject that is plainly there — the fail-to-NULL direction, found in the
 * round-6 audit's extractor review (FD1).
 *
 * `$(` NESTS and quotes inside it are still quotes, so both are tracked;
 * backticks do not nest (`sh` requires `\``-escaping to nest them) and are read
 * as a flat pair. Unterminated either way runs to the end of the text, which
 * ends the scan rather than pretending the rest is arguments.
 */
function substitutionEnd(text: string, at: number): number | null {
  const c = text[at]!;
  if (c === "`") {
    const close = text.indexOf("`", at + 1);
    return close < 0 ? text.length : close + 1;
  }
  if (c !== "$" || text[at + 1] !== "(") return null;
  let depth = 0;
  let i = at + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      i = close < 0 ? text.length : close + 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

/**
 * A token that is nothing but a REDIRECTION — `2>&1`, `>/dev/null`, `<in.txt`,
 * `&>log`, `2>>err`. Optional source fd (or `&` for both), the operator, an
 * optional `&`-duplication target, and an optional glued file word that may not
 * itself contain a stage character.
 *
 * It exists because `&` is in `STAGE_BREAK_CHARS` and `2>&1` is not a stage
 * break: merges in this corpus are routinely run as `gh pr merge … 2>&1 | tail
 * -3`, and reading the redirect as the end of the arguments dropped the
 * `--subject` of anything written after it (FD2, the fail-to-NULL twin of the
 * substitution case above). The trailing character class is what keeps
 * `2>&1|tee` a break: a real break glued to a redirect is still a break.
 */
const REDIRECT_TOKEN_RE = /^(?:\d+|&)?(?:>>?|<)(?:&\d*-?)?[^\s;&|]*$/;

/**
 * Does this raw argument token carry a stage break — a `;`, `&` or `|` outside
 * quotes? `--squash&&gh` does; `--subject "a && b (#1)"`, `$(git log | head -1)`
 * and `2>&1` do not.
 *
 * `(` and `` ` `` are deliberately NOT in the set even though they open a
 * command position: `--body $(pbpaste)` does not END the merge's arguments, and
 * treating it as a break would drop a `--subject` written after it.
 */
function opensNewStage(raw: string): boolean {
  if (REDIRECT_TOKEN_RE.test(raw)) return false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '"' || c === "'") {
      const close = raw.indexOf(c, i + 1);
      // Unterminated: everything after it is quoted text, not shell syntax.
      if (close < 0) return false;
      i = close;
      continue;
    }
    const sub = substitutionEnd(raw, i);
    if (sub !== null) {
      i = sub - 1;
      continue;
    }
    if (STAGE_BREAK_CHARS.includes(c)) return true;
  }
  return false;
}

/**
 * One shell-ish argument token of `text` starting at `at`, as a raw span.
 *
 * Quote-aware only for the BOUNDARY: a quoted region cannot end a token, which
 * is the whole point — `--body "… --subject 'x (#42)' …"` is ONE token, so the
 * `--subject` inside it is text and not a flag. The VALUE rule is
 * `argValue` below and is deliberately dumber.
 *
 * Command SUBSTITUTIONS bound a token the same way, and for the same reason:
 * `$(git log | head -1)` is one word, whitespace and pipe and all. See
 * `substitutionEnd`.
 */
function nextToken(text: string, at: number): { start: number; end: number } | null {
  let i = at;
  while (i < text.length && WS_RE.test(text[i]!)) i++;
  if (i >= text.length) return null;
  const start = i;
  while (i < text.length && !WS_RE.test(text[i]!)) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      const close = text.indexOf(c, i + 1);
      // An unterminated quote runs to the end — the token, and the scan, stop
      // there rather than pretending the rest is a separate argument.
      if (close < 0) return { start, end: text.length };
      i = close + 1;
      continue;
    }
    const sub = substitutionEnd(text, i);
    if (sub !== null) {
      i = sub;
      continue;
    }
    i++;
  }
  return { start, end: i };
}

/**
 * The VALUE a flag's argument token carries: the first quoted segment when it
 * opens with a quote, and the bare word otherwise. Null when a quote never
 * closes.
 *
 * This is the pre-existing `--subject[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))`
 * reading, kept deliberately: it knows nothing about backslash escapes, so
 * `--subject "Fix the \"quote\" bug (#77)"` yields `Fix the \` — not
 * subject-shaped, so the merge stays unnumbered and unmatched. That is the SAFE
 * direction for both readers, and the alternative (unescaping) would start
 * numbering merges from a value the confirm side reads differently.
 */
function argValue(raw: string): string | null {
  const q = raw[0];
  if (q !== '"' && q !== "'") return raw;
  const close = raw.indexOf(q, 1);
  return close < 0 ? null : raw.slice(1, close);
}

/**
 * The `--subject "…"` of ONE merge — the merge's own claim about which commit it
 * is about to write, and the only subject a `merge-cmd` row has. Absent from two
 * thirds of them (the subject is routinely a shell substitution or read from a
 * file), which is why the confirm rule below can only REQUIRE a subject match
 * when there is a subject to match.
 *
 * THE SCAN IS POSITIONAL, and that is the fix it exists for. A regex for the
 * first `--subject` in the command takes one that is TEXT INSIDE another
 * argument — `gh pr merge --squash --body "docs mention --subject 'Land the
 * thing (#42)'" --subject "Real subject (#150)"` answered 42 — so `--subject` is
 * honoured only as a whole, unquoted argument token.
 *
 * ...AND IT IS BOUNDED BY THE MERGE'S OWN STAGE. The walk starts after the verb
 * and stops at the first STAGE BREAK — an unquoted `;`/`&`/`|`, or a newline
 * that is not a `\` continuation — so nothing a later stage says is read as this
 * merge's argument. The bound this replaces was "the next `gh pr merge` token",
 * which was both too narrow in two directions and too wide in one: it could not
 * see a merge glued to its separator (`--squash&&gh pr merge 7 --subject "…"`
 * handed this merge the SECOND one's subject), and it let a `--subject` in a
 * later NON-merge stage through (`&& echo --subject "Fake (#42)"`). A stage
 * break precedes every second merge verb, so the narrower rule is subsumed
 * rather than merely repaired. (5 of the corpus's 771 merge-bearing Bash blocks
 * carry two merge verbs; over the 751 stored quotes the stage bound finds 187
 * subjects and agrees with the pre-v7 reading 751 times of 751 — re-measured
 * 2026-08-13, and it agreed 746 of 746 on the smaller sweep it landed against.)
 *
 * WHAT IS NOT A STAGE BREAK, both added in markers v7 after the round-6 audit
 * found them reading NULL over a subject that is plainly present: a stage
 * character inside a command SUBSTITUTION (`--body $(git log | head -1)`, see
 * `substitutionEnd`) and one inside a REDIRECTION token (`2>&1`, see
 * `REDIRECT_TOKEN_RE`). Both are one word to the shell.
 *
 * EXPORTED for `pipeline-markers.ts`, which reads the same argument to number a
 * merge whose verb carries no number (`subjectPrNumber`). What sharing this
 * buys, exactly: ONE rule for which token is the subject and what its value is,
 * for two facts about the same merge — its commit subject here, its PR number
 * there — so a merge cannot be confirmed against a subject it was numbered from
 * a different reading of. What it does NOT buy is the same INPUT: the markers
 * side hands in the whole command with the verb offset its contract regex found,
 * while this side hands in a stored 512-byte quote and lets `verbAt` default to
 * `MERGE_VERB_AT_CMD_RE` — the same command-position rule, over a window whose
 * lead may be prose. The dependency runs markers → ledger, as `CAMPAIGN_SKILL`
 * already does, because this module imports only `stripWorktree` (a string
 * function, from a module that imports nothing of this pipeline) and so cannot
 * close a cycle.
 */
export function mergeSubjectArg(text: string, verbAt?: number): string | null {
  let at = verbAt;
  if (at === undefined) {
    const m = MERGE_VERB_AT_CMD_RE.exec(text);
    if (!m) return null;
    // The offset of the VERB, not of the match: the anchor CONSUMES the
    // separator it hangs off, so the offset of `gh` is unpicked from the match.
    at = m.index + m[0].indexOf("gh");
  }
  // The verb itself, skipped by LENGTH rather than by counting three tokens —
  // otherwise `gh pr merge&&gh pr merge 7 …` spends its whole opening skip on
  // the glued token and never sees the second merge at all.
  const verb = MERGE_VERB_HERE_RE.exec(text.slice(at));
  let prevEnd = at + (verb ? verb[0].length : 0);
  let wantValue = false;
  for (let tok = nextToken(text, prevEnd); tok; tok = nextToken(text, tok.end)) {
    if (endsTheStage(text, prevEnd, tok.start)) return null;
    const raw = text.slice(tok.start, tok.end);
    // A QUOTED TOKEN IN VALUE POSITION IS READ BEFORE THE STAGE TEST (fix round
    // 2). `nextToken` does not break on the `;` that follows a closing quote —
    // a quoted span cannot end a token — so the subject of a merge inside a
    // COMPOUND arrives as one token carrying its own terminator:
    // `--subject "K (#551)";` before an `fi`, a `done` or a `}`. Tested for a
    // stage break first, that token aborted the scan and every such merge read
    // NULL. It is latent no longer than the anchor above is: `then`/`do`/`{`
    // joined `MERGE_VERB_AT_CMD_RE`'s command positions in this same round, so
    // the shapes the widening admits are exactly the shapes this dropped.
    //
    // ONLY WHEN IT OPENS WITH A QUOTE: a BARE `;` after `--subject` is not a
    // value the shell would pass, and reading it as the subject would invent
    // one. `argValue` takes the first quoted segment, so the trailing `;` never
    // reaches the value.
    //
    // BOTH SPELLINGS REACH IT (fix round 3). The value of `--subject=…` rides in
    // the SAME token as the flag, so the shortcut has to be asked of that
    // token's value half too: a merge written `--subject="K (#551)";` inside an
    // `if`/`then` or a `{ … }` read NULL, the `;` after the closing quote
    // aborting the scan exactly as it did for the spaced spelling. One
    // `quotedValue` for the two, so they cannot drift apart again.
    const eqValue = raw.startsWith(SUBJECT_EQ) ? raw.slice(SUBJECT_EQ.length) : null;
    const quotedValue = wantValue ? raw : eqValue;
    if (quotedValue !== null && (quotedValue[0] === '"' || quotedValue[0] === "'")) {
      return argValue(quotedValue);
    }
    if (opensNewStage(raw)) return null;
    if (wantValue) return argValue(raw);
    if (raw === "--subject") wantValue = true;
    else if (eqValue !== null) return argValue(eqValue);
    prevEnd = tok.end;
  }
  return null;
}

/**
 * Does the whitespace GAP between two tokens end the stage? A newline does —
 * unless the line was CONTINUED (`\` last on it), which is how a long
 * `gh pr merge … \` is written across lines. The exception is not a nicety:
 * measured 2026-08-12, 25 of the 182 subject-bearing stored quotes (13.7%) state
 * their `--subject` on a continued line, and a rule that broke on any newline
 * would drop every one of them.
 */
function endsTheStage(text: string, from: number, to: number): boolean {
  const nl = text.indexOf("\n", from);
  if (nl < 0 || nl >= to) return false;
  // A second newline in the same gap is a blank line: nothing continues it.
  const next = text.indexOf("\n", nl + 1);
  if (next >= 0 && next < to) return true;
  // The gap up to the newline is whitespace by construction, so what remains
  // after trimming it is the previous TOKEN's last character.
  return !text.slice(0, nl).replace(/[ \t]+$/, "").endsWith("\\");
}

/**
 * Milliseconds of an ISO instant, or NaN. Every caller must check: a malformed
 * timestamp otherwise PASSES the window comparisons (every arithmetic
 * comparison against NaN is false, including the `> windowSec` rejection) and
 * then renders as `NaN s` in the report.
 */
const msOf = (iso: string) => Date.parse(iso);
/** `iso` as `toISOString()` spells it, or null (round-20 P4): one spelling for `windowAt`. */
const isoOrNull = (iso: string): string | null => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};
/** The earliest of some ms values, ignoring nulls (and NaN), or null. */
const minMs = (xs: readonly (number | null)[]): number | null => {
  const ok = xs.filter((x): x is number => x !== null && !Number.isNaN(x));
  return ok.length ? Math.min(...ok) : null;
};

/** Two ISO instants, in order, both parseable. */
const bothTimed = (a: number, b: number) => !Number.isNaN(a) && !Number.isNaN(b);

/**
 * A commit subject reduced to what two spellings of the same subject share:
 * whitespace collapsed, case folded. Nothing else — the `(#N)` suffix is part of
 * the identity (it is what the squash merge mints), and stripping punctuation
 * would let two different one-word subjects for the same PR number match.
 */
function normalizeSubject(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Working copies a merge is RUN from that are not the repo it was run ON: the
 * per-session scratch checkouts this pipeline's own agents merge out of.
 *
 * Measured on the production corpus (2026-08-07): one such key, and it cost a
 * whole row — claude-usage #88 was merged as `cd /private/tmp/claude-501/…/
 * scratchpad/ci-lint-fix && gh pr merge 88`, so the ledger keyed the merge on
 * `ci-lint-fix`, reported it as a repo of that name and could not confirm it
 * against agent-usage's git history. A `-R owner/repo` coordinate and an
 * ordinary checkout path are both ANCHORED; a path under a temp root names a
 * directory that no longer exists and never named a repository.
 *
 * `/.claude/worktrees/<id>` needs no entry here: `stripWorktree` folds those
 * onto the checkout they belong to, which is the right answer rather than an
 * unusable one, and `canonRepo` applies it to every key.
 */
const EPHEMERAL_REPO_RE = /^(?:\/private)?\/(?:tmp\/|var\/folders\/)/;

/**
 * Does this repo key name a repository one could point at? See
 * `EPHEMERAL_REPO_RE`. A configured `repoPaths` key is anchored by definition —
 * the operator named it — whatever it looks like.
 */
function repoAnchored(repo: string, aliases?: Map<string, string>): boolean {
  return aliases?.has(repo) === true || !EPHEMERAL_REPO_RE.test(repo);
}

/**
 * Does this repo key name the DIRECTORY ABOVE a repository rather than a
 * repository? The round-9 R9-5 residual — see `PipelineMerge.repoKeyUnresolved`.
 *
 * "Above" is measured against the two things the ledger can check: the session's
 * own project, and the checkouts the operator configured in `repoPaths`. Both
 * because either alone misses a real row — muninn #513's key is a parent of its
 * session's project and of no configured checkout, and a merge run from a parent
 * directory in a session working elsewhere is a parent of a configured checkout
 * and of no project.
 *
 * STRICT and PATH-ONLY: an `owner/repo` coordinate is never a parent of
 * anything (it is not a path, and `acme/x` is not "above" `acme/x-tools`), and a
 * key EQUAL to a checkout is that checkout. The separator lives inside the
 * prefix so `/a/b` is above `/a/b/c` and not above `/a/bc`.
 */
function parentOfKnownRepo(repo: string, project: string, checkouts: Set<string>): boolean {
  if (!repo.startsWith("/")) return false;
  // A key that IS a configured checkout is a repository, whatever sits under it
  // (fix round 1). `example-org/meadow-api` -> `/acme/meadow-api` with
  // `example-org/e2e` -> `/acme/meadow-api/e2e` configured beside it made the first
  // one read as a mis-key of the second: nesting a checkout inside another is
  // ordinary, and the operator naming a path is what settles it.
  if (checkouts.has(repo) || repo === project) return false;
  // `/` needs the slash it already carries, or the prefix becomes `//` and the
  // root — the widest possible mis-key — is the one directory never flagged.
  const prefix = repo.endsWith("/") ? repo : `${repo}/`;
  if (project.startsWith(prefix)) return true;
  for (const c of checkouts) if (c.startsWith(prefix)) return true;
  return false;
}

/**
 * `config.repoPaths` as the ledger's ALIAS map: every key that names the same
 * checkout resolves to one canonical key.
 *
 * The corpus needs it because one real merge is recorded under two keys — `gh pr
 * merge 313 --repo acme-org/acme-platform-e2e` in one Bash block and the squash
 * message composed in `/Users/rune/source/work/acme-platform-e2e` in another. The
 * CHECKOUT PATH is the canonical side, because it is what the majority of rows
 * already carry and what `merge_confirm` scrapes.
 *
 * BOTH DIRECTIONS AND BOTH CASINGS (round-9 R9-5). Four entries per configured
 * pair: the KEY as written (a `-R owner/repo` slug, usually) and its VALUE path
 * — which is the merge-from-the-checkout spelling of the same repo — plus a
 * case-folded copy of each, because GitHub coordinates are case-INSENSITIVE and
 * a session that typed `gh -R RuneLind/claude-usage` and one that typed
 * `runelind/claude-usage` are one repo. Without the folded copies the two
 * spellings key two ledger rows, one holding the gates and the other the alarm
 * — the same split `repoPaths` exists to close, one casing away.
 *
 * A COLLISION DROPS THE FOLDED ENTRY rather than picking a winner: two
 * configured keys differing only by case, pointing at different checkouts, make
 * the folded spelling ambiguous, and an ambiguous alias resolves a merge into
 * whichever repo `Object.entries` happened to hand over last. Dropping it leaves
 * both exact spellings resolving exactly as before. The EXACT entries are never
 * dropped, so a collision costs only the tolerance.
 */
export function repoAliasMap(repoPaths?: Record<string, string>): Map<string, string> {
  const aliases = new Map<string, string>();
  const folded = new Map<string, string | null>();
  // EVERY configured spelling registers, the already-lowercase ones included
  // (fix round 1). The first cut returned early on `lower === spelling`, so a
  // lowercase key never joined the collision map and `{"acme/widget",
  // "Acme/Widget"}` was WON by the lowercase one instead of dropped — the guard
  // was inert in exactly the collision it was written for.
  const fold = (spelling: string, canonical: string) => {
    const lower = spelling.toLowerCase();
    const prior = folded.get(lower);
    folded.set(lower, prior === undefined || prior === canonical ? canonical : null);
  };
  for (const [key, path] of Object.entries(repoPaths ?? {})) {
    const canonical = path.replace(/\/+$/, "");
    aliases.set(key, canonical);
    aliases.set(canonical, canonical);
    fold(key, canonical);
    fold(canonical, canonical);
  }
  // The folded copies live under a PREFIXED key of their own rather than beside
  // the exact ones, so a fold can never masquerade as an exact configured key:
  // with `{"acme/widget": A, "Acme/Widget": B}` both exact spellings still
  // resolve to their own value while the ambiguous FOLD resolves to nothing.
  // `canonRepoKey` is the only reader of the prefix.
  for (const [lower, canonical] of folded) {
    if (canonical !== null) aliases.set(FOLDED_ALIAS_PREFIX + lower, canonical);
  }
  return aliases;
}

/** Namespace for `repoAliasMap`'s case-folded entries — see there and `canonRepoKey`. */
const FOLDED_ALIAS_PREFIX = "\x1flc:";

/**
 * A HAND-MADE SIBLING WORKTREE, `<checkout>-wt-<name>` (round-10 R10-4).
 *
 * `stripWorktree` folds the `.claude/worktrees/<id>` copies the harness makes;
 * the practice also makes worktrees beside the checkout by hand, and two
 * claude-usage merges (#207, #208) were keyed to muninn for it.
 *
 * NEVER BLINDLY: `foo-wt-bar` folds onto `/…/foo` only where `/…/foo` is a
 * repository this ledger already knows (`repoFoldRoots`), because the
 * alternative is inventing a repository from a string.
 *
 * ANCHORED TO THE LAST SEGMENT and NON-GREEDY, both from fix round 1. Trailing
 * `(?:\/.*)?` folded `/repo/x-wt-a/e2e` — a nested checkout INSIDE a worktree —
 * onto `/repo/x`, merging two repositories' rows; and a greedy head read
 * `/repo/x-wt-a-wt-b` as a worktree of `/repo/x-wt-a`, which is not a root, so
 * the fold it was written for did not happen.
 */
export const SIBLING_WORKTREE_RE = /^(.*?)-wt-[^/]+$/;

/**
 * A WORKTREE DIRECTORY BESIDE THE CHECKOUT, `<parent>/<X>-worktrees/<name>`
 * (v19, round-12 R12-1). The other hand-made shape: huginn #139 merged from
 * `cd …/huginn-worktrees/youtube-ingest-capture-fields` and keyed `muninn #139`
 * on the mini, where that path does not exist and the key fell back to the
 * session's project.
 *
 * NEVER BLINDLY, like `SIBLING_WORKTREE_RE` (fix round 1): `<X>` must be a
 * repository the ledger already knows (`repoFoldRoots`) — the extractor asks
 * its project-root predicate instead. The first cut folded on shape alone, and
 * `muninn-bench-worktrees/<name>` folded onto a `muninn-bench` that exists on
 * no host. Anchored to `<name>` as the LAST segment, for the nested-checkout
 * reason the sibling rule gives.
 */
export const WORKTREES_DIR_RE = /^(\/.*?[^/])-worktrees\/[^/]+\/?$/;

/**
 * A home directory or one of the two levels under it (`~`, `~/source`,
 * `~/source/private`). Measured over the laptop's 35,733 transcripts
 * (2026-10-03): every `cd` that hit the extractor's parent rule (`pipeline-markers.ts`) named either one of
 * these — `~`, `~/source/acme`, `~/source/private` — or a repository three or
 * more levels down (`meadow-console`, `meadow-docker-compose`, `huginn`).
 */
export function isHomeContainer(path: string): boolean {
  return /^\/(?:Users|home)\/[^/]+(?:\/[^/]+){0,2}$/.test(path);
}

/**
 * A temp directory, which names no repo (v31). Per-session state in the
 * opencode reader let `cd $TMPDIR/pr2arun && … gh pr view 353` key session
 * ses_f11bf9db's composition of meadow-e2e-tests #353 to the temp dir.
 */
export const SCRATCH_DIR_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|var\/folders)(?:\/|$)/;

/**
 * A CHECKOUT BESIDE A KNOWN ONE, `<known>-<suffix>` (round-15 R15-5, ruling
 * E6): `nm-ai-grocerybot-pr14`, `nm-ai-grocerybot-gate`, `meadow-api-8359`.
 * `checkouts` is the KNOWN set: configured checkouts and the projects
 * sessions ran in, never a key a `cd` merely named. Folds onto the LONGEST
 * `<known>`, and only when the path itself is neither known nor a configured
 * key — so `meadow-api-claude` and `meadow-e2e-tests-claude` stay what the
 * config or the corpus says they are. The suffix is the last segment's tail.
 *
 * A DIRECTORY ONTO A REPO CHECKOUT ONLY (fix round 1 batch 2): a last segment
 * with a dot past its first character is a file name and never folds
 * (`claude-usage-backup.json`), and `<known>` is a configured checkout or a
 * project that is no home container and no scratch directory — `/Users/rune`,
 * `~/source/acme` and `/private/tmp` are session projects too.
 */
function foldSuffixedCheckout(
  base: string,
  checkouts: ReadonlySet<string>,
  aliases?: Map<string, string>,
): string {
  if (checkouts.has(base) || aliases?.has(base) || aliases?.has(FOLDED_ALIAS_PREFIX + base.toLowerCase())) {
    return base;
  }
  const slash = base.lastIndexOf("/");
  if (base.indexOf(".", slash + 2) >= 0) return base;
  const repoCheckout = (p: string) =>
    checkouts.has(p) && (aliases?.get(p) === p || (!isHomeContainer(p) && !SCRATCH_DIR_RE.test(p)));
  for (let i = base.lastIndexOf("-"); i > slash + 1; i = base.lastIndexOf("-", i - 1)) {
    if (i < base.length - 1 && repoCheckout(base.slice(0, i))) return base.slice(0, i);
  }
  return base;
}

/**
 * The repo key one merge row is filed under: worktree folded (all three shapes),
 * alias resolved, and — failing both — resolved through the alias map's
 * case-folded spelling.
 *
 * The case fold is LAST and never overrides an exact hit, so a configured key
 * decides its own casing (see `repoAliasMap`).
 *
 * `knownRoots` is what makes the worktree folds safe rather than a guess — see
 * `SIBLING_WORKTREE_RE`, `WORKTREES_DIR_RE`, `foldSuffixedCheckout` and `repoFoldRoots`, which is how every caller builds
 * one. A caller with no such set gets the pre-v13 reading exactly.
 * `checkouts` is `foldSuffixedCheckout`'s known set, `knownRoots` when absent:
 * the ledger's roots also hold every key the merge table named, which would
 * make every `<known>-<suffix>` key known.
 */
export function canonRepoKey(
  repo: string,
  aliases?: Map<string, string>,
  knownRoots?: ReadonlySet<string>,
  checkouts: ReadonlySet<string> | undefined = knownRoots,
): string {
  const once = (key: string) => {
    let base = stripWorktree(key);
    if (knownRoots?.size && base.startsWith("/")) {
      let folded = false;
      for (const re of [SIBLING_WORKTREE_RE, WORKTREES_DIR_RE]) {
        const fold = re.exec(base);
        if (fold && knownRoots.has(fold[1]!)) {
          base = fold[1]!;
          folded = true;
          break;
        }
      }
      if (!folded && checkouts?.size) base = foldSuffixedCheckout(base, checkouts, aliases);
    }
    return aliases?.get(base) ?? aliases?.get(FOLDED_ALIAS_PREFIX + base.toLowerCase()) ?? base;
  };
  // TO A FIXED POINT when the suffix fold is on (fix round 1 batch 2): a
  // `-wt-` fold can land on a `<known>-<suffix>` key the ledger's roots hold
  // (`meadow-api-8359-wt-fix` → `meadow-api-8359` → `meadow-api`). Without
  // it — the extractor's `repoKeyResolver` — one pass, as before E6.
  let key = once(repo);
  if (!knownRoots?.size || !checkouts?.size) return key;
  for (let n = 0; n < 8; n++) {
    const next = once(key);
    if (next === key) break;
    key = next;
  }
  return key;
}

/**
 * The repo key an `owner/repo` slug from GitHub (the confirm export) is filed
 * under: the alias map's answer when it has one (`canonRepoKey`), else the one
 * canonical key `repoUrls` maps that slug from, read backwards; else the slug.
 * Two different keys in `repoUrls` for one slug resolve to the slug.
 */
export function slugRepoKey(
  slug: string,
  aliases?: Map<string, string>,
  repoUrls?: Record<string, string>,
): string {
  const direct = canonRepoKey(slug, aliases);
  if (direct !== slug) return direct;
  const want = slug.toLowerCase();
  const keys = new Set<string>();
  for (const [k, v] of Object.entries(repoUrls ?? {})) {
    if (v.toLowerCase() !== want) continue;
    const key = canonRepoKey(k, aliases);
    if (key.toLowerCase() !== want) keys.add(key);
  }
  return keys.size === 1 ? [...keys][0]! : slug;
}

/**
 * The bases a `<checkout>-wt-<name>` sibling may fold onto: the CONFIGURED
 * checkouts (the alias map's path values, canonical by construction) plus the
 * PROJECTS the rows being folded were worked in.
 *
 * ONE FUNCTION, THREE CALLERS (fix round 1). `buildPipelineLedger` built this
 * set inline, so `store.mergesForSessions` — whose own comment claims parity
 * with the ledger's `buildConfirmIndex` — and `store.pipelineRepoKeys` folded
 * neither shape: `/api/merges` showed one merge as two rows and the confirm
 * refresher scraped a worktree path instead of the checkout beside it.
 *
 * WINDOW-WIDE rather than per row, because `canonRepoKey` is a string function
 * with no row in hand: a worktree is only ever made beside a checkout somebody
 * works in, and both sources name one.
 */
export function repoFoldRoots(
  aliases: ReadonlyMap<string, string> | undefined,
  projects: Iterable<string>,
): Set<string> {
  const roots = new Set<string>();
  for (const p of aliases?.values() ?? []) if (p.startsWith("/")) roots.add(p);
  for (const p of projects) if (p.startsWith("/")) roots.add(p);
  return roots;
}

/**
 * A SLUG KEY THAT RESOLVES THROUGH NO ALIAS (v13, round-10 R10-4b) — the other
 * half of `PipelineMerge.repoKeyUnresolved`, which was defined for PATH keys
 * only and so read false on every row of the class it was built for.
 * `RuneLind/samsung-tv-media` sat unflagged in the round-10 window: it is a
 * value in `repoUrls` and a key in `repoPaths` nowhere, so it confirms against
 * no checkout and folds with no path-keyed row of the same repository.
 *
 * ASKED ONLY WHERE AN ALIAS MAP EXISTS. With no `repoPaths` configured at all
 * there is nothing for a slug to resolve THROUGH, and flagging every `-R` merge
 * on such a machine would report a missing config as a per-row residual.
 */
function slugKeyUnresolved(repo: string, aliases?: Map<string, string>): boolean {
  if (!aliases?.size || repo.startsWith("/")) return false;
  return (
    !aliases.has(repo) && !aliases.has(FOLDED_ALIAS_PREFIX + repo.toLowerCase())
  );
}

/**
 * How far apart a composition and another session's landed merge of the same
 * PR may be and still be one merge (fix round 2). Measured 2026-10-03 over
 * both machines' transcripts: the three real cross-session cases are a
 * re-composition 45 min and 20.6 h after the merge (muninn #11, #175) and a
 * composition 11.0 days before it (claude-usage #91, a PR left open); 14 days
 * keeps all three.
 */
const ABSORB_MAX_GAP_MS = 14 * 86_400_000;

/** One deduplicated merge: everything one PR's Bash blocks said about it. */
interface MergeRow {
  key: string;
  /** The precedence winner, for timestamp/host/project/session. */
  ev: LedgerEvent;
  /**
   * The `tool_use_id` of every Bash block this row was built from — what takes a
   * gate event OUT of the prose pool (v13). A comment riding on a block of this
   * merge is a statement in the COMMAND channel whether or not that block ran
   * the merge, so it is never handed to the clock; whether it is evidence is the
   * next field's question.
   */
  toolUseIds: Set<string>;
  /**
   * ...and the `tool_use_id` of every block of this row that RAN `gh pr merge` —
   * what a gate minted off a merge command is matched against (v13). A set
   * because the dedup folds blocks: one PR can be merged, retried and merged
   * again, and each attempt is a block of its own.
   *
   * THE MERGE COMMANDS ONLY, never the composition's block (fix round 3). A
   * `# gate:` comment claims a gate for the invocation it rides on, and the
   * `pbcopy` that composes a squash message merges nothing — it is not what the
   * deny hook reads and not what a merge's own command evidence can be. The
   * union across blocks is still load-bearing for the retried merge; what it
   * may not union in is a block that ran no merge.
   */
  mergeCmdToolUseIds: Set<string>;
  /**
   * ...and the `tool_use_id` of the blocks that COMPOSED this row's squash
   * message and ran no merge (v19, round-12 R12-1). A `# gate:` comment on one
   * of them is the statement for a merge done in the GitHub UI (skills
   * `16b2888`), so it is command evidence for a row that has NO merge command —
   * and only for such a row: where a `gh pr merge` exists, that invocation is
   * what the hook reads and what the gate rides on, as through v18.
   */
  composeToolUseIds: Set<string>;
  /** The CANONICAL repo key — aliases resolved, one per Bash block. */
  repo: string;
  prNumber: number | null;
  mergeOk: boolean;
  /** An attempt of the row was ENQUEUED (markers v27, `merge-queued`). */
  mergeQueued: boolean;
  /** The earliest queued attempt, ms: a confirmation filed before it is not this enqueue landing. */
  queuedMs: number | null;
  /** The composed or announced subject, when the events carry one. */
  subject: string | null;
  /** Every subject the row's events carry — the composition and the `--subject` (v27). */
  subjects: string[];
  via: "merge-cmd" | "squash-composed";
  /**
   * Whether the repo was read out of the COMMAND (a `-R` flag or a `cd`) or
   * named by gh for the PR (markers v38's correction) rather than fallen back
   * to the entry's own project: the event's repo differs from its project and
   * names a repository (`blockRepo`'s `anchored`). The discriminator the
   * cross-block reconciliation below runs on — see `reconcileRepos`.
   */
  repoExplicit: boolean;
  /**
   * When the merge LANDED, for a review launch's forward reach (fix round 2):
   * the earliest `merge-ok` event of the row, else its LATEST attempt or
   * composition. `ev` is the earliest event, which for a merge composed four
   * times before it ran is the first composition, not the merge.
   */
  landMs: number;
  /**
   * The landed PR a cwd-keyed composition was moved to (`moveToLandedPr`,
   * ruling E5), which confirms it.
   */
  landedBy?: LedgerConfirm;
}

/** `landMs` of rows folded into one: the earliest landing, else the latest event. */
const foldLandMs = (rows: { landMs: number; mergeOk: boolean }[]): number => {
  const ok = rows.filter((r) => r.mergeOk).map((r) => r.landMs);
  return ok.length ? Math.min(...ok) : Math.max(...rows.map((r) => r.landMs));
};

/**
 * The repo ONE Bash block was aimed at.
 *
 * A block that composes a squash message and runs `gh pr merge` in the same
 * command produces two events, and the extractor derived their `repo` columns by
 * two different rules — so one real merge could be recorded as two repos and
 * split into two ledger rows, one holding the verdicts and the other holding the
 * alarm. Measured on the production corpus: 27 (session, PR) groups disagreed,
 * among them session 05c4a046's mimir#3, whose SAME `tool_use_id` produced a
 * muninn row with a verdict and a mimir row with none.
 *
 * The rule is EXPLICIT-WINS: an event whose `repo` differs from the entry's own
 * `project` had a `-R` flag, a `cd` or (markers v38) the repo gh named for the
 * PR to read, and one that equals it may simply have fallen back. The merge command is asked first, because its rule (the last
 * `cd` BEFORE the verb) is the one that describes where the merge ran.
 *
 * ...ANCHORED-first, though: WHERE the command ran is not WHICH repo it merged.
 * A `cd` into a per-session scratch checkout (`EPHEMERAL_REPO_RE`) is explicit
 * about a directory that names no repository, and the entry's own project is
 * then the better answer — claude-usage #88, merged out of a `ci-lint-fix`
 * worktree under `/private/tmp`, is the corpus's one case.
 */
function blockRepo(
  cmd: LedgerEvent | undefined,
  comp: LedgerEvent | undefined,
  anchored: (repo: string) => boolean,
): { repo: string; explicit: boolean } {
  const explicit = [cmd, comp].find(
    (e) => e && e.repo && e.repo !== e.project && anchored(e.repo),
  );
  if (explicit) return { repo: explicit.repo!, explicit: true };
  const any = cmd ?? comp!;
  const own = any.repo && anchored(any.repo) ? any.repo : any.project;
  return { repo: own, explicit: false };
}

/**
 * ...and the same rule ACROSS blocks: one merge whose halves landed in two
 * different Bash blocks is still one merge.
 *
 * The same-block fix (PR #116) unified two events sharing a `tool_use_id`. It
 * did not reach the shape one block further apart, which the corpus has: session
 * 05c4a046 composed mimir#2's squash message in one block, standing in muninn,
 * and ran `cd /Users/rune/source/private/mimir && gh pr merge 2` in the next.
 * The composition falls back to the session's own project and the command reads
 * the `cd`, so the two rows key on two repos — and the ledger reported a mimir
 * merge as muninn#2, with the confirmed merge and the composition split apart.
 * `gh` confirms mimir#2 landed at 2026-07-31T10:31:43Z, inside that 15-second
 * span.
 *
 * PRECEDENCE, in order, and each step is a fact about the corpus rather than a
 * preference:
 *
 * 1. CANDIDATES: rows of the same session and the same PR NUMBER whose
 *    timestamps are within `PIPELINE_ASSOC_WINDOW_SEC`, of which AT MOST ONE is
 *    a `merge-cmd`. Two commands naming the same number in two repos are two
 *    merges (repos mint `#N` independently), and a number reused hours apart is
 *    not one merge either.
 * 2. ...and NOR are two blocks that each NAMED a repo of their own, when those
 *    repos are still different after the aliases have resolved. A `-R` flag and
 *    a `cd` are statements, so two of them disagreeing is two merges rather than
 *    one merge described twice — a session that merges `#118` in one repo and
 *    composes `#118`'s message in another inside the same 20 minutes is exactly
 *    the shape a fold would collapse into a single wrong row.
 * 3. ANCHORED repos first: a row whose key names a repository one can point at
 *    beats one whose key is a per-session scratch checkout, whatever else is
 *    true of it (`EPHEMERAL_REPO_RE`).
 * 4. Then CONFIRMED-AND-EXPLICIT, then EXPLICIT, then CONFIRMED, then the
 *    earliest row so the result does not depend on map order. Explicit outranks
 *    a bare `merge-ok` on purpose: a result proves WHERE the command ran, which
 *    is not the same claim as which repo it was aimed at, and the ordering used
 *    to make step 3 unreachable — a confirmed command whose repo had fallen back
 *    to the session's project beat a composition that named one outright.
 *
 * The rows are then FOLDED into one, exactly as two events of one block are:
 * the `merge-cmd` half carries the row, and the composition contributes its
 * subject.
 */
function reconcileRepos(rows: MergeRow[], anchored: (repo: string) => boolean): MergeRow[] {
  const byPr = new Map<number, MergeRow[]>();
  for (const r of rows) {
    if (r.prNumber === null) continue;
    const list = byPr.get(r.prNumber);
    if (list) list.push(r);
    else byPr.set(r.prNumber, [r]);
  }
  const folded = new Map<MergeRow, MergeRow>();
  const dropped = new Set<MergeRow>();
  for (const group of byPr.values()) {
    if (group.length < 2) continue;
    if (new Set(group.map((r) => r.repo)).size < 2) continue;
    if (group.filter((r) => r.via === "merge-cmd").length > 1) continue;
    // Step 2: two blocks that each named their own, still-different repo.
    const named = new Set(
      group.filter((r) => r.repoExplicit && anchored(r.repo)).map((r) => r.repo),
    );
    if (named.size > 1) continue;
    const sorted = [...group].sort((a, b) =>
      a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid),
    );
    const first = msOf(sorted[0]!.ev.timestamp);
    const last = msOf(sorted.at(-1)!.ev.timestamp);
    if (!bothTimed(first, last) || last - first > PIPELINE_ASSOC_WINDOW_SEC * 1000) continue;
    // Steps 3 and 4.
    const pool = sorted.filter((r) => anchored(r.repo));
    const cands = pool.length ? pool : sorted;
    const winner =
      cands.find((r) => r.mergeOk && r.repoExplicit) ??
      cands.find((r) => r.repoExplicit) ??
      cands.find((r) => r.mergeOk) ??
      cands[0]!;
    const cmd = sorted.find((r) => r.via === "merge-cmd");
    const keep = cmd ?? sorted[0]!;
    folded.set(keep, {
      ...keep,
      toolUseIds: new Set(sorted.flatMap((r) => [...r.toolUseIds])),
      // THE KEPT ROW'S MERGE-COMMAND IDS, not a union across the group (fix
      // round 4). A union here reads as the careful spelling and is inert: the
      // group is refused above when it holds more than one `merge-cmd` row, so
      // every other member is a composition, and a composition's set is empty
      // by construction (`dedupeMerges` fills it from `cmd?.toolUseId` alone).
      // With a command in the group `keep` IS that command; with none, `keep`
      // and every sibling carry the empty set. Either way the union equals this.
      // Spelling it as a union invited the reader to believe a composition's
      // block could become a merge's command evidence through this door, which
      // is the leak fix round 3 closed one level up.
      mergeCmdToolUseIds: new Set(keep.mergeCmdToolUseIds),
      composeToolUseIds: new Set(sorted.flatMap((r) => [...r.composeToolUseIds])),
      repo: winner.repo,
      repoExplicit: keep.repoExplicit || winner.repoExplicit,
      landMs: foldLandMs(sorted),
      key: `${winner.repo}\x1f${keep.prNumber}`,
      mergeOk: sorted.some((r) => r.mergeOk),
      mergeQueued: sorted.some((r) => r.mergeQueued),
      queuedMs: minMs(sorted.map((r) => r.queuedMs)),
      subjects: [...new Set(sorted.flatMap((r) => r.subjects))],
      subject: sorted.map((r) => r.subject).find((s) => s) ?? null,
    });
    for (const r of sorted) if (r !== keep) dropped.add(r);
  }
  return rows.filter((r) => !dropped.has(r)).map((r) => folded.get(r) ?? r);
}

/**
 * Two rows of one session under one key are one merge. A command beats a
 * composition; between two commands the CONFIRMED one wins, and otherwise the
 * earlier one (`prev`, already held) stays. The FACTS union either way.
 * `dedupeMerges` folds with it, and so does the E5 move, when a moved
 * composition lands on a key its session already holds.
 */
function foldSameKeyRows(prev: MergeRow, row: MergeRow): MergeRow {
  const take =
    row.via === "merge-cmd" && (prev.via !== "merge-cmd" || (!prev.mergeOk && row.mergeOk));
  const winner = take ? row : prev;
  return {
    ...winner,
    mergeOk: prev.mergeOk || row.mergeOk,
    mergeQueued: prev.mergeQueued || row.mergeQueued,
    queuedMs: minMs([prev.queuedMs, row.queuedMs]),
    subject: prev.subject ?? row.subject,
    subjects: [...new Set([...prev.subjects, ...row.subjects])],
    // The ids UNION like every other fact here: a retried merge states its
    // gate on whichever attempt the author wrote it on.
    toolUseIds: new Set([...prev.toolUseIds, ...row.toolUseIds]),
    mergeCmdToolUseIds: new Set([...prev.mergeCmdToolUseIds, ...row.mergeCmdToolUseIds]),
    composeToolUseIds: new Set([...prev.composeToolUseIds, ...row.composeToolUseIds]),
    landMs: foldLandMs([prev, row]),
    // A moved composition carries the landed PR that confirms it (E5).
    landedBy: winner.landedBy ?? prev.landedBy ?? row.landedBy,
  };
}

/**
 * Deduplicate the merge-shaped events of ONE session into one row per merge.
 *
 * TWO STAGES, and the order is the fix: `tool_use_id` FIRST, then (repo, PR).
 * Two events sharing a `tool_use_id` are two readings of ONE Bash block and
 * cannot be two merges whatever their columns say — so they are collapsed before
 * anything is keyed on a repo that one of them may have derived wrongly.
 *
 * PRECEDENCE across blocks, measured: the normal flow fires BOTH kinds for the
 * same PR — the squash message is composed onto the clipboard and the `gh pr
 * merge` that follows carries it as `--subject`. `merge-cmd` wins outright,
 * because it is the event that says a merge was ATTEMPTED; `squash-composed`
 * contributes a row only when its PR has no merge command in the session at all,
 * and that row can never be `merged` without a git confirmation. Facts are
 * UNIONED across the blocks that survive: a composition in one block and the
 * merge in the next is one merge with a subject and a result.
 *
 * A bare `gh pr merge` (current branch) carries no PR number, and two of them in
 * one session are two merges — so a null number keys on the block's own uuid
 * rather than collapsing them into one row.
 */
function dedupeMerges(
  evs: LedgerEvent[],
  canon: (repo: string) => string,
  anchored: (repo: string) => boolean,
): MergeRow[] {
  const blocks = new Map<string, LedgerEvent[]>();
  for (const e of evs) {
    if (e.kind !== "merge-cmd" && e.kind !== "squash-composed") continue;
    // A prose-side row would carry no tool_use_id; these never do, but the
    // fallback keeps two such events from collapsing into one merge.
    const bk = e.toolUseId ? `id\x1f${e.toolUseId}` : `uuid\x1f${e.uuid}\x1f${e.seq}`;
    const list = blocks.get(bk);
    if (list) list.push(e);
    else blocks.set(bk, [e]);
  }

  const byKey = new Map<string, MergeRow>();
  for (const [bk, list] of blocks) {
    const cmd = list.find((e) => e.kind === "merge-cmd");
    const comp = list.find((e) => e.kind === "squash-composed");
    const ev = cmd ?? comp!;
    const block = blockRepo(cmd, comp, anchored);
    const repo = canon(block.repo);
    const prNumber = cmd?.prNumber ?? comp?.prNumber ?? null;
    // The stored quote is a 512-byte window around the verb, so `mergeSubjectArg`
    // is left to find the verb itself — see its header for what the two callers
    // do and do not share.
    const subjectArg = cmd ? mergeSubjectArg(cmd.quote) : null;
    const queuedAt = list.filter((e) => !!e.mergeQueued).map((e) => msOf(e.timestamp));
    const row: MergeRow = {
      key: `${repo}\x1f${prNumber ?? bk}`,
      ev,
      toolUseIds: new Set(list.map((e) => e.toolUseId).filter(Boolean)),
      // ...and the block's id again, only where the block ran a merge — see
      // `MergeRow.mergeCmdToolUseIds`.
      mergeCmdToolUseIds: new Set(cmd?.toolUseId ? [cmd.toolUseId] : []),
      composeToolUseIds: new Set(!cmd && comp?.toolUseId ? [comp.toolUseId] : []),
      repo,
      prNumber,
      mergeOk: list.some((e) => !!e.mergeOk),
      mergeQueued: queuedAt.length > 0,
      queuedMs: minMs(queuedAt),
      subject: comp?.quote ?? subjectArg ?? null,
      subjects: [comp?.quote, subjectArg].filter((s): s is string => !!s),
      via: cmd ? "merge-cmd" : "squash-composed",
      repoExplicit: block.explicit,
      // One block is one tool call, so its events share one timestamp.
      landMs: msOf(ev.timestamp),
    };
    const prev = byKey.get(row.key);
    byKey.set(row.key, prev ? foldSameKeyRows(prev, row) : row);
  }
  // Deterministic order for everything downstream, including the exact
  // assignment's tie-break: time first, then the entry uuid. Two merges with the
  // SAME timestamp are real (PR #104 merged two in one second), and the gate-side
  // keys alone cannot tell them apart.
  //
  // The cross-block repo reconciliation runs BEFORE the sort and AFTER the
  // keying: it can only see disagreements between finished rows — see
  // `reconcileRepos`.
  return reconcileRepos([...byKey.values()], anchored).sort(
    (a, b) => a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid),
  );
}

/**
 * The direction-weighted cost of associating `gate` with a merge at `mergeMs`,
 * or null when it is outside the window. See `PIPELINE_ASSOC_WINDOW_SEC`.
 *
 * `beforeOnly` is what the typed-review association uses: a `/code-review` typed
 * AFTER a merge did not review it.
 */
function assocCost(
  gateMs: number,
  mergeMs: number,
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): { cost: number; deltaSec: number } | null {
  // NaN in, nothing out. Without this a malformed timestamp passes every
  // comparison below (all of them are false against NaN, including the
  // rejection) and renders as `NaN s` on a row that was never really scored.
  if (!bothTimed(gateMs, mergeMs)) return null;
  const deltaSec = (gateMs - mergeMs) / 1000;
  if (beforeOnly && deltaSec > 0) return null;
  const cost = deltaSec > 0 ? deltaSec * afterPenalty : -deltaSec;
  if (cost > windowSec) return null;
  return { cost, deltaSec };
}

/**
 * Above this many candidate events of one kind in one session, the exact
 * assignment falls back to the greedy walk. Chosen with room to spare: the
 * busiest session in the production corpus states 4 gates of a kind, so the DP
 * below runs at 2^4 states and the fallback has never been reached. It exists so
 * a pathological session degrades in cost rather than in memory.
 */
const EXACT_ASSIGN_MAX_EVENTS = 12;

/** One legal (merge, event) pairing and what it costs. */
interface AssocCandidate {
  merge: number;
  event: number;
  cost: number;
  deltaSec: number;
}

/**
 * THE ASSIGNMENT: which event of one kind goes to which merge, exactly.
 *
 * Each event is taken by at most one merge and each merge takes at most one
 * event, so this is a bipartite assignment and greedy nearest-first is not the
 * same thing. Greedy can STRAND a gate: a merge with two candidates takes the
 * globally cheapest one, which happens to be the only candidate the next merge
 * had, and that merge is then reported as having stated nothing — a false
 * `silentUnreviewed`, the one direction this ledger must not be wrong in.
 *
 * The objective is lexicographic: cover as MANY merges as possible first, then
 * minimize the total distance. Sessions are tiny (16 merges and 4 gates of a
 * kind at the corpus maximum), so this is an exhaustive DP over the subset of
 * events already used — exact, not a heuristic — with the greedy walk kept as
 * the fallback above `EXACT_ASSIGN_MAX_EVENTS`.
 *
 * DETERMINISM. Candidates are pre-sorted by cost and then by the event's own
 * (timestamp, uuid, seq) AND the merge's (timestamp, uuid): gate-side keys alone
 * do not disambiguate two merges competing at equal cost, and merges sharing a
 * timestamp to the second are real (PR #104 landed two of them).
 */
function assignExact(
  mergeCount: number,
  eventCount: number,
  cands: AssocCandidate[],
): Map<number, AssocCandidate> {
  const out = new Map<number, AssocCandidate>();
  if (!cands.length) return out;
  if (eventCount > EXACT_ASSIGN_MAX_EVENTS) {
    const used = new Set<number>();
    for (const c of cands) {
      if (used.has(c.event) || out.has(c.merge)) continue;
      used.add(c.event);
      out.set(c.merge, c);
    }
    return out;
  }

  const byMerge: AssocCandidate[][] = Array.from({ length: mergeCount }, () => []);
  for (const c of cands) byMerge[c.merge]!.push(c);

  // best(i, mask) — the best (pairs, cost) achievable from merge i onward with
  // `mask` of the events already spent. `pick` records the choice so the walk
  // back down is the same one the values were computed from.
  const memo = new Map<number, { pairs: number; cost: number; pick: AssocCandidate | null }>();
  const best = (i: number, mask: number): { pairs: number; cost: number; pick: AssocCandidate | null } => {
    if (i >= mergeCount) return { pairs: 0, cost: 0, pick: null };
    const memoKey = i * (1 << eventCount) + mask;
    const hit = memo.get(memoKey);
    if (hit) return hit;
    // Leaving this merge unassigned is always legal, and is the last option
    // considered so that an equal-value assignment wins over a skip.
    let bestVal = { ...best(i + 1, mask), pick: null as AssocCandidate | null };
    for (const c of byMerge[i]!) {
      const bit = 1 << c.event;
      if (mask & bit) continue;
      const rest = best(i + 1, mask | bit);
      const val = { pairs: rest.pairs + 1, cost: rest.cost + c.cost, pick: c };
      if (val.pairs > bestVal.pairs || (val.pairs === bestVal.pairs && val.cost < bestVal.cost)) {
        bestVal = val;
      }
    }
    memo.set(memoKey, bestVal);
    return bestVal;
  };

  let mask = 0;
  for (let i = 0; i < mergeCount; i++) {
    const pick = best(i, mask).pick;
    if (!pick) continue;
    out.set(i, pick);
    mask |= 1 << pick.event;
  }
  return out;
}

/**
 * Score every legal pairing of these merges with these events, in the
 * deterministic order `assignExact` relies on.
 */
function candidatesFor(
  rows: MergeRow[],
  events: LedgerEvent[],
  windowSec: number,
  afterPenalty: number,
  beforeOnly = false,
): AssocCandidate[] {
  const cands: AssocCandidate[] = [];
  for (let m = 0; m < rows.length; m++) {
    const mergeMs = msOf(rows[m]!.ev.timestamp);
    for (let g = 0; g < events.length; g++) {
      const scored = assocCost(msOf(events[g]!.timestamp), mergeMs, windowSec, afterPenalty, beforeOnly);
      if (scored) cands.push({ merge: m, event: g, ...scored });
    }
  }
  cands.sort(
    (x, y) =>
      x.cost - y.cost ||
      events[x.event]!.timestamp.localeCompare(events[y.event]!.timestamp) ||
      events[x.event]!.uuid.localeCompare(events[y.event]!.uuid) ||
      events[x.event]!.seq - events[y.event]!.seq ||
      rows[x.merge]!.ev.timestamp.localeCompare(rows[y.merge]!.ev.timestamp) ||
      rows[x.merge]!.ev.uuid.localeCompare(rows[y.merge]!.ev.uuid),
  );
  return cands;
}

/**
 * Longest quote kept per `pipeline_event` / `review_run` row, in UTF-8 bytes.
 *
 * IT LIVES HERE, on the QUERY side, though the extractor is what applies it —
 * the same direction `CAMPAIGN_SKILL` and `mergeSubjectArg` already run, and for
 * the same reason: `pipeline-markers.ts` imports this module and this module
 * imports only `stripWorktree`, so a constant placed here can be spelled ONCE
 * and read by both ends, while one placed there could only reach this side as a
 * second copy. `soleNamedPr` needs it because a stored quote may be a PREFIX and
 * the cut leaves no marker.
 */
export const PIPELINE_QUOTE_MAX_BYTES = 512;

/**
 * Whether a stored quote may be a cut PREFIX. The threshold is the cap minus
 * the widest UTF-8 code unit, because the cut backs off to a character boundary
 * and a 4-byte glyph can leave the string three bytes short. It over-refuses a
 * quote that is genuinely 509-512 bytes and was never cut: nothing in the
 * stored row can tell the two apart. `soleNamedPr` and the extractor's merge
 * seed (`landedFromQuote`) both ask it.
 */
export function quoteMayBeTruncated(quote: string): boolean {
  return Buffer.byteLength(quote, "utf8") >= PIPELINE_QUOTE_MAX_BYTES - 3;
}

/**
 * A `#N` the gate line NAMES, when it names exactly one AND the quote is in a
 * state to answer — the key the PR-SCOPED association below is made on. Null for
 * a line that names none, a line that names several, and a quote that was
 * TRUNCATED before it could say.
 *
 * WHY EXACTLY ONE. This is the whole precision story of that association: a gate
 * that names two PRs (a closing gate enumerating a campaign's four merges is the
 * common shape) says nothing about WHICH merge it is the gate for, and handing
 * it to one of them arbitrarily is the fail-OPEN direction — the alarm cleared
 * on a merge nobody stated a gate for. Several-means-null keeps the time-window
 * assignment as the only rule for those, which is what it was calibrated for.
 *
 * ...AND WHY A QUOTE AT THE CAP ANSWERS NOTHING. `quote` is head-capped at
 * `PIPELINE_QUOTE_MAX_BYTES` with no marker, so a long line's second `#N` can be
 * on the far side of the cut and the several-means-null guard never sees it.
 *
 * MEASURED AT THE RIGHT UNIT, which took two goes and is the whole point of
 * stating it: a gate quote is a prefix of a LINE, not of the turn, so only a
 * second `#N` ON THE SAME LINE can hide past the cut. 27 of the 88 sole-named
 * gate quotes in production (2026-08-25) sit at the cap; 19 resolve back to a
 * live transcript; 4 of those 19 sit in a TURN that names several PRs, but only
 * ONE of the 19 has a second `#N` inside its own quoted line — session
 * `6a83b6fc`'s `2026-08-19T19:57:26` split-check/campaign line, which names #107
 * and #112 and retains only #112. One real case, not four. The guard is kept for
 * it and because a prefix genuinely cannot answer the question, not because the
 * class is common; declining costs only the scoping, since the event still goes
 * to the clock, which is exactly where it was before this rule existed.
 *
 * NOTE WHAT THIS DOES NOT SAY. The `#438` turn is the reason this round exists
 * and it is NOT an instance: its `#438` line is 603 bytes naming that PR and no
 * other, and the turn's five other references live on three other lines the
 * quote could never have reached. What keeps that earlier, truncated statement
 * off the row is the CLOCK — the real statement 18 s later is nearer — and not
 * this guard. An earlier draft of this comment called it "a three-PR line",
 * which is the flagship number of the round measured at the wrong unit.
 *
 * ...AND WHY AN ORDINAL `#N` IS NOT A PR. `applies round 3's own finding #1
 * verbatim` names a FINDING, and the sole-name rule read it as muninn#1. Harmless
 * only because that session merged nothing numbered 1 — in a young repo whose PRs
 * are #1 and #2 it hands #2's floor line to #1 at any distance and can leave #2
 * reading `silentUnreviewed`. One of the corpus's 88 sole-named quotes (1.1%) is
 * this shape and the denylist below is measured from it; every other 87 name a
 * real PR and all 87 survive the guard.
 *
 * That one instance is ALSO a 512-byte quote, so the cap guard refuses it first
 * and this rule changes 0 answers on today's corpus. It is kept because the two
 * guards are independent — a short ordinal line is one transcript away — and
 * because "0 today" is a fact about the corpus, not about the rule.
 *
 * `(?<![\w#])#(\d{1,5})(?![\w#])` and not `#(\d+)`: the negative lookarounds are
 * what keep a `#438abc` colour, a `##4` heading and a `#4#` out, and the digit
 * cap is what keeps a 12-digit id from reading as a PR number.
 */
/**
 * THREE SPELLINGS OF ONE REFERENCE (v13, round-10 R10-3), because the practice
 * changed under the parser: the 2026-09-16 clickable-link rule makes every PR
 * named in a reply a full URL, so an enumerating closing gate now reads `PR 2/3
 * — claude-usage https://github.com/RuneLind/claude-usage/pull/208 (b071b8e) —
 * reviewed by …`. Three of the four enumerated merges in the round-10 window
 * were left ungated by the bare-`#N` grammar alone.
 *
 * The URL and `owner/repo#N` forms CARRY their repo, and it is captured here
 * rather than read off the text in front of them: `REPO_TOKEN_BEFORE_RE` reads
 * a token and a space, and a URL's repo sits inside the reference. The bare
 * `#N` form is unchanged — negative lookarounds and the five-digit cap and all.
 */
const GATE_PR_RE = new RegExp(
  String.raw`https?://github\.com/([\w.-]+/[\w.-]+)/pull/(\d{1,5})(?![\w#])` +
    String.raw`|(?<![\w#/])([\w.-]+/[\w.-]+)#(\d{1,5})(?![\w#])` +
    String.raw`|(?<![\w#])#(\d{1,5})(?![\w#])`,
  "g",
);

/** The number and the repo one `GATE_PR_RE` match names — see there. */
const prRefOf = (m: RegExpExecArray): { pr: number; repo: string | null } => ({
  pr: Number(m[2] ?? m[4] ?? m[5]),
  repo: m[1] ?? m[3] ?? null,
});

/**
 * What a closing gate names beside a PR when it is stating HOW that PR was
 * reviewed — the mandate's `reviewed by <mechanism, incl. empirical>` slot.
 *
 * A POSITIVE FORM IS REQUIRED (fix round 1). The first spelling was a bare
 * vocabulary test, so `#10 was NOT reviewed by anyone`, `#11 reviewed by
 * nobody` and `still open — #21 needs a code-reviewer pass` all gated their
 * merges: naming a mechanism and stating that it ran are different sentences,
 * and the ledger reads `gatedBy` as the second.
 *
 * ...ON ALL THREE ALTERNATIVES, not one (fix round 2). The first cut required a
 * positive form of `reviewed by` alone and left the other two as bare
 * vocabulary, so `widget #21 — verify pass pending`, `— verify pass not run`
 * and `— finder angles pending` gated their merges through the back. A
 * mechanism NOUN now has to carry its unit AND a token saying the unit
 * happened — `three opus-finder angles incl. empirical`, `a code-reviewer pass,`
 * — and a `verify pass` has to carry a COUNT in front of it or a result word
 * after it, which is how every corpus instance is written (`two verify passes`,
 * `2 verify passes`).
 */
const MECH_NOUN = String.raw`(?:opus-finder|code-reviewer|finder)s?`;
// `pass(?:es)?` and not `passes?`, which is `passe` with an optional `s` and
// matches no English at all — the singular `a code-reviewer pass` was refused
// by it while the plural was not.
const MECH_UNIT =
  String.raw`(?:angles?|pass(?:es)?|fan-?outs?|runs?|reviews?|dispatch(?:es)?)`;
/** What a mechanism noun must be FOLLOWED by to read as one that ran. */
const MECH_DONE = String.raw`(?:ran\b|incl\.|including\b|with\b|and\b|plus\b|\+|[,;:.)\]]|—|–|$)`;
/** ...or PRECEDED by: a count is what turns the noun into a thing that happened. */
const MECH_COUNT =
  String.raw`(?:\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|a|an|several)`;
/**
 * Between noun and unit (review 5 finding 12): an optional closing backtick and
 * ONE adjective — `` `code-reviewer` consolidated pass incl. empirical `` (#196
 * read ungated). An ALLOW-list (fix round 1): the slot sits inside the match,
 * where `itemDenies` never looks, so a denylist leaked `code-reviewer pending
 * pass` and every other word it did not list. These are the qualifiers the
 * corpus writes there for a review that ran, plus `single`/`parallel`.
 */
const MECH_ADJ = String.raw`(?:(?:verify|consolidated|full|single|parallel|opus|opus-finder|agents?|angle)[ \t]+)?`;
const CLOSING_MECHANISM_RE = new RegExp(
  String.raw`\breviewed[ \t]+by[ \t]+(?![^\n]{0,24}?\b(?:nobody|no[ \t]+one|none|nothing)\b)` +
    String.raw`|\b${MECH_NOUN}\`?[ \t]+${MECH_ADJ}${MECH_UNIT}[ \t]*${MECH_DONE}` +
    String.raw`|\b${MECH_COUNT}[ \t]+verify[ \t]+pass(?:es)?\b` +
    String.raw`|\bverify[ \t]+pass(?:es)?[ \t]+(?:ran|stated|closed|landed)\b`,
  "i",
);

/**
 * ...and the NEGATION guard in front of it, which is the other half of the same
 * finding: a mechanism named after a denial is a denial. Asked over the text
 * BETWEEN the `#N` and the mechanism, so `#10 was NOT reviewed by …` and `#21
 * needs a code-reviewer pass` are refused while `#31 (PR 2/3) — reviewed by …`
 * is not. Norwegian `ikke`/`uten` are here because the corpus has EMPLOYER-side
 * closing gates written in it.
 *
 * READ OVER THE WHOLE ITEM since fix round 3, before and after the mechanism
 * alike — `a code-reviewer pass, never ran` and `reviewed by code-reviewer? not
 * yet` are denials whose word order the before-span could not see. What keeps
 * that from refusing `reviewed by an opus-finder fan-out, no findings` — the
 * ordinary way a clean review ends — is the exemption below, not a narrower
 * span. See `itemDenies` for the order the three questions are asked in.
 */
const CLOSING_NEGATION_RE =
  /\b(?:not|never|no|nobody|none|needs?|needed|pending|unreviewed|awaiting|without|ikke|uten|mangler)\b|\bstill[ \t]+open\b/i;

/**
 * A VERB negation — a denial of the mechanism itself, wherever in the item it
 * sits. It beats the noun exemption below, which is the whole of finding 3's
 * hard case: `two verify passes were planned, none ran` puts `none` right after
 * a mechanism run, exactly where `no findings` sits, and means the opposite.
 */
const CLOSING_NEGATION_VERB_RE =
  /\b(?:never|not)[ \t]+(?:ran|run|reviewed|done|started|yet)\b|\bnone[ \t]+(?:ran|run|reviewed)\b|\bikke\b|\buten\b|\bmangler\b|\bstill[ \t]+open\b/i;

/**
 * ...and THE ONE EXEMPTION on the after-span, enumerated exactly.
 *
 * THE STATE SPACE of an item that names a mechanism, and what each case does:
 *
 *   a VERB negation anywhere in the item      → REFUSED
 *     (`none ran`, `never ran`, `not run`, `not yet`, `ikke`, `uten`,
 *      `mangler`, `still open` — `CLOSING_NEGATION_VERB_RE`, asked FIRST)
 *   any negation token BEFORE the mechanism   → REFUSED
 *   any negation token AFTER the mechanism    → REFUSED, unless it is the word
 *                                               `no` or `none` (a clean result:
 *                                               `…fan-out, no findings`,
 *                                               `…angles, none blocking`) — a
 *                                               TOKEN test, so `no review
 *                                               actually happened` is exempted
 *                                               too; see the residual below
 *   anything else                             → the mechanism stands
 *
 * NO OTHER RULE EXEMPTS — but the `no`/`none` exemption is over TOKENS, not
 * over meanings, and that is a declared FAIL-OPEN residual rather than a
 * closed state space. `reviewed by code-reviewer, no review actually happened`
 * and `…, no reviewer was dispatched` both GATE their merge: the token after
 * the mechanism is `no`, the exemption reads the token, and no shape rule can
 * tell "no findings" from "no review happened". It has been so since fix round
 * 3, it is measured at zero corpus instances, and closing it means asking what
 * NOUN follows the `no` — an enumeration of English in the slot the word test
 * was chosen to avoid. The follow-up issue named in the PR body carries it.
 *
 * A SECOND EXEMPTION EXISTED AND WAS DELETED. Fix round 4 exempted a negation
 * inside a parenthetical, or one opening `not a`/`not the`/`ikke en`; fix
 * round 5 removed it, because it was fail-OPEN in six measured ways: it
 * sheltered `(pending)`, `(awaiting the empirical pass)`, `(unreviewed
 * empirically)`, `(nobody read the fix)`, `(not really)` and `not a single
 * pass ran`, and an UNBALANCED `(` anywhere in an item exempted everything
 * after it. An exemption whose predicate is "is this inside brackets" cannot
 * tell a clarification from a denial that happens to be bracketed, and the
 * denials it let through are exactly the ones this guard exists for.
 *
 * THE COST IS DECLARED, not hidden: `reviewed by code-reviewer (not the
 * fan-out)` is now DENIED. That is the fail-closed direction — a merge reads
 * as ungated rather than gated off a sentence nobody checked — and the corpus
 * measurement is zero: no stored closing gate carries a bracketed negation.
 *
 * EVERY token is asked, not the first one (fix round 4, kept): `reviewed by
 * code-reviewer, no findings, unreviewed empirically` put the exempt `no` in
 * front of a real denial, and a first-token read gated it.
 *
 * The `no`/`none` exemption is a WORD test and not a position test, because the
 * mechanism RUN is longer than the token that matched it (`reviewed by`
 * matches, `an opus-finder fan-out` follows) and a position test measured from
 * the token refused exactly the shape it was written to protect.
 */
const CLOSING_NEG_EXEMPT_WORD_RE = /^(?:no|none)$/i;

/**
 * ONE ITEM of an enumeration: a list item, or a sentence.
 *
 * NEWLINES, `;`, `·` AND A SENTENCE END — an EM DASH is deliberately not a
 * separator, because the mandated closing line joins one PR's own clauses with
 * em dashes ("PR 2/4 — muninn #468 — reviewed by …") and splitting on them
 * would cut every enumeration between its PR and its mechanism.
 *
 * THE SENTENCE SPLIT IS ABBREVIATION-SAFE, measured (fix round 1): a bare
 * `(?<=[.!?])\s+` fires inside `incl. empirical`, which is what the corpus's
 * own four-PR closing gate (session 343da598) is written with — it cut every
 * item in half, stranded three of the four mechanisms and left the line reading
 * as a non-enumeration. A sentence end only splits when what follows it opens
 * like a new sentence.
 */
const enumerationSegments = (quote: string): string[] =>
  quote.split(/\n|;|·|[.!?]["'’)\]]?[ \t]+(?=[A-Z*_\-#\d])/);

/** One `#N` an enumerating closing gate names, with what the item says about it. */
export interface EnumeratedPr {
  pr: number;
  /**
   * Every repo-shaped token this item names, most explicit first: the one the
   * reference CARRIES (a URL's `<owner>/<repo>`, an `owner/repo#N`) and the one
   * immediately before the `#N` (`huginn`, `PR`).
   *
   * A LIST because the clickable-link rule makes an item name its PR twice —
   * `claude-usage #208 (https://github.com/RuneLind/claude-usage/pull/208)` —
   * and the two spellings resolve through different halves of the name index:
   * the URL's slug through a configured alias, the prose name through the
   * session's own repo keys. Empty when the item names no repo at all, which is
   * the one case that may fall back to the session's project.
   */
  repoTokens: string[];
  /** The item states a mechanism for THIS `#N`, positively. */
  mechanism: boolean;
}

/**
 * THE GAP between a name and the `#N` that follows it — ONE allowance, shared
 * by the repo-token reader and the ordinal guard (fix round 3).
 *
 * They had different ones: `[ \t]{0,2}` here against `[ \t]+` there, so
 * `finding   #1` (three spaces) carried NO repo token and fell back to the
 * session's project while the ordinal guard still refused it. The claim that
 * the token rule SUBSUMES the ordinal guard was false for exactly that gap;
 * with one allowance it holds by construction, and the guard stays as the rule
 * `soleNamedPr` needs — that reader has no token rule at all.
 */
const NAME_GAP = String.raw`[ \t]*`;

/** A repo-shaped token immediately before a `#N`. Validated by the caller. */
const REPO_TOKEN_BEFORE_RE = new RegExp(`([A-Za-z][\\w./-]{0,30})${NAME_GAP}$`);

/**
 * A word that makes the `#N` after it an ORDINAL rather than a PR — measured,
 * see `soleNamedPr`. Possessive and plural forms included because the corpus
 * shape is `round 3's own finding #1`; `round` is here as well as `finding`
 * because a review ROUND is numbered the same way.
 *
 * Declining is the safe direction whichever way a borderline word falls: a
 * declined gate is handed to pass 2, which is what placed it before this rule.
 * Shared with `enumeratedClosingPrs`, since a finding is a finding in an
 * enumeration too.
 */
const ORDINAL_BEFORE_RE = new RegExp(
  String.raw`\b(?:finding|item|step|issue|point|comment|note|bug|question|attempt|option|case|round|line|row)s?['’]?s?` +
    NAME_GAP +
    "$",
  "i",
);

/**
 * The PRs an ENUMERATING closing gate names, each with the token in front of it
 * and whether the item states a mechanism for it — or null when the line is not
 * an enumeration.
 *
 * A closing gate that names several PRs is the STRONGER statement and the
 * ledger threw it away: `soleNamedPr` admits a line naming exactly ONE `#N`, on
 * the argument that a line naming four cannot say which merge it is for. That
 * argument is right about a line that names four PRs and one verdict, and wrong
 * about a line that names four PRs and four mechanisms — the second says which
 * merge each clause is for, in the clause.
 *
 * THE MECHANISM WINDOW ENDS AT THE NEXT `#N` (fix round 1). The first spelling
 * read the rest of the whole segment, so a mechanism bled BACKWARDS across a
 * comma-joined list: `landed #533 (not reviewed yet), #531 reviewed by
 * opus-finder, #532 reviewed by code-reviewer` gated all three, #533 included.
 * The docstring beside it claimed commas do not bleed, and the test that
 * covered it used newline bullets, so nothing was red. The window is now the
 * text between this `#N` and the next one, or the item's end — never beyond.
 *
 * ENUMERATING MEANS TWO OR MORE DISTINCT `#N` WITH A MECHANISM, which is what
 * separates it from a handoff prompt listing PRs, a plan naming its slate, or a
 * recap counting what landed. One PR with a mechanism is the `closing-single`
 * shape, whose own session-shape conditions stay exactly as they were.
 *
 * NO BYTE-CAP GUARD, unlike `soleNamedPr`, and the asymmetry is the point.
 * There the cap is fatal because truncation can HIDE a second `#N` and make a
 * false "sole" claim; here truncation can only lose PRs the line named, which
 * costs recall and cannot invent a merge. The ordinal guard is shared
 * (`ORDINAL_BEFORE_RE`): `finding #1` is a finding in an enumeration too.
 *
 * WHAT IT DOES NOT DECIDE is which MERGE a `#N` is — see the pass-3 rescue in
 * `buildPipelineLedger`, which resolves `repoToken` against the session's own
 * merges and refuses an ambiguous bare number.
 */
/**
 * Does this item DENY the mechanism it names? Asked over the WHOLE item since
 * fix round 3 — the first spelling read only the text before the mechanism
 * token, so `a code-reviewer pass, never ran`, `two verify passes were planned,
 * none ran`, `three opus-finder angles, ikke empirisk` and `reviewed by
 * code-reviewer? not yet` all gated their merges off a sentence saying they had
 * not been reviewed.
 *
 * Three questions, in this order, and the order is what makes the exemption
 * safe: a VERB negation anywhere in the item wins outright; then a negation
 * before the mechanism; then a negation after it, unless it is the exempted
 * `no`/`none` (see `CLOSING_NEG_EXEMPT_WORD_RE` for the whole state space).
 */
function itemDenies(window: string, mech: RegExpExecArray): boolean {
  if (CLOSING_NEGATION_VERB_RE.test(window)) return true;
  if (CLOSING_NEGATION_RE.test(window.slice(0, mech.index))) return true;
  const after = window.slice(mech.index + mech[0].length);
  // EVERY token, not the first: an exempt `no` in front of a real denial used
  // to end the search and gate the merge (fix round 4).
  const scan = new RegExp(CLOSING_NEGATION_RE.source, "gi");
  for (let n = scan.exec(after); n; n = scan.exec(after)) {
    if (CLOSING_NEG_EXEMPT_WORD_RE.test(n[0])) continue;
    return true;
  }
  return false;
}


/** The bare NAME half of a repo token, for comparing two spellings of one repo. */
const repoLeaf = (repo: string | null) =>
  repo === null ? null : repo.slice(repo.lastIndexOf("/") + 1).toLowerCase();

/**
 * Two ADJACENT references to one (repo, PR) are one reference (fix round 1).
 *
 * The clickable-link rule writes the name AND the link, so an enumerated item
 * reads `PR 1/2 — claude-usage #208 (https://github.com/RuneLind/claude-usage/
 * pull/208) — reviewed by …`. Read as two references the first one's mechanism
 * window is ` (` — no mechanism — so the item flipped to `mechanism: false` and
 * the merge lost the gate its own line states plainly, while the second
 * reference arrived as a duplicate that resolves only where the URL's slug is a
 * known alias.
 *
 * ADJACENT ONLY, and compatible: the same number, and repo tokens that are the
 * same name or one of them absent. Two items naming the same PR of two
 * repositories are still two items, and a line that names #208 twice with
 * another PR in between is not restating a reference.
 */
const collapseAdjacentRefs = <T extends { pr: number; repo: string | null; at: number; end: number }>(
  found: T[],
): T[] => {
  const out: T[] = [];
  for (const ref of found) {
    const prev = out.at(-1);
    const a = repoLeaf(prev?.repo ?? null);
    const b = repoLeaf(ref.repo);
    if (prev && prev.pr === ref.pr && (a === null || b === null || a === b)) {
      // The window for the mechanism runs from the LAST of the collapsed
      // references, and the surviving token is whichever one names a repo.
      out[out.length - 1] = { ...prev, repo: prev.repo ?? ref.repo, end: ref.end };
      continue;
    }
    out.push(ref);
  }
  return out;
};

export function enumeratedClosingPrs(quote: string): EnumeratedPr[] | null {
  const out = closingItems(quote);
  // DISTINCT BY (token, number), not by number: a slate that lands `#21` in two
  // repositories names two merges, and counting the number alone read that as
  // one item and refused the whole line.
  const named = new Set(out.map(closingItemKey));
  const withMechanism = new Set(out.filter((e) => e.mechanism).map(closingItemKey));
  // TWO NAMED MERGES AND AT LEAST ONE MECHANISM (fix round 2). The first cut
  // demanded two mechanisms, which made one negated item cost the WHOLE line:
  // `widget #21 — no CI — reviewed by code-reviewer; widget #22 — reviewed by
  // opus-finder angles` dropped to one mechanism and returned null, so #22 lost
  // a gate its own item states plainly.
  //
  // Lowering it is safe because the gate is decided PER PR further down: an item
  // with no mechanism takes the quote and not the verdict, whatever the rest of
  // the line says. What the threshold separates is an enumeration from a handoff
  // list or a slate recap — lines that name several PRs and no mechanism at all
  // — and one mechanism is enough to tell those apart. A line naming ONE PR is
  // still not an enumeration: that is the `closing-single` shape, whose own
  // session conditions are untouched.
  return named.size >= 2 && withMechanism.size >= 1 ? out : null;
}

const closingItemKey = (e: EnumeratedPr) => `${e.repoTokens[0]?.toLowerCase() ?? ""}\x1f${e.pr}`;

/**
 * The ONE PR a closing gate names and whether it states a mechanism for it
 * (round-16 R16-2), or null when the line names none or several. grocerybot
 * #22, #24 and #25 stated their review only as `closing gate (campaign
 * session): PR 2/2 — RuneLind/nm-ai-grocerybot #24 — reviewed by 3
 * opus-finder angles …`, in sessions no campaign declared. Truncation cannot
 * invent the PR: the item names it, as an enumeration's items do.
 */
export function soleClosingItem(quote: string): EnumeratedPr | null {
  const items = closingItems(quote);
  if (new Set(items.map(closingItemKey)).size !== 1) return null;
  return { ...items[0]!, mechanism: items.some((e) => e.mechanism) };
}

/**
 * A slate fraction is not a repo (review 5 finding 12): `PR 2b/8 #195` gave
 * `REPO_TOKEN_BEFORE_RE` the token `b/8`, which resolves to nothing and cost
 * #195 its gate. Closing gates only; the verify-scope key keeps its reader.
 */
const SLATE_FRACTION_BEFORE_RE = /(?<![\w./-])\d+[a-z]?\/\d+[ \t]*$/i;
const closingRepoTokenBefore = (before: string): string | undefined =>
  SLATE_FRACTION_BEFORE_RE.test(before) ? undefined : REPO_TOKEN_BEFORE_RE.exec(before)?.[1];

/** Every PR a closing gate names, in text order, with its tokens and mechanism. */
function closingItems(quote: string): EnumeratedPr[] {
  const out: EnumeratedPr[] = [];
  for (const seg of enumerationSegments(quote)) {
    GATE_PR_RE.lastIndex = 0;
    const raw: { pr: number; repo: string | null; at: number; end: number }[] = [];
    for (let m = GATE_PR_RE.exec(seg); m; m = GATE_PR_RE.exec(seg)) {
      if (ORDINAL_BEFORE_RE.test(seg.slice(0, m.index))) continue;
      const ref = prRefOf(m);
      raw.push({ ...ref, at: m.index, end: m.index + m[0].length });
    }
    const found = collapseAdjacentRefs(raw);
    for (let i = 0; i < found.length; i++) {
      const here = found[i]!;
      const window = seg.slice(here.end, found[i + 1]?.at ?? seg.length);
      const mech = CLOSING_MECHANISM_RE.exec(window);
      out.push({
        pr: here.pr,
        // A reference that CARRIES its repo (a URL, `owner/repo#N`) says so
        // itself; a bare `#N` is qualified by the token in front of it; and a
        // collapsed pair of the two says both.
        repoTokens: [here.repo, closingRepoTokenBefore(seg.slice(0, here.at))].filter(
          (t): t is string => !!t,
        ),
        mechanism: !!mech && !itemDenies(window, mech),
      });
    }
  }
  return out;
}

export function soleNamedPr(quote: string): number | null {
  // A head-capped quote cannot be asked whether it names ONE PR
  // (`quoteMayBeTruncated`). The over-refusal costs nothing today — every
  // at-cap sole-named gate quote in the corpus is exactly 512 bytes, and the
  // 509-511 byte gate quotes that exist name no sole PR — and the direction is
  // the safe one: an over-refusal hands the event to the clock, which is where
  // it was before this rule.
  if (quoteMayBeTruncated(quote)) return null;
  const seen = new Set<number>();
  GATE_PR_RE.lastIndex = 0;
  for (let m = GATE_PR_RE.exec(quote); m; m = GATE_PR_RE.exec(quote)) {
    if (ORDINAL_BEFORE_RE.test(quote.slice(0, m.index))) continue;
    seen.add(prRefOf(m).pr);
    if (seen.size > 1) return null;
  }
  const only = [...seen][0];
  return only === undefined ? null : only;
}

/**
 * THE VALUE-SLOT GRAMMAR, SPELLED ONCE (fix rounds 3 and 4, and the reason it
 * is a CLASS fix rather than another patch).
 *
 * The slot used to be spelled TWICE — once in the extractor's tail alternatives
 * (`pipeline-markers.ts`) and once in `parseVerifyStatements` below — each with
 * its own join class and its own width, kept in step by a comment. Every round
 * re-opened a gap in one copy:
 *
 *   round 1  the em-dash tail, which the extractor's lookahead could backtrack
 *            past while the parser could not;
 *   round 2  the 20-character pre-terminator run, anchored on one end only;
 *   round 3  the promise JOIN class missing `,`, `-`, `…`, `;` and `(`, so
 *            `skipped, pending a decision` minted on both ends while `verify
 *            pass skipped, pending` refused — and the two RUN widths, 20 in the
 *            extractor against 40 in the parser, so one line minted as a PASS
 *            and parsed as a SKIP with its tally dropped;
 *   round 4  the round-3 composition covering the BRACKETED spelling only. The
 *            `verify pass skipped:` branch still composed `VERIFY_LEAD` where
 *            it needed the join class, so seven promise spellings minted on
 *            that branch and refused on its sibling; and three pieces — the
 *            pre-terminator emphasis run, the count's own lead, the structural
 *            test's coverage — were still re-typed rather than composed.
 *
 * So every regex that reads this slot, on either end, is composed from the
 * constants below, and `test/pipeline-markers.test.ts` asserts structurally
 * that EVERY use of EVERY piece carries the shared spelling.
 *
 * THE STATE SPACE, enumerated rather than sampled:
 *
 *   value ∈ { COUNT, SKIP-WORD }          — nothing else opens a stated slot
 *   gap   ∈ VERIFY_JOIN_RUN | VERIFY_LEAD — a run of at most VERIFY_JOIN_MAX
 *                                           joiners, OR a value lead (four
 *                                           spaces, three emphasis characters,
 *                                           four spaces). `VERIFY_PROMISE_GAP`
 *                                           is the union; see its own note for
 *                                           the measured bound on each branch
 *   next  ∈ { promise-word → REFUSE, anything else → MINT }
 *
 * THE RESIDUAL, admitted and pinned (`VERIFY_COUNT_RESIDUAL_ADMITTED`): a
 * promise stated PAST the value with no join in between — `verify pass (fix
 * round 2): 3 findings pending` — mints, because the line states a count and
 * whether the count is final is a fact about the world rather than about the
 * sentence.
 */

/** What ends the statement's head and opens its value slot. */
export const VERIFY_TERMINATOR = String.raw`[:—–]`;

/**
 * A PR REFERENCE AS A FULL URL — the form the 2026-09-16 clickable-link rule
 * mandates, and therefore the form a scoped verify line now carries. Read again
 * by `GATE_PR_RE` above, which resolves the `<owner>/<repo>`.
 */
export const PR_URL = String.raw`https?://github\.com/[\w.-]+/[\w.-]+/pull/\d{1,6}`;

/**
 * One round target — an issue or PR number, optionally repo-qualified, or a URL,
 * or `PR 626` (v21): a number after `PR` is the PR, and keys as `#626`.
 */
export const VERIFY_ROUND_TARGET =
  String.raw`(?:${PR_URL}|(?:[A-Za-z][\w./-]{0,30}[ \t]{0,2})?#\d{1,6}|(?:[A-Za-z][\w./-]{0,30}[ \t]{1,2})?PR[ \t]\d{1,6}\b)`;

/** `<owner>/<repo>@<branch>`, the target before a PR exists (fix round 1). */
export const VERIFY_BRANCH_TARGET = String.raw`[A-Za-z0-9][\w-]*/[\w.-]+@[\w./-]*[\w-]`;

/**
 * `<repo>@<sha>`, a repo with no PR verified at a commit (markers v30):
 * `meadow-kode-wiki@3a9f964`, 7–40 hex digits (session e4966355). A strong
 * scope, keyed `rev:<repo>@<sha>`.
 */
export const VERIFY_REV_TARGET = String.raw`[A-Za-z][\w.-]{0,60}@[0-9a-f]{7,40}(?![\w./-])`;

/**
 * A CAMPAIGN SLICE as the scope (markers v21, round-12 R12-5): `P8`, `PR D`,
 * `slice 4b`. A campaign numbers its own PRs and states a round as `verify pass
 * (P8 fix round 2): …` (session fa4e159b), which no `#N` target reads. `P<n>`
 * and `PR <capital>` are CASE-SENSITIVE inside the case-insensitive regexes
 * that compose this (`(?-i:…)`), so `pr a` and `p8` read as nothing; `PR 3` is
 * the PR `#3` (`VERIFY_ROUND_TARGET`), not a slice.
 */
export const VERIFY_SLICE_TARGET =
  String.raw`(?:(?-i:P\d{1,3}[a-z]?|PR[ \t][A-Z])|slice[ \t][A-Za-z0-9]{1,4})\b`;

/**
 * The round a verify line closes: `fix round N`, or a class check's closing
 * `class-check sweep`, which is round 3 (markers v24). `class check` alone is
 * the same round (v34): `(<PR URL> class check, 1 items)`, session 5c2a4e4a.
 *
 * A ROUND THE BRACKET STATES WINS (fix round 1 batch 3): `class check round
 * 4`, `class check fix round 2`, `class check of fix round 2` read that round.
 * A bare number (`class check 2`) refuses rather than guess which it is.
 */
const VERIFY_CLASS_CHECK_ROUND_LEAD = String.raw`[ \t]+(?:of[ \t]+)?(?:fix[ \t]+)?`;
const VERIFY_CLASS_CHECK = String.raw`class[- ]check(?:[ \t]+sweep)?`;
export const VERIFY_ROUND_PHRASE =
  String.raw`(?:fix[ \t]+round|${VERIFY_CLASS_CHECK}(?:${VERIFY_CLASS_CHECK_ROUND_LEAD}round(?=[ \t]*\d)|(?![ \t]*\d)))\b`;

/**
 * `, K items` after the round (markers v24, ruling C2): the number of findings
 * the round set out to fix. No capture group: it composes into the scope.
 */
export const VERIFY_ITEMS = String.raw`[ \t]*,[ \t]*\d{1,4}[ \t]+items?\b`;

/**
 * `batch B` after the round number, before `, K items` (markers v28, ruling
 * E1): one of the consecutive fix diffs a finding set of more than 3 findings
 * runs as. B is 1–99 with no leading zero. `fix round N` still counts finding
 * sets: the class check and the stop rule read N, and the dedup key and the
 * `verify-unstated` flag (`silenceFlags`) read B as well.
 *
 * ONE SPELLING, every reader composes it (fix round 1): the extractor's guard,
 * the parser's pass and skip branches, and the named-slice lookahead. Joined
 * to the number by horizontal whitespace (NBSP included) or a comma, or
 * bracketed as `(batch B)`; a total may follow as `B/T` or `B of T`, and the
 * token must end at `,` or `)`. No capture group: a reader takes B as the
 * token's first number.
 */
const VERIFY_HSPACE = String.raw`[^\S\n]`;
const VERIFY_BATCH_NUMBER = String.raw`[1-9]\d?(?!\d)`;
const VERIFY_BATCH_CORE =
  String.raw`batch${VERIFY_HSPACE}+${VERIFY_BATCH_NUMBER}` +
  String.raw`(?:${VERIFY_HSPACE}*\/${VERIFY_HSPACE}*${VERIFY_BATCH_NUMBER}|${VERIFY_HSPACE}+of${VERIFY_HSPACE}+${VERIFY_BATCH_NUMBER})?`;
const VERIFY_BATCH_TOKEN =
  String.raw`(?:(?:${VERIFY_HSPACE}*,${VERIFY_HSPACE}*|${VERIFY_HSPACE}+)${VERIFY_BATCH_CORE}` +
  String.raw`|${VERIFY_HSPACE}*\(${VERIFY_HSPACE}*${VERIFY_BATCH_CORE}${VERIFY_HSPACE}*\))`;
export const VERIFY_BATCH = String.raw`${VERIFY_BATCH_TOKEN}(?=${VERIFY_HSPACE}*[,)])`;
/**
 * The round and batch a verify BRIEF's opening names (fix round 1 batch 2):
 * `Adversarial verify of P3 fix round 2 batch 1 on …`. The same token as the
 * line's, ended by the end of the word rather than by `,` or `)`, since prose
 * follows it. Group 1 is N, group 2 the batch token (B is its first number).
 */
export const VERIFY_BRIEF_ROUND_RE = new RegExp(
  String.raw`\bfix[ \t]+round[ \t]+(\d{1,4})\b(${VERIFY_BATCH_TOKEN}(?![\w@/-]|\.\w))?`,
  "i",
);

/**
 * A NAMED SLICE as the scope (markers v24): ONE token of letters, digits and
 * hyphens, any case — `plan-card`, `P3`, `s1`, `v24` (fix round 1). A token
 * with neither a hyphen nor a digit scopes the round only when the bracket
 * states the C2 `, K items` after it.
 *
 * ONLY A NEGATION IS REFUSED (fix round 2): `no`, `not`, `never`, `skipped`
 * and their hyphenated forms, `non-` among them (`no-op`, `not-run`,
 * `non-blocking`, `never-ran`), a closed
 * grammatical class, so `(skipped fix round 2)` cannot mint the round it
 * denies. Every other word mints, and a token with no digit is a WEAK scope
 * that keys like no scope at all (`strongVerifyScope`): the round-1 stoplist
 * was a sample of an open class (`second`, `closing`, `follow-up` all minted).
 */
const VERIFY_SLICE_REFUSED =
  String.raw`(?!(?:no|not|never|skipped)(?![A-Za-z0-9-])|(?:no|not|non|never|skipped)-)`;
export const VERIFY_NAMED_SLICE =
  String.raw`${VERIFY_SLICE_REFUSED}(?:[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+){1,5}|[A-Za-z]+\d[A-Za-z0-9]*` +
  String.raw`|[A-Za-z]+(?=[ \t]+(?:fix[ \t]+round[ \t]*\d{1,4}|${VERIFY_CLASS_CHECK}(?:${VERIFY_CLASS_CHECK_ROUND_LEAD}round[ \t]*\d{1,4})?)` +
  String.raw`(?:${VERIFY_BATCH})?${VERIFY_ITEMS}))`;

/**
 * A TWO-TOKEN SLICE (markers v34): a repo-shaped token, then one slice token —
 * a single capital letter or a `P`-token, case-sensitive (`meadow-kode-wiki
 * M`; session 8e279618 stated six rounds this way). The scope keys as written,
 * whitespace collapsed (`slice:meadow-kode-wiki m`), so it is strong only with
 * a digit.
 *
 * REPO-SHAPED, NOT "NO DETERMINER" (fix round 1 batch 3, orchestrator ruling):
 * a letter first and a `-`, `.` or `_` in it, and no `round-2`/`batch-2`/
 * `fix-round` shape. A stoplist of English words was an open class (`these`,
 * `every`, `closing`, `second` all minted strong scopes); `muninn P3` is
 * refused with them, at 0 corpus hits.
 */
const VERIFY_TWO_TOKEN_SLICE =
  String.raw`${VERIFY_SLICE_REFUSED}(?![A-Za-z0-9._-]*?(?i:round-?\d|batch-?\d|fix-?round))` +
  String.raw`[A-Za-z][A-Za-z0-9]*(?:[-._][A-Za-z0-9]+){1,6}[ \t]{1,2}(?-i:[A-Z]|P\d{1,3}[a-z]?)(?![\w-])`;

/**
 * One or two of them, comma-joined, then whitespace — or nothing at all. Or a
 * slice, optionally followed by one target (`P8 #629`), or a named slice.
 *
 * SPELLED HERE AND NOT BESIDE THE EXTRACTOR (fix round 1), which is where it
 * lived when v13 shipped. The extractor's `VERIFY_PASS_PHRASE` decides what
 * MINTS and `parseVerifyStatements` below decides what a minted quote SAYS, and
 * the parser's own bracket was `[^()\n]{0,60}?` — free text with a width. Two
 * comma-joined URL targets are 96 characters, so v13 shipped a line the
 * extractor mints and the parser cannot read, which is a statement counted in
 * `pipeline_event` and absent from every verify number. One source string, read
 * by both ends, is the only spelling that cannot drift again.
 */
export const VERIFY_ROUND_SCOPE =
  String.raw`(?:(?:${VERIFY_SLICE_TARGET}(?:[ \t]{0,2},?[ \t]{0,2}${VERIFY_ROUND_TARGET})?` +
  String.raw`|${VERIFY_BRANCH_TARGET}` +
  String.raw`|${VERIFY_REV_TARGET}` +
  String.raw`|${VERIFY_ROUND_TARGET}(?:[ \t]{0,2},[ \t]{0,2}${VERIFY_ROUND_TARGET})?` +
  String.raw`|${VERIFY_NAMED_SLICE}` +
  String.raw`|${VERIFY_TWO_TOKEN_SLICE})[ \t]{0,2},?[ \t]+)?`;

/**
 * EVERY punctuation or space that can join a value to its reason.
 *
 * EVERY WHITESPACE EXCEPT THE NEWLINE, and the two halves of that are two
 * different corrections. `\s` (round 3) carried the newline, and a stored quote
 * is a LINE — a newline ends the statement rather than joining it to a reason,
 * so a refusal that crossed one read the next paragraph's first word as this
 * statement's disposition. `[ \t]` (round 4) then overshot in the other
 * direction: it dropped NBSP, CR, the vertical tab, the form feed and every
 * Unicode space, so `skipped,<NBSP>pending` minted where `skipped, pending`
 * refused. `[^\S\n]` is exactly "whitespace, but not a newline" and needs no
 * enumeration of the space characters Unicode has or will have.
 *
 * A LONE `\r` IS THEREFORE A JOIN, which is unreachable rather than intended:
 * a stored quote is one line of one JSONL record, so a bare carriage return
 * with no newline behind it cannot occur in it. Excluding it would mean naming
 * one more character in a class whose whole point is that it names none.
 *
 * A GROUP rather than one class, because a negated class cannot be unioned with
 * a positive one. It composes and splits exactly as a class does: the
 * structural test reads the piece up to its own `{`.
 */
export const VERIFY_JOIN = String.raw`(?:[^\S\n]|[*_:—–\-,;.…()/])`;

/** How many joiners may sit between a value and its reason. */
export const VERIFY_JOIN_MAX = 6;

/** The join run itself — the piece both ends must carry verbatim. */
export const VERIFY_JOIN_RUN = `${VERIFY_JOIN}{0,${VERIFY_JOIN_MAX}}`;

/** The emphasis-and-space run a value may open behind. */
export const VERIFY_LEAD = String.raw`[ \t]{0,4}[*_]{0,3}[ \t]{0,4}`;

/**
 * ...and the WHOLE gap a promise may sit behind: a join run OR a value lead.
 *
 * Fix round 4 composed the join run alone on the `verify pass skipped:` branch,
 * which brought that branch into the class and NARROWED it at the same time —
 * the lead it replaced allows eleven characters of space and emphasis, the join
 * run six of anything. `verify pass skipped:` plus seven spaces plus `pending`,
 * and `skipped:    **  pending`, minted on that account. The gap is the union,
 * so it is a superset of both and can only refuse more.
 *
 * THE RESIDUAL, MEASURED ON THIS CODE rather than carried forward. An earlier
 * draft of this comment called it "unchanged" and described it as punctuation
 * joiners only; both were wrong, and the numbers are what the two branches
 * actually do (swept on 918ad7f, and pinned in
 * `VERIFY_PROMISE_GAP_RESIDUAL_ADMITTED`):
 *
 *   BARE `verify pass skipped:` — the gap is the LEAD, whose space ceiling is
 *   4 + 4 = 8 (the eleven characters it admits need three `*`/`_` in the
 *   middle). So a promise behind up to EIGHT spaces is refused and one behind
 *   NINE mints.
 *
 *   BRACKETED `(fix round N): skipped,…` — the refusal is asked right after the
 *   skip word, where a punctuation join has already spent one of the run's six,
 *   and the LEAD alternative cannot start on a comma. So `skipped,` plus five
 *   spaces is refused and `skipped,` plus SIX mints.
 *
 * Both are the same shape: a run has to end somewhere, and a writer who puts a
 * promise nine spaces behind a value is not writing the mandated line. They are
 * pinned as MINTING so that closing either one is a decision somebody makes on
 * purpose rather than a regex drifting; see the follow-up issue named in the
 * PR body for the enumeration that would close them.
 */
export const VERIFY_PROMISE_GAP = `(?:${VERIFY_JOIN_RUN}|${VERIFY_LEAD})`;

/**
 * ONE width for the run between `fix round` and the terminator — the extractor
 * and the parser both use it, which is what the round-3 20-vs-40 drift was.
 * The run excludes the terminators, so it cannot reach across into another
 * statement's slot.
 *
 * 120, AND `://` IS NOT A TERMINATOR (v28 fix round 2): the bracket carries the
 * round, `batch B`, `K items` and a scope that may be a PR URL or
 * `<owner>/<repo>@<branch>`, before or after the round. At 40 a scope over ~8
 * characters stopped a batched skip from parsing. Quotes end the run, as they
 * end `PHRASE_TAIL`'s budget (v7): the extractor consumes this run, so a colon
 * reached across a quotation still mints nothing.
 */
export const VERIFY_RUN = String.raw`(?:[^\n:—–"'\`]|:\/\/){0,120}`;

/**
 * ...and the shorter run between a pre-terminator skip word and the terminator
 * (`(fix round 2) skipped**:`). A separate piece because it is a different
 * position, and a shared one because round 4 found it re-typed on both ends.
 */
export const VERIFY_EMPH = String.raw`[ \t*_]{0,4}`;

/**
 * THE VALUE SLOT'S MANDATED OPENING — a COUNT, first, and the whole of the
 * promise defence.
 *
 * IT REPLACED A STOPLIST, which was the wrong shape twice over: fail-OPEN on
 * five real spellings it did not list, and BYPASSABLE by an em-dash tail that
 * backtracked past the promise word before the lookahead ran. The mandate says
 * the count comes first, so requiring one is fail-CLOSED against every spelling
 * of a promise at once, present and future: a promise has no count. It is a
 * PROPERTY, not an enumeration of English.
 *
 * Up to two short words may sit between the count and its noun — `0 NEW
 * findings`, `2 GENUINE NEW funn`. Bounded and still required to END at the
 * noun, so the slot must open with a DIGIT whatever the words are. Measured:
 * one corpus line is lost without it, and no promise is admitted with it.
 *
 * THE PRICE, measured rather than assumed: two corpus lines state a real result
 * without opening on the count (`running the suite surfaced 1 finding`,
 * `dispatched a code-reviewer; 0 findings`) and stop minting. A deliberate loss
 * — the alternative is a judgment call about which prose openings are results.
 */
export const VERIFY_COUNT_FIRST =
  `${VERIFY_LEAD}(?:` +
  String.raw`\d{1,4}[ \t]*` +
  String.raw`(?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2}(?:findings?|funn)\b` +
  // D BEFORE X (v34): `5 defects (2 injected) of 7 findings` (8e279618), the
  // injected bracket required. Still a count first.
  String.raw`|\d{1,4}[ \t]*(?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2}(?:defects?|defekt(?:er)?)[ \t]*` +
  String.raw`\([ \t]*\d{1,4}[ \t]+(?:injected|innført)[ \t]*\)[ \t]+of[ \t]+` +
  String.raw`\d{1,4}[ \t]*(?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2}(?:findings?|funn)\b)`;

/**
 * ...and the OTHER mandated value, which a count rule alone would have thrown
 * away: a STATED SKIP written with the round in the bracket.
 *
 * `verify pass (fix round 6): skipped — docs-only` and `verify pass (fix round
 * 2) skipped: test-only pin` are the `verify pass skipped:` decision wearing the
 * pass branch's bracket, and they are compliant statements — measured, TEN of
 * them in the local corpus against six real promises. The word may sit on either
 * side of the terminator, so both positions are admitted, and the parser reads
 * such a statement as a SKIP rather than as a pass with no findings.
 */
export const VERIFY_SKIP_VALUE = String.raw`(?:skipped|skippet|hoppet[ \t]+over|sløyfet)\b`;

/**
 * The promise vocabulary — the one place a WORD list survives in this grammar,
 * because a skip states a reason rather than a tally and there is no count to
 * require of it. Everything around it is a property: the join class, the run
 * widths and the value alternatives are all shapes.
 */
const VERIFY_PROMISE_WORDS =
  String.raw`(?:pending|pågår|dispatch(?:ing|ed)|running|in[ \t]+flight|not[ \t]+yet` +
  String.raw`|still|TBD|venter|queued|underway|awaiting)`;

/**
 * A promise word sitting behind a join run — the refusal, in ONE place, and
 * used by BOTH branches since fix round 4.
 *
 * Round 3 composed it on the bracketed branch and left `verify pass skipped:`
 * composing `VERIFY_LEAD` instead, which is `[ \t]` and emphasis and nothing
 * else — so `skipped: (pending a decision)`, `skipped: ... pending`, `skipped:
 * ; pending`, `skipped: - pending`, `skipped: , pending` and `skipped: /pending`
 * minted on that branch and refused on its sibling. Seven pairs, measured.
 */
export const VERIFY_PROMISE_AFTER = `(?!${VERIFY_PROMISE_GAP}${VERIFY_PROMISE_WORDS}\\b)`;

/**
 * A skip with NO reason (v34, fix round 1 batch 2 amendment): after the
 * padding (emphasis, quotes, brackets, punctuation), a first word `none`,
 * `n/a` or `nothing` whatever follows it, or nothing but an optional `no` up
 * to the line's end. `none — docs only` (74f7e9d1) and a bare colon mint
 * nothing; `no production code` and `No. The diff is comments only.` mint.
 * Orchestrator ruling, Rune to confirm: the corpus has 1 `none — …` skip
 * meaning "nothing skipped" and 5 real `no …` skips.
 */
const VERIFY_EMPTY_PAD = String.raw`[ \t*_\x60"'“”‘’.,;:!?()\[\]—–-]*`;
const VERIFY_EMPTY_REASON =
  `${VERIFY_EMPTY_PAD}(?:(?:none|n\\/a|nothing)(?![A-Za-z0-9])|(?:no${VERIFY_EMPTY_PAD})?(?![^\\n]))`;
/** ...refused behind the same gap as a promise. */
export const VERIFY_NOT_EMPTY_AFTER = `(?!${VERIFY_PROMISE_GAP}${VERIFY_EMPTY_REASON})`;

/** A stated skip in the value slot, refusing a promised or empty one. */
export const VERIFY_SKIP_SLOT = `${VERIFY_SKIP_VALUE}${VERIFY_PROMISE_AFTER}${VERIFY_NOT_EMPTY_AFTER}`;

/**
 * The value slot itself: a COUNT or a SKIP word, behind an emphasis run.
 *
 * THE ORDER IS THE PRECEDENCE and it is load-bearing: a count wins. `verify
 * pass (fix round 3) on the PR whose CI everyone skipped: 4 findings, 0
 * defects` states a tally, and reading the `skipped` in its prose as the value
 * dropped that tally on the floor.
 */
export const VERIFY_VALUE = `(?:${VERIFY_COUNT_FIRST}|${VERIFY_LEAD}${VERIFY_SKIP_SLOT})`;

/**
 * The pass branch's value requirement, as a lookahead: the statement's own slot
 * opens with a count or a stated skip, or it mints nothing.
 *
 * The second alternative is the `(fix round 2) skipped:` spelling, where the
 * skip word sits BEFORE the terminator — anchored to the slot, so the word has
 * to be the last token before it rather than any token in the run.
 */
export const VERIFY_TERMINATED_BY_COUNT =
  `(?=${VERIFY_RUN}${VERIFY_TERMINATOR}${VERIFY_VALUE}` +
  `|${VERIFY_RUN}${VERIFY_SKIP_SLOT}${VERIFY_EMPH}${VERIFY_TERMINATOR})`;

/**
 * THE BATCH GUARD IS A SCANNER (class check, round 3), shared by the extractor
 * and `parseVerifyStatements`, which both call `verifyBatchRefused` on every
 * statement they match. It replaced a regex whose lookbehind saw one nesting
 * level: `(fix round 1 ((P3 batch 2)), 3 items)` and `(fix round 1 ((a)) batch
 * 2)` minted batchless.
 *
 * Read right after `fix round`, `class-check sweep` or a skip's `round`: the
 * round's number, then at most one well-formed token (`VERIFY_BATCH`), then no
 * other `batch` word before the scan ends. Anything else (`batch 0`,
 * `batch-2`, `1batch`, `batches`, `batch 2.5`, `batch 2 3 items`, a `batch`
 * after the items, inside or after a nested bracket at any depth, or with no
 * round number) refuses the line on both ends: a malformed batch keyed as a
 * batchless round would fold into, or split, round N. A `batch` glued behind a
 * letter, `_`, `-`, `/`, `.` or `@` is a name (`@r14-p1-batch`).
 *
 * WHERE THE SCAN ENDS: when the round sits inside an open `(` on its line, at
 * the `)` that closes that innermost bracket, across nested brackets of any
 * depth, dashes and colons; outside a bracket (a skip's head), at `)`, `:`, a
 * dash or the line's end.
 */
const VERIFY_BATCH_HEAD_RE = new RegExp(String.raw`(?:[ \t]*\d{1,4})?${VERIFY_BATCH}`, "iy");
const VERIFY_BATCH_NUMBERED_HEAD_RE = new RegExp(String.raw`[ \t]*\d{1,4}${VERIFY_BATCH}`, "iy");
const VERIFY_BATCH_WORD_RE = /batch/iy;
const VERIFY_BATCH_NAME_CHAR_RE = /[A-Za-z_@/.-]/;

/**
 * Does the bracket text after a round word at `from` state a `batch` other
 * than the canonical token? `numbered`: the word is `round` (the token needs
 * the round's number first); false after `sweep`, which takes it directly.
 */
export function verifyBatchTailRefused(text: string, from: number, numbered: boolean): boolean {
  // The innermost `(` still open at `from`, counted from the line's start.
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  let open = 0;
  for (let i = lineStart; i < from; i++) {
    if (text[i] === "(") open++;
    else if (text[i] === ")" && open > 0) open--;
  }
  const head = numbered ? VERIFY_BATCH_NUMBERED_HEAD_RE : VERIFY_BATCH_HEAD_RE;
  head.lastIndex = from;
  const canonical = head.exec(text);
  let depth = 0;
  for (let i = canonical ? from + canonical[0].length : from; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") break;
    if (open === 0 && (c === ")" || c === ":" || c === "—" || c === "–")) break;
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) break;
    VERIFY_BATCH_WORD_RE.lastIndex = i;
    if (VERIFY_BATCH_WORD_RE.test(text) && !(i > 0 && VERIFY_BATCH_NAME_CHAR_RE.test(text[i - 1]!))) return true;
  }
  return false;
}

/**
 * The round word of a pass bracket, and a skip's round word in its head or reason bracket.
 * A class check's stated round is read past (fix round 1 batch 3), so its number and batch follow.
 */
const VERIFY_PASS_ROUND_RE = new RegExp(
  String.raw`verify\s+pass\s*\([^\n]*?(?:fix[ \t]+(round)|${VERIFY_CLASS_CHECK}(?:${VERIFY_CLASS_CHECK_ROUND_LEAD}round(?=[ \t]*\d))?)\b`,
  "iy",
);
const VERIFY_SKIP_HEAD_RE = new RegExp(String.raw`verify\s+pass\s*skipped\b(${VERIFY_RUN})`, "iy");
const VERIFY_SKIP_ROUND_WORD_RE = /(?:\b|(?<=fiks))(?:round|runde)\b/gi;
const VERIFY_SKIP_TERMINATOR_RE = new RegExp(VERIFY_TERMINATOR, "y");
const VERIFY_SKIP_REASON_ROUND_RE = /\((?:fix[ \t-]?|fiks[ \t-]?)?(?:round|runde)\b/gi;

/**
 * THE VERIFY TEMPLATES' OWN UNFILLED SLOTS (v40, fix round 1 batch 2): `<why>`,
 * `<scope>`, `<scope of the pass>`, `<disposition>`, `K items`, `round N` or
 * `round R`, `batch B`, `X findings`, `D defects`, `(I injected)`, `Y/Y`,
 * `N/M`. A statement holding one is the template pasted (review-floor's Verify
 * gate bullet shows `verify pass skipped: <why>`), so it mints nothing and
 * answers no hand-back. Only these tokens: the merge gate's generic
 * `<lowercase>` slot refused an HTML tag and `mcp__<x>` in real lines (#298).
 * claude-skills `hooks/verify-gate-deny.sh` ports it as `VERIFY_TEMPLATE_SLOT_RE`.
 *
 * ONLY IN A SLOT POSITION (fix round 2 batch 3): a token anywhere on the line
 * refused a filled line whose disposition said "see fix round N's rule". The
 * head (`verify pass … ` to its terminator, scope bracket included) takes every
 * token; the tally takes `X findings`, `D defects` and `(I injected)`; the
 * red→green clause right after it takes `Y/Y`; a skip's reason and a
 * disposition are free text, refused only when the whole of it is one
 * placeholder (`VERIFY_TEMPLATE_PLACEHOLDER_RE`).
 */
const VERIFY_TEMPLATE_SLOT_RE =
  /<(?:why|scope(?: of the pass)?|disposition)>|\bK[ \t]+items?\b|\bround[ \t]+[NR]\b|\bbatch[ \t]+B\b|\bX[ \t]+findings\b|\bD[ \t]+defects\b|\(I[ \t]+injected\)|\bY\/Y\b|\bN\/M\b/g;
const VERIFY_TEMPLATE_TALLY_RE = /\bX[ \t]+findings\b|\bD[ \t]+defects\b|\(I[ \t]+injected\)/g;
const VERIFY_TEMPLATE_RED_GREEN_RE = /red[ \t]*(?:→|->)[ \t]*green[ \t*_:]*/gi;
const VERIFY_TEMPLATE_Y_RE = /Y\/Y(?![A-Za-z0-9_/])/y;
const VERIFY_TEMPLATE_CLAUSE_GAP_RE = /^[ \t*_]*[—–;,][ \t*_]*$/;
const VERIFY_TEMPLATE_PAD = String.raw`[ \t*_\x60"'“”‘’.,;:!?()\[\]—–-]*`;
const VERIFY_TEMPLATE_PLACEHOLDER_RE = new RegExp(
  String.raw`^${VERIFY_TEMPLATE_PAD}(<(?:why|scope(?: of the pass)?|disposition)>)${VERIFY_TEMPLATE_PAD}$`,
);
const VERIFY_TEMPLATE_SKIP_VALUE_RE = /[ \t]{0,4}[*_]{0,3}[ \t]{0,4}(?:skipped|skippet|hoppet[ \t]+over|sløyfet)\b[ \t*_]{0,4}[:—–]?/iy;
const VERIFY_TEMPLATE_SKIP_HEAD_RE = /^verify\s+pass\s*skipped\b/i;
const VERIFY_NEXT_STATEMENT_RE = /verify\s+pass/gi;

/**
 * Is `at` inside a CommonMark code span on its line (fix round 2 batch 3)? A
 * run of N backticks opens one, closed by the next run of exactly N; a run
 * with no closer is literal text. Parity read ``round N`` as outside code.
 * Backslash escapes are not read.
 */
export function codeSpanAt(text: string, at: number): boolean {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const nl = text.indexOf("\n", at);
  const end = nl < 0 ? text.length : nl;
  const runAt = (i: number) => {
    let n = 0;
    while (i + n < end && text[i + n] === "`") n++;
    return n;
  };
  for (let i = from; i < end && i <= at; ) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    const n = runAt(i);
    let close = -1;
    for (let j = i + n; j < end; ) {
      if (text[j] !== "`") {
        j++;
        continue;
      }
      const m = runAt(j);
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close < 0) {
      i += n;
      continue;
    }
    if (at < close + n) return true;
    i = close + n;
  }
  return false;
}

/**
 * Is the verify statement whose `verify` word sits at `at` the template, with a
 * slot POSITION left unfilled outside a code span? The statement runs to the
 * next `verify pass` on its line or the line's end. A position is code when
 * `insideCode` (the caller's parity, which keeps a stray tick's lenient
 * reading) or `codeSpanAt` says so.
 */
export function verifyTemplateRefused(text: string, at: number, insideCode: (at: number) => boolean = () => false): boolean {
  const lineEnd = text.indexOf("\n", at);
  const end = lineEnd < 0 ? text.length : lineEnd;
  VERIFY_NEXT_STATEMENT_RE.lastIndex = at + 1;
  const next = VERIFY_NEXT_STATEMENT_RE.exec(text);
  const stop = next && next.index < end ? next.index : end;
  const open = (i: number) => !insideCode(i) && !codeSpanAt(text, i);
  const anyIn = (re: RegExp, from: number, to: number) => {
    const segment = text.slice(0, to);
    re.lastIndex = from;
    for (let t = re.exec(segment); t; t = re.exec(segment)) if (open(t.index)) return true;
    return false;
  };
  const placeholder = (from: number) => {
    const p = VERIFY_TEMPLATE_PLACEHOLDER_RE.exec(text.slice(from, stop));
    return !!p && open(from + p[0].indexOf(p[1]!));
  };
  // The head: its first terminator (a `:` that does not open `://`, or a dash).
  let term = -1;
  for (let i = at; i < stop; i++) {
    const c = text[i];
    if (c === "—" || c === "–" || (c === ":" && text.slice(i, i + 3) !== "://")) {
      term = i;
      break;
    }
  }
  if (anyIn(VERIFY_TEMPLATE_SLOT_RE, at, term < 0 ? stop : term)) return true;
  if (term < 0) return false;
  const v = term + 1;
  // A skip: its reason is free text.
  if (VERIFY_TEMPLATE_SKIP_HEAD_RE.test(text.slice(at, term))) return placeholder(v);
  VERIFY_TEMPLATE_SKIP_VALUE_RE.lastIndex = v;
  const skipValue = VERIFY_TEMPLATE_SKIP_VALUE_RE.exec(text);
  if (skipValue && v + skipValue[0].length <= stop) return placeholder(v + skipValue[0].length);
  // A pass: the tally runs to its first dash or `;`, or to a red→green clause.
  let tallyEnd = stop;
  for (let i = v; i < stop; i++) {
    if (text[i] === "—" || text[i] === "–" || text[i] === ";") {
      tallyEnd = i;
      break;
    }
  }
  VERIFY_TEMPLATE_RED_GREEN_RE.lastIndex = v;
  const rg = VERIFY_TEMPLATE_RED_GREEN_RE.exec(text.slice(0, stop));
  const rgHere = !!rg && (rg.index < tallyEnd || VERIFY_TEMPLATE_CLAUSE_GAP_RE.test(text.slice(tallyEnd, rg.index)));
  if (anyIn(VERIFY_TEMPLATE_TALLY_RE, v, rgHere ? Math.min(tallyEnd, rg!.index) : tallyEnd)) return true;
  if (!rgHere) return tallyEnd < stop && placeholder(tallyEnd + 1);
  const yAt = rg!.index + rg![0].length;
  VERIFY_TEMPLATE_Y_RE.lastIndex = yAt;
  if (VERIFY_TEMPLATE_Y_RE.test(text.slice(0, stop)) && open(yAt)) return true;
  // The disposition follows the red→green clause's separator.
  for (let i = yAt; i < stop; i++) {
    if (text[i] === "—" || text[i] === "–" || text[i] === ";" || text[i] === ",") return placeholder(i + 1);
  }
  return false;
}

/**
 * Is the verify statement whose `verify` word sits at `at` refused for its
 * batch? A pass is read after its bracket's round word; a skip after every
 * round word in its head and every round bracket opening within 80 characters
 * of its terminator, as before.
 */
export function verifyBatchRefused(text: string, at: number): boolean {
  VERIFY_PASS_ROUND_RE.lastIndex = at;
  const pass = VERIFY_PASS_ROUND_RE.exec(text);
  if (pass) return verifyBatchTailRefused(text, at + pass[0].length, !!pass[1]);
  VERIFY_SKIP_HEAD_RE.lastIndex = at;
  const skip = VERIFY_SKIP_HEAD_RE.exec(text);
  if (!skip) return false;
  // A round word STARTING inside the run, read on the whole text so its
  // boundary sees the character before the run.
  const runAt = at + skip[0].length - skip[1]!.length;
  VERIFY_SKIP_ROUND_WORD_RE.lastIndex = runAt;
  for (let w = VERIFY_SKIP_ROUND_WORD_RE.exec(text); w && w.index <= runAt + skip[1]!.length; w = VERIFY_SKIP_ROUND_WORD_RE.exec(text)) {
    if (verifyBatchTailRefused(text, w.index + w[0].length, true)) return true;
  }
  const slot = at + skip[0].length;
  VERIFY_SKIP_TERMINATOR_RE.lastIndex = slot;
  if (!VERIFY_SKIP_TERMINATOR_RE.test(text)) return false;
  const reasonAt = slot + 1;
  const lineEnd = text.indexOf("\n", reasonAt);
  const reason = text.slice(reasonAt, lineEnd < 0 ? text.length : lineEnd);
  for (const w of reason.matchAll(VERIFY_SKIP_REASON_ROUND_RE)) {
    if (w.index! > 80) break;
    if (verifyBatchTailRefused(text, reasonAt + w.index! + w[0].length, true)) return true;
  }
  return false;
}

/**
 * ...and the `verify pass skipped` branch's own refusal — the SAME join run,
 * since fix round 4. It composed `VERIFY_LEAD` before, which is what put this
 * branch outside the class.
 */
export const VERIFY_NOT_PROMISED =
  `(?!${VERIFY_RUN}${VERIFY_TERMINATOR}${VERIFY_PROMISE_GAP}${VERIFY_PROMISE_WORDS}\\b)` +
  // ...nor a promise right after `skipped`, before the terminator (v34, issue
  // #264: `verify pass skipped pending the fix round: will run after.`), nor
  // an empty reason (`skipped: none`).
  VERIFY_PROMISE_AFTER +
  `(?!${VERIFY_RUN}${VERIFY_TERMINATOR}${VERIFY_PROMISE_GAP}${VERIFY_EMPTY_REASON})`;

/**
 * ...and the skip branch's terminator, as a lookahead (v30, issue #260): the
 * same `VERIFY_RUN` then `VERIFY_TERMINATOR` the parser's skip alternative
 * requires. Without it `PHRASE_TAIL` closed a skip on a verdict word
 * (`… were skipped`, `… is now closed`) or a colon past the run's 120
 * characters, and the extractor minted a row the parser read as `[]`.
 */
export const VERIFY_SKIP_TERMINATED = `(?=${VERIFY_RUN}${VERIFY_TERMINATOR})`;

/**
 * The pieces a structural test compares across the two ends. Every one of them
 * is checked on EVERY use, on both sides — `toContain` is not the structural
 * test, because a side that re-types one of its two uses still contains the
 * shared string at the other.
 */
export const VERIFY_GRAMMAR = {
  terminator: VERIFY_TERMINATOR,
  prUrl: PR_URL,
  roundTarget: VERIFY_ROUND_TARGET,
  roundScope: VERIFY_ROUND_SCOPE,
  sliceTarget: VERIFY_SLICE_TARGET,
  join: VERIFY_JOIN,
  joinMax: VERIFY_JOIN_MAX,
  joinRun: VERIFY_JOIN_RUN,
  promiseGap: VERIFY_PROMISE_GAP,
  run: VERIFY_RUN,
  lead: VERIFY_LEAD,
  emph: VERIFY_EMPH,
  countFirst: VERIFY_COUNT_FIRST,
  skipValue: VERIFY_SKIP_VALUE,
  value: VERIFY_VALUE,
  skipSlot: VERIFY_SKIP_SLOT,
  promiseAfter: VERIFY_PROMISE_AFTER,
  emptyReason: VERIFY_EMPTY_REASON,
  notEmptyAfter: VERIFY_NOT_EMPTY_AFTER,
  terminatedByValue: VERIFY_TERMINATED_BY_COUNT,
  notPromised: VERIFY_NOT_PROMISED,
  skipTerminated: VERIFY_SKIP_TERMINATED,
  batch: VERIFY_BATCH,
} as const;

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
const REVIEW_TARGET_LINE_RE = /^[ \t]*[*_]*Review[ \t]+target[*_]*:[*_]*[ \t]*(\S*)/i;

/**
 * The brief's leading `Review target:` block: each line's raw ref, the line
 * itself (v26, for `review-target-malformed`), and the text from the first
 * line after the block. Moved here from the extractor in v24; both ends read it.
 */
export function leadingTargetBlock(text: string): { refs: string[]; lines: string[]; rest: string } {
  const lines = text.split("\n");
  const refs: string[] = [];
  const block: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const m = REVIEW_TARGET_LINE_RE.exec(line);
    if (!m) break;
    refs.push(m[1]!);
    block.push(line);
  }
  return { refs, lines: block, rest: lines.slice(i).join("\n") };
}

function verifyTemplateOpenRe(allowScoped: boolean): RegExp {
  const prefix = allowScoped ? "Adversarial(?: scoped)?" : "Adversarial";
  return new RegExp(
    String.raw`^[ \t*_]*(?:${prefix} verify of (?:${VERIFY_ROUND_SCOPE}|[A-Za-z][\w-]{0,40}[ \t]+)?fix round|Scoped verify pass|Closing verify pass)\b`,
    "i",
  );
}

/**
 * The verify-brief template's opening (skills `review-floor/SKILL.md`): the
 * brief's first line after its leading target block, emphasis allowed. A brief
 * opening this way is a review whatever agent type it went to, except an
 * implementer type (`isReviewLaunch`). A quote mark
 * (`>`, `"`) before it is a QUOTED template, not this brief's opening. Fix
 * round 1 adds the two openers sessions write for a scoped or closing verify
 * (`SCOPED VERIFY PASS for …`, 34e229d1; de590bea's three verify briefs). The
 * extractor's review-launch detection reads this same regex (v26). Fix round 1
 * batch 2: the template names the verify line's scope before the round
 * (`Adversarial verify of P3 fix round 2 batch 1 on …`) — the line's own scope
 * grammar, or one bare word — so a strong slice scope is named in the opening
 * `silenceFlags` reads. The scopeless opening still reads. v44 also takes
 * `Adversarial scoped verify of …` (#4).
 */
export const VERIFY_TEMPLATE_OPEN_RE = verifyTemplateOpenRe(true);
// The pre-cut-off classifier keeps the v34 wording on historical replays.
export const LEGACY_VERIFY_TEMPLATE_OPEN_RE = verifyTemplateOpenRe(false);

/**
 * A VERIFY LAUNCH's opening for `silenceFlags`: the template, or the two E4
 * openers opencode verify briefs use (`Fresh verifier`, `You are a fresh
 * verifier`). Ruling N7: the E4 openers widen verify-launch matching only and
 * make no review, so a launch they open reaches `silenceFlags` only when it is
 * a review by its type or another opener.
 */
export const VERIFY_LAUNCH_OPEN_RE = new RegExp(
  String.raw`(?:${VERIFY_TEMPLATE_OPEN_RE.source})|^[ \t*_]*(?:Fresh verifier|You are a fresh verifier)\b`,
  "i",
);

/** One VERIFY STATEMENT read out of a stored `gate-verify` quote. */
export interface VerifyStatement {
  /** `verify pass skipped: …` rather than a tally line. */
  skip: boolean;
  /** The `N` of `fix round N`, when the statement states one. */
  round: number | null;
  /** The bracket's scope prefix (`#481`, `muninn #470`, `PR #16, `), lowercased. */
  scope: string | null;
  /**
   * `batch B` after the round (v28, ruling E1): which batch of round N's
   * finding set this closes. Null when unstated. Only the dedup key reads it.
   */
  batch: number | null;
  /** `K items` (v24, ruling C2): the findings the round set out to fix. Null when unstated. */
  items: number | null;
  /** `X findings` / `X funn` — null only on a skip. */
  findings: number | null;
  /**
   * `, D defects` — the round-9 slot, and the whole reason this parser exists.
   * Null means the statement predates the slot or omitted it, NEVER "zero
   * defects": the injection rate is undefined over statements carrying no slot,
   * which is why `PipelineCompliance` counts the slot-bearing population apart.
   */
  defects: number | null;
  /**
   * `, N inert fixes` where the statement states one beside D rather than
   * inside it (round-10 R10-5). It is ALREADY COUNTED IN `defects` — this field
   * is what makes the fold auditable, not a second number to add.
   */
  inertFixes: number | null;
  /**
   * `(I injected)` right after D — the defects the fix round ITSELF introduced
   * (v15, round-11 R11-5), where D keeps counting every production defect or
   * inert fix the pass found, pre-existing ones included. Null when the line
   * carries no slot, or states I > D, which is refused as unreadable rather
   * than stored as data: I is a subset of D by definition.
   */
  injected: number | null;
  /** I as written (v43), also where it exceeds D and `injected` refuses it. `repeatsVerifyLine` reads it. */
  injectedStated: number | null;
  /** The first 60 characters of what follows the counts, folded for the key. */
  disposition: string;
  /**
   * The HEAD and TAIL words (v43), lowercased runs of letters and digits: what
   * stands before the end of the counts and is neither key, count nor form, and
   * what follows. `separateVerifyLines` defines both and compares them.
   */
  head: string[];
  words: string[];
  /**
   * The disposition states `page correction` (v37, round-17 D2): a one-page
   * correction sweep, whose K counts claims with no cap. Present only when true,
   * and read from the line rather than from `disposition`, which a long red→green
   * clause can push the tag out of. A restatement never loses it (`fold`).
   */
  pageCorrection?: true;
  /**
   * The statement opens its line (v21) — nothing but space, emphasis or a
   * heading mark before it. A bulleted or mid-line statement is shaped like a
   * recap, and the dedup never splits one off a round across a merge.
   */
  opensLine: boolean;
  /**
   * ...or opens a SENTENCE (fix round 1): `opensLine`, or a full stop and a
   * space before it. Read for a round-less SKIP only, which a session often
   * states as the second sentence of a landing note (`PR5 docs fix committed.
   * verify pass skipped: docs only`); a round's tally restated that way is a
   * recap's shape (`- Fix round 1 closed 9 findings. verify pass (fix round
   * 1): …`), so a pass still needs `opensLine` to split.
   */
  opensSentence: boolean;
}

/**
 * ONE STATEMENT PER STATEMENT, not one per quote.
 *
 * A stored `gate-verify` quote is the whole matched LINE, and a line carries
 * more than the statement that minted it. Fix round 1 measured three ways that
 * bit:
 *
 *  - the findings count was read from ANYWHERE in the quote, so a host line
 *    whose own prose states a number first (`review floor: found 4 findings, 2
 *    defects … — verify pass (fix round 2): 0 findings, 0 defects`) parsed as
 *    {4, 2}. 2 of the 276 corpus quotes carry a count before the phrase. The
 *    count is now taken ONLY from the statement's own value slot;
 *  - the pass/skip split was a free search for `verify pass skipped` over the
 *    whole quote, so 4 corpus rows that state a PASS and mention a skip later
 *    counted as skips (212/46 by the shipped rule against 221/37 anchored);
 *  - a RECAP line restating several rounds (`… verify pass (fix round 1): 9
 *    findings … verify pass (fix round 2): 6 findings …`, 7 of 276) counted as
 *    one round wearing the first statement's numbers.
 *
 * So the quote is SCANNED and every statement in it is its own round. A
 * statement that does not satisfy the minting rules — a pass whose value slot
 * does not open with a count, a skip whose reason opens with a promise — is not
 * returned at all, which is what keeps this parser and the extractor from
 * drifting: anything that minted yields at least one statement here.
 *
 * PURE AND TOTAL: no throw, no assumed shape, `[]` for a quote that states none.
 */
const VERIFY_STATEMENT_RE = new RegExp(
  String.raw`verify[ \t]+pass[ \t]*(?:` +
    // THE SCOPE SLOT IS THE EXTRACTOR'S OWN (fix round 1) — `VERIFY_ROUND_SCOPE`,
    // not a free-text bracket with a width of its own. It carries no capture
    // group, so the numbering below is unchanged, and it is optional, so `m[1]`
    // is `undefined` for an unscoped round where it used to be `""`.
    // Groups: 1 scope, 2 round, 3 `class-check sweep` (v24), 4 run, 5 skip.
    String.raw`\((${VERIFY_ROUND_SCOPE})(?:fix[ \t]+round[ \t]*(\d{1,4})?` +
    String.raw`|(${VERIFY_CLASS_CHECK}(?:${VERIFY_CLASS_CHECK_ROUND_LEAD}round[ \t]*\d{1,4}(?!\d)|(?![ \t]*\d)))\b)(` +
    VERIFY_RUN +
    `)${VERIFY_TERMINATOR}` +
    String.raw`|(skipped)\b` +
    VERIFY_RUN +
    VERIFY_TERMINATOR +
    String.raw`)`,
  "gi",
);
const VERIFY_FINDINGS_FIRST_RE = new RegExp(`^${VERIFY_COUNT_FIRST}`, "i");
/** `, K items` opening the run after the round (v24). */
const VERIFY_ITEMS_RE = /^[ \t]*,[ \t]*(\d{1,4})[ \t]+items?\b/i;
/**
 * A scope AFTER the round, alone in the bracket's tail: `(class-check sweep,
 * P1)` (v24), or after the items: `(fix round 1, 3 items, claude-usage #250)`.
 */
/** `batch B` opening the run after the round (v28); the items and a trailing scope follow it. */
const VERIFY_BATCH_RE = new RegExp(`^${VERIFY_BATCH}`, "i");
/** The batch token at the head of `text`: B and the token's length, or null. */
const readVerifyBatch = (text: string): { batch: number; length: number } | null => {
  const b = VERIFY_BATCH_RE.exec(text);
  return b ? { batch: Number(/\d+/.exec(b[0])![0]), length: b[0].length } : null;
};
const VERIFY_TRAILING_SCOPE_RE = new RegExp(
  String.raw`^(?:${VERIFY_ITEMS})?[ \t]*,[ \t]*(${VERIFY_SLICE_TARGET}|${VERIFY_BRANCH_TARGET}|${VERIFY_REV_TARGET}|${VERIFY_ROUND_TARGET}|${VERIFY_NAMED_SLICE})[ \t]*\)`,
  "i",
);
const VERIFY_FINDINGS_CAP_RE = new RegExp(
  `^${VERIFY_LEAD}(\\d{1,4})[ \\t]*` +
    String.raw`((?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2})(?:findings?|funn)\b`,
  "i",
);
/** D before X (v34), `VERIFY_COUNT_FIRST`'s second order: groups 1 D, 3 I, 4 X; 2 and 5 the words before the nouns. */
const VERIFY_DEFECTS_FIRST_CAP_RE = new RegExp(
  `^${VERIFY_LEAD}` +
    String.raw`(\d{1,4})[ \t]*((?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2})(?:defects?|defekt(?:er)?)[ \t]*` +
    String.raw`\([ \t]*(\d{1,4})[ \t]+(?:injected|innført)[ \t]*\)[ \t]+of[ \t]+` +
    String.raw`(\d{1,4})[ \t]*((?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2})(?:findings?|funn)\b`,
  "i",
);
/**
 * A stated skip in the value slot, on either side of the terminator —
 * COMPOSED FROM THE SHARED GRAMMAR, not mirrored from it (fix round 3).
 *
 * `_FIRST` reads the slot AFTER the terminator, behind a value lead.
 */
const VERIFY_SKIP_VALUE_FIRST_RE = new RegExp(`^${VERIFY_LEAD}${VERIFY_SKIP_VALUE}`, "i");
/**
 * ...and `_TAIL` reads the slot BEFORE it, behind the skip word's own
 * pre-terminator run (`VERIFY_EMPH`) and anchored to the run's end, so the word
 * has to be the last token rather than any token in the run.
 */
const VERIFY_SKIP_VALUE_TAIL_RE = new RegExp(`${VERIFY_SKIP_VALUE}${VERIFY_EMPH}$`, "i");
/**
 * The defect slot, taken ONLY from the token that follows the findings count.
 *
 * A free search would take `no defects were injected` at its word wherever it
 * sat in the disposition, and `verifyDefectRounds / verifyWithDefectSlot` is a
 * rate about a STATED slot. The separator class carries the em and en dash
 * beside the comma and semicolon (fix round 1): the mandate writes a comma, and
 * a punctuation drift to `4 findings — 1 defect` would otherwise zero
 * `verifyWithDefectSlot` without anything going red.
 */
const VERIFY_DEFECTS_AFTER_RE =
  /^[ \t]*[,;—–][ \t]*(\d{1,4})[ \t]*((?:[A-Za-zæøåÆØÅ-]{1,12}[ \t]+){0,2})(?:defects?|defekt(?:er)?)\b/i;

/**
 * AN INERT-FIX COUNT STATED BESIDE D, WHICH BELONGS INSIDE IT (round-10 R10-5).
 *
 * The contract defines D as "the count of findings that are a production defect
 * OR AN INERT FIX", and three lines in the round-10 window split it — `0
 * defects, 2 inert fixes`, `0 production defects, 2 inert fixes` — so rounds
 * that injected two inert fixes each read as clean and the injection rate read
 * them as zeroes. Folding at parse time is the one repair that does not need
 * the line rewritten: the statement carries both numbers, and the contract says
 * what their sum is.
 *
 * READ OFF THE TOKEN THAT FOLLOWS the previous count, exactly as D is read off
 * the token that follows the findings count, and for the same reason — a free
 * search would take `no inert fixes were found` at its word from anywhere in
 * the disposition.
 *
 * THE SEPARATOR IS A COMMA OR THE CONJUNCTION, not a comma and then optionally
 * the conjunction (fix round 1): the `(?:and|og)` alternative sat BEHIND a
 * required `[,;—–]`, so `0 defects and 2 inert fixes` — the spelling with no
 * comma, which is the one a sentence uses — could not reach it, and the
 * alternative was unreachable in every line it was written for. `fiks` joins
 * `fikser`/`fikse` for the same reason: `fikser?` is Norwegian PLURAL with an
 * optional `r`, so the singular `1 inert fiks` was the one shape the Norwegian
 * half could not read.
 */
/**
 * THE INJECTED SLOT, `(I injected)`, read off the token that follows D (v15,
 * round-11 R11-5) — the same adjacency D is held to, for the same reason.
 *
 * D mixed two quantities: a round-3 pass that found a defect already on
 * `origin/main` scored as an injection. The line now splits them without
 * changing D's meaning: `X findings, D defects (I injected)`. Norwegian
 * mirrors D's `defekt(er)`: `(I innført)`. A qualifier after a comma or dash
 * inside the bracket (`(0 injected, ikke påvist …)`, session 2212ef02) still
 * states I (v21).
 */
const VERIFY_INJECTED_AFTER_RE =
  /^[ \t]*\([ \t]*(\d{1,4})[ \t]+(?:injected|innført)(?:[ \t]*[,;—–]([^()\n]{0,120}))?[ \t]*\)/i;

const VERIFY_INERT_AFTER_RE =
  /^[ \t]*(?:[,;—–][ \t]*(?:(?:and|og)[ \t]+)?|(?:and|og)[ \t]+)(\d{1,4})[ \t]*inerte?[ \t]+(?:fix(?:es)?|fiks(?:er?)?)\b/i;
/**
 * THE SAME GAP on both branches (fix rounds 4 and 5). This one reads the slot
 * after a terminator — the `verify pass skipped:` branch — and composed
 * `VERIFY_LEAD` until round 4, which is what put that branch outside the class:
 * seven promise spellings parsed as stated skips while the bracketed sibling
 * refused them.
 *
 * BYTE-IDENTICAL TO `VERIFY_PROMISE_AFTER_RE` since round 5, when both moved
 * onto `VERIFY_PROMISE_GAP`. Kept as two names because the two CALL SITES read
 * differently — this one is asked at the head of a value slot, the other after
 * a skip word that may sit before the terminator — and a single name would make
 * the next change to one of them silently a change to both. Collapsing them is
 * in the follow-up issue named in the PR body, not in this round: this round
 * adds no production code.
 */
const VERIFY_PROMISE_FIRST_RE = new RegExp(`^${VERIFY_PROMISE_GAP}${VERIFY_PROMISE_WORDS}\\b`, "i");
/**
 * ...and the promise sitting behind the same GAP, which is the same union the
 * extractor's `VERIFY_PROMISE_AFTER` refuses on — one spelling, two readers.
 *
 * BYTE-IDENTICAL TO `VERIFY_PROMISE_FIRST_RE` since round 5; see there for why
 * the two names are kept and where they are collapsed.
 */
const VERIFY_PROMISE_AFTER_RE = new RegExp(
  `^${VERIFY_PROMISE_GAP}${VERIFY_PROMISE_WORDS}\\b`,
  "i",
);

/** An empty reason (v34) behind the promise gap — the extractor's `VERIFY_NOT_EMPTY_AFTER`. */
const VERIFY_EMPTY_FIRST_RE = new RegExp(`^${VERIFY_PROMISE_GAP}${VERIFY_EMPTY_REASON}`, "i");

/** A skip's bracket in the C2 shape: 1 scope, 2 round, batch (v28), 3 items (fix round 1). */
const VERIFY_SKIP_SCOPE_RE = new RegExp(
  String.raw`\bskipped[ \t]*\((${VERIFY_ROUND_SCOPE})(${VERIFY_ROUND_PHRASE}[ \t]*\d{0,4})` +
    String.raw`(?:${VERIFY_BATCH})?(?:[ \t]*,[ \t]*(\d{1,4})[ \t]+items?\b)?`,
  "i",
);

/**
 * The parser's compiled sources, for the structural test that asks whether both
 * ends still COMPOSE the shared grammar rather than re-typing it.
 */
export const VERIFY_PARSER_SOURCES = {
  statement: VERIFY_STATEMENT_RE.source,
  countFirst: VERIFY_FINDINGS_FIRST_RE.source,
  countCapture: VERIFY_FINDINGS_CAP_RE.source,
  skipFirst: VERIFY_SKIP_VALUE_FIRST_RE.source,
  skipTail: VERIFY_SKIP_VALUE_TAIL_RE.source,
  promiseFirst: VERIFY_PROMISE_FIRST_RE.source,
  promiseAfter: VERIFY_PROMISE_AFTER_RE.source,
  emptyFirst: VERIFY_EMPTY_FIRST_RE.source,
  batch: VERIFY_BATCH_RE.source,
  skipScope: VERIFY_SKIP_SCOPE_RE.source,
} as const;

/** Is `at` inside a backtick code span, counting backticks from its line's start? */
function backtickOpenAt(text: string, at: number): boolean {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  let n = 0;
  for (let i = from; i < at; i++) if (text[i] === "`") n++;
  return n % 2 === 1;
}

export function parseVerifyStatements(quote: string): VerifyStatement[] {
  const out: VerifyStatement[] = [];
  VERIFY_STATEMENT_RE.lastIndex = 0;
  const starts: number[] = [];
  const raw: RegExpExecArray[] = [];
  for (let m = VERIFY_STATEMENT_RE.exec(quote); m; m = VERIFY_STATEMENT_RE.exec(quote)) {
    // A MALFORMED BATCH REFUSES THE STATEMENT, pass or skip, through the
    // scanner the extractor calls too; the scan resumes where a refused
    // regex position would have.
    if (verifyBatchRefused(quote, m.index)) {
      VERIFY_STATEMENT_RE.lastIndex = m.index + 1;
      continue;
    }
    // ...and so does an unfilled template slot (v40, fix round 1 batch 2),
    // outside a code span on the statement's own line.
    if (verifyTemplateRefused(quote, m.index, (t) => backtickOpenAt(quote, t))) {
      VERIFY_STATEMENT_RE.lastIndex = m.index + 1;
      continue;
    }
    starts.push(m.index);
    raw.push(m);
  }
  // Bounded by the NEXT statement, so a recap's dispositions cannot bleed.
  const restOf = (i: number) =>
    quote.slice(raw[i]!.index + raw[i]![0].length, starts[i + 1] ?? quote.length);
  // ...but an EMPTY reason is read to the line's end, as the extractor reads
  // it, whatever statement follows on that line (fix round 1 batch 2).
  const lineOf = (i: number) => quote.slice(raw[i]!.index + raw[i]![0].length);
  // Is the `verify pass skipped` statement at `i` refused: a promise or an
  // empty reason? The template guard below asks the same question.
  const skipRefused = (i: number): boolean =>
    VERIFY_PROMISE_FIRST_RE.test(restOf(i)) ||
    VERIFY_EMPTY_FIRST_RE.test(lineOf(i)) ||
    // A promise right after `skipped`, before the terminator (v34).
    VERIFY_PROMISE_AFTER_RE.test(raw[i]![0].slice(raw[i]![0].search(/skipped/i) + "skipped".length));
  // The round a full-template skip inherits from the zero tally before it (v21).
  let carried: (VerifyKeyText & { items: number | null; head: string[] }) | null = null;
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i]!;
    const rest = restOf(i);
    const opensLine = VERIFY_OPENS_LINE_RE.test(quote.slice(0, m.index));
    const opensSentence = opensLine || VERIFY_OPENS_SENTENCE_RE.test(quote.slice(0, m.index));
    if (m[5]) {
      if (skipRefused(i)) continue;
      // THE ROUND A SKIP NAMES (fix round 1): `verify pass skipped (fix round
      // 4): …` before the colon, or `verify pass skipped: comments only (fix
      // round 3)` in a bracket opening near the reason. Read as null, every
      // skip a session stated keyed alike, and a merge was all that told them
      // apart.
      const head = VERIFY_SKIP_ROUND_HEAD_RE.exec(m[0]);
      const reason = head ? null : VERIFY_SKIP_ROUND_REASON_RE.exec(rest.slice(0, 80));
      const named = head ?? reason;
      // ...and its scope, batch and items: `skipped (P3 fix round 2 batch 2, 3 items):`,
      // `comments only (fix round 1 batch 2)` (fix round 1, v28) — the batch
      // through the shared reader, right after the round's number.
      const scoped = VERIFY_SKIP_SCOPE_RE.exec(m[0]);
      const tail = named ? (head ? m[0] : rest).slice(named.index + named[0].length) : "";
      const batchM = named ? readVerifyBatch(tail) : null;
      const itemsM = named ? VERIFY_ITEMS_RE.exec(tail.slice(batchM?.length ?? 0)) : null;
      const key: VerifyKeyText = {
        round: carried?.round ?? (named ? Number(named[1]) : null),
        scope: carried?.scope ?? (scoped?.[1]?.trim().toLowerCase() || null),
        batch: carried?.batch ?? batchM?.batch ?? null,
      };
      // HEAD and TAIL (v43): the form's words and the key's text blanked out.
      const skipAt = m[0].search(/skipped/i) + "skipped".length;
      let headText = blankText(m[0], 0, skipAt);
      if (scoped) {
        const at = scoped.index + scoped[0].indexOf("(") + 1;
        const roundAt = at + scoped[1]!.length;
        if (sameVerifyScope(scoped[1]!, key.scope)) headText = blankText(headText, at, roundAt);
        headText = blankVerifyRound(headText, roundAt, roundAt + scoped[2]!.length, key);
        // The template's own `K items` said again.
        if (scoped[3] && carried?.items === Number(scoped[3])) {
          const end = scoped.index + scoped[0].length;
          headText = blankText(headText, m[0].lastIndexOf(",", end), end);
        }
      }
      let tailText = rest;
      if (named) {
        const end = named.index + named[0].length;
        const at = end - VERIFY_ROUND_TEXT_RE.exec(named[0])![0].length;
        if (head) headText = blankVerifyRound(headText, at, end, key);
        else tailText = blankVerifyRound(tailText, at, end, key);
      }
      out.push({
        skip: true,
        ...key,
        items: carried?.items ?? (scoped?.[3] ? Number(scoped[3]) : itemsM ? Number(itemsM[1]) : null),
        findings: null,
        defects: null,
        inertFixes: null,
        injected: null,
        injectedStated: null,
        disposition: foldDisposition(rest),
        head: [...(carried?.head ?? []), ...verifyWordsOf(headText)],
        words: verifyWordsOf(tailText),
        opensLine: carried ? VERIFY_OPENS_LINE_RE.test(quote.slice(0, raw[i - 1]!.index)) : opensLine,
        opensSentence: carried
          ? VERIFY_OPENS_LINE_RE.test(quote.slice(0, raw[i - 1]!.index)) ||
            VERIFY_OPENS_SENTENCE_RE.test(quote.slice(0, raw[i - 1]!.index))
          : opensSentence,
      });
      carried = null;
      continue;
    }
    carried = null;
    // A class-check sweep is round 3, and its slice may follow it: `(class-check
    // sweep, P1)` (v24). `batch B` (v28), then `, K items` (ruling C2), ride
    // after the round.
    const batchM = readVerifyBatch(m[4] ?? "");
    const batch = batchM?.batch ?? null;
    const afterBatch = (m[4] ?? "").slice(batchM?.length ?? 0);
    const trailing = !m[1]?.trim() ? VERIFY_TRAILING_SCOPE_RE.exec(afterBatch) : null;
    const scope = (m[1]?.trim() || trailing?.[1] || "").toLowerCase() || null;
    // A class check is round 3 unless its bracket states the round (batch 3).
    const round = m[2] ? Number(m[2]) : m[3] ? Number(/(\d+)$/.exec(m[3])?.[1] ?? 3) : null;
    const itemsM = VERIFY_ITEMS_RE.exec(afterBatch);
    const items = itemsM ? Number(itemsM[1]) : null;
    // The bracket's HEAD words (v43): the text after the round and batch, less a scope that follows them.
    const trailingAt = trailing ? trailing[0].lastIndexOf(trailing[1]!) : 0;
    const bracket = trailing ? blankText(afterBatch, trailingAt, trailingAt + trailing[1]!.length) : afterBatch;
    // THE VALUE DECIDES, AND A COUNT WINS (`VERIFY_VALUE`'s own order). A skip
    // word in the statement's PROSE is not the statement's value: `verify pass
    // (fix round 3) on the PR whose CI everyone skipped: 4 findings, 0 defects`
    // states a tally, and reading that `skipped` as the value dropped it.
    const counted = VERIFY_FINDINGS_FIRST_RE.test(rest);
    if (!counted) {
      // A STATED SKIP wearing the pass branch's bracket, on either side of the
      // terminator — a decision, not a tally, and not a pass with no findings.
      // Its reason gets the same promise refusal the `verify pass skipped:`
      // spelling gets: one rule for the kind, not two.
      const head = VERIFY_SKIP_VALUE_FIRST_RE.exec(rest);
      const tail = !head && VERIFY_SKIP_VALUE_TAIL_RE.test(m[4] ?? "");
      if (head || tail) {
        const reason = head ? rest.slice(head[0].length) : rest;
        const reasonLine = head ? lineOf(i).slice(head[0].length) : lineOf(i);
        // THE TERNARY IS A NO-OP since fix round 5: the two regexes are
        // byte-identical, both composed from `VERIFY_PROMISE_GAP`. It is left
        // standing because the two CALL SITES are different questions and the
        // next change to one of them should not be a silent change to both;
        // collapsing the pair is the follow-up issue, not this round.
        if (head ? VERIFY_PROMISE_AFTER_RE.test(reason) : VERIFY_PROMISE_FIRST_RE.test(reason)) {
          continue;
        }
        if (VERIFY_EMPTY_FIRST_RE.test(reasonLine)) continue;
        out.push({
          skip: true,
          round,
          scope,
          batch,
          items,
          findings: null,
          defects: null,
          inertFixes: null,
          injected: null,
          injectedStated: null,
          disposition: foldDisposition(reason),
          head: verifyWordsOf(bracket.replace(VERIFY_SKIP_VALUE_TAIL_RE, "")),
          words: verifyWordsOf(reason),
          opensLine,
          opensSentence,
        });
      }
      continue;
    }
    // X then D (the mandate's order), or D (I) of X (v34): one of the two
    // matched, since `VERIFY_COUNT_FIRST` is their union.
    const f = VERIFY_FINDINGS_CAP_RE.exec(rest);
    const dFirst = f ? null : VERIFY_DEFECTS_FIRST_CAP_RE.exec(rest)!;
    const findings = Number(f ? f[1] : dFirst![4]);
    const afterFindings = rest.slice((f ?? dFirst)![0].length);
    const d = f ? VERIFY_DEFECTS_AFTER_RE.exec(afterFindings) : null;
    // The injected slot rides on D and only on D: with no D there is nothing
    // for I to be a subset of.
    const inj = d ? VERIFY_INJECTED_AFTER_RE.exec(afterFindings.slice(d[0].length)) : null;
    const afterDefects = d
      ? afterFindings.slice(d[0].length + (inj ? inj[0].length : 0))
      : afterFindings;
    // READ WHEREVER IT SITS, and folded into D only where a D was stated (fix
    // round 1). The `d &&` guard that used to stand here claimed it stopped a D
    // being invented from the tail; `defects` is null with no slot either way,
    // so all the guard bought was an inert count the payload could not show.
    const inert = VERIFY_INERT_AFTER_RE.exec(afterDefects);
    const stated = dFirst ? Number(dFirst[1]) : d ? Number(d[1]) : null;
    const defects = stated !== null ? stated + (inert ? Number(inert[1]) : 0) : null;
    const injectedStated = dFirst ? Number(dFirst[3]) : inj ? Number(inj[1]) : null;
    // I > D is refused, not clamped: a line that says it injected more defects
    // than it found is misstated, and either number could be the wrong one.
    // Compared against the FOLDED D, since the contract counts inert fixes in D.
    const injected = injectedStated !== null && defects !== null && injectedStated <= defects ? injectedStated : null;
    // THE FULL TEMPLATE WRITTEN AROUND A SKIP (v21, session e364741a):
    // `verify pass (fix round 3): 0 findings, 0 defects (0 injected) — red→green
    // 0/0 — verify pass skipped: …` is one decision, the skip, and its zero
    // tally is the template's placeholder rather than a clean pass. Only an
    // all-zero tally followed by nothing but its red→green clause qualifies; a
    // pass with a disposition of its own and a skip after it are two rounds.
    const next = raw[i + 1];
    const stating = inert ? afterDefects.slice(inert[0].length) : afterDefects;
    const slotWords = dFirst ? [dFirst[2], dFirst[5]] : [f![2], d?.[2], inj?.[2]];
    const head = verifyWordsOf([bracket, ...slotWords.map((w) => w ?? "")].join(" "));
    if (
      next?.[5] &&
      // ...and a REFUSED skip after it is no skip (fix round 1 batch 2): the
      // pass stands, as it does before `skipped: pending`.
      !skipRefused(i + 1) &&
      findings === 0 &&
      (defects === null || defects === 0) &&
      VERIFY_TEMPLATE_FILLER_RE.test(stating)
    ) {
      const note = VERIFY_TEMPLATE_FILLER_RE.exec(stating)![1] ?? "";
      carried = { round, scope, batch, items, head: [...head, ...verifyWordsOf(note)] };
      continue;
    }
    out.push({
      skip: false,
      round,
      scope,
      batch,
      items,
      findings,
      defects,
      inertFixes: inert ? Number(inert[1]) : null,
      injected,
      injectedStated,
      disposition: foldDisposition(stating),
      head,
      words: verifyWordsOf(stating),
      ...(VERIFY_PAGE_CORRECTION_RE.test(afterDefects.split("\n", 1)[0]!) ? { pageCorrection: true as const } : {}),
      opensLine,
      opensSentence,
    });
  }
  return out;
}

/** The words `VerifyStatement.head` and `.words` hold: runs of letters and digits, lowercased. */
const verifyWordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The scope, round and batch a statement parsed to: what its KEY text spells. */
type VerifyKeyText = Pick<VerifyStatement, "scope" | "round" | "batch">;

/** `text` with `from`..`to` blanked, every offset kept. */
const blankText = (text: string, from: number, to: number): string =>
  text.slice(0, from) + " ".repeat(to - from) + text.slice(to);

/** `fix round 3` or `class check round 3` ending a match of a skip's round. */
const VERIFY_ROUND_TEXT_RE = new RegExp(
  String.raw`(?:${VERIFY_CLASS_CHECK}${VERIFY_CLASS_CHECK_ROUND_LEAD}|(?:fix|fiks)[ \t-]*)?(?:round|runde)[ \t]+\d{1,4}$`,
  "i",
);

/**
 * `text` with the round spelled at `from`..`to`, and the batch right after it,
 * blanked. A template skip can name another round or batch than the one it
 * carries: such a number is no key text and stays.
 */
function blankVerifyRound(text: string, from: number, to: number, key: VerifyKeyText): string {
  const digits = /\d*$/.exec(text.slice(from, to))![0];
  const batch = readVerifyBatch(text.slice(to));
  const out = blankText(text, from, digits && Number(digits) !== key.round ? to - digits.length : to);
  return batch && batch.batch === key.batch ? blankText(out, to, to + batch.length) : out;
}

/** Do two scope texts name one scope? A PR written without its repo is that PR in any repo. */
function sameVerifyScope(a: string, b: string | null): boolean {
  const [x, y] = [a, b].map((s) => normalizeVerifyScope(s && s.trim().toLowerCase()).split(","));
  return (
    x!.length === y!.length &&
    x!.every((p, i) => p === y![i] || (/#\d+$/.exec(p)?.[0] === /#\d+$/.exec(y![i]!)?.[0] && (p[0] === "#" || y![i]![0] === "#")))
  );
}

/**
 * `page correction` as a disposition: a slot of its own, after a dash or the
 * semicolon session 0f97a4fd wrote (`documentation; page correction`), with
 * nothing but emphasis before it and the slot ending right after it, so prose
 * that merely says the words (`— not a page correction`, `This is a page
 * correction`, `— page correction not needed`) is no tag. The limit is stated: a
 * slot that ends in punctuation and then denies itself (`page correction: not
 * needed`) still tags, since `page correction, no code changed` is a real line and
 * a regex cannot read the denial; 0 corpus lines do it. The plural and a bracket
 * read as no tag, and such a round counts as ordinary.
 */
const VERIFY_PAGE_CORRECTION_RE =
  /(?:^|[—–;]|--|[ \t]-[ \t])[ \t*_]*page[ \t]+correction[*_]*(?=[ \t]*(?:$|[,;.:—–(]|--|-[ \t]))/i;

/** A skip's round before its terminator: `skipped (fix round 4):`, `skipped runde 2:`. */
const VERIFY_SKIP_ROUND_HEAD_RE = /\bskipped\b(?:[^\n:—–]|:\/\/)*?\b(?:round|runde)[ \t]+(\d{1,4})\b/i;

/** ...or in a bracket that opens with it: `comments only (fix round 3)`, `(fiksrunde 2, …)`. */
const VERIFY_SKIP_ROUND_REASON_RE = /\((?:fix[ \t-]?|fiks[ \t-]?)?(?:round|runde)[ \t]+(\d{1,4})\b/i;

/**
 * Nothing but space, emphasis or a heading mark before the statement: it OPENS
 * its line. Anything else — a list marker, a host clause — makes it a
 * restatement-shaped line, which the dedup folds whatever lies between.
 */
const VERIFY_OPENS_LINE_RE = /^[\s*_#]*$/;

/** ...or a sentence: a full stop, `!` or `?`, then space and emphasis only. */
const VERIFY_OPENS_SENTENCE_RE = /[.!?][*_]*[ \t]+[*_]*$/;

/**
 * What may sit between a template skip's zero tally and its skip: the
 * template's own `— red→green 0/0 —` and nothing else (fix round 1). The first
 * spelling took any joiner and any tally, so `0 findings, 0 defects — red→green
 * 2/2. verify pass skipped: PR B is docs-only` lost a clean pass to the next
 * PR's skip. A red→green with tests in it is a round that ran, and a full stop
 * ends the statement. The note in brackets after `0/0` stays allowed:
 * `red→green 0/0 (ingen ny rød; …)` still states no test.
 */
const VERIFY_TEMPLATE_FILLER_RE =
  /^[ \t*_]*[—–][ \t]*red[ \t]*(?:→|->)[ \t]*green[ \t]+(?:0\/0|n\/a)(?:[ \t]*\(([^()\n]{0,80})\))?[ \t]*[—–][ \t*_]*$/i;

/**
 * What a restatement is allowed to reword: whitespace, case, and the markdown
 * at EITHER end — a recap re-emits the line as a bold bullet, so the trailing
 * `**` moves as readily as the leading `- **` does.
 */
const foldDisposition = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .replace(/^[\s*\-_>#]+/, "")
    .replace(/[\s*_>#]+$/, "")
    .slice(0, 60)
    .toLowerCase();

/**
 * A VERIFY SCOPE AS THE (repo, PR) PAIRS IT NAMES, lowercased — the dedup key's
 * scope slot (fix round 1).
 *
 * The 2026-09-16 clickable-link rule rewrote the slot mid-window, so ONE round
 * is stated `muninn #470` before it and `https://github.com/RuneLind/muninn/
 * pull/470` after. Keyed on the raw text those are two rounds; keyed on the
 * pair they are the one round they are. The repo is reduced to its LAST path
 * segment because that is the half the two spellings share — the URL carries
 * `<owner>/<repo>` and the prose form carries the bare name.
 *
 * `PR` is not a repository: the mandate's own `verify pass (PR #16, fix round
 * 2)` spelling puts that word exactly where a repo token sits, and reading it
 * as one would keep `PR #16` and `#16` apart.
 *
 * A scope the reference grammar cannot read at all falls back to its own text,
 * which is the pre-v13 behaviour and cannot fold two different scopes together.
 */
export function normalizeVerifyScope(scope: string | null): string {
  if (!scope) return "";
  const branch = VERIFY_BRANCH_SCOPE_RE.exec(scope);
  if (branch) return `branch:${branch[1]!.toLowerCase()}`;
  const rev = VERIFY_REV_SCOPE_RE.exec(scope);
  if (rev) return `rev:${rev[1]!.toLowerCase()}`;
  // A leading campaign SLICE (v21). `PR 8` is the PR `#8`, spelled the way
  // `GATE_PR_RE` reads it.
  const slice = VERIFY_SLICE_LEAD_RE.exec(scope);
  // `PR#250`, `PR #250` and `PR 250` are `#250`; `claude-usage#250` is
  // `claude-usage #250` (fix round 2), so every spelling reaches `GATE_PR_RE`.
  // A `pr<N>` inside a repo-shaped token is part of its name (fix round 2
  // batch 4): `nm-ai-grocerybot-pr14 P3` is a repo and a slice, not `#14`.
  const rest = (slice ? scope.slice(slice[0].length) : scope)
    .replace(/([\w.-])#(\d)/g, "$1 #$2")
    .replace(/(?<![\w.-])pr[ \t]*#?(\d{1,6})\b/gi, "#$1");
  const refs: string[] = [];
  GATE_PR_RE.lastIndex = 0;
  for (let m = GATE_PR_RE.exec(rest); m; m = GATE_PR_RE.exec(rest)) {
    const ref = prRefOf(m);
    const token = ref.repo ?? REPO_TOKEN_BEFORE_RE.exec(rest.slice(0, m.index))?.[1] ?? "";
    const name = token.slice(token.lastIndexOf("/") + 1).toLowerCase();
    refs.push(`${name === "pr" ? "" : name}#${ref.pr}`);
  }
  // The PR wins over the slice (fix round 1): `P8 #629` keys as `#629`. Any
  // other scope is a slice, keyed `slice:<name>` however it was spelled.
  if (refs.length) return refs.join(",");
  if (slice) return `slice:${slice[0].replace(/\s+/g, "").toLowerCase()}`;
  const name = rest.replace(/[\s,]+$/, "").trim().replace(/\s+/g, " ").toLowerCase();
  return name ? `slice:${name}` : "";
}

/**
 * THE SCOPE KEY OF A VERIFY ROUND, for the dedup, `silenceFlags` and the
 * class-check count alike:
 * `strongVerifyScope` (a weak scope keys as no scope, fix round 2), with ONE
 * PR, ONE KEY (fix round 1): a bare `#250` keys with `claude-usage #250` when
 * the session names #250 in one repo only; with two, each keeps its repo.
 * `parsed[i]` is `parseVerifyStatements(verifyEvents[i].quote)`.
 */
export function verifyRoundScopes(
  verifyEvents: readonly Pick<LedgerVerifyEvent, "sessionId" | "quote">[],
  parsed: readonly (readonly Pick<VerifyStatement, "scope">[])[] = verifyEvents.map((e) => parseVerifyStatements(e.quote)),
): (sid: string | null, st: Pick<VerifyStatement, "scope">) => string {
  const repos = new Map<string, Set<string>>();
  verifyEvents.forEach((e, i) => {
    for (const st of parsed[i]!)
      for (const part of normalizeVerifyScope(st.scope).split(",")) {
        const m = /^([^#,]+)#(\d+)$/.exec(part);
        if (m) {
          const k = `${e.sessionId ?? ""}\x1f${m[2]}`;
          repos.set(k, (repos.get(k) ?? new Set()).add(m[1]!));
        }
      }
  });
  return (sid, st) =>
    strongVerifyScope(st.scope)
      .split(",")
      .map((part) => {
        const m = /^([^#,]*)#(\d+)$/.exec(part);
        return m && (repos.get(`${sid ?? ""}\x1f${m[2]}`)?.size ?? 0) <= 1 ? `#${m[2]}` : part;
      })
      .join(",");
}

/**
 * THE SCOPE THAT IDENTIFIES A ROUND (fix round 2): a PR, a branch, a
 * `<repo>@<sha>` (v30), or a slice
 * token with a digit (`P3`, `S1`, `v24`) — the key `normalizeVerifyScope`
 * gives it. Any other slice (`plan-card`, `closing`, `follow-up`, `PR A`) is
 * WEAK and returns "": it stays on the statement for display, and the dedup
 * and `verify-unstated` read the line as unscoped — except that the dedup
 * never folds it into a strongly scoped round, which names another slice. A word can be a slice name
 * or a status, and only a number tells them apart without a stoplist.
 */
export function strongVerifyScope(scope: string | null): string {
  const key = normalizeVerifyScope(scope);
  return key.startsWith("slice:") && !/\d/.test(key) ? "" : key;
}

/** A whole scope that is `<owner>/<repo>@<branch>` (fix round 1). */
const VERIFY_BRANCH_SCOPE_RE = new RegExp(String.raw`^[ \t]*(${VERIFY_BRANCH_TARGET})[ \t,]*$`);
/** ...and a whole scope that is `<repo>@<sha>` (v30). */
const VERIFY_REV_SCOPE_RE = new RegExp(String.raw`^[ \t]*(${VERIFY_REV_TARGET})[ \t,]*$`, "i");

/**
 * `VERIFY_SLICE_TARGET` at the head of a stored scope, for the key. The stored
 * scope is LOWERCASED, so this reads it case-insensitively: the case-sensitive
 * parse already decided it is a slice.
 */
const VERIFY_SLICE_LEAD_RE = /^[ \t]*(?:p\d{1,3}[a-z]?|pr[ \t][a-z]|slice[ \t][a-z0-9]{1,4})\b/i;

/**
 * The dedup key for ONE verify statement.
 *
 * A session recap restates its verify lines and each restatement is its own
 * `pipeline_event` row — 13 of them in the round-9 window, ~6% over-statement
 * (mimir `blogs/2026-09-10-shipping-pipeline-review-9.mdx`, finding 3).
 *
 * KEYED ON WHAT THE STATEMENT SAYS: session, normalized PR scope, round number,
 * pass-or-skip, and both counts. The DISPOSITION is the one field a
 * restatement may reword, so it is the one field the key leaves out — a recap
 * that re-emits its round as a bold bullet and a recap that rewords the closing
 * clause are both the round they restate.
 *
 * v13 KEYED A NUMBERED ROUND ON ITS NUMBER ALONE and fix round 1 took that back
 * out, because the fold it bought is smaller than the fold it caused. Of the 38
 * folded groups on this laptop's round-10 window, 22 were verbatim recaps and 3
 * were reworded re-tallies — both of which the key above already folds — while
 * 13 mixed DIFFERENT PRs or surfaces that one session numbered alike, erasing
 * 20 real rounds of which 15 carried D > 0. That is the worst direction
 * available: the injection numerator shrinks faster than its denominator (a
 * group keeping `6 findings / 0 defects` and dropping `6/2` and `11/7` moves
 * the rate down by deleting the injections), so the number the whole mandate is
 * measured by is understated by a fold meant to clean it up.
 *
 * `skip` IS IN THE KEY, and it was not in v13: a numbered skip and a numbered
 * pass of the same round collided, and last-wins kept whichever came second.
 *
 * LAST-WINS on a genuine collision, which is the same rule `review_run` settles
 * a verdict with: the closing statement is the corrected one — except for the
 * I slot, which a slotless restatement never erases (`complianceOf`). It makes the read
 * ORDER load-bearing, which is why the query that feeds this sorts by
 * (timestamp, seq, rowid) — a total order (`store.ts`, `pipelineLedgerInput`).
 *
 * THE RESIDUAL IS DECLARED, in both directions. A round RE-TALLIED by a recap
 * counts twice, because the two statements disagree about the tally and nothing
 * in a stored quote says which is the correction — the direction that
 * over-states a denominator, and the one an audit can see in
 * `PipelineCompliance.verifyStatements` beside the deduplicated count. And two
 * genuinely distinct rounds that a session numbers the same, states with no PR
 * scope, AND tallies identically fold here — `complianceOf` splits them again
 * when the session landed a merge between them (v21); what still folds is such
 * a pair with no landed merge between, or whose later line is bulleted.
 */
const verifyStatementKey = (
  sessionId: string | null,
  s: VerifyStatement,
  scope: string = normalizeVerifyScope(s.scope),
): string =>
  // A STATED SCOPE IS THE ROUND'S IDENTITY (v24, ruling C1): (session, scope,
  // round). Within the key a line of another tally is another round (D7);
  // `dedupVerifyStatements` decides that, not the key.
  // `batch B` (v28) joins either key only when stated, so a batchless line
  // keeps its v27 key and batches of one round stay apart.
  (scope !== ""
    ? [sessionId ?? "", "scoped", scope, s.round ?? ""].join("\x1f")
    : [
    sessionId ?? "",
    scope,
    s.round ?? "",
    s.skip ? "skip" : "pass",
    s.findings ?? "",
    s.defects ?? "",
    // NOT the injected count (v15 fix round 1): a slotless statement and its
    // slotted recap are one round. Keyed on I, the pair counted as two rounds
    // in every verify count. `complianceOf` merges the slot across the
    // restatements (fix round 2), so a slotless recap never drops an I.
    // NOT the disposition of a statement with no round number either (v21).
    // It was keyed on its reason so `verify pass skipped: comments only` and
    // `verify pass skipped: pure revert` stayed two decisions about two PRs —
    // and a reworded restatement of one skip a few seconds later became two.
    // A round-less skip is not folded by this key at all: see
    // `dedupVerifyStatements`, which places it by merges and time.
      ].join("\x1f")) + (s.batch !== null ? `\x1fbatch\x1f${s.batch}` : "");

const isScoped = (s: VerifyStatement): boolean => normalizeVerifyScope(s.scope) !== "";

/**
 * The window's verify statements, deduplicated into ROUNDS — the population
 * every verify number in `PipelineCompliance` is counted over. Exported so an
 * audit re-parse runs the same fold the report does.
 *
 * ONE KEY PER ROUND AS WRITTEN (v34, ruling D7, issue #260): a strongly
 * scoped line keys on (session, scope, round, batch); an unscoped or weakly
 * scoped line on v27's shape key, `batch B` appended when stated
 * (`verifyStatementKey`). NOTHING FOLDS
 * ONE KEY INTO ANOTHER: a line with another scope or batch, a batchless line
 * beside batched ones, an unscoped line beside a scoped one and a round-less
 * skip beside a named one are each their own round. A mixed restatement
 * counts twice; v28–v33's absorb rules (`sameBatch`, `batchedSet`, the batch
 * conversion and the scoped/unscoped shape lookup) folded distinct passes —
 * the round-15 audit measured 5 (claude-skills #1 round 1 kept 1 of 3).
 *
 * A SCOPED KEY HOLDS ONE ROUND PER TALLY (D7, overnight ruling 2026-10-19,
 * Rune to confirm): a line with the same skip and X as one of the key's
 * rounds, and the same D, I and red→green where both state them, restates it
 * and folds into the latest such, keeping every slot the round stated
 * (`VerifyTally`); any other tally is a second round, merge or none. The key stays literal (C1):
 * the tally only decides restatement — unless the line is SEPARATE (v43,
 * `separateVerifyLines`): it answers a second verify pass on the round, so an
 * agreeing tally is a second round. A caller without launches passes no
 * `reading`, and then no line is separate.
 *
 * Within an UNSCOPED key, which carries its tally, last statement wins, with
 * two refinements (v21):
 *
 * 1. A MERGE SPLITS A KEY when a merge of the session lies between two of its
 *    statements and the later one OPENS its line and is not part of a recap.
 *    A UI merge (`composed-unconfirmed`) counts; `merge-unconfirmed`, mostly a
 *    refused command, does not (448e9382 restated its round 6 eleven seconds
 *    after an unconfirmed #244).
 * 2. A RECAP is a block (one message: same session and timestamp) of two or
 *    more statements whose keys are already counted; none of them splits.
 *
 * A ROUND-LESS SKIP has no key beyond "a skip of this session", so it is
 * placed by the session's own sequence: a bulleted or mid-sentence one folds
 * into the session's latest round-less skip; a sentence-opening one is a NEW
 * skip after a merge or more than `VERIFY_SKIP_RESTATE_MS` after it. A later
 * skip naming its round with the same reason (`skipReasonOf`) and no merge
 * between is that skip restated (an identical restatement, which D7 dedups).
 */
export function dedupVerifyStatements(
  verifyEvents: readonly LedgerVerifyEvent[],
  merges: readonly Pick<PipelineMerge, "sessionId" | "timestamp" | "state">[],
  /**
   * Covers every row of `verifyEvents`, and more when those are a window's: a
   * pass a line before the window answered stays answered.
   */
  reading: VerifyReading = readVerifyLines(verifyEvents),
): { statements: number; rounds: VerifyStatement[] } {
  return foldVerifyRounds(verifyEvents, reading.parsed, merges, (e, k) => !!reading.separate.get(e)?.has(k));
}

/** A merge as `foldVerifyRounds` reads it. */
type VerifyBoundary = Pick<PipelineMerge, "sessionId" | "timestamp"> & Partial<Pick<PipelineMerge, "state">>;

/**
 * The fold `dedupVerifyStatements` documents, and the walk
 * `separateVerifyLines` decides in, so both agree on which lines open a round.
 * `apart` is asked of each strongly scoped statement (`k` its index in the
 * row), tied with a round of its key or not; a tied one it accepts is a round
 * of its own. `opened` hears of each such statement that added a round, which
 * one restating a round-less skip does not.
 */
function foldVerifyRounds(
  verifyEvents: readonly LedgerVerifyEvent[],
  parsedRows: VerifyReading["parsed"],
  merges: readonly VerifyBoundary[],
  apart: (e: LedgerVerifyEvent, k: number, key: string, tied: boolean) => boolean,
  opened: () => void = () => {},
): { statements: number; rounds: VerifyStatement[] } {
  const boundaries = new Map<string, string[]>();
  for (const m of merges) {
    if (!m.sessionId || m.state === "merge-unconfirmed") continue;
    boundaries.set(m.sessionId, [...(boundaries.get(m.sessionId) ?? []), m.timestamp]);
  }
  const mergedBetween = (sessionId: string | null, from: string, to: string): boolean =>
    !!sessionId && (boundaries.get(sessionId) ?? []).some((t) => t > from && t < to);
  type Round = { st: VerifyStatement; at: string | null; tally: VerifyTally };
  const all: Round[] = [];
  const byKey = new Map<string, Round>();
  const lastLoose = new Map<string, Round>();
  const parsed = verifyEvents.map((e) => parsedRows.get(e)!);
  const scopeOf = verifyRoundScopes(verifyEvents, parsed);
  const keyOf = (sid: string | null, st: VerifyStatement) => verifyStatementKey(sid, st, scopeOf(sid, st));
  const scopedRounds = new Map<string, Round[]>();
  let verifyStatements = 0;
  // Restatements of one round MERGE the I slot (fix round 2): a slotless
  // recap keeps the I an earlier statement carried, so the count does not
  // depend on which came last. Under an UNSCOPED key two different slotted I
  // restate each other and the last one wins; under a scoped key they are two
  // rounds (`restatesVerifyTally`), and a D-less line keeps the round's D too (`keepD`).
  const fold = (r: Round, st: VerifyStatement, at: string | null, keepD = false) => {
    // ...and keep a scope and items an unscoped restatement does not repeat (v24).
    // ...and the page-correction tag (v37): a later untagged restatement of the
    // same tally is that round, and last-wins would put it back in ΣI/ΣK.
    const next = {
      ...st,
      scope: st.scope ?? r.st.scope,
      items: st.items ?? r.st.items,
      ...(st.pageCorrection || r.st.pageCorrection ? { pageCorrection: true as const } : {}),
    };
    if (keepD && st.defects === null && r.st.defects !== null) next.defects = r.st.defects;
    // ...and the inert-fix count of the same D, whichever line stated it (fix round 2 batch 2).
    next.inertFixes = keptInert(r.st.defects, r.st.inertFixes, next.defects, st.inertFixes);
    r.st = st.injected === null && r.st.injected != null ? { ...next, injected: r.st.injected } : next;
    r.at = at ?? r.at;
    r.tally = keepVerifyTally(r.tally, st);
  };
  const add = (st: VerifyStatement, at: string | null): Round => {
    const r: Round = { st, at, tally: verifyTallyOf(st) };
    all.push(r);
    return r;
  };
  // A ROUND-LESS SKIP RESTATED WITH ITS ROUND (fix round 1 batch 1): a
  // round-naming skip that would open a new round takes the session's latest
  // round-less skip instead when both state the same reason and no merge lies
  // between. Measured 90 days before round 15: 7 sessions, 22 s to 48 min apart.
  const unnamed = new Set<Round>();
  const restatesLoose = (sid: string | null, st: VerifyStatement, at: string | null): Round | undefined => {
    const loose = lastLoose.get(sid ?? "");
    if (!st.skip || !loose || !unnamed.has(loose)) return undefined;
    const reason = skipReasonOf(st);
    if (!reason || reason !== skipReasonOf(loose.st)) return undefined;
    if (loose.at && at && mergedBetween(sid, loose.at, at)) return undefined;
    unnamed.delete(loose);
    fold(loose, st, at);
    return loose;
  };
  for (let i = 0; i < verifyEvents.length; ) {
    // ONE BLOCK = the rows of one message: same session, same timestamp.
    const head = verifyEvents[i]!;
    const block: VerifyStatement[] = [];
    const rowOf = new Map<VerifyStatement, [LedgerVerifyEvent, number]>();
    for (; i < verifyEvents.length; i++) {
      const e = verifyEvents[i]!;
      if (e.sessionId !== head.sessionId || (e.timestamp ?? null) !== (head.timestamp ?? null)) break;
      // PER STATEMENT, not per row: a recap line restates several rounds and
      // each one is a round — see `parseVerifyStatements`.
      block.push(...parsed[i]!);
      parsed[i]!.forEach((st, k) => rowOf.set(st, [e, k]));
    }
    const sid = head.sessionId ?? "";
    const at = head.timestamp ?? null;
    const isLoose = (st: VerifyStatement) => st.skip && st.round === null;
    const recapped = new Set(block.filter((st) => !isLoose(st) && byKey.has(keyOf(head.sessionId, st))));
    const recap = recapped.size >= 2;
    for (const st of block) {
      verifyStatements++;
      if (isLoose(st)) {
        const last = lastLoose.get(sid);
        const quiet =
          !!last &&
          (!last.at ||
            !at ||
            (!mergedBetween(head.sessionId, last.at, at) && Date.parse(at) - Date.parse(last.at) <= VERIFY_SKIP_RESTATE_MS));
        // A mention, or a restatement: the skip stays the one it was — and
        // one a round-naming skip restated keeps that statement (448e9382).
        if (last && (!st.opensSentence || quiet)) {
          if (unnamed.has(last)) fold(last, st, at);
          else last.at = at ?? last.at;
        } else {
          const r = add(st, at);
          lastLoose.set(sid, r);
          unnamed.add(r);
        }
        continue;
      }
      const key = keyOf(head.sessionId, st);
      if (scopeOf(head.sessionId, st) !== "") {
        // A SCOPED KEY holds one round per tally: a line restating one of
        // its rounds folds into the latest such unless it answers a pass of
        // its own (v43), and any other tally is another round, merge or none.
        const rounds = scopedRounds.get(key) ?? [];
        const same = rounds.findLast((r) => restatesVerifyTally(r.tally, st));
        if (!apart(...rowOf.get(st)!, key, !!same) && same) fold(same, st, at, true);
        else {
          const loose = restatesLoose(head.sessionId, st, at);
          const r = loose ?? add(st, at);
          if (!loose) opened();
          scopedRounds.set(key, [...rounds, r]);
          byKey.set(key, r);
        }
        continue;
      }
      const prev = byKey.get(key);
      const splits =
        st.opensLine &&
        !(recap && recapped.has(st)) &&
        !!prev?.at &&
        !!at &&
        mergedBetween(head.sessionId, prev.at, at);
      if (!prev || splits) byKey.set(key, restatesLoose(head.sessionId, st, at) ?? add(st, at));
      else fold(prev, st, at);
    }
  }
  return { statements: verifyStatements, rounds: all.map((r) => r.st) };
}

/** One verify launch as its brief states it. */
interface VerifyLaunch {
  sid: string | null;
  at: string;
  target: string;
  round: number | null;
  /** `batch B` after the brief's round (fix round 1 batch 2); null when it names none. */
  batch: number | null;
  /** Each PR number the target names, with the repos it names it in (`""` for a bare `#N`). */
  prs: Map<number, Set<string>>;
  branches: Set<string>;
  open: string;
  /** The brief opens with `VERIFY_LAUNCH_OPEN_RE`: `silenceFlags` reads these launches only. */
  templated: boolean;
  /**
   * A verify launch as claude-skills `hooks/verify-gate-deny.sh` reads one:
   * a target block, then that opening or a `fix round N` within 300
   * characters. `separateVerifyLines` reads these.
   */
  held: boolean;
  /** When the launch's agent handed back, in ms; null when no hand-back is recorded. */
  back: number | null;
}

/** Verify launches fanned out as one: the first launch, and the earliest hand-back of any member. */
interface VerifyPass {
  launch: VerifyLaunch;
  back: number | null;
}

/**
 * `Review target: PR #912`, `app #912`, `the #912`: one word, whitespace and
 * `#N`. It names the PR number and never a repo, whatever the word is. The word
 * stays in `target`, which `verifyPassesOf` groups by.
 */
const VERIFY_SPACED_TARGET_RE = /^[^:]*:[*_]*[ \t]*[`<("'*_]*([\w./-]+)[ \t]+#(\d{1,6})\b/;

/** Every launch of `reviews` that is `templated` or `held`, by time, one per `tool_use_id`. */
function verifyLaunchesOf(reviews: readonly VerifyLaunchRow[]): VerifyLaunch[] {
  const seen = new Set<string>();
  const out: VerifyLaunch[] = [];
  for (const r of reviews) {
    if (!r.toolUseId || seen.has(r.toolUseId) || !r.quote) continue;
    seen.add(r.toolUseId);
    const block = leadingTargetBlock(r.quote);
    const open = block.rest.trimStart().slice(0, 300).toLowerCase();
    const round = VERIFY_BRIEF_ROUND_RE.exec(open);
    const templated = VERIFY_LAUNCH_OPEN_RE.test(block.rest);
    const held = block.refs.length > 0 && (templated || round !== null);
    if (!templated && !held) continue;
    const prs = new Map<number, Set<string>>();
    const branches = new Set<string>();
    const refs = block.refs.map((ref, k) => {
      const spaced = VERIFY_SPACED_TARGET_RE.exec(block.lines[k]!);
      return spaced ? `${spaced[1]} #${spaced[2]}` : ref;
    });
    for (const ref of refs) {
      const pr = /([\w.-]*)(?:\/pull\/|#)(\d{1,6})\b/.exec(ref);
      // `PR#912` names no repo and a spaced target never does (its space leaves
      // group 1 empty); `acme/pr#912`, `x.pr#912`, `my-pr#912` and URLs do.
      const repo = pr && !/(?<![\w./-])pr#\d/i.test(ref) ? pr[1]!.toLowerCase() : "";
      if (pr) prs.set(Number(pr[2]), (prs.get(Number(pr[2])) ?? new Set()).add(repo));
      else if (ref.includes("@")) branches.add(ref.toLowerCase());
    }
    out.push({
      sid: r.sessionId,
      at: r.timestamp,
      target: refs.join(" ").toLowerCase(),
      round: round ? Number(round[1]) : null,
      batch: round?.[2] ? Number(/\d+/.exec(round[2])![0]) : null,
      prs,
      branches,
      open,
      templated,
      held,
      back: r.handedBackAt ? Date.parse(r.handedBackAt) : null,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * A FAN-OUT IS ONE PASS ONLY ON LITERAL EVIDENCE (v34, round-15 R15-3):
 * finders whose briefs name one target, one stated round and one batch,
 * within `VERIFY_FANOUT_MS` of the group's first launch, at that launch's
 * time and opening. A member handed back at or before a launch closes the group
 * (v43): that launch starts a new one. A brief that states no round folds into
 * nothing, and a batchless finder is not a batch's: every other launch needs its
 * own line (5c2a4e4a: 4 launches with 1 line, 5 with 2, read as 1 and 2 silences).
 */
function verifyPassesOf(launches: readonly VerifyLaunch[]): VerifyPass[] {
  const passes: VerifyPass[] = [];
  const latest = new Map<string, VerifyPass>();
  for (const l of launches) {
    const key = [l.sid, l.target, l.round, l.batch].join("\x1f");
    const group = l.round === null ? undefined : latest.get(key);
    const at = Date.parse(l.at);
    if (!group || at - Date.parse(group.launch.at) > VERIFY_FANOUT_MS || (group.back !== null && group.back <= at)) {
      const pass = { launch: l, back: l.back };
      passes.push(pass);
      latest.set(key, pass);
    } else if (l.back !== null && (group.back === null || l.back < group.back)) group.back = l.back;
  }
  return passes;
}

/**
 * STRONG TO STRONG (v30): a weak or unscoped line, or a targetless launch,
 * pairs as `unmatched`. `repoOf` names the repo a PR of the line's scope is in
 * (`""`: none known, and any repo pairs); without it only the number is read.
 */
function verifyPairing(
  l: VerifyLaunch,
  st: VerifyStatement,
  repoOf: (written: string, pr: string) => string = () => "",
): "match" | "other" | "unmatched" {
  const key = strongVerifyScope(st.scope);
  if (!key || (!l.prs.size && !l.branches.size)) return "unmatched";
  const named = key.split(",").some((part) => {
    const pr = /([^#]*)#(\d+)$/.exec(part);
    if (pr) {
      const on = l.prs.get(Number(pr[2]));
      const repo = repoOf(pr[1]!, pr[2]!);
      return !!on && (!repo || on.has("") || on.has(repo));
    }
    if (part.startsWith("branch:")) return l.branches.has(part.slice(7));
    if (part.startsWith("rev:")) return [...l.branches].some((b) => b.slice(b.indexOf("/") + 1) === part.slice(4));
    const name = part.replace(/^slice:/, "");
    return new RegExp(String.raw`(?<![\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w-])`).test(l.open);
  });
  return named ? "match" : "other";
}

/**
 * A BATCH IS ANSWERED BY ITS OWN LINE (fix round 1 batch 2). A batchless
 * launch reads every line of its round, or of no stated round (fix round 2).
 */
const verifyLaunchReads = (l: VerifyLaunch, st: VerifyStatement): boolean =>
  l.batch === null
    ? l.round === null || st.round === null || st.round === l.round
    : st.batch === l.batch && (l.round === null || st.round === l.round);

/**
 * A BRIEF STATES A LINE'S BATCH (fix round 1 batch 1) when it parsed that
 * batch, or its opening names it as a token (`batch3.diff`, 5c2a4e4a). Its
 * round needs no check here: `verifyLaunchReads` already refuses another stated round.
 */
const verifyLaunchStatesBatch = (l: VerifyLaunch, st: VerifyStatement): boolean =>
  st.batch !== null &&
  (l.batch === st.batch || new RegExp(String.raw`(?<![a-z])batch[ _-]?${st.batch}(?!\d)`).test(l.open));

/**
 * A run's verify lines and launches, parsed once (v43), with the one decision
 * `dedupVerifyStatements` and `silenceFlags` both read.
 */
export interface VerifyReading {
  parsed: ReadonlyMap<LedgerVerifyEvent, readonly VerifyStatement[]>;
  launches: readonly VerifyLaunch[];
  /** Per `gate-verify` row, the indexes of its statements that are separate (`separateVerifyLines`). */
  separate: ReadonlyMap<LedgerVerifyEvent, ReadonlySet<number>>;
}

/** `VerifyReading` of these rows. Without `launches` no line is separate, so the dedup counts as before v43. */
export function readVerifyLines(
  verifyEvents: readonly LedgerVerifyEvent[],
  launches: readonly VerifyLaunchRow[] = [],
  /** The merges the dedup is given: they decide which scoped skip restates a round-less one. */
  merges: readonly VerifyBoundary[] = [],
): VerifyReading {
  const parsed = new Map(verifyEvents.map((e) => [e, parseVerifyStatements(e.quote)]));
  const read = verifyLaunchesOf(launches);
  return { parsed, launches: read, separate: separateVerifyLines(verifyEvents, parsed, read, merges) };
}

/**
 * SEPARATE LINES (markers v43): the lines that agree with an earlier round's
 * tally and still are a round of their own, because they answer another verify
 * pass. claude-skills `hooks/verify-gate-deny.sh` ports this rule; the shared
 * table is `test/fixtures/verify-statement-cases.json`.
 *
 * A PASS is the `held` launches `verifyPassesOf` folds into one, answerable from
 * the earliest recorded hand-back of any member; with none it never is.
 *
 * A pass MATCHES a line when `verifyPairing` says `match`, `verifyLaunchReads`
 * holds, and the two name no different repos. The line's repo is the one it
 * writes, else the only one the session's walked lines up to and including it
 * name for that PR number, else none, and none (on either side) refuses nothing.
 * The brief's repo is the one its target writes with the number: a URL, `app#912`,
 * `acme/pr#912`. A target with whitespace before the number (`PR #912`, `app
 * #912`, `the #912`) and a bare or `PR` one (`#912`, `PR#912`) name none.
 *
 * EVERY WORD OF A STATEMENT BELONGS TO ONE PART. Words are runs of letters and
 * digits (`[\p{L}\p{N}]+`), lowercased, taken after the text of KEY, COUNTS and
 * form has been replaced by blanks. The statement starts at `verify pass`, so a
 * lead-in is never read.
 *
 * - KEY: the text the parser reads the scope, the round and the batch from, in
 *   any spelling (`class-check sweep`, a scope after the items, a round in a
 *   skip's reason). It decides the round key and is not compared again.
 * - COUNTS: the numbers X, D, I and the inert-fix count with their nouns.
 *   Compared by `restatesVerifyTally`; also, where both lines state them, I as
 *   written (even above D) and, where either line states no D, the inert-fix
 *   count. A count one line leaves out agrees.
 * - The FORM's own words, compared nowhere: `verify pass`, the words of the
 *   round phrase, a skip's own skip word (`skipped`, `skippet`, …) after `verify
 *   pass` or right before or after the terminator, and the `red→green 0/0` (or
 *   `n/a`) of a full template written around a skip. The same word anywhere else
 *   is an ordinary word.
 * - HEAD (`head`): every other word before the end of the counts, on a skip
 *   before its reason: `K items`, a note in the bracket or after it, a word
 *   between a count and its noun (`0 guide findings`), the note in `(I injected,
 *   note)`. For a full template around a skip: the words of the tally line, the
 *   note after its `0/0`, then those of the skip's own bracket, where a scope,
 *   round or batch other than the template's stays a word and the same `K items`
 *   said again does not.
 * - TAIL (`words`): what follows the counts, on a skip the reason, up to the next
 *   statement or the end of the quote.
 *
 * A line REPEATS an earlier statement of its round key when the counts agree, its
 * HEAD is an ordered subsequence of the earlier one's, and its TAIL is a leading
 * part of the earlier one's, equal and empty included in both. So a line that
 * leaves words out of the HEAD or off the end of the TAIL repeats, and one with a
 * word the earlier line lacks there does not. Whole words: `page 1` does not
 * repeat `page 12`.
 *
 * THE WALK takes a session's strongly scoped statements in time order, skips
 * included but for a skip that states no round; at one time, in stored order.
 * It runs inside the dedup's own fold (`foldVerifyRounds`).
 *
 * 1. A line whose tally agrees with no round of its key opens a round.
 * 2. A line that states a round number and whose tally agrees with a round of
 *    its key: let T be the time of the latest earlier row that holds a
 *    statement it repeats, folded rows included (none: minus infinity). The
 *    line opens a new round if and only if an unanswered matching pass became
 *    answerable strictly after T and strictly before the line. Otherwise it folds.
 *    Under 1 and 2 alike, a skip the fold reads as an earlier round-less skip
 *    restated (same reason, no merge between) adds no round and answers nothing.
 * 3. A line that opens a round answers one unanswered matching pass answerable
 *    strictly before it (under 2, one of those that let it open): first a pass
 *    whose brief states the line's batch, then the earliest answerable. With
 *    none, it answers nothing.
 *
 * With none waiting, any wording folds. A round-less line that ties folds, and a
 * weak or unscoped one is not walked. One row stating two tied statements of one
 * key can open two rounds, since T reads earlier rows.
 *
 * Residuals, while a pass waits: any line restated with words added after it
 * counts as new, and so does its copy in a recap that puts a joining word (`and`)
 * before the next statement; so do a copy that drops words from the start or the
 * middle of its TAIL and one the 512-byte quote cuts inside a word or later than
 * the first. Two lines that differ only after the cut are one. Always: a brief
 * naming several PRs is answered once. A reviewer that died with interim prose and
 * was relaunched, or a fan-out sent in two waves with a report between them, is
 * two passes: with one line, `silenceFlags` reports the other.
 * `review_run` holds one report per agent, the latest with a `Verdict:` line,
 * else the latest, so an agent resumed after its first report can count as back
 * later than it was. Per-page passes launched within `VERIFY_FANOUT_MS` on one
 * target, before any came back, are one. A brief is read from its first 512
 * bytes, and one with no stored `review-launch` row (no reviewer type, no
 * template opening) is no pass. Two owners' repos of one name compare equal, and
 * a line on a repo called `pr` reads as a bare number (`normalizeVerifyScope`). A
 * session that states one round both by slice and by PR can open a round too many.
 * The round KEY of a bare `#N` reads the whole session, so a later line on another
 * repo can split it.
 */
function separateVerifyLines(
  verifyEvents: readonly LedgerVerifyEvent[],
  parsed: VerifyReading["parsed"],
  launches: readonly VerifyLaunch[],
  merges: readonly VerifyBoundary[],
): Map<LedgerVerifyEvent, Set<number>> {
  const out = new Map<LedgerVerifyEvent, Set<number>>();
  // Each session's unanswered passes, earliest hand-back first.
  const unanswered = new Map<string, { launch: VerifyLaunch; back: number }[]>();
  for (const { launch, back } of verifyPassesOf(launches.filter((l) => l.held))) {
    if (back === null) continue;
    const sid = launch.sid ?? "";
    if (!unanswered.has(sid)) unanswered.set(sid, []);
    unanswered.get(sid)!.push({ launch, back });
  }
  for (const passes of unanswered.values()) passes.sort((a, b) => a.back - b.back);
  // A session with no such pass has no separate line.
  const time = (e: LedgerVerifyEvent) => (e.timestamp ? Date.parse(e.timestamp) : 0);
  const rows = verifyEvents.filter((e) => unanswered.has(e.sessionId ?? "")).sort((a, b) => time(a) - time(b));
  const repos = new Map<string, Set<string>>();
  // Every walked statement so far, per round key.
  const stated = new Map<string, { row: LedgerVerifyEvent; at: number; st: VerifyStatement }[]>();
  let passes: { launch: VerifyLaunch; back: number }[] = [];
  let answers: (typeof passes)[number] | undefined;
  const apart = (e: LedgerVerifyEvent, k: number, key: string, tied: boolean): boolean => {
    const st = parsed.get(e)![k]!;
    const at = time(e);
    const named = (pr: string) => {
      const id = `${e.sessionId ?? ""}\x1f${pr}`;
      if (!repos.has(id)) repos.set(id, new Set());
      return repos.get(id)!;
    };
    for (const [, repo, pr] of normalizeVerifyScope(st.scope).matchAll(/([^#,]+)#(\d+)/g)) named(pr!).add(repo!);
    const repoOf = (written: string, pr: string) => written || (named(pr).size === 1 ? [...named(pr)][0]! : "");
    const earlier = stated.get(key) ?? [];
    const since = earlier.findLast((x) => x.row !== e && repeatsVerifyLine(x.st, st))?.at ?? -Infinity;
    stated.set(key, [...earlier, { row: e, at, st }]);
    passes = unanswered.get(e.sessionId ?? "")!;
    let waiting = passes.filter(
      (p) => p.back < at && verifyLaunchReads(p.launch, st) && verifyPairing(p.launch, st, repoOf) === "match",
    );
    if (tied) waiting = st.round === null ? [] : waiting.filter((p) => p.back > since);
    answers = waiting.find((p) => verifyLaunchStatesBatch(p.launch, st)) ?? waiting[0];
    if (!tied || !answers) return false;
    out.set(e, (out.get(e) ?? new Set()).add(k));
    return true;
  };
  foldVerifyRounds(rows, parsed, merges, apart, () => {
    if (answers) passes.splice(passes.indexOf(answers), 1);
  });
  return out;
}

/** Does `st` REPEAT `earlier`, a statement of its round key? See `separateVerifyLines`. */
function repeatsVerifyLine(earlier: VerifyStatement, st: VerifyStatement): boolean {
  const differ = (x: number | null, y: number | null) => x !== null && y !== null && x !== y;
  if (!restatesVerifyTally(verifyTallyOf(earlier), st) || differ(earlier.injectedStated, st.injectedStated)) return false;
  if ((earlier.defects === null || st.defects === null) && differ(earlier.inertFixes, st.inertFixes)) return false;
  let at = 0;
  for (const w of earlier.head) if (w === st.head[at]) at++;
  return at === st.head.length && st.words.every((w, i) => w === earlier.words[i]);
}

/**
 * A skip's REASON: its disposition up to the first emphasis mark, dash,
 * bracket or punctuation (`comments only`, `no production code`). Empty when
 * the skip states none.
 */
const skipReasonOf = (st: VerifyStatement): string =>
  st.disposition
    // ...after an opening empty word (`no — docs only`; a `none` opening is
    // refused before this), which names no reason of its own (fix round 1 batch 2).
    .replace(/^[*_`"' ]*(?:none|n\/a|no|nothing)[*_`"']*(?:\s[—–-]\s|[,;:.])\s*/, "")
    .split(/\*\*|\s[—–-]\s|[(),;:.]/)[0]!
    .replace(/[*_]/g, "")
    .trim();

/**
 * The tally slots a scoped round has stated so far (fix round 1 batch 4): a
 * later line that omits D, I or red→green keeps the round's, so which line
 * came last never decides whether the next one restates it.
 */
type VerifyTally = Pick<VerifyStatement, "skip" | "findings" | "defects" | "inertFixes" | "injected"> & {
  redGreen: string | null;
};
const verifyTallyOf = (st: VerifyStatement): VerifyTally => ({
  skip: st.skip,
  findings: st.findings,
  defects: st.defects,
  inertFixes: st.inertFixes,
  injected: st.injected,
  redGreen: redGreenOf(st),
});
const keepVerifyTally = (kept: VerifyTally, st: VerifyStatement): VerifyTally => {
  const now = verifyTallyOf(st);
  const defects = now.defects ?? kept.defects;
  return {
    ...now,
    defects,
    inertFixes: keptInert(kept.defects, kept.inertFixes, defects, now.inertFixes),
    injected: now.injected ?? kept.injected,
    redGreen: now.redGreen ?? kept.redGreen,
  };
};
/**
 * The inert-fix count a restatement keeps (fix round 2 batch 2): its own, else
 * the kept one while D is the same D. The count sits INSIDE D, so it never
 * survives a change of D. Not part of the restatement test (D7 compares D, I
 * and red→green), so it decides no split.
 */
const keptInert = (keptD: number | null, kept: number | null, nowD: number | null, now: number | null): number | null =>
  now ?? (nowD !== null && nowD === keptD ? kept : null);

/**
 * THE RESTATEMENT TEST OF A SCOPED KEY (D7, overnight ruling 2026-10-19):
 * the same skip and X, and the same D, I and red→green where both state them.
 * A slotless line restates a slotted one (v15; D since fix round 1 batch 2).
 * The dedup, `separateVerifyLines` and `silenceFlags` all call it over one
 * scope key (`verifyRoundScopes`), so they cannot disagree.
 */
const restatesVerifyTally = (kept: VerifyTally, st: VerifyStatement): boolean => {
  const same = <T>(x: T | null, y: T | null) => x === null || y === null || x === y;
  const b = verifyTallyOf(st);
  return (
    kept.skip === b.skip &&
    kept.findings === b.findings &&
    same(kept.defects, b.defects) &&
    same(kept.injected, b.injected) &&
    same(kept.redGreen, b.redGreen)
  );
};

/** The `Y/Z` of a `red→green Y/Z` right after the counts, or null. */
const redGreenOf = (st: VerifyStatement): string | null =>
  /^[^a-z0-9]*red[ \t]*(?:→|->|-to-|to)[ \t]*green[ \t:]*(\d{1,4}[ \t]*\/[ \t]*\d{1,4})/.exec(st.disposition)?.[1]?.replace(/[ \t]/g, "") ??
  null;

/**
 * How far apart two sentence-opening round-less skips of one session may be
 * and still be one skip restated, with no merge between. Measured over the
 * 60-day corpus (2026-08-03 → 10-03): the restatements sit 24 s apart
 * (b6f1b7e0), the distinct skips of the EMPLOYER sessions with no visible merge
 * 55 min to 4 h apart (36c8030c, 633c87a6, f6647009).
 */
const VERIFY_SKIP_RESTATE_MS = 5 * 60_000;

/**
 * THE RE-CHECK LINE (markers v33, round-15 ruling E1): before batch 2 or later
 * of a fix round, the main loop states `re-check (<scope> fix round N batch
 * B): M remaining, A still apply, X dropped, W rewritten`. The scope and batch
 * compose the verify line's own grammar (`VERIFY_ROUND_SCOPE`, `VERIFY_BATCH`),
 * so a later scope fix reaches both. A batch is required: the rule is about a
 * later batch. Counted only: the line is optional since v39 (round-20 D1).
 * Groups: 1 scope, 2 round, 3 batch token, 4–7 M, A, X, W.
 *
 * ONE PLAIN WORD before `fix round` is a scope here too (fix round 1 batch 2):
 * the verify line reads it only before `, K items`, which the re-check bracket
 * never states, so without this a `frontend` verify line could not be answered.
 */
const RECHECK_COUNT_SEP = String.raw`[ \t]*[,;][ \t]*`;
const RECHECK_WORD_SCOPE = String.raw`${VERIFY_SLICE_REFUSED}[A-Za-z]+[ \t]+`;
export const RECHECK_STATEMENT_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9-])re-?check[ \t]*\((${VERIFY_ROUND_SCOPE}|${RECHECK_WORD_SCOPE})fix[ \t]+round[ \t]*(\d{1,4})(${VERIFY_BATCH})[ \t]*\)` +
    String.raw`[*_]{0,3}[ \t]*${VERIFY_TERMINATOR}[*_]{0,3}[ \t]*` +
    String.raw`(\d{1,4})[ \t]+remaining${RECHECK_COUNT_SEP}(\d{1,4})[ \t]+still[ \t]+appl(?:y|ies)` +
    String.raw`${RECHECK_COUNT_SEP}(\d{1,4})[ \t]+dropped${RECHECK_COUNT_SEP}(\d{1,4})[ \t]+rewritten\b`,
  "i",
);

/** One stated re-check — see `parseRecheckStatement`. */
export interface RecheckStatement {
  /** The bracket's scope prefix, trimmed and lowercased, as the verify parser stores it. */
  scope: string | null;
  round: number;
  batch: number;
  remaining: number;
  stillApply: number;
  dropped: number;
  rewritten: number;
}

/**
 * The re-check a line states, or null. E1: it reads only when A + X = M and
 * W ≤ A; any other arithmetic states nothing the ledger can count.
 */
export function parseRecheckStatement(text: string): RecheckStatement | null {
  const m = RECHECK_STATEMENT_RE.exec(text);
  if (!m) return null;
  const [remaining, stillApply, dropped, rewritten] = [m[4], m[5], m[6], m[7]].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  if (stillApply + dropped !== remaining || rewritten > stillApply) return null;
  return {
    scope: m[1]?.trim().toLowerCase() || null,
    round: Number(m[2]),
    batch: Number(/\d+/.exec(m[3]!)![0]),
    remaining,
    stillApply,
    dropped,
    rewritten,
  };
}

/** Session, round and batch: the part of a re-check's key that matches exactly. */
const recheckSlot = (sessionId: string | null, round: number | null, batch: number | null) =>
  [sessionId ?? "", round ?? "", batch ?? ""].join("\x1f");

/**
 * `normalizeVerifyScope`'s key, with `slice P3` read as `P3`. Only a `slice`
 * WORD is stripped (fix round 2): `slices1` stays `slices1`, not `s1`.
 */
const recheckScope = (scope: string | null) => {
  const key = normalizeVerifyScope(scope);
  return scope && /^slice[ \t]/i.test(scope.trim()) ? key.replace(/^slice:slice[ \t]*(?=.)/, "slice:") : key;
};

/**
 * Whether two `recheckScope` keys name one scope (fix round 1 batch 2). Equal
 * keys do. PR keys (`repo#N,…`) pair ref by ref, in any order (fix round 2: a
 * multiset match, since `meadow-web #250, meadow-api #250` names the same two
 * PRs): the numbers match and the repos match or either side names none, so
 * `claude-usage #250` pairs `#250` and not `meadow-web #250`. A slice-plus-PR
 * scope keyed as its PR (`P3 #629` is `#629`) does not pair a slice-only one.
 * The match backtracks, so a scope of more than 8 refs pairs only by equal key.
 */
function recheckScopesPair(a: string, b: string): boolean {
  if (a === b) return true;
  type Ref = { repo: string; pr: number };
  const refs = (k: string): Ref[] | null =>
    !k || /^(?:slice|branch|rev):/.test(k)
      ? null
      : k.split(",").map((r) => ({ repo: r.slice(0, r.lastIndexOf("#")), pr: Number(r.slice(r.lastIndexOf("#") + 1)) }));
  const ra = refs(a);
  const rb = refs(b);
  if (!ra || !rb || ra.length !== rb.length || ra.length > 8) return false;
  const match = (xs: Ref[], ys: Ref[]): boolean =>
    !xs.length ||
    ys.some(
      (y, j) =>
        xs[0]!.pr === y.pr &&
        (!xs[0]!.repo || !y.repo || xs[0]!.repo === y.repo) &&
        match(xs.slice(1), ys.filter((_, k) => k !== j)),
    );
  return match(ra, rb);
}

/**
 * The window's re-check statements, one per (session, scope, round, batch),
 * the last statement winning: it replaces every earlier one whose scope pairs
 * with its own (`recheckScopesPair`). `statements` is the raw parsed count.
 */
export function dedupRecheckStatements(events: readonly LedgerRecheckEvent[]): {
  statements: number;
  rechecks: (RecheckStatement & { sessionId: string | null; timestamp: string | null })[];
} {
  type Kept = RecheckStatement & { sessionId: string | null; timestamp: string | null; slot: string; key: string };
  let kept: Kept[] = [];
  let statements = 0;
  for (const e of events) {
    const st = parseRecheckStatement(e.quote);
    if (!st) continue;
    statements++;
    const slot = recheckSlot(e.sessionId, st.round, st.batch);
    const key = recheckScope(st.scope);
    kept = kept.filter((k) => k.slot !== slot || !recheckScopesPair(k.key, key));
    kept.push({ ...st, sessionId: e.sessionId, timestamp: e.timestamp ?? null, slot, key });
  }
  return { statements, rechecks: kept.map(({ slot: _s, key: _k, ...r }) => r) };
}

/**
 * A launch event's stored repo token (`launchPrRefs` in pipeline-markers.ts),
 * read back: the word it names, or null; whether the brief marked the number
 * as a PR (`muninn PR #5` is stored `muninn PR`); and whether the ref is
 * list-joined to the one before it (a leading `+`, fix round 2).
 */
export function parseLaunchRepoToken(token: string | null): {
  word: string | null;
  marked: boolean;
  joined: boolean;
  /** A `Review target:` ref or a `/code-review` argument (`=…`, v22). */
  declared: boolean;
  /**
   * A declared ref whose word is only a HINT (`=~word`, fix round 1): a
   * `/code-review` argument's word before `#N`. Used when it resolves, else
   * the ref names no repo.
   */
  hint?: boolean;
} {
  if (token === null) return { word: null, marked: false, joined: false, declared: false };
  if (token.startsWith("=~")) return { word: token.slice(2) || null, marked: true, joined: false, declared: true, hint: true };
  if (token.startsWith("=")) return { word: token.slice(1) || null, marked: true, joined: false, declared: true };
  const joined = token.startsWith("+");
  const rest = joined ? token.slice(1) : token;
  if (!rest) return { word: null, marked: false, joined, declared: false };
  const m = /^(?:(\S+) )?PR$/.exec(rest);
  return m
    ? { word: m[1] ?? null, marked: true, joined, declared: false }
    : { word: rest, marked: false, joined, declared: false };
}

/**
 * Where an orphan run inherits its placement from (v22): the forked
 * `/code-review` that launched it, keyed by that run's agent id. A forked run
 * passes on what it got (fix round 1):
 *
 * - `prs`: the PRs its arguments named, placed as the run's own refs — from the
 *   run's LAUNCH time, session and project, never the finder's (a background
 *   fork launched before the merge reports after it);
 * - `row`: the merge row the clock gave the run (`typedFor`/`modelRunFor`);
 * - `clock`: the clock gave the run no row; its verdicts are placed by the
 *   orphan clock from the run's launch.
 */
export type InheritedPlacement =
  | {
      kind: "prs";
      refs: { prNumber: number; repo: string }[];
      at: string;
      sessionId: string | null;
      project: string | null;
    }
  | { kind: "row"; sessionKey: string; i: number }
  | { kind: "clock"; at: string; sessionId: string | null }
  /** The run declared nothing a merge can take (v37): its verdicts credit nothing. */
  | { kind: "none" };

/**
 * What `associateReviews` reports beside its placement, for the pass that
 * runs after the `landed-unledgered` rows exist (round-16 R16-2): each launch
 * group and its time, the groups that reached a row (reported or reach), and
 * every declared or strong ref that reached none.
 */
interface ReviewTrack {
  launches: Map<string, string>;
  credited: Set<string>;
  /** `slug`: the `owner/repo` the brief wrote, which `placeOnUnledgered` matches before `named`. */
  missed: { r: LedgerReview; named: string | undefined; slug?: string; at: number; group: string; how: ReviewPlacement }[];
}

/**
 * The review launches whose ref reached no row, placed on the
 * `landed-unledgered` row of that (repo, PR) by the rule `placeRef` uses: the
 * row's merge inside `[launch, launch + PIPELINE_REVIEW_CROSS_SESSION_DAYS]`,
 * a ref with no repo read as the launch's project. A slug the brief wrote
 * must be the export's own (fix round 1: `RuneLind/meadow-api` is not
 * `example-org/meadow-api`); a ref with no owner matches by canonical key or last
 * segment, as `placeRef` does (fix round 2). Round 16 lost 20 launches on 5 example-org UI merges this way.
 * Returns how many launches in the window still credit no row although a PR
 * they target is in the export.
 */
function placeOnUnledgered(
  track: ReviewTrack,
  unledgered: PipelineMerge[],
  exported: readonly LedgerExportedMerge[],
  canon: (repo: string) => string,
  sinceIso: string | undefined,
  untilIso?: string,
): number {
  const reachMs = PIPELINE_REVIEW_CROSS_SESSION_DAYS * 86_400_000;
  // A slug the brief wrote must BE the export's slug, case aside; a ref with
  // no owner keeps `placeRef`'s rule, the canonical key or the last segment.
  const isRepoOf = (x: LedgerExportedMerge, repo: string | undefined, slug: string | undefined) =>
    slug !== undefined
      ? x.slug.toLowerCase() === slug.toLowerCase()
      : repo !== undefined && (canon(x.slug) === repo || repoLeaf(canon(x.slug)) === repoLeaf(repo));
  const placed = new Set<string>();
  const landedMissed = new Set<string>();
  for (const m of track.missed) {
    // A written slug is matched as written: `named` may have been reached
    // from it by a last segment alone (fix round 1).
    const repo = m.named ?? (m.r.project ? canon(m.r.project) : undefined);
    if (repo === undefined && m.slug === undefined) continue;
    const row = unledgered.find((u) => {
      const ms = msOf(u.timestamp);
      return (
        u.prNumber === m.r.prNumber &&
        exported.some((x) => x.prNumber === u.prNumber && canon(x.slug) === u.repo && isRepoOf(x, repo, m.slug)) &&
        ms >= m.at &&
        ms - m.at <= reachMs
      );
    });
    if (!row) {
      if (exported.some((x) => x.prNumber === m.r.prNumber && isRepoOf(x, repo, m.slug))) landedMissed.add(m.group);
      continue;
    }
    track.credited.add(m.group);
    const k = `${m.group}\x1f${row.repo}#${row.prNumber}`;
    if (placed.has(k)) continue;
    placed.add(k);
    const rv = row.review;
    if (m.r.hasVerdict) {
      rv.verdicts++;
      rv.findings += m.r.findingsCount ?? 0;
      if (m.r.findingsCount === null) rv.verdictMissing++;
      if (m.r.empirical) rv.empirical = true;
    } else rv.launchedNoVerdict++;
    rv.placedBy[m.how] = (rv.placedBy[m.how] ?? 0) + 1;
    row.reviewed = rv.verdicts > 0;
  }
  const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
  const untilMs = untilIso ? Date.parse(untilIso) : NaN;
  return [...landedMissed].filter((g) => {
    if (track.credited.has(g)) return false;
    const at = Date.parse(track.launches.get(g) ?? "");
    return (!sinceIso || at >= sinceMs) && (!untilIso || at < untilMs);
  }).length;
}

/**
 * Every review launch placed on the merge row it reviewed (markers v16,
 * round-11 R11-2, rebuilt as ONE rule in fix round 1), keyed session → row
 * index.
 *
 * A LAUNCH THAT NAMES A PR goes to THE merge row of that (repo, PR) within
 * reach — the row LANDED (`MergeRow.landMs`: its first `merge-ok`, else its
 * latest attempt or composition) inside `[launch, launch +
 * PIPELINE_REVIEW_CROSS_SESSION_DAYS]` — in whichever session it is: the
 * earliest LANDED row (merge-ok or git-confirmed) if one exists, else the LAST
 * attempt. No session gets a preference, so a launch naming `huginn #5` in a
 * session that merged `muninn #5` still reaches huginn's row, and a failed
 * attempt never beats the retry that landed.
 *
 * WHICH PRs A LAUNCH REVIEWS (fix round 2): ONE list of refs, the target. The
 * refs arrive strongest form first (URL, `owner/repo#N`, bare `#N`), in text
 * order within a form, each flagged when a direct list (`A and B`, `A, B`,
 * `A + B`, `A & B`) joins it to the ref before it. The target is the first
 * list whose head qualifies — a URL or slug whose repo resolves to a known
 * repo, a bare ref whose word resolves or that is PR-marked (`PR #5`) — else
 * the first bare ref alone, with no repo. An unresolvable head
 * falls through to the next list rather than eating the launch. Every other
 * ref the brief names is context and credits nothing. Within the target a
 * slug that does not resolve reaches nothing, and a bare word that does not
 * resolve means no repo. A ref with no repo means the repo the launch works
 * in: rows of its session's project, or that number's row in its own session.
 *
 * ONE number-only fallback: a ref whose repo RESOLVED, with no row of that
 * (repo, PR) anywhere in reach, reaches a same-numbered row of its OWN
 * session filed under another repo — the mis-keyed row (claude-usage #209
 * recorded under muninn from a `-wt-` sibling, R10-4).
 *
 * A launch that names NO PR is placed by the clock inside its own session,
 * exactly as v13 did — and so is one whose target is only a WEAK guess that
 * reached no row, onto a merge whose checkout the brief names by path (v22,
 * see the weak-target fallback below).
 *
 * A DECLARED TARGET (v22, round-12 R12-4) replaces all of the above: a launch
 * whose brief opens with `Review target:` lines, and a `/code-review` run whose
 * arguments named a PR (`codeReviewArgsTarget`). Each declared PR is placed
 * like a named ref. A BRANCH target (`owner/repo@branch`, v26, ruling C3) is
 * placed as the PR whose head that branch was (`branchPr`), and places
 * nothing when no PR in reach, or more than one, had that head, whatever the ref
 * (v37). No declaration runs the clock, and a target block whose lines all fail to
 * parse is a declaration of nothing (v37). A brief with no target line keeps the clock. The finders a forked `/code-review` launched, and the
 * forked run's own verdict, are orphans: they take the run's placement through
 * `inherited`, keyed by the run's agent id — its PRs from its launch time, the
 * clock row it took, or the orphan clock from its launch. A FORK agent's
 * orphan verdict credits nothing (fix round 1).
 *
 * ROUTE-INDEPENDENT by input: `reachRows` holds every merge row of every PR a
 * loaded launch names, from sessions the caller did not report, so a row's
 * verdict does not depend on which sessions a route loaded.
 * `resolveRepo` answers the canonical repo a token names, or `undefined`.
 */
function associateReviews(
  reviews: LedgerReview[],
  rowsBySession: Map<string, MergeRow[]>,
  reachRows: Map<string, MergeRow[]>,
  resolveRepo: (token: string, at?: number) => string | undefined,
  canon: (repo: string) => string,
  landed: (row: MergeRow) => boolean,
  inherited: Map<string, InheritedPlacement> = new Map(),
  checkoutOf: (path: string) => string | undefined = () => undefined,
  branchPr: (target: string, at: number, sessionId?: string | null) => BranchTargetHit | undefined = () => undefined,
  track?: ReviewTrack,
): Map<string, Map<number, LedgerReview[]>> {
  const out = new Map<string, Map<number, LedgerReview[]>>();
  const placed = new Set<string>();
  const place = (sessionKey: string, i: number, r: LedgerReview, group: string, how: ReviewPlacement) => {
    track?.credited.add(group);
    // One launch, several refs resolving to one row: counted once there.
    const k = `${group}\x1f${sessionKey}\x1f${i}`;
    if (placed.has(k)) return;
    placed.add(k);
    let byRow = out.get(sessionKey);
    if (!byRow) out.set(sessionKey, (byRow = new Map()));
    const placedR = { ...r, placedBy: how };
    const list = byRow.get(i);
    if (list) list.push(placedR);
    else byRow.set(i, [placedR]);
  };
  const windowMs = PIPELINE_ASSOC_WINDOW_SEC * 1000;
  const reachMs = PIPELINE_REVIEW_CROSS_SESSION_DAYS * 86_400_000;
  const sameRepo = (a: string, b: string) => a === b || repoLeaf(a) === repoLeaf(b);

  // Every row a named PR can reach, by number. A reported session's rows are
  // its whole history; a reach session contributes only the named PRs' rows.
  type Candidate = { key: string; i: number; row: MergeRow; ms: number };
  const byNumber = new Map<number, Candidate[]>();
  const index = (key: string, rows: MergeRow[], reported: boolean) =>
    rows.forEach((row, i) => {
      if (row.prNumber === null) return;
      const c = { key, i: reported ? i : -1, row, ms: row.landMs };
      const list = byNumber.get(row.prNumber);
      if (list) list.push(c);
      else byNumber.set(row.prNumber, [c]);
    });
  for (const [key, rows] of rowsBySession) index(key, rows, true);
  for (const [key, rows] of reachRows) if (!rowsBySession.has(key)) index(key, rows, false);
  // THE row among candidates: the earliest landed one, else the last attempt.
  // Ties fall to the session key, then the entry uuid, so the choice never
  // depends on input order.
  const order = (a: Candidate, b: Candidate) =>
    a.ms - b.ms || a.key.localeCompare(b.key) || a.row.ev.uuid.localeCompare(b.row.ev.uuid);
  const choose = (cands: Candidate[]): Candidate | null => {
    if (!cands.length) return null;
    const sorted = [...cands].sort(order);
    return sorted.find((c) => landed(c.row)) ?? sorted[sorted.length - 1]!;
  };
  const inReach = (c: Candidate, at: number) => c.ms >= at && c.ms - at <= reachMs;

  // One launch is one GROUP: `launchPrRefs` writes one event per named PR,
  // all under the launch's `tool_use_id`, the k-th at `seq + k * stride`.
  const groups = new Map<string, LedgerReview[]>();
  reviews.forEach((r, n) => {
    const g = r.toolUseId ? `${r.sessionId ?? ""}\x1f${r.toolUseId}` : `\x1forphan\x1f${n}`;
    const list = groups.get(g);
    if (list) list.push(r);
    else groups.set(g, [r]);
  });

  /**
   * Place one named ref; true when it reached a row, reported or not. `named`
   * is the canonical repo it names, undefined for none.
   */
  const placeRef = (
    r: LedgerReview,
    named: string | undefined,
    at: number,
    group: string,
    how: ReviewPlacement,
  ): boolean => {
    const sessionKey = r.sessionId ?? "";
    const cands = (byNumber.get(r.prNumber!) ?? []).filter((c) => inReach(c, at));
    const project = r.project ? canon(r.project) : null;
    // A ref that names no repo means the one the launch works in: its
    // session's project, or a merge of that number in its own session.
    let hit = choose(
      named !== undefined
        ? cands.filter((c) => sameRepo(c.row.repo, named))
        : cands.filter((c) => c.key === sessionKey || (project !== null && sameRepo(c.row.repo, project))),
    );
    // The mis-keyed fallback: a resolved repo with NO row of that (repo, PR)
    // anywhere in reach reaches a same-numbered row of the launching session
    // under another key (`cd …/claude-usage-wt-r10 && gh pr merge 209`, keyed
    // muninn). A (repo, PR) row that exists elsewhere always wins.
    if (!hit && named !== undefined) hit = choose(cands.filter((c) => c.key === sessionKey));
    if (hit && hit.i >= 0) place(hit.key, hit.i, r, group, how);
    if (hit) track?.credited.add(group);
    return hit !== null;
  };
  /** `placeRef`, recording a ref that reached no row for `placeOnUnledgered`. */
  const placeOrMiss = (
    r: LedgerReview,
    named: string | undefined,
    at: number,
    group: string,
    how: ReviewPlacement,
    word?: string | null,
  ) => {
    if (placeRef(r, named, at, group, how)) return;
    track?.missed.push({ r, named, ...(word?.includes("/") ? { slug: word } : {}), at, group, how });
  };

  /**
   * The UNNUMBERED fallback, bounded by ORDER rather than by a window. A review
   * reviews what comes after it, so it attaches to the first merge at or after
   * it — which is a real bound (no merge can hold a review stated after a later
   * merge) and does not cut off the legitimate long waits: a real fan-out runs
   * 10 to 337 minutes before its merge, so a ±20-minute window would have
   * dropped most of them. The only reach BACKWARDS is a review with no merge
   * after it at all, which is window-bounded because there is nothing else to
   * bound it. `accept` vetoes the row it picked (the weak-target fallback).
   */
  const clockRow = (r: LedgerReview, at: number, accept?: (row: MergeRow) => boolean): number | undefined => {
    const rows = rowsBySession.get(r.sessionId ?? "") ?? [];
    if (!rows.length || Number.isNaN(at)) return undefined;
    let i = rows.findIndex((row) => msOf(row.ev.timestamp) >= at);
    if (i < 0) {
      const last = rows.length - 1;
      if (Math.abs(msOf(rows[last]!.ev.timestamp) - at) > windowMs) return undefined;
      i = last;
    }
    return accept && !accept(rows[i]!) ? undefined : i;
  };
  const placeByClock = (r: LedgerReview, at: number, group: string, accept?: (row: MergeRow) => boolean) => {
    const i = clockRow(r, at, accept);
    if (i !== undefined) place(r.sessionId ?? "", i, r, group, "clock");
  };

  for (const [group, launched] of groups) {
    launched.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const first = launched[0]!;

    // A FORK agent's orphan verdict is its launcher's review continued — a
    // reviewer's fork (a718cf59 under verify agent a265ae7e), or a main-loop
    // fork that inherited a target line from the session's first message — and
    // credits nothing of its own (fix round 1).
    if (!first.toolUseId && first.isFork) continue;
    track?.launches.set(group, first.timestamp);
    // An orphan run a forked `/code-review` launched — or the forked run's own
    // verdict — takes the run's placement: its PRs, its clock row, or the clock
    // from its launch.
    const from = first.toolUseId
      ? undefined
      : ((first.parentAgentId ? inherited.get(first.parentAgentId) : undefined) ??
        (first.agentId ? inherited.get(first.agentId) : undefined));
    if (from?.kind === "none") continue;
    if (from?.kind === "row") {
      place(from.sessionKey, from.i, first, group, "inherited");
      continue;
    }
    if (from?.kind === "clock") {
      placeByClock({ ...first, sessionId: from.sessionId }, msOf(from.at), group);
      continue;
    }
    const at = msOf(from?.kind === "prs" ? from.at : first.timestamp);
    const members: LedgerReview[] =
      from?.kind === "prs"
        ? from.refs.map((t, k) => ({
            ...first,
            sessionId: from.sessionId,
            project: from.project,
            prNumber: t.prNumber,
            repo: t.repo,
            seq: k,
          }))
        : launched;

    // THE DECLARED TARGET (v22): placed by its own refs and nothing else.
    const tokens = members.map((r) => ({ r, ...parseLaunchRepoToken(r.repo ?? null) }));
    if (tokens.some((t) => t.declared)) {
      if (Number.isNaN(at)) continue;
      for (const t of tokens) {
        if (!t.declared) continue;
        if (t.r.prNumber === null) {
          // A BRANCH target (v26, ruling C3): the PR whose head that ref was, or
          // nothing (v37, `branchTargetPr`). A bare `=` declares no ref at all.
          const hit = t.word?.includes("@") ? branchPr(t.word, at, t.r.sessionId) : undefined;
          if (hit) placeOrMiss({ ...t.r, prNumber: hit.prNumber }, hit.repo, at, group, "head");
          continue;
        }
        let named = t.word === null ? undefined : resolveRepo(t.word, at);
        // A declared repo the corpus does not know reaches nothing; a HINT
        // word that resolves to none is no repo at all (`the diff for #632`).
        // ...but a declared slug no row names may still be a landed-unledgered
        // merge's repo (example-org/meadow-api #3556, round 16): its miss keeps
        // the slug for `placeOnUnledgered`.
        if (t.word !== null && named === undefined && !t.hint) {
          if (t.word.includes("/")) track?.missed.push({ r: t.r, named: t.word, slug: t.word, at, group, how: "url" });
          continue;
        }
        placeOrMiss(t.r, named, at, group, "url", t.word);
      }
      continue;
    }

    const numbered = members.filter((r) => r.prNumber !== null);
    if (!numbered.length) {
      placeByClock(first, at, group);
      continue;
    }
    if (Number.isNaN(at)) continue;

    // THE TARGET (fix round 2): refs come strongest form first, then in text
    // order, and a `joined` ref extends the list before it. The target is the
    // first list whose head qualifies — a URL or slug whose repo resolves, a
    // bare ref whose word resolves or is PR-marked — else the first bare ref,
    // with no repo. Only that list is credited: a brief's context mentions
    // ("#326 (which writes it) is still open") are not reviews of those PRs.
    const lists: { r: LedgerReview; word: string | null; marked: boolean }[][] = [];
    for (const r of numbered) {
      const { word, marked, joined } = parseLaunchRepoToken(r.repo ?? null);
      const ref = { r, word, marked };
      if (joined && lists.length) lists.at(-1)!.push(ref);
      else lists.push([ref]);
    }
    const isSlug = (x: { word: string | null }) => (x.word ?? "").includes("/");
    const resolves = (x: { word: string | null }) => x.word !== null && resolveRepo(x.word) !== undefined;
    // With no qualifying head, the first bare ref ALONE: a list of bare `#7`,
    // `#8` with no repo word is as likely ranks or steps as PRs (yggdrasil).
    const strong = lists.find(([h]) => resolves(h!) || (!isSlug(h!) && h!.marked));
    const target = strong ?? lists.find(([h]) => !isSlug(h!))?.slice(0, 1);
    if (!target) continue;
    const refs = target
      .map((x) => ({ r: x.r, word: x.word, named: x.word === null ? undefined : resolveRepo(x.word, at), slug: isSlug(x) }))
      // A slug that names no known repo reaches nothing; a bare word that
      // resolves to none means no repo.
      .filter((x) => !x.slug || x.named !== undefined);

    let reached = false;
    for (const { r, word, named } of refs) {
      // Only a STRONG target's miss goes on to the landed-unledgered rows: a
      // weak one falls to the clock below, as a launch naming no PR does.
      if (strong) placeOrMiss(r, named, at, group, "ref", word);
      else reached = placeRef(r, named, at, group, "ref") || reached;
    }
    // THE WEAK-TARGET FALLBACK (v22): a target that is only a guess — a bare
    // `#N` whose word resolves to no repo and that no `PR` mark backs — and
    // that reached no row at all was no PR of this work. Such a launch is
    // placed by the clock like one naming none, but only onto a merge whose
    // checkout its brief names by absolute path (`briefNamesRepo`).
    // meadow-e2e-tests #358's reviewer, briefed "on branch `shard-matrise` in
    // /…/meadow-e2e-tests", named "console #271", a meadow-console PR it was
    // told about, and lost the launch. Without the path gate a bare `#51` of
    // another repo would clear the alarm on this session's `#52`.
    if (!strong && !reached) placeByClock(first, at, group, (row) => briefNamesRepo(first.quote ?? "", row.repo, checkoutOf));
  }
  return out;
}

/**
 * One PR's head branch: `(repo, prNumber) → headRef`, merged at `mergedAt`
 * (v26), or `mergedAt: null` for a PR GitHub last answered OPEN (round 15).
 * The credit logic reads only this, so a source is any producer that KNOWS
 * the head — GitHub's `headRefName`, not a transcript, which names none for
 * certain (fix round 2). Sources: `SqliteStore.prHeadRefs`. `repo` is a repo
 * key the ledger canonicalises.
 */
export interface PrHeadRef {
  repo: string;
  prNumber: number;
  headRef: string;
  mergedAt: string | null;
  /**
   * An open head only: when GitHub last answered OPEN for it — the stored
   * row's `recorded_at`, the export's `listedAt` (fix round 1). Absent, fresh.
   */
  seenAt?: string;
}

/** What a branch target resolves to: the PR whose head it was (`branchTargetPr`). */
export type BranchTargetHit = { prNumber: number; repo: string };

/**
 * The ledger's default "now" when `LedgerInput.nowIso` is absent (round 15,
 * fix round 2): the newest timestamp the input itself carries — every
 * `merges`, `gates`, `reachMerges`, `reviewTyped`, `reviewSkill`,
 * `reviewSkillTargets` and `reviewForks` event, every `reviews` launch, and
 * every `prHeads` entry's `mergedAt` and `seenAt`. The same input always
 * yields the same ledger, whatever day it runs. 0 when none parses.
 */
export function ledgerNowMs(input: LedgerInput): number {
  let now = 0;
  const see = (iso: string | null | undefined) => {
    const ms = iso ? msOf(iso) : NaN;
    if (ms > now) now = ms;
  };
  for (const list of [
    input.merges,
    input.gates,
    input.reachMerges,
    input.reviewTyped,
    input.reviewSkill,
    input.reviewSkillTargets,
    input.reviewForks,
  ]) {
    for (const e of list ?? []) see(e.timestamp);
  }
  for (const r of input.reviews) see(r.timestamp);
  for (const h of input.prHeads ?? []) {
    see(h.mergedAt);
    see(h.seenAt);
  }
  return now;
}

/**
 * The repo token of a `/code-review` run whose arguments declare nothing a merge
 * can take (`codeReviewArgsTarget`). Not `=`: a typed row stored `=` with no PR is
 * a pre-v22 fix round's "names none", which keeps the clock.
 */
export const TARGET_DECLARES_NOTHING = "=!";

/**
 * The PR a branch target names (v26, ruling C3; v37, ruled 2026-11-05):
 * `owner/repo@ref` → the one PR of that repo whose head was that ref (`PrHeadRef`),
 * or nothing. HEAD MATCH OR NOTHING: there is no clock arm, so a commit,
 * `@uncommitted`, a base branch or any other ref no PR's head names takes no merge,
 * however it is spelled, and a develop→main PR keeps its credit. Before v37 such a
 * ref fell to the session's next merge of that repo, which is how
 * `RuneLind/mimir@31b748c` credited mimir #11, a merge 86 minutes later.
 *
 * Merged heads first: one inside `[launch, launch + PIPELINE_REVIEW_CROSS_SESSION_DAYS]`
 * is that PR, and several (a reused branch name) are nothing, since guessing among
 * them would credit a PR nobody reviewed. With none in reach, an open head (round 15)
 * counts when `nowMs` lies in the launch's reach and it was seen within
 * `PIPELINE_OPEN_HEAD_MAX_AGE_DAYS`; again exactly one or nothing.
 *
 * The cost is a head that lags its merge: until a refresh records it, the review
 * credits nothing and the row can read unreviewed. Heads come from the example-org export
 * and from `gh` for `ghConfirmOwners` (RuneLind); a repo in neither credits no branch
 * target at all. `local/` has no PR, so it takes nothing on any ref.
 */
export function branchTargetPr(
  heads: PrHeadRef[],
  resolveRepo: (token: string) => string | undefined,
  canon: (repo: string) => string,
  nowMs: number = Date.now(),
): (target: string, at: number, renamed?: readonly { name: string; since: number }[]) => BranchTargetHit | undefined {
  const reachMs = PIPELINE_REVIEW_CROSS_SESSION_DAYS * 86_400_000;
  const maxAgeMs = PIPELINE_OPEN_HEAD_MAX_AGE_DAYS * 86_400_000;
  const inReach = (ms: number, at: number) => ms >= at && ms - at <= reachMs;
  return (target, at, renamed = []) => {
    if (/^local\//i.test(target)) return undefined;
    const cut = target.indexOf("@");
    const repo = resolveRepo(target.slice(0, cut));
    const branch = target.slice(cut + 1);
    if (repo === undefined || !branch) return undefined;
    // The name the branch carried at `ms` (v41 fix round 2 batch 3 F1): the
    // last rename at or before it (`renamedBranches`, in time order). A merged
    // head is read at its merge time, since GitHub's head does not move when
    // the local branch is renamed later; an open one at now, the chain's end.
    const nameAt = (ms: number) => renamed.reduce((n, r) => (r.since <= ms ? r.name : n), branch);
    const merged = new Set<number>();
    const open = new Set<number>();
    for (const h of heads) {
      if (!h.repo || h.headRef !== nameAt(h.mergedAt !== null ? msOf(h.mergedAt) : Infinity)) continue;
      const head = canon(h.repo);
      if (head !== repo && repoLeaf(head) !== repoLeaf(repo)) continue;
      if (h.mergedAt !== null) {
        if (inReach(msOf(h.mergedAt), at)) merged.add(h.prNumber);
      } else if (!(h.seenAt !== undefined && nowMs - msOf(h.seenAt) > maxAgeMs) && inReach(nowMs, at)) {
        open.add(h.prNumber);
      }
    }
    const pick = merged.size ? merged : open;
    return pick.size === 1 ? { prNumber: [...pick][0]!, repo } : undefined;
  };
}

/**
 * A `branch-rename` row's `repo`: `<old>:<new>`, then ` <repo key>` when the
 * extractor could read the repo the rename ran in (v41 fix round 1 F2). A
 * ref name holds neither `:` nor a space, so the first of each splits it.
 */
export function parseBranchRename(
  repo: string | null | undefined,
): { from: string; to: string; repo: string | undefined } | null {
  const colon = repo ? repo.indexOf(":") : -1;
  if (!repo || colon < 1) return null;
  const space = repo.indexOf(" ", colon);
  const to = space < 0 ? repo.slice(colon + 1) : repo.slice(colon + 1, space);
  if (!to) return null;
  return { from: repo.slice(0, colon), to, repo: space < 0 ? undefined : repo.slice(space + 1) || undefined };
}

/** How many hops the store's reverse load (`renamedInto`) follows from one head. */
export const BRANCH_RENAME_MAX_HOPS = 8;

/**
 * The names a reviewed branch carried after its launch (v41, round-20 P5),
 * each with the time (ms) it started carrying it, in order: the
 * `branch-rename` events (`<old>:<new>`) of the launch's OWN session, made at
 * or after the launch (`at`, ms), walked in time order while tracking the
 * branch's current name. A rename whose `from` is the current name moves it to
 * `to`; any other rename is another branch's (fix round 1 batch 2 F1: `foo→tmp`,
 * `tmp→foo`, `foo→X` ends at `X`; `old→A` then a recreated `old→B` stays at
 * `A`). A cycle cannot arise: each rename is read once. A rename in another
 * session, or before the launch, is not that review's branch; a launch with no
 * session follows none. example-org/meadow-api #3626 was reviewed as
 * `@utstedt-a1-admin-hoppet-over` and pushed after `git branch -m
 * utstedt-a1-admin-hoppet-over MEADOW-8420-a1-admin-hoppet-over`.
 */
export function renamedBranches(
  branch: string,
  sessionId: string | null | undefined,
  at: number,
  renames: readonly Pick<LedgerEvent, "sessionId" | "timestamp" | "repo">[],
  inRepo?: (repo: string | undefined) => boolean,
): { name: string; since: number }[] {
  if (!sessionId || Number.isNaN(at)) return [];
  const steps = renames
    .filter((r) => r.sessionId === sessionId)
    .flatMap((r) => {
      const p = parseBranchRename(r.repo);
      const ms = msOf(r.timestamp);
      return p && ms >= at && (!inRepo || inRepo(p.repo)) ? [{ ms, ...p }] : [];
    })
    .sort((a, b) => a.ms - b.ms);
  const out: { name: string; since: number }[] = [];
  let name = branch;
  for (const r of steps) {
    if (r.from !== name) continue;
    name = r.to;
    out.push({ name, since: r.ms });
  }
  return out;
}

/**
 * The rename walk of one branch target (`<repo word>@<branch>`), run by BOTH
 * the ledger (`branchPr`) and the store (`launchBranches`) so the two cannot
 * diverge (v41 fix round 2 batch 2 F3): `renamedBranches` over only the
 * renames whose stored key canonicalises (`canon`) to exactly the repo the
 * word resolves to (`resolve`). No last-segment match (F2): a checkout of
 * another owner's `meadow-api`, or `/tmp/meadow-api`, is not example-org's. A
 * word that resolves to no repo, and a rename with no key, follow none.
 */
export function targetRenameChain(
  target: string,
  sessionId: string | null | undefined,
  at: number,
  renames: readonly Pick<LedgerEvent, "sessionId" | "timestamp" | "repo">[],
  resolve: (word: string) => string | undefined,
  canon: (repo: string) => string,
): { name: string; since: number }[] {
  const cut = target.indexOf("@");
  if (cut < 0 || !renames.length) return [];
  const repo = resolve(target.slice(0, cut));
  if (repo === undefined) return [];
  return renamedBranches(target.slice(cut + 1), sessionId, at, renames, (key) => key !== undefined && canon(key) === repo);
}

/**
 * The ledger's canonical repo key function (`canonRepoKey` with its fold
 * roots), built from the ledger's inputs: `sessionProjects` are the loaded
 * merges' projects. Shared with the store's rename walk (fix round 2 batch 2
 * F3).
 */
export function ledgerRepoCanon(
  repoAliases: Map<string, string> | undefined,
  sessionProjects: readonly string[],
  knownRepos: readonly string[] = [],
  repoProjects: readonly string[] = [],
): (repo: string) => string {
  const foldRoots = repoFoldRoots(repoAliases, [...sessionProjects, ...knownRepos]);
  // ...and the checkouts a `<known>-<suffix>` key may fold onto: the same
  // minus the `repo` keys `knownRepos` adds (`foldSuffixedCheckout`).
  const checkoutRoots = repoFoldRoots(repoAliases, [...sessionProjects, ...repoProjects]);
  return (repo: string) => canonRepoKey(repo, repoAliases, foldRoots, checkoutRoots);
}

/**
 * The repo a launch's repo word names (`resolveLaunchRepo`): a canonical key
 * in `knownRepos`, else a configured slug, else a last segment that names one
 * known repo — a SLUG by last segment only onto a repo that has no configured
 * slug, so `anthropics/muninn` is not RuneLind's. An ambiguous name resolves
 * to nothing. Shared with the store's rename walk (fix round 2 batch 2 F3).
 *
 * In a checkout that moved (`formerRepos`), a bare name is the repo it was at
 * `at`, the launch's time. A former slug gives its own last segment only where
 * nothing else has it, so the checkout's name never turns ambiguous by the move.
 */
export function launchRepoResolver(
  knownRepos: ReadonlySet<string>,
  canon: (repo: string) => string,
  repoAliases: Map<string, string> | undefined,
  repoUrls: Record<string, string> | undefined,
  formerRepos?: FormerRepos,
): (token: string, at?: number) => string | undefined {
  const formerKey = formerRepos ? formerRepoKeyer(formerRepos, canon) : undefined;
  const formerSlugs = new Set(Object.values(formerRepos ?? {}).map((f) => f.slug));
  const byLeaf = new Map<string, string | null>();
  const bySlug = new Map<string, string | null>();
  const slugged = new Set<string>();
  const leafOf = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1).toLowerCase();
  const learn = (m: Map<string, string | null>, name: string, repo: string) => {
    const k = name.toLowerCase();
    if (!k) return;
    const prior = m.get(k);
    m.set(k, prior === undefined || prior === repo ? repo : null);
  };
  for (const repo of knownRepos) {
    learn(bySlug, repo, repo);
    if (!formerSlugs.has(repo)) learn(byLeaf, leafOf(repo), repo);
  }
  const learnSlug = (spelling: string, canonical: string) => {
    if (!knownRepos.has(canonical) || spelling.startsWith("/")) return;
    learn(bySlug, spelling, canonical);
    if (spelling.includes("/")) slugged.add(canonical);
    else learn(byLeaf, spelling, canonical);
  };
  for (const [spelling, canonical] of repoAliases ?? []) {
    learnSlug(
      spelling.startsWith(FOLDED_ALIAS_PREFIX) ? spelling.slice(FOLDED_ALIAS_PREFIX.length) : spelling,
      canonical,
    );
  }
  for (const [key, slug] of Object.entries(repoUrls ?? {})) learnSlug(slug, canon(key));
  for (const slug of formerSlugs) if (!byLeaf.has(leafOf(slug))) learn(byLeaf, leafOf(slug), slug);
  return (token: string, at?: number): string | undefined => {
    const direct = canon(token);
    if (knownRepos.has(direct)) return direct;
    const exact = bySlug.get(token.toLowerCase());
    if (exact !== undefined) return exact ?? undefined;
    const leaf = byLeaf.get(leafOf(token));
    if (!leaf) return undefined;
    if (token.includes("/")) return slugged.has(leaf) ? undefined : leaf;
    return formerKey?.(leaf, at) ?? leaf;
  };
}

/** An absolute path in a brief: `/Users/…` or `/home/…`. */
const BRIEF_PATH_RE = /(?<![\w.~/-])\/(?:Users|home)\/[\w.@+-]+(?:\/[\w.@+-]+)+/g;

/**
 * Whether `text` names `repo`'s checkout by an absolute path (v22): a path
 * that IS a known checkout root or lies inside one (`checkoutOf`, the longest
 * such root), and that root is `repo` — a `-wt-` sibling folds onto its base
 * through `canon`. A merge row keyed by an `owner/repo` slug matches a root of
 * the same last segment. A path whose segment merely SPELLS the repo
 * (`…/mimir/projects/muninn/wiki.md`) is inside mimir, not muninn (fix round
 * 1). Read on the launch's stored quote, its first `PIPELINE_QUOTE_MAX_BYTES`.
 */
export function briefNamesRepo(
  text: string,
  repo: string,
  checkoutOf: (path: string) => string | undefined,
): boolean {
  for (const m of text.matchAll(BRIEF_PATH_RE)) {
    const root = checkoutOf(m[0].replace(/[.,;:]+$/, ""));
    if (root === undefined) continue;
    if (root === repo || (!repo.startsWith("/") && repoLeaf(root) === repoLeaf(repo))) return true;
  }
  return false;
}

/**
 * The known checkout an absolute path is, or lies inside: its longest prefix
 * whose canonical key is a known repo. `undefined` for a path inside none.
 */
function checkoutOfPath(
  path: string,
  canon: (repo: string) => string,
  known: ReadonlySet<string>,
): string | undefined {
  const segs = path.split("/");
  for (let n = segs.length; n > 3; n--) {
    const key = canon(segs.slice(0, n).join("/"));
    if (known.has(key)) return key;
  }
  return undefined;
}

/**
 * Build the ledger.
 *
 * The gate association runs per SESSION and is GLOBAL NEAREST-FIRST within it:
 * every (merge, gate) pair inside the window is scored, the pairs are walked in
 * ascending cost, and a pair is taken when its gate is still unconsumed and its
 * merge has no gate of that kind yet. Walking merge-by-merge instead lets the
 * session's FIRST merge claim a gate that belongs to its second — the shape that
 * a session merging two repos 53 s apart actually produces.
 *
 * `ci-paused` is deliberately NOT associated. "The repo's CI is paused" is a
 * fact about the session, stated once and true for every merge in it, and
 * associating it would hand it to whichever merge happened to be nearest and
 * report the others as running under CI.
 */
export function buildPipelineLedger(input: LedgerInput): PipelineLedger {
  const {
    gates,
    reviewTyped,
    reviewSkill = [],
    reviews,
    confirms,
    campaignSessions,
    repoAliases,
    repoUrls,
    sessionTitles,
    sinceIso,
    untilIso,
  } = input;
  const mergeEvents = resolveNodeIdMerges(input.merges, input.prNodeIds);
  // Inside the reported window, both ends (round-20 P4), on PARSED times: an
  // export's `…T10:00:00Z` and a window end's `…T10:00:00.000Z` misorder as
  // strings at a sub-second bound (review finding 6).
  const sinceMs = sinceIso !== undefined ? msOf(sinceIso) : NaN;
  const untilMs = untilIso !== undefined ? msOf(untilIso) : NaN;
  const windowed = sinceIso !== undefined || untilIso !== undefined;
  const inWindow = (t: string | null | undefined): boolean => {
    if (!windowed) return true;
    const ms = t ? msOf(t) : NaN;
    return !Number.isNaN(ms) && !(ms < sinceMs) && !(ms >= untilMs);
  };

  // The canonical repo key — `canonRepoKey`: a `/.claude/worktrees/<id>` copy
  // folded onto the checkout it belongs to (the same rule project attribution
  // uses), then the configured aliases, exact spelling first and case-folded
  // after. Applied before ANY keying, `merge_confirm`'s included.
  // The configured checkouts, for the mis-key check — the VALUES of the alias
  // map, which are canonical paths by construction (`repoAliasMap`). Built once
  // per ledger rather than per row: the map holds up to four entries per
  // configured repo and `repoKeyUnresolved` is asked on every merge.
  const knownCheckouts = new Set(
    [...(repoAliases?.values() ?? [])].filter((p) => p.startsWith("/")),
  );
  // ...and the bases a `<checkout>-wt-<name>` sibling may fold onto — see
  // `repoFoldRoots`, which the two store-side surfaces read too.
  const sessionProjects = [
    ...mergeEvents.map((e) => e.project),
    ...(input.reachMerges ?? []).map((e) => e.project),
  ];
  const canon = ledgerRepoCanon(repoAliases, sessionProjects, input.knownRepos, input.repoProjects);
  const anchored = (repo: string) => repoAnchored(repo, repoAliases);
  const confirmIndex = buildConfirmIndex(
    confirms,
    canon,
    [
      ...(input.repoProjects ?? []),
      ...mergeEvents.map((e) => e.project),
      ...(input.reachMerges ?? []).map((e) => e.project),
    ],
    repoAliases,
  );
  const soleRepo = soleRepoPrs([...mergeEvents, ...(input.reachMerges ?? [])], canon);
  // A row with a node-id-resolved block is never asked about by the confirm
  // refresh: the stored event has no number (`pipelineUnconfirmedPrs`). The
  // export that resolved it also lists the PR merged with its sha, so that
  // merge confirms the row (fix round 1, opencode ses_f189e4a6, #348), unless
  // GitHub's `mergedAt` is before the enqueue.
  const resolvedAt = new Map<string, number>();
  mergeEvents.forEach((e, i) => {
    if (e !== input.merges[i] && e.toolUseId) resolvedAt.set(e.toolUseId, msOf(e.timestamp));
  });
  const exportConfirm = resolvedAt.size ? exportConfirmLookup(input.exportedMerges ?? [], canon, repoUrls) : null;
  const resolvedMsOf = (row: MergeRow): number | null =>
    minMs([...row.mergeCmdToolUseIds].map((id) => resolvedAt.get(id) ?? null));
  const exportConfirmOf = (row: MergeRow): LedgerConfirm | null => {
    const at = resolvedMsOf(row);
    if (at === null || row.prNumber === null || !exportConfirm) return null;
    return exportConfirm(row.repo, row.prNumber, at);
  };
  // A CONFIRMATION OLDER THAN THE ROW (round-20 P4, E11): `e11Refuses`, on
  // the row's (session, PR number) basis, which `store.mergesForSessions`
  // builds from the same events (fix round 3, the class check: the state
  // table is at `e11Refuses`).
  const e11 = e11Bases(mergeEvents);
  const olderThanCommand = (row: MergeRow, c: LedgerConfirm | null): boolean =>
    e11Refuses(e11(row.ev.sessionId, row.prNumber), c);
  const rawConfirmOf = (row: MergeRow) =>
    row.landedBy ??
    confirmFor(
      confirmIndex,
      row,
      row.prNumber !== null && soleRepo.has(solePrKey(row.ev.sessionId, row.prNumber)),
    ) ??
    exportConfirmOf(row);
  const confirmOf = (row: MergeRow) => {
    const c = rawConfirmOf(row);
    return olderThanCommand(row, c) ? null : c;
  };
  // ...and a resolved row the export did not confirm holds no exported merge:
  // without the id that merge read as `landed-unledgered`, and must still.
  const unheld = new Set<PipelineMerge>();

  const sessions = new Map<
    string,
    { merges: LedgerEvent[]; gates: LedgerEvent[]; typed: LedgerEvent[]; modelRun: LedgerEvent[] }
  >();
  const bucket = (sid: string | null) => {
    const key = sid ?? "";
    let b = sessions.get(key);
    if (!b) sessions.set(key, (b = { merges: [], gates: [], typed: [], modelRun: [] }));
    return b;
  };
  for (const e of mergeEvents) bucket(e.sessionId).merges.push(e);
  for (const e of gates) bucket(e.sessionId).gates.push(e);
  // THE `/code-review` RUNS (v22, ruled FINAL 2026-10-03), split two ways by
  // what their arguments named (`codeReviewArgsTarget`): a PR → placed on that
  // PR's row like a declared launch target, in any session within reach;
  // anything else (and every row extracted before v22) → the clock pool below,
  // unchanged. A declared run is a pseudo-launch with no verdict, and its rows
  // become the `typed` / `modelRun` flags.
  const declaredRun = (e: LedgerEvent, toolUseId: string, prNumber: number | null, repo: string, seq: number): LedgerReview => ({
    toolUseId,
    sessionId: e.sessionId,
    timestamp: e.timestamp,
    prNumber,
    repo,
    project: e.project,
    seq,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
  });
  const typedRuns: LedgerReview[] = [];
  const typedByUuid = new Map<string, LedgerEvent[]>();
  for (const e of reviewTyped) {
    if (e.repo === TARGET_DECLARES_NOTHING) continue;
    // A declared token with no PR is a pre-fix-round row's "names none": the
    // clock, as ruled.
    if (e.repo?.startsWith("=") && e.prNumber !== null) {
      typedRuns.push(declaredRun(e, `typed\x1f${e.uuid}`, e.prNumber, e.repo, e.seq));
      const k = `${e.sessionId ?? ""}\x1f${e.uuid}`;
      const list = typedByUuid.get(k);
      if (list) list.push(e);
      else typedByUuid.set(k, [e]);
    } else bucket(e.sessionId).typed.push(e);
  }
  const skillTargets = new Map<string, LedgerEvent[]>();
  for (const e of input.reviewSkillTargets ?? []) {
    const k = `${e.sessionId ?? ""}\x1f${e.toolUseId}`;
    const list = skillTargets.get(k);
    if (list) list.push(e);
    else skillTargets.set(k, [e]);
  }
  const skillRuns: LedgerReview[] = [];
  // ...and a forked run's agent id → its placement, which its own orphan
  // verdict and its finders' inherit (`LedgerReview.parentAgentId`). A run
  // placed by the clock is resolved once the clock has run (`clockInherit`).
  const inherited = new Map<string, InheritedPlacement>();
  const clockInherit: { agentId: string; pool: "typed" | "modelRun"; e: LedgerEvent }[] = [];
  const declaredInherit = (agentId: string, run: LedgerEvent, targets: LedgerEvent[]) => {
    const refs = [...targets]
      .filter((t) => t.prNumber !== null)
      .sort((x, y) => x.seq - y.seq)
      .map((t) => ({ prNumber: t.prNumber!, repo: t.repo?.startsWith("=") ? t.repo : `=${t.repo ?? ""}` }));
    inherited.set(agentId, {
      kind: "prs",
      refs,
      at: run.timestamp,
      sessionId: run.sessionId,
      project: run.project ?? null,
    });
    return refs;
  };
  for (const e of reviewSkill) {
    const targets = e.toolUseId ? skillTargets.get(`${e.sessionId ?? ""}\x1f${e.toolUseId}`) : undefined;
    if (targets?.some((t) => t.repo === TARGET_DECLARES_NOTHING)) {
      if (e.agentId) inherited.set(e.agentId, { kind: "none" });
      continue;
    }
    if (!targets?.some((t) => t.prNumber !== null)) {
      bucket(e.sessionId).modelRun.push(e);
      if (e.agentId) clockInherit.push({ agentId: e.agentId, pool: "modelRun", e });
      continue;
    }
    const refs = e.agentId
      ? declaredInherit(e.agentId, e, targets)
      : targets
          .filter((t) => t.prNumber !== null)
          .sort((x, y) => x.seq - y.seq)
          .map((t) => ({ prNumber: t.prNumber!, repo: t.repo?.startsWith("=") ? t.repo : `=${t.repo ?? ""}` }));
    refs.forEach((t, k) => skillRuns.push(declaredRun(e, `skill\x1f${e.toolUseId}`, t.prNumber, t.repo, k)));
  }
  // A TYPED run that forked (fix round 1): its `review-fork` event names the
  // fork's agent and follows the typed command by milliseconds, so it belongs
  // to the latest `review-typed` of its session at or before it, within
  // `REVIEW_FORK_LINK_SEC`.
  const typedOfSession = new Map<string, LedgerEvent[]>();
  for (const e of reviewTyped) {
    const k = e.sessionId ?? "";
    const list = typedOfSession.get(k);
    if (list) list.push(e);
    else typedOfSession.set(k, [e]);
  }
  for (const f of input.reviewForks ?? []) {
    if (!f.toolUseId || inherited.has(f.toolUseId)) continue;
    const forkMs = msOf(f.timestamp);
    let run: LedgerEvent | null = null;
    for (const e of typedOfSession.get(f.sessionId ?? "") ?? []) {
      const d = forkMs - msOf(e.timestamp);
      if (!(d >= 0 && d <= REVIEW_FORK_LINK_SEC * 1000)) continue;
      if (!run || e.timestamp > run.timestamp || (e.timestamp === run.timestamp && e.uuid > run.uuid)) run = e;
    }
    if (!run) continue;
    if (run.repo === TARGET_DECLARES_NOTHING) {
      inherited.set(f.toolUseId, { kind: "none" });
      continue;
    }
    if (run.repo?.startsWith("=") && run.prNumber !== null) {
      declaredInherit(f.toolUseId, run, typedByUuid.get(`${run.sessionId ?? ""}\x1f${run.uuid}`) ?? [run]);
    } else clockInherit.push({ agentId: f.toolUseId, pool: "typed", e: run });
  }

  // Every session's merge rows, built once: the review join (v16) reaches
  // across sessions, so it needs them all before any session is scored.
  const rowsBySession = new Map<string, MergeRow[]>();
  for (const [key, b] of sessions) {
    if (b.merges.length) rowsBySession.set(key, dedupeMerges(b.merges, canon, anchored));
  }
  // A COMPOSITION KEYED TO ITS CWD MOVES TO THE PR THAT LANDED IT (ruling E5),
  // see `moveToLandedPr`. Before the absorption below, so a moved row is
  // absorbed by its merge in another session like any other. A moved row whose
  // key its own session already holds (a `gh pr merge 125 -R …` beside the
  // cwd-keyed compose) FOLDS into that row as `dedupeMerges` would have folded
  // it (fix round 1 batch 2), instead of staying behind under the cwd key.
  {
    const landed = landedPrIndex(confirmIndex, input.exportedMerges ?? [], canon, repoUrls);
    for (const [key, rows] of rowsBySession) {
      const moved = rows.map((r) => (confirmOf(r) !== null ? null : moveToLandedPr(r, landed)));
      if (!moved.some(Boolean)) continue;
      const out: MergeRow[] = [];
      const at = new Map<string, number>();
      rows.forEach((r, i) => {
        if (moved[i]) return;
        if (!at.has(r.key)) at.set(r.key, out.length);
        out.push(r);
      });
      for (const m of moved) {
        if (!m) continue;
        const i = at.get(m.key);
        if (i === undefined) {
          at.set(m.key, out.length);
          out.push(m);
        } else out[i] = foldSameKeyRows(out[i]!, m);
      }
      rowsBySession.set(
        key,
        out.sort((a, b) => a.ev.timestamp.localeCompare(b.ev.timestamp) || a.ev.uuid.localeCompare(b.ev.uuid)),
      );
    }
  }
  // A COMPOSITION WHOSE MERGE RAN IN ANOTHER SESSION is that merge, not a row
  // of its own (v19, round-12 R12-1): one canonical (repo, PR) merged once is
  // one merge. A composed-only row is dropped when another loaded session
  // holds a `merge-cmd` row with the same canonical (repo, PR) that LANDED —
  // its own invocation reported `merge-ok`.
  //
  // IN EITHER ORDER (fix round 1). The first cut dropped only a composition
  // made at or before the merge, so a CLI merge in one session and a compose
  // of the same PR a minute later in another read as two merged rows; a
  // canonical (repo, PR) cannot be merged twice, so the order says nothing.
  //
  // ONLY A LANDED MERGE ABSORBS (fix round 1). A `merge-cmd` that failed is
  // not the merge: a UI merge after it is, and its composed row keeps its own
  // gate. A merge command whose result half was lost has no `merge-ok` either
  // and absorbs nothing; that rare row stays beside the composition.
  //
  // THE COMPOSE GATE MOVES WITH IT (fix round 1). The dropped row's blocks'
  // gate events move to the absorbing row's session and are credited to that
  // row in the command channel, per kind, only where its own merge command
  // stated none of that kind (`absorbedGateIds` below). Left behind, they
  // were lost from the row and, once the row was gone, sat in the composing
  // session's prose pool.
  //
  // ONLY THE SAME PR, ON EVIDENCE (fix round 2; loosened in v25, #244). The
  // key match alone moved a gate stated days later onto another PR that shared
  // a mis-keyed key, so a composition is absorbed only when its subject agrees
  // LOOSELY (`subjectsAgreeLoosely`) with the merge row's own subject or with
  // its confirmation's subject, whatever the confirmation's source, and only
  // within `ABSORB_MAX_GAP_MS` of the merge, either side. The exact match it
  // replaces stranded a composition whose merge ran with GitHub's default or
  // an edited subject: git confirmed that subject, and the reworded
  // composition stayed a separate `composed-unconfirmed` row.
  const absorbedGateIds = new Map<MergeRow, Set<string>>();
  const sameMergeAs = (comp: MergeRow, merge: MergeRow): boolean => {
    const gap = Math.abs(msOf(merge.ev.timestamp) - msOf(comp.ev.timestamp));
    if (!comp.subject || !(gap <= ABSORB_MAX_GAP_MS)) return false;
    if (merge.subject && subjectsAgreeLoosely(merge.subject, comp.subject)) return true;
    const c = confirmOf(merge);
    return c !== null && subjectsAgreeLoosely(c.subject, comp.subject);
  };
  {
    const absorber = new Map<string, { session: string; row: MergeRow }>();
    for (const [session, rows] of rowsBySession) {
      for (const r of rows) {
        // A QUEUED merge absorbs like a landed one (fix round 1): the hook
        // demanded its gate, and the composition is the same PR's message.
        // A merge-ok row outranks a queued one (fix round 2: an ejected
        // enqueue days earlier took another session's merge's composition).
        if (r.via !== "merge-cmd" || !(r.mergeOk || r.mergeQueued) || r.prNumber === null) continue;
        const k = `${r.repo}\x1f${r.prNumber}`;
        const was = absorber.get(k);
        if (!was || (r.mergeOk && !was.row.mergeOk)) absorber.set(k, { session, row: r });
      }
    }
    for (const [key, rows] of [...rowsBySession]) {
      const kept = rows.filter((r) => {
        if (r.via !== "squash-composed" || r.mergeOk || r.prNumber === null) return true;
        const into = absorber.get(`${r.repo}\x1f${r.prNumber}`);
        if (!into || into.session === key || !sameMergeAs(r, into.row)) return true;
        const from = sessions.get(key)!;
        const to = sessions.get(into.session)!;
        const moved = from.gates.filter((g) => g.toolUseId && r.toolUseIds.has(g.toolUseId));
        if (moved.length) {
          from.gates = from.gates.filter((g) => !moved.includes(g));
          to.gates = [...to.gates, ...moved].sort((a, b) => msOf(a.timestamp) - msOf(b.timestamp));
          const ids = absorbedGateIds.get(into.row) ?? new Set<string>();
          for (const g of moved) ids.add(g.toolUseId!);
          absorbedGateIds.set(into.row, ids);
        }
        return false;
      });
      if (kept.length !== rows.length) {
        if (kept.length) rowsBySession.set(key, kept);
        else rowsBySession.delete(key);
      }
    }
  }
  // ...and the REACH rows: the merges of the PRs a loaded launch names, from
  // sessions this ledger does not report (fix round 1). Association only.
  const reachBySession = new Map<string, LedgerEvent[]>();
  for (const e of input.reachMerges ?? []) {
    const key = e.sessionId ?? "";
    if (sessions.has(key)) continue;
    const list = reachBySession.get(key);
    if (list) list.push(e);
    else reachBySession.set(key, [e]);
  }
  const reachRows = new Map<string, MergeRow[]>();
  for (const [key, evs] of reachBySession) reachRows.set(key, dedupeMerges(evs, canon, anchored));

  // A launch's repo token → a canonical repo. The KNOWN repos are every repo
  // the merge table has ever named (`LedgerInput.knownRepos`, read whole so
  // the answer does not depend on which sessions were loaded) plus the rows
  // here. A token resolves by whole key, by a configured slug (`repoPaths`
  // keys, `repoUrls` values) or by its last segment — a SLUG by last segment
  // only onto a repo that has no configured slug, so `anthropics/muninn` is
  // not RuneLind's. An ambiguous name resolves to nothing, as in the
  // closing-gate index below.
  const knownRepos = new Set<string>();
  for (const r of input.knownRepos ?? []) knownRepos.add(canon(r));
  for (const rows of [...rowsBySession.values(), ...reachRows.values()]) {
    for (const r of rows) knownRepos.add(r.repo);
  }
  const resolveLaunchRepo = launchRepoResolver(knownRepos, canon, repoAliases, repoUrls, input.formerRepos);
  const landed = (row: MergeRow) => row.mergeOk || confirmOf(row) !== null;

  // THE CLOCK POOLS' picks, per session, computed BEFORE the review join so a
  // forked run placed by the clock can hand its row to its finders (fix round
  // 1). Same rule, same inputs as before; the session loop below reads them.
  //
  // KNOWN SPILL, inherited from the typed association and not fixed here: the
  // rule keys on time, not on the PR, so a second run for the SAME PR lands on
  // the next merge inside the window (runs at -1200 s and -60 s, PR 10 merged
  // at 0 and PR 11 at +900 s: PR 11 gets a model-run at -2100 s). A run whose
  // arguments name its PR is out of this pool (v22).
  const clockPicks = new Map<string, { typedFor: Map<number, AssocCandidate>; modelRunFor: Map<number, AssocCandidate> }>();
  for (const [key, b] of sessions) {
    const rows = rowsBySession.get(key) ?? [];
    if (!rows.length) continue;
    clockPicks.set(key, {
      typedFor: assignExact(
        rows.length,
        b.typed.length,
        candidatesFor(rows, b.typed, PIPELINE_REVIEW_TYPED_WINDOW_SEC, PIPELINE_AFTER_PENALTY, true),
      ),
      modelRunFor: assignExact(
        rows.length,
        b.modelRun.length,
        candidatesFor(rows, b.modelRun, PIPELINE_REVIEW_TYPED_WINDOW_SEC, PIPELINE_AFTER_PENALTY, true),
      ),
    });
  }
  for (const { agentId, pool, e } of clockInherit) {
    const key = e.sessionId ?? "";
    const b = sessions.get(key);
    const picks = clockPicks.get(key);
    const idx = b ? b[pool].indexOf(e) : -1;
    let row: number | undefined;
    if (picks && idx >= 0) {
      for (const [i, c] of pool === "typed" ? picks.typedFor : picks.modelRunFor) if (c.event === idx) row = i;
    }
    inherited.set(
      agentId,
      row !== undefined ? { kind: "row", sessionKey: key, i: row } : { kind: "clock", at: e.timestamp, sessionId: e.sessionId },
    );
  }
  const checkoutOf = (path: string) => checkoutOfPath(path, canon, knownRepos);
  const headPr = branchTargetPr(
    input.prHeads ?? [],
    resolveLaunchRepo,
    canon,
    input.nowIso !== undefined ? msOf(input.nowIso) : ledgerNowMs(input),
  );
  // A branch target's head (v41). When the launch's own session renamed the
  // reviewed branch at or after the launch, in the target's repo (fix round 1
  // F2: a rename whose repo is unread is followed by none), a merged PR
  // credits only when its head is the name the branch carried at that PR's
  // merge time (fix round 2 batch 3 F1: a housekeeping rename after the merge
  // took the credit away), so a name renamed away before the merge no longer
  // credits (fix round 1 F3); an open PR, the chain's end. With no such
  // rename, the exact head match on the target's own name. The walk is
  // `targetRenameChain`, the store's too (fix round 2 batch 2 F3): a rename
  // follows only when its key is exactly the target's canonical repo (F2).
  const renames = input.branchRenames ?? [];
  const branchPr = (target: string, at: number, sessionId?: string | null): BranchTargetHit | undefined =>
    headPr(target, at, targetRenameChain(target, sessionId, at, renames, resolveLaunchRepo, canon));
  const associate = (runs: LedgerReview[], from?: Map<string, InheritedPlacement>, track?: ReviewTrack) =>
    associateReviews(runs, rowsBySession, reachRows, resolveLaunchRepo, canon, landed, from, checkoutOf, branchPr, track);
  const reviewTrack: ReviewTrack = { launches: new Map(), credited: new Set(), missed: [] };
  const reviewsBySession = associate(reviews, inherited, reviewTrack);
  const typedBySession = associate(typedRuns);
  const skillBySession = associate(skillRuns);

  const out: PipelineMerge[] = [];
  /** Split-check compliance, scored per session from the RAW gate list. */
  const splitCompliance = new Map<string, { past2nd: boolean; stated: boolean }>();

  for (const [sessionKey, b] of sessions) {
    if (!b.merges.length) continue;
    const sessionId = sessionKey || null;
    // The session's WHOLE merge history, not the window's slice — see
    // `PipelineMerge.indexInSession`. The store reads merges by session
    // membership for exactly this reason.
    const rows = rowsBySession.get(sessionKey) ?? [];
    if (!rows.length) continue;
    // --- the COMMAND channel: a fact, not an association (v13, fix round 3) ---
    //
    // A `# gate:` comment carries the `tool_use_id` of the Bash block it rides
    // on, so which merge it belongs to is an IDENTITY. It is read here, before
    // anything is associated, and every such event is out of the pool the passes
    // below see — a command statement is never handed to a merge by the clock.
    //
    // THE TWO CHANNELS ARE INDEPENDENT FACTS per (merge, kind), which is the
    // class check this round rebuilt (round 3). Two rounds of patching tried to
    // make ONE association carry both, and each patch cost a defect: a command
    // gate leaking to a neighbour, a prose gate stranded by a merge that needed
    // nothing, a non-consuming "mark" crediting an unconfirmed merge off a line
    // naming another PR. Kept apart, neither can move the other: the prose side
    // below is byte-for-byte the v12 rule, so every number the older rounds were
    // read from still reads the same, and the command side adds a second column
    // beside it.
    //
    // TWO ID SETS, because the two questions are different. An event is command
    // EVIDENCE when its id names one of the row's MERGE COMMANDS; it leaves the
    // prose pool when its id names any BLOCK of any merge of this session, which
    // is the wider set (a retried merge's spare comment, a comment on the block
    // that composed the squash message). Everything else — a prose gate, which
    // the extractor gives an empty id, and a stored row carrying an id that
    // names nothing here — stays a prose candidate exactly as it was at v12.
    // Subtracting more would move an association the older numbers were read
    // from, which is the one thing this rebuild promises not to do.
    const rowByMergeCmd = new Map<string, number>();
    const blockIds = new Set<string>();
    /** Compose blocks of a composition another session's merge absorbed — see above. */
    const rowByAbsorbed = new Map<string, number>();
    rows.forEach((r, i) => {
      for (const id of r.mergeCmdToolUseIds) rowByMergeCmd.set(id, i);
      // A row with NO merge command takes its compose blocks' comments as
      // command evidence instead (v19) — see `MergeRow.composeToolUseIds`.
      if (r.via === "squash-composed") for (const id of r.composeToolUseIds) rowByMergeCmd.set(id, i);
      for (const id of r.toolUseIds) blockIds.add(id);
      for (const id of absorbedGateIds.get(r) ?? []) {
        rowByAbsorbed.set(id, i);
        blockIds.add(id);
      }
    });
    /**
     * The merge commands whose OWN invocation reported `merge-ok` or, since
     * v27, `merge-queued` — the blocks that LANDED or were enqueued, keyed by the `tool_use_id` a `# gate:` comment rides on.
     *
     * Read off the raw events rather than off `MergeRow.mergeOk`, which is the
     * OR across a retried merge's attempts and so cannot tell them apart. An id
     * that ran no merge command never reaches this question: it is not in
     * `rowByMergeCmd`.
     */
    // A QUEUED attempt (markers v27) counts as a landing attempt (fix round
    // 1): through v26 it read `merge-ok`, and the closing gate on a queued
    // last merge command covers the slate's earlier merges as it did then.
    const landedCmdIds = new Set<string>();
    for (const e of b.merges) if (e.toolUseId && (e.mergeOk || e.mergeQueued)) landedCmdIds.add(e.toolUseId);
    /** Per row: the kinds its OWN merge commands stated, and with which event. */
    const commandGateEvents = rows.map(() => new Map<AssociableGateKind, LedgerEvent>());
    const isAssociable = (kind: string): kind is AssociableGateKind =>
      (ASSOCIABLE_GATE_KINDS as readonly string[]).includes(kind);
    for (const g of b.gates) {
      if (!g.toolUseId || !isAssociable(g.kind)) continue;
      const m = rowByMergeCmd.get(g.toolUseId);
      if (m === undefined) continue;
      // THE LANDING ATTEMPT WINS, and among equals the LAST — the events arrive
      // `ORDER BY timestamp`. A retried merge states a comment on each attempt
      // and only one attempt merged anything; that attempt's comment is the
      // statement the gate rests on, whichever attempt it was. Plain last-wins
      // was the round-3 spelling and it is wrong in one order: land on the first
      // attempt, retry, get DENIED, and the row showed the denied attempt's
      // comment — a quote for an invocation that merged nothing, on a row whose
      // merge the earlier comment covers. Where NO attempt reported `merge-ok`
      // there is no landing attempt to prefer and the last comment stands, which
      // is the git-confirmed truncation class: the result was lost across a scan
      // increment, so the ids say nothing and the house rule (the verify dedup,
      // the reviewer's handback) answers — the last statement is the complete one.
      const held = commandGateEvents[m]!.get(g.kind);
      if (held && landedCmdIds.has(held.toolUseId!) && !landedCmdIds.has(g.toolUseId)) continue;
      commandGateEvents[m]!.set(g.kind, g);
    }
    const ownKinds = commandGateEvents.map((byKind) => new Set(byKind.keys()));
    // ...and an absorbed composition's compose gate, only for a kind the row's
    // own merge commands did not state (fix round 1, see `absorbedGateIds`).
    for (const g of b.gates) {
      if (!g.toolUseId || !isAssociable(g.kind)) continue;
      const m = rowByAbsorbed.get(g.toolUseId);
      if (m === undefined || ownKinds[m]!.has(g.kind)) continue;
      commandGateEvents[m]!.set(g.kind, g);
    }
    /**
     * The pool the association runs over: every gate that did NOT ride on a Bash
     * block of one of this session's merges.
     *
     * The subtraction is by BLOCK, not by evidence. A retried merge states the
     * same comment on each attempt and only one of them is the row's evidence;
     * leaving the others in the pool is how round 1 handed a merge's own comment
     * to the neighbour 60 s later. A comment on the block that COMPOSED the
     * squash message is not evidence either — see `MergeRow.mergeCmdToolUseIds`
     * — and reading it as prose would credit the merge through the other door.
     */
    const proseGates = b.gates.filter((g) => !g.toolUseId || !blockIds.has(g.toolUseId));

    // --- gate association, over the PROSE events ------------------------------
    // Per KIND, in TWO passes: the time-window assignment first, then a PR-SCOPED
    // RESCUE over what it left uncovered.
    //
    // UNCHANGED FROM v12, deliberately and as the acceptance test of the round-3
    // rebuild: every merge competes for every prose event exactly as it did
    // before the command channel existed, whether or not it already holds
    // command evidence. Measured by rebuilding this laptop's whole corpus under
    // both revisions — see the PR body — 0 prose associations moved.
    //
    // PASS 1 — THE CLOCK, unchanged and still first. A merge takes at most one
    // gate of a kind, a gate is taken by at most one merge, and the assignment
    // maximizes coverage before it minimizes distance. See `assignExact`.
    //
    // PASS 2 — THE NAME, for a merge the clock could not cover. A gate line that
    // names one PR (`**Review floor:** review skipped — #438 is config-only …`)
    // is a gate for THAT merge however far from it the session stated it, and
    // where the window reaches nothing there is no competing reading. muninn #438
    // (session 7f6f07b1, 2026-08-14) stated its exemption at 13:54:27 and merged
    // at 14:55:22 — 3,655 s against a 1,200 s window — and was reported SILENTLY
    // UNREVIEWED for the gap. That is the R7-3b finding, and it is the one
    // direction this ledger must not be wrong in.
    //
    // THE ORDER IS THE WHOLE DESIGN, and it was the other way round first. Name
    // BEFORE clock reads better — the name is a fact, the clock a heuristic — and
    // it is wrong, because a session's later correction is routinely the one that
    // does NOT repeat the number. Measured over the audit window, scoping-first
    // moved 5 real rows onto statements their own session had superseded: huginn
    // #106's floor evidence became "**Review floor: NOT met.** PR #106 has had no
    // real review" where the session said "**Review floor: NOW MET**" 492 s later
    // and, saying it second, said it without the `#106`. Same for meadow
    // #157 (twice), huginn #120 and claude-usage #153. The counts never moved —
    // the quote is what moved, and the quote IS this ledger's evidence surface.
    //
    // Rescue-only is also STRICTLY ADDITIVE, which is worth more here than
    // elegance: pass 2 can only fill a hole pass 1 left, so it cannot move an
    // association, cannot strand a gate that was some other merge's only
    // candidate, and cannot make any number worse than it was before this rule
    // existed. Measured by diffing every (merge, kind) ASSOCIATION against
    // `main`: 7 gained, 0 moved, 0 lost over the audit window, 8/0/0 over the
    // whole corpus. The claim is about associations — a rescued `gate-campaign`
    // would also flip its merge's `mode` to campaign and feed `campaignLanded`
    // and `closingCovers` — but every such movement is in the widening direction
    // and 0 rows take it today. What it deliberately does NOT fix is a gate the clock hands to a
    // merge it does not name (muninn #456's triviality names #455) — that
    // predates this rule, and buying it costs the five rows above.
    //
    // NEITHER PASS MINTS ANYTHING. Both route events the extractor already wrote,
    // so the v7 quotation and self-certification guards (`PHRASE_TAIL`,
    // `quoteOpenBefore`, the `GATE_LABEL` allowlist) are upstream of this and
    // unchanged: a session that PASTES the rule text produces no gate event for
    // either pass to place. What pass 2 could do wrong is fill a hole from the
    // wrong statement, which is why it demands a SOLE named PR (`soleNamedPr`,
    // which also refuses a truncated quote and an ordinal `#N`) and a SOLE merge
    // of that number in the session.
    const assigned = rows.map(() => ({}) as Partial<Record<AssociableGateKind, ProseGate>>);
    for (const kind of ASSOCIABLE_GATE_KINDS) {
      const events = proseGates.filter((g) => g.kind === kind);
      if (!events.length) continue;
      const takenEvent = new Set<number>();
      const place = (m: number, gi: number, deltaSec: number) => {
        const gate = events[gi]!;
        takenEvent.add(gi);
        assigned[m]![kind] = {
          kind,
          quote: gate.quote,
          deltaSec: Math.round(deltaSec),
          // Unchanged: `gate-campaign` carries the campaign INDEX from "PR 3/6"
          // in its `prNumber` column, which is not a PR number and is not what
          // `soleNamedPr` reads — that reads the `#N` in the line's TEXT.
          campaignIndex: kind === "gate-campaign" ? gate.prNumber : null,
        };
      };
      const picks = assignExact(
        rows.length,
        events.length,
        candidatesFor(rows, events, PIPELINE_ASSOC_WINDOW_SEC, PIPELINE_AFTER_PENALTY),
      );
      for (const [m, c] of picks) place(m, c.event, c.deltaSec);
      // ...and the rescue, over unconsumed events and uncovered merges only.
      // NEAREST-FIRST among the candidates for one merge, by the same weighting
      // pass 1 uses, so a session that names the same PR twice is read as having
      // superseded itself rather than as having spoken in array order.
      const scoped = new Map<number, { gi: number; delta: number; cost: number }>();
      for (let gi = 0; gi < events.length; gi++) {
        if (takenEvent.has(gi)) continue;
        const named = soleNamedPr(events[gi]!.quote);
        if (named === null) continue;
        const hits = rows.flatMap((r, i) => (r.prNumber === named ? [i] : []));
        if (hits.length !== 1) continue;
        const m = hits[0]!;
        if (assigned[m]![kind]) continue;
        const delta = (msOf(events[gi]!.timestamp) - msOf(rows[m]!.ev.timestamp)) / 1000;
        // An unparseable timestamp on either end is reported as a 0 distance
        // rather than as `NaN s` — the association was made on the NAME, and the
        // clock is a detail of the row, not its reason — but it sorts LAST among
        // candidates, since a row with no clock cannot be shown to be nearer.
        const timed = Number.isFinite(delta);
        const cost = timed
          ? delta > 0
            ? delta * PIPELINE_AFTER_PENALTY
            : -delta
          : Number.MAX_SAFE_INTEGER;
        const best = scoped.get(m);
        // Deterministic on a tie, in the order `candidatesFor` sorts by, so a
        // replayed scan cannot pick differently from the first one.
        if (
          !best ||
          cost < best.cost ||
          (cost === best.cost &&
            (events[gi]!.timestamp.localeCompare(events[best.gi]!.timestamp) ||
              events[gi]!.uuid.localeCompare(events[best.gi]!.uuid) ||
              events[gi]!.seq - events[best.gi]!.seq) < 0)
        ) {
          scoped.set(m, { gi, delta: timed ? delta : 0, cost });
        }
      }
      // One event may be the cheapest candidate for only one merge (its sole
      // named PR identifies one row), so no event can be placed twice here.
      for (const [m, pick] of [...scoped].sort((a, b) => a[0] - b[0])) place(m, pick.gi, pick.delta);
    }

    // PASS 3 — THE ENUMERATION, for `gate-closing` alone (round-9 R9-3).
    //
    // A closing gate that names several PRs and a MECHANISM for each is the
    // strongest per-merge statement the practice makes, and passes 1 and 2 both
    // throw it away: the clock hands it to whichever merge is nearest, and the
    // name rescue refuses it outright because it names more than one `#N`.
    //
    // IT IS THE ONE ASSOCIATION THAT IS NOT ONE-TO-ONE, deliberately: the event
    // is placed on EVERY merge of the session it names, because that is what the
    // line says. `soleNamedPr`'s one-gate-one-merge rule exists to stop an
    // ambiguous line being handed to an arbitrary merge; an enumeration is the
    // opposite of ambiguous, so the rule it needs is a grammar
    // (`enumeratedClosingPrs`) rather than a cardinality.
    //
    // ...BUT A `#N` IS NOT A MERGE, and the first cut of this pass treated it as
    // one. It matched `prNumber` alone, with no repo comparison: a session that
    // merges huginn #129, muninn #129 and huginn #130 under a gate naming
    // `huginn #129` and `#130` gated MUNINN #129 `closing-enumerated`, gave it
    // `floorStatedBy: "closing"` and CLEARED ITS SILENTLY-UNREVIEWED ALARM off a
    // sentence about another repository. Three corpus sessions already merge one
    // number under two repo keys, and both live enumerating sessions are
    // multi-repo. So a named `#N` is resolved to a (repo, PR) pair first:
    //
    //   * an item that CARRIES a repo-shaped token resolves through the
    //     session's own repo keys, their last path segments, or a
    //     `config.repoPaths` spelling — all matched case-insensitively — and
    //     through NOTHING ELSE. An unrecognised token associates to nothing
    //     (fix round 2): treating it as "names none" and falling back to the
    //     session's project is how a gate about `gadget #21` gated `widget #21`,
    //     which is the BLOCKER's own shape one step further out;
    //   * only an item with NO repo token at all uses the SESSION'S OWN project;
    //   * and nothing at all when the token is a name two of the session's
    //     merges share, or when the resolved (repo, PR) pair does not match
    //     EXACTLY ONE merge. An ambiguous bare number associates to nothing,
    //     which is the promise `docs/api.md` makes about a multi-PR line.
    //
    // STRICTLY ADDITIVE like pass 2: holes only, no move, no strand — an event
    // consumed by pass 1 is still read here (it was never exclusive to the merge
    // that took it), and a merge that already holds a `gate-closing` keeps the
    // one it holds. That one case is the only place the row's QUOTE and its
    // `gatedBy` can cite different lines: the mechanism is a fact about the
    // session's enumeration whichever closing gate the clock put on the row, and
    // both are the session's own statements about this merge.
    //
    // The name index is built ONCE per session. `AMBIGUOUS_REPO` is the sentinel
    // for a short name two of this session's merges answer to (a `huginn` and a
    // `huginn` worktree that did not fold, say): a token that lands on it names
    // no repo this pass may pick.
    const AMBIGUOUS_REPO = "\x1fambiguous";
    const repoByName = new Map<string, string>();
    const learn = (name: string, repo: string) => {
      const k = name.toLowerCase();
      if (!k) return;
      const prior = repoByName.get(k);
      repoByName.set(k, prior === undefined || prior === repo ? repo : AMBIGUOUS_REPO);
    };
    for (const r of rows) {
      learn(r.repo, r.repo);
      learn(r.repo.slice(r.repo.lastIndexOf("/") + 1), r.repo);
    }
    for (const [spelling, canonical] of repoAliases ?? []) {
      const known = rows.some((r) => r.repo === canonical);
      if (!known) continue;
      learn(spelling.startsWith(FOLDED_ALIAS_PREFIX) ? spelling.slice(FOLDED_ALIAS_PREFIX.length) : spelling, canonical);
      learn(spelling.slice(spelling.lastIndexOf("/") + 1), canonical);
    }
    // ...and `repoUrls` READ IN REVERSE — see `LedgerInput.repoUrls`. Same two
    // spellings as an alias (the whole coordinate and its last segment), and
    // `learn` case-folds both, so a URL written in any casing resolves.
    for (const [key, slug] of Object.entries(repoUrls ?? {})) {
      const canonical = canon(key);
      if (!rows.some((r) => r.repo === canonical)) continue;
      learn(slug, canonical);
      learn(slug.slice(slug.lastIndexOf("/") + 1), canonical);
    }

    const closingEnumerated = new Set<number>();
    for (const gate of b.gates) {
      if (gate.kind !== "gate-closing") continue;
      const named = enumeratedClosingPrs(gate.quote);
      if (!named) continue;
      const sessionRepo = canon(gate.project);
      // WHICH MERGE'S COMMAND THIS ENUMERATION RODE ON, or null for a prose
      // line. A command statement reaches its own merge by identity (fix round
      // 3), and since v16 the EARLIER merges its items name — never by the
      // clock, which is the leak that round removed. `-1` is an id that names
      // no merge command of this session: it reaches nothing.
      const owner = gate.toolUseId ? (rowByMergeCmd.get(gate.toolUseId) ?? -1) : null;
      for (const entry of named) {
        // AN UNRECOGNISED TOKEN IS NOT "NAMES NONE" (fix round 2). The first cut
        // resolved `token ?? sessionRepo`, which made a repo-shaped token this
        // session does not know indistinguishable from an item that names no
        // repo at all — so a gate naming `gadget #21` in a session that merged
        // `widget #21` gated widget, off a sentence about another repository.
        // That is the BLOCKER's own shape, half-closed. An item that CARRIES a
        // token resolves through the session's repos or the configured aliases
        // or not at all; only an item with NO token may fall back to the
        // session's own project.
        //
        // EVERY TOKEN THE ITEM NAMES, and they must AGREE (fix round 1). The
        // clickable-link rule makes an item name its PR twice, and the two
        // spellings reach the index through different halves of it — the URL's
        // `<owner>/<repo>` through a configured alias, the prose name through
        // the session's own repo keys — so demanding the first one resolve
        // dropped items whose other spelling resolves perfectly well. A token
        // that resolves to nothing is skipped rather than fatal; two tokens
        // that resolve to DIFFERENT repositories are a contradiction and
        // associate to nothing, which is the same fail-CLOSED answer an
        // ambiguous name gets.
        let repo: string;
        if (entry.repoTokens.length) {
          const resolved = new Set(
            entry.repoTokens
              .map((t) => repoByName.get(t.toLowerCase()))
              .filter((r): r is string => r !== undefined && r !== AMBIGUOUS_REPO),
          );
          if (resolved.size !== 1) continue;
          repo = [...resolved][0]!;
        } else {
          repo = sessionRepo;
        }
        const hits = rows.flatMap((r, i) => (r.prNumber === entry.pr && r.repo === repo ? [i] : []));
        if (hits.length !== 1) continue;
        const m = hits[0]!;
        if (owner !== null && owner !== m) {
          // THE CLOSING GATE ON THE CAMPAIGN'S LAST MERGE COMMAND (v16): the
          // ruled shape appends it to that command's `# gate:` line, naming
          // every PR of the slate. An item naming an EARLIER merge of this
          // session reaches it as command evidence — by name, not by the clock,
          // and only from a command that itself landed.
          const ownerMs = owner >= 0 ? msOf(rows[owner]!.ev.timestamp) : NaN;
          if (!landedCmdIds.has(gate.toolUseId) || !(msOf(rows[m]!.ev.timestamp) <= ownerMs)) continue;
          if (!commandGateEvents[m]!.has("gate-closing")) commandGateEvents[m]!.set("gate-closing", gate);
        }
        // A command statement is already this row's command evidence, read off
        // its `tool_use_id` above; the enumeration adds only the MECHANISM this
        // item names. A prose line is an association and is placed like one.
        if (owner === null && !assigned[m]!["gate-closing"]) {
          const delta = (msOf(gate.timestamp) - msOf(rows[m]!.ev.timestamp)) / 1000;
          assigned[m]!["gate-closing"] = {
            kind: "gate-closing",
            quote: gate.quote,
            // An unparseable timestamp reads as 0 rather than `NaN s`, for the
            // reason pass 2 gives: the association was made on the NAME.
            deltaSec: Number.isFinite(delta) ? Math.round(delta) : 0,
            campaignIndex: null,
          };
        }
        if (entry.mechanism) closingEnumerated.add(m);
      }
    }

    // A CLOSING GATE ON THE MERGE COMMAND (or compose) OF THE ONE PR IT NAMES,
    // with a mechanism for it (round-16 R16-2), states that PR's review floor
    // whatever the session's shape: the line says which merge it covers, and
    // rides on that merge. grocerybot #22, #24 and #25 stated their review
    // only this way, in sessions that declared no campaign, so `closingCovers`
    // never read them. A PROSE line naming one PR keeps the session conditions
    // (a two-merge session must not have them waived by a line naming one).
    // Resolved like an enumeration's item, plus a token's last segment
    // (`RuneLind/nm-ai-grocerybot` for a row keyed by its checkout path).
    const closingNamed = new Set<number>();
    for (const gate of b.gates) {
      if (gate.kind !== "gate-closing" || !gate.toolUseId || enumeratedClosingPrs(gate.quote)) continue;
      const item = soleClosingItem(gate.quote);
      if (!item?.mechanism) continue;
      const resolveToken = (t: string) => {
        const full = repoByName.get(t.toLowerCase());
        return full ?? (t.includes("/") ? repoByName.get(t.slice(t.lastIndexOf("/") + 1).toLowerCase()) : undefined);
      };
      const resolved = new Set(
        item.repoTokens.map(resolveToken).filter((r): r is string => r !== undefined && r !== AMBIGUOUS_REPO),
      );
      if (item.repoTokens.length && resolved.size !== 1) continue;
      const repo = item.repoTokens.length ? [...resolved][0]! : canon(gate.project);
      const hits = rows.flatMap((r, i) => (r.prNumber === item.pr && r.repo === repo ? [i] : []));
      if (hits.length !== 1) continue;
      const m = hits[0]!;
      if (rowByMergeCmd.get(gate.toolUseId) !== m) continue;
      closingNamed.add(m);
    }

    // --- typed-review association --------------------------------------------
    // Same machinery, its own window, and BEFORE the merge only. A session fact
    // here — "someone typed /code-review at some point today" — would clear the
    // alarm on every merge of the session, which is the silence the floor exists
    // to catch. ...and the model-started run (markers v18): the same rule over
    // its own pool, so a typed review and a model-run near one merge both land
    // on it. Both are computed above (`clockPicks`), before the review join.
    const { typedFor, modelRunFor } = clockPicks.get(sessionKey)!;

    // Session-level facts: see the note on `buildPipelineLedger` for ci-paused.
    const ciPaused = b.gates.some((g) => g.kind === "ci-paused");
    // ...and the two the PR-per-session closing gate is read from, both over the
    // session's WHOLE merge history — see `PipelineMerge.gatedBy`.
    const closingStated = b.gates.some((g) => g.kind === "gate-closing");
    const soleMergeOfSession = rows.length === 1;
    const isCampaignSession = sessionId !== null && campaignSessions.has(sessionId);
    const hasCampaignMarker = b.gates.some((g) => g.kind === "gate-campaign");
    /**
     * The session DECLARED itself a campaign — a `gate-campaign` line anywhere
     * in it, or a `/fable-orchestrate` span. Both are session facts; neither
     * says anything about an individual merge.
     */
    const campaignDeclared = isCampaignSession || hasCampaignMarker;
    /**
     * MODE, and it is now a SESSION property (round-9 R9-3).
     *
     * It used to be decided per merge — `hasCampaignMarker ? !!campaignGate :
     * isCampaignSession` — so a merge in a campaign session that stated no
     * campaign line of its OWN was reported as an `ad-hoc` merge. The reason
     * that was written, and it is a real one: a session that runs a campaign in
     * the morning and merges something unrelated in the afternoon would
     * otherwise have the afternoon's merge stamped `campaign` by the span.
     *
     * THAT REASON IS ANSWERED RATHER THAN DELETED, on the asymmetry between the
     * two errors. `mode` is a DENOMINATOR — `campaignLanded` is what the
     * campaign-gate rate is divided by — so the per-merge fallback moved
     * precisely the campaign merges that skipped their gate OUT of the campaign
     * column and INTO the ad-hoc one. It removed the misses from the numerator's
     * own population: measured over the round-9 window, campaign gating reads
     * 10/27 by that denominator and 10/34 by this one, with seven merges (a
     * four-PR vimeo session that stated its line only on the last merge, and
     * three more) reported as ad-hoc violations of a rule that is not about
     * ad-hoc merges. A metric that quietly excludes its own failures is worse
     * than a metric with a few strangers in it.
     *
     * And the stranger costs little, in the direction that matters: an
     * afternoon ad-hoc merge inside a campaign session now lands in the campaign
     * denominator as a merge with no campaign line — a MISS. The old rule's
     * error direction was the flattering one; this rule's is the strict one.
     *
     * A CLOSING GATE COUNTS AS A CAMPAIGN MARKER here, because that is the
     * PR-per-session campaign's own line and such a session states nothing else.
     * It is NOT allowed to feed `closingCovers` below — see there.
     */
    const campaignSessionMode: "campaign" | "ad-hoc" =
      campaignDeclared || closingStated ? "campaign" : "ad-hoc";

    // --- review association (v16: by the PR the launch names, across sessions) --
    // See `associateReviews`.
    const reviewByRow = reviewsBySession.get(sessionKey) ?? new Map<number, LedgerReview[]>();
    const windowMs = PIPELINE_ASSOC_WINDOW_SEC * 1000;

    // Split-check compliance, from the RAW session gate list rather than from
    // the associations. A compliant three-merge session whose single split-check
    // line was consumed by its first merge scored a violation for the other two.
    if (sessionId) {
      const second = rows[1];
      const secondMs = second ? msOf(second.ev.timestamp) : NaN;
      splitCompliance.set(sessionId, {
        past2nd: !!second,
        stated:
          !!second &&
          b.gates.some(
            (g) =>
              g.kind === "gate-split-check" &&
              bothTimed(msOf(g.timestamp), secondMs) &&
              // "at or after the 2nd merge", with the association window's own
              // tolerance: the mandated order is state-then-merge, so the line
              // that covers the 2nd PR is routinely seconds BEFORE it.
              msOf(g.timestamp) >= secondMs - windowMs,
          ),
      });
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const e = row.ev;
      const confirm = confirmOf(row);
      // `queued` (v27): the merge's own result said ENQUEUED. Only a
      // confirmation lands it, or another attempt of the same PR that merged
      // outright.
      const state: MergeState =
        row.via === "merge-cmd"
          ? row.mergeOk || confirm
            ? "merged"
            : row.mergeQueued
              ? "queued"
              : "merge-unconfirmed"
          : confirm
            ? "merged"
            : "composed-unconfirmed";

      /**
       * THE ROW'S GATES: the two facts per kind, reported as one association.
       *
       * `channel` is DERIVED here and nowhere else (fix round 3) — it used to be
       * an argument a pass handed in, and every defect of rounds 1 and 2 was a
       * pass putting the wrong value in it. The two inputs are independent: the
       * prose association above, and the command evidence read off this row's
       * own merge commands. Present in both ⇒ `both`.
       *
       * THE PROSE QUOTE WINS as the row's evidence where there is one, because
       * it is the HUMAN channel: the mandate's line as a reader of the session
       * sees it, and what every round before this one was audited from. The
       * command's `deltaSec` is 0 by construction (same block, same instant), so
       * a command-only row reports 0.
       */
      const gatesFor: Partial<Record<AssociableGateKind, AssociatedGate>> = {};
      for (const kind of ASSOCIABLE_GATE_KINDS) {
        const prose = assigned[i]![kind];
        const cmd = commandGateEvents[i]!.get(kind);
        if (!prose && !cmd) continue;
        gatesFor[kind] = {
          kind,
          quote: prose ? prose.quote : cmd!.quote,
          deltaSec: prose ? prose.deltaSec : 0,
          // `gate-campaign` carries the campaign INDEX from "PR 3/6" in its
          // `prNumber` column, on the comment exactly as in prose.
          campaignIndex: prose
            ? prose.campaignIndex
            : kind === "gate-campaign"
              ? cmd!.prNumber
              : null,
          channel: prose && cmd ? "both" : prose ? "prose" : "command",
        };
      }
      /**
       * WHETHER A COMMAND-CHANNEL GATE MAY COUNT FOR THIS ROW (fix round 1).
       *
       * A `# gate:` comment claims a gate for the invocation it rides on. If
       * that invocation's `gh pr merge` did not merge anything — denied by the
       * hook, refused by GitHub, a typo — the comment states a gate for a merge
       * that did not happen, and a later UI merge (which `merge_confirm` sees
       * and `state` reads as `merged`) is not the command's doing. So the
       * channel is credited only where the COMMAND itself reported a merge-ok.
       *
       * A prose gate is unaffected: it is a statement about the PR, not about
       * one invocation of one command.
       *
       * IT IS `state === "merged"`, NOT `mergeOk` ALONE (fix round 2). Round 1
       * spelled it `row.via === "merge-cmd" && row.mergeOk`, which fires on the
       * SCAN-INCREMENT TRUNCATION class as well as on the denial class: a merge
       * command whose `merge-ok` result landed in a later increment has
       * `mergeOk` 0 and a `merge_confirm` row (rows written before v15, which
       * pairs across increments — see `PipelineScanState`), and its header
       * promises that class renders as UNCONFIRMED, never as wrong. Under the
       * round-1 spelling it rendered as `merged` with the gate its own command
       * states dropped and `silentUnreviewed` raised — the truncation class,
       * which is the common one, paying for the denial class, which is rare.
       *
       * THE RESIDUAL, declared: a merge the hook DENIED, landed in the UI
       * afterwards and confirmed by git is now credited with the `# gate:`
       * comment that rode on the refused invocation. The comment did state the
       * gate for that PR; what it cannot vouch for is the invocation. Both
       * readings are wrong on one of the two classes and only this one is wrong
       * on the rare one.
       *
       * ...AND IT IS A `merge-cmd` ROW (fix round 3). A composition confirmed by
       * git reads `merged` too, and a row that ran no merge command has no
       * invocation for a comment to ride on. Belt and braces over the structural
       * half: `commandGateEvents` is filled from `mergeCmdToolUseIds` alone,
       * which is empty on exactly those rows, so no input reaches this clause —
       * a mutation dropping it survives, and the corpus rebuild confirms it: 0
       * of 996 rows carry command evidence with `via !== "merge-cmd"`.
       */
      //
      // ...OR A COMPOSED ROW, since v19: the UI merge's statement rides on the
      // `pbcopy` that composed its message (skills `16b2888`), and a composed
      // row reads `merged` only through a confirmation, git or gh. The
      // structural half above is what keeps a merge-cmd row from reaching a
      // compose comment: `composeToolUseIds` is mapped only for composed rows.
      const commandGateCounts =
        (row.via === "merge-cmd" || row.via === "squash-composed") && (state === "merged" || state === "queued");
      /**
       * The channels of one association this row may be CREDITED with.
       *
       * ONE PREDICATE FOR BOTH QUESTIONS (fix round 2) — whether the gate
       * counts, and which channel to report it under. Round 1 asked the first
       * through `counts` and read the second off the RAW `channel`, so a `both`
       * association on a row whose command never merged counted (correctly, for
       * its prose half) and then reported `command` as well: meadow-console
       * #250's shape, and one of `gatedByCommand`'s 40.
       */
      const creditedChannels = (c?: GateChannel): ("command" | "prose")[] =>
        c === undefined
          ? []
          : c === "prose"
            ? ["prose"]
            : c === "command"
              ? commandGateCounts
                ? ["command"]
                : []
              : commandGateCounts
                ? ["command", "prose"]
                : ["prose"];
      /** Does this association state a gate this row may be CREDITED with? */
      const counts = (g?: AssociatedGate) => creditedChannels(g?.channel).length > 0;
      /** The closing gate covering this row, in whichever channel stated it. */
      const closingChannel = gatesFor["gate-closing"]?.channel ?? "prose";
      const campaignGate = gatesFor["gate-campaign"];
      const rs = reviewByRow.get(i) ?? [];
      const typedPick = typedFor.get(i);
      const modelRunPick = modelRunFor.get(i);
      // A declared run's distance is its nearest one before the merge; reach
      // puts each at or before the row's landing.
      const nearest = (pick: { deltaSec: number } | undefined, runs: LedgerReview[] | undefined) => {
        const ds = [
          ...(pick ? [pick.deltaSec] : []),
          ...(runs ?? []).map((r) => (msOf(r.timestamp) - msOf(row.ev.timestamp)) / 1000),
        ];
        return ds.length ? Math.round(Math.max(...ds)) : null;
      };
      const typedDeclared = typedBySession.get(sessionKey)?.get(i);
      const modelRunDeclared = skillBySession.get(sessionKey)?.get(i);
      const typedDelta = nearest(typedPick, typedDeclared);
      const modelRunDelta = nearest(modelRunPick, modelRunDeclared);
      // Every credit is labelled (fix round 1): the launches, the `/code-review`
      // runs placed by their arguments, and a clock pick of either pool.
      const placed: (ReviewPlacement | undefined)[] = [
        ...[...rs, ...(typedDeclared ?? []), ...(modelRunDeclared ?? [])].map((r) => r.placedBy),
        ...(typedPick ? ["clock" as const] : []),
        ...(modelRunPick ? ["clock" as const] : []),
      ];
      const review: ReviewState = {
        verdicts: rs.filter((r) => r.hasVerdict).length,
        launchedNoVerdict: rs.filter((r) => !r.hasVerdict).length,
        findings: rs.reduce((n, r) => n + (r.hasVerdict ? (r.findingsCount ?? 0) : 0), 0),
        verdictMissing: rs.filter((r) => r.hasVerdict && r.findingsCount === null).length,
        placedBy: placed.reduce<Partial<Record<ReviewPlacement, number>>>((m, how) => {
          if (how) m[how] = (m[how] ?? 0) + 1;
          return m;
        }, {}),
        empirical: rs.some((r) => r.hasVerdict && r.empirical),
        typed: typedDelta !== null,
        typedDeltaSec: typedDelta,
        modelRun: modelRunDelta !== null,
        modelRunDeltaSec: modelRunDelta,
      };
      const reviewed = review.verdicts > 0 || review.typed || review.modelRun;
      // A merge that never landed cannot be an unreviewed MERGE. The composed-
      // unconfirmed rows are still reported — as their own state — but they do
      // not inflate the alarm with PRs that may have been abandoned on purpose.
      // `merge-unconfirmed` is the same class for the same reason: the command
      // ran and no result says it landed, so the ledger does not know that
      // anything did.
      const landed = state === "merged";
      // A campaign gate that opens on the triviality line is the exemption
      // (v30): `campaign gate PR 4/4: review skipped: config-only; split check: …`.
      const exempt =
        counts(gatesFor["triviality"]) ||
        (counts(campaignGate) && CAMPAIGN_GATE_SKIP_RE.test(campaignGate!.quote));
      const unreviewed = landed && !reviewed && !exempt;
      // The review floor being STATED is what makes an unreviewed merge a
      // deliberate one rather than a silent one. The MANDATED COMPRESSED
      // campaign line counts: it states the mechanism inside itself, and keying
      // only on the long form scores every compliant campaign merge a violation.
      // A launch that produced no verdict never counts: its presence must not
      // suppress the alarm.
      const mode = campaignSessionMode;
      // The PR-per-session combined line — see `PipelineMerge.floorStatedBy`.
      //
      // ON `campaignDeclared`, NOT ON `mode`, and the difference is the whole
      // guard: `mode` now counts a closing gate as a campaign marker, so keying
      // this on it would let a closing gate prove the campaign that qualifies
      // that same closing gate to suppress the alarm. The third of the three
      // conditions this shape rests on — "an ad-hoc session's closing gate is
      // not the sanctioned combined line" — is exactly that circle, so the
      // campaign has to be declared by something else.
      // A session-level closing gate that rode on THIS row's command is subject
      // to the same rule as any other command gate: the invocation has to have
      // merged something. Through `creditedChannels` like every other gate (fix
      // round 2), so the two spellings of "may this channel count" cannot drift
      // apart.
      const closingChannelCounts = creditedChannels(closingChannel).length > 0;
      const closingCovers =
        (soleMergeOfSession && campaignDeclared && closingStated && closingChannelCounts) ||
        (closingNamed.has(i) && closingChannelCounts);
      // ...and the enumeration, which names its own mechanism per PR and so
      // needs no session shape at all. See `PipelineMerge.gatedBy`.
      const closingEnumeratedCovers = closingEnumerated.has(i) && closingChannelCounts;
      const floorStatedBy = exempt
        ? "skip"
        : counts(gatesFor["gate-review-floor"])
          ? "floor"
          : counts(campaignGate)
            ? "campaign"
            : closingCovers || closingEnumeratedCovers
              ? "closing"
              : null;
      // THE GATED VERDICT (R7-4). Three shapes, tried in the order they are
      // documented on `PipelineMerge.gatedBy`; `null` means no gate was stated
      // for this merge in any of them.
      const perMergeGate =
        counts(campaignGate) ||
        counts(gatesFor["gate-review-floor"]) ||
        counts(gatesFor["gate-split-check"]);
      const gatedBy: PipelineMerge["gatedBy"] = perMergeGate
        ? "gate"
        : closingCovers
          ? "closing-single"
          : closingEnumeratedCovers
            ? "closing-enumerated"
            : exempt
              ? "triviality"
              : null;
      // ...AND WHICH CHANNEL STATED IT (v13, round-10 R10-1). Read off the
      // gates the verdict above actually rests on, never off every gate in the
      // session: a merge whose own gate rode on its command sits in a session
      // whose other merges may have stated theirs in prose, and the two numbers
      // are reported side by side precisely so neither hides the other.
      //
      // ...AND THROUGH THE SAME CREDIT PREDICATE the verdict itself is read
      // through (fix round 2). Reading the raw `channel` here let a `both`
      // association on a row whose command never merged report `command` and
      // increment `gatedByCommand`, though the gate it was counted for was the
      // prose half alone.
      const channels = new Set<"command" | "prose">();
      const addChannel = (c?: GateChannel) => {
        for (const x of creditedChannels(c)) channels.add(x);
      };
      const noteChannel = (g?: AssociatedGate) => addChannel(g?.channel);
      if (perMergeGate) {
        noteChannel(campaignGate);
        noteChannel(gatesFor["gate-review-floor"]);
        noteChannel(gatesFor["gate-split-check"]);
      } else if (gatedBy === "closing-single" || gatedBy === "closing-enumerated") {
        addChannel(closingChannel);
      } else if (gatedBy === "triviality") {
        noteChannel(gatesFor["triviality"]);
      }
      const gateChannel: PipelineMerge["gateChannel"] =
        gatedBy === null
          ? null
          : channels.size > 1
            ? "both"
            : channels.has("command")
              ? "command"
              : "prose";
      const pm: PipelineMerge = {
        repo: row.repo,
        repoKeyUnresolved:
          parentOfKnownRepo(row.repo, e.project, knownCheckouts) ||
          slugKeyUnresolved(row.repo, repoAliases),
        prNumber: row.prNumber,
        sessionId,
        sessionTitle: (sessionId && sessionTitles?.get(sessionId)) || null,
        host: e.host,
        provider: e.provider ?? "claude",
        project: e.project,
        timestamp: e.timestamp,
        windowAt: (confirm?.mergedAt && isoOrNull(confirm.mergedAt)) || e.timestamp,
        via: row.via,
        state,
        confirm,
        mode,
        campaignIndex: campaignGate?.campaignIndex ?? null,
        gates: gatesFor,
        floorStatedBy,
        gated: gatedBy !== null,
        gatedBy,
        gateChannel,
        ciPaused,
        review,
        reviewed,
        unreviewed,
        silentUnreviewed: unreviewed && floorStatedBy === null,
        rebuildCheckMissing: false,
        rebuildUnmatched: false,
        indexInSession: i + 1,
      };
      out.push(pm);
      if (state !== "merged" && resolvedMsOf(row) !== null) unheld.add(pm);
    }
  }

  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  // WINDOWED BY `windowAt` (round-20 P4): a confirmed row by its merge time.
  const reported = windowed ? out.filter((m) => inWindow(m.windowAt)) : out;
  // THE SILENCES ARE COMPUTED OVER EVERYTHING LOADED and only then restricted
  // to the window, by the launch's time or the row's `windowAt` (review
  // findings 2 and 4). A row moved to a later window keeps evidence stated
  // before its compose, and a launch just before `until` sees a statement just
  // after it: the store loads every evidence session's verify, fix-loop and
  // launch rows whole (`SqliteStore.pipelineLedgerInput`), so a closed window
  // reports the open-ended run's silences restricted to it.
  const verifyLaunchRows = [...input.reviews, ...(input.verifyLaunches ?? [])];
  // Parsed once for the silences and the counts, over every loaded row (v43):
  // a pass a line before the window answered stays answered in the window.
  const verifyReading = readVerifyLines(input.verifyEvents ?? [], verifyLaunchRows, out);
  const silences = silenceFlags(
    out,
    verifyLaunchRows,
    input.verifyEvents ?? [],
    input.fixLoopEvents ?? [],
    verifyReading,
  ).filter((f) => inWindow(f.windowAt ?? f.timestamp));
  const flagged = (m: PipelineMerge, kind: SilenceFlag["kind"]) =>
    silences.some(
      (f) =>
        f.kind === kind &&
        f.sessionId === m.sessionId &&
        f.timestamp === m.timestamp &&
        f.target === (m.prNumber !== null ? `#${m.prNumber}` : ""),
    );
  for (const m of reported) {
    m.rebuildCheckMissing = flagged(m, "rebuild-check-missing");
    m.rebuildUnmatched = flagged(m, "rebuild-unmatched");
  }
  // The export's merges no session recorded (R13-3) — joined AFTER every
  // count above is taken from the ledgered rows, so no existing number moves.
  const unledgered = landedUnledgeredRows(
    input.exportedMerges ?? [],
    [...out.filter((m) => !unheld.has(m)), ...(input.ledgeredPrs ?? [])],
    canon,
    { sinceIso, untilIso, repoUrls, repoAliases, repoOf: exportRepoResolver(confirmIndex, canon, repoUrls) },
  );
  // `merges` stays the ledger's own count (fix round 1): the rows sit BESIDE
  // it, so `landed / merges` and every share over `merges` keep their series.
  // The re-check counts are the window's own.
  // The verify and fix-loop COUNTS are the window's own statements, as they
  // were when the store read only those (round-20 P4).
  const windowRechecks = (input.recheckEvents ?? []).filter((e) => inWindow(e.timestamp));
  const windowVerify = windowed ? (input.verifyEvents ?? []).filter((e) => inWindow(e.timestamp)) : (input.verifyEvents ?? []);
  const windowFixLoop = windowed ? (input.fixLoopEvents ?? []).filter((e) => inWindow(e.timestamp)) : (input.fixLoopEvents ?? []);
  // ...but the merges that split one verify or class-check key are every
  // LOADED row (fix round 1 batch 2, finding 3): a compose inside the window
  // whose merge lands after `until` still separates two statements in it.
  const compliance = complianceOf(reported, splitCompliance, windowVerify, windowFixLoop, silences, windowRechecks, out, verifyReading);
  compliance.landedUnledgered = unledgered.length;
  // ...and the review launches that reached no row, placed on those rows
  // (round-16 R16-2). The rows sit beside `merges`, so no count above moves.
  compliance.reviewLaunchesUncredited = placeOnUnledgered(
    reviewTrack,
    unledgered,
    input.exportedMerges ?? [],
    canon,
    sinceIso,
    untilIso,
  );
  return {
    merges: unledgered.length
      ? [...reported, ...unledgered].sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      : reported,
    campaigns: campaignCards(reported, gates, sessionTitles),
    compliance,
    windowSec: PIPELINE_ASSOC_WINDOW_SEC,
    afterPenalty: PIPELINE_AFTER_PENALTY,
    markersVersion: reportedMarkersFloor(input, reported),
    silences,
  };
}

/** `LedgerInput.markersVersionBySession` over the reported rows' sessions. */
function reportedMarkersFloor(input: LedgerInput, reported: readonly PipelineMerge[]): MarkersVersionSpread | null {
  const by = input.markersVersionBySession;
  // `current` comes from the store's spread: this module may not import
  // `pipeline-markers.ts`, which imports it.
  if (!by || !input.markersVersion) return input.markersVersion ?? null;
  const low = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
  let events: number | null = null;
  let runs: number | null = null;
  for (const id of new Set(reported.map((m) => m.sessionId))) {
    const f = id ? by.get(id) : undefined;
    if (!f) continue;
    events = low(events, f.events);
    runs = low(runs, f.runs);
  }
  return { events, runs, current: input.markersVersion.current };
}

/**
 * E11's margin for an APPROXIMATE merge time (round-20 P4, review finding c):
 * a committer date is −67 to +61 min off GitHub's `mergedAt` in a merge-queue
 * repo (measured), so it refuses only a merge more than two hours older than
 * the row. An exact GitHub time keeps the 60 s clock-skew margin. The
 * phantom it exists for (claude-usage #1, merged in July, against a November
 * command) is refused under either.
 */
export const E11_APPROX_MARGIN_MS = 2 * 3_600_000;

/**
 * E11 (round-20 P4): a confirmation whose merge landed before `firstMs` by
 * more than its margin — `NUMBERLESS_MERGE_REACH_AFTER_MS` (60 s) for
 * GitHub's time, `E11_APPROX_MARGIN_MS` for a committer date. `e11Refuses`
 * applies it, with `firstMs` from `e11Bases`. A confirmation with no merge
 * time is never refused: nothing says it is older.
 */
export function confirmOlderThanRow(
  c: Pick<LedgerConfirm, "mergedAt" | "mergedAtApprox"> | null | undefined,
  firstMs: number | null,
): boolean {
  const merged = c?.mergedAt ? Date.parse(c.mergedAt) : NaN;
  const margin = c?.mergedAtApprox ? E11_APPROX_MARGIN_MS : NUMBERLESS_MERGE_REACH_AFTER_MS;
  return firstMs !== null && !Number.isNaN(merged) && merged < firstMs - margin;
}

/** One merge event as E11 reads it: a `pipeline_merge_event` row. */
export interface E11Event {
  sessionId: string | null;
  prNumber: number | null;
  timestamp: string;
  kind: string;
  toolUseId: string | null;
  uuid: string;
  seq: number;
  hookRefused?: number | boolean;
  mergeOk?: number | boolean;
  mergeQueued?: number | boolean;
}

/** E11's evidence for one (session, PR number): every merge event of it, under any repo key. */
export interface E11Basis {
  /** The earliest event's time, ms: commands and compositions, refused or not. */
  firstMs: number;
  /** The `merge-cmd` blocks (tool_use_id, else uuid+seq). */
  cmds: Set<string>;
  /** Those of them a gate hook refused. */
  refused: Set<string>;
  /** Some event merged (`merge-ok`) or enqueued. */
  ran: boolean;
}

/**
 * E11's basis, built once per surface from the same events (round-20 P4, fix
 * round 3): keyed per (session, PR number), never per row, because the
 * ledger's `reconcileRepos` joins repo keys `/api/merges`' groups keep apart
 * (a cwd-keyed command and a `-R owner/repo` retry). A null session or PR
 * number has no basis, and E11 never applies to it.
 */
export function e11Bases(events: readonly E11Event[]): (sessionId: string | null, prNumber: number | null) => E11Basis | null {
  const by = new Map<string, E11Basis>();
  for (const e of events) {
    if (e.sessionId === null || e.prNumber === null) continue;
    const ms = Date.parse(e.timestamp);
    if (Number.isNaN(ms)) continue;
    const k = `${e.sessionId}\x1f${e.prNumber}`;
    let b = by.get(k);
    if (!b) by.set(k, (b = { firstMs: ms, cmds: new Set(), refused: new Set(), ran: false }));
    b.firstMs = Math.min(b.firstMs, ms);
    if (e.mergeOk || e.mergeQueued) b.ran = true;
    if (e.kind !== "merge-cmd") continue;
    const block = e.toolUseId ? `id\x1f${e.toolUseId}` : `uuid\x1f${e.uuid}\x1f${e.seq}`;
    b.cmds.add(block);
    if (e.hookRefused && e.toolUseId) b.refused.add(block);
  }
  return (sessionId, prNumber) =>
    sessionId === null || prNumber === null ? null : (by.get(`${sessionId}\x1f${prNumber}`) ?? null);
}

/**
 * E11, the one rule both surfaces apply (round-20 P4, fix round 3's class
 * check). The state table, per (session, PR number):
 * - no `merge-cmd` (compositions only): unchanged, never refused;
 * - some command not refused (ran: merged, enqueued, "already merged", any
 *   other failure, or id-less): unchanged — a command that ran disarms E11;
 * - a merge-ok or merge-queued event: unchanged;
 * - EVERY command refused by a gate hook, and the confirmation's merge older
 *   than the EARLIEST event (a composition, refused or not, included: one made
 *   before the merge explains a UI merge, D6) by more than the margin (60 s
 *   GitHub, 2 h a committer date): merge-unconfirmed. Older than the latest
 *   event only, or inside the margin: merged;
 * - no confirmation, or one with no merge time: unchanged.
 * Phantom: eaab8321's refused stub-gh `gh pr merge 1` vs claude-usage #1 (July).
 */
export function e11Refuses(basis: E11Basis | null, c: Pick<LedgerConfirm, "mergedAt" | "mergedAtApprox"> | null | undefined): boolean {
  return (
    !!basis &&
    basis.cmds.size > 0 &&
    basis.refused.size === basis.cmds.size &&
    !basis.ran &&
    confirmOlderThanRow(c, basis.firstMs)
  );
}

/**
 * The git confirmation for one merge, or null — the ledger's lookup.
 * `store.mergesForSessions` calls it only for a row with no confirmation under
 * its own key, so `/api/merges` shares the SUBJECT FALLBACK below and keeps its
 * own by-number answer under the row's own key (see that method).
 *
 * THE OWN KEY FIRST. The PR NUMBER alone is not enough, and the corpus says so
 * twice: a mimir wiki commit titled "muninn: source-drafter attempt ledger …
 * (#416)" confirmed mimir#416, and a 2026-03 commit confirmed a muninn#3 that a
 * 2026-07 session had never merged. `(#N)` is minted per repo and reused
 * forever, so the SUBJECT is the identity and the number is only the index.
 *
 * The subject is compared when the merge has one — always for a composition
 * (whose quote IS the composed subject line, and which is the only row a
 * confirmation can promote to "merged"), and for a merge command whenever its
 * `--subject` survived into the quote. A command whose `--subject` is a shell
 * substitution (`"$(head -1 msg)"`, `"$T"`) carries that literal text, which
 * never equals a git subject, so its own-key confirmation is refused: its own
 * `merge-ok` is the evidence that it landed, and a confirmation can only move it
 * from `merge-unconfirmed`, which is already excluded from the alarm.
 *
 * THEN THE SUBJECT FALLBACK (review-4 PR 6), for a merge keyed on a directory
 * that is not a repository: `cd …/aksje-trader-burnin && gh pr merge 92
 * --subject "…"` ran in a since-removed worktree of aksje-trader, so nothing is
 * ever scraped under its key. With NO confirmation under the row's own key, one
 * filed under another repo confirms it when all four hold:
 *
 *   1. the row carries a subject — a bare number is an index, not an identity;
 *   2. its key is not a repository (`buildConfirmIndex`): a row in a real repo
 *      nobody scraped stays unconfirmed rather than borrowing another repo's
 *      commit;
 *   3. its session recorded this PR number under ONE repo key (`soleRepoPrs`):
 *      a failed `gh pr merge` in a scratch directory beside a landed retry in
 *      the checkout is two keys, and the failed attempt stays unconfirmed
 *      instead of becoming a second landed merge;
 *   4. exactly ONE confirmation has the PR number and normalized subject — two
 *      repos with the same pair are two answers.
 *
 * IT CONFIRMS AND NEVER MOVES THE ROW. `repo` stays the recorded key, so review
 * association, gate enumeration, `repoKeyUnresolved` and the row key read what
 * they read before; PR #227 re-keyed the row instead, and each of them moved.
 */
export function confirmFor(
  index: ConfirmIndex,
  row: {
    repo: string;
    prNumber: number | null;
    subject: string | null;
    mergeOk?: boolean;
    mergeQueued?: boolean;
    queuedMs?: number | null;
    subjects?: string[];
  },
  soleRepo: boolean,
): LedgerConfirm | null {
  if (row.prNumber === null) return null;
  const own = index.byKey.get(`${row.repo}\x1f${row.prNumber}`);
  // A QUEUED row (v27) confirms on its own key only, with two guards: its
  // `confirmedAt` is no earlier than the enqueue — the stamp of the refresh
  // that last WROTE the row, not the merge time: the upsert rewrites it
  // whenever sha, subject or source changes (an identical re-read keeps it),
  // and a `remote-gh` row stamps the export's `listedAt` — so a confirmation
  // stamped before the command ran is another PR's (a number is reused
  // forever) — and it agrees
  // LOOSELY (`subjectsAgreeLoosely`) with a subject the row carries — a queue
  // lands the PR title, which a composition or `--subject` usually echoes. A
  // row with no subject is held by the date alone, and so is one whose only
  // subjects are not literal (`--subject "$(head -1 msg)"`, fix round 1).
  if (row.mergeQueued && !row.mergeOk) {
    if (!own) return null;
    if (row.queuedMs != null && Date.parse(own.confirmedAt) < row.queuedMs) return null;
    const subjects = (row.subjects ?? (row.subject ? [row.subject] : [])).filter((s) => !/[$`]/.test(s));
    return !subjects.length || subjects.some((s) => subjectsAgreeLoosely(own.subject, s)) ? own : null;
  }
  if (own) {
    // A `gh` confirmation answered for exactly one (repo, PR), and its subject
    // is the PR title, which a hand-edited squash subject need not match (v19).
    // What can be wrong is the row's KEY — a fallback, a stray `cd`, a view
    // hint — so EVERY row with a subject is held to a LOOSE match
    // (`subjectsAgreeLoosely`), keyed on the canonical (repo, PR) alone (v25,
    // #244). Fix round 2 waved through a key the command named
    // (`repoExplicit`), which accepted a wrong explicit key with another PR's sha.
    if (confirmIsPrTitle(own)) return prTitleAgrees(own, row.subject) ? own : null;
    // ANY subject the row carries (round-20 P4): a re-composition that fixed
    // the subject is the same row, and git holds the fixed one (meadow-api
    // #3626: composed `8420 Skill ut …`, re-composed `8420 G4P Skill ut …`).
    if (row.subject && normalizeSubject(own.subject) !== normalizeSubject(row.subject)) {
      const want = normalizeSubject(own.subject);
      if (!(row.subjects ?? []).some((s) => normalizeSubject(s) === want)) return null;
    }
    return own;
  }
  if (!row.subject || !soleRepo || !row.repo.startsWith("/") || index.repos.has(row.repo)) {
    return null;
  }
  return index.bySubject.get(`${row.prNumber}\x1f${normalizeSubject(row.subject)}`) ?? null;
}

/**
 * THE loose subject check on a `gh` row (#244 ruling C1): a confirmation whose
 * subject is a PR title answers a row with no subject, or one whose subject
 * agrees loosely with it. `confirmFor` and the session drill-down
 * (`mergesForSessions`) both read it. True for a git confirmation, which is
 * not a PR title and is not this check's to judge.
 */
export function prTitleAgrees(own: Pick<LedgerConfirm, "source" | "subject">, subject: string | null): boolean {
  return !confirmIsPrTitle(own) || !subject || subjectsAgreeLoosely(own.subject, subject);
}

/**
 * The Dice coefficient `subjectsAgreeLoosely` accepts at or above. Measured
 * 2026-10-06 (#244) on the EMPLOYER compositions since 2026-08-07: a composition
 * against its own PR's title scores 0.522–0.952 (8 of the 9 reworded ones;
 * skattehendelser #100 scores 0.222 because its merge kept the PR title, not
 * the `--subject`), and against the same number's squash subject in another
 * EMPLOYER repo at most 0.286 (105 pairs, mis-keyed compositions excluded). 0.37 is
 * the ruled midpoint of that gap.
 */
export const SUBJECT_DICE_MIN = 0.37;

/**
 * Two subjects that share enough of their words (Dice coefficient over
 * lower-cased letter/digit words, a trailing `(#N)` dropped, at least
 * `SUBJECT_DICE_MIN`) — the one subject test for a `gh` title and for a
 * cross-session absorb.
 */
export function subjectsAgreeLoosely(a: string, b: string): boolean {
  return subjectDice(a, b) >= SUBJECT_DICE_MIN;
}

/** `subjectsAgreeLoosely`'s score. The `(#N)` both subjects end in is dropped: it is the key, not the subject. */
export function subjectDice(a: string, b: string): number {
  const words = (s: string) =>
    new Set(s.replace(/\s*\(#\d+\)\s*$/, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return (2 * shared) / (x.size + y.size);
}

/** One landed PR `moveToLandedPr` may move a composition to, and when it landed. */
export interface LandedPr {
  confirm: LedgerConfirm;
  /**
   * When it landed: GitHub's `mergedAt`, from the export, for an exported
   * merge and for a `merge_confirm` row the export also lists (same canonical
   * repo and PR). Otherwise a `merge_confirm` row's `confirmedAt`, which is
   * only an UPPER bound (`upperBoundOnly`): a refresh sees a merge at or after
   * it, and rewrites `confirmed_at` whenever sha, subject or source change.
   */
  landedMs: number;
  upperBoundOnly: boolean;
}

/** The confirmations of `index.byKey`, each under the project its key names. */
function confirmsByProject(index: ConfirmIndex): (LedgerConfirm & { project: string })[] {
  return [...index.byKey].map(([key, c]) => ({ ...c, project: key.slice(0, key.lastIndexOf("\x1f")) }));
}

/**
 * An export slug to its repo key (fix round 1 batch 2): the aliases, the
 * checkout `repoUrls` names for it, else the one path whose `merge_confirm`
 * row holds the same PR with the same sha — one merge commit is one repo. A
 * slug still unresolved stays `canon(slug)`. Shared by `landedPrIndex`, which
 * files the merge under this key, and `landedUnledgeredRows`, which asks it
 * only whether a ledger row holds the merge: a row it reports keeps
 * `canon(slug)`, and `repoKeyUnresolved` is read on that slug.
 */
export function exportRepoResolver(
  index: ConfirmIndex,
  canon: (repo: string) => string,
  repoUrls?: Record<string, string>,
): (slug: string, prNumber: number, sha: string) => string {
  const urlKeys = slugsToUrlKeys(repoUrls);
  const pathsBySha = new Map<string, Set<string>>();
  for (const c of confirmsByProject(index)) {
    if (!c.project.startsWith("/")) continue;
    const k = `${c.prNumber}\x1f${c.sha}`;
    pathsBySha.set(k, (pathsBySha.get(k) ?? new Set()).add(c.project));
  }
  return (slug, prNumber, sha) => {
    const own = canon(slug);
    if (own.startsWith("/")) return own;
    const byUrl = (urlKeys.get(slug.toLowerCase()) ?? []).map(canon).find((k) => k.startsWith("/"));
    if (byUrl) return byUrl;
    const bySha = pathsBySha.get(`${prNumber}\x1f${sha}`);
    return bySha?.size === 1 ? [...bySha][0]! : own;
  };
}

/**
 * Every landed PR the ledger knows, by `PR\x1fnormalized subject`: the
 * confirmations (`ConfirmIndex.byKey`) and the pushed export's merges, each
 * under its canonical repo. `moveToLandedPr` reads it.
 *
 * ONE REPO IS ONE KEY across both sources (fix round 1 batch 2): every slug
 * resolves through `exportRepoResolver`. A slug still unresolved stays a
 * slug, and `moveToLandedPr` never moves to it.
 */
export function landedPrIndex(
  index: ConfirmIndex,
  exported: readonly LedgerExportedMerge[],
  canon: (repo: string) => string,
  repoUrls?: Record<string, string>,
): Map<string, LandedPr[]> {
  const out = new Map<string, LandedPr[]>();
  const confirms = confirmsByProject(index);
  const repoOf = exportRepoResolver(index, canon, repoUrls);
  const add = (confirm: LedgerConfirm, landedMs: number, upperBoundOnly: boolean) => {
    if (Number.isNaN(landedMs)) return;
    const k = `${confirm.prNumber}\x1f${normalizeSubject(confirm.subject)}`;
    const list = out.get(k) ?? [];
    list.push({ confirm, landedMs, upperBoundOnly });
    out.set(k, list);
  };
  const mergedAt = new Map<string, number>();
  for (const x of exported) {
    const project = repoOf(x.slug, x.prNumber, x.sha);
    const ms = Date.parse(x.mergedAt);
    if (!Number.isNaN(ms)) mergedAt.set(`${project}\x1f${x.prNumber}`, ms);
    const confirm: LedgerConfirm = {
      project,
      prNumber: x.prNumber,
      sha: x.sha,
      subject: x.subject,
      confirmedAt: x.listedAt,
      source: "remote-gh",
      mergedAt: x.mergedAt,
    };
    add(confirm, ms, false);
  }
  for (const c of confirms) {
    const project = c.project.startsWith("/") ? c.project : repoOf(c.project, c.prNumber, c.sha);
    const exact = mergedAt.get(`${project}\x1f${c.prNumber}`);
    add({ ...c, project }, exact ?? Date.parse(c.confirmedAt), exact === undefined);
  }
  return out;
}

/**
 * How far from a composition E5 looks for the PR that landed it: from 1 h
 * before the compose (a re-compose after a UI merge) to 24 h after (CI and a
 * merge queue). Measured 2026-10-20 on the mini snapshot: the four corpus
 * moves (skattehendelser #125, #126, #127; contribution-beregning #462)
 * landed 1 min 7 s, 9 min 1 s, 6 h 0 min 3 s and 1 min 52 s after their
 * compose.
 */
export const LANDED_MOVE_REACH_BEFORE_MS = 60 * 60_000;
export const LANDED_MOVE_REACH_AFTER_MS = 24 * 60 * 60_000;

/**
 * Ruling E5 (round 15): a composition whose repo FELL BACK to the session's
 * cwd (`repoExplicit` false) moves to the landed PR with the same number
 * whose subject equals the composed subject word for word
 * (`normalizeSubject`: whitespace and case only), in another repo, that
 * landed inside `LANDED_MOVE_REACH_*` of the compose, when exactly one repo
 * holds such a PR and that repo is a path key. A landing known only by a
 * `confirmedAt` (`upperBoundOnly`) never moves a row (fix round 2): that
 * stamp only bounds the landing from above, and a git-log scan stamps every
 * commit in its `--since` window, so it places the landing in no window. The
 * move is not stable in time: the export lists only its `--since` window (90
 * days by default, `defaultExportSince`), so once a refresh drops the PR at
 * most an `upperBoundOnly` confirmation is left, and a composition made more
 * than ~90 days before the last export, which a ledger window can still reach
 * (`parsePipelineSince` has no 90-day floor), no longer moves. Nor is it
 * stable in the sha: a re-confirmation that rewrites the sha can change which
 * repo `exportRepoResolver` joins a slug to, and with it the move. The
 * landed PR confirms the moved row (`landedBy`). The
 * caller asks only for a row its own key does not confirm. Measured: example-org
 * meadow-skattehendelser #125–#127, composed from opencode sessions standing
 * in meadow-api-claude, were keyed to meadow-api.
 *
 * A composition a `cd` or a workdir pointed AT THE CWD's own repo is not
 * `repoExplicit` either: the event stores the same key a fallback does
 * (`blockRepo` tells them apart by `repo !== project` only). It moves on the
 * same evidence; see docs/ingest.md for why that is accepted.
 */
export function moveToLandedPr(row: MergeRow, landed: Map<string, LandedPr[]>): MergeRow | null {
  if (row.via !== "squash-composed" || row.repoExplicit || row.mergeOk || row.prNumber === null || !row.subject) {
    return null;
  }
  const at = msOf(row.ev.timestamp);
  const hits = (landed.get(`${row.prNumber}\x1f${normalizeSubject(row.subject)}`) ?? []).filter(
    (l) =>
      !l.upperBoundOnly &&
      l.confirm.project !== row.repo &&
      l.landedMs >= at - LANDED_MOVE_REACH_BEFORE_MS &&
      l.landedMs <= at + LANDED_MOVE_REACH_AFTER_MS,
  );
  if (new Set(hits.map((l) => l.confirm.project)).size !== 1) return null;
  const c = hits[0]!.confirm;
  // Never to a slug no path resolves: no checkout key, `repoPaths` entry or
  // confirmation names that repo, so the move would trade the cwd key for one
  // the rest of the ledger does not file this repo's rows under.
  if (!c.project.startsWith("/")) return null;
  return { ...row, repo: c.project, key: `${c.project}\x1f${row.prNumber}`, landedBy: c };
}

/** What `confirmFor` reads — see `buildConfirmIndex`. */
export interface ConfirmIndex {
  /** `canon(project)\x1fPR` → the confirmation. */
  byKey: Map<string, LedgerConfirm>;
  /** `PR\x1fnormalized subject` → the one confirmation, or null when two repos hold it. */
  bySubject: Map<string, LedgerConfirm | null>;
  /** Canonical PATH keys that name a repository and never borrow a confirmation. */
  repos: Set<string>;
}

/**
 * `confirmFor`'s lookup, from the confirmations and the keys that are known
 * repositories. A key is a repository — rule 2 — when it is:
 *
 *   - an `owner/repo` coordinate (`confirmFor` tests this itself: not a path);
 *   - a key a confirmation is filed under: the refresher resolved it;
 *   - a `repoPaths` checkout, configured or derived (`aliases`' path values);
 *   - a `project` a merge event was recorded in (`projects`). Project
 *     attribution resolved it at ingest — to the nearest `.git` ancestor on the
 *     machine that ran the session, to a session's start directory for a remote
 *     tree — so it covers macpro's checkouts the mini cannot scrape and repos
 *     whose merges left the refresh window. A directory that is not a
 *     repository and was wrongly held here would keep the pre-fallback answer,
 *     unconfirmed. (A `/private/tmp` merge key is NOT held here — no merge
 *     event has that project; rule 3 holds those rows.)
 *
 * The store reads `projects` WHOLE, so rule 2 does not depend on which sessions
 * a route loaded.
 */
export function buildConfirmIndex(
  confirms: Iterable<LedgerConfirm>,
  canon: (repo: string) => string,
  projects: Iterable<string>,
  aliases?: ReadonlyMap<string, string>,
): ConfirmIndex {
  const byKey = new Map<string, LedgerConfirm>();
  const repos = new Set<string>();
  for (const c of confirms) {
    const repo = canon(c.project);
    byKey.set(`${repo}\x1f${c.prNumber}`, c);
    repos.add(repo);
  }
  // From `byKey`, not `confirms`: one entry per (canonical repo, PR), so a repo
  // scraped under two spellings is one candidate, not an ambiguity.
  const bySubject = new Map<string, LedgerConfirm | null>();
  for (const c of byKey.values()) {
    const k = `${c.prNumber}\x1f${normalizeSubject(c.subject)}`;
    bySubject.set(k, bySubject.has(k) ? null : c);
  }
  for (const p of aliases?.values() ?? []) if (p.startsWith("/")) repos.add(p);
  for (const p of projects) repos.add(canon(p));
  return { byKey, bySubject, repos };
}

/**
 * The `(session, PR)` pairs whose merge events name ONE canonical repo —
 * `confirmFor`'s rule 3, keyed by `solePrKey`. Counted over RAW events keyed
 * `canon(repo)`, which is how `store.mergesForSessions` keys its rows: a count
 * of the ledger's rows would see one row where `reconcileRepos` folded two keys,
 * and pass a pair the store refuses.
 */
export function soleRepoPrs(
  events: Iterable<{
    sessionId: string | null;
    kind: string;
    prNumber: number | null;
    repo: string | null;
  }>,
  canon: (repo: string) => string,
): Set<string> {
  const keys = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.prNumber === null || !e.repo) continue;
    if (e.kind !== "merge-cmd" && e.kind !== "squash-composed") continue;
    const k = solePrKey(e.sessionId, e.prNumber);
    const repos = keys.get(k);
    if (repos) repos.add(canon(e.repo));
    else keys.set(k, new Set([canon(e.repo)]));
  }
  const out = new Set<string>();
  for (const [k, repos] of keys) if (repos.size === 1) out.add(k);
  return out;
}

/** The key `soleRepoPrs` answers under. */
export const solePrKey = (sessionId: string | null, prNumber: number): string =>
  `${sessionId ?? ""}\x1f${prNumber}`;

/** One card per campaign session, newest first. */
function campaignCards(
  merges: PipelineMerge[],
  gates: LedgerEvent[],
  sessionTitles?: Map<string, string>,
): CampaignCard[] {
  const bySession = new Map<string, PipelineMerge[]>();
  for (const m of merges) {
    if (m.mode !== "campaign" || !m.sessionId) continue;
    const list = bySession.get(m.sessionId);
    if (list) list.push(m);
    else bySession.set(m.sessionId, [m]);
  }
  const closingBySession = new Set(
    gates.filter((g) => g.kind === "gate-closing").map((g) => g.sessionId ?? ""),
  );
  // The campaign's stated SIZE ("PR 3/6" -> 6) is only in the gate line's text;
  // the extractor stores the index in its own column and leaves the total in the
  // quote, so this is the one place it is re-read, and only from a gate quote.
  // `PR 3 of 6` is accepted alongside `PR 3/6`: the mandated form is the slash,
  // but the prose form appears in real lines and used to null the total silently.
  const totalBySession = new Map<string, number>();
  for (const g of gates) {
    if (g.kind !== "gate-campaign") continue;
    const m = CAMPAIGN_TOTAL_RE.exec(g.quote);
    if (m) totalBySession.set(g.sessionId ?? "", Number(m[1]));
  }
  const cards: CampaignCard[] = [];
  for (const [sessionId, rows] of bySession) {
    const sorted = [...rows].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    cards.push({
      sessionId,
      sessionTitle: sessionTitles?.get(sessionId) ?? null,
      project: sorted[0]!.project,
      startedAt: sorted[0]!.timestamp,
      endedAt: sorted.at(-1)!.timestamp,
      merges: sorted.length,
      campaignIndex: sorted.reduce<number | null>(
        (max, m) =>
          m.campaignIndex !== null && (max === null || m.campaignIndex > max)
            ? m.campaignIndex
            : max,
        null,
      ),
      campaignTotal: totalBySession.get(sessionId) ?? null,
      // THE SHARED PREDICATE, not a copy of it: this card and the window's
      // compliance tile answer the same question and drifted apart on `closing`
      // — see `reviewFloorStated`.
      reviewFloorStated: sorted.filter(reviewFloorStated).length,
      reviewFloorSkipped: sorted.filter((m) => m.floorStatedBy === "skip").length,
      splitCheckStated: sorted.filter((m) => m.gates["gate-split-check"]).length,
      reviewed: sorted.filter((m) => m.reviewed).length,
      silentUnreviewed: sorted.filter((m) => m.silentUnreviewed).length,
      findings: sorted.reduce((n, m) => n + m.review.findings, 0),
      verdictMissing: sorted.reduce((n, m) => n + m.review.verdictMissing, 0),
      closingGate: closingBySession.has(sessionId),
      // Wholly before the boundary — its LAST merge is still earlier than the
      // day the phrase was standardized. A campaign straddling the boundary is
      // scored normally: it had the rule for part of its run and the honest
      // reading of a missing line is then "not stated".
      preStandardPhrase: sorted.at(-1)!.timestamp < PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
      ciPaused: sorted.some((m) => m.ciPaused),
    });
  }
  return cards.sort((a, b) => b.endedAt.localeCompare(a.endedAt));
}

/**
 * The gate kinds the GATED VERDICT reads — `ASSOCIABLE_GATE_KINDS` minus
 * `ceremony-check`, which is a change-SIZE decision and says nothing about
 * review (see `PipelineMerge.gatedBy`, the canonical account of the four
 * shapes).
 *
 * Module-private and next to its one reader, because it exists to keep that
 * reader counting the same population the verdict does.
 */
const GATING_GATE_KINDS = [
  "gate-review-floor",
  "gate-split-check",
  "gate-campaign",
  "gate-closing",
  "triviality",
] as const satisfies readonly AssociableGateKind[];

/**
 * Does this row hold a gate stated in `want`, in any kind the VERDICT reads?
 *
 * OVER `GATING_GATE_KINDS`, NOT over every key of `gates` (fix round 4). Asked
 * over all of them it counted a `ceremony-check` — so a landed merge whose only
 * gate was "ceremony check: 11 lines of behavior, ~90 of prose" scored 1 in
 * `gatedByProse` against 0 in `gatedMerges`, a SECOND disagreement shape beside
 * the one documented on `PipelineCompliance.gatedByProse`. The two counts
 * measure a different question about the same population, not a different
 * population, so the kinds are the verdict's kinds and the declared
 * disagreement is exactly one shape.
 */
const hasChannel = (m: PipelineMerge, want: "command" | "prose"): boolean =>
  GATING_GATE_KINDS.some((k) => {
    const g = m.gates[k];
    return !!g && (g.channel === want || g.channel === "both");
  });

/**
 * The compliance counts.
 *
 * The split-check number is the only one that is not a per-merge sum: the rule
 * is "state it when the session lands its 2nd PR", so the denominator is
 * SESSIONS that reached a 2nd merge and the numerator is those that stated a
 * split check at or after it. Counting per merge would score a compliant
 * three-merge session at 2/3 forever.
 */
function complianceOf(
  merges: PipelineMerge[],
  splitCompliance: Map<string, { past2nd: boolean; stated: boolean }>,
  verifyEvents: LedgerVerifyEvent[],
  fixLoopEvents: LedgerFixLoopEvent[] = [],
  silences: readonly SilenceFlag[] = [],
  recheckEvents: readonly LedgerRecheckEvent[] = [],
  /** The rows whose merges split a verify or fix-loop key: every loaded row. */
  boundaries: readonly PipelineMerge[] = merges,
  /** Every loaded verify row, parsed (v43): `verifyEvents` is the window's part of it. */
  verifyReading?: VerifyReading,
): PipelineCompliance {
  // The verify numbers, deduplicated ONCE so all five are counted over the same
  // population — see `PipelineCompliance.verifyRounds`. A restated line is the
  // same statement, whether it restates a pass or a skip, so the dedup is
  // applied to both halves rather than to the one the recommendation named.
  // LAST-WINS, so the map is filled first and counted after: two statements
  // that agree in every keyed field are one statement said twice, and the
  // later one is the one that stands.
  const { statements: verifyStatements, rounds: byStatement } = dedupVerifyStatements(verifyEvents, boundaries, verifyReading);
  let verifyRounds = 0;
  let verifySkips = 0;
  let verifyWithDefectSlot = 0;
  let verifyDefectRounds = 0;
  let verifyInertFolded = 0;
  let verifyWithInjectedSlot = 0;
  let verifyInjectedRounds = 0;
  let verifyScoped = 0;
  let verifyWithItems = 0;
  const bucketsOf = (labels: readonly string[]) =>
    new Map(labels.map((bucket) => [bucket, { bucket, rounds: 0, injectedRounds: 0, items: 0, injected: 0 }]));
  const byBatch = bucketsOf(INJECTION_BATCH_BUCKETS);
  const byItems = bucketsOf(INJECTION_ITEM_BUCKETS);
  let verifyItemRounds = 0;
  let verifyItemsSum = 0;
  let verifyInjectedSum = 0;
  let verifyPageCorrectionRounds = 0;
  let verifyPageCorrectionItems = 0;
  let verifyPageCorrectionInjected = 0;
  for (const st of byStatement) {
    if (isScoped(st)) verifyScoped++;
    if (st.items !== null) verifyWithItems++;
    if (st.skip) {
      verifySkips++;
      continue;
    }
    verifyRounds++;
    if (st.pageCorrection) {
      verifyPageCorrectionRounds++;
      verifyPageCorrectionItems += st.items ?? 0;
      verifyPageCorrectionInjected += st.injected ?? 0;
    }
    if (st.defects === null) continue;
    verifyWithDefectSlot++;
    if (st.defects > 0) verifyDefectRounds++;
    // The fold, counted only where it happened: a statement that names inert
    // fixes and no D at all states no D, so nothing was folded into one.
    if (st.inertFixes !== null) verifyInertFolded++;
    if (st.injected === null) continue;
    verifyWithInjectedSlot++;
    if (st.injected > 0) verifyInjectedRounds++;
    // E2: a round that states no K has no per-item share (`0 items` neither).
    if (st.items === null || st.items === 0 || st.pageCorrection) continue;
    verifyItemRounds++;
    verifyItemsSum += st.items;
    verifyInjectedSum += st.injected;
    for (const b of [byBatch.get(batchBucket(st.batch))!, byItems.get(itemsBucket(st.items))!]) {
      b.rounds++;
      if (st.injected > 0) b.injectedRounds++;
      b.items += st.items;
      b.injected += st.injected;
    }
  }
  const rechecked = dedupRecheckStatements(recheckEvents);
  // Only sessions that put a merge in the REPORTED window are scored; the map
  // itself is built from each session's whole history, so a session that reached
  // its 2nd PR before the window still counts as having reached it.
  const reportedSessions = new Set(merges.map((m) => m.sessionId).filter((s): s is string => !!s));
  let sessionsPast2ndPR = 0;
  let sessionsWithSplitCheck = 0;
  for (const sid of reportedSessions) {
    const s = splitCompliance.get(sid);
    if (!s?.past2nd) continue;
    sessionsPast2ndPR++;
    if (s.stated) sessionsWithSplitCheck++;
  }
  // The review numbers are counted over merges that LANDED, numerator and
  // denominator alike. A floor stated for a composition that was never confirmed
  // is not a compliance fact about a merge, and counting it produced a review
  // floor "stated on 2 of 1 landed merges" — 200%.
  const landedRows = merges.filter((m) => m.state === "merged");
  return {
    merges: merges.length,
    landed: landedRows.length,
    merged: landedRows.length,
    mergeUnconfirmed: merges.filter((m) => m.state === "merge-unconfirmed").length,
    mergeQueued: merges.filter((m) => m.state === "queued").length,
    composedUnconfirmed: merges.filter((m) => m.state === "composed-unconfirmed").length,
    landedUnledgered: merges.filter((m) => m.state === "landed-unledgered").length,
    // The floor STATED, in each of the forms that states a mechanism rather than
    // an exemption — `closing` among them since R7-4, for the reason on
    // `PipelineMerge.floorStatedBy`. `skip` is counted separately below because
    // it is the floor's exemption, not the floor being met. THE SAME PREDICATE
    // the campaign cards count with; see `reviewFloorStated`.
    reviewFloorStated: landedRows.filter(reviewFloorStated).length,
    reviewFloorSkipped: landedRows.filter((m) => m.floorStatedBy === "skip").length,
    splitCheckStated: merges.filter((m) => m.gates["gate-split-check"]).length,
    reviewed: landedRows.filter((m) => m.reviewed).length,
    unreviewed: merges.filter((m) => m.unreviewed).length,
    silentUnreviewed: merges.filter((m) => m.silentUnreviewed).length,
    sessionsPast2ndPR,
    sessionsWithSplitCheck,
    // Over LANDED merges, like every other review-side number here: a
    // composition nobody confirmed is not a campaign merge that skipped its gate
    // line, it is a merge the ledger cannot say happened.
    campaignLanded: landedRows.filter((m) => m.mode === "campaign").length,
    campaignGateStated: landedRows.filter(
      (m) => m.mode === "campaign" && !!m.gates["gate-campaign"],
    ).length,
    gatedMerges: landedRows.filter((m) => m.gated).length,
    // THE TWO CHANNEL SHARES ARE READ OFF THE FACTS, not off `gateChannel` (fix
    // round 3). `gateChannel` reports the channel of the gates this row's
    // VERDICT rests on, which is null the moment the verdict is null; these two
    // count the CHANNEL'S ADOPTION over landed merges, which is the number the
    // round-10 audit is asking for. They differ only where a landed row states a
    // gate that gates nothing — a closing gate in a session that merged twice —
    // and `docs/api.md` says so.
    // A composed row's compose-command gate counts too (v19): it is the UI
    // merge's statement, credited only once the row is confirmed merged.
    gatedByCommand: landedRows.filter((m) => hasChannel(m, "command")).length,
    gatedByProse: landedRows.filter((m) => hasChannel(m, "prose")).length,
    verifyStatements,
    verifyRounds,
    verifySkips,
    verifyWithDefectSlot,
    verifyDefectRounds,
    verifyInertFolded,
    verifyWithInjectedSlot,
    verifyInjectedRounds,
    verifyItemRounds,
    verifyItemsSum,
    verifyInjectedSum,
    verifyPageCorrectionRounds,
    verifyPageCorrectionItems,
    verifyPageCorrectionInjected,
    verifyByBatch: [...byBatch.values()],
    verifyByItems: [...byItems.values()],
    classChecks: countFixLoopDecisions(fixLoopEvents, "class-check", boundaries),
    rebuildChecks: countFixLoopDecisions(fixLoopEvents, "rebuild-check", boundaries),
    verifyScoped,
    verifyWithItems,
    verifyUnstated: silences.filter((f) => f.kind === "verify-unstated").length,
    rebuildCheckMissing: silences.filter((f) => f.kind === "rebuild-check-missing").length,
    verifyUnmatched: silences.filter((f) => f.kind === "verify-unmatched").length,
    rebuildUnmatched: silences.filter((f) => f.kind === "rebuild-unmatched").length,
    recheckStatements: rechecked.statements,
    rechecks: rechecked.rechecks.length,
  };
}

/**
 * The fix loop's DECISIONS, one per (session, decision), counted over the
 * window (fix round 1). A row is a STATEMENT; a session restates a decision in
 * other words (a recap bullet, a campaign gate line carrying it), and each of
 * those was a second count while the fold was verbatim.
 *
 * - A rebuild check is one decision per (session, PR or slice, round, D, S): `PR 2
 *   (#616) has 7 decisions, 0 slice-changing` and `PR 2 — 7 decisions, 0
 *   slice-changing` twenty minutes later are one, and 44bbc15f's three PR 6
 *   lines (3/0, 3/1 rebuilding, 5/0 after the rebuild) are three.
 * - A class check is one decision per (session, scope, round, surface): two
 *   lines on two strong scopes (`muninn #702`, `P3`; fix round 1 batch 3) are
 *   two decisions whatever their surfaces, keyed by `verifyRoundScopes` (`p3`
 *   is `P3`; fix round 2 batch 3). An unscoped line folds into a scoped check
 *   of its round and surface in either order, else into an earlier unscoped
 *   one, so {unscoped, P3, P4} counts 2 in every order. Otherwise two lines
 *   naming the same round fold when one surface's content words contain the
 *   other's (`the mark-span safety guard` / `the mark-span guard`), and no
 *   merge of the session lies between them. Sharing a word is not enough (fix
 *   round 2): `the rail row layout` and `the rail filter` are two surfaces. A
 *   line naming NO surface (`this surface`, or none at all) has the empty set,
 *   which every surface contains, so it folds into the round's earlier check
 *   either way round — a restatement, not a second class.
 *
 * A stored quote the parser cannot read (cut at 512 bytes before its decision,
 * written by an older extractor) keys on its own text, the pre-round fold.
 */
export function countFixLoopDecisions(
  events: readonly LedgerFixLoopEvent[],
  kind: LedgerFixLoopEvent["kind"],
  merges: readonly Pick<PipelineMerge, "sessionId" | "timestamp" | "state">[] = [],
): number {
  const landed = new Map<string, string[]>();
  for (const m of merges) {
    if (!m.sessionId || m.state === "merge-unconfirmed") continue;
    landed.set(m.sessionId, [...(landed.get(m.sessionId) ?? []), m.timestamp]);
  }
  const mergedBetween = (sid: string, a?: string | null, b?: string | null) =>
    !!a && !!b && (landed.get(sid) ?? []).some((t) => t > (a < b ? a : b) && t < (a < b ? b : a));
  const keys = new Set<string>();
  const aliases = new Map<string, string>();
  type Class = { sid: string; round: number; scope: string; surface: string[]; at?: string | null };
  const ofKind = events.filter((e) => e.kind === kind);
  const parsed = ofKind.map((e) => parseFixLoopStatement(kind, e.quote));
  // The verify dedup's own key (fix round 2 batch 3): `p3` is `P3`, `muninn#702`
  // is `Muninn #702`, and a bare `#702` is the session's one `<repo> #702`.
  const scopeOf = verifyRoundScopes(ofKind, parsed.map((st) => [{ scope: st?.scope ?? null }]));
  const sameClass = (c: Class, sid: string, st: FixLoopStatement, at?: string | null) =>
    c.sid === sid &&
    c.round === st.round &&
    (c.surface.every((w) => st.surface.includes(w)) || st.surface.every((w) => c.surface.includes(w))) &&
    !mergedBetween(sid, c.at, at);
  const scoped: Class[] = [];
  const unscoped: { sid: string; st: FixLoopStatement; at?: string | null }[] = [];
  let count = 0;
  ofKind.forEach((e, i) => {
    const sid = e.sessionId ?? "";
    const st = parsed[i];
    if (st && kind === "class-check" && st.round !== null) {
      const scope = scopeOf(sid, { scope: st.scope });
      if (!scope) return void unscoped.push({ sid, st, at: e.timestamp });
      if (scoped.some((c) => c.scope === scope && sameClass(c, sid, st, e.timestamp))) return;
      scoped.push({ sid, round: st.round, scope, surface: st.surface, at: e.timestamp });
      count++;
      return;
    }
    // `PR 2 (#616)` names the PR for its campaign index (fix round 1), so a
    // later `PR 2` of the session is #616 too.
    let target = st?.target ?? "";
    if (st && target.startsWith("#")) {
      const idx = REBUILD_INDEX_RE.exec(normalizeFixLoopText(e.quote));
      if (idx && `#${idx[1]}` !== target) aliases.set(`${sid}\x1f#${idx[1]}`, target);
      target = aliases.get(`${sid}\x1f${target}`) ?? target;
    }
    const key = st
      ? `${sid}\x1f${target}\x1f${st.round ?? ""}\x1f${st.decisions}\x1f${st.sliceChanging}`
      : `${sid}\x1f${e.quote.replace(/\s+/g, " ").trim().toLowerCase()}`;
    if (keys.has(key)) return;
    keys.add(key);
    count++;
  });
  // AN UNSCOPED CHECK folds into a scoped check of its round and surface,
  // before or after it, and otherwise into an earlier unscoped one: it is read
  // after every scoped line, so the count is the same in every order.
  const loose: Class[] = [];
  for (const { sid, st, at } of unscoped) {
    if (scoped.some((c) => sameClass(c, sid, st, at)) || loose.some((c) => sameClass(c, sid, st, at))) continue;
    loose.push({ sid, round: st.round!, scope: "", surface: st.surface, at });
    count++;
  }
  return count;
}

/**
 * WHAT A FIX LOOP LEFT UNSAID (v24, round-13 R13-5), one flag per silence —
 * and, since v30 (issue #251), one `*-unmatched` entry where the evidence
 * cannot be paired without a guess.
 *
 * STRONG TO STRONG ONLY (v30). A launch is strong when its `Review target:`
 * names a PR or a branch; a statement when its scope is strong
 * (`strongVerifyScope`). Only a strong pair is compared. A weak or unscoped
 * statement, or a targetless launch, is reported `unmatched`, never read as
 * one PR's evidence: fix rounds 1–2 of v24 re-fit heuristics for that pairing
 * (`single`, the targetless launch path) and each fit misread a case.
 *
 * - `verify-unstated`: a verify-brief launch on or after
 *   `VERIFY_UNSTATED_SINCE` (its brief opens with `VERIFY_LAUNCH_OPEN_RE`
 *   after its `Review target:` lines) with no statement in its session from
 *   the launch on that it reads and no later launch of the session on the
 *   same target reads too (a line goes to the latest launch before it that
 *   reads it). A statement answers when
 *   the pair is strong and its scope names the launch's PR number, branch,
 *   `<repo>@<sha>` (the branch target's repo and ref) or a slice the brief's
 *   opening names. When
 *   no statement answers but a weak or targetless pair stands in that span,
 *   the launch is `verify-unmatched` instead.
 *   Launches whose briefs state one target, one round and one batch (or no
 *   batch) within `VERIFY_FANOUT_MS` of the group's first, before any of the
 *   group handed back, are one verify fanned out, at the first launch's time
 *   and opening; every other launch is its own (v34). A batched launch reads a
 *   line of its round and batch; a batchless one any line of its round or of no
 *   stated round. One statement answers one launch: the latest unanswered one
 *   before it on the target that reads and pairs it and whose brief states the
 *   line's batch, else the
 *   latest unanswered one that reads and pairs it; a line restating an
 *   earlier one (`verifyRoundScopes`' key) makes that choice among the
 *   unanswered launches after the earlier line, and answers the launch that
 *   line answered when none came after it. A separate line
 *   (`separateVerifyLines`, v43) restates nothing.
 * - `rebuild-check-missing`: a merge on or after `REBUILD_MISSING_SINCE`
 *   carrying a campaign gate, for a PR with a fix round in its session — a
 *   verify launch whose target names its PR, or a statement whose strong
 *   scope names its PR, `P<index>`, the plan number its gate states as
 *   `plan PR N`, or the `PR K` its gate writes beside its own number
 *   (`#589 (PR 4)`) — with no rebuild-check row earlier in its session that
 *   names one of those (`#N`, `PR N`, `P N`), or that names no mappable target
 *   and follows the session's previous campaign merge. `rebuild-unmatched`
 *   instead when such a merge has, since that previous merge, a rebuild check
 *   naming a slice number (`PR K`, `P K`; a `#N` or PR URL is another PR's)
 *   no campaign merge of the session answers to; and for a
 *   merge with no rebuild check and no fix-round evidence but a targetless or
 *   branch-target launch, or a weak, unscoped or unmappable statement (branch,
 *   `<repo>@<sha>`, a slice that is not `P<n>`), since that previous merge.
 *   A launch or statement naming another PR or slice is neither.
 *
 * Reads only the rows it is handed: a rebuild check stated before the window
 * opened reads as missing for a merge just inside it.
 */
export function silenceFlags(
  merges: readonly (Pick<PipelineMerge, "sessionId" | "timestamp" | "prNumber" | "campaignIndex" | "gates"> & {
    windowAt?: string;
  })[],
  reviews: readonly VerifyLaunchRow[],
  verifyEvents: readonly LedgerVerifyEvent[],
  fixLoopEvents: readonly LedgerFixLoopEvent[],
  /**
   * `verifyEvents` and `reviews` as read; the ledger passes the one its dedup
   * reads (v43). Its maps are keyed by the event OBJECTS, so a reading made from
   * copies of `verifyEvents` does not fit.
   */
  reading: VerifyReading = readVerifyLines(verifyEvents, reviews, merges),
): SilenceFlag[] {
  const out: SilenceFlag[] = [];
  const raw = reading.launches.filter((l) => l.templated);
  const launches = verifyPassesOf(raw).map((p) => p.launch);
  const parsedVerify = verifyEvents.map((v) => reading.parsed.get(v)!);
  // The dedup's own scope key (fix round 2 batch 1): `#700` restates `muninn #700`.
  const scopeOf = verifyRoundScopes(verifyEvents, parsedVerify);
  const statements = verifyEvents
    .map((v, i) => ({ v, sts: parsedVerify[i]! }))
    .filter(({ v }) => !!v.timestamp)
    .sort((a, b) => a.v.timestamp!.localeCompare(b.v.timestamp!));
  // ONE LINE ANSWERS ONE LAUNCH (v34). Per target, a statement answers the
  // latest unanswered launch before it whose brief states its batch, else the
  // latest launch before it that reads it, pairs it strongly and no earlier
  // statement answered; a restatement (same scope key, round and batch, and a
  // tally `restatesVerifyTally` reads as restated) answers the launch it
  // answered before, unless an unanswered launch came after that first
  // statement (a re-run): then the same choice runs over those re-runs only. A
  // separate line (v43) restates nothing and answers a launch of its own.
  // A statement no launch pairs goes to the latest launch on the target that
  // reads it, as before.
  const pairs = new Map<VerifyLaunch, ("match" | "other" | "unmatched")[]>();
  const answered = new Set<VerifyLaunch>();
  const restated = new Map<string, { to: VerifyLaunch; at: string; tally: VerifyTally }[]>();
  const note = (l: VerifyLaunch, p: "match" | "other" | "unmatched") => pairs.set(l, [...(pairs.get(l) ?? []), p]);
  for (const { v, sts } of statements) {
    for (const [k, st] of sts.entries()) {
      const readers = launches.filter((l) => l.sid === v.sessionId && l.at <= v.timestamp! && verifyLaunchReads(l, st));
      for (const target of new Set(readers.map((l) => l.target))) {
        const onTarget = readers.filter((l) => l.target === target);
        const matches = onTarget.filter((l) => verifyPairing(l, st) === "match");
        if (!matches.length) {
          const last = onTarget[onTarget.length - 1]!;
          note(last, verifyPairing(last, st));
          continue;
        }
        // The dedup's own restatement test (`restatesVerifyTally`), over the
        // slots each answered line has kept (fix round 1 batch 4).
        const id = [v.sessionId, target, scopeOf(v.sessionId, st), st.round, st.batch].join("\x1f");
        const answers = restated.get(id) ?? [];
        const prior = reading.separate.get(v)?.has(k) ? undefined : answers.findLast((a) => restatesVerifyTally(a.tally, st));
        // THE RE-RUN RULE FIRST (fix round 2 batch 1): a restatement looks only
        // at launches after the line it restates; the batch preference then
        // chooses among those, so an older launch stating the batch cannot
        // take a restatement from a later re-run.
        const open = matches.filter((l) => !answered.has(l) && (!prior || l.at > prior.at));
        const fresh = open.findLast((l) => verifyLaunchStatesBatch(l, st)) ?? open[open.length - 1];
        const to = fresh ?? prior?.to ?? matches[matches.length - 1]!;
        answered.add(to);
        if (!prior) restated.set(id, [...answers, { to, at: v.timestamp!, tally: verifyTallyOf(st) }]);
        else {
          prior.tally = keepVerifyTally(prior.tally, st);
          if (to !== prior.to) Object.assign(prior, { to, at: v.timestamp! });
        }
        note(to, "match");
      }
    }
  }
  for (const l of launches) {
    if (l.at < VERIFY_UNSTATED_SINCE) continue;
    const got = pairs.get(l) ?? [];
    if (got.includes("match")) continue;
    out.push({
      kind: got.includes("unmatched") ? "verify-unmatched" : "verify-unstated",
      sessionId: l.sid,
      timestamp: l.at,
      target: l.target,
    });
  }
  const campaign = merges
    .filter((m) => !!m.gates["gate-campaign"])
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  // What a merge answers to: its PR, its campaign index, the plan number its
  // own gate states (`(plan PR 6, muninn half)`, v30), and the `PR K` its gate
  // writes beside its own number (`#589 (PR 4)`, `PR 4 (#589)`, fix round 1)
  // — literal only, never inferred from the ordinal.
  // A slice is a number or, from the plan parenthetical, an opaque token
  // (`2a`, fix round 1 batch 2).
  const slicesOf = (m: (typeof campaign)[number]): string[] => {
    const gate = m.gates["gate-campaign"]?.quote ?? "";
    const plan = PLAN_PR_RE.exec(gate);
    const own = m.prNumber === null ? null : gateOwnPrIndex(gate, m.prNumber);
    return [m.campaignIndex, plan ? plan[1]!.toLowerCase() : null, own]
      .filter((n): n is number | string => n !== null)
      .map(String);
  };
  // A rebuild check names the PR, or a slice number as `PR N` (read `#N`) or
  // `P N`; a token as `PR 2a` (`slice:pr2a`) or `P2a`.
  const namesOf = (m: (typeof campaign)[number]): Set<string> => {
    const names = new Set<string>(m.prNumber !== null ? [`#${m.prNumber}`] : []);
    for (const n of slicesOf(m)) names.add(/^\d+$/.test(n) ? `#${n}` : `slice:pr${n}`).add(`slice:p${n}`);
    return names;
  };
  const rebuilds = fixLoopEvents
    .filter((e) => e.kind === "rebuild-check" && !!e.timestamp)
    .map((e) => {
      const t = parseFixLoopStatement("rebuild-check", e.quote)?.target ?? null;
      const target = t && (t.startsWith("#") || /^slice:pr?\d/.test(t)) ? t : null;
      // `#41`, a PR URL or a bare `PR 626` is a PR by number: literally
      // another PR's check. A bare number under 100 stays a slice: slices are
      // plan positions, and the corpus's bare PR numbers are all three-digit.
      const pr =
        target?.startsWith("#") &&
        (Number(target.slice(1)) >= 100 || new RegExp(String.raw`(?:#|/pull/)${target.slice(1)}(?!\d)`).test(e.quote));
      return { sid: e.sessionId, at: e.timestamp!, target, pr };
    });
  for (const [i, m] of campaign.entries()) {
    if (m.timestamp < REBUILD_MISSING_SINCE) continue;
    const prev = campaign.slice(0, i).reverse().find((p) => p.sessionId === m.sessionId);
    const since = (at: string) => !prev || at > prev.timestamp;
    const inWindow = (at: string | null | undefined): at is string => !!at && at < m.timestamp && since(at);
    const slices = slicesOf(m);
    // A statement's strong key: this PR's, another PR's or slice's, or
    // unmappable (a branch, `<repo>@<sha>`, a slice that is not `P<n>`).
    const keyOf = (key: string): "own" | "other" | "unmatched" => {
      const parts = key.split(",");
      const own = parts.some((part) => {
        const pr = /#(\d+)$/.exec(part);
        if (pr) return m.prNumber !== null && Number(pr[1]) === m.prNumber;
        return slices.some((n) => part === `slice:p${n}`);
      });
      if (own) return "own";
      return parts.every((part) => /#\d+$/.test(part) || /^slice:p\d/.test(part)) ? "other" : "unmatched";
    };
    // A merge with a rebuild check naming it, or an unnamed one since the
    // previous campaign merge, is answered whatever its evidence.
    const names = namesOf(m);
    const session = rebuilds.filter((r) => r.sid === m.sessionId && r.at < m.timestamp);
    if (session.some((r) => (r.target ? names.has(r.target) : since(r.at)))) continue;
    // A check since the previous campaign merge naming a slice number (`PR 3`,
    // `P3`) no campaign merge of the session answers to is a check no literal
    // evidence places: `rebuild-unmatched`, never this merge's or silence.
    const stray = session.some(
      (r) =>
        r.target !== null &&
        !r.pr &&
        inWindow(r.at) &&
        !campaign.some((o) => o.sessionId === m.sessionId && namesOf(o).has(r.target!)),
    );
    // THE PR HAD A FIX ROUND: a launch on it, or a statement naming it.
    const fixRound =
      raw.some((l) => l.sid === m.sessionId && l.at < m.timestamp && m.prNumber !== null && l.prs.has(m.prNumber)) ||
      statements.some(
        ({ v, sts }) =>
          v.sessionId === m.sessionId &&
          !!v.timestamp &&
          v.timestamp < m.timestamp &&
          sts.some((st) => {
            const key = strongVerifyScope(st.scope);
            return !!key && keyOf(key) === "own";
          }),
      );
    // ...or evidence no strong pair can place: reported, never guessed.
    const unmatched =
      !fixRound &&
      (raw.some((l) => l.sid === m.sessionId && inWindow(l.at) && !l.prs.size) ||
        statements.some(
          ({ v, sts }) =>
            v.sessionId === m.sessionId &&
            inWindow(v.timestamp) &&
            sts.some((st) => {
              const key = strongVerifyScope(st.scope);
              return !key || keyOf(key) === "unmatched";
            }),
        ));
    if (fixRound || unmatched)
      out.push({
        kind: fixRound && !stray ? "rebuild-check-missing" : "rebuild-unmatched",
        sessionId: m.sessionId,
        timestamp: m.timestamp,
        ...(m.windowAt && m.windowAt !== m.timestamp ? { windowAt: m.windowAt } : {}),
        target: m.prNumber !== null ? `#${m.prNumber}` : "",
      });
  }
  return out;
}

/**
 * `#589 (PR 4)` or `PR 4 (#589)` in a merge's own gate: K, when the number
 * beside it is the merge's (fix round 1). `(PR #588)` is a PR, not K (fix
 * round 1 batch 2).
 */
function gateOwnPrIndex(gate: string, pr: number): number | null {
  const k =
    new RegExp(String.raw`#${pr}(?!\d)[ \t]*\([ \t]*PR[ \t]?(\d{1,3})\b`, "i").exec(gate) ??
    new RegExp(String.raw`\bPR[ \t]?(\d{1,3})[ \t]*\([ \t]*#${pr}(?!\d)`, "i").exec(gate);
  return k ? Number(k[1]) : null;
}

/**
 * The plan's number for this merge (v30): only in the gate's own head
 * parenthetical, `campaign gate PR 4/4 (plan PR 6, …)` — never a `plan PR K`
 * in its split check, closing enumeration or prose (fix round 1 batch 2). K
 * may carry a letter (`2a`), an opaque token.
 */
const PLAN_PR_RE =
  /\bcampaign[ \t]+gate[ \t]+PR[ \t]*\d+[ \t]*\/[ \t]*\d+[ \t]*\([ \t]*plan[ \t]+PR[ \t]?#?(\d{1,3}[a-z]?)(?![\wæøå])/i;

/** The Review target rule's skills commit 16b2888, as it landed: verify launches read from here on. */
const VERIFY_UNSTATED_SINCE = "2026-10-02T20:23:23.000Z";
/** The rebuild-check rule's skills commit f1379d8, as it landed: campaign merges read from here on. */
const REBUILD_MISSING_SINCE = "2026-09-03T11:10:25.000Z";
/** Verify launches on one target this close are one verify fanned out to several finders. */
const VERIFY_FANOUT_MS = 120_000;

/** One fix-loop decision as a line states it — see `parseFixLoopStatement`. */
export interface FixLoopStatement {
  kind: LedgerFixLoopEvent["kind"];
  /** What was decided. */
  decision: "enumerate" | "defer" | "rebuild" | "patch";
  /** The round it names: a class check's always, a rebuild check's when it is stated before one (`(fix round 1)`). */
  round: number | null;
  /** Class check: the surface's content words, lowercased. */
  surface: string[];
  /** Rebuild check: the PR (`#626`) or slice (`slice:prb`) it names. */
  target: string | null;
  /** Rebuild check: D, the decisions the PR declares. */
  decisions: number | null;
  /** Rebuild check: S, how many of them change the slice. */
  sliceChanging: number | null;
  /** Class check: the scope before its round (`muninn #702`, `P3`), whitespace collapsed; null when none. */
  scope: string | null;
}

/**
 * THE TWO FIX-LOOP DECISIONS AS STATEMENTS (v21, fix round 1) — the extractor
 * mints a `class-check` / `rebuild-check` row only for a line this returns a
 * statement for, and the ledger keys its count on what it returns.
 *
 * The phrase alone minted every line that MENTIONS the rule: the pasted global
 * bullet (`**Class check at round 3:** … enumerate the state space or defer to
 * follow-up`), negations (`No class check needed: only round 2.`), narration
 * (`Class check was stated at round 3`, `class check held`), promises (`round 2
 * — if round 3 … I'll enumerate`) and intent (`Rebuild check first: reading its
 * Decisions section.`). A statement carries the decision the mandate asks for:
 *
 * - CLASS CHECK: the round, opening the clause (`class check: round 3`,
 *   `class check (runde 3 …)`, `class check: a third round`), and the decision
 *   as a done or ongoing verb in `DECISION_SLOT` right after the round and its
 *   surface — `enumerating`/`enumerated`, `deferring`/`deferred`, Norwegian
 *   `enumererer`/`enumererte`/`enumerert`, `utsetter`/`utsatte`/`utsatt`. The
 *   bare `enumerate`/`defer` is the rule's own wording and a promise's, and a
 *   noun (`no enumeration needed`) or a verb later in the line (`— not
 *   enumerating yet`) is not the decision (fix round 2).
 * - REBUILD CHECK: D (`6 decisions`), S (`0 slice-changing`, `S = 0`, `0 of
 *   them slice-changing`) and the decision in the slot after the counts
 *   (`— patching because`, `— rebuilding because`, Norwegian `lapper`/`bygger
 *   om`) — the mandate's "a line that states no S is not a rebuild check". `—
 *   no rebuild needed` and `. Not patching yet` state no decision.
 *
 * THE TEMPLATE refuses: the mandate's own placeholders `<surface>`,
 * `<mechanism…>`, `round N`, `PR N`, `D decisions`, `S slice-changing`. Not any
 * `<…>` — `class check: round 3 on the <NextMoves> lane parser` and a rebuild
 * check citing `Cases: <file>` are real (dccd208f's S = 1 line was refused
 * that way) — and never text inside backticks.
 */
export function parseFixLoopStatement(kind: LedgerFixLoopEvent["kind"], text: string): FixLoopStatement | null {
  // ONE TEXT for every reading (v24, ruling C1): the surface match and the
  // decision slot read the same normalized string, so a code span can no longer
  // be a surface on one reading and a blank on the other (issue #243).
  const n = normalizeFixLoopText(text);
  if (FIX_LOOP_TEMPLATE_RE.test(n)) return null;
  const phrase = kind === "class-check" ? /\b(?:class[ \t]+check|klassesjekk(?:en)?)\b/gi : /\brebuild[ \t]+check\b/gi;
  for (let m = phrase.exec(n); m; m = phrase.exec(n)) {
    // A statement is the rest of its line.
    const rest = n.slice(m.index + m[0].length).split("\n", 1)[0]!;
    const before = n.slice(0, m.index).split("\n").pop()!;
    const st = kind === "class-check" ? classCheckAt(rest, before) : rebuildCheckAt(rest);
    if (st) return st;
  }
  return null;
}

/**
 * The text every fix-loop reading parses (v24): each code span becomes ONE
 * token of its word characters (`a: b` → `a_b`, `quote()` → `quote`), so its
 * punctuation can neither end a surface nor fill the decision slot, and its
 * words still tell two surfaces apart. A bracket over 60 characters becomes
 * `(…)`: it is a gloss, and collapsing it keeps the statement inside the
 * stored quote's 512 bytes (`gatesInLine` stores this text when the raw quote
 * would cut the verb).
 */
export function normalizeFixLoopText(text: string): string {
  const token = (_: string, code: string) =>
    code.replace(/[^\p{L}\p{N}_]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "code";
  return (
    text
      .replace(/`([^`\n]*)`/g, token)
      // A QUOTATION is a token too (fix round 1): a decision, a round or a
      // phrase inside `"…"` or `“…”` is quoted, not stated.
      .replace(/"([^"\n]*)"/g, token)
      .replace(/“([^”\n]*)”/g, token)
      .replace(/\([^()\n]{61,}\)/g, "(…)")
  );
}

const FIX_LOOP_TEMPLATE_RE =
  /<surface>|<mechanism\b[^>\n]*>|\b[Rr]ound[ \t]+N\b|\bPR[ \t]+N\b|\bD[ \t]+decisions\b|\bS[ \t]+slice-changing\b/;

const ORDINAL_ROUND: Readonly<Record<string, number>> = {
  third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, tredje: 3, fjerde: 4, femte: 5, sjette: 6, sjuende: 7, syvende: 7,
};
/** `third`, `tredje`, `4th` (v24). */
const ORDINAL = String.raw`(${Object.keys(ORDINAL_ROUND).join("|")}|\d{1,2}(?:st|nd|rd|th))`;
/** An ordinal round: `a third round`, `a 4th behavior patch`, `a third fix round` (v24). */
const ORDINAL_ROUND_PHRASE =
  String.raw`(?:(?:a|the|en|den)[ \t]+)?${ORDINAL}[ \t]+(?:[A-Za-zæøå-]+[ \t]+){0,2}?(?:fix[ \t]+round|round|runde|patch|fiksrunde)\b`;
const ordinalRound = (word: string): number => ORDINAL_ROUND[word.toLowerCase()] ?? parseInt(word, 10);

/**
 * A COUNT of rounds is the round number only where it states the surface's
 * own consecutive rounds (fix round 1 batch 2): `three rounds in a row`,
 * `three rounds running`, `tre runder på rad`, or `three rounds on <surface>`
 * with a definite surface (`on the lexer`, not `on one surface`). A total, a
 * remainder or a future (`allows three rounds`, `seven rounds left`, `after
 * three rounds`) is not.
 */
const CARDINAL_ROUND: Readonly<Record<string, number>> = {
  three: 3, four: 4, five: 5, six: 6, seven: 7, tre: 3, fire: 4, fem: 5, seks: 6, sju: 7, syv: 7,
};
const COUNT_ROUND_SHAPE =
  String.raw`(${Object.keys(CARDINAL_ROUND).join("|")}|\d{1,2})[ \t]+(?:(?:fix[ \t]+)?rounds|(?:fiks)?runder)` +
  String.raw`(?:[ \t]+(?:in[ \t]+a[ \t]+row|running|på[ \t]+rad|i[ \t]+strekk)(?![\wæøå])` +
  String.raw`|(?=[ \t]+(?:on|på)[ \t]+(?!(?:one|a|an|any|each|every|single|the[ \t]+same|én|en|ett|ei|hver|samme)(?![\wæøå]))))`;
const cardinalRound = (word: string): number => CARDINAL_ROUND[word.toLowerCase()] ?? Number(word);

/**
 * The round, opening what follows the phrase: `: round 3`, ` (runde 3`, `: a
 * third round`, `: three rounds on the lexer`. A verify scope may name it
 * first, `fix` optional (v34): `(P3 fix round 3 on …`, `: muninn #702 round 3`.
 * A two-token scope the verify grammar refuses (`muninn P3`, ruling N9) is
 * read and DROPPED (fix round 2 batch 3): the check stands, unscoped. The
 * second run of blanks needs a mark before it: two runs side by side split
 * 8,000 spaces every way (20 s).
 */
const CLASS_CHECK_DROPPED_SCOPE =
  String.raw`${VERIFY_SLICE_REFUSED}(?!(?:the|an?|this|that|our|its|each)[ \t])` +
  String.raw`[A-Za-z][A-Za-z0-9]*(?:[-._][A-Za-z0-9]+){0,6}[ \t]{1,2}(?-i:[A-Z]|P\d{1,3}[a-z]?)(?![\w-])[ \t]{0,2},?[ \t]+`;
export const CLASS_CHECK_ROUND_RE = new RegExp(
  String.raw`^[*_]{0,3}[ \t]*(?:(?:[:,(—–-][*_]{0,3}|[*_]{1,3})[ \t]*)?` +
    String.raw`(?:(?:(?<scope>${VERIFY_ROUND_SCOPE})|${CLASS_CHECK_DROPPED_SCOPE})(?:fix[ \t]+)?(?:round|runde)[ \t]+(\d{1,3})\b` +
    String.raw`|${ORDINAL_ROUND_PHRASE}|${COUNT_ROUND_SHAPE})`,
  "i",
);
/**
 * ...or ANYWHERE in the line, when the decision is stated with its subject
 * (v24): `So I'm removing that surface instead of patching it a fourth time`.
 */
const CLASS_CHECK_ROUND_AWAY_RE = new RegExp(
  String.raw`\b(?:round|runde)[ \t]+(\d{1,3})\b|\b(?:a|the|en|den)[ \t]+${ORDINAL}[ \t]+(?:[A-Za-zæøå-]+[ \t]+){0,2}?(?:fix[ \t]+round|round|runde|patch|time|gang)\b`,
  "i",
);
/**
 * ...or a COUNT of rounds in that shape in the phrase's own sentence (v30):
 * `Class check (D6 has needed a fix in three rounds in a row): …` (f21a0a96)
 * is round 3. A limit word in the count's own clause (`allows three rounds in
 * a row`) makes it a rule, not the surface's history.
 */
const CLASS_CHECK_ROUND_COUNT_RE = new RegExp(String.raw`(?<![\wæøå])${COUNT_ROUND_SHAPE}`, "i");
const COUNT_LIMIT_RE =
  /(?<![\wæøå])(?:allows?|allowed|permits?|permitted|limit|caps?|max(?:imum)?|at[ \t]+most|up[ \t]+to|another|more|other|left|remaining|tillater|maks|inntil|flere|andre)(?![\wæøå])/i;
/**
 * ...and the same guard after the count, on both paths (fix round 2 batch 3):
 * a remainder or total (`on the lexer remaining`, `left`, `remain`, `to go`)
 * is not the round, and neither is an `on` surface that is not one definite
 * surface — a number (`on 1 surface`, `on two surfaces`), a plural
 * `surfaces`/`files`, `other`/`unrelated`, or only a pronoun (`on this`).
 */
const COUNT_AFTER_LIMIT_RE =
  /(?<![\wæøå])(?:remain(?:s|ing)?|to[ \t]+go|total(?:ly)?|in[ \t]+all|i[ \t]+alt|totalt|gjenstår|igjen)(?![\wæøå])/i;
const COUNT_NOT_ONE_SURFACE_RE =
  /(?<![\wæøå])(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|both|all|several|multiple|many|various|different|unrelated|others?|surfaces|files|én|ett|to|tre|fire|fem|seks|sju|syv|begge|alle|flere|ulike|andre|annen|annet|flater|filer)(?![\wæøå])/i;
/** Whether the text after a count (to its clause's end) leaves it the surface's own run. */
function countStatesRun(after: string): boolean {
  if (COUNT_LIMIT_RE.test(after) || COUNT_AFTER_LIMIT_RE.test(after)) return false;
  const on = /^[ \t]*(?:on|på)[ \t]+([^\n]*)$/i.exec(after);
  return !on || (!COUNT_NOT_ONE_SURFACE_RE.test(on[1]!) && surfaceWords(on[1]!).length > 0);
}
/** Where the first sentence of `text` ends, by `sentenceStart`'s stop rule. */
function sentenceEnd(text: string): number {
  for (const m of text.matchAll(/[.!?]\s/g)) {
    if (!/(?:^|[^\w])(?:e\.g|i\.e|vs|etc)$/i.test(text.slice(0, m.index!))) return m.index!;
  }
  return text.length;
}
/**
 * Where the sentence holding `at` starts: after the last `.`, `!` or `?` and
 * whitespace before it, except the stop of `e.g.`, `i.e.`, `vs.` or `etc.`
 * (v30, issue #251 defect 2).
 */
function sentenceStart(text: string, at: number): number {
  let start = 0;
  for (const m of text.slice(0, at).matchAll(/[.!?]\s/g)) {
    if (/(?:^|[^\w])(?:e\.g|i\.e|vs|etc)$/i.test(text.slice(0, m.index!))) continue;
    start = m.index! + m[0].length;
  }
  return start;
}
/**
 * The separator the mandate puts before its decision — `— enumerating`,
 * `: deferring`, `. Patching` — and the decision verb DIRECTLY after it (fix
 * round 2). Searching the rest of the line for the word minted negations and
 * promises (`round 2 only, no enumeration needed`, `— not enumerating yet`,
 * `Not patching yet:`), so the verb is bound to the slot the mandate gives it:
 * after the round and surface of a class check, after the counts of a rebuild
 * check. One gloss may sit before the separator — a bracket (`(all in-slice)`)
 * and a comma clause with no sentence end or dash in it (`, all in-slice.
 * Patching`) — and a subject before the verb (`so I'm patching`).
 */
const DECISION_SLOT =
  String.raw`^[ \t]*(?:\([^()\n]{0,400}\)[ \t]*)?(?:,[^.;—–\n]{1,120}?)?[)\]]?[*_]{0,3}[ \t]*` +
  String.raw`(?:—|–|-{1,2}|->|→|:|;|,|\.)[ \t]*[*_]{0,3}[ \t]*(?:(?:so|and|så)[ \t]+)?(?:(?:I'm|I’m|I[ \t]+am|we're|jeg)[ \t]+)?`;
/**
 * Done or ongoing forms only: the bare `enumerate`/`defer`, and the nouns, are
 * the rule's wording and a promise's. Replacing or removing the surface is a
 * rebuild (v24); `slutter å lappe` ("stop patching", 4976a38f) enumerates.
 */
const CLASS_DECISION_VERBS =
  String.raw`(?:(enumerating|enumerated|enumererer|enumererte|enumerert|slutter[ \t]+å[ \t]+lappe)` +
  String.raw`|(deferring|deferred|utsetter|utsatte|utsatt)` +
  String.raw`|(replacing|replaced|removing|removed|erstatter|erstattet|fjerner|fjernet))\b`;
const CLASS_CHECK_DECISION_RE = new RegExp(`${DECISION_SLOT}${CLASS_DECISION_VERBS}`, "i");
/** ...or the verb with its subject anywhere in the line (v24): `So I'm removing …`. */
const CLASS_CHECK_SUBJECT_DECISION_RE = new RegExp(
  String.raw`(?:^|[^\w’'])(?:I'm|I’m|I[ \t]+am|we're|we[ \t]+are|jeg|vi)[ \t]+(?:(?:now|instead|nå)[ \t]+)?${CLASS_DECISION_VERBS}`,
  "i",
);
/** `on <surface>` up to the dash, colon, sentence end or bold close that ends it; a bracket is one atom (v24). */
const CLASS_CHECK_SURFACE_RE = /^[ \t]+(?:on|på)[ \t]+((?:[^()\n]|\([^()\n]*\)){1,400}?)(?=[ \t]*[—–:;)]|[ \t]-[ \t]|\*\*|[.!?](?:\s|$)|,[ \t]|$)/i;
const SURFACE_STOPWORDS = new Set([
  "the", "and", "for", "its", "this", "that", "same", "surface", "samme", "flate", "flaten", "den", "det", "sider",
]);
const surfaceWords = (text: string): string[] => [
  ...new Set(text.toLowerCase().split(/[^a-z0-9æøå_]+/).filter((w) => w.length >= 3 && !SURFACE_STOPWORDS.has(w))),
];
/**
 * Replacing or removing is a REBUILD only when its object is the surface, the
 * approach, the design, the PR or the slice (fix round 1); replacing the
 * patches WITH a map, list or enumeration is the enumeration; any other object
 * (`removing the powerless assertion`) is one more patch.
 */
const REBUILD_OBJECT_RE =
  /^[ \t]*(?:[\w'’#-]+[ \t]+){0,3}?(?:surface|approach|design|PR|slice|flaten?|tilnærming(?:en)?|designet|slicen)(?![\wæøå])/i;
const ENUMERATE_OBJECT_RE =
  /^[^.;:\n]{0,80}?(?<![\w])(?:with|med)[ \t]+[^.;\n]{0,60}?(?<![\w])(?:map|enumeration|list|table|state[ \t]+space|kravliste|liste|tabell)(?![\wæøå])/i;
/**
 * Replacing THE PATCH with a non-patch object (`with a narrower rule`, `med en
 * ny regel`) stops patching: a rebuild (v30, f21a0a96). Replacing it with
 * another patch, or with nothing named, and removing it are one more patch
 * (fix round 1 batch 2).
 */
const PATCH_OBJECT_RE =
  /^[ \t]*(?:(?:that|the|this|these|those|our|my|den|denne|disse)[ \t]+)?(?:patch(?:es)?|lapp(?:en|ene|er)?)[ \t]+(?:with|by|med)[ \t]+([^.;:!?—–\n]{1,80})/i;
const PATCH_WORD_RE = /(?<![\wæøå])(?:patch(?:es)?|fix(?:es)?|lapp\w*|fiks\w*)(?![\wæøå])/i;
const replacesPatch = (verb: string, after: string): boolean => {
  const o = /^(?:replac|erstatt)/i.test(verb) ? PATCH_OBJECT_RE.exec(after) : null;
  return !!o && !PATCH_WORD_RE.test(o[1]!);
};
const decisionOf = (d: RegExpExecArray, after: string): FixLoopStatement["decision"] =>
  d[1]
    ? "enumerate"
    : d[2]
      ? "defer"
      : REBUILD_OBJECT_RE.test(after)
        ? "rebuild"
        : ENUMERATE_OBJECT_RE.test(after)
          ? "enumerate"
          : d[3] && replacesPatch(d[3], after)
            ? "rebuild"
            : "patch";

/**
 * A negation or a condition on the subject path (fix round 1): `is not due
 * until round 3, so I'm deferring`, `we never reached round 3`, `round 3
 * means I'm deferring`, `isn't needed`. The slot path binds its verb to the
 * mandate's separator and needs none of this.
 */
const CLASS_CHECK_HEDGE_RE =
  /(?<![\wæøå])(?:not|no|never|until|unless|if|would|could|should|means|yet|ikke|aldri|hvis|ennå|før)(?![\wæøå])|n['’]t\b/i;

function classCheckAt(rest: string, before = ""): FixLoopStatement | null {
  const r0 = CLASS_CHECK_ROUND_RE.exec(rest);
  const on0 = r0 ? CLASS_CHECK_SURFACE_RE.exec(rest.slice(r0[0].length)) : null;
  // A count in the slot passes the subject path's guard, or the slot is not read.
  const r = r0 && r0[4] && !countStatesRun(on0?.[0] ?? "") ? null : r0;
  const afterRound = r ? r[0].length : 0;
  const on = r ? on0 : null;
  const slotAt = afterRound + (on ? on[0].length : 0);
  const slot = r ? CLASS_CHECK_DECISION_RE.exec(rest.slice(slotAt)) : null;
  const d = slot ?? CLASS_CHECK_SUBJECT_DECISION_RE.exec(rest);
  if (!d) return null;
  const after = slot ? rest.slice(slotAt + slot[0].length) : rest.slice(d.index + d[0].length);
  let round: number;
  let roundEnd: number;
  if (r) {
    round = r[2] ? Number(r[2]) : r[3] ? ordinalRound(r[3]) : cardinalRound(r[4]!);
    roundEnd = r[0].length;
  } else {
    const away = CLASS_CHECK_ROUND_AWAY_RE.exec(rest);
    // A count of rounds is read in the phrase's own sentence only (v30).
    const first = rest.slice(0, sentenceEnd(rest));
    const count = away ? null : CLASS_CHECK_ROUND_COUNT_RE.exec(first);
    const clause = count ? first.slice(0, count.index).split(/[,;:(—–]/).pop()! : "";
    if (away) {
      round = away[1] ? Number(away[1]) : ordinalRound(away[2]!);
      roundEnd = away.index + away[0].length;
    } else if (
      count &&
      !COUNT_LIMIT_RE.test(clause) &&
      countStatesRun(first.slice(count.index + count[0].length).split(/[,;:()—–]/, 1)[0]!)
    ) {
      round = cardinalRound(count[1]!);
      roundEnd = count.index + count[0].length;
    } else return null;
  }
  // THE SUBJECT PATH (fix round 1): the round it states is 3 or later, no
  // hedge governs the verb, and no `No`/`not` opens the phrase. A hedge
  // governs it in the verb's own SENTENCE before it, or between the verb and a
  // round stated after it (fix round 2): `a third round would still be on the
  // same retry code. … I'm deferring` hedges the round, not the decision.
  const sentence = sentenceStart(rest, d.index);
  const governed = rest.slice(sentence, d.index) + (roundEnd > d.index ? rest.slice(d.index, roundEnd) : "");
  if (!slot && (round < 3 || CLASS_CHECK_HEDGE_RE.test(governed) || /\b(?:no|not|ingen)[ \t*_]*$/i.test(before)))
    return null;
  const surface = on ? surfaceWords(on[1]!) : [];
  const scope = r?.groups?.scope?.replace(/[\s,]+$/, "").trim().replace(/\s+/g, " ") || null;
  return {
    kind: "class-check",
    decision: decisionOf(d, after),
    round,
    surface,
    target: null,
    decisions: null,
    sliceChanging: null,
    scope,
  };
}

/**
 * D is the number DIRECTLY before `decisions`, one or two words allowed
 * between (`5 new decisions`) but no other number (v24, issue #243): `PR #594
 * has 4 decisions` read 594, `PR 626 round 2 declares 5 decisions` read 2,
 * `P1 has 6 decisions` read 1. No digit glued to a word or `#` before it.
 */
const REBUILD_DECISIONS_RE =
  /(?<![\w#./-])(\d{1,3})[ \t]+(?:[A-Za-zæøåÆØÅ-]+[ \t]+){0,2}?(?:decisions?|beslutning(?:er)?|avgjørelser?)\b/i;
/**
 * S, also as `0 of them change what the slice asked for` (v30, ee024db6) and
 * the singular `1 of them changes …` (fix round 1 batch 2).
 */
const REBUILD_S_RE =
  /\bS[ \t]*=[ \t]*(\d{1,3})\b(?:[ \t]+slice-?changing\b)?|\b(\d{1,3}|no|none|zero|ingen)[ \t]+(?:(?:of[ \t]+them|av[ \t]+dem)[ \t]+)?(?:slice-?changing\b|changes?[ \t]+what[ \t]+the[ \t]+slice[ \t]+(?:asked|asks)[ \t]+for\b)/i;
/**
 * The decision, in the slot after the counts: `— rebuilding because …`,
 * `— patching because S = 0`, or `, so any fix rounds patch it` (v24, ef5fa7ab).
 */
const REBUILD_VERB_RE = new RegExp(
  `${DECISION_SLOT}(?:(?:(?:any|all|the)[ \\t]+)?fix[ \\t]+rounds?[ \\t]+(?:(rebuild)|(patch))|` +
    `(rebuilding|bygger[ \\t]+om)|(patching|lapper|patcher))\\b`,
  "i",
);
/** The PR or slice a rebuild check names, first in its opening 60 characters. */
const REBUILD_TARGET_RE = /#(\d{1,6})\b|\bPR[ \t]?#?(\d{1,6})\b|\bPR[ \t]?([A-Z](?:\d{1,2}[a-z]?)?|\d{1,3}[a-z])\b|\bP(\d{1,3}[a-z]?)\b/;

/**
 * ...or ANYWHERE after the counts (fix round 1): `0 slice-changing. … so I'm
 * patching rather than rebuilding`, `S = 0 slice-changing, so it gets
 * patched`. The first verb no negation or contrast precedes is the decision.
 */
const REBUILD_VERB_ANY_RE = /(?<![\w-])(?:(rebuilding|rebuilt|bygger[ \t]+om|bygget[ \t]+om)|(patching|patched|lapper|lappet|patcher))(?![\wæøå])/gi;
const REBUILD_VERB_NEGATED_RE =
  /(?<![\w])(?:not|no|never|without|than|instead[ \t]+of|ikke|uten|enn)[ \t]+(?:[\w'’]+[ \t]+)?$/i;
/** The campaign index a rebuild check opens with: `Rebuild check: PR 2 (#616)`. */
const REBUILD_INDEX_RE = /\brebuild[ \t]+check\b[^#\n\d]{0,20}?\bPR[ \t]?(\d{1,3})\b/i;
/** A PR named by number or URL before the counts beats a campaign index (`PR 3 (#649)`, fix round 1). */
const REBUILD_PR_RE = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,6})|#(\d{1,6})\b/;

function rebuildVerbAfter(text: string): "rebuild" | "patch" | null {
  const slot = REBUILD_VERB_RE.exec(text);
  if (slot) return slot[1] || slot[3] ? "rebuild" : "patch";
  REBUILD_VERB_ANY_RE.lastIndex = 0;
  for (let v = REBUILD_VERB_ANY_RE.exec(text); v; v = REBUILD_VERB_ANY_RE.exec(text)) {
    if (REBUILD_VERB_NEGATED_RE.test(text.slice(Math.max(0, v.index - 40), v.index))) continue;
    // A promise is not the decision: `waiting on the fan-out; patching after it`.
    if (REBUILD_PROMISE_RE.test(text.slice(0, v.index + v[0].length + 20))) return null;
    return v[1] ? "rebuild" : "patch";
  }
  return null;
}
const REBUILD_PROMISE_RE =
  /(?<![\w])(?:wait(?:ing)?|pending|will|once|after|later|until|unless|if|when|yet|venter|etter|senere|når|hvis)(?![\wæøå])|['’]ll\b/i;

function rebuildCheckAt(rest: string): FixLoopStatement | null {
  const d = REBUILD_DECISIONS_RE.exec(rest);
  const sm = REBUILD_S_RE.exec(rest);
  if (!d || !sm) return null;
  // The counts end where the later of D and S ends; the verb follows them.
  const decision = rebuildVerbAfter(rest.slice(Math.max(d.index + d[0].length, sm.index + sm[0].length)));
  if (!decision) return null;
  const sWord = (sm[1] ?? sm[2])!.toLowerCase();
  const pr = REBUILD_PR_RE.exec(rest.slice(0, Math.min(d.index, sm.index, 120)));
  const t = REBUILD_TARGET_RE.exec(rest.slice(0, 60));
  const round = /\bround[ \t]+(\d{1,3})\b/i.exec(rest.slice(0, 60));
  const target = pr
    ? `#${pr[1] ?? pr[2]}`
    : !t
      ? null
      : t[1] ?? t[2]
        ? `#${t[1] ?? t[2]}`
        : t[3]
          ? `slice:pr${t[3].toLowerCase()}`
          : `slice:p${t[4]!.toLowerCase()}`;
  return {
    kind: "rebuild-check",
    decision,
    round: round ? Number(round[1]) : null,
    surface: [],
    target,
    decisions: Number(d[1]),
    sliceChanging: /^\d+$/.test(sWord) ? Number(sWord) : 0,
    scope: null,
  };
}

// --- The round-N report starter --------------------------------------------

/**
 * The ledger as markdown: a merges table, one card per campaign, and the three
 * compliance counts.
 *
 * This is the artifact five pipeline audits in a row produced by hand, each at
 * the cost of a multi-agent transcript-archaeology run. It is deliberately a
 * STARTER and not a verdict: every row carries the quote and the delta that put
 * it there, so the reader can disagree with an association without re-deriving
 * the whole thing.
 *
 * PURE — takes the ledger and an optional refresh report, returns a string. No
 * clock (the caller passes `generatedAt`), no store, no git.
 */
export function renderPipelineMarkdown(
  ledger: PipelineLedger,
  opts: {
    generatedAt: string;
    sinceIso: string;
    /** The window's exclusive end (round-20 P4), when the report has one. */
    untilIso?: string;
    /**
     * The config this report was built with, or null for none. Echoed in the
     * header because every number below depends on it — the repo ALIASES come
     * from `repoPaths` and the database from `db` — and a report that does not
     * say which config it used is a report two machines cannot compare.
     */
    configPath?: string | null;
    /** The database it read, for the same reason. */
    dbPath?: string;
    /** The `merge_confirm` refresh that ran before this, if one did. */
    refresh?: { ranAt: string; caveat: string; lines: string[] } | null;
  },
): string {
  const c = ledger.compliance;
  // FLOORED, like the page's tiles (`coverageBig`): rounding prints "100%" at
  // 199/200, and the one thing an audit share must not do is report a population
  // clean while a member of it is not. Every row here carries its own count
  // beside the share, so flooring can only ever understate a number the reader
  // can already check.
  //
  // FOR THE STATE ROWS ONLY — how many of the window's merges landed, and how
  // they split. Those are not coverage over a gate kind, so no precision bar
  // applies to them: the denominator is the ledger's own account of what it saw.
  // Every GATE row below divides through `coverageBig`/`coverageCount` instead,
  // with the same arguments the tile passes.
  const pct = (n: number, d: number) => (d ? `${Math.floor((n / d) * 100)}%` : "n/a");
  // THE TILES' OWN GATE, on the report's window — the same call `renderTiles` in
  // `pipelineview.ts` makes, because the CLI report is the artifact an audit round
  // is written from and a percentage the page refuses is one an auditor would
  // quote without knowing the page disagreed.
  const met = PIPELINE_PRECISION_BAR_MET;
  const win = coverageWindowGates(opts.sinceIso);
  const out: string[] = [];
  out.push(`# Shipping-pipeline ledger — since ${opts.sinceIso}${opts.untilIso ? `, until ${opts.untilIso}` : ""}`);
  out.push("");
  // WHAT THIS REPORT WAS BUILT FROM, before anything it says: the config decides
  // the database and the repo aliases, and the same command run in two
  // directories used to produce two different reports without either saying so.
  if (opts.dbPath || opts.configPath !== undefined) {
    out.push(
      `Source: ${opts.dbPath ? `\`${opts.dbPath}\`` : "(database unstated)"}, ` +
        `config ${opts.configPath ? `\`${opts.configPath}\`` : "**none** (no repo aliases)"}.`,
    );
    out.push("");
  }
  const stale = markersVersionCaveat(ledger.markersVersion);
  if (stale) {
    out.push(`> **Marker versions:** ${stale}`);
    out.push("");
  }
  out.push(
    `Generated ${opts.generatedAt}. Gate association: ±${ledger.windowSec}s of the ` +
      `merge, with a gate stated AFTER the merge counting ${ledger.afterPenalty}× ` +
      `its distance (so ${Math.round(ledger.windowSec / ledger.afterPenalty)}s ` +
      `after, ${ledger.windowSec}s before) — and then a gate line naming exactly ` +
      `one \`#N\` rescues that merge, at any distance inside the session, if the ` +
      `window reached nothing. Every number below is derived from ` +
      `marker events, never from prose read at report time.`,
  );
  out.push("");

  out.push("## Compliance");
  out.push("");
  out.push("| Measure | Count | Of | Share |");
  out.push("|---|---:|---:|---:|");
  /**
   * One compliance row: measure, count, the population it is counted over, and
   * its Share cell. `share` is passed for every GATE row, from the same helper
   * and with the same arguments the matching tile passes; the default is for the
   * state rows, which no precision bar applies to.
   */
  const row = (label: string, n: number | string, of: number, ofLabel = "", share?: string) =>
    out.push(`| ${label} | ${n} | ${of}${ofLabel} | ${share ?? pct(Number(n) || 0, of)} |`);
  out.push(`| Merges in window | ${c.merges} | | |`);
  row("...landed (merge-ok or git-confirmed)", c.landed, c.merges);
  row("...merged, result unconfirmed", c.mergeUnconfirmed, c.merges);
  row("...queued, not yet landed", c.mergeQueued, c.merges);
  row("...composed, unconfirmed", c.composedUnconfirmed, c.merges);
  // BESIDE the total, not a share of it: these rows are not in `merges` (fix
  // round 1). Absent from an older payload; such a ledger reads none.
  out.push(`| Plus landed with no ledger row (confirm export) | ${c.landedUnledgered ?? 0} | | |`);
  out.push(`| Review launches credited to no row, their PR landed | ${c.reviewLaunchesUncredited ?? 0} | | |`);
  // The review rows are counted over LANDED merges, numerator and denominator
  // alike — see `PipelineCompliance.landed`.
  // The label names all THREE forms the numerator counts. It said "long form or
  // campaign line" while `complianceOf` had begun adding the closing form, and
  // this report is the artifact the audit rounds are written from: a numerator
  // whose label omits one of its shapes is a number an auditor cannot check.
  // The floor's own kind bears the precision measurement, so this share MAY be a
  // percentage — but only inside the window its phrase was standardized in, the
  // same `win.rules` term the split-check row below takes. Without it `--since
  // 2026-06-07` printed "18%" over 746 landed merges most of which predate the
  // rule, beside a split-check row that degraded to a count on the same window.
  // (The numerator does fold a `closing` minority whose kind is unmeasured; left
  // as it stands rather than widened here — the page has no floor tile for it to
  // disagree with, and this row's series runs back through five audit rounds.)
  row(
    "Review floor stated (long form, campaign line, or closing gate)",
    c.reviewFloorStated,
    c.landed,
    " landed",
    coverageBig(c.reviewFloorStated, c.landed, met && win.rules, "gate-review-floor"),
  );
  row(
    "...or exempted (stated triviality)",
    c.reviewFloorSkipped,
    c.landed,
    " landed",
    coverageBig(c.reviewFloorSkipped, c.landed, met && win.rules, "triviality"),
  );
  row(
    "Split check stated by the 2nd PR",
    c.sessionsWithSplitCheck,
    c.sessionsPast2ndPR,
    " sessions",
    coverageBig(c.sessionsWithSplitCheck, c.sessionsPast2ndPR, met && win.rules, "gate-split-check"),
  );
  // Campaign-mode merges only — the compressed line is a rule about them, and an
  // ad-hoc merge with no campaign line is compliant. A COUNT whatever the window:
  // `gate-campaign` has no measured precision population, so the tile refuses this
  // division. Measured 2026-09-05 on the default 14-day window, this row printed
  // "9%" beside a tile reading "3/33" — the tile's denominator is `campaignLanded`,
  // never `landed`.
  //
  // `win.campaignPhrase` is therefore INERT here (`coverageBig` returns the count
  // for every value of its third argument once `isPrecisionBearing(kind)` is
  // false) and rides along only for symmetry with the tile, which must already
  // have it in place on the day that kind is measured.
  row(
    "Campaign gate line stated (campaign merges)",
    c.campaignGateStated,
    c.campaignLanded,
    " campaign",
    coverageBig(
      c.campaignGateStated,
      c.campaignLanded,
      met && win.campaignPhrase,
      "gate-campaign",
    ),
  );
  // ...and the R7-4 verdict BESIDE the two per-merge counters above, never
  // instead of them: those are the series rounds 5..7 are compared on. See
  // `PipelineMerge.gated` for the four shapes this folds, and `coverageCount`
  // for why folding them makes it a count on every surface.
  row(
    "Gated (per-merge line, campaign closing gate, or triviality)",
    c.gatedMerges,
    c.landed,
    " landed",
    coverageCount(c.gatedMerges, c.landed),
  );
  // ...SPLIT BY CHANNEL (round-10 R10-1), because the row above went on reading
  // prose while the gate moved onto the merge command. The two OVERLAP — a
  // merge gated in both channels is in both rows — so neither carries a share:
  // the union above is what a coverage target is read from.
  out.push(`| ...stated on the merge COMMAND (# gate:) | ${c.gatedByCommand} | | |`);
  out.push(`| ...stated in PROSE | ${c.gatedByProse} | | |`);
  // THE FIX-ROUND VERIFY ROWS (round-9 R9-2). Not per-merge and not over
  // `landed`: a verify pass is a fact about a fix ROUND, and a round is not a
  // merge. Deduplicated per statement content — see
  // `PipelineCompliance.verifyRounds` — so a session recap restating its lines
  // does not inflate the denominator the injection rate divides by.
  //
  // THE RAW COUNT IS COMPARED AGAINST ROUNDS **AND** SKIPS (fix round 1). Both
  // halves of the dedup come out of the same statement pool, so measuring the
  // fold against the rounds alone counted every skip as an over-statement: 176
  // statements against 81 rounds reads as 95 duplicates where 36 of them are
  // skips that were never rounds.
  out.push(
    `| Verify passes stated (fix rounds) | ${c.verifyRounds} | | ` +
      `${c.verifyStatements} statements for ${c.verifyRounds} round` +
      `${c.verifyRounds === 1 ? "" : "s"} + ${c.verifySkips} skip` +
      `${c.verifySkips === 1 ? "" : "s"} |`,
  );
  out.push(`| ...verify passes stated as SKIPPED | ${c.verifySkips} | | |`);
  // A COUNT, never a share, and for a stronger reason than the precision bar:
  // the rate is undefined until the lines carry the slot. Printing `0/0` as
  // "0%" would report a clean injection rate over a corpus that said nothing.
  row(
    "...stating the defect slot (`X findings, D defects`)",
    c.verifyWithDefectSlot,
    c.verifyRounds,
    " rounds",
    coverageCount(c.verifyWithDefectSlot, c.verifyRounds),
  );
  row(
    "**Injected a defect** (D > 0, over the slot-bearing rounds)",
    c.verifyDefectRounds,
    c.verifyWithDefectSlot,
    " with a slot",
    coverageCount(c.verifyDefectRounds, c.verifyWithDefectSlot),
  );
  // ...of which reached D by absorbing a separately stated inert-fix count. The
  // fold is correct (the contract counts an inert fix inside D) and otherwise
  // invisible, which is the whole reason for the row.
  out.push(`| ...D folded in a stated inert-fix count | ${c.verifyInertFolded} | | |`);
  row(
    "...stating the injected slot (`D defects (I injected)`)",
    c.verifyWithInjectedSlot,
    c.verifyWithDefectSlot,
    " with a D slot",
    coverageCount(c.verifyWithInjectedSlot, c.verifyWithDefectSlot),
  );
  row(
    "**Injected by the fix round** (I > 0, over the I-bearing rounds)",
    c.verifyInjectedRounds,
    c.verifyWithInjectedSlot,
    " with an I slot",
    coverageCount(c.verifyInjectedRounds, c.verifyWithInjectedSlot),
  );
  // v33 (E2): ΣI over ΣK, over the rounds stating both; the buckets follow the table.
  row(
    "...injected per item fixed (ΣI over ΣK, rounds stating K and I)",
    c.verifyInjectedSum,
    c.verifyItemsSum,
    ` item${c.verifyItemsSum === 1 ? "" : "s"} in ${c.verifyItemRounds} round${c.verifyItemRounds === 1 ? "" : "s"}`,
    perItem(c.verifyInjectedSum, c.verifyItemsSum),
  );
  // v37 (D2): apart from that rate, since their K counts claims with no cap.
  out.push(
    `| ...page corrections, outside ΣI over ΣK | ${c.verifyPageCorrectionRounds} | | ` +
      `${c.verifyPageCorrectionInjected} injected over ${c.verifyPageCorrectionItems} claims |`,
  );
  // The fix loop's two stated decisions (v21): counts, beside the rounds they
  // stop, never shares.
  out.push(`| Class checks stated (round 3 on one surface) | ${c.classChecks} | | |`);
  out.push(`| Rebuild checks stated (before a campaign fix round) | ${c.rebuildChecks} | | |`);
  // v24: the C2 slots, and the two silence flags (`silenceFlags`) — counts.
  out.push(`| ...verify rounds stating a scope / \`K items\` | ${c.verifyScoped} / ${c.verifyWithItems} | | |`);
  out.push(`| Verify briefs with no verify line (verify-unstated) | ${c.verifyUnstated} | | |`);
  out.push(`| Campaign merges with no rebuild check (rebuild-check-missing) | ${c.rebuildCheckMissing} | | |`);
  out.push(`| Verify briefs answered only by a weak or targetless pair (verify-unmatched) | ${c.verifyUnmatched} | | |`);
  out.push(`| Campaign merges whose fix-round evidence pairs only weakly (rebuild-unmatched) | ${c.rebuildUnmatched} | | |`);
  out.push(`| Re-check lines, one per session, scope, round and batch | ${c.rechecks} | | ${c.recheckStatements} statements |`);
  row("Reviewed (a verdict landed, or /code-review typed or model-run)", c.reviewed, c.landed, " landed");
  row("Unreviewed (no verdict, no stated triviality)", c.unreviewed, c.landed, " landed");
  // THE ALARM, never a percentage under any flag, for the reason it is never one
  // on the page: one silently unreviewed merge is a finding and "3%" is not. The
  // shape differs — the tile has one number slot and prints the bare integer,
  // this table has a Share column and prints `n/of` in it — but neither surface
  // can divide it, which is the agreement that matters.
  out.push(
    `| **Silently unreviewed** (unreviewed AND no review floor stated) | ` +
      `**${c.silentUnreviewed}** | ${c.landed} landed | ` +
      `${coverageCount(c.silentUnreviewed, c.landed)} |`,
  );
  out.push("");
  // The tiles print `· no data before <date>` under a number the WINDOW degraded;
  // the report printed the bare count with no reason, which is the same number
  // without the sentence that makes it readable.
  //
  // `win.rules` ALONE gates this line, and the campaign-phrase boundary is
  // deliberately not a second branch: the three rows this names are the only ones
  // on the table a WINDOW can degrade. The campaign-gate row is a count on every
  // window — `gate-campaign` is not in `PRECISION_BEARING_GATE_KINDS`, so
  // `coverageBig` refuses the division whatever `win.campaignPhrase` says — and
  // naming it here promised a later window would turn it into a share, which is a
  // promise this code cannot keep and the sentence's own last clause denied.
  if (!win.rules) {
    out.push(
      `**No data, not 0%**: this window reaches back past ` +
        `${PIPELINE_RULES_STANDARDIZED_DATE}, the day those gate phrases were ` +
        `standardized — a count rather than a share on the review-floor row, the ` +
        `stated-triviality row and the split-check row. That is the caveat the page ` +
        `prints under the same tiles. Rows counted for the other reason (an unmeasured ` +
        `gate KIND) are counts on every window.`,
    );
    out.push("");
  }
  // v33 (E2): the per-item population split two ways, never a rate over ΣK = 0.
  for (const [title, head, buckets] of [
    ["Injection by batch", "Batch", c.verifyByBatch],
    ["Injection by K (items)", "K", c.verifyByItems],
  ] as const) {
    out.push(`**${title}** (rounds stating K and I)`);
    out.push("");
    out.push(`| ${head} | Rounds | Injected rounds | ΣK | ΣI | ΣI/ΣK |`);
    out.push("|---|---:|---:|---:|---:|---:|");
    for (const b of buckets)
      out.push(
        `| ${b.bucket} | ${b.rounds} | ${coverageCount(b.injectedRounds, b.rounds)} | ${b.items} | ${b.injected} | ` +
          `${perItem(b.injected, b.items)} |`,
      );
    out.push("");
  }
  out.push(
    "A reviewer LAUNCH with no verdict (crashed, 529'd, still running) counts as " +
      "NOT reviewed — its presence must never suppress the alarm. The review rows " +
      "are counted over merges the ledger knows LANDED: a composition that was " +
      "never confirmed cannot be a reviewed-or-not merge.",
  );
  out.push("");

  out.push("## Merges");
  out.push("");
  out.push("| When | Repo | PR | State | Mode | Gate: floor | Gate: split | Reviews | Session |");
  out.push("|---|---|---:|---|---|---|---|---|---|");
  for (const m of ledger.merges) {
    const gate = (k: AssociableGateKind) => {
      const g = m.gates[k];
      return g ? `${GATE_MARKS.present} (${signed(g.deltaSec)})` : GATE_MARKS.absent;
    };
    // Both facts, never one standing in for the other: a stated triviality and a
    // stated floor are different statements and a merge can carry both.
    const campaignSkip = campaignGateSkipped(m);
    const lead = [
      m.floorStatedBy !== "campaign" && m.gates["gate-review-floor"] ? gate("gate-review-floor") : "",
      m.floorStatedBy === "campaign" || campaignSkip ? "campaign" : "",
    ].filter(Boolean);
    const floor = [
      lead.length ? lead.join(" + ") : GATE_MARKS.absent,
      m.gates["triviality"] || campaignSkip ? GATE_MARKS.exempt : "",
    ]
      .filter(Boolean)
      .join(" + ");
    // The same sentence `pipelineview.ts`'s `reviewsLabel` writes.
    const builtin = [
      m.review.typed ? `/code-review typed (${m.review.typedDeltaSec}s)` : "",
      m.review.modelRun ? `/code-review model-run (${m.review.modelRunDeltaSec}s)` : "",
    ].filter(Boolean);
    // A row no session recorded has no evidence either way (fix round 1):
    // "0 verdicts" and "— #0 · unknown" read as an unreviewed session merge.
    const noSession = m.state === "landed-unledgered";
    const reviews = noSession
      ? "no evidence"
      : m.review.verdicts || m.review.launchedNoVerdict || !builtin.length
        ? `${m.review.verdicts} verdict${m.review.verdicts === 1 ? "" : "s"}` +
          (m.review.launchedNoVerdict ? `, ${m.review.launchedNoVerdict} no verdict` : "") +
          (m.review.verdictMissing ? `, ${m.review.verdictMissing} verdict-missing` : "") +
          (m.review.verdicts && m.review.empirical ? ", empirical" : "") +
          (m.review.typed ? ", /code-review typed" : "") +
          (m.review.modelRun ? ", /code-review model-run" : "")
        : builtin.join(", ");
    out.push(
      `| ${m.timestamp.slice(0, 16).replace("T", " ")} | ${short(m.repo)} | ` +
        `${m.prNumber === null ? "—" : `#${m.prNumber}`} | ${m.state}` +
        `${m.silentUnreviewed ? " ⚠︎" : ""} | ${m.mode}` +
        `${m.campaignIndex === null ? "" : ` ${m.campaignIndex}`} | ${floor} | ` +
        `${gate("gate-split-check")} | ${reviews} | ` +
        (noSession
          ? "no session"
          : `${m.sessionId ? m.sessionId.slice(0, 8) : "—"} #${m.indexInSession}` +
            `${m.provider === "claude" ? "" : ` · ${m.provider}`}`) +
        `${m.ciPaused ? " · CI paused" : ""} |`,
    );
  }
  out.push("");

  if (ledger.campaigns.length) {
    out.push("## Campaigns");
    out.push("");
    for (const card of ledger.campaigns) {
      const size =
        card.campaignIndex === null
          ? ""
          : ` · stated PR ${card.campaignIndex}${card.campaignTotal ? `/${card.campaignTotal}` : ""}`;
      out.push(
        `### ${card.sessionTitle ?? short(card.project)} — ${card.sessionId.slice(0, 8)}${size}`,
      );
      out.push("");
      out.push(
        `- ${card.merges} merge${card.merges === 1 ? "" : "s"}, ` +
          `${card.startedAt.slice(0, 16).replace("T", " ")} → ${card.endedAt.slice(11, 16)}` +
          (card.ciPaused ? " · CI paused, review is the only gate" : ""),
      );
      // The floor line carries the SAME caveat as the two below it, and it has
      // to: inside a campaign the compressed line IS the floor statement, so on
      // a pre-phrase card "review floor stated 0/3" and "campaign gate line: no
      // data" are the same absence stated twice — once as no-data and once as a
      // zero. The long-form floor still counts, which is why the number is
      // printed rather than suppressed.
      const noPhrase = card.preStandardPhrase
        ? ` (campaign-line channel: no data before ` +
          `${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE}; long-form floors still counted)`
        : "";
      out.push(
        `- review floor stated ${card.reviewFloorStated}/${card.merges}${noPhrase}, ` +
          (card.reviewFloorSkipped ? `review skipped ${card.reviewFloorSkipped}/${card.merges}, ` : "") +
          `split check ${card.splitCheckStated}/${card.merges}, ` +
          `reviewed ${card.reviewed}/${card.merges}` +
          (card.silentUnreviewed ? `, **${card.silentUnreviewed} silently unreviewed**` : ""),
      );
      // Same suffix as the card's `verdictMissingSuffix` (ruling E3): a bare count
      // would read the reports with no `Verdict:` line as clean.
      out.push(
        `- findings across the reviews: ${card.findings}` +
          (card.verdictMissing ? ` · ${card.verdictMissing} verdict-missing` : ""),
      );
      // NO DATA, not a violation, for a campaign that ran before the compressed
      // line existed — see `PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED`.
      out.push(
        `- campaign gate line: ` +
          (card.preStandardPhrase
            ? `no data before ${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE} (phrase standardized)`
            : card.campaignIndex !== null
              ? "stated"
              : "**not stated**"),
      );
      out.push(
        `- closing gate: ` +
          (card.preStandardPhrase
            ? `no data before ${PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE} (phrase standardized)`
            : card.closingGate
              ? "stated"
              : "**not stated**"),
      );
      out.push("");
    }
  }

  if (opts.refresh) {
    out.push("## merge_confirm refresh");
    out.push("");
    out.push(`Ran ${opts.refresh.ranAt}.`);
    out.push("");
    for (const line of opts.refresh.lines) out.push(`- ${line}`);
    out.push("");
    out.push(`> ${opts.refresh.caveat}`);
    out.push("");
  }

  out.push("## Quotes");
  out.push("");
  out.push("The line that put each gate on the row above, in merge order.");
  out.push("");
  for (const m of ledger.merges) {
    const gates = ASSOCIABLE_GATE_KINDS.map((k) => m.gates[k]).filter(
      (g): g is AssociatedGate => !!g,
    );
    if (!gates.length) continue;
    out.push(`- **${short(m.repo)}${m.prNumber === null ? "" : ` #${m.prNumber}`}**`);
    for (const g of gates) {
      out.push(`  - \`${g.kind}\` ${signed(g.deltaSec)}: ${oneLine(g.quote)}`);
    }
  }
  out.push("");
  return out.join("\n");
}

/**
 * The last instant that is still ordered correctly by a plain string compare.
 * Past it, `Date#toISOString` switches to the expanded-year form — see
 * `parsePipelineSince`, which is the only place this is used.
 */
const MAX_SORTABLE_ISO = "9999-12-31T23:59:59.999Z";

/**
 * `--since` / `?since=` as an instant — ONE parser, shared by the CLI and the
 * route.
 *
 * They had drifted into two, and measurably: the CLI accepted `--since
 * 2026-99-99`, silently reported a window starting in 2034 and exited 0, while
 * the route 400'd the same string. A bare `--since` with no value was dropped on
 * the floor and the report covered the default 14 days without saying so.
 *
 * A bare `YYYY-MM-DD` means the start of that LOCAL day, matching every other
 * date the dashboard shows (day buckets are local, to match ccusage). The
 * ROUND-TRIP check is the one `parseSearchBound` already writes for the same
 * reason: `new Date` rolls a bad date over rather than rejecting it, so
 * `2026-02-30` becomes March 2 unless the parse is checked against the input.
 *
 * Throws `RangeError` — a report silently covering the wrong window is worse
 * than an error, because its numbers look exactly as authoritative.
 *
 * WHAT COMES BACK IS ALWAYS STRING-SORTABLE against a stored timestamp, which is
 * a contract and not an accident: every consumer compares it as a STRING —
 * SQLite's `timestamp >= ?` in `pipelineLedgerInput`, `filterPlansSince`'s plan
 * filter, `preStandardization`. ISO 8601's expanded-year form breaks that
 * (`+275760-09-13` starts with a `+`, which sorts below every digit), so the
 * largest instant JavaScript can represent read as older than every row in the
 * database and the narrowest possible window returned the entire corpus at three
 * separate layers. Anything past `MAX_SORTABLE_ISO` therefore comes back AS that
 * ceiling — still after every row, so the window still selects nothing, and now
 * it says so in a form the comparisons can read.
 */
export function parsePipelineSince(raw: string | undefined, nowMs: number): string {
  if (raw === undefined) {
    return new Date(nowMs - PIPELINE_DEFAULT_DAYS * 86_400_000).toISOString();
  }
  const since = raw.trim();
  if (!since) throw new RangeError("since is empty (use YYYY-MM-DD or an ISO instant)");
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
  if (dateOnly) {
    const [, y, m, d] = dateOnly as unknown as [string, string, string, string];
    const at = new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
    if (
      Number.isNaN(at.getTime()) ||
      at.getFullYear() !== Number(y) ||
      at.getMonth() !== Number(m) - 1 ||
      at.getDate() !== Number(d)
    ) {
      throw new RangeError(`since ${since} is not a real date`);
    }
    return at.toISOString();
  }
  const at = Date.parse(since);
  if (!Number.isFinite(at)) {
    throw new RangeError(`since ${since} is not a date (use YYYY-MM-DD or an ISO instant)`);
  }
  const iso = new Date(at).toISOString();
  // The expanded-year ceiling — see the docblock. Only the UPPER end needs it: a
  // negative year renders as `-000900-…`, which sorts below every stored row,
  // and "older than everything" is what an ancient `since` should mean.
  return iso.startsWith("+") ? MAX_SORTABLE_ISO : iso;
}

/**
 * `--until` / `?until=` (round-20 P4): `parsePipelineSince`'s grammar for the
 * window's exclusive end, undefined when not given. A bare date is the start
 * of that local day, so `--since 2026-11-16 --until 2026-11-30` covers the
 * 16th through the 29th.
 */
export function parsePipelineUntil(raw: string | undefined, nowMs: number): string | undefined {
  if (raw === undefined) return undefined;
  try {
    return parsePipelineSince(raw, nowMs);
  } catch (e) {
    throw new RangeError((e as Error).message.replace(/^since\b/, "until"));
  }
}

/**
 * A signed distance in seconds, as the report writes it everywhere: a leading
 * `+` only for a gate stated AFTER the merge. Spelled once, because the three
 * places that wrote it by hand are three places to disagree about the sign.
 */
const signed = (deltaSec: number) => `${deltaSec > 0 ? "+" : ""}${deltaSec}s`;

/** The last path segment of a checkout path; an owner/repo coordinate whole. */
function short(repo: string): string {
  return repo.startsWith("/") ? (repo.split("/").at(-1) ?? repo) : repo;
}

/**
 * A quote flattened onto one line and capped.
 *
 * No pipe escaping: the only caller renders quotes as list items inside a code
 * span, where `\|` is two literal characters rather than an escape. (It used to
 * escape them for a table it is not in, and the backslashes showed.)
 */
function oneLine(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}
