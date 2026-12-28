// Browser entry for the dashboard. Bundled to /app.js by Bun's
// bundler (see server.ts), so it shares the tested `format.ts` helpers rather
// than duplicating token/cost formatting and chart scaling. No framework, no
// CDN — plain DOM + hand-rolled SVG bar charts.

import {
  abbrevLegend,
  agentTypeAbbrevs,
  barHeights,
  chartScale,
  collapseWs,
  dayBucketLabel,
  effortChangesTimeline,
  effortTooltipLine,
  effortVerdict,
  firstLine,
  formatCountdown,
  formatDurationMinutes,
  formatRelative,
  formatRowEffort,
  formatTokens,
  formatUsd,
  gutterTail,
  headline,
  magnitudeTier,
  modelColor,
  modelLabel,
  modelShortLabel,
  prepSessionHours,
  rowEffort,
  SESSION_MAGNITUDE,
  sessionBarScale,
  showEffortToggle,
  showRowEffort,
  spanMinutes,
  timelineHeadSummary,
  timelineSpansDays,
  timelineTimeLabel,
  uniformAgentType,
  type EffortDisplay,
  type EffortExtras,
  type EffortSource,
  type MagnitudeTier,
} from "./format";
import {
  buildProjectTree,
  classifyProject,
  expandableKeys,
  SCRATCHPAD_GROUP,
  sortTree,
  topLevelKeys,
  type NodeSortKey,
  type ProjectNode,
} from "./group";
import {
  cacheHitRatio,
  columnFacts,
  cumPctAt,
  darkSpansIn,
  dayAxisTicks,
  fillingFlags,
  firstBucketPartial,
  fmtMsgsPerMin,
  fmtPct,
  msgsPerMin,
  outputShare,
  rateNowSpanMinutes,
  rateNowTrailing,
  settledIndices,
  smoothedPerHour,
  smoothingSpanMinutes,
  smoothingWindowBuckets,
  sumSettled,
  weekBasisAt,
  weeklyOverlayFor,
  weekSegments,
  DARK_SHADING_MAX_BUCKET_MINUTES,
  type BucketComponents,
  type WeekSegment,
} from "./series";
import { countAxis } from "./concurrency";
// The two halves of the hand-rolled SVG chart machinery, on the same one-way
// terms as the panel modules below: neither imports anything from here.
// `chartwidth.ts` is how wide a chart may lay itself out and the observer that
// re-lays one out; `chartpaint.ts` is the marks the by-model and concurrency
// charts paint in common. Nothing stayed behind in either case — see the notes
// where the two sections used to be.
import { bucketTimeLabel, drawDaySeparators, drawWeeklyPctOverlay, drawXAxis } from "./chartpaint";
import {
  CHART_FILL_MIN_HEIGHT,
  CHART_ROW_COLLAPSE,
  chartWidth,
  clampChartHeight,
  observeChartWidth,
  replaceChartPanel,
} from "./chartwidth";
// The subagent DRILL-DOWN SHEET lives in its own module for the same reason the
// live panel below does, and the dependency runs the same way: `agentsheet.ts`
// imports nothing from here, and everything it needs from this file (the hash
// writer, the open hook, the session's agent order, its effort and its prompt
// rows) goes in through `setAgentSheetHost` the way the live panel's repaint
// goes in through `setLiveRepaint`. The `AgentDetail` payload type went with the
// sheet and does not come back: this file no longer fetches one.
import {
  closeAgentSheet,
  openAgentSheet,
  peerLabel,
  peerPill,
  refreshAgentSheetHeader,
  setAgentSheetHost,
} from "./agentsheet";
// The LIVE panel lives in its own module (live-nesting PR 2) so it can be
// DOM-tested: importing THIS file used to run a route render and install two
// polling timers, which a test process cannot survive. (That boot now lives in
// `mount()`, so the entry point is importable — but the panel stays here, and
// the one-way rule below is what keeps it cheap to test.) The dependency is
// one-way — `liveview.ts` imports nothing from here — and the payload types it
// owns (`Limits` and its parts included, since a live row projects against
// them) come back in the same import.
import {
  el,
  projectLabel,
  renderLivePanel,
  setLiveRepaint,
  swapLivePanel,
  type LimitWindow,
  type Limits,
  type Live,
} from "./liveview";
// The USAGE-LIMITS panel, on the same terms: its own module, importing nothing
// from here. What stayed behind is `renderLimits`, `fableCard`,
// `calibrateControl` and `submitCalibration` — and only ONE of the four is
// pinned here by the language. `submitCalibration` ASSIGNS `limits` /
// `weeklySeries` / `fiveHourSeries` / `calHistory` and then calls `renderRoute`,
// and an ES module cannot assign to an imported binding. The other three are
// kept with it as its call chain (`renderLimits` builds the card row,
// `fableCard` mounts the control, `calibrateControl` builds the form that calls
// it); the first two only READ those bindings and the third touches none of
// them. All four call in here for every card, chart and note line.
import {
  fableChartSuppressed,
  fiveHourSeriesUrl,
  fiveSeriesMatches,
  limitCard,
  opencodeBudgetCard,
  paceNotes,
  renderFableHistory,
  whenChart,
  whenLegend,
  windowCard,
  type CalWeek,
} from "./limitspanel";
// The PIPELINE page, on the same terms as the sheet, the live panel and the
// palette: its own module, importing nothing from here. What it needs from the
// entry point is one route branch and the route-staleness guard.
import { renderPipelinePage } from "./pipelineview";
// The PLANS page, on exactly the same terms — one route branch and the guard.
import { renderPlansPage } from "./plansview";
import { readPref, writePref } from "./pref";
// The provider switch's vocabulary. A VALUE import, and legal precisely because
// `providers.ts` is a leaf with no imports of its own — the ban one import below
// is on value-importing `store.ts`, which is what would drag `bun:sqlite` in.
import {
  DEFAULT_PROVIDER,
  hasClaudeQuota,
  isProvider,
  PROVIDER_LABELS,
  PROVIDER_RESET_CAPTION,
  PROVIDER_RESET_PHRASE,
  providersOffered,
  type Provider,
  type QuotaProvider,
} from "./providers";
import { attachRowResizer, isRowResizing, rowHeightNow, seriesChartHeight } from "./rowheight";
import { attachSplitter, detachSplitter, isSplitDragging, readSplit } from "./split";
// The SEARCH PALETTE, on the same terms as the sheet and the live panel: its own
// module, importing nothing from here. What it needs from the entry point is
// only that a navigation tears it down (`renderRoute` below) and that the 60s
// overview refresh does not rebuild the page under an open one (`mount`).
import { closeSearchPalette, isSearchPaletteOpen, openSearchPalette } from "./searchpalette";
// The payload types the server hands back verbatim from the store, imported
// rather than hand-copied. `import type` is erased outright (verbatimModuleSyntax
// makes that a syntax guarantee, not an optimization), so nothing of store.ts —
// `bun:sqlite` least of all — reaches the browser bundle.
//
// MEASURED both ways on THIS file rather than assumed: `bun build --minify`
// produces the same 100,258-byte bundle whether these seven shapes are declared
// here or imported from store.ts, so the swap costs exactly zero bytes. (100,258
// is what this branch builds and what a reader measuring it today will see; main
// builds 99,976, and that 282-byte difference is `mount()`, `pref.ts` and the
// no-`#app` warning at the bottom of this file — none of it this import.)
//
// A VALUE import from store.ts remains forbidden and always will be — that is
// the one that drags `bun:sqlite` in. Only `import type` erases.
//
// The envelopes the SERVER adds on top (`RecentModelSeries`'s window fields,
// `SessionTimeline`'s ids) are still declared below, since no store type
// describes them.
import type {
  BucketModelUsage,
  ModelUsage,
  ProjectModelUsage,
  RecentUsage,
  SessionDetail,
  TimelineSpan,
} from "./store";
import { promptBucketBounds, promptBucketForSpan, spanOverlapsBucket } from "./timeline-util";
// Fourteen bindings from the browser-side helper module. THIRTEEN of them are
// genuinely shared, and not only with the modules lifted out of this file: the
// other importers are `agentsheet.ts`, `chartpaint.ts`, `chartwidth.ts`,
// `format.ts`, `limitspanel.ts`, `liveview.ts`, `pipelineview.ts`,
// `plansview.ts`, `searchpalette.ts`, and `transcripts.ts` (which re-exports
// `MAIN_AGENT`). They live in a module of their own rather than moving with any
// one of them because every one of them has live callers on the parts of the
// page that stay put — see that file's header.
//
// `PHONE_MEDIA` is the fourteenth and the exception: this file is its only
// importer anywhere. It sits over there beside `phoneViewport`, the reader of
// it that IS shared, and `styles.ts` spells the same breakpoint as a literal
// because a stylesheet cannot import.
import {
  captureFocus,
  errorText,
  EVEN_BURN_LABEL,
  getJSON,
  gutterAgentType,
  lockBodyScroll,
  LONE_HIGH_SURROGATE_END,
  MAIN_AGENT,
  MAIN_LOOP_LABEL,
  PHONE_MEDIA,
  phoneViewport,
  // THREE OPTION NAMES IN THIS FILE ARE NOT THIS FUNCTION: `closeAgentSheet`
  // and `closeSearchPalette` still take a BOOLEAN `{ restoreFocus }` (their own
  // modules' APIs), and `closeWindowPicker`'s was renamed `refocus` when the
  // import landed because it is the one whose declaration sits here and
  // therefore actually shadowed this binding. The other two are object keys at
  // the call site and cannot shadow anything — but a reader grepping this file
  // for `restoreFocus` finds all four, so: this is the function.
  restoreFocus,
  svgEl,
  unlockBodyScroll,
  type RecentModelSeries,
} from "./webshared";

// KEEP IN SYNC WITH store.ts / aggregate.ts — the five interfaces flagged below
// are still hand-copies. They are the CONSTITUENTS of the shapes imported above:
// store.ts's own `SessionDetail` is assembled from ITS `Totals`, `ModelSplit`,
// `SessionHour`, `TagTotals` and `AgentTypeTotals`, and TypeScript matches these
// against those structurally — so a field added there and not here goes missing
// silently instead of failing the build. The banner these five lived under was
// the one over the `SessionDetail` declaration, and that declaration is gone; the
// copies are not, so the warning comes back on each of them.
//
// Keep in sync with `Totals` in aggregate.ts.
interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  totalTokens: number;
  costUSD: number;
  messages: number;
}
interface ProjectSummary extends Totals {
  project: string;
  lastActivity: string;
  sessionCount: number;
  hosts: string[];
  costThisWeek: number;
}
interface DayTotals extends Totals {
  date: string;
}
interface SessionSummary extends Totals {
  sessionId: string;
  project: string;
  lastActivity: string;
  firstActivity: string;
  hosts: string[];
  title?: string;
}
// Keep in sync with `SessionHour` in store.ts.
interface SessionHour {
  hour: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
}
// Keep in sync with `ModelSplit` in store.ts.
interface ModelSplit {
  model: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
  priced: boolean;
}
// Keep in sync with `AgentTypeTotals` in store.ts.
interface AgentTypeTotals extends Totals {
  agentType: string;
}
// Keep in sync with `TagTotals` in store.ts.
interface TagTotals extends Totals {
  name: string;
}
// Hand-duplicated from the server's /api/concurrency shaping (which sweeps
// store.ts `activityRows` through concurrency.ts). Not an import because store.ts
// declares no type for it — the shape is the SERVER's, so there is nothing to
// `import type`. Keep in sync with server.ts. (Type imports from store.ts are
// fine and erase to nothing — see the import block above; a VALUE import is what
// would drag `bun:sqlite` into the bundle.)
interface ConcurrencyBucketDTO {
  start: string;
  /** Peak SIMULTANEOUS actors inside the bucket; the split sums to it exactly. */
  peak: number;
  peakMain: number;
  peakAgents: number;
  /** Distinct actors that touched the bucket at all — always ≥ `peak`. */
  active: number;
  activeMain: number;
  activeAgents: number;
}
interface Concurrency {
  /** Resolved window label: minutes as a string (e.g. "60") or "weekly". */
  window: string;
  windowMinutes: number;
  sinceIso: string;
  generatedAt: string;
  bucketMinutes: number;
  /** The quiet gap that closes a working span (ACTIVITY_GAP_MS, in minutes). */
  gapMinutes: number;
  peak: number;
  peakAtIso: string | null;
  /** Working spans intersecting the window. */
  spans: number;
  buckets: ConcurrencyBucketDTO[];
}
// Hand-duplicated from the server's /api/delegation shaping (which groups
// store.ts DelegationRow into per-parent stacks). Same reason as the concurrency
// DTO above: the shape is the server's, not the store's, so there is no store
// type to `import type` — not because store.ts is unimportable. Keep in sync
// with server.ts.
interface DelegationChild {
  childModel: string;
  costUSD: number;
  totalTokens: number;
  messages: number;
  /**
   * True ONLY for the parent's own main-loop "kept for itself" slice. A same-model
   * subagent is a child with `isSelf=false` even though `childModel === parentModel`,
   * so `childModel === parentModel` is not a reliable self test — use this flag.
   */
  isSelf: boolean;
}
interface DelegationParent {
  parentModel: string;
  /** True for the sentinel unattributable bucket (UNATTRIBUTED_PARENT). */
  unattributed: boolean;
  totalCostUSD: number;
  totalTokens: number;
  ownCostUSD: number;
  ownTokens: number;
  delegatedCostUSD: number;
  delegatedTokens: number;
  /** Self slice first, then child models cost-desc. */
  children: DelegationChild[];
}
interface Delegation {
  /** Echoed window param (minutes, e.g. "60" | "1440" | "10080" | "43200" | "129600", or "weekly"). */
  window: string;
  generatedAt: string;
  /** Real parents cost-desc; the unattributed bucket always sinks last. */
  parents: DelegationParent[];
}
// The server's `/api/session-timeline` envelope: store.ts's `SessionTimeline`
// (whose spans are imported above) plus the ids it wraps them in. Exported for
// the DOM tests that drive `renderSessionTimeline` — it stays HERE rather than
// moving to `agentsheet.ts` with the drill-down, because the chart that reads it
// is not moving anywhere.
export interface SessionTimeline {
  sessionId: string;
  generatedAt: string;
  main: TimelineSpan | null;
  agents: TimelineSpan[];
}
// (`AgentDetail`, the /api/session-agent envelope, moved to `agentsheet.ts` with
// the fetch that asks for it — nothing on this side of the split reads one.)
// Mirrors /api/session-agent-previews: one collapsed line of each subagent's
// delegation prompt, keyed by agent id. Agents whose prompt could not be read
// are simply absent — the timeline treats a missing entry as "no label".
interface AgentPreviews {
  sessionId: string;
  previews: Record<string, string>;
}
// Mirrors the /api/session-prompts envelope (server.ts). `available: true`
// implies a non-empty `prompts`; every other outcome is a 200 with
// `available: false` and a `reason` explaining WHY there is nothing to show.
interface PromptCost {
  mainUSD: number;
  agentsUSD: number;
  totalUSD: number;
  totalTokens: number;
  messages: number;
  /** Distinct subagents that ran in this prompt's window. */
  agentRuns: number;
}
interface SessionPrompt {
  timestamp: string;
  text: string;
  kind: "prompt" | "command" | "peer";
  /** The sending session's name on `kind: "peer"`; null when it sent none. */
  from?: string | null;
  /**
   * The text is INCOMPLETE — what the server read is not all of it.
   *
   * Two causes and the field does not say which, which is why nothing rendering
   * it may name one: the 100k-char cap every prompt text is served under, and
   * the opencode reader's byte budget stopping inside the prompt's own message
   * (a 40-character prompt can arrive with this set).
   */
  truncated: boolean;
  /**
   * The model's LAST prose message before the next prompt — usually how it
   * signed off, but on an interrupted turn whatever narration it had reached.
   * Null (or absent, on an older server) when the turn produced no prose at
   * all: still being worked on, or every assistant entry a tool call.
   */
  reply?: string | null;
  /** The reply was cut at 4k chars. */
  replyTruncated?: boolean;
  /** Cost of the work that FOLLOWED this prompt; null when unattributable. */
  cost?: PromptCost | null;
}
interface SessionPrompts {
  sessionId: string;
  generatedAt: string;
  available: boolean;
  reason?: string;
  /** The LIST is incomplete: byte budget exhausted / >500 prompts. */
  truncation: { byBytes: boolean; byCount: boolean };
  filesMissing: number;
  /** Usage older than the first prompt shown (shed history, resumed work). */
  preFirstPrompt?: PromptCost;
  /** Set instead of the costs when the prompt list is too incomplete to bucket. */
  costUnavailable?: string;
  prompts: SessionPrompt[];
}
// Mirrors the /api/session-handoff envelope (routes.ts): the newest `handoff`
// fence this session's assistant prose printed, verbatim. `available: false`
// (with a `reason`) is the ordinary answer — most sessions never run
// /checkpoint-handoff — and the client renders NOTHING for it: no panel, no
// placeholder. See `collectSessionHandoff` for the contract with the skill.
interface SessionHandoff {
  sessionId: string;
  generatedAt: string;
  available: boolean;
  reason?: string;
  handoff?: string;
  /** When the fence was printed, if its entry carried a timestamp. */
  timestamp?: string;
  /**
   * `byBytes` on a SUCCESSFUL read means a NEWER transcript file was cut short
   * or missing, so this fence is the newest of what could be read rather than
   * the newest there is. Rare (0.03% of sessions) and worth a line on the panel
   * — a stale resume prompt presented as current is the one thing this feature
   * must not do.
   */
  truncation?: { byBytes: boolean };
  filesMissing?: number;
  /** The sessions whose prompt (typed or peer) opens with this handoff, oldest first. */
  ranBy?: Array<{ sessionId: string; at: string; host: string }>;
}
// Mirrors the /api/session-tools envelope (server.ts). `mainToolCounts` is
// ABSENT (not empty) in every branch that could not read the transcript in full
// — `{}` means the main loop genuinely called no tools, a different statement.
interface SessionTools {
  sessionId: string;
  generatedAt: string;
  available: boolean;
  reason?: string;
  mainToolCounts?: Record<string, number>;
  /** Set instead of the counts when the read was too incomplete to trust them. */
  toolCountsUnavailable?: string;
  truncation: { byBytes: boolean };
  filesMissing: number;
}
// Mirrors the /api/session-extras envelope (server.ts). Two facts the store does
// not carry: Claude Code's own session title, and the reasoning-effort mix per
// timeline row. INCOMPLETENESS IS PER READ here, not per response — `main` is
// ABSENT (not `{}`) when the MAIN transcript read fell short, and an agent whose
// own file could not be read is ABSENT from `agents` rather than present-and-
// empty. The summed counters at the bottom are diagnostics; nothing is gated on
// them, because one aged-out `agent-<id>.jsonl` out of 363 must not suppress a
// main-loop map that was read perfectly.
//
// EXTENDS `EffortExtras`, which is `format.ts`'s structural view of the four
// fields the gutter's honesty rules are decided from (`available`, `main`,
// `agents`, `effortUnavailable`). Declared there so a test can state a case
// without fabricating an envelope, and welded here so the two can never drift
// into disagreeing about what the route returns.
interface SessionExtras extends EffortExtras {
  sessionId: string;
  generatedAt: string;
  reason?: string;
  /** Claude Code's own short session title; null when the transcript has none. */
  aiTitle: string | null;
  /** The MAIN read's own counters — what `main`'s presence is keyed on. */
  mainFilesRead: number;
  mainByBytes: boolean;
  truncation: { byBytes: boolean };
  filesMissing: number;
  filesRead: number;
}
interface Summary {
  host: string;
  generatedAt: string;
  allTime: Totals;
  /** Served, and no longer read here — see `renderHeader` on the dropped stat. */
  today: Totals;
  thisWeek: Totals;
  thisMonth: Totals;
  unknownModel: { model: string; tokens: number }[];
  /**
   * Which of the known providers this database holds rows for, minus the
   * host's `hiddenProviders`, in vocabulary order — a fact about the MACHINE and
   * its config, identical on both arms of the switch.
   *
   * OPTIONAL, and the absent case means "assume both": a cached `app.js` against
   * a server older than the field would otherwise hide the switch on the very
   * host that has two corpora, which is a worse failure than offering it on a
   * host with one. See `providerSwitchAvailable`.
   */
  providersPresent?: string[];
}

// The five nodes the shell's HTML provides (see INDEX_HTML in server.ts), bound
// by `mount()` rather than at module scope.
//
// NOT because of the `!`. A non-null assertion is erased at compile time and
// `getElementById` returns null without throwing, so these five lookups were
// never what an importing test choked on — they would simply have bound null.
// What made the import unsurvivable was the boot block that used to sit at the
// bottom of this file: a route render, two polling timers, and (before `pref.ts`)
// three module-scope `localStorage` reads, which THROW outright on an origin
// where the browser has blocked storage. Moving those into `mount()` is the
// whole seam; moving the lookups along with them just keeps the boot in one
// piece and in its original order.
//
// The `!` stays for the reason the lookups always carried one: on the real page
// the shell is above the `<script>` tag, so all five exist by the time anything
// here runs, and every reader below wants `HTMLElement`, not
// `HTMLElement | null`.
let app!: HTMLElement;
let sub!: HTMLElement;
let hstats!: HTMLElement;
let hwindow!: HTMLElement;
let refreshDot!: HTMLElement;

/** Reference count of in-flight background refetches, so the dot stays lit as
 *  long as ANY of them is still running — e.g. the poll and a window toggle
 *  overlapping shouldn't let the faster one turn the dot off early. */
let refreshCount = 0;
function setRefreshing(active: boolean): void {
  refreshCount = Math.max(0, refreshCount + (active ? 1 : -1));
  refreshDot.classList.toggle("active", refreshCount > 0);
}

/** True when a project path is an ephemeral session scratchpad. */
function isScratchpad(p: string): boolean {
  return classifyProject(p).group === SCRATCHPAD_GROUP;
}

// `el` and `projectLabel` moved to `liveview.ts` with the panel that needed
// them there (live-nesting PR 2) and are imported back above — one definition,
// and the extracted module stays free of any import from this file. `getJSON`,
// `errorText` and `gutterAgentType` went to `webshared.ts` for the same reason
// when the drill-down sheet was lifted out, except that those three are shared
// rather than moved: they have callers on both sides of that split.

// The CHART-WIDTH machinery — how wide a chart may lay itself out, and the
// ResizeObserver that re-lays one out when the width available to it changes —
// lives in `chartwidth.ts` and comes back through the import above, on the same
// one-way terms as the panel modules. Nothing was left behind: `chartWidth`
// reads the viewport and the observer's only state is its own disposer map, so
// there was no writer of page state to pin any of it here. `disposeChartWidth`,
// the epsilon and the debounce interval stayed private to that file — only what
// a panel here calls is exported.

// --- Header (totals + unknown-model warning) ---------------------------------

function renderHeader(s: Summary): HTMLElement {
  sub.textContent = `${s.host} · updated ${formatRelative(s.generatedAt)}`;

  // Compact inline totals in the header bar (Week → All time), tokens in the
  // tooltip. "All time" is dimmed — it's context, not something you act on.
  // Week/Month are calendar-anchored (Monday-to-date / 1st-to-date), NOT
  // rolling 7d/30d windows — easy to misread against the Activity window
  // toggle's rolling "7d", so the span is spelled out in the tooltip.
  //
  // THERE IS NO "TODAY" STAT, and that is a width measurement rather than a
  // taste: the overview's header fits on ONE line from 1750px with it and from
  // 1655px without (swept at 1px on the running page, header height against its
  // one-line height, then re-measured after the cut) — 95px, more than any nav
  // pill in here costs, on the one route that carries totals at all.
  // AND NOTHING ELSE ON THIS PAGE STATES TODAY'S SPEND NOW, which is the price
  // that bought those 95px and is recorded rather than glossed: the 5-hour card
  // is a ROLLING window, the by-model chart buckets hourly at the default 7d
  // and only per-model at 30d, and the overview has no daily bars (they were
  // deleted — see the note above `renderChart`'s caller). `/api/summary` still
  // serves `today`, so a future site can read it; the header is not that site.
  const stat = (label: string, t: Totals, span: string, dim = false) =>
    el(
      "div",
      { class: dim ? "hstat dim" : "hstat", title: `${span} · ${formatTokens(t.totalTokens)} tokens` },
      el("div", { class: "label" }, label),
      el("div", { class: "val" }, formatUsd(t.costUSD)),
    );
  hstats.replaceChildren(
    stat("Week", s.thisWeek, "Calendar week: Monday to today"),
    stat("Month", s.thisMonth, "Calendar month: 1st to today"),
    stat("All time", s.allTime, "All recorded usage", true),
  );

  const wrap = el("div", {});
  if (s.unknownModel.length) {
    const total = s.unknownModel.reduce((n, u) => n + u.tokens, 0);
    const names = s.unknownModel.map((u) => u.model).join(", ");
    wrap.append(
      el(
        "div",
        { class: "warn" },
        `⚠ Unknown-model bucket: ${formatTokens(total)} unpriced tokens ` +
          `(${names}). These are counted at $0 — add pricing to include them.`,
      ),
    );
  }
  return wrap;
}

// --- Realtime usage limits: the state-bound half ------------------------------
//
/**
 * THE THREE CARDS' LABELS, in the order the grid draws them, spelled ONCE.
 *
 * They are built in two places now — the measured cards below, and the `n/a`
 * placeholders `renderLimits` draws under a provider with no quota to report —
 * and the switch's own acceptance rule is that flipping it changes what a panel
 * COUNTS and never which panels there are. Two independent lists of these
 * strings is exactly how a "Weekly · all models" would quietly become a
 * "Weekly" on one of the two paths.
 *
 * `[1]` is the Fable card's ESTIMATE label. Its bootstrap branch (no estimate
 * yet, so nothing to be a percentage of) says "Fable 5 this week" instead and
 * keeps its own literal — that branch only ever appears with real data behind
 * it, which is the one state the placeholders are not standing in for.
 */
const LIMIT_CARD_LABELS = [
  "5-hour session",
  "Fable 5 weekly",
  "Weekly · all models",
] as const;

/**
 * Which `LIMIT_CARD_LABELS` slot the opencode budget gauge replaces: the Fable
 * one. An index into that array rather than a second list, so a label added or
 * reordered there moves this with it. See the branch in `renderLimits` for why
 * it is Fable's slot and not the first.
 */
const OPENCODE_BUDGET_SLOT = 1;


// The cards, the pacing prose and the burn-up chart live in `limitspanel.ts`.
// What is left here is five functions, and only ONE of them is pinned here by
// the language: `submitCalibration` ASSIGNS `limits`, `weeklySeries`,
// `fiveHourSeries` and `calHistory` — the bindings the overview fetch owns — and
// an ES module cannot assign through an imported binding. `renderLimits` and
// `fableCard` only READ those bindings and `calibrateControl` touches none of
// them; all three stay as `submitCalibration`'s call chain, which is a judgement
// about where the seam is rather than something the module system forced.
// `wireLimitStrip` is the fifth and is here for a different reason again — it
// reads `carriedOpenCards`, `cardLabel` and `LIMIT_CARD_NA_CLASS`, all local.

/**
 * The prefix every Fable model id starts with — the client half of the server's
 * `FABLE_MODEL_LIKE` (`claude-fable%`), which is what decides which spend the
 * Fable gauge above the chart is counting. A LITERAL rather than an import:
 * `limits.ts` reaches `node:fs` through `ratelimits.ts`, and nothing in this
 * bundle may. `test/webclient.test.ts` pins the two against each other, since a
 * silent disagreement here draws a curve for a different set of models than the
 * number it is scaled to.
 *
 * Here rather than in `limitspanel.ts` because `fableCard` — its only caller —
 * is here.
 */
export const FABLE_MODEL_PREFIX = "claude-fable";

/**
 * The Fable card: Fable has a separate weekly cap the status line does NOT
 * expose (only Claude Desktop does). With a calibrated budget it renders as an
 * estimated gauge (dashed "estimated" badge); without one it shows consumption.
 *
 * The recalibrate affordance is the BADGE ITSELF (see `calibrateControl`), which
 * costs what the note line it replaced used to buy: this file argues in three
 * other places that a `title` is not reachable on a phone, and on the estimate
 * card the only signals that the badge is a control are `:hover` and that title.
 * A touch reader sees the same dashed pill as before and no words anywhere
 * saying a reading can be entered. Taken deliberately, by the person who reads
 * this dashboard daily, against a corner that has room for the badge or a label
 * beside it but not both (the measurement is on `calibrateControl`). The
 * bootstrap card — no estimate, no badge — keeps visible wording, which is the
 * half that has to survive: without it there is no path to a first estimate.
 */
function fableCard(
  f: Limits["fable"],
  weekly: LimitWindow | null,
  quietHours: Limits["quietHours"],
  /** The shared weekly series — `renderLimits`' own, injectable for its tests. */
  series: RecentModelSeries | null = weeklySeries,
  /** False for the work subscription: the one stored budget is the personal cap's. */
  calibratable = true,
): HTMLElement {
  const share = Math.round(f.costShare * 100);
  const est = f.estimate;
  let card: HTMLElement;
  // The calibration control rides in the card's CORNER — including the badge,
  // which on the estimate card IS the control. It used to be appended as a note
  // line under the pace verdict, and that line was the only thing making the
  // Fable column taller than the two beside it: every other card ends at its
  // verdict. `calibrateControl` owns both shapes and the measurement behind
  // them; this call is the same in either branch.
  const cal = calibratable ? calibrateControl(f) : undefined;
  // The Fable card's burn-up chart. It is the weekly treatment with three
  // substitutions, every one of them forced by what a Fable estimate IS:
  //
  //   * the estimate is not a `LimitWindow` — no `resetsAt`, no
  //     `usedPercentage`. The percentage is `estimatedUsedPercentage`, and the
  //     reset comes from the weekly window, which Fable already borrows for its
  //     pacing (it resets on the same boundary). Hence the parameter: without a
  //     live weekly window there is no reset instant, so there is no x-axis and
  //     no chart — which is a different null rule from "no snapshot", because
  //     `sevenDay` goes null the moment its raw reset has passed while
  //     `estimate.pace` survives on the rolled-forward one.
  //   * `modelFilter`, and it is not optional here: the chart sums every model
  //     in a bucket, so the shared weekly series would draw the ACCOUNT's week
  //     under a Fable cap — right numbers at the head, wrong shape everywhere
  //     else. Same series object as the weekly card, one request.
  //   * no underlay. This card sits in the ~300px half-slot, where the weekly
  //     series' 169 hourly columns are ~1.3px each with a 0.45px gap — a smear,
  //     not texture. (Sharing the series is what rules out a coarser bucket.)
  //     The curve is the reading; the night shading stays, since it is what
  //     makes a flat stretch read as a night rather than a stall.
  //   * no `band`, and this one is a SAFETY decision rather than a layout one.
  //     Every coverage figure behind the band's width was measured on the
  //     all-models weekly window; this curve runs the same model against a
  //     calibrated `(budget − offset)/100` divisor whose landing error has never
  //     been backtested, so a band here would be a measured-looking claim with
  //     no measurement under it. Belt and braces: the server also withholds
  //     `p10`/`p90` from this projection (`src/limits.ts`), and
  //     `test/limits.test.ts` pins that half — so omitting the flag here is the
  //     second of two independent gates, not the only one.
  //
  // …and one case where the chart is WORSE than the bar it replaces — see
  // `limitspanel.ts`'s `fableChartSuppressed`.
  const chart =
    est && weekly && !fableChartSuppressed(f)
      ? whenChart(series, {
          reset: weekly.resetsAt * 1000,
          usedPct: est.estimatedUsedPercentage,
          pace: est.pace,
          modelFilter: FABLE_MODEL_PREFIX,
          // A Fable-only reset narrows this window past the shared series'
          // start; the spend before it is no longer on Anthropic's meter.
          fromMs: f.fableReset ? Date.parse(f.windowStart) : undefined,
          shading: true,
          // The ranges are ACCOUNT-level — whether you were at the keyboard is
          // not a per-model fact — so this card shades the same nights as the
          // weekly one, off the same top-level field. Its own projection carries
          // an identical copy and is ungated; reading the shared field anyway is
          // what keeps the two cards from ever disagreeing.
          dark: quietHours,
          underlay: false,
        })
      : null;
  const legend = chart ? whenLegend(chart.marks) : null;
  if (est) {
    card = limitCard({
      label: LIMIT_CARD_LABELS[1],
      corner: cal,
      usedPct: est.estimatedUsedPercentage,
      approx: true,
      projectedPct: est.pace?.projectedEndPercentage ?? null,
      tickFraction: est.pace?.elapsedFraction ?? null,
      chart: chart?.node ?? null,
      // With a calibration offset the bar % is not spent/budget (the line
      // doesn't pass through the origin), so avoid the "$X of $Y" fraction
      // framing and state spend, remaining, and the 100% mark plainly.
      notes: [
        // The key first, immediately under the chart it describes — the order
        // `limitspanel.ts`'s `windowCard` uses for the same pair.
        ...(legend ? [legend] : []),
        est.offsetUSD && est.offsetUSD > 0
          ? `${formatUsd(f.fableCostUSD)} spent · ≈ ${formatUsd(est.estimatedRemainingUSD)} ` +
            `left of ~${formatUsd(est.budgetUSD)} at 100%`
          : `${formatUsd(f.fableCostUSD)} of ~${formatUsd(est.budgetUSD)} · ` +
            `≈ ${formatUsd(est.estimatedRemainingUSD)} left`,
        // Fable shares the all-models weekly reset, so it paces the same way —
        // against the same countdown, on its own (estimated) budget line.
        ...(est.pace ? paceNotes(est.pace) : []),
        // Why this window is shorter than the weekly one beside it.
        ...(f.fableReset ? [`Fable reset ${formatRelative(f.windowStart)} · its window starts there`] : []),
      ],
      title:
        `${formatTokens(f.fableTokens)} tokens · ${share}% of your ` +
        (f.fableReset ? "spend since the Fable reset" : "weekly spend"),
    });
  } else {
    card = limitCard({
      label: "Fable 5 this week",
      corner: cal,
      value: formatUsd(f.fableCostUSD),
      notes:
        f.fableCostUSD > 0
          ? [
              `${formatTokens(f.fableTokens)} tok · ${share}% of ` +
                (f.fableReset ? "spend since the Fable reset" : "weekly spend"),
            ]
          : ["No Fable 5 usage this window."],
    });
  }
  return card;
}

/**
 * POST one Desktop reading; the server refits the window's line, persists it,
 * and returns the fresh limits payload. Re-render in place from that payload —
 * only the history panel and the weekly chart's series need an extra fetch; the
 * rest of the overview caches are untouched (no reason to refetch
 * summary/projects/etc.).
 *
 * EVERY SERIES HAS TO COME WITH IT. A card draws two things on one set of axes:
 * the measured curve, from its series, and the projection, from `limits`.
 * Replacing only the second on a tab that has been open for a while leaves the
 * projection's head at a fresh `now` and the measured curve's head wherever the
 * last poll left it — a visible gap between two marks that are supposed to meet
 * at the head circle, on the one code path a user triggers by hand and then
 * stares at.
 *
 * BOTH series, not just the weekly one. It was the weekly card's alone when the
 * weekly card was the only one with a chart; the 5-hour card now has its own
 * series and the same head circle, and refetching one of the two leaves the
 * other with exactly the gap this exists to close. (The Fable card shares the
 * weekly series, so it is covered by that fetch.) Issued together — they are
 * independent requests and the user is waiting on a click.
 */
/**
 * The weekly card's counter-reset line, in one of two shapes or none:
 *
 *   - a DROP the gauge record has seen and nobody has confirmed — "counter
 *     dropped 58% → 1% 11h ago — a mid-window reset?" with a one-click
 *     confirm. The record already opened a fresh run at the drop
 *     (`recordGaugePoint`); until it is declared, every weekly figure still
 *     counts the spend before it and the selector can hand the card a
 *     pre-reset percentage from an idle host;
 *   - a DECLARED reset — "counters reset 12h ago · the window starts there" —
 *     so the reader knows why the weekly window is shorter than seven days.
 *
 * Nothing in the ordinary week. Rides as a `.limit-note` under the verdict,
 * the same slot the pace notes take, and the confirm is a `.cal-btn` so the
 * card's two controls look alike.
 */
function resetNotice(l: Limits): HTMLElement | null {
  const r = l.weeklyReset;
  if (!r) return null;
  if (r.suggested) {
    const sug = r.suggested;
    const note = el(
      "div",
      { class: "limit-note reset-note" },
      (sug.fromPct === null
        ? `counter dropped to ${Math.round(sug.toPct)}% `
        : `counter dropped ${Math.round(sug.fromPct)}% → ${Math.round(sug.toPct)}% `) +
        `${formatRelative(sug.seenAt)} — a mid-window reset? `,
    );
    const btn = el("button", { class: "cal-btn", type: "button" }, "Mark reset");
    btn.title =
      `Restart the weekly window at ${new Date(sug.at).toLocaleString()} ` +
      `(the last reading before the drop). Confirm against Claude Desktop first.`;
    // The other reading of the same drop: Anthropic restarted the FABLE meter
    // alone, and the all-models counter fell by Fable's share. Declaring that
    // narrows only the Fable gauge's window and retires this suggestion.
    // Only from a server that knows the scope (it ships `fableDeclared`): an
    // older one ignores `scope` and would declare an ALL-MODELS reset.
    const fableBtn = el("button", { class: "cal-btn", type: "button" }, "Fable reset");
    fableBtn.title =
      `Only Fable was reset: restart the Fable gauge at ${new Date(sug.at).toLocaleString()} ` +
      `and leave the weekly window alone. Confirm against Claude Desktop first.`;
    const err = el("span", { class: "cal-err" });
    const wire = (b: HTMLButtonElement, scope: "weekly" | "fable") => {
      b.onclick = async (ev) => {
        ev.stopPropagation();
        btn.disabled = fableBtn.disabled = true;
        err.textContent = "";
        try {
          await submitReset(sug.at, scope);
        } catch (e) {
          err.textContent = (e as Error).message;
          btn.disabled = fableBtn.disabled = false;
        }
      };
    };
    wire(btn as HTMLButtonElement, "weekly");
    wire(fableBtn as HTMLButtonElement, "fable");
    if ("fableDeclared" in r) note.append(btn, " ", fableBtn, " ", err);
    else note.append(btn, " ", err);
    return note;
  }
  if (r.declared) {
    return el(
      "div",
      { class: "limit-note reset-note" },
      `counters reset ${formatRelative(r.declared.at)} · the window starts there`,
    );
  }
  return null;
}

/**
 * Declare the reset the card suggested (`resetNotice`). The instant is sent
 * EXPLICITLY — the one the button's title showed — rather than left for the
 * server to re-derive: a second drop landing between render and click would
 * otherwise be confirmed under the first one's wording. The response is GET's
 * whole limits payload — same as a calibration — and the weekly series is
 * refetched because its window start has just moved. Simpler than
 * `submitCalibration` on purpose: there is no draft to carry, and a second
 * click while one is in flight is refused by the disabled button.
 */
async function submitReset(at: string, scope: "weekly" | "fable" = "weekly"): Promise<void> {
  const r = await fetch("/api/limits/reset", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ at, scope }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as any)?.error ?? `HTTP ${r.status}`);
  // The answer is the personal payload: a switch to the work view mid-flight
  // must not paint it there.
  if (quotaProvider() !== DEFAULT_PROVIDER) return;
  limits = body as Limits;
  const wk = await getJSON<RecentModelSeries>(weeklySeriesUrl()).catch(() => null);
  if (quotaProvider() !== DEFAULT_PROVIDER) return;
  if (wk) weeklySeries = wk;
  void renderRoute();
}

async function submitCalibration(pct: number, submitId: number): Promise<void> {
  const r = await fetch("/api/limits/calibrate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pct }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as any)?.error ?? `HTTP ${r.status}`);
  // LATEST ISSUED WINS, the same rule `overviewReq`, `routeReq` and the project
  // Stats tab's `req` already run on, and for the same reason: everything below
  // this line is a WRITE to shared page state — the limits payload, both
  // series, the history — and two of these can be in flight at once (see
  // `CalDraft.submitId`). Ungated, whichever response arrived LAST won, so the
  // Fable card settled on the calibration count and curve of the reading the
  // reader had abandoned: measured on the running dashboard as `calibrated ×9`
  // reverting to `calibrated ×1` when the stale 200 landed second.
  //
  // COMPARED AGAINST WHAT HAS ALREADY BEEN APPLIED, not against the draft. By
  // the time a stale response arrives the draft it would have been measured
  // against is usually gone — cleared by the newer save that already landed —
  // so "is anyone still waiting on a newer id" answers `no` and lets the stale
  // one through. This is the ordering that was actually measured.
  //
  // It also makes the id counter's monotonicity load-bearing rather than merely
  // tidy: these ids are compared by ORDER here, not only by equality — which is
  // why the issuer AND the watermark live in one closure with nothing to
  // rewind. See `calSubmit`.
  if (!calSubmit.wins(submitId)) return;
  // The personal payload, as in `submitReset`: not painted into the work view.
  const personalView = quotaProvider() === DEFAULT_PROVIDER;
  if (personalView) limits = body as Limits;
  // THE DRAFT IS SPENT THE MOMENT THE POST LANDS, before the three refetches
  // below and not after them. They are the "extra" half of this function (see
  // the bargain below) and one of them was not wrapped: a calibration written
  // on the server, followed by a failing history fetch, threw past the clear
  // and left the reader with a form that re-opened on every rebuild, pre-filled
  // with a number that had ALREADY been saved.
  //
  // …IF IT IS STILL THIS SUBMIT'S, the same ownership question the failure path
  // asks. A reader who decides a slow save has hung, presses Cancel, re-opens
  // the form and types the reading they actually mean is holding a draft that
  // this response has no claim on — clearing it unconditionally threw their new
  // number away when the old 200 arrived, leaving the abandoned value as the
  // one written to the database and nothing on screen to say so.
  //
  // A SAVE THE READER DID NOT CANCEL still closes its form, even if they typed
  // further while it flew (a keystroke keeps the id, deliberately — see
  // `oninput`). That is the ordinary "the thing you asked for finished" case,
  // and an unsubmitted edit does not outlive the form it was typed into.
  if (calDraft?.submitId === submitId) calDraft = null;
  if (!personalView) return;
  // Same bargain as `loadOverview`: the chart is an extra on a gauge that works
  // without it, so a failed refetch keeps the series we already had rather than
  // failing the calibration the user actually asked for.
  const [wk, fh] = await Promise.all([
    getJSON<RecentModelSeries>(weeklySeriesUrl()).catch(() => null),
    getJSON<RecentModelSeries>(fiveHourSeriesUrl(limits)).catch(() => null),
  ]);
  if (quotaProvider() !== DEFAULT_PROVIDER) return;
  if (wk) weeklySeries = wk;
  if (fh) fiveHourSeries = fh;
  // …and the history is an extra too, so it takes the same catch as the two
  // above rather than being the one fetch that can fail the whole call.
  //
  // DEFENSIVE NOW, AND UNPINNED: it was added for a measured bug — a history
  // fetch that threw past the draft clear left a form re-opening forever with a
  // number already saved — and the clear has since moved above these three
  // fetches, so that path cannot recur. What is left if this catch goes is one
  // skipped repaint (the caller's own catch swallows the throw and the card
  // waits for the next tick), which no test can see. Kept because a failed
  // extra should not cost the repaint of a calibration that landed.
  const hist = await getJSON<{ weeks: CalWeek[] }>("/api/limits/calibration").catch(() => null);
  if (hist) calHistory = hist.weeks;
  void renderRoute();
}

/**
 * THE HALF-TYPED CALIBRATION, carried across a rebuild the way an open card and
 * the focus are.
 *
 * The form is built by a click and lives only in the DOM, so the 60s refresh —
 * which rebuilds every panel — used to take a number the reader was in the
 * middle of typing. The first fix was a GUARD (`isCalibrating()`, in the tick's
 * guard list) and a review measured what it actually bought: a reader who opens
 * the form and walks away, or whose Save FAILS (the error path leaves the input
 * up), stops the dashboard refreshing for good — 0 requests in 135s, then in
 * 205s, with no sign on the page that anything is paused. A three-line inline
 * form ~950px down a phone page is not the search palette; nobody knows it is
 * holding the page.
 *
 * A draft has none of that: nothing is deferred, so nothing can starve, and the
 * value survives the tick, the `visibilitychange` refresh and any other rebuild
 * alike — which the guard never did (it was only ever on the 60s timer).
 *
 * MODULE STATE, not read off the DOM like `carriedOpenCards`. The open cards ARE
 * an attribute on nodes the rebuild copies from; a typed value is a keystroke,
 * and the one rebuild that must not restore it — the one at the end of a
 * SUCCESSFUL save — is indistinguishable from the others by looking at the page.
 *
 * ALL THREE FIELDS, because the form's state is not only what was typed and a
 * rebuild takes whatever is left behind on the nodes:
 *   * `error` — a review measured the first version, which carried the value
 *     alone: press Save against a 500, look away, and the tick hands back the
 *     rejected number with the complaint deleted, which reads exactly like a
 *     value that has not been submitted yet. Worse when the rejection lands
 *     AFTER the rebuild, where the closure's error span is detached and the
 *     reader gets no feedback at all (`paintDraft` writes to whichever
 *     pair is on the page).
 *   * `submitId` — the disabled Save lived only on the node too, so a tick
 *     inside the 1-3s of a slow POST handed back an ENABLED Save with the
 *     number still in the field. One reader intent, two calibration points
 *     written to the production database. The id refuses the second submit,
 *     re-renders the button disabled, and tells two overlapping saves apart;
 *     it is documented on the field itself.
 * Written on input, cleared by Cancel, Escape, a save that lands, and leaving
 * the overview (`renderRoute` — a form built by a click does not outlive the
 * page it was clicked on, which is the one thing the DOM-only version got for
 * free and module state has to pay for).
 */
interface CalDraft {
  value: string;
  error: string;
  /**
   * The id of the save in flight for THIS draft, or null when none is.
   *
   * AN IDENTITY, NOT A BOOLEAN, and the difference is a response that lies. Two
   * POSTs can be open at once — the reader who decides a slow save has hung,
   * cancels, re-opens and saves again is exactly the reader the guards were
   * written for, and Cancel clears the flag on the way. With a boolean, the
   * ABANDONED request's rejection then answered for the live one: measured, the
   * new reading was written to the database and the reader was shown `boom`
   * about the request they had walked away from, with Save re-enabled and the
   * flag clear — so the obvious next press wrote a third point for one reading.
   * Both guards below are asking "is this response still the one being waited
   * on"; only an id can answer that.
   */
  submitId: number | null;
}
let calDraft: CalDraft | null = null;
/**
 * The identity and the ordering of calibration saves, in one closure with no
 * bindings for anything else to touch.
 *
 * TWO HALVES OF ONE INVARIANT, and they were separate for exactly one round:
 * `next()` hands out `CalDraft.submitId`, which tells two in-flight saves apart
 * (see the field), and `wins()` is the latest-issued-wins watermark that keeps
 * a stale response from painting over a newer one (see `submitCalibration`).
 * Both depend on the ids never rewinding.
 *
 * A CLOSURE SO THAT "NEVER REWOUND" IS ENFORCED BY SCOPE. The obvious place to
 * write a rewind is `resetCalibrationDraft`, a few lines below, which is the
 * function a route change calls — and a review measured what that costs. Adding
 * it to the ISSUER alone aliases the id of a save still running across a
 * navigation, so the abandoned response answers for the next one; adding it to
 * the WATERMARK alone is worse, because then every subsequent save's id falls
 * below the watermark and ordinary uncontested calibrations are discarded
 * silently — the form never closes, the card never repaints, and the suite
 * stays green. The first version of this scoped the issuer and left the
 * watermark a module `let` three lines away, which fixed one of those two.
 *
 * `>=` rather than `>`: a response's own id can never already equal the
 * watermark (only this function advances it, and only past its own id), so the
 * two spellings are equivalent — the loose one says "no older answer wins",
 * which is the rule.
 */
const calSubmit = (() => {
  let issued = 0;
  let applied = 0;
  return {
    /** The id for a save about to be sent. */
    next: () => ++issued,
    /**
     * Is this response still the newest? Advances the watermark if so.
     *
     * `>=` also makes this IDEMPOTENT — asked twice about one id it answers
     * yes twice, where `>` would report a caller's own winning response as
     * superseded on a second look. For a method that tests and mutates in one
     * breath that is the safer of two otherwise equivalent spellings.
     */
    wins: (id: number) => id >= applied && ((applied = id), true),
  } as const;
})();

/**
 * Drop the draft. Exported for `test/webclient.test.ts`, which needs it for the
 * reason every module-level `let` in this file needs one: a case that leaves a
 * draft behind makes every later case render a form where the link should be,
 * which reads as unrelated failures rather than as one. (`setLiveNarration` and
 * `setCodexCard` are reset in a `beforeEach` for exactly this.)
 */
export function resetCalibrationDraft(): void {
  calDraft = null;
}

/**
 * The Fable card's calibration control, whole: the opener, the inline form it
 * expands into, and the draft that survives a rebuild. It goes in the card's
 * corner (`limitCard`'s `corner`). Fable drifts against Desktop constantly, so
 * this stays one click away instead of buried in the config file.
 *
 * THE OPENER IS THE BADGE where there is one. All measurements below are on the
 * live page at 1440px with the Codex card on — the tightest real layout, four
 * cards of 294px — and `.limit-top` there is 275.2px wide:
 *
 *   label "FABLE 5 WEEKLY" 106.3 + 8 gap  ->  160.9 left for the corner
 *   badge  69.9 ("estimated") / 70.3 ("calibrated")
 *   link  87.6 ("enter Desktop %")
 *
 * So a link BESIDE the badge is 87.6 + 6 + 70.3 = 163.9 against 160.9 — over by
 * 3.0px, which wrapped the header to two lines and pushed this card's chart a
 * line below its neighbours': the misalignment the move exists to remove. (The
 * 6 is `.cal-wrap`'s own column-gap, not `.limit-top`'s 8 — the link and badge
 * would be siblings INSIDE the corner. Getting that wrong reads the margin as
 * 5.0px and would tell the next reader that trimming 4px of link text buys
 * room it does not.) The
 * badge absorbs the click instead. It is already the element that says the
 * number is estimated, and the form corrects exactly that.
 *
 * What that costs is real and is recorded on `fableCard`: on a phone nothing
 * says the badge is a control. The shape WITHOUT an estimate has no badge to
 * absorb anything and an empty corner besides, so it keeps the visible wording
 * — and it must, being the bootstrap state: a fit alone can supply the budget
 * (`src/limits.ts` takes `fit?.budgetUSD ?? fableWeeklyBudgetUSD`), so it is the
 * one path by which a reader with nothing configured reaches a first estimate.
 */
function calibrateControl(f: Limits["fable"]): HTMLElement {
  const wrap = el("div", { class: "cal-wrap" });
  const cal = f.calibration;
  const est = f.estimate;
  const opener = est
    ? el(
        "a",
        { class: "badge est cal-open" },
        est.source === "calibrated" ? "calibrated" : "estimated",
      )
    : el("a", { class: "cal-open" }, "enter Desktop %");
  // What the opener does, plus how the current line was learned. The second
  // half was a VISIBLE prefix on the old note line ("calibrated ×3 · last 2h
  // ago (97%) · ") and is a hover now: the corner is a one-line slot, and that
  // string is wider than the card. The first half is why the title is set even
  // when there is nothing to report — on the estimate card the badge is the
  // only affordance, and it does not look like one.
  const meta =
    cal && cal.points > 0
      ? `calibrated ×${cal.points}` +
        (cal.lastAt ? ` · last ${formatRelative(cal.lastAt)} (${cal.lastPct}%)` : "")
      : "";
  opener.title = `Calibrate: enter the % Claude Desktop shows${meta ? `\n${meta}` : ""}`;
  const idle = () => {
    calDraft = null;
    wrap.replaceChildren(opener);
  };
  /**
   * Put the draft's error and in-flight state onto the form the reader is
   * actually looking at.
   *
   * WHICH IS NOT NECESSARILY THIS CLOSURE'S. A POST takes one to three seconds
   * and a rebuild can land inside that window, which detaches the nodes below
   * — so the first version of this wrote the failure message, and then the
   * re-enabled Save, onto elements in no document at all. Pressing Save then
   * produced no feedback whatsoever: measured with the calibrate POST stubbed
   * to 500 across a rebuild. The `?? fallback` arm is the ordinary case where
   * nothing was replaced.
   */
  const paintDraft = (fallback: { err: HTMLElement; save: HTMLElement }) => {
    // ANCHORED TO THIS CONTROL WHILE IT IS ON SCREEN, and only then widened to
    // the document. The wide query answers "the form the reader can see" with
    // "the FIRST one in the document", which is the same thing exactly as long
    // as one limits panel is connected at a time — true today (both callers of
    // `renderLimits` build detached and swap atomically) and not something this
    // line should be quietly assuming on its own. NOT PINNED, and it cannot be
    // while that holds: with one panel connected both spellings pick the same
    // node, so a mutation of this line survives the suite by construction.
    const scope: ParentNode = wrap.isConnected ? wrap : document;
    const err = scope.querySelector<HTMLElement>(".cal-err") ?? fallback.err;
    const save = scope.querySelector<HTMLElement>(".cal-save") ?? fallback.save;
    err.textContent = calDraft?.error ?? "";
    if (calDraft?.submitId != null) save.setAttribute("disabled", "");
    else save.removeAttribute("disabled");
  };
  /**
   * Open the form. `focus` is false for the one caller that is not a click: a
   * rebuild restoring a draft must not TAKE the keyboard — the reader may have
   * typed a number and tabbed on, and the page-wide `restoreFocus` puts the
   * caret back when they had in fact left it here.
   *
   * SAID PLAINLY: today that flag is belt to a brace. Every rebuild builds this
   * panel DETACHED (`renderRoute` before its `app.replaceChildren`, the Codex
   * switch before its `replaceWith`), and `focus()` on a detached element is a
   * no-op — so passing `true` here would currently change nothing, and a
   * mutation of it survives the suite. It stays because the day one caller
   * rebuilds in place is the day the reader loses their caret to a form they
   * had already left, and because the link's own click DOES need the focus.
   */
  const edit = (draft: CalDraft, focus: boolean) => {
    const input = el("input", {
      type: "number",
      min: "0.5",
      max: "100",
      step: "0.5",
      placeholder: "97",
      class: "cal-input",
      // The visible "Desktop shows …" prefix is gone with the note line — the
      // corner has room for the control OR a sentence introducing it, not both.
      // The label survives here, where a screen reader still reads it.
      "aria-label": "Claude Desktop's Fable weekly percentage",
      title: "Claude Desktop's Fable weekly percentage",
    }) as HTMLInputElement;
    input.value = draft.value;
    // Classed so `paintDraft` can find the pair that is on the page.
    const save = el("button", { class: "cal-btn cal-save" }, "Save");
    const cancel = el("button", { class: "cal-btn" }, "Cancel");
    // Classed so `paintDraft` can find the pair that is on the page, and built
    // with NO CHILD when there is nothing to say: `.cal-err:empty` is what keeps
    // a silent span off its own flex line, and that rule reads child nodes, not
    // rendered text. Chrome does forgive `append("")` (measured: a zero-length
    // text node still matches `:empty`), so this is insurance rather than a
    // fix — but a single SPACE does not match, which is how close the failure
    // sits: a blank 20px line under every open form. `test/webclient.test.ts`
    // pins the emptiness both ways, since neither spelling shows up in a
    // layout-free test on its own.
    const err = draft.error
      ? el("span", { class: "cal-err" }, draft.error)
      : el("span", { class: "cal-err" });
    if (draft.submitId !== null) save.setAttribute("disabled", "");
    const submit = async () => {
      // A REBUILD RE-ENABLES THE BUTTON, so the flag and not the attribute is
      // what stops a second POST: the disabled Save the first press produced
      // may have been replaced by a fresh, enabled one while the request was
      // still in flight. Two POSTs from one reading is two calibration points.
      if (calDraft?.submitId != null) return;
      const pct = Number(input.value);
      if (!(pct > 0 && pct <= 100)) {
        calDraft = { value: input.value, error: "% must be 0–100", submitId: null };
        paintDraft({ err, save });
        return;
      }
      const mine = calSubmit.next();
      calDraft = { value: input.value, error: "", submitId: mine };
      paintDraft({ err, save });
      try {
        await submitCalibration(pct, mine);
      } catch (e) {
        // ONLY IF THE DRAFT IS STILL THIS SUBMIT'S. A POST takes one to three
        // seconds and the reader can do two things inside that window that make
        // this rejection none of their business any more, both measured:
        //   * CANCEL or ESCAPE (`idle()` nulls the draft) — the unconditional
        //     version re-armed it, so the form the reader had dismissed came
        //     back on the next tick carrying an error about a save they had
        //     already walked away from;
        //   * dismiss, re-open, and type a NEW reading — the unconditional
        //     version then wrote this closure's stale `input.value` over it, so
        //     the next tick silently replaced the number on screen with the old
        //     one, and the next Save would have submitted a value nobody typed.
        // A keystroke that does NOT dismiss the form leaves the id alone (see
        // `oninput`), so the ordinary "typed while it flew" case still gets its
        // error — against the value the reader now has, not this one. And a
        // SECOND save started after a cancel owns the draft instead, so this
        // request's failure says nothing about it.
        if (calDraft?.submitId !== mine) return;
        calDraft = {
          value: calDraft.value,
          error: String((e as Error).message ?? e),
          submitId: null,
        };
        paintDraft({ err, save });
      }
    };
    // Every keystroke, so what comes back after a rebuild is what was typed —
    // and the complaint about the LAST value goes with the keystroke that
    // answers it.
    //
    // WHAT THIS DOES NOT CARRY, measured in Chrome rather than assumed: a
    // `type=number` input sanitises `.value` to "" while the content is not yet
    // a valid number, so a tick that lands between the `.` and the `5` of
    // "97.5" hands back an empty box rather than "97." — `{"6.":"", "6.5":"6.5",
    // "-":""}`. The form is still open and the reader retypes two characters;
    // the alternative is a text input and hand-rolled numeric behaviour on a
    // control that exists to take one number.
    input.oninput = () => {
      calDraft = {
        value: input.value,
        error: "",
        // A KEYSTROKE IS NOT A DISMISSAL. Written as a bare `false` first, and
        // that quietly handed back the double-submit this flag exists to stop:
        // the re-entry guard above reads it, so one character typed while the
        // POST was in flight re-enabled Enter — measured on the live page, two
        // POSTs from one reading — and the next rebuild drew an enabled Save
        // for the reader to press again. Only Cancel, Escape and a landed save
        // end a submission.
        submitId: calDraft?.submitId ?? null,
      };
      // AND PAINT IT, or the sentence above is only true of the draft. Clearing
      // the field alone left the message on screen until an unrelated 60s
      // rebuild happened to redraw it — measured: after typing a valid 50 over
      // a rejected 555, `.limit-top` stayed 43px and all four cards 333. That
      // was cheap when the error sat on a note line at the bottom of the card;
      // in the header it holds every card 20px tall and this one's gauge 20px
      // below its neighbours', for a complaint the reader has already answered.
      paintDraft({ err, save });
    };
    save.onclick = () => void submit();
    cancel.onclick = idle;
    input.onkeydown = (e) => {
      if (e.key === "Enter") void submit();
      if (e.key === "Escape") idle();
    };
    // No literal spaces between the children: this wrapper is a flex row now,
    // where a text node of whitespace is a flex item that collapses to nothing.
    // The gap does the spacing.
    wrap.replaceChildren(input, "%", save, cancel, err);
    if (focus) input.focus();
  };
  opener.onclick = () => {
    // A click on the opener is a fresh form, and an empty draft to go with it —
    // the reader asked for this one, so it does not inherit an old value.
    calDraft = { value: "", error: "", submitId: null };
    edit(calDraft, true);
  };
  if (calDraft === null) idle();
  else edit(calDraft, false);
  return wrap;
}

/**
 * Snapshots older than this read as stale (no active session refreshing them).
 *
 * Here rather than in `limitspanel.ts` because `renderLimits` — its only caller
 * — is here.
 */
const STALE_SECONDS = 15 * 60;

/** A limit card's identity across a rebuild: the label it draws ("5-hour session"). */
const cardLabel = (card: Element): string =>
  card.querySelector(".limit-label")?.textContent ?? "";

/**
 * Which limit cards are open ON THE PANEL CURRENTLY ON SCREEN, or null when
 * there is none — the first paint, and the only time the weekly-open default
 * below is the right answer.
 *
 * READ OFF THE DOCUMENT rather than kept in a module-level `let`, and that is
 * the whole reason this is three lines instead of a state machine: `data-open`
 * is set by a delegated listener on nodes this function's caller is about to
 * replace, so the DOM is already the record. A parallel `let` would be a second
 * record to keep in step with the taps, and it would have to be reset on every
 * route change to avoid re-opening a strip the reader never touched.
 *
 * Nothing here is phone-only: `data-open` is inert above 560px (no rule outside
 * the media query reads it), so carrying it on a desktop costs nothing and
 * spares this the re-arming a `matchMedia` gate would need on every rotation.
 *
 * "A PANEL WITH NO CARDS IN IT" IS NOT A PANEL THE READER HAS TOUCHED, and the
 * distinction is load-bearing rather than defensive: with no snapshot yet this
 * function's own caller returns early with a `.limits-panel` holding one
 * sentence and zero cards, so a first paint before the status-line capture has
 * written anything would answer with an EMPTY SET — which is truthy, takes the
 * carry branch, and leaves the whole strip collapsed when the snapshot lands a
 * minute later. Measured against the real `renderLimits`: `[]` where a first
 * paint gives `["Weekly · all models"]`.
 *
 * A PANEL OF PLACEHOLDERS IS NOT ONE EITHER, which is the same rule one case
 * wider and the reason the selector below carries a `:not()`. The provider
 * switch's `n/a` branch keeps the three slots and fills them with `usedPct:
 * null` cards (`LIMIT_CARD_NA_CLASS`) that hold nothing to open and take no
 * taps — so they never carry `data-open`, and reading them as a touched strip
 * answers the same empty-but-truthy set the zero-card panel used to. Executed
 * repro before the `:not()`: a first Claude paint gives `["Weekly · all
 * models"]`, flipping to opencode and back gives `[]` — every card collapsed,
 * on a phone, for the life of the tab and through every 60s refresh.
 */
function carriedOpenCards(provider: Provider): Set<string> | null {
  const prev = document.querySelector(".limits-panel");
  if (!prev?.querySelector(`.limit-card:not(.${LIMIT_CARD_NA_CLASS})`)) return null;
  // A PANEL FOR THE OTHER PROVIDER IS NOT ONE EITHER — the same rule again, and
  // the reason this function has an argument at all. The two sides draw
  // DIFFERENT LABELS ("Copilot · monthly" against the three Claude ones), so a
  // set carried across the switch names nothing on the panel being built and
  // every card comes back collapsed: on a phone, one tap of the switch and one
  // tap back leaves the whole strip shut. Emptiness cannot be the test — a
  // reader who closes all three Claude cards produces the same empty set and
  // must not have weekly re-opened under them on the next 60s refresh — so the
  // panel says which provider it is FOR and the carry stops at that boundary.
  //
  // Before the `n/a` branch had a real card in it this could not happen: an
  // all-placeholder panel took the `:not()` branch above and returned null,
  // which is why the check arrives with the budget gauge and not before it.
  if (prev.getAttribute("data-provider") !== provider) return null;
  return new Set([...prev.querySelectorAll(".limit-card[data-open]")].map(cardLabel));
}

/**
 * The marker on a limit card that is a SLOT rather than a reading — the three
 * the provider switch's `n/a` branch draws.
 *
 * A MARKER, NOT A STYLE HOOK: `styles.ts` has no rule for it and must not grow
 * one, or the class would start doing two jobs and a cosmetic tweak could
 * silently change which panels the open-state carry believes in. Its one reader
 * is `carriedOpenCards` above.
 */
const LIMIT_CARD_NA_CLASS = "limit-card-na";

/**
 * THE CODEX CARD'S SWITCH (`localStorage`, through `pref.ts`).
 *
 * The fourth column is the only card on this panel that is not fed by the
 * Claude status line: it reads a snapshot the local Codex CLI leaves behind in
 * its rollout files, which no Claude session refreshes. Stop using Codex for a
 * few days and a full column of the limits panel is a days-old number with a
 * countdown running under it — the card says `stale`, and a reader who is not
 * on Codex this week had no way to say so.
 *
 * OFF IS A RENDERING DECISION AND NOTHING ELSE. `/api/limits` still reads the
 * rollouts and still ships `codex`, so the switch stays drawn while the card is
 * hidden (it is the only way back), and a flip costs no request. Turning the
 * server-side read off is a different knob and a different question — today
 * that is `codexRoot`, which also stops the native Codex ingest.
 *
 * A module-scope `let` read once at import and refreshed only by the switch —
 * `liveNarrationOn`'s pattern (liveview.ts): this panel is rebuilt on every 60 s
 * overview refresh, and `localStorage` is a throwing API to touch on a render
 * path for a value that changes when a human clicks.
 */
export const CODEX_CARD_PREF = "codexCard";
let codexCardOn = readPref(CODEX_CARD_PREF) !== "0";

/** Are the Codex quota cards drawn? See `CODEX_CARD_PREF`. */
export function codexCardShown(): boolean {
  return codexCardOn;
}

/**
 * Flip the preference and persist it. Exported for the switch itself and for
 * the tests, which are the only two callers there should ever be — a card that
 * set this while rendering would be a paint with a side effect.
 */
export function setCodexCard(on: boolean): void {
  codexCardOn = on;
  writePref(CODEX_CARD_PREF, on ? "1" : "0");
}

/**
 * THE PHONE STRIP's behaviour, for whichever set of cards a branch built.
 *
 * ONE implementation, called from both — the Claude panel's three (or four,
 * with Codex) and the opencode panel's budget card. It was inline in the Claude
 * branch while the other branch had nothing openable to wire; the moment the
 * `n/a` trio gained a real gauge, a second copy of the carry rule, the aria
 * mirroring and the `cardFor` exclusion is exactly the kind of drift this file
 * argues against everywhere else.
 *
 * `defaultOpen` is the card the FIRST paint opens — the one whose reset you are
 * actually pacing against (weekly on the Claude side, the budget card on the
 * other). Null leaves the strip closed.
 *
 * WHAT THE STRIP IS. Under 560px the columns become rows, and a full card each
 * is ~350px of a 393pt screen — the live panel, which is what the phone is
 * actually opened for, ends up a screen and a half down. So each row collapses
 * to its number, its chart squashed to a 34px spark, and its verdict; the rest
 * opens on tap. All of that is CSS inside the media query (`.limits-panel` in
 * styles.ts) — the only thing that cannot be is the tap, so it lives here, as
 * ONE delegated listener rather than three.
 *
 * Deliberately not gated on `matchMedia`: toggling `open` on a wide screen
 * changes nothing (no rule outside the query reads it), and a gate would need
 * re-arming on every rotation and every resize across the breakpoint. The
 * chevron is drawn by the same query, so on a desktop there is nothing that
 * says "tap me" either.
 */
function wireLimitStrip(
  cards: HTMLElement,
  defaultOpen: HTMLElement | null,
  provider: Provider,
): void {
  // PLACEHOLDERS ARE NOT ROWS. The opencode panel hands this a grid whose other
  // two slots are `n/a` cards, and a chevron over the word "n/a" is a tap that
  // opens nothing. The same `LIMIT_CARD_NA_CLASS` `carriedOpenCards` reads.
  //
  // THE MARKER IS APPLIED ON THE OPENCODE SIDE ONLY, so this is not the global
  // rule it reads as: a Claude card for a window the snapshot is missing goes
  // through `windowCard(label, null)`, whose body is the same word `n/a` with
  // no marker on it, and it keeps its chevron and its tap. Pre-existing and
  // left alone — that card can gain a window on the next refresh, where these
  // two never can.
  const openable = ([...cards.children] as HTMLElement[]).filter(
    (c) => !c.classList.contains(LIMIT_CARD_NA_CLASS),
  );
  for (const card of openable) card.append(el("div", { class: "limit-chev" }, "▾"));
  // ...AND THE DEFAULT IS ONLY THE FIRST PAINT'S. Every tap the reader makes on
  // this strip lives in the DOM and nowhere else, so the 60s refresh — which
  // rebuilds this panel from scratch — used to hand back the default: the rows
  // they had opened closed again, the weekly row they had closed open again, on
  // the minute. Carried across here rather than by the callers, because there
  // are two of them (the route render and the Codex switch's own re-render) and
  // this is the only place that knows what a card's identity is.
  const carried = carriedOpenCards(provider);
  if (carried)
    for (const card of openable) card.toggleAttribute("data-open", carried.has(cardLabel(card)));
  else defaultOpen?.setAttribute("data-open", "");
  // The strip is a phone affordance, so its SEMANTICS come from the same
  // breakpoint its CSS does: on a wide screen these cards do not collapse, and
  // a card that announced itself as a button expanding something already on
  // screen would be worse than one that says nothing.
  //
  // Read once per render rather than through a `change` listener: renderLimits
  // runs on every 60s overview refresh, and one MediaQueryList listener per
  // render is a leak that outlives the nodes it captured. The cost is that a
  // resize across 560px leaves the attributes stale until the next refresh —
  // the handlers below are viewport-independent, so the control itself keeps
  // working across the resize either way.
  const phone = phoneViewport();
  if (phone)
    for (const card of openable) {
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");
      card.setAttribute("aria-expanded", String(card.hasAttribute("data-open")));
    }
  const setOpen = (card: HTMLElement, open: boolean) => {
    card.toggleAttribute("data-open", open);
    if (phone) card.setAttribute("aria-expanded", String(open));
  };
  /**
   * The card a UI event should toggle, or null if the event was not for the
   * card at all.
   *
   * NOT EVERY CLICK IN A CARD IS A CLICK ON IT: the Fable column carries the
   * calibration control — a link that swaps itself for a number input with
   * Save and Cancel (`calibrateControl`). Toggling on those made calibration
   * impossible on a phone: the form the link built lived among the notes the
   * collapsed state hides, so the same tap that created it collapsed the card
   * around it, and `input.focus()` landed on a `display: none` element with no
   * keyboard behind it. The control has since moved to the card's corner, which
   * is inside `.limit-top` and therefore drawn in both states — so that failure
   * needs this exclusion no longer. It stays for the plain reason: a tap on a
   * link is a tap on the link. Anything interactive keeps its own click.
   */
  const cardFor = (target: EventTarget | null): HTMLElement | null => {
    const node = target as HTMLElement | null;
    if (node?.closest?.("a,button,input,select,textarea,label")) return null;
    const card = node?.closest?.(".limit-card") as HTMLElement | null;
    if (!card || !cards.contains(card)) return null;
    // A PLACEHOLDER IS NOT A ROW, the same rule the chevron loop applies —
    // stated twice because these are two different affordances and only one of
    // them is visible. A tap on the word "n/a" would otherwise set `data-open`
    // on a card with nothing under it, and that attribute is what the next
    // paint reads back as the reader's own choice.
    return card.classList.contains(LIMIT_CARD_NA_CLASS) ? null : card;
  };
  cards.addEventListener("click", (ev) => {
    const card = cardFor(ev.target);
    if (card) setOpen(card, !card.hasAttribute("data-open"));
  });
  cards.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const card = cardFor(ev.target);
    if (!card) return;
    ev.preventDefault(); // Space scrolls the page otherwise
    setOpen(card, !card.hasAttribute("data-open"));
  });
}

/**
 * THE LIMITS BLOCK — one panel, three columns (styles.ts `.limits-panel`).
 *
 * It used to be three free-standing `.limit-card` panels in a half-row beside
 * the by-model chart, with the weekly one spanning both columns for its week of
 * buckets. Once the weekly card grew that chart the block was taller than the
 * chart it sat beside, so the row was sized by the limits and the chart
 * stretched to fill. The three now share ONE panel across the full width: one
 * border, one heading, one "as of …· host · model" line for three readings that
 * all came out of the same snapshot.
 *
 * WHAT DID NOT GET SHARED, and why, because it looks like an oversight: the
 * key under each chart. `whenChart` colours the "where it is heading" mark with
 * `limitspanel.ts`'s `gaugeColor()` against the card's OWN used percentage —
 * green under a 7% five-hour window, red under a 44% week — and `WhenMark.color`
 * is documented as the exact stroke the chart carries. One key over three
 * columns could therefore only be right about one of them. The keys that ARE
 * identical (`var(--fg)`: even burn, shading, the underlay) are one row of the
 * three, so hoisting just those buys a line and costs a rule about which marks
 * are hoistable. Each column keeps its own.
 */
/**
 * EXPORTED, and `series` INJECTABLE, for `test/webclient.test.ts` — neither is
 * used by anything else in the bundle, and the default keeps every caller here
 * reading exactly as it did.
 *
 * The reason is specific rather than general "testability": the two lines that
 * hand each card its quiet-hour ranges live inside this function, and a review
 * proved that deleting them left the whole suite green — the chart's own tests
 * pass `dark` by hand, so they check `whenChart` and never the wiring into it.
 * `bun test` is the only thing that looks at this wiring — CI runs the same
 * suite and nothing more, and no one loads the page to check a quiet-hour band —
 * so the gate has to be able to see a payload go through the real render path.
 */
export function renderLimits(
  l: Limits,
  series: RecentModelSeries | null = weeklySeries,
  /**
   * The active provider, injectable on the same terms `series` is — the default
   * is the module's own, so every caller in the bundle reads as it did.
   */
  provider: Provider = overviewProvider,
): HTMLElement {
  // The provider this panel was drawn FOR, read back by `carriedOpenCards` on
  // the next paint so the phone strip's open state stops at the switch.
  const wrap = el("div", { class: "panel limits-panel", "data-provider": provider });
  const head = el("div", { class: "limits-head" });
  // The work view draws the same cards with different numbers, and on a phone
  // the switch is inside a closed sheet, so the heading names the account.
  head.append(
    el("h2", {}, provider === "claude-work" ? "Usage limits · Claude work" : "Usage limits"),
  );

  // ONE MEASURED SLOT AND TWO `n/a` CARDS. `/api/limits`'s QUOTA half is
  // Claude-only and unconditionally so — `l.snapshot` is the status line's own
  // `rate_limits` blob, an account-wide Claude figure with no counterpart for
  // another provider — and a panel that quietly kept showing Claude's
  // percentages under an opencode heading would be read as opencode's.
  //
  // The exception is `l.opencodeBudget`, which is not from that blob at all: it
  // is folded from this database against a configured allowance, in the unit
  // that subscription actually meters. The argument for why that is one unit
  // and not two lives in `opencode-budget.ts` and
  // `docs/rate-limits.md#the-copilot-monthly-card`, not here.
  //
  // THE PANEL AND ITS THREE SLOTS STAY, which is the switch's own rule: what a
  // panel COUNTS may change, the panel set may not. `limitCard`'s `usedPct:
  // null` body is the shape that already existed for "this window is missing
  // from the snapshot" (see its doc), so the cards keep their grid slot and the
  // row below them does not move up.
  //
  // NO SNAPSHOT META AND NO CODEX SWITCH in this branch: both describe a Claude
  // status-line capture, and a stale badge over three `n/a`s would be a claim
  // about the freshness of nothing.
  if (!hasClaudeQuota(provider)) {
    wrap.append(head);
    const cards = el("div", { class: "limit-cards" });
    const budget = opencodeBudgetCard(l.opencodeBudget);
    // WHICH SLOT THE GAUGE TAKES, and it is FABLE'S — not, as the first draft
    // had it, whichever card happens to be first.
    //
    // The panel set does not change: three cards under both providers, which is
    // the switch's own rule (flipping it changes what a panel COUNTS, never
    // which panels there are). But one of the three labels has to give up its
    // slot, and `Fable 5 weekly` is the one with nothing to say here — it is an
    // ESTIMATED gauge of one Claude model's separate weekly cap, fitted from
    // Desktop readings, and `n/a` is the least informative thing on this panel.
    // `5-hour session` and `Weekly · all models` are the account's two real
    // quota windows, and reporting them as absent is a fact worth drawing.
    //
    // The prose under the panel says exactly this ("the 5-hour and weekly
    // windows are Claude Code's own quota"), so a gauge that displaced the
    // 5-hour card left that sentence naming a card that was not on screen.
    // There is deliberately no attempt to give either surviving slot an
    // opencode meaning: that subscription has no such windows, and a month's
    // spend re-sliced into them would be arithmetic about a boundary nothing
    // resets on.
    //
    // DRIVEN OFF `LIMIT_CARD_LABELS` rather than a parallel array, so the two
    // cannot drift in length — the whole reason that const exists.
    LIMIT_CARD_LABELS.forEach((label, i) => {
      if (i === OPENCODE_BUDGET_SLOT && budget) {
        cards.append(budget);
        return;
      }
      const na = limitCard({ label, usedPct: null });
      // WHAT THE PHONE STRIP MUST NOT MISTAKE THIS FOR — see
      // `LIMIT_CARD_NA_CLASS` and `carriedOpenCards`. These hold a label
      // and the word `n/a`: nothing the collapsed state hides, so they get no
      // chevron, take no taps and never carry `data-open`. Without the marker
      // the next Claude paint read them as a strip the reader had closed.
      na.classList.add(LIMIT_CARD_NA_CLASS);
      cards.append(na);
    });
    wrap.append(
      cards,
      el(
        "div",
        { class: "muted" },
        budget
          ? `The monthly figure is this dashboard's own list-price fold of ` +
            `${PROVIDER_LABELS[provider]}'s rows, measured against the ` +
            `configured monthly allowance — not a meter anything reports back. ` +
            `The 5-hour and weekly windows are Claude Code's own quota, read ` +
            `from the status line, and that subscription has no counterpart ` +
            `to them.`
          : `Usage limits are Claude Code's own quota, read from the status line. ` +
            `There is no equivalent figure for ${PROVIDER_LABELS[provider]}, so ` +
            `nothing is reported rather than something estimated. Configure a ` +
            `monthly allowance (opencodeMonthlyBudgetUSD) to gauge its spend ` +
            `against one instead.`,
      ),
    );
    // Unconditional, and `budget` is the default-open card only when there is
    // one. With no budget this grid is three placeholders, which `wireLimitStrip`
    // gives no chevron and `cardFor` gives no tap — so there is nothing here for
    // a caller-side guard to prevent, and a third spelling of the same rule is
    // one more place for it to drift.
    wireLimitStrip(cards, budget, provider);
    return wrap;
  }

  const s = l.snapshot;
  if (s) {
    const meta = el("div", { class: "sub" });
    // Server flag covers frozen idle-session blobs; the age check re-fires
    // client-side when the page sits open while the snapshot goes unrefreshed.
    const stale = s.stale || s.ageSeconds > STALE_SECONDS;
    meta.append(
      el(
        "span",
        { class: stale ? "badge stale" : "badge" },
        `as of ${formatRelative(s.capturedAt)}`,
      ),
      document.createTextNode(
        ` · ${s.host}${s.modelDisplay ? " · " + s.modelDisplay : ""}`,
      ),
    );
    // THE CODEX SWITCH, inside the meta line rather than as a third child of
    // the head: `.limits-head` is `space-between`, so a third top-level child
    // would spread heading, meta and switch across the full width — the same
    // trap the live panel's narration toggle documents, solved the same way.
    //
    // Drawn whenever the PAYLOAD carries a Codex snapshot, which is deliberately
    // not the same condition as the card: with the card off this is the only
    // control that can bring it back, and a switch that hid itself on the way
    // out would be a one-way door. With no Codex on the machine at all there is
    // nothing to switch and nothing is drawn.
    if (l.codex || l.codexFiveHour) {
      const on = codexCardShown();
      const toggle = el(
        "button",
        {
          type: "button",
          class: "limits-toggle",
          // The label already says which way it is, so this is for the reader
          // who cannot see the label: a switch whose state lives only in its
          // text is announced as "button" and nothing else.
          "aria-pressed": String(on),
          title: on
            ? "hide the Codex cards — the snapshots are still read, and this switch stays"
            : "show Codex subscription usage, as the local Codex CLI last reported it",
        },
        on ? "codex on" : "codex off",
      );
      toggle.onclick = (ev) => {
        // A no-op today — the panel's one click listener is on `.limit-cards`,
        // a sibling — and kept for the day the head gains a handler of its own.
        ev.stopPropagation();
        setCodexCard(!on);
        // A RE-RENDER OF THIS NODE, not a refetch and not a wait. The panel is
        // a pure function of (`l`, `series`) and both are still in hand, so the
        // flip lands on the frame of the click. The alternative is the 60 s
        // overview refresh — this panel has no repaint hook of its own, since
        // its only caller builds the whole overview — which would leave the
        // switch a press ahead of the column it controls.
        //
        // WHAT THE REBUILD WOULD OTHERWISE COST, both measured on a 393px
        // strip: the cards the reader had TAPPED OPEN come back closed, and
        // the FOCUS on this very button lands on `<body>` — so a keyboard
        // reader's next press goes nowhere and the way back is a tab from the
        // top of the page. Neither is a price this control gets to charge for
        // hiding one column.
        //
        // NEITHER IS CARRIED HERE ANY MORE. Both were, in this handler, by hand
        // — an open-card loop and a refocus line — and both are now the page's
        // own behaviour: `renderLimits` reads the open set off the panel on
        // screen (`carriedOpenCards`, which is why the build below happens while
        // `wrap` is still in the document), and the focus is the same
        // capture/restore the 60s refresh uses. What is left here is the two
        // calls, which is what the guarantee being page-wide instead of
        // per-control looks like from inside the control.
        const spot = captureFocus();
        // `provider` THREADED THROUGH, not left to the module binding: it now
        // also decides `data-provider`, which decides whether the next paint
        // carries the phone strip's open state. The two agree on the production
        // path (that caller passes neither), so this is about the injected
        // form — a rebuild that read the module while the call was given
        // something else would render the other provider's branch over this
        // panel.
        const next = renderLimits(l, series, provider);
        wrap.replaceWith(next);
        restoreFocus(spot);
      };
      meta.append(document.createTextNode(" · "), toggle);
    }
    head.append(meta);
  }
  wrap.append(head);

  if (!s) {
    // A plain div, not a `.panel`: `wrap` IS the panel now, and nesting one
    // inside it drew a second border around the sentence.
    const panel = el("div", {});
    panel.append(
      el(
        "div",
        { class: "muted" },
        provider === "claude-work"
          ? "No rate-limit snapshot from the work profile yet. It arrives with that " +
              "profile's transcripts once its status line runs the capture script."
          : "No rate-limit snapshot yet. Open a Claude Code session on the dashboard " +
              "host with the status-line capture wired in. (Limits appear only for " +
              "Pro/Max plans, not API-key auth.)",
      ),
    );
    wrap.append(panel);
    return wrap;
  }

  const cards = el("div", { class: "limit-cards" });
  // Weekly still goes LAST, for the same reason under a different rule: the
  // third column is the wide one (`1fr 1fr 1.35fr`, styles.ts) and weekly is
  // the card that needs it — a full week's buckets in an even third is a few
  // pixels each (the chart asks for 60-min buckets — up to 169 of them at the
  // end of a week, fewer mid-week). 5h and Fable take the two narrow columns;
  // 5h draws ~20 fifteen-minute columns and Fable draws no underlay at all,
  // so neither reads worse narrow. The layout change is still an APPEND ORDER,
  // not a CSS rewrite.
  // The weekly window's chart, and the key to the marks IT SAYS it drew — so a
  // card that fell back to its flat bar cannot ship a key to a chart that is not
  // there, and a key row cannot name a mark the chart skipped.
  const weekly = s.sevenDay;
  const weeklyChart = weekly
    ? whenChart(series, {
        reset: weekly.resetsAt * 1000,
        usedPct: weekly.usedPercentage,
        pace: weekly.pace,
        shading: true,
        // From the payload's top level, NOT from `weekly.pace.projection`: this
        // is the card the quantisation gate silences, and the shading is the
        // half of that block the gate was never about.
        dark: l.quietHours,
        underlay: true,
        // The ONLY card that asks for the band, matching the only payload that
        // carries it (`src/limits.ts` splices `band()` onto the weekly
        // projection and not the Fable one). Both halves are deliberate: the
        // band's width was derived from the all-models weekly window's own
        // landing errors, and the Fable curve has never been backtested.
        band: true,
      })
    : null;
  // The 5-hour card's chart. THREE gates, and none of them is redundant.
  //
  //   * the card has a window to draw at all;
  //   * the series is ANCHORED. `?window=fivehour` degrades to a rolling 300
  //     minutes whenever the snapshot is stale or its raw reset has passed
  //     (`fiveHourIsLive` in limits.ts) and says so by echoing `"300"` — a span
  //     that starts at `now - 5h` rather than at the window's own start, which
  //     drawn against this reset would put the curve on the wrong axis
  //     entirely. The echoed label is the server's own claim about what it
  //     resolved, so it is the thing to read;
  //   * the series is anchored to THIS window. `/api/limits` and
  //     `/api/recent-series` are separate requests, and a 5-hour window rolls
  //     over every five hours: one of the pair can land either side of a reset
  //     (or one can be a partial refresh — `submitCalibration` replaces
  //     `limits` and the series independently). The label still says
  //     `"fivehour"` then, truthfully, about the OTHER window — and drawn
  //     against this reset the span is up to 10 h and the curve is squashed
  //     into the left half of a chart whose axis claims otherwise. The two
  //     agree when the series' start is this window's reset minus five hours;
  //     one bucket of slack, since that is the resolution anything on this
  //     chart is drawn at.
  //
  // No shading and no model curve: `fiveHour.pace.projection` is null by
  // design (five hours is too short a horizon for a chain over hours), so the
  // chart draws the measured curve and the straight ghost, and the note lines
  // underneath stay `limitspanel.ts`'s `paceNotes`' no-projection pair.
  const five = s.fiveHour;
  const fiveChart =
    five && fiveHourSeries?.window === "fivehour" && fiveSeriesMatches(fiveHourSeries, five)
      ? whenChart(fiveHourSeries, {
          reset: five.resetsAt * 1000,
          usedPct: five.usedPercentage,
          pace: five.pace,
          axis: "hour",
          shading: false,
          // Explicit, because the default is the same and the reason is not:
          // the ~20 fifteen-minute columns of a 5-hour window are wide enough
          // to draw, and were judged noise beside the curve on a card this
          // size rather than impossible on it.
          underlay: false,
        })
      : null;
  // Held rather than appended inline: the phone strip opens this card by name
  // below, and the name has to survive a fourth column being appended after it.
  const weeklyCard = windowCard(
    LIMIT_CARD_LABELS[2],
    weekly,
    weeklyChart?.node ?? null,
    weeklyChart ? whenLegend(weeklyChart.marks) : null,
  );
  const reset = resetNotice(l);
  if (reset) weeklyCard.append(reset);
  cards.append(
    windowCard(
      LIMIT_CARD_LABELS[0],
      five,
      fiveChart?.node ?? null,
      fiveChart ? whenLegend(fiveChart.marks) : null,
      // A bare `n/a` beside a live weekly reads as a capture failure.
      s.fiveHourReported === false ? "No 5-hour limit on Ultra" : undefined,
    ),
    fableCard(l.fable, weekly, l.quietHours, series, provider === DEFAULT_PROVIDER),
    weeklyCard,
  );
  // One visibility preference controls both Codex quota windows.
  const codexCards = codexCardShown()
    ? [
        { label: "Codex · 5-hour session", usage: l.codexFiveHour },
        { label: "Codex · weekly", usage: l.codex },
      ].filter((card) => card.usage)
    : [];
  for (const { label, usage } of codexCards) {
    wrap.classList.add("has-codex");
    wrap.classList.toggle("has-codex-both", codexCards.length === 2);
    const c = usage!;
    const details: string[] = [];
    if (c.tokens) {
      details.push(
        `latest session: ${formatTokens(c.tokens.input)} input · ` +
          `${formatTokens(c.tokens.cachedInput)} cached · ` +
          `${formatTokens(c.tokens.output)} output`,
      );
    }
    const identity = [c.model ? modelLabel(c.model) : null, c.planType]
      .filter(Boolean)
      .join(" · ");
    if (identity) details.push(identity);
    if (c.stale) {
      details.push(`snapshot ${formatRelative(c.capturedAt)} · waiting for Codex activity`);
    }
    // Read `resetsAt` against the clock, not `resetsInSeconds`: that one is
    // floored at 0 and as old as the payload, so it says "resets now" for a
    // window that reset days ago.
    const resetMs = c.resetsAt * 1000;
    const lapsed = resetMs <= Date.now();
    if (lapsed) {
      const when = formatRelative(new Date(resetMs).toISOString());
      details.unshift(
        `window reset ${when} · last reading ${Math.round(c.usedPercentage)}% before it`,
      );
    }
    cards.append(
      limitCard({
        label,
        corner: lapsed ? "window reset" : `resets ${formatCountdown(c.resetsInSeconds)}`,
        usedPct: c.usedPercentage,
        lapsed,
        notes: details,
        title: "Codex subscription usage reported by the local CLI rollout",
      }),
    );
  }
  // THE WEEKLY CARD IS THE DEFAULT-OPEN ONE — the argument, which is this call
  // site's business; the strip's own mechanics are documented on
  // `wireLimitStrip`. It is the card with the reset you are actually pacing
  // against, and an all-collapsed strip reads as three disabled rows.
  //
  // BY NAME, NOT BY POSITION. This was `openable.at(-1)`, written when weekly
  // was last — and the Codex card is appended after it, so on any machine with
  // Codex the strip opened by default onto a snapshot nothing refreshes, while
  // the sentence above went on claiming otherwise. With a switch on that column
  // the position also FLIPS as the reader uses it, which is the version of the
  // bug that is visible: one tap, and a different row is the open one.
  wireLimitStrip(cards, weeklyCard, provider);
  wrap.append(cards);
  return wrap;
}

// --- Recent usage by project & model -----------------------------------------

// The shared "activity window" driving all four windowed overview panels (the
// by-model series, Recent usage, Delegation, and Agents working at once): a
// rolling window in minutes or "weekly" (usage since the last weekly limit
// reset, aligned to the "Weekly · all models" gauge). One control at the top of
// the overview sets it for all four; the value serializes straight into each query
// (`?window=60`/`?window=weekly`), persists in localStorage, and defaults to
// 7d. The valid minute values (also the toggle's button set, see
// `renderWindowBar`) and their human labels live in one table so validation,
// the toggle, and the panel captions can't drift out of sync.
const OVERVIEW_WINDOWS: { text: string; min: number; label: string }[] = [
  { text: "1h", min: 60, label: "hour" },
  { text: "3h", min: 180, label: "3 hours" },
  { text: "6h", min: 360, label: "6 hours" },
  { text: "12h", min: 720, label: "12 hours" },
  { text: "24h", min: 1440, label: "24 hours" },
  { text: "7d", min: 10080, label: "7 days" },
  { text: "30d", min: 43200, label: "30 days" },
  { text: "3m", min: 129600, label: "90 days" },
  { text: "6m", min: 259200, label: "180 days" },
  { text: "1y", min: 525600, label: "365 days" },
];
const OVERVIEW_WINDOW_KEY = "overviewWindow";
function loadOverviewWindow(): number | "weekly" {
  const v = readPref(OVERVIEW_WINDOW_KEY);
  if (v === "weekly") return "weekly";
  const n = Number(v);
  return OVERVIEW_WINDOWS.some((w) => w.min === n) ? n : 10080;
}
let overviewWindow: number | "weekly" = loadOverviewWindow();

// The shared "metric" (Cost vs Tokens) driving the same three panels — one
// control next to the Activity window in the header, instead of a separate
// Cost/Tokens toggle repeated on each panel. Client-side only: every panel's
// data already carries both fields, so flipping this never refetches.
type OverviewMetric = "cost" | "tokens";
const OVERVIEW_METRIC_KEY = "overviewMetric";
function loadOverviewMetric(): OverviewMetric {
  return readPref(OVERVIEW_METRIC_KEY) === "tokens" ? "tokens" : "cost";
}
let overviewMetric: OverviewMetric = loadOverviewMetric();

/**
 * WHICH CORPUS THE PAGE IS POINTED AT — the header's `Claude Code / opencode`
 * switch, stored the same way the window and the metric are.
 *
 * A PREFERENCE AND NOT A URL. It is the same kind of choice as the other two:
 * something a reader sets once for how they read this dashboard, not something
 * a link is about. Every route on this page is `#/project/…`-shaped, and a
 * provider in the hash would make two spellings of every one of them.
 *
 * THROUGH `readPref`, at module scope, which is the one thing this must not get
 * wrong: an unguarded `localStorage` read here is not a preference that failed
 * to load, it is the client module failing to evaluate and a blank page. See
 * `pref.ts`'s header for the three that used to be.
 *
 * AN UNKNOWN STORED VALUE FALLS BACK rather than being trusted: `isProvider` is
 * the same check the routes apply, so a stale or hand-edited key cannot put the
 * page into a state that 400s every request it makes.
 */
/**
 * IS THERE A SECOND CORPUS ON THIS MACHINE — the question that decides whether
 * the switch is drawn at all.
 *
 * Answered off `/api/summary`'s `providersPresent`, which is a fact about the
 * database and the host's `hiddenProviders` rather than about the provider the
 * request asked for. On a host with no opencode rows, or one that hides them,
 * the control was one click to a
 * dashboard of zeroes that survived a reload, with nothing on the page saying
 * why. Not offering it is the honest shape: there is nothing to switch to.
 *
 * ABSENT MEANS AVAILABLE, deliberately (see `Summary.providersPresent`): a
 * client newer than nothing, or older than the field, must not hide the control
 * on a host that does have two corpora.
 *
 * NOT A CACHE AND NOT A SECOND SOURCE OF TRUTH: it reads the payload the page is
 * currently rendering, so a corpus that appears (or is deleted) reaches the
 * control on the next 60s refresh with no invalidation of its own.
 */
function providerSwitchAvailable(): boolean {
  return offered().some((p) => p !== DEFAULT_PROVIDER);
}

/** The last list a batch carried: a flip nulls `summary` while the next one loads. */
let providersSeen: string[] | undefined;
const offered = () => providersOffered(summary?.providersPresent ?? providersSeen);

const OVERVIEW_PROVIDER_KEY = "overviewProvider";
function loadOverviewProvider(): Provider {
  const v = readPref(OVERVIEW_PROVIDER_KEY);
  return v !== null && isProvider(v) ? v : DEFAULT_PROVIDER;
}
let overviewProvider: Provider = loadOverviewProvider();

/**
 * The `provider=…` query pair, without a leading `?` or `&` — the caller writes
 * whichever separator its URL needs.
 *
 * SPELLED AT EVERY CALL rather than folded into `getJSON`, and that is the whole
 * design of this switch. `/api/limits` and the two gauge burn-up series carry
 * the QUOTA's subscription instead (`quotaProvider`), and
 * `/api/limits/calibration` carries none; a default that reached every request
 * would have made those four silent exceptions instead of visible ones.
 */
function providerQuery(): string {
  return `provider=${overviewProvider}`;
}

/**
 * Whose quota the limit cards read: the view's own subscription, and the
 * personal one under opencode, which has none (that payload still carries the
 * opencode allowance).
 */
function quotaProvider(): QuotaProvider {
  return hasClaudeQuota(overviewProvider) ? overviewProvider : DEFAULT_PROVIDER;
}

/**
 * Set by the project page while it is on screen (see `renderDetail`), null on
 * every other route.
 *
 * The window/metric bar is shared verbatim with the overview — same buttons,
 * same localStorage keys, so a choice made on either page is the choice on the
 * other — but the WORK a click does is not: `setOverviewWindow`'s four
 * unscoped fetches are the overview's panels, and off the overview they are
 * four wasted all-projects round trips that refresh nothing on screen (and
 * whose trailing `renderRoute()` would rebuild the project page from scratch,
 * blanking the Sessions tab's filter and scroll on the very control the user
 * just clicked). When this hook is set, the two setters hand the click to it
 * and do nothing else.
 */
let projectWindowHook: ((changed: "window" | "metric") => void) | null = null;

/**
 * The shared color legend (a swatch + label row per model). Callers pass the
 * models in the order to show them, a per-model `label` (the detail panel adds
 * `· cost · tokens`), and `include` to drop models with nothing to show, so a
 * swatch never dangles without anything it could be naming.
 */
function modelLegend(
  models: ModelUsage[],
  label: (m: ModelUsage) => string,
  include: (m: ModelUsage) => boolean,
): HTMLElement {
  const legend = el("div", { class: "recent-legend" });
  for (const m of models) {
    if (!include(m)) continue;
    const swatch = el("div", { class: "recent-swatch" });
    swatch.style.background = modelColor(m.model);
    legend.append(el("div", { class: "recent-legend-row" }, swatch, label(m)));
  }
  return legend;
}

/** Human label for the current window ("hour", "24 hours", "7 days", …, or "N min"). */
function windowLabel(min: number): string {
  return OVERVIEW_WINDOWS.find((w) => w.min === min)?.label ?? `${min} min`;
}

/**
 * A window as a scope phrase, in the two grammars the panels need: a heading
 * ("Last 6 hours") and a sentence tail ("in the last 6 hours"). "Since reset" is
 * open-ended — server-anchored to the active provider's own reset — so it reads
 * differently from the fixed rolling windows.
 *
 * WHICH RESET IS THE PROVIDER'S, and that is why the "Since reset" branch reads
 * `PROVIDER_RESET_PHRASE` instead of the words "the weekly reset" it used to
 * carry: `resolveWindow` resolves `?window=weekly` to the weekly limit reset
 * under Claude and to local midnight on the 1st under opencode, and a heading
 * that said "weekly" over a month-to-date column would be the switch's one
 * genuinely misleading label. The BUTTON keeps saying "Since reset" — three
 * phone-width measurements in `styles.ts` are taken against that exact string —
 * which is what makes naming the reset here load-bearing rather than decorative.
 *
 * The provider is read GLOBALLY here while `win` is a parameter, and the
 * asymmetry rests on the SETTER rather than on this function: a provider flip
 * nulls every held payload before its first await (`setOverviewProvider`), so
 * `renderRoute`'s guard refuses to paint until a whole batch of the new
 * corpus is in hand and there is no in-flight state for a global read to be
 * wrong in. `win` needs the parameter because `setOverviewWindow` does NOT do
 * that on the overview — it replaces four payloads in place, and a repaint
 * while they are in flight is exactly the state the parameter exists for.
 *
 * An earlier version of this comment claimed the absence of that state as a
 * property of "the whole batch is refetched together", which was false as
 * written: the batch was refetched, but the OLD payloads stayed on the module
 * until it landed, and a repaint in between drew them under this label.
 *
 * `win` defaults to the live selection, but any panel labelling data it is
 * HOLDING must pass the window that data was fetched for: the global moves the
 * moment the bar is clicked, and a repaint mid-fetch would otherwise put old
 * numbers under the new window's name. `renderRecent` (which labels off its own
 * response) is the same call, so the two are phrased identically by
 * construction rather than by two copies of the same strings.
 */
function overviewScopeLabel(win: number | "weekly" = overviewWindow): string {
  return win === "weekly"
    ? `Since ${PROVIDER_RESET_PHRASE[overviewProvider]}`
    : `Last ${windowLabel(win)}`;
}
function overviewScopeTail(win: number | "weekly" = overviewWindow): string {
  return win === "weekly"
    ? `since ${PROVIDER_RESET_PHRASE[overviewProvider]}`
    : `in the last ${windowLabel(win)}`;
}

/** A recent-usage row: a real project, or the folded scratchpad aggregate. */
type RecentRow = ProjectModelUsage & { ephemeral?: boolean; count?: number };

/**
 * Collapse every ephemeral scratchpad project into a single aggregate row (its
 * tokens/cost summed, its per-model split merged so the stacked bar still shows
 * model shares), leaving real projects untouched. A no-op when there are none.
 * Grouping here keeps the panel from filling with a stack of near-identical
 * `…/bots/jarvis` scratchpad rows.
 */
function foldScratchpads(projects: ProjectModelUsage[]): RecentRow[] {
  const normal: RecentRow[] = [];
  const scratch: ProjectModelUsage[] = [];
  for (const p of projects) (isScratchpad(p.project) ? scratch : normal).push(p);
  if (!scratch.length) return normal;

  const byModel = new Map<string, ModelUsage>();
  let tokens = 0;
  let costUSD = 0;
  for (const p of scratch) {
    tokens += p.tokens;
    costUSD += p.costUSD;
    for (const m of p.byModel) {
      const e = byModel.get(m.model) ?? { model: m.model, tokens: 0, costUSD: 0 };
      e.tokens += m.tokens;
      e.costUSD += m.costUSD;
      byModel.set(m.model, e);
    }
  }
  normal.push({
    project: "",
    tokens,
    costUSD,
    byModel: [...byModel.values()],
    ephemeral: true,
    count: scratch.length,
  });
  return normal;
}

function renderRecent(data: RecentUsage): HTMLElement {
  const panel = el("div", { class: "panel" });
  const val = (u: ModelUsage | ProjectModelUsage) =>
    overviewMetric === "cost" ? u.costUSD : u.tokens;
  const fmt = overviewMetric === "cost" ? formatUsd : formatTokens;
  // Window phrasing for the freshness note and empty states, taken from THIS
  // response's own window rather than the live selection. The weekly flag is
  // not on the wire (the server resolves it to a minute count), so it is the one
  // part that still reads the global.
  const win = overviewWindow === "weekly" ? "weekly" : data.window.windowMinutes;
  const spanNote = overviewScopeLabel(win);
  const spanTail = overviewScopeTail(win);

  // Window and metric (Cost/Tokens) both live in the shared header bar now.
  const head = el("div", { class: "recent-head" });
  head.append(el("h2", { style: "margin:0" }, `Recent usage · by project & model`));
  addExpandToggle(head, panel, "recent", "Recent usage");
  panel.append(head);

  panel.append(
    el(
      "div",
      { class: "recent-note" },
      `${spanNote} · freshness: local ~1 min · remote host up to ~10 min`,
    ),
  );

  // "Activity" = any rows in the window. A project can still be $0 in Cost view
  // if all its usage is on an unpriced/unknown model (the bucket the header
  // separately warns about), so distinguish "nothing happened" from "nothing
  // priced" — otherwise an unpriced-only window misreports as idle.
  if (!data.projects.length) {
    panel.append(el("div", { class: "muted" }, `No activity ${spanTail}.`));
    return panel;
  }
  const ranked = foldScratchpads(data.projects)
    .sort((a, b) => val(b) - val(a))
    .filter((p) => val(p) > 0);
  const max = ranked.length ? val(ranked[0]!) : 0;
  if (max <= 0) {
    const other = overviewMetric === "cost" ? "Tokens" : "Cost";
    panel.append(
      el(
        "div",
        { class: "muted" },
        `No ${overviewMetric} recorded ${spanTail} (unpriced models?) — try the ${other} view.`,
      ),
    );
    return panel;
  }

  // Shared color legend — only models with usage in the current metric.
  panel.append(
    modelLegend(data.models, (m) => modelLabel(m.model), (m) => val(m) > 0),
  );

  // One stacked bar per project: bar length ∝ project total (vs the biggest),
  // segments within it ∝ each model's share. Click through to project detail.
  for (const p of ranked) {
    const total = val(p);
    const row = el("div", { class: "pm-row" });
    const track = el("div", { class: "pm-track" });
    const fill = el("div", { class: "pm-fill" });
    fill.style.width = `${Math.max(0.5, (total / max) * 100)}%`;
    for (const m of p.byModel) {
      const v = val(m);
      if (v <= 0) continue;
      const seg = el("div", { class: "pm-seg" });
      seg.style.width = `${(v / total) * 100}%`;
      seg.style.background = modelColor(m.model);
      seg.title = `${modelLabel(m.model)}: ${fmt(v)}`;
      fill.append(seg);
    }
    track.append(fill);
    // The folded scratchpad aggregate has no single project to link to — label
    // it "scratchpad" with an ephemeral/count pill and leave it unclickable.
    const labelCell = el(
      "div",
      { class: "pm-label", title: p.ephemeral ? `${p.count} ephemeral scratchpads` : p.project },
      p.ephemeral ? "scratchpad" : projectLabel(p.project),
    );
    if (p.ephemeral) {
      labelCell.append(" ", el("span", { class: "pill" }, `${p.count} ephemeral`));
    }
    row.append(labelCell, track, el("div", { class: "pm-val" }, fmt(total)));
    if (p.ephemeral) {
      row.style.cursor = "default";
    } else {
      row.onclick = () => {
        location.hash = "#/project/" + encodeURIComponent(p.project);
      };
    }
    panel.append(row);
  }
  return panel;
}

/**
 * A stat tile: uppercase label over a big value, optional muted sub-line. The
 * shared `.card` styling used by both the project page's Stats tab
 * (`renderProjectStats`) and the series stat row — one definition so the two
 * stay visually identical.
 */
function statCard(label: string, big: string, small?: string): HTMLElement {
  const c = el("div", { class: "card" },
    el("div", { class: "label" }, label),
    el("div", { class: "big" }, big));
  if (small !== undefined) c.append(el("div", { class: "small" }, small));
  return c;
}

// --- By-model time series (stacked columns) ----------------------------------

// Monotonic token for the shared window refetch (see `setOverviewWindow`): rapid
// toggles can resolve out of order, and only the latest-issued batch may commit —
// otherwise a panel could show one window's data under the current window's label.
let overviewReq = 0;
// Set when a window refetch fails; rendered inside the series panel instead of
// replacing the whole dashboard with an error.
let seriesError: string | null = null;

/**
 * The by-model panel: a hand-rolled SVG stacked-column time series (X = time
 * buckets, Y = cost or tokens, one colored segment per model), sharing the daily
 * chart's idioms (`svgEl`, `chartScale`) and the `modelColor`/`modelLabel` +
 * legend from `renderRecent`. Its window (Since reset / 1h / 24h / 7d / 30d / 3m / 6m / 1y) is a
 * server param — the toggle
 * re-fetches only this panel; the metric (Cost/Tokens) is client-side (the
 * series carries both). The trailing ~10 min is shaded and drawn at reduced
 * opacity: remote-host rows arrive up to ~10 min late, so that edge is "still
 * filling in", not a real usage drop.
 */
// Human label for the current series window, shared by the empty-state text
// and the caption under the chart.
function seriesWindowLabel(): string {
  // Same phrasing as `overviewScopeLabel` — the project tab's Stats heading and
  // this note can sit on the same panel, and two spellings of one window read as
  // two different windows.
  if (overviewWindow === "weekly") return `Since ${PROVIDER_RESET_PHRASE[overviewProvider]}`;
  const w = OVERVIEW_WINDOWS.find((w) => w.min === overviewWindow);
  return w ? `Last ${w.text}` : "Last 7d";
}

/**
 * The same label for a CAPTION, where "Since reset" gets to say which reset.
 *
 * The by-model chart is the panel a reader interprets a shape off, so its note
 * is the one place worth spending a clause on the span's left edge — and under
 * the switch the two providers' left edges are a Monday-ish boundary and the 1st
 * of the month. Everywhere else (headings, empty states) keeps
 * `seriesWindowLabel`'s short form: a heading long enough to explain itself is a
 * heading nobody reads.
 */
function seriesCaptionLabel(): string {
  return overviewWindow === "weekly"
    ? PROVIDER_RESET_CAPTION[overviewProvider]
    : seriesWindowLabel();
}

// The marks the two charts below paint IN COMMON — `bucketTimeLabel`, the day
// separators, the x-axis text and the cumulative weekly-budget overlay — live
// in `chartpaint.ts` and are imported back above, on the one-way terms that
// file's header states: each takes its geometry as an argument and appends to
// the `<svg>` it is handed, so none of them reads or writes anything here.
//
// The two padding constants below did NOT go with them. `drawXAxis` takes
// `padB` as an argument and never reads either name; the panels here that pass
// one in are their only users, so they stay where their users are.

/** Bottom padding an x-axis needs: one line of labels, or two with day furniture. */
const X_AXIS_PAD_B = 18;
const X_AXIS_PAD_B_DAYS = 30;

/**
 * `opts` is what the project page's Stats tab needs to reuse this panel as-is
 * for ONE project — it draws the same chart from the same route, just with
 * `project=` on the query:
 *   - `heading` names the metric there ("Cost by model · Last 6 hours"), since
 *     that tab is scoped to the shared Cost/Tokens selection by construction.
 *     It carries the window, so the `.series-note` drops its own copy of it;
 *   - `expandable: false` drops the Expand button, whose full-screen mode is
 *     overview-only state (`renderRoute` clears `expandedPanel` off the
 *     overview, so the button would be a control that does nothing);
 *   - `error` is this panel's own error, replacing the module-level
 *     `seriesError` — which belongs to the OVERVIEW's window refetch, and a
 *     stale one must not surface inside a project panel that loaded fine. Both
 *     call sites pass their own (the overview passes `seriesError` itself);
 *   - `width` is the container width this layout is for, and `fraction` the
 *     share of the page its column gets — the overview mounts it as one half of
 *     `.row-top` (0.5), the project Stats tab full-width (1). See `chartWidth`:
 *     the pre-insertion estimate is only right with the matching fraction, and
 *     the resize relayout below MUST forward the whole bag or the panel would
 *     come back as an overview panel — overview heading, Expand button, and the
 *     overview's `seriesError` — on the observer's very first callback, which
 *     fires synchronously on mount whenever the measurement differs from the
 *     estimate.
 */
/** Exported for `test/webclient.test.ts` only — see `renderLimits`' note. */
export function renderSeriesPanel(
  data: RecentModelSeries,
  lim: Limits | null,
  opts: {
    heading?: string;
    expandable?: boolean;
    error?: string | null;
    width?: number;
    height?: number;
    /**
     * The border-box height the layout is holding open for this panel, ASKED
     * rather than stored: the reader can drag it (`rowheight.ts`) and the
     * observer re-reads it at every measurement. `undefined` means nothing is
     * holding the panel open and the chart keeps its natural height.
     */
    fillTo?: () => number | undefined;
    fraction?: number;
    gaps?: number;
    /**
     * The active provider, injectable on the same terms `renderLimits`' third
     * parameter is — the default is the module's own, so every caller in the
     * bundle reads as it did. It gates the QUOTA CHROME below (`quotaLim`), and
     * it is injectable for the same reason that one is: the gate has to be
     * reachable by a test that is not driving the whole page through a flip.
     */
    provider?: Provider;
  } = {},
): HTMLElement {
  const panel = el("div", { class: "panel" });
  const metricVal = (u: BucketModelUsage) => (overviewMetric === "cost" ? u.costUSD : u.tokens);

  // Window and metric (Cost/Tokens) both live in the shared header bar now.
  const head = el("div", { class: "series-head" });
  head.append(el("h2", { style: "margin:0" }, opts.heading ?? "By model over time"));
  // The four window stats, right-aligned beside the title (`margin-left:auto`
  // inside the head's existing flex row). Filled at the bottom of this function,
  // where the settled set they average over is computed — the element is
  // created here only so it lands BETWEEN the title and the Expand button. Left
  // empty on the error and no-data paths below, where it renders as nothing.
  const statsStrip = el("span", { class: "series-stats" });
  head.append(statsStrip);
  if (opts.expandable !== false) addExpandToggle(head, panel, "series", "By model over time");
  panel.append(head);

  if (opts.error) {
    panel.append(el("div", { class: "warn" }, `Error: ${opts.error}`));
    return panel;
  }

  const buckets = data.buckets;
  // Server-provided window model totals (cost-desc) drive both the legend and the
  // bottom-up stacking order, so a model keeps the same color and vertical
  // position in every column.
  const order = data.models;

  const colTotals = buckets.map((b) =>
    Object.values(b.models).reduce((n, u) => n + metricVal(u), 0),
  );
  const peak = colTotals.reduce((m, v) => (v > m ? v : m), 0);
  if (peak <= 0) {
    // Distinguish "nothing happened" from "nothing priced" (an unpriced-only
    // window is $0 in Cost but has tokens), like renderRecent does.
    const other = overviewMetric === "cost" ? "Tokens" : "Cost";
    panel.append(
      el(
        "div",
        { class: "muted" },
        order.length
          ? `No ${overviewMetric} recorded in this window (unpriced models?) — try the ${other} view.`
          : `No activity in this window (${seriesWindowLabel().toLowerCase()}).`,
      ),
    );
    return panel;
  }

  // Shared color legend — every model that RAN in the window, which is the same
  // test the project tab's Activity legend uses. Keyed on tokens rather than the
  // active metric so an unpriced model (tokens, no cost) is not listed by one
  // panel and missing from the one directly below it on the same tab.
  // Full-screen has the room to show both cost and tokens per model (not just
  // the active metric), instead of blowing up the axis text to fill the space.
  const legendLabel = (m: ModelUsage) =>
    expandedPanel === "series"
      ? `${modelLabel(m.model)} · ${formatUsd(m.costUSD)} · ${formatTokens(m.tokens)}`
      : modelLabel(m.model);
  panel.append(modelLegend(order, legendLabel, (m) => m.tokens > 0));

  const cols = buckets.length;
  // Laid out at the width the panel actually has, not drawn at 720 and
  // stretched — the stretch is what used to blow the fonts and strokes up (see
  // `chartWidth`). The columns fill their step, so a wide plot means wide
  // columns rather than empty space, and no step cap is needed here.
  //
  // On the overview this panel is one half of `.row-top`, so the pre-insertion
  // estimate needs the fraction hint; without it it guesses ~2x its real box and
  // every render — including the 60s refresh — pays an immediate rebuild. On the
  // project page's Stats tab it is full-width, hence the caller-supplied share.
  const W = chartWidth(opts.width, { fraction: opts.fraction ?? 0.5, gaps: opts.gaps });
  // Tall as the box the layout is holding open for the panel, not a constant.
  // On the overview this panel is stretched to the top row's height, and at the
  // shipped 460px row that left 81px of nothing under the caption — a chart
  // drawn at 220 in a panel with 306 to give. That row is now the reader's to
  // drag, and the chart follows it.
  //
  // THREE WAYS TO ARRIVE HERE, in the order they are tried: a height a previous
  // render MEASURED (the relayout below), a height ESTIMATED from the box the
  // caller says this panel will be stretched to, and — for a panel nobody is
  // stretching, which is the project page's Stats tab — the natural height,
  // unchanged from before any of this. The estimate exists so the common case
  // paints right the first time; `chartFillHeight` corrects it against the real
  // chrome after insertion, the same estimate-then-correct shape `chartWidth`
  // has always used, and for the same reason: nothing has been measured yet
  // because nothing has been inserted yet.
  const fillTo = opts.fillTo?.();
  const H = clampChartHeight(
    opts.height ?? (fillTo === undefined ? CHART_FILL_MIN_HEIGHT : seriesChartHeight(fillTo)),
  );
  const padL = 44;
  // Wider than PR 1's 6px: the right-hand overlay hangs its own tick labels off
  // the right edge — `25%…100%` on the cumulative path, `$/h` (or tokens/h)
  // figures on the burn-line fallback. 34 covers the wider of the two.
  const padR = 34;
  const padT = 8;
  const plotW = W - padL - padR;
  const { max, ticks } = chartScale(colTotals, 4);
  const step = plotW / cols;
  const bw = Math.max(1, step - (cols > 40 ? 0.5 : 1.5));
  // Day furniture takes a second line under the axis, so the bottom padding —
  // and with it the plot height — depends on which axis this grid gets.
  const bucketStarts = buckets.map((b) => Date.parse(b.start));
  const dayAxis = dayAxisTicks(bucketStarts, data.bucketMinutes, step);
  const padB = dayAxis ? X_AXIS_PAD_B_DAYS : X_AXIS_PAD_B;
  const plotH = H - padT - padB;

  const svg = svgEl("svg", {
    // Only for `display: block` (styles.ts): an inline SVG carries a baseline
    // gap under it that the height arithmetic above cannot account for.
    class: "series-chart",
    viewBox: `0 0 ${W} ${H}`,
    // width in px, and max-width as the belt: below CHART_MIN_WIDTH (`chartwidth.ts`; and for the
    // one frame before the observer's correction lands) the SVG scales to fit
    // rather than pushing the page into horizontal scroll.
    style: `width:${W}px;max-width:100%;height:auto;overflow:visible`,
  });

  // The metric's own units — the left axis ticks, and every figure the hover
  // readout quotes below.
  const fmtMetric = (v: number) => (overviewMetric === "cost" ? formatUsd(v) : formatTokens(v));
  for (const t of ticks) {
    const y = padT + plotH - (t / max) * plotH;
    svg.append(
      svgEl("line", {
        class: "gridline",
        x1: String(padL),
        y1: String(y),
        x2: String(W - padR),
        y2: String(y),
      }),
    );
    const label = svgEl("text", { x: String(padL - 5), y: String(y + 3), "text-anchor": "end" });
    label.textContent = fmtMetric(t);
    svg.append(label);
  }
  drawDaySeparators(svg, { dayAxis, padL, padT, plotH, step });

  // Where a column sits in TIME rather than in the index — the quiet-hours
  // shading is the one mark on this chart that arrives as epoch ranges, and it
  // must not be quantised to whole columns (a night ends partway through an
  // hourly bucket and the shading says so).
  const bucketMs = data.bucketMinutes * 60_000;
  const gridFromMs = bucketStarts[0]!;
  const gridToMs = bucketStarts[cols - 1]! + bucketMs;
  const xAtMs = (ms: number) => padL + ((ms - gridFromMs) / (gridToMs - gridFromMs)) * plotW;

  // The hours this account normally does not work (`quietHours` — merged epoch
  // ranges, computed server-side off four weeks of hourly spend). Same reading
  // as the limit cards' burn-up charts: it is what stops a flat stretch of
  // columns reading as a stall. Drawn under everything, clipped to the grid, and
  // off above 12h buckets where a night is a fraction of one column (see
  // `darkSpansIn`).
  //
  // The projection's identical copy is the fallback and not the source, for the
  // reason `whenChart` reads them in the same order: `projection` is withheld
  // for the first 48 h of a quiet week and this chart drew no nights at all in
  // that window, on a panel that has no curve for the gate to be protecting.
  const quiet = lim?.quietHours?.length
    ? lim.quietHours
    : lim?.snapshot?.sevenDay?.pace?.projection?.dark;
  const darkSpans =
    data.bucketMinutes <= DARK_SHADING_MAX_BUCKET_MINUTES
      ? darkSpansIn(quiet, gridFromMs, gridToMs)
      : [];
  for (const [from, to] of darkSpans) {
    const x0 = xAtMs(from);
    svg.append(
      svgEl("rect", {
        class: "series-dark",
        x: x0.toFixed(1),
        y: String(padT),
        width: (xAtMs(to) - x0).toFixed(1),
        height: String(plotH),
      }),
    );
  }

  // Trailing ~10 min "still filling in": a bucket qualifies when its end reaches
  // past (generatedAt − 10 min). Shade the region and dim its columns so the
  // right edge doesn't read as a usage drop while remote rows are still landing.
  // `fillingFlags` is the single source of the settled boundary — the burn line
  // and the stat row derive their settled set from this same predicate.
  const filling = fillingFlags(
    bucketStarts,
    Date.parse(data.generatedAt),
    data.bucketMinutes,
  );
  const firstFill = filling.indexOf(true);
  if (firstFill >= 0) {
    const fx = padL + firstFill * step;
    svg.append(
      svgEl("rect", {
        class: "series-fresh",
        x: String(fx),
        y: String(padT),
        width: String(W - padR - fx),
        height: String(plotH),
      }),
    );
  }

  // The hover surface, UNDER the columns: the readout below is driven off the
  // pointer's x whatever it is over, and a mousemove only reaches the <svg> if
  // something painted is under the cursor. `fill: transparent` is painted (and
  // hit-tested); `fill: none` is not. Under the columns rather than over them so
  // the per-column <title> still fires where a bucket is wide enough to hit —
  // this rect only has to cover the empty plot between and above them.
  svg.append(
    svgEl("rect", {
      class: "series-hit",
      x: String(padL),
      y: String(padT),
      width: String(plotW),
      height: String(plotH),
    }),
  );

  buckets.forEach((b, i) => {
    const total = colTotals[i]!;
    const x = padL + i * step + (step - bw) / 2;
    const g = svgEl("g");
    if (filling[i]) g.setAttribute("opacity", "0.45");

    // One tooltip per column: bucket time + per-model breakdown, matching the
    // daily chart's `<title>` style.
    const title = svgEl("title");
    const bStart = new Date(b.start);
    const bLabel = bucketTimeLabel(bStart, data.bucketMinutes, data.windowMinutes);
    const lines = [`${bLabel}${filling[i] ? " · still filling in" : ""}`];
    for (const m of order) {
      const u = b.models[m.model];
      if (!u || metricVal(u) <= 0) continue;
      lines.push(
        `${modelLabel(m.model)}: ` +
          (overviewMetric === "cost" ? formatUsd(u.costUSD) : formatTokens(u.tokens)),
      );
    }
    if (total <= 0) lines.push("idle");
    title.textContent = lines.join("\n");
    g.append(title);

    let yCursor = padT + plotH;
    for (const m of order) {
      const u = b.models[m.model];
      const v = u ? metricVal(u) : 0;
      if (v <= 0) continue;
      const h = (v / max) * plotH;
      yCursor -= h;
      const rect = svgEl("rect", {
        x: String(x),
        y: String(yCursor),
        width: String(bw),
        height: String(Math.max(0, h)),
      });
      rect.setAttribute("fill", modelColor(m.model));
      g.append(rect);
    }
    // Idle columns still need a hover target so their "idle" tooltip fires.
    if (total <= 0) {
      g.append(
        svgEl("rect", {
          x: String(x),
          y: String(padT),
          width: String(bw),
          height: String(plotH),
          fill: "transparent",
        }),
      );
    }
    svg.append(g);
  });

  // --- Right-hand overlay ------------------------------------------------
  // A line on its OWN right-hand axis, independent of the columns' left one.
  // Which line depends on what the weekly gauge can tell us (see
  // `weeklyBudgetFor`): normally the cumulative share of the WEEKLY BUDGET, and
  // where that is unavailable the smoothed $/h (or tokens/h) burn rate this
  // panel drew before. Either way it is a neutral foreground stroke, never a
  // model color, so it reads as "a different kind of thing" from the columns.
  //
  // The dense grid floors the oldest slot below `sinceIso`, so its first bucket
  // covers less than a full span — a partial edge that would understate the
  // smoothed rate and mis-weight the stat denominators. Detect it once and
  // exclude it consistently from BOTH the smoothing input and the settled set.
  const sinceMs = Date.parse(data.sinceIso);
  const dropFirst = firstBucketPartial(bucketStarts[0]!, sinceMs);
  // The settled columns (not still-filling, not the partial edge) drive both the
  // line's solid/dim split below and the header stats — one boundary, one story.
  const settled = settledIndices(filling, dropFirst);
  const lastSettledIdx = settled.length ? settled[settled.length - 1]! : -1;

  // Rate label: "$1.20/h" in Cost mode, "1.2M tok/h" in Tokens mode — the same
  // `tok/h` unit convention `limitspanel.ts`'s paceNotes uses (item 4), never a
  // bare "1.2M/h".
  // Used by the fallback line AND the header's now-rate, so it lives out here.
  const fmtRate = (v: number) =>
    overviewMetric === "cost" ? `${formatUsd(v)}/h` : `${formatTokens(v)} tok/h`;

  // THE QUOTA CHROME'S OWN COPY OF THE PAYLOAD, and the ONE gate between this
  // chart and the provider switch.
  //
  // `/api/limits` is Claude-only unconditionally (`loadOverview` does not even
  // send `?provider=`), so under another provider `lim` is a CLAUDE quota beside
  // columns that count something else. Everything downstream of this line is
  // that quota: the cumulative "share of the weekly budget" overlay and its
  // dotted even-burn companion, the hover readout's `budget` denominator (which
  // reads `overlay`), and — in the fallback branch — the "weekly pace $X/h"
  // reference line, which is the same allowance one window wider. Two rungs of
  // the window scale reach each: a span of ≤7 d gets the overlay, anything
  // wider (opencode's month-to-date "Since reset" included) gets the pace line.
  //
  // NOT gated at the call site by passing `null`, which would have been one
  // character: `lim.quietHours` is read ~150 lines above for the night shading,
  // and that is not a quota. It is four weeks of this machine's own hourly
  // activity — when the human is asleep — and it reads the same whichever corpus
  // the columns are counting. Gating the whole payload would have dropped it and
  // made a flat overnight stretch read as a stall.
  const provider = opts.provider ?? overviewProvider;
  const quotaLim = hasClaudeQuota(provider) ? lim : null;
  // Budget (Cost → `costBudgetUSD`, Tokens → `tokenBudget`, matching
  // `colTotals`' units), the gauge's printed integer, the reset and the week's
  // EFFECTIVE start — one seam, testable, one null check here.
  const overlay = weeklyOverlayFor(quotaLim, overviewMetric, data.windowMinutes);
  // The clause the `.series-note` uses to describe whichever line got drawn.
  let lineNote: string;
  // Kept for the hover readout, which quotes the level the drawn line SHOWS at
  // the hovered column rather than re-deriving one (see `cumPctAt`).
  let segments: WeekSegment[] | null = null;

  if (overlay) {
    segments = weekSegments(bucketStarts, colTotals, {
      ...overlay,
      bucketMinutes: data.bucketMinutes,
    });
    drawWeeklyPctOverlay(svg, {
      segments,
      startsMs: bucketStarts,
      bucketMinutes: data.bucketMinutes,
      lastSettledIdx,
      padL,
      padR,
      padT,
      plotH,
      W,
      step,
    });
    lineNote =
      "line = share of the weekly budget used, restarting at each reset · " +
      `dotted = ${EVEN_BURN_LABEL}`;
  } else {
    const sevenDay = quotaLim?.snapshot?.sevenDay ?? null;
    // Reference line = the already-fetched weekly pace allowance (never re-derived).
    // The 5h session pace churns too fast to be a useful reference for an hourly
    // burn-rate chart; the weekly allowance is the steadier, more relevant target.
    // Server staleness rules already null out `pace`, so absent = no line.
    const pace = sevenDay?.pace ?? null;
    const refValue = pace
      ? overviewMetric === "cost"
        ? pace.allowanceUSDPerHour
        : pace.allowanceTokensPerHour
      : null;

    // Rolling per-hour rate, smoothed over ≥1 bucket spanning ~15 min. In the
    // 24h view (30-min buckets) this is a single bucket — no cross-bucket
    // smoothing — so the caption reflects the true span, not a hardcoded 15
    // (item 1). Computed HERE and nowhere else: it is the fallback line's own
    // series, and the header's now-rate has its own, wider trailing window
    // (`rateNowTrailing`) rather than this line's last point.
    const winBuckets = smoothingWindowBuckets(data.bucketMinutes);
    const smoothed = smoothedPerHour(colTotals, data.bucketMinutes, winBuckets, dropFirst);

    // Right axis spans both the smoothed line's peak and the reference line, so
    // neither ever clips off the top. Null points (an excluded partial first
    // bucket) don't contribute to the peak.
    const smoothPeak = smoothed.reduce<number>((m, v) => (v !== null && v > m ? v : m), 0);
    const rScale = chartScale([Math.max(smoothPeak, refValue ?? 0)], 3);
    const rMax = rScale.max || 1;
    const yFor = (v: number) => padT + plotH - Math.min(1, v / rMax) * plotH;

    // Right-axis ticks (value only; the "/h" unit rides on the pace label).
    for (const t of rScale.ticks) {
      if (t <= 0) continue;
      const lbl = svgEl("text", {
        class: "series-axis-r",
        x: String(W - padR + 3),
        y: String(yFor(t) + 3),
        "text-anchor": "start",
      });
      lbl.textContent = overviewMetric === "cost" ? formatUsd(t) : formatTokens(t);
      svg.append(lbl);
    }

    if (refValue !== null && refValue > 0) {
      const y = yFor(refValue);
      svg.append(
        svgEl("line", {
          class: "series-pace",
          x1: String(padL),
          y1: String(y),
          x2: String(W - padR),
          y2: String(y),
        }),
      );
      const lbl = svgEl("text", {
        class: "series-pace-lbl",
        x: String(W - padR - 2),
        y: String(Math.max(padT + 8, y - 3)),
        "text-anchor": "end",
      });
      lbl.textContent = `weekly pace ${fmtRate(refValue)}`;
      svg.append(lbl);
    }

    // "x,y" for every non-null smoothed point (the excluded partial first bucket,
    // if any, is null and simply absent).
    const pts = smoothed
      .map((v, i) =>
        v === null
          ? null
          : { i, s: `${(padL + i * step + step / 2).toFixed(1)},${yFor(v).toFixed(1)}` },
      )
      .filter((p): p is { i: number; s: string } => p !== null);
    // Solid up to the last settled bucket; the still-filling tail is drawn dimmed
    // and dashed (matching the freshness shading's language), because its trailing
    // value is artificially depressed while remote rows are still landing. This
    // keeps the line's live end from disagreeing with the "$/h now" tile, which
    // deliberately stops at the last settled bucket (item 5).
    const solidPts = pts.filter((p) => p.i <= lastSettledIdx).map((p) => p.s);
    const fillingPts = pts.filter((p) => p.i >= lastSettledIdx).map((p) => p.s);
    if (solidPts.length > 1)
      svg.append(svgEl("polyline", { class: "series-burn", points: solidPts.join(" ") }));
    if (fillingPts.length > 1)
      svg.append(
        svgEl("polyline", {
          class: "series-burn series-burn-filling",
          points: fillingPts.join(" "),
        }),
      );
    lineNote =
      `line = ${overviewMetric === "cost" ? "$/h" : "tok/h"} burn (${
        winBuckets > 1
          ? `${smoothingSpanMinutes(data.bucketMinutes)}-min smoothed`
          : "per-bucket rate"
      })`;
  }

  drawXAxis(svg, {
    startsMs: bucketStarts,
    bucketMinutes: data.bucketMinutes,
    windowMinutes: data.windowMinutes,
    dayAxis,
    padL,
    padB,
    H,
    step,
  });

  // --- Crosshair + shared readout ----------------------------------------
  // At the ≤7d rung a column is ~4 px wide (169 of them across a half-row
  // panel), and a per-column <title> is unreachable at that size: the pointer
  // has to rest inside one 4px target for the browser's own delay, and the
  // tooltip then covers the columns either side of it. So the hovered column's
  // detail is written into ONE line above the chart, driven off the pointer's x
  // rather than off which element is under it — the columns' own <title>s stay
  // for the wide-bucket windows, where they are hittable.
  //
  // The line is RESERVED (it holds its height while empty), so moving the
  // pointer across the plot never reflows the chart under it.
  const readout = el("div", { class: "series-readout" });
  // Names the metric the readout will actually quote — under Tokens this line
  // promised a cost it then never printed.
  const READOUT_IDLE = `Hover a column for its ${
    overviewMetric === "cost" ? "cost" : "tokens"
  }, share and model split.`;
  readout.textContent = READOUT_IDLE;
  panel.append(readout);

  const cross = svgEl("line", {
    class: "series-cross",
    y1: String(padT),
    y2: String(padT + plotH),
    x1: "0",
    x2: "0",
    // Hidden by opacity rather than `display`, so the first move only has to
    // move the line rather than lay it out. The value lives HERE and not in the
    // sheet: a CSS `opacity` declaration outranks a presentation attribute, so
    // one there would pin the crosshair permanently visible.
    opacity: "0",
  });
  svg.append(cross);

  const showColumn = (i: number) => {
    const cx = (padL + i * step + step / 2).toFixed(1);
    cross.setAttribute("x1", cx);
    cross.setAttribute("x2", cx);
    cross.setAttribute("opacity", "0.55");
    const b = buckets[i]!;
    // "Of the week" only where this column's own week has an absolute level
    // (`weekBasisAt`) — a rebased older segment is another week's spend against
    // this week's allowance. The settled set and the partial-edge flag come in
    // too, so the readout's denominators are the header stats' denominators.
    const f = columnFacts(colTotals, i, {
      budget: overlay && weekBasisAt(segments, i) ? overlay.budget : null,
      settled,
      dropFirst,
    });
    const parts = [
      bucketTimeLabel(new Date(b.start), data.bucketMinutes, data.windowMinutes),
      fmtMetric(f.value),
    ];
    // The same word the caption under the chart uses for this edge — the
    // columns there are FADED, never "shaded" (which is the quiet-hours mark).
    // Early in the line, not last: the readout is one ellipsised row, so a
    // trailing clause is the first thing a narrow panel cuts, and this one
    // qualifies every number after it.
    if (filling[i]) parts.push("faded: still filling in");
    // Two decimals under 0.1%, where one would print every hour of a week as
    // "0.0% of the week" — with a floor at <0.01%, below which two decimals
    // print "0.00%" and say even less than the floor does.
    if (f.sharePct !== null)
      parts.push(
        `${
          f.sharePct <= 0
            ? "0%"
            : f.sharePct < 0.01
            ? "<0.01%"
            : f.sharePct < 0.1
            ? `${f.sharePct.toFixed(2)}%`
            : `${f.sharePct.toFixed(1)}%`
        } of the ${f.basis}`,
      );
    // The running total is the window's, plus — where the cumulative line is
    // drawn — the level that line is AT here, so the readout and the curve
    // cannot quote two different weeks.
    const cum = segments ? cumPctAt(segments, i) : null;
    // `week at N%` stays on the partial edge — the cumulative overlay draws
    // EVERY column, that one included, so the level under the cursor is real.
    // The running total does not: `columnFacts` returns null there, because the
    // panel counts that bucket nowhere, and printing the sum that starts after
    // it put "$0.00 so far" beside the column's own non-zero value. Naming the
    // edge is the honest reading of a missing number.
    const weekAt = cum === null ? "" : ` · week at ${cum.toFixed(1)}%`;
    parts.push(
      f.running === null
        ? `partial oldest bucket${weekAt}`
        : `${fmtMetric(f.running)} so far${weekAt}`,
    );
    const split = order
      .filter((m) => {
        const u = b.models[m.model];
        return !!u && metricVal(u) > 0;
      })
      .map((m) => `${modelLabel(m.model)} ${fmtMetric(metricVal(b.models[m.model]!))}`);
    parts.push(split.length ? split.join(", ") : "idle");
    readout.textContent = parts.join(" · ");
  };
  const clearColumn = () => {
    cross.setAttribute("opacity", "0");
    readout.textContent = READOUT_IDLE;
  };
  svg.addEventListener("mousemove", (ev) => {
    // Client x → viewBox units through the SVG's MEASURED box, not through `W`:
    // below `chartwidth.ts`'s CHART_MIN_WIDTH the sheet scales the whole SVG to fit, and a pointer
    // mapped against the unscaled width would read the wrong column.
    const box = svg.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const vx = ((ev.clientX - box.left) / box.width) * W;
    // Guarded on y as well as x, over the SAME rect as `.series-hit`. The
    // listener is on the root <svg>, which extends past the plot to hold the
    // x-axis furniture (and `overflow: visible` lets marks paint outside it), so
    // an x-only guard handed a full readout to a pointer resting on the weekday
    // labels below the chart, with a crosshair drawn over columns it was not on.
    const vy = ((ev.clientY - box.top) / box.height) * H;
    const i = Math.floor((vx - padL) / step);
    if (i < 0 || i >= cols || vy < padT || vy > padT + plotH) clearColumn();
    else showColumn(i);
  });
  svg.addEventListener("mouseleave", clearColumn);
  panel.append(svg);

  panel.append(
    el(
      "div",
      { class: "series-note" },
      // The window is stated ONCE per panel: in the heading when the caller
      // supplied one (the project tab's "Cost by model · Last 6 hours"), here
      // otherwise (the overview's heading is just "By model over time").
      // Bucket size only ever lives here.
      `${opts.heading ? "" : `${seriesCaptionLabel()} · `}${
        data.bucketMinutes % 60 === 0 ? `${data.bucketMinutes / 60}h` : `${data.bucketMinutes}-min`
      } buckets · ${lineNote} · ` +
        // The quiet-hours bands are the only mark on this chart with no other
        // key, and only named when some were actually drawn — the clause is a
        // reading of the rendering, not a claim about the payload. SHADED is
        // theirs and FADED is the right edge's; the two marks mean opposite
        // things (a night that cost nothing vs. rows that have not landed yet)
        // and must never trade words.
        (darkSpans.length ? "shaded columns = hours you rarely work · " : "") +
        // "shaded edge" outlived its pitch: at 60-min buckets the still-filling
        // rect is ONE column — 6.07 units on the half-width panel, measured
        // 2026-08-08. Points at the columns' own dimming (opacity .45) instead
        // of widening the rect, which `fillingFlags` documents as matching the
        // settled set exactly.
        "faded right edge = last ~10 min still filling in (remote host up to ~10 min behind)",
    ),
  );

  // --- The four window stats, in the panel HEADER ------------------------
  // They were four `.stat-row` tiles under the chart: 83 px of tiles plus their
  // 10 px margin, measured on the running dashboard at 1600px, to say four
  // numbers. As one line beside the title they say the same four, and the
  // panel's content height goes 454 px → 378 px (the readout above the chart
  // costs 17 px of that back).
  //
  // Rates over the SETTLED set (computed above): the trailing still-filling
  // buckets — and the partial oldest bucket, if any — are excluded before
  // averaging, so neither can drag messages/min or the now-rate. Ratios
  // (cache-hit, output-share) are scale-free so the exclusion barely moves
  // them, but all four share the one settled set to keep a single consistent
  // story.
  const totals = sumSettled(
    buckets.map<BucketComponents>((b) => ({
      input: b.input,
      output: b.output,
      cacheRead: b.cacheRead,
      messages: b.messages,
      tokens: Object.values(b.models).reduce((n, u) => n + u.tokens, 0),
    })),
    settled,
    data.bucketMinutes,
  );
  // The "now" rate over a FIXED trailing 3 h of settled columns, not over the
  // last settled bucket: at the ≤7d rung a bucket is a whole hour, and on the
  // real week the two forms disagree by ≥3x on 24 of the 126 hours that had a
  // burn at all. `RATE_NOW_SPAN_MINUTES` carries that measurement and
  // `rateNowTrailing` the wide-bucket guard.
  const nowRate = rateNowTrailing(colTotals, settled, data.bucketMinutes);
  const nowSpan = rateNowSpanMinutes(data.bucketMinutes, settled.length);
  // THE NOW-RATE LEADS, AND THE ORDER IS LOAD-BEARING. The strip shrinks rather
  // than wraps (see the sheet), so between ~1101 and ~1300px the LAST stat is
  // ellipsised — and with the now-rate last that read "$12.8…", a truncated
  // dollar figure that parses as a complete one. Nothing marks it as clipped.
  // With msgs/min last the tail degrades harmlessly: "3.1 msgs/mi…" is visibly
  // an unfinished word, and the one stat whose number must not be misread is the
  // one that never gets cut.
  for (const [text, tip] of [
    [
      // " now" carries the whole meaning of this stat: the other three are
      // window figures, and a bare "$12.80/h" beside them reads as a fourth one
      // rather than as a current rate. The span it averages stays in the title.
      nowRate === null ? "—" : `${fmtRate(nowRate)} now`,
      nowRate === null
        ? "no settled bucket yet"
        : `${overviewMetric === "cost" ? "$" : "tokens"} per hour over the last ${
            nowSpan >= 60 && nowSpan % 60 === 0 ? `${nowSpan / 60} h` : `${nowSpan} min`
          } of settled buckets`,
    ],
    [`${fmtPct(cacheHitRatio(totals))} cache`, "cache-read share of all reads, settled buckets"],
    [`${fmtPct(outputShare(totals))} output`, "output share of all tokens, settled buckets"],
    [`${fmtMsgsPerMin(msgsPerMin(totals))} msgs/min`, "over the settled buckets"],
  ] as const) {
    if (statsStrip.childNodes.length) statsStrip.append(" · ");
    statsStrip.append(el("span", { class: "series-stat", title: tip }, text));
  }
  // Forward the WHOLE bag, not just the size: this fires synchronously on the
  // first measurement, so dropping `heading`/`expandable`/`fraction` here would
  // turn the project tab's panel back into an overview panel the moment it
  // mounted.
  //
  // The fourth argument is what opts this panel — alone among the four charts —
  // into filling the height it was given as well as the width it was given. It
  // carries `H`, the height this render actually drew at, so the observer's
  // comparison is against the drawing rather than against what the caller asked
  // for and the clamp may have refused.
  observeChartWidth(
    panel,
    W,
    (w, h) => replaceChartPanel(panel, renderSeriesPanel(data, lim, { ...opts, width: w, height: h })),
    opts.fillTo && { chart: svg, drawnAt: H, to: opts.fillTo },
  );
  return panel;
}

// --- Delegation breakdown (parent model → child model) -----------------------

// Set when a window refetch fails; rendered inside this panel only, never
// replacing the whole dashboard.
let delegationError: string | null = null;

/**
 * The delegation panel: one stacked horizontal bar per parent model showing
 * where that model's sessions spent — the "kept for itself" slice first (the
 * parent's own color), then each delegated child model by `modelColor`, and the
 * unattributable bucket in gray as its own labeled row. Reuses the `.pm-*`
 * stacked-bar idiom from `renderRecent`. Its window (Since reset / 1h / 24h / 7d / 30d / 3m / 6m / 1y)
 * is a server param (re-fetches only this panel); the metric (Cost / Tokens) is
 * client-side, since each row carries both. Answers "when a model runs the main
 * loop, where does the money actually go?" — the measurable check on the
 * fable-orchestrate delegate-to-subagents pattern.
 */
function renderDelegationPanel(data: Delegation): HTMLElement {
  const panel = el("div", { class: "panel deleg-panel" });
  const cost = overviewMetric === "cost";
  const fmt = cost ? formatUsd : formatTokens;
  const pv = (p: DelegationParent) => (cost ? p.totalCostUSD : p.totalTokens);
  const cv = (c: DelegationChild) => (cost ? c.costUSD : c.totalTokens);
  const ownV = (p: DelegationParent) => (cost ? p.ownCostUSD : p.ownTokens);
  const delV = (p: DelegationParent) => (cost ? p.delegatedCostUSD : p.delegatedTokens);

  // Window and metric (Cost/Tokens) both live in the shared header bar now.
  const head = el("div", { class: "recent-head" });
  head.append(el("h2", { style: "margin:0" }, "Delegation · parent → child model"));
  addExpandToggle(head, panel, "delegation", "Delegation");
  panel.append(head);

  if (delegationError) {
    panel.append(el("div", { class: "warn" }, `Error: ${delegationError}`));
    return panel;
  }

  // `overviewScopeTail` rather than this panel's own copy of the same two
  // phrases: the copy said "since the weekly reset" outright, which is a claim
  // about a reset the switch can move. One spelling, and the delegation panel
  // now names the span the way every other panel on the page does.
  const spanTail = overviewScopeTail();

  // Rank parents by the active metric, dropping any with no measurable value in
  // it (a parent can be $0 in Cost view if all its rows are on unpriced models).
  const ranked = data.parents.filter((p) => pv(p) > 0).sort((a, b) =>
    // Keep the unattributed bucket last regardless of size (server already does,
    // but re-sorting by the active metric could otherwise float it up).
    Number(a.unattributed) - Number(b.unattributed) || pv(b) - pv(a),
  );
  if (!ranked.length) {
    if (!data.parents.length) {
      panel.append(el("div", { class: "muted" }, `No delegation activity ${spanTail}.`));
    } else {
      const other = cost ? "Tokens" : "Cost";
      panel.append(
        el("div", { class: "muted" },
          `No ${overviewMetric} recorded ${spanTail} (unpriced models?) — try the ${other} view.`),
      );
    }
    return panel;
  }
  const max = pv(ranked[0]!);

  // Shared color legend built from the child models actually shown (excluding the
  // gray unattributed bucket, which gets its own note below). Cost-desc so the
  // busiest models lead.
  const legendTotals = new Map<string, ModelUsage>();
  for (const p of ranked) {
    if (p.unattributed) continue;
    for (const c of p.children) {
      const v = cv(c);
      if (v <= 0) continue;
      const e = legendTotals.get(c.childModel) ?? { model: c.childModel, tokens: 0, costUSD: 0 };
      e.tokens += c.totalTokens;
      e.costUSD += c.costUSD;
      legendTotals.set(c.childModel, e);
    }
  }
  const legendOrder = [...legendTotals.values()].sort(
    (a, b) => (cost ? b.costUSD - a.costUSD : b.tokens - a.tokens),
  );
  if (legendOrder.length) {
    panel.append(modelLegend(legendOrder, (m) => modelLabel(m.model), () => true));
  }

  for (const p of ranked) {
    const total = pv(p);
    const row = el("div", { class: "pm-row", style: "cursor:default" });
    const track = el("div", { class: "pm-track" });
    const fill = el("div", { class: "pm-fill" });
    fill.style.width = `${Math.max(0.5, (total / max) * 100)}%`;
    // Order segments by the ACTIVE metric client-side (self slice always first):
    // the server sorts children cost-desc, so in Tokens view we must re-sort here
    // rather than render the cost order under a tokens axis.
    const orderedChildren = [...p.children].sort(
      (a, b) =>
        Number(b.isSelf) - Number(a.isSelf) || cv(b) - cv(a) || b.totalTokens - a.totalTokens,
    );
    for (const c of orderedChildren) {
      const v = cv(c);
      if (v <= 0) continue;
      // A same-model subagent delegates to the parent's own model, so it shares
      // the parent color — hatch it so it stays visually distinct from the solid
      // self slice while still reading as that model.
      const sameModelDeleg = !p.unattributed && !c.isSelf && c.childModel === p.parentModel;
      const seg = el("div", { class: "pm-seg" });
      seg.style.width = `${(v / total) * 100}%`;
      // Unattributed bucket is gray throughout; a real parent's self-slice takes
      // the parent color, its delegated slices the child model's color.
      const baseColor = p.unattributed
        ? "var(--muted)"
        : c.isSelf
          ? modelColor(p.parentModel)
          : modelColor(c.childModel);
      seg.style.background = sameModelDeleg
        ? `repeating-linear-gradient(45deg, rgba(0,0,0,0.32) 0 3px, rgba(0,0,0,0) 3px 6px), ${baseColor}`
        : baseColor;
      const share = total > 0 ? Math.round((v / total) * 100) : 0;
      seg.title = p.unattributed
        ? `unattributed · ${modelLabel(c.childModel)}: ${fmt(v)} · ${share}%`
        : c.isSelf
          ? `${modelLabel(p.parentModel)} · kept for itself: ${fmt(v)} · ${share}%`
          : sameModelDeleg
            ? `→ ${modelLabel(c.childModel)} (subagent, same model): ${fmt(v)} · ${share}%`
            : `→ ${modelLabel(c.childModel)}: ${fmt(v)} · ${share}%`;
      fill.append(seg);
    }
    track.append(fill);
    const labelText = p.unattributed ? "unattributed" : modelLabel(p.parentModel);
    const labelCell = el("div", { class: "pm-label", title: labelText }, labelText);
    if (p.unattributed) labelCell.append(" ", el("span", { class: "pill" }, "?"));
    row.append(labelCell, track, el("div", { class: "pm-val" }, fmt(total)));
    panel.append(row);

    // One-line takeaway under the bar.
    if (p.unattributed) {
      panel.append(
        el("div", { class: "deleg-take muted" },
          `${fmt(total)} not attributable to a parent model — subagent rows whose ` +
            `session has no main-loop row in this window, or rows with no session id.`),
      );
    } else {
      const own = ownV(p);
      const del = delV(p);
      // Biggest delegated child by the ACTIVE metric drives the "(N% to X)" tail.
      // `orderedChildren` is already self-first then active-metric-desc, so the
      // first non-self entry is the top delegate in both Cost and Tokens views.
      const topChild = orderedChildren.find((c) => !c.isSelf && cv(c) > 0);
      const delNote =
        del > 0 && topChild
          ? `${fmt(del)} delegated (${Math.round((cv(topChild) / del) * 100)}% to ${modelLabel(topChild.childModel)})`
          : "nothing delegated";
      panel.append(
        el("div", { class: "deleg-take muted" },
          `${modelLabel(p.parentModel)}: ${fmt(own)} own · ${delNote}`),
      );
    }
  }
  return panel;
}

// --- Concurrency history (how many agents were working at once) --------------

// Set when a window refetch fails; rendered inside this panel only, never
// replacing the whole dashboard (same discipline as seriesError/delegationError).
let concurrencyError: string | null = null;

// Two fixed colors, deliberately NOT `modelColor` values: this chart's stack is
// split by WHO was working (main loop vs delegated subagent), not by model, and
// reusing a model hue here would imply a model.
const CONC_MAIN_COLOR = "#58a6ff";
const CONC_AGENT_COLOR = "#e3b341";

/**
 * The concurrency panel: one column per bucket showing the PEAK number of
 * agents working simultaneously inside it, stacked as main loops + subagents.
 *
 * The stack is honest because the server records the split at the peak INSTANT,
 * so `peakMain + peakAgents === peak` always — it is one snapshot, not two
 * independent maxima added together. The tooltip additionally reports how many
 * distinct actors merely touched the bucket, which at wide bucket sizes is much
 * larger than the peak and is the number people intuitively (and wrongly)
 * expect a bar this tall to mean.
 *
 * Shares the overview's window toggle, and its bucket grid is the by-model
 * chart's grid, so a spike here lines up with the spend it caused up there.
 */
function renderConcurrencyPanel(data: Concurrency, width?: number): HTMLElement {
  const panel = el("div", { class: "panel" });
  const head = el("div", { class: "series-head" });
  head.append(el("h2", { style: "margin:0" }, "Agents working at once"));
  addExpandToggle(head, panel, "concurrency", "Agents working at once");
  panel.append(head);

  if (concurrencyError) {
    panel.append(el("div", { class: "warn" }, `Error: ${concurrencyError}`));
    return panel;
  }

  const buckets = data.buckets;
  if (!buckets.length || data.peak <= 0) {
    panel.append(
      el(
        "div",
        { class: "muted" },
        `No activity in this window (${seriesWindowLabel().toLowerCase()}).`,
      ),
    );
    return panel;
  }

  // Legend (same swatch idiom as the model legend, different meaning).
  const legend = el("div", { class: "recent-legend" });
  for (const [color, label] of [
    [CONC_MAIN_COLOR, "main sessions"],
    [CONC_AGENT_COLOR, "subagents"],
  ] as const) {
    const swatch = el("div", { class: "recent-swatch" });
    swatch.style.background = color;
    legend.append(el("div", { class: "recent-legend-row" }, swatch, label));
  }
  panel.append(legend);

  // Same geometry as the by-model chart so the two read as one pair, except for
  // the width, which is now each panel's own real width (see `chartWidth`) —
  // this chart is full width and the by-model one is half a row, so their
  // columns are different sizes and have never been aligned with each other.
  // What ties them together is the shared bucket GRID (see the doc above): the
  // n-th column of each covers the same slice of time whatever it is drawn at.
  const cols = buckets.length;
  const W = chartWidth(width);
  const H = 180;
  const padL = 44;
  const padR = 34;
  const padT = 8;
  const plotW = W - padL - padR;
  const { max, ticks } = countAxis(data.peak, 4);
  const step = plotW / cols;
  const bw = Math.max(1, step - (cols > 40 ? 0.5 : 1.5));
  // Same axis rule as the by-model chart — it shares the bucket ladder, so it
  // shares the column count and the unreadability that comes with it.
  const bucketStarts = buckets.map((b) => Date.parse(b.start));
  const dayAxis = dayAxisTicks(bucketStarts, data.bucketMinutes, step);
  const padB = dayAxis ? X_AXIS_PAD_B_DAYS : X_AXIS_PAD_B;
  const plotH = H - padT - padB;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`,
    style: `width:${W}px;max-width:100%;height:auto;overflow:visible`,
  });

  for (const t of ticks) {
    const y = padT + plotH - (t / max) * plotH;
    svg.append(
      svgEl("line", {
        class: "gridline",
        x1: String(padL),
        y1: String(y),
        x2: String(W - padR),
        y2: String(y),
      }),
    );
    const label = svgEl("text", { x: String(padL - 5), y: String(y + 3), "text-anchor": "end" });
    label.textContent = String(t);
    svg.append(label);
  }
  drawDaySeparators(svg, { dayAxis, padL, padT, plotH, step });

  // The trailing "still filling in" region, exactly as the by-model chart marks
  // it: remote rows land up to ~10 min late, so the newest columns can only
  // ever undercount concurrency.
  const filling = fillingFlags(bucketStarts, Date.parse(data.generatedAt), data.bucketMinutes);
  const firstFill = filling.indexOf(true);
  if (firstFill >= 0) {
    const fx = padL + firstFill * step;
    svg.append(
      svgEl("rect", {
        class: "series-fresh",
        x: String(fx),
        y: String(padT),
        width: String(W - padR - fx),
        height: String(plotH),
      }),
    );
  }

  buckets.forEach((b, i) => {
    const x = padL + i * step + (step - bw) / 2;
    const g = svgEl("g");
    if (filling[i]) g.setAttribute("opacity", "0.45");

    const title = svgEl("title");
    const bLabel = bucketTimeLabel(new Date(b.start), data.bucketMinutes, data.windowMinutes);
    const lines = [`${bLabel}${filling[i] ? " · still filling in" : ""}`];
    if (b.peak > 0) {
      lines.push(`peak ${b.peak} at once (${b.peakMain} main + ${b.peakAgents} subagent)`);
      // Only worth saying when it differs — otherwise it just repeats the peak.
      if (b.active > b.peak) lines.push(`${b.active} active during the bucket`);
    } else {
      lines.push("nobody working");
    }
    title.textContent = lines.join("\n");
    g.append(title);

    let yCursor = padT + plotH;
    for (const [v, color] of [
      [b.peakMain, CONC_MAIN_COLOR],
      [b.peakAgents, CONC_AGENT_COLOR],
    ] as const) {
      if (v <= 0) continue;
      const h = (v / max) * plotH;
      yCursor -= h;
      const rect = svgEl("rect", {
        x: String(x),
        y: String(yCursor),
        width: String(bw),
        height: String(Math.max(0, h)),
      });
      rect.setAttribute("fill", color);
      g.append(rect);
    }
    // Idle columns still need a hover target for their tooltip.
    if (b.peak <= 0) {
      g.append(
        svgEl("rect", {
          x: String(x),
          y: String(padT),
          width: String(bw),
          height: String(plotH),
          fill: "transparent",
        }),
      );
    }
    svg.append(g);
  });

  drawXAxis(svg, {
    startsMs: bucketStarts,
    bucketMinutes: data.bucketMinutes,
    windowMinutes: data.windowMinutes,
    dayAxis,
    padL,
    padB,
    H,
    step,
  });
  panel.append(svg);

  panel.append(
    el(
      "div",
      { class: "series-note" },
      `${seriesCaptionLabel()} · ${
        data.bucketMinutes % 60 === 0 ? `${data.bucketMinutes / 60}h` : `${data.bucketMinutes}-min`
      } buckets · bar = peak simultaneous workers in the bucket · ` +
        `a worker's activity ends after ${data.gapMinutes} min of silence`,
    ),
  );

  // Window-level tiles. "Busiest" is the peak bucket's local time, so the
  // headline number can be located on the chart; "spans" counts working
  // stretches, which is what the gap rule actually produces.
  const peakAt = data.peakAtIso ? new Date(data.peakAtIso) : null;
  // "Busy buckets" counts over the SETTLED columns only — the same discipline
  // the by-model panel's stat row uses (see the note above its `sumSettled`
  // call): the trailing still-filling buckets can only ever undercount, and the
  // grid's oldest bucket is a partial span whenever `sinceIso` doesn't land on a
  // slot boundary. Counting either one in the DENOMINATOR while it can't fairly
  // reach the numerator would quietly depress the percentage; both ends are
  // therefore dropped from numerator AND denominator, and the "N of M" copy
  // names the same settled set.
  const settled = settledIndices(
    filling,
    firstBucketPartial(bucketStarts[0]!, Date.parse(data.sinceIso)),
  );
  const settledCols = settled.length;
  const busy = settled.reduce((n, i) => n + (buckets[i]!.peak > 0 ? 1 : 0), 0);
  const statRow = el("div", { class: "stat-row" });
  statRow.append(
    statCard("Peak at once", String(data.peak), "highest simultaneous"),
    statCard(
      "Busiest",
      peakAt ? bucketTimeLabel(peakAt, data.bucketMinutes, data.windowMinutes) : "—",
      "bucket of the peak",
    ),
    statCard("Working spans", String(data.spans), "activity stretches"),
    statCard(
      "Busy buckets",
      settledCols ? `${Math.round((busy / settledCols) * 100)}%` : "—",
      settledCols ? `${busy} of ${settledCols} settled had someone working` : "no settled buckets",
    ),
  );
  panel.append(statRow);
  observeChartWidth(panel, W, (w) =>
    replaceChartPanel(panel, renderConcurrencyPanel(data, w)),
  );
  return panel;
}

// --- Projects overview (sortable, grouped tree) -------------------------------

type SortKey = NodeSortKey;

const sortState: { key: SortKey; dir: 1 | -1 } = { key: "lastActivity", dir: -1 };

/** Activity within this window renders the green "live" dot in the table. */
const LIVE_SECONDS = 10 * 60;

/**
 * Expanded node keys. Top-level groups are opened on the first render (see
 * `expandedInit`) so the table opens on something useful rather than five
 * closed folders; everything below stays shut until asked for.
 */
const expanded = new Set<string>();
let expandedInit = false;

function renderProjects(projects: ProjectSummary[]): HTMLElement {
  // One reference instant for the whole render, so every row's liveness is
  // judged against the same clock.
  const now = Date.now();

  const tree = sortTree(buildProjectTree(projects), sortState.key, sortState.dir);
  if (!expandedInit) {
    for (const k of topLevelKeys(tree)) expanded.add(k);
    expandedInit = true;
  }

  // Slimmer 1b columns: host rides as a pill in the project cell; tokens and
  // session count move to the row tooltip (still on the detail page in full).
  const cols: { key: SortKey; label: string; num: boolean; cell: (n: ProjectNode) => Node }[] = [
    {
      key: "label",
      label: "Project",
      num: false,
      cell: (n) => {
        const c = el("span", {}, n.label);
        // Mark the ephemeral-scratchpad group so its rows read as throwaway
        // session temp dirs, not real projects.
        if (n.key === "g:scratchpad") {
          c.append(" ", el("span", { class: "pill" }, "ephemeral"));
        }
        // Host pills only below the top level: a group spans every host, so
        // listing them all there is noise rather than information.
        if (!n.key.startsWith("g:")) {
          for (const h of n.hosts) c.append(" ", el("span", { class: "pill" }, h));
        }
        // Only interior nodes advertise a count — on a leaf it would always
        // read "1" and add nothing.
        if (n.children.length) c.append(" ", el("span", { class: "pill count" }, String(n.count)));
        return c;
      },
    },
    {
      key: "lastActivity",
      label: "Last activity",
      num: false,
      cell: (n) => {
        // Negative ages (future timestamps from a clock-skewed synced host, or
        // a corrupt row) must NOT read as live — they'd pin the dot green.
        const ageSec = (now - Date.parse(n.lastActivity)) / 1000;
        return ageSec >= 0 && ageSec < LIVE_SECONDS
          ? el("span", { class: "live" }, `● ${formatRelative(n.lastActivity)}`)
          : el("span", { class: "muted" }, formatRelative(n.lastActivity));
      },
    },
    { key: "costThisWeek", label: "This week", num: true, cell: (n) => el("span", {}, formatUsd(n.costThisWeek)) },
    { key: "costUSD", label: "Total cost", num: true, cell: (n) => el("span", {}, formatUsd(n.costUSD)) },
  ];

  // Bars are scaled against the biggest top-level group, so a child's bar is
  // directly comparable to its parent's rather than being renormalized per
  // level (which would make a small group's top project look like a big one).
  const maxCost = Math.max(...tree.map((n) => n.costUSD), 0.0001);

  const thead = el("thead");
  const htr = el("tr");
  for (const c of cols) {
    const arrow = sortState.key === c.key ? (sortState.dir === 1 ? " ▲" : " ▼") : "";
    const th = el("th", c.num ? { class: "num" } : {}, c.label);
    if (arrow) th.append(el("span", { class: "arrow" }, arrow));
    th.onclick = () => {
      if (sortState.key === c.key) sortState.dir = (sortState.dir * -1) as 1 | -1;
      else {
        sortState.key = c.key;
        sortState.dir = c.num ? -1 : 1;
      }
      void renderRoute();
    };
    htr.append(th);
  }
  // Share-of-spend bar (relative to the biggest group) — visual, not sortable.
  htr.append(el("th", { style: "cursor:default" }, "Share of spend"));
  thead.append(htr);

  const tbody = el("tbody");

  const toggle = (n: ProjectNode, open: boolean): void => {
    if (open) expanded.delete(n.key);
    else expanded.add(n.key);
    void renderRoute();
  };

  const addRow = (n: ProjectNode, depth: number): void => {
    const open = expanded.has(n.key);
    // Labels are relative to their parent (`bots/jarvis`, `(root)`), so leaves
    // carry the full path in the tooltip — otherwise a row like "tmp" under
    // "other" is unidentifiable.
    const stats = `${formatTokens(n.totalTokens)} tokens · ${n.sessionCount} sessions`;
    const tr = el("tr", { title: n.project ? `${n.project}\n${stats}` : stats });
    if (depth === 0) tr.className = "group-row";

    for (const c of cols) {
      const td = el("td", c.num ? { class: "num" } : {}, c.cell(n));
      if (c.key === "label") {
        td.style.paddingLeft = `${10 + depth * 18}px`;
        // The twisty occupies a fixed slot on every row so labels line up
        // whether or not a row can expand.
        const twisty = el(
          "span",
          { class: n.children.length ? "twisty" : "twisty empty" },
          n.children.length ? (open ? "▾" : "▸") : "",
        );
        // The twisty is its own click target: a row can both link to a project
        // and expand (a repo that is itself a cwd and has subdirectories), so
        // expanding must not be reachable only through the row handler.
        if (n.children.length) {
          twisty.onclick = (ev) => {
            ev.stopPropagation();
            toggle(n, open);
          };
        }
        td.prepend(twisty);
      }
      tr.append(td);
    }

    const track = el("div", { class: "share-track" });
    const fill = el("div", { class: "share-fill" });
    // A $0 project (all-unpriced usage) gets NO bar — a floored 1% fill would
    // imply spend that doesn't exist. The floor only applies to real spend.
    fill.style.width =
      n.costUSD > 0 ? `${Math.max(1, (n.costUSD / maxCost) * 100)}%` : "0";
    track.append(fill);
    tr.append(el("td", {}, track));

    // Linking wins on the row body (a repo row opens its own detail page, as
    // it did before grouping); expanding lives on the twisty above. A pure
    // container has nothing to link to, so its whole row toggles.
    tr.onclick = () => {
      if (n.project) {
        location.hash = "#/project/" + encodeURIComponent(n.project);
        return;
      }
      if (n.children.length) toggle(n, open);
    };

    tbody.append(tr);
    if (open) for (const c of n.children) addRow(c, depth + 1);
  };

  for (const n of tree) addRow(n, 0);

  const table = el("table");
  table.append(thead, tbody);
  const panel = el("div", { class: "panel" });

  const head = el("div", { class: "panel-head" });
  head.append(el("h2", {}, `Projects (${projects.length} in ${tree.length} groups)`));
  // "All open" means every expandable node is open — not merely that something
  // below the top level is visible, which would be true the moment one group
  // is expanded and would hide "Expand all" for the rest of the session.
  const expandable = expandableKeys(tree);
  if (expandable.length) {
    const allOpen = expandable.every((k) => expanded.has(k));
    const toggleAll = el("button", { class: "linkbtn" }, allOpen ? "Collapse all" : "Expand all");
    toggleAll.onclick = () => {
      expanded.clear();
      if (!allOpen) for (const k of expandable) expanded.add(k);
      void renderRoute();
    };
    head.append(toggleAll);
  }
  panel.append(head, table);
  return panel;
}

// --- Ranked usage bars (shared by the by-project and by-model tabs) -----------

type UsageMetric = "costUSD" | "totalTokens";
let usageMetric: UsageMetric = "costUSD";

interface UsageBarItem {
  label: string;
  title: string;
  costUSD: number;
  totalTokens: number;
  muted?: boolean; // dim the bar (e.g. unpriced models)
  onClick?: () => void;
}

function renderUsageBars(
  heading: string,
  items: UsageBarItem[],
  note?: string,
): HTMLElement {
  const panel = el("div", { class: "panel" });
  const head = el("div", {
    style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:12px",
  });
  head.append(el("h2", { style: "margin:0" }, heading));

  const toggle = el("div", { class: "seg" });
  const mkBtn = (label: string, metric: UsageMetric) => {
    const b = el("button", metric === usageMetric ? { class: "active" } : {}, label);
    b.onclick = () => {
      usageMetric = metric;
      void renderRoute();
    };
    return b;
  };
  toggle.append(mkBtn("Cost", "costUSD"), mkBtn("Tokens", "totalTokens"));
  head.append(toggle);
  panel.append(head);
  if (note) {
    panel.append(el("div", { class: "recent-note" }, note));
  }

  if (!items.length) {
    panel.append(el("div", { class: "muted" }, "No data."));
    return panel;
  }

  const sorted = [...items].sort((a, b) => b[usageMetric] - a[usageMetric]);
  const max = Math.max(...sorted.map((p) => p[usageMetric]), 1);
  const fmt = usageMetric === "costUSD" ? formatUsd : formatTokens;

  for (const it of sorted) {
    const row = el("div", { class: "ubar-row" });
    const track = el("div", { class: "ubar-track" });
    const fill = el("div", { class: "ubar-fill" });
    fill.style.width = `${Math.max(0.5, (it[usageMetric] / max) * 100)}%`;
    if (it.muted) fill.style.background = "var(--warn)";
    track.append(fill);
    row.append(
      el("div", { class: "ubar-label", title: it.title }, it.label),
      track,
      el("div", { class: "ubar-val" }, fmt(it[usageMetric])),
    );
    if (it.onClick) row.onclick = it.onClick;
    else row.style.cursor = "default";
    panel.append(row);
  }
  return panel;
}

function renderProjectUsageBars(projects: ProjectSummary[]): HTMLElement {
  return renderUsageBars(
    "Usage by project",
    projects.map((p) => ({
      label: projectLabel(p.project),
      title: p.project,
      costUSD: p.costUSD,
      totalTokens: p.totalTokens,
      onClick: () => {
        location.hash = "#/project/" + encodeURIComponent(p.project);
      },
    })),
  );
}

function renderModelUsageBars(models: ModelSplit[]): HTMLElement {
  return renderUsageBars(
    "Usage by model",
    models.map((m) => ({
      label: m.model + (m.priced ? "" : " (unpriced)"),
      title: m.model,
      costUSD: m.costUSD,
      totalTokens: m.totalTokens,
      muted: !m.priced,
    })),
  );
}

function renderAgentUsageBars(agents: AgentTypeTotals[]): HTMLElement {
  return renderUsageBars(
    "Usage by agent type",
    agents.map((a) => ({
      label: a.agentType,
      title: `${a.agentType} · ${a.messages} messages`,
      costUSD: a.costUSD,
      totalTokens: a.totalTokens,
    })),
  );
}

function renderTagUsageBars(heading: string, tags: TagTotals[]): HTMLElement {
  return renderUsageBars(
    heading,
    tags.map((t) => ({
      label: t.name,
      title: `${t.name} · ${t.messages} messages`,
      costUSD: t.costUSD,
      totalTokens: t.totalTokens,
    })),
    "Overlapping slices — a message can carry several tags, so these do not sum to the total.",
  );
}

// --- Overview tabs -----------------------------------------------------------

type Tab = "projects" | "usage" | "models" | "agents" | "skills" | "mcp";
let activeTab: Tab = "projects";

function renderOverviewBody(
  projects: ProjectSummary[],
  models: ModelSplit[],
  agentTypes: AgentTypeTotals[],
  skills: TagTotals[],
  mcp: TagTotals[],
): HTMLElement {
  // Exhaustive per-tab views: adding a Tab without a view is a type error.
  const views: Record<Tab, { label: string; render: () => HTMLElement }> = {
    projects: { label: "Projects", render: () => renderProjects(projects) },
    usage: { label: "Usage", render: () => renderProjectUsageBars(projects) },
    models: { label: "Models", render: () => renderModelUsageBars(models) },
    agents: { label: "Agents", render: () => renderAgentUsageBars(agentTypes) },
    skills: { label: "Skills", render: () => renderTagUsageBars("Usage during skill turns", skills) },
    mcp: { label: "MCP", render: () => renderTagUsageBars("Usage by MCP server", mcp) },
  };

  const wrap = el("div", {});
  const tabs = el("div", { class: "tabs" });
  for (const [id, view] of Object.entries(views) as [Tab, { label: string }][]) {
    const t = el("div", { class: id === activeTab ? "tab active" : "tab" }, view.label);
    t.onclick = () => {
      activeTab = id;
      void renderRoute();
    };
    tabs.append(t);
  }
  wrap.append(tabs, views[activeTab].render());
  return wrap;
}

// --- Daily bar chart (hand-rolled SVG) ---------------------------------------

/** The bar's own width cap (pre-existing). */
const CHART_MAX_BAR = 28;
/**
 * …and the per-bucket STEP cap this PR adds, deliberately the bar cap plus its
 * 4px gap so the bar cap is exactly reachable and never over-budgeted. See the
 * geometry note in `renderChart` for why the step needs a cap of its own.
 */
const CHART_MAX_STEP = CHART_MAX_BAR + 4;
/**
 * The pre-existing floor on what this chart DRAWS (distinct from
 * CHART_MIN_WIDTH in `chartwidth.ts`, which is how much room a chart believes
 * it has, and is private to that file). A chart this narrow has already stopped responding to the page width.
 */
const CHART_FLOOR_WIDTH = 320;

function renderChart(
  days: DayTotals[],
  metric: "costUSD" | "totalTokens",
  opts: {
    heading?: string;
    xLabel?: (d: DayTotals) => string;
    /** Container width measured after insertion (see `observeChartWidth`). */
    width?: number;
  } = {},
): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(
    el(
      "h2",
      {},
      opts.heading ?? (metric === "costUSD" ? "Daily cost" : "Daily tokens"),
    ),
  );
  if (!days.length) {
    panel.append(el("div", { class: "muted" }, "No data."));
    return panel;
  }

  const values = days.map((d) => d[metric]);
  const H = 200;
  const padL = 48;
  const padR = 10;
  const padB = 40;
  const padT = 10;
  const plotH = H - padB - padT;
  // How much room the panel has (viewport estimate on the first paint, the real
  // measurement on the relayout) — and separately, how much of it this chart
  // should USE. The bar is capped at CHART_MAX_BAR, so unlike the by-model
  // chart's columns the bars here don't grow to fill a wider step: all a wider
  // step buys is empty space between them, and a 4-hour session's hourly cost
  // spread across 1600px is four slabs 400px apart — a diagram of nothing. Cap
  // the STEP at the bar cap plus its gap (so the bar cap is exactly reachable
  // and no wider), which still lets a 90-day chart fill the page.
  //
  // The step cap is what keeps a LONG-ish chart honest, not what keeps a short
  // one compact: at n buckets the natural width is n*32 + 58, so the
  // pre-existing CHART_FLOOR_WIDTH decides the whole answer up to n = 8
  // (a 4-bucket hourly chart's natural width is 186, and it renders at 320
  // exactly as it did before this cap existed). The cap first binds at n = 9.
  const avail = chartWidth(opts.width);
  const natural = days.length * CHART_MAX_STEP + padL + padR;
  const W = Math.max(CHART_FLOOR_WIDTH, Math.min(avail, natural));
  const plotW = W - padL - padR;
  const { max, ticks } = chartScale(values, 4);
  const heights = barHeights(values, max, plotH);
  const bw = Math.max(3, Math.min(CHART_MAX_BAR, plotW / days.length - 4));
  const step = plotW / days.length;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`,
    style: `width:${W}px;max-width:100%;height:auto;overflow:visible`,
  });

  const fmtTick = (v: number) =>
    metric === "costUSD" ? formatUsd(v) : formatTokens(v);

  for (const t of ticks) {
    const y = padT + plotH - (t / max) * plotH;
    svg.append(svgEl("line", { class: "gridline", x1: String(padL), y1: String(y), x2: String(W - padR), y2: String(y) }));
    const label = svgEl("text", { x: String(padL - 6), y: String(y + 3), "text-anchor": "end" });
    label.textContent = fmtTick(t);
    svg.append(label);
  }

  days.forEach((d, i) => {
    const x = padL + i * step + (step - bw) / 2;
    const h = heights[i]!;
    const y = padT + plotH - h;
    const rect = svgEl("rect", {
      class: "bar",
      x: String(x),
      y: String(y),
      width: String(bw),
      height: String(Math.max(0, h)),
      rx: "2",
    });
    const title = svgEl("title");
    title.textContent = `${d.date}: ${formatUsd(d.costUSD)} · ${formatTokens(d.totalTokens)} tok`;
    rect.append(title);
    svg.append(rect);

    // Sparse x labels to avoid clutter.
    if (days.length <= 14 || i % Math.ceil(days.length / 12) === 0) {
      const lbl = svgEl("text", {
        x: String(x + bw / 2),
        y: String(H - padB + 14),
        "text-anchor": "middle",
      });
      lbl.textContent = opts.xLabel ? opts.xLabel(d) : d.date.slice(5); // MM-DD
      svg.append(lbl);
    }
  });

  panel.append(svg);
  // A chart whose natural width is already at or below the floor can never
  // change size — W is `max(FLOOR, min(avail, natural))`, which is the floor for
  // every possible `avail` — so observing it would buy a guaranteed no-op
  // rebuild on every window drag. That is the common case on the session page,
  // where the hourly chart usually has a handful of buckets.
  //
  // Observed against `avail`, never against `W`: W is what the step cap let this
  // chart draw, so comparing the next measurement to it would see a permanent
  // mismatch on every capped chart and relayout forever.
  if (natural > CHART_FLOOR_WIDTH)
    observeChartWidth(panel, avail, (w) =>
      replaceChartPanel(panel, renderChart(days, metric, { ...opts, width: w })),
    );
  return panel;
}

function renderModelSplit(models: ModelSplit[]): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(el("h2", {}, "Model split"));
  if (!models.length) {
    panel.append(el("div", { class: "muted" }, "No data."));
    return panel;
  }
  const maxCost = Math.max(...models.map((m) => m.costUSD), 0.0001);
  for (const m of models) {
    const row = el("div", { class: "split-row" });
    const bar = el("div", { class: "split-bar" });
    bar.style.width = `${Math.max(2, (m.costUSD / maxCost) * 200)}px`;
    if (!m.priced) bar.style.background = "var(--warn)";
    row.append(
      el("div", { style: "width:180px" }, m.model + (m.priced ? "" : " (unpriced)")),
      bar,
      el("div", { class: "muted", style: "width:90px;text-align:right" }, formatUsd(m.costUSD)),
      el("div", { class: "muted", style: "width:80px;text-align:right" }, formatTokens(m.totalTokens)),
    );
    panel.append(row);
  }
  return panel;
}

// --- Project page: the Sessions tab -------------------------------------------

/**
 * How many sessions the project page loads. `/api/sessions` defaults to 50, and
 * EVERY number the Sessions tab prints — the tab count, the per-day totals, the
 * filter's "N of M" — describes exactly the slice that was loaded, so the
 * default silently mislabelled any project with more history than that. 200 is
 * also the cap `/api/session-titles` clamps to, so one figure covers both
 * requests; the toolbar says so out loud when the list is actually at the cap.
 */
const PROJECT_SESSION_LIMIT = 200;

/**
 * The Sessions tab's filter text, and the project it belongs to. Module scope
 * like the tab selection, so flipping to Stats and back keeps the list you had
 * narrowed down — but scoped to ONE project: a filter carried into a different
 * project silently pre-narrows a list you have never seen, and "muninn" typed on
 * one project matches nothing on the next, so the new page just looks empty.
 * Cleared on the first render of a different project.
 */
let sessionFilter = "";
let sessionFilterFor: string | null = null;

/**
 * The project whose titles `/api/session-titles` has already been fetched for.
 * That route head-scans up to 200 transcripts per call, and the upgrade is
 * written onto the session objects the project page holds — so re-fetching on
 * every tab flip and every return from a session page paid for 200 server-side
 * scans to compute a result the client then threw away (`long.length >` is
 * already false for every row). Same memo as `agentPreviewsFor`.
 *
 * KEYED BY PROVIDER AS WELL AS PROJECT, because the route is now scoped by both:
 * two providers are two different top-N session sets, so a key of the project
 * alone said "already fetched" about the OTHER corpus's list. Flip the switch,
 * reopen the same project, and the fetch is skipped for the life of the tab —
 * with the rows it would have upgraded sitting on screen.
 */
let sessionTitlesFor: string | null = null;

/** The memo's key: which list, of which corpus. */
function sessionTitlesKey(project: string): string {
  return `${overviewProvider}\u0000${project}`;
}

/**
 * Sessions tab: a filter box, day-grouped rows with per-day totals, one row per
 * session. The bar scales come from the WHOLE loaded list rather than the
 * filtered subset — the bar means "share of this project's sessions", and having
 * it rescale as you type would make two searches incomparable.
 *
 * `total` is the project's REAL session count (ProjectSummary.sessionCount);
 * `sessions` is only the newest PROJECT_SESSION_LIMIT of them. Everything the
 * tab prints has to keep those two apart — see `paintList`.
 */
function renderSessionList(
  sessions: SessionSummary[],
  project: string,
  total: number,
  token: number,
): HTMLElement {
  if (sessionFilterFor !== project) {
    sessionFilter = "";
    sessionFilterFor = project;
  }
  const wrap = el("div", {});
  const listBox = el("div", {});
  const search = el("input", {
    type: "search",
    placeholder: "Filter sessions…",
    value: sessionFilter,
  });
  const count = el("div", { class: "sub" });
  search.oninput = () => {
    sessionFilter = search.value;
    paintList();
  };
  wrap.append(el("div", { class: "list-toolbar" }, search, count), listBox);

  // The list is truncated when the project has more sessions than were loaded —
  // NOT merely when it filled the limit exactly. A project with exactly 200
  // sessions is complete, and claiming otherwise sends the reader looking for
  // history that is already on screen.
  const truncated = total > sessions.length;

  const scales = {
    cost: sessionBarScale(sessions.map((s) => s.costUSD)),
    minutes: sessionBarScale(
      sessions.map((s) => spanMinutes(s.firstActivity, s.lastActivity)),
    ),
    messages: sessionBarScale(sessions.map((s) => s.messages)),
  };

  const paintList = () => {
    const now = new Date();
    const q = sessionFilter.trim().toLowerCase();
    const filtered = q.length > 0;
    const rows = filtered
      ? sessions.filter(
          (s) =>
            (s.title ?? "").toLowerCase().includes(q) ||
            s.sessionId.toLowerCase().startsWith(q),
        )
      : sessions;
    count.textContent =
      `${rows.length} of ${sessions.length} sessions` +
      (truncated ? ` loaded (newest ${PROJECT_SESSION_LIMIT} of ${total.toLocaleString()})` : "") +
      ` · ${formatUsd(rows.reduce((n, s) => n + s.costUSD, 0))} total`;

    const out = el("div", {});
    if (!rows.length) {
      out.append(
        el("div", { class: "muted" }, sessions.length ? "Nothing matches." : "No sessions."),
      );
      listBox.replaceChildren(out);
      return;
    }
    // Sessions arrive newest-activity first, so each day's rows are contiguous
    // and one pass groups them (no per-heading rescan of the whole list).
    const groups: { day: string; rows: SessionSummary[] }[] = [];
    for (const s of rows) {
      const day = dayBucketLabel(s.lastActivity, now);
      const last = groups[groups.length - 1];
      if (last && last.day === day) last.rows.push(s);
      else groups.push({ day, rows: [s] });
    }
    for (const g of groups) {
      // What a day heading may honestly claim:
      //   - unfiltered and complete: the day's total, full stop;
      //   - filtered: only the MATCHING rows of that day, said out loud, because
      //     the same heading otherwise reports a fraction as the day's total;
      //   - the OLDEST group when the list is truncated: the newest slice of a
      //     day the load cut in half. Measured on this repo: "197 · $5.58" for a
      //     day that really ran 2994 sessions and $128.86.
      const partial = truncated && g === groups[groups.length - 1];
      const head = el("div", { class: "day-head" }, g.day);
      head.append(
        el(
          "span",
          { class: "day-tot" },
          `${g.rows.length}${filtered ? " matching" : ""}` +
            ` · ${formatUsd(g.rows.reduce((n, r) => n + r.costUSD, 0))}`,
        ),
      );
      if (partial) {
        head.append(
          el(
            "span",
            {
              class: "day-tot day-partial",
              title:
                `Only the newest ${PROJECT_SESSION_LIMIT} sessions of this project are ` +
                `loaded, and this day is where the list runs out — its real total is higher.`,
            },
            "(partial day)",
          ),
        );
      }
      out.append(head);
      for (const s of g.rows) out.append(sessionRow(s, scales, now));
    }
    listBox.replaceChildren(out);
  };
  paintList();

  // Longer titles than the stored ones (`session_meta.title` is capped at 120
  // chars AT SCAN TIME, so raising that cap would only help future sessions).
  // Fired AFTER first paint and upgraded in place: the list is already on screen
  // and readable from the stored titles, so a head-scan of 200 transcripts costs
  // a beat rather than blocking the page. `title` is mutated on the array the
  // project page holds, so flipping tabs keeps the upgrade — which is also why
  // this runs at most ONCE per project (see `sessionTitlesFor`), and not at all
  // for a project with nothing to upgrade.
  const titlesKey = sessionTitlesKey(project);
  if (sessions.length && sessionTitlesFor !== titlesKey) {
    sessionTitlesFor = titlesKey; // claimed up front, so a tab flip mid-flight can't refire it
    void getJSON<{ titles: Record<string, string> }>(
      `/api/session-titles?limit=${PROJECT_SESSION_LIMIT}&project=${encodeURIComponent(project)}` +
        // THE SAME PROVIDER THE LIST BESIDE IT ASKED FOR (`renderDetail`'s
        // `/api/sessions`). Absent, this route answers blind — a different
        // top-N than the rows on screen, so the titles land on sessions that
        // are not in the list and the ones that are stay short.
        `&${providerQuery()}`,
    )
      .then((d) => {
        let changed = false;
        for (const s of sessions) {
          const long = d.titles[s.sessionId];
          if (long && long.length > (s.title ?? "").length) {
            s.title = long;
            changed = true;
          }
        }
        // The file's standard stale-response guard: a newer route owns the page,
        // or this particular list node has been replaced by a tab flip.
        if (token !== routeReq || !listBox.isConnected) return;
        if (changed) paintList();
      })
      .catch(() => {
        sessionTitlesFor = null; // a failed fetch must not memoize as "done"
      });
  }
  return wrap;
}

/**
 * One measure of a session row: the value, then its bar. `scale` is relative to
 * the list (see `sessionBarScale`), `measure` picks the ABSOLUTE emphasis
 * thresholds — see SESSION_MAGNITUDE.
 */
function metricCells(
  value: number,
  text: string,
  scale: number,
  measure: keyof typeof SESSION_MAGNITUDE,
): [HTMLElement, HTMLElement] {
  const tier: MagnitudeTier = magnitudeTier(value, measure);
  const cls = tier === 2 ? " tier-high" : tier === 1 ? " tier-mid" : "";
  const fill = el("div", { class: "srow-fill" });
  // Floor of 2%: an empty track and a genuinely tiny value must still differ —
  // which only works if a value of zero gets the EMPTY track it describes.
  const pct = Number.isFinite(value) && value > 0 ? Math.max(2, Math.min(100, (value / scale) * 100)) : 0;
  fill.style.width = `${pct}%`;
  return [
    el("div", { class: "srow-val" + cls }, text),
    el("div", { class: "srow-track" + cls }, fill),
  ];
}

function sessionRow(
  s: SessionSummary,
  scales: { cost: number; minutes: number; messages: number },
  now: Date,
): HTMLElement {
  const minutes = spanMinutes(s.firstActivity, s.lastActivity);
  const from = new Date(s.firstActivity);
  const to = new Date(s.lastActivity);
  // "22:05–12:58" beside "62.9 h" is not a typo the reader can resolve — a
  // resumed session's clock times run backwards without the date. Same switch
  // the session timeline uses for the same reason.
  const withDate = timelineSpansDays(from.getTime(), to.getTime(), 0);
  const meta = [
    `${timelineTimeLabel(from, withDate)}–${timelineTimeLabel(to, withDate)}`,
    formatRelative(s.lastActivity, now),
    ...(s.hosts.length ? [s.hosts.join(", ")] : []),
    `${formatTokens(s.totalTokens)} tokens`,
  ].join(" · ");
  // No stored title yet (or a blank one): the 8-char id is a placeholder, not a
  // name, and must not read like one.
  const stored = collapseWs(s.title ?? "");
  const title = stored || s.sessionId.slice(0, 8);

  const row = el(
    "div",
    // Rows navigate, so they are reachable and operable from the keyboard.
    { class: "srow", tabindex: "0", role: "link" },
    el(
      "div",
      { class: "srow-main" },
      el(
        "div",
        { class: stored ? "srow-title" : "srow-title muted", title: s.sessionId },
        title,
      ),
      el("div", { class: "srow-meta" }, meta),
    ),
    el(
      "div",
      { class: "srow-metrics" },
      ...metricCells(s.costUSD, formatUsd(s.costUSD), scales.cost, "costUSD"),
      ...metricCells(minutes, formatDurationMinutes(minutes), scales.minutes, "minutes"),
      ...metricCells(s.messages, `${s.messages.toLocaleString()} msg`, scales.messages, "messages"),
    ),
  );
  const open = () => {
    location.hash = "#/session/" + encodeURIComponent(s.sessionId);
  };
  row.onclick = open;
  row.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    open();
  };
  return row;
}

// --- Routing -----------------------------------------------------------------

let summary: Summary | null = null;
let projects: ProjectSummary[] | null = null;
let models: ModelSplit[] | null = null;
let agentTypes: AgentTypeTotals[] | null = null;
let skillTags: TagTotals[] | null = null;
let mcpTags: TagTotals[] | null = null;
let limits: Limits | null = null;
let calHistory: CalWeek[] | null = null;
let recent: RecentUsage | null = null;
let series: RecentModelSeries | null = null;
/**
 * The by-model series over the WEEKLY limit window specifically — the weekly
 * gauge's burn-up chart (`whenChart`). Deliberately separate from
 * `series`, which follows the shared activity-window toggle: this chart is the
 * weekly limit card's own body, so it has to stay pinned to the reset-to-reset
 * window whatever the toggle says, and it must not re-fetch when the toggle
 * moves. Null when the fetch failed — the card falls back to its flat bar.
 */
let weeklySeries: RecentModelSeries | null = null;
/**
 * The 5-hour card's own burn-up series — see `fiveHourSeriesUrl` in
 * `limitspanel.ts`, which picks between its two URLs.
 */
let fiveHourSeries: RecentModelSeries | null = null;
/**
 * The one request that fills `weeklySeries`, spelled once because two call sites
 * load it — the overview poll and a hand-entered calibration, which has to
 * refresh the measured curve alongside the projection it just moved. Two
 * literals is how the two heads drift apart. See `loadOverview` for what
 * `bucket=60` pins now that the ladder's own ≤7d rung is 60 too.
 */
// `quotaProvider()`, NOT the switch as is. This series is the weekly gauge's
// measured curve and the burn-chain projection's input, so it must be the rows
// of the subscription whose percentage the card shows: under opencode that is
// still the personal one. Spelled out even where it equals the route's default,
// because the day someone re-points that default this URL must not move.
const weeklySeriesUrl = () =>
  `/api/recent-series?window=weekly&bucket=60&provider=${quotaProvider()}`;
let delegation: Delegation | null = null;
let concurrency: Concurrency | null = null;
/**
 * Latest /api/live payload, and the node currently rendering it.
 *
 * The live panel refreshes on its OWN 10s cadence, six times faster than the
 * rest of the overview, so it swaps its own node in place rather than going
 * through renderRoute — a full re-render every 10s would collapse open prompt
 * rows, drop scroll position, and rebuild four charts to move one dot.
 */
let liveData: Live | null = null;
let liveNode: HTMLElement | null = null;

/**
 * Accept a /api/live payload only if it is not OLDER than the one on screen.
 *
 * Three writers feed `liveData` — the 60s overview batch, the 10s live tick and
 * the visibilitychange refetch — and they are not ordered. The overview batch
 * in particular issues its `/api/live` request at t=0 and then awaits eleven
 * other endpoints before assigning, so without this it routinely overwrites
 * several ticks of fresher data and the panel visibly reverts (a working dot
 * flicking back to idle, ages jumping backwards). `generatedAt` is the server's
 * own clock on both sides, so it orders them correctly regardless of arrival.
 */
function acceptLive(next: Live | null): boolean {
  if (!next) return false;
  const at = Date.parse(next.generatedAt);
  if (!Number.isFinite(at)) return false;
  const cur = liveData ? Date.parse(liveData.generatedAt) : NaN;
  if (Number.isFinite(cur) && at < cur) return false;
  liveData = next;
  return true;
}

// Which of the four window-driven panels (by-model chart / Recent usage /
// Delegation / Concurrency) is currently blown up full-screen, if any — only
// one at a time. Module state (not per-panel-element state) so it survives the
// full replaceChildren() rerender every toggle click causes, the same way
// overviewWindow/overviewMetric do.
type ExpandKey = "series" | "recent" | "delegation" | "concurrency";
let expandedPanel: ExpandKey | null = null;

/** Collapses whichever panel is expanded, if any. */
function collapseExpandedPanel(): void {
  expandedPanel = null;
  void renderRoute();
}

/**
 * Adds an Expand/Collapse button to a panel's head, and — if this panel is
 * the one currently expanded — the `.panel-expanded` class that blows it up
 * to fill the viewport (see the `.panel-expanded`/`.panel-backdrop` CSS).
 * Toggling always goes through a full `renderRoute()` rather than local DOM
 * mutation, matching how every other overview toggle in this file works.
 * Full-screen reuses the SAME underlying data (same bucket size, same rows)
 * — it's the same panel with more room, not a request for more data.
 */
function addExpandToggle(
  head: HTMLElement,
  panel: HTMLElement,
  key: ExpandKey,
  label: string,
): void {
  const isExpanded = expandedPanel === key;
  if (isExpanded) panel.classList.add("panel-expanded");
  const btn = el(
    "button",
    { class: "expand-btn", type: "button", title: isExpanded ? `Collapse ${label}` : `Expand ${label}` },
    isExpanded ? "✕ Collapse" : "⤢ Expand",
  );
  btn.onclick = () => {
    expandedPanel = expandedPanel === key ? null : key;
    void renderRoute();
  };
  head.append(btn);
}

/**
 * The twelve payloads the overview renders from, dropped together AND HANDED
 * BACK, with the limit cards' two curves held beside them. Spelled once because
 * two callers need exactly this list and a list of exceptions is a list to get wrong later — see `setOverviewProvider`, which
 * puts the return value back when a flip fails, and `fallBackIfProviderAbsent`,
 * which drops the corpus it just refuted and ignores it. `renderRoute`'s guard
 * is a disjunction over the same twelve, so dropping them is what makes the
 * next overview render refetch.
 *
 * THE SNAPSHOT IS TAKEN HERE rather than by the caller. What the compiler
 * actually couples is the snapshot ↔ restore pair (`restoreOverviewPayloads`'s
 * rest-element check); the NULLING below and `renderRoute`'s twelve-term
 * guard are still hand-maintained lists that nothing checks. Editing rule: a
 * new payload must be added to the `held` literal, the nulling, and the
 * `renderRoute` guard together — a field nulled but left out of `held` is
 * silently never restored on a failed flip, and no test or type error
 * catches it (measured: such a mutant survives the whole webclient suite).
 * The two curves are the exception, in `held` alone.
 * The return type is inferred on purpose — writing it out would be one more
 * hand-maintained list.
 */
function clearOverviewPayloads() {
  const held = {
    summary,
    projects,
    models,
    agentTypes,
    skillTags,
    mcpTags,
    limits,
    calHistory,
    recent,
    series,
    delegation,
    concurrency,
    // Held, so a failed switch puts back the ones that match its percentages.
    // Not in `renderRoute`'s guard, since a card draws without one, and NOT
    // NULLED: the Codex switch redraws the cards on screen while a flip loads,
    // and its 5-hour card reads this binding.
    weeklySeries,
    fiveHourSeries,
  };
  summary = null;
  projects = null;
  models = null;
  agentTypes = null;
  skillTags = null;
  mcpTags = null;
  limits = null;
  calHistory = null;
  recent = null;
  series = null;
  delegation = null;
  concurrency = null;
  return held;
}

/**
 * ...and back where they were, for the one caller that can un-drop them.
 *
 * THE REST ELEMENT IS THE POINT. A thirteenth payload added to the snapshot
 * above lands in `rest`, which is declared `Record<string, never>`, and this
 * function stops compiling — so "the restore cannot drift from the nulling" is
 * a fact tsc checks rather than a promise a comment makes. Nothing else here
 * couples the two: they are two spellings of one list, and the pair was
 * hand-maintained (and asserted to be safe) before this.
 */
function restoreOverviewPayloads(held: ReturnType<typeof clearOverviewPayloads>): void {
  let rest: Record<string, never>;
  ({
    summary,
    projects,
    models,
    agentTypes,
    skillTags,
    mcpTags,
    limits,
    calHistory,
    recent,
    series,
    delegation,
    concurrency,
    weeklySeries,
    fiveHourSeries,
    ...rest
  } = held);
  void rest;
}

/**
 * The stored preference against the corpora the machine actually holds: `true`
 * when the preference was refuted and has just been put back to `claude`.
 *
 * THE PREFERENCE, THE HELD PAYLOADS AND THE SCREEN MOVE TOGETHER, and nothing
 * puts them back. A page left under the old view's name while the preference
 * had moved swallowed the click away from it and took the personal live panel;
 * one restored after a failure came back under a project page or a window the
 * reader had since chosen.
 *
 * ABSENT `providersPresent` CHANGES NOTHING — an older server does not answer
 * the question, and treating silence as absence would drop the switch on every
 * host that has both (see `Summary.providersPresent`).
 */
function fallBackIfProviderAbsent(present: string[] | undefined): boolean {
  if (!present || overviewProvider === DEFAULT_PROVIDER) return false;
  if (present.includes(overviewProvider)) return false;
  const gone = PROVIDER_LABELS[overviewProvider];
  overviewProvider = DEFAULT_PROVIDER;
  writePref(OVERVIEW_PROVIDER_KEY, DEFAULT_PROVIDER);
  // `renderDetail` reads the held project list, which would be drawn under the
  // provider that replaced it.
  clearOverviewPayloads();
  // Only the overview's own page: a project page is already the personal one.
  if (document.querySelector(".layout")) {
    fallbackNotice = el(
      "div",
      { class: "muted" },
      `${gone} has no data on this host now. Loading ${PROVIDER_LABELS[DEFAULT_PROVIDER]}…`,
    );
    setWindowBar(null);
    app.replaceChildren(fallbackNotice);
  }
  return true;
}

/** What stands in for the overview between a fallback and the batch after it. */
let fallbackNotice: HTMLElement | null = null;

/**
 * The same question for a route that loads no summary of its own — the project
 * page, which `renderRoute` returns on well before the overview's batch.
 *
 * A stale `opencode` preference is worst exactly there: a deep link or a reload
 * on `#/project/…` fetches a session list and a project list scoped to a corpus
 * the host does not have, and the page that comes back is all zeros with no
 * control on it to undo the preference — the switch is drawn in the overview's
 * header only. So the fact that can refute it is fetched BEFORE those two
 * requests go out.
 *
 * WHICH IS NOT THE OVERVIEW'S SHAPE, and the difference is the whole reason
 * this function exists. There the batch is already in flight under the stale
 * preference when `providersPresent` arrives with it, so `loadOverview` has to
 * re-enter itself once — "falls back to `claude` and reloads, once", as
 * `docs/dashboard.md` puts it. Here nothing has been issued yet, so the
 * fallback lands before the first scoped request and there is nothing to
 * reload. Same question, one round trip earlier, no re-entry.
 *
 * ONE EXTRA REQUEST, AND ONLY OFF THE DEFAULT. Nothing is fetched while the
 * preference is `claude`, which is every host with one corpus and every reader
 * who has not touched the switch. Under a non-default preference the project
 * page pays one `/api/summary` (810 B measured) per entry — deliberately not
 * answered from the held `summary`, which on this path is either absent (a cold
 * deep link) or was fetched before the rows went away, and a preference cannot
 * be checked against a fact older than the change that invalidated it.
 *
 * A FAILED CHECK IS NOT A FALLBACK: an unreachable server leaves the preference
 * alone and the page renders as it would have. The failure will show up in the
 * page's own fetches, which is a better place for it than a silent switch of
 * corpus.
 *
 * AND A SUPERSEDED CHECK IS NOT A FALLBACK EITHER, which is why the route token
 * is read HERE rather than only by the caller. A caller's `token !== routeReq`
 * sits after this await and can therefore discard a page — but every mutation
 * below has already happened by then, on behalf of a route nobody is on. The
 * damage was silent and total: the overview repaints under `opencode`, this
 * probe lands with a claude-only `providersPresent`, moves `overviewProvider`
 * and the stored preference to `claude` under a page still showing the other
 * corpus, and `setOverviewProvider`'s `p === overviewProvider` then swallows the
 * click that would put them back. Guarding at the one call site would fix that
 * call site; guarding here covers every ROUTE supersession for every caller —
 * `routeReq` is a route token, so a future caller running outside `renderRoute`
 * would capture a token that never moves and gets no protection from it. There
 * is no correct reading of a fact fetched for a route that has been replaced.
 */
async function reconcileProviderPref(): Promise<void> {
  if (overviewProvider === DEFAULT_PROVIDER) return;
  const token = routeReq;
  const s = await getJSON<Summary>(`/api/summary?${providerQuery()}`).catch(() => null);
  if (token !== routeReq) return; // a newer route owns the page — see above
  if (!s || !fallBackIfProviderAbsent(s.providersPresent)) return;
  // A batch still in flight was issued for the refuted view; without this it
  // lands under the personal one.
  overviewReq++;
}

/**
 * Fetches everything the overview needs, including the four windowed panels
 * (recent/series/delegation/concurrency) for whichever window is current when
 * the fetch *starts*. `token` must be a value just claimed from `++overviewReq`:
 * if a window toggle bumps `overviewReq` again while this fetch is in flight, the
 * toggle's own (window-scoped) fetch is the newer truth, so this batch is
 * discarded on arrival instead of clobbering it with stale-window data.
 */
async function loadOverview(token: number): Promise<void> {
  // The live payload rides along so the first paint already has it, but its
  // failure is swallowed: the LIVE layer is an in-memory extra, and a dashboard
  // that refuses to render its historical panels because one heartbeat endpoint
  // hiccuped would be a strictly worse dashboard than the one before PR 1.
  const livePromise = getJSON<Live>("/api/live").catch(() => null);
  // Same bargain as the live payload: the weekly gauge's chart is an extra on
  // top of a gauge that has always worked without it, so its failure degrades
  // to the flat bar instead of taking the whole overview down with it.
  // `bucket=60` pins the grid to THIS window rather than to the overview's
  // toggle, which is the whole reason the override exists — the ladder now puts
  // a week on the same 60-min rung, so while the toggle is on weekly the two
  // URLs fetch a byte-identical response and nothing dedupes them (measured:
  // 29,491 B either way). Kept because the toggle can move and this chart may
  // not; collapsing the pair is a follow-up, not a defect in either.
  const weeklyPromise = getJSON<RecentModelSeries>(weeklySeriesUrl()).catch(() => null);
  // And the 5-hour card's, on exactly the same terms — but off whichever URL
  // the window it is about is old enough for. See `fiveHourSeriesUrl`: this is
  // issued before `limits` is refreshed below, so it reads the payload from the
  // previous poll, which is what makes "one poll stale, in the safe direction"
  // the accuracy of the decision.
  const quota = quotaProvider();
  const fivePromise = getJSON<RecentModelSeries>(fiveHourSeriesUrl(limits, quota)).catch(() => null);
  // TEN OF THE TWELVE CARRY THE SWITCH AS IS. `/api/limits` carries the QUOTA's
  // subscription instead (`quotaProvider`): opencode has no equivalent figure,
  // and inventing one would be worse than the "n/a" `renderLimits` draws. The
  // calibration history is the personal account's and takes no provider.
  const pq = providerQuery();
  const [s, p, m, a, sk, mc, l, c, r, sr, dg, cc] = await Promise.all([
    getJSON<Summary>(`/api/summary?${pq}`),
    getJSON<{ projects: ProjectSummary[] }>(`/api/projects?${pq}`),
    getJSON<{ models: ModelSplit[] }>(`/api/models?${pq}`),
    getJSON<{ agents: AgentTypeTotals[] }>(`/api/agents?${pq}`),
    getJSON<{ tags: TagTotals[] }>(`/api/tags?kind=skill&${pq}`),
    getJSON<{ tags: TagTotals[] }>(`/api/tags?kind=mcp&${pq}`),
    getJSON<Limits>(`/api/limits?provider=${quota}`),
    getJSON<{ weeks: CalWeek[] }>("/api/limits/calibration"),
    getJSON<RecentUsage>(`/api/recent?window=${overviewWindow}&${pq}`),
    getJSON<RecentModelSeries>(`/api/recent-series?window=${overviewWindow}&${pq}`),
    getJSON<Delegation>(`/api/delegation?window=${overviewWindow}&${pq}`),
    getJSON<Concurrency>(`/api/concurrency?window=${overviewWindow}&${pq}`),
  ]);
  const lv = await livePromise;
  const wk = await weeklyPromise;
  const fh = await fivePromise;
  if (token !== overviewReq) return; // a window toggle superseded this batch
  // A STORED PREFERENCE FOR A CORPUS THIS MACHINE DOES NOT HAVE, caught here and
  // nowhere earlier: the batch is issued with whatever `pref.ts` handed back at
  // import, and `providersPresent` — the only thing that can refute it — arrives
  // with the batch. Without this, a `localStorage` carrying `opencode` (a host
  // that used to hold those rows, a copied profile) put the page into a
  // permanent all-zero state that survived every reload, with the control that
  // would undo it not drawn (`providerSwitchAvailable`).
  //
  // ONE re-entry at most: the fallback IS the default, so the condition cannot
  // hold on the second pass. The token is reused rather than bumped, so a click
  // that landed during the first batch still supersedes both.
  if (fallBackIfProviderAbsent(s.providersPresent)) return loadOverview(token);
  weeklySeries = wk;
  fiveHourSeries = fh;
  // This request was issued before twelve others were awaited, so it is very
  // often the STALEST live payload in flight — see `acceptLive`.
  acceptLive(lv);
  delegation = dg;
  summary = s;
  providersSeen = s.providersPresent;
  projects = p.projects;
  models = m.models;
  agentTypes = a.agents;
  skillTags = sk.tags;
  mcpTags = mc.tags;
  limits = l;
  calHistory = c.weeks;
  recent = r;
  series = sr;
  concurrency = cc;
  seriesError = null;
  delegationError = null;
  concurrencyError = null;
}

/**
 * Switch the shared activity window: persist it, re-fetch the four windowed
 * panels (by-model series, Recent usage, Delegation, Concurrency) together, then
 * re-render. A monotonic token drops out-of-order responses from rapid toggles.
 * A failed batch surfaces in the series/delegation/concurrency error slots
 * rather than wiping the dashboard.
 */
async function setOverviewWindow(win: number | "weekly"): Promise<void> {
  if (win === overviewWindow) return;
  overviewWindow = win;
  writePref(OVERVIEW_WINDOW_KEY, win === "weekly" ? "weekly" : String(win));
  // Off the overview the four fetches below are all-projects data for panels
  // that are not on screen; the page that IS on screen refreshes itself.
  //
  // But the payloads they would have replaced are now for the OLD window, and
  // nothing else invalidates them: `renderRoute`'s overview branch only calls
  // `loadOverview` when one of them is null, and the 60s poll is hash-gated to
  // the overview. So "← All projects" would render 7d numbers under a 1h-active
  // bar. Null them (and the error that belongs to the same batch) so returning
  // to the overview refetches at the window the bar is showing.
  if (projectWindowHook) {
    recent = null;
    series = null;
    delegation = null;
    concurrency = null;
    seriesError = null;
    projectWindowHook("window");
    return;
  }
  const token = ++overviewReq;
  seriesError = null;
  delegationError = null;
  concurrencyError = null;
  setRefreshing(true);
  try {
    const pq = providerQuery();
    const [r, sr, dg, cc] = await Promise.all([
      getJSON<RecentUsage>(`/api/recent?window=${win}&${pq}`),
      getJSON<RecentModelSeries>(`/api/recent-series?window=${win}&${pq}`),
      getJSON<Delegation>(`/api/delegation?window=${win}&${pq}`),
      getJSON<Concurrency>(`/api/concurrency?window=${win}&${pq}`),
    ]);
    if (token !== overviewReq) return; // a later toggle superseded this batch
    recent = r;
    series = sr;
    delegation = dg;
    concurrency = cc;
  } catch (err) {
    if (token !== overviewReq) return;
    seriesError = String(err);
    delegationError = String(err);
    concurrencyError = String(err);
  } finally {
    setRefreshing(false); // must pair unconditionally with the setRefreshing(true) above
  }
  void renderRoute();
}

/**
 * Point the whole overview at the other provider: persist it, refetch the WHOLE
 * batch, re-render.
 *
 * THE WHOLE BATCH, not `setOverviewWindow`'s four. That setter refetches the
 * windowed panels because the window is the only thing that moved; a provider
 * moves every number on the page — the header totals, the project list, the
 * model split, the agent and tag rollups — so anything short of `loadOverview`
 * would leave one corpus's panels sitting beside another's.
 *
 * The monotonic token is `setOverviewWindow`'s, and shared with it on purpose:
 * a window click landing mid-switch and a switch landing mid-window-click are
 * the same race, and whichever bumped `overviewReq` last is the newer truth.
 * `loadOverview` drops its own batch on that check, so this only has to hold the
 * token to know whether the render is still ours.
 *
 * NO CONTROL EXISTS OFF THE OVERVIEW (`renderWindowBar` draws the segment only
 * where the bar carries the all-projects total), so unlike the window and the
 * metric this setter has no `projectWindowHook` branch to take — there is no
 * click to hand over.
 *
 * AND THE HELD PAYLOADS GO FIRST, before the first await — `setOverviewWindow`'s
 * discipline, for a bigger version of its problem. The provider is module state
 * and every panel renders off module state, so between the assignment above and
 * the batch landing the page holds the OLD corpus's twelve payloads while
 * everything that reads the provider — the limits panel's `n/a` branch, the live
 * panel's suppression, the "Since reset" caption, the chart's quota gate — has
 * already moved. Any synchronous repaint in that window drew one provider's
 * numbers under the other's chrome: a Cost/Tokens click, an expand toggle, a
 * hashchange, the 60s tick. A FAILED batch was worse than a slow one, because
 * `renderRoute`'s `!summary || ...` guard sees non-null and never refetches, so
 * the mix stood until something else nulled a payload.
 *
 * Nulled, the guard fires instead: a repaint mid-flip re-enters `loadOverview`
 * (bumping the token, which supersedes this batch — that is the intended
 * outcome, not a leak) and paints nothing until a whole batch is in hand. The
 * page it leaves on screen while it waits is the last COMPLETE one.
 *
 * AND A FAILED FLIP IS PUT BACK, which the nulling made necessary rather than
 * optional. With the payloads gone, a rejected batch left `renderRoute`'s guard
 * armed on the next render: it re-entered `loadOverview`, which threw again,
 * into `renderRoute`'s own catch — which clears the window bar and replaces the
 * page with a one-line error. The dashboard, and the switch that would undo it,
 * gone for as long as the failure lasts. So the catch below restores the twelve
 * payloads, the provider and the preference: a flip that did not load did not
 * happen, and what is on screen is the corpus the switch says is active, with
 * the failure in the panels (`seriesError` and its two siblings, which is where
 * `setOverviewWindow` has always put it).
 *
 * ONE FAILURE MODE IS DELIBERATELY NOT COVERED, because it cannot be: a repaint
 * that lands mid-flip bumps `overviewReq` and takes ownership of the page, so
 * this catch returns without restoring — the payloads are the newer batch's to
 * refill, and putting the old corpus's numbers back under a provider that batch
 * is still loading is the mix the nulling exists to prevent. If that batch also
 * fails there is nothing held to draw, and `renderRoute`'s error box is the
 * honest answer.
 *
 * `calHistory` is nulled with the rest even though it is the personal account's
 * and would come back identical: the guard reads it, the same batch refetches
 * it, and a list of exceptions here is a list to get wrong later. The guard is a DISJUNCTION, so one null would arm it and the
 * other eleven are uniformity rather than eleven separate behaviours — which is
 * also why a mutation that spares exactly one of them cannot be told apart from
 * this by any test: it is the same guard, armed by a different field.
 */
async function setOverviewProvider(p: Provider): Promise<void> {
  if (p === overviewProvider) return;
  const wasProvider = overviewProvider;
  overviewProvider = p;
  writePref(OVERVIEW_PROVIDER_KEY, p);
  // What the page was showing, kept for the failure path above — taken by the
  // nulling itself, which is what makes the restore below provably the same
  // fields (see `restoreOverviewPayloads`).
  const held = clearOverviewPayloads();
  const token = ++overviewReq;
  seriesError = null;
  delegationError = null;
  concurrencyError = null;
  setRefreshing(true);
  try {
    await loadOverview(token);
  } catch (err) {
    if (token !== overviewReq) return;
    // The flip did not happen — see the header. The provider goes back BEFORE
    // the payloads, because every panel below reads it while it renders them.
    overviewProvider = wasProvider;
    writePref(OVERVIEW_PROVIDER_KEY, wasProvider);
    restoreOverviewPayloads(held);
    seriesError = String(err);
    delegationError = String(err);
    concurrencyError = String(err);
  } finally {
    setRefreshing(false); // must pair unconditionally with the setRefreshing(true) above
  }
  if (token !== overviewReq) return; // a later switch or window click owns the page
  void renderRoute();
}

/** Switch the shared Cost/Tokens metric: client-side only, so just persist + rerender. */
function setOverviewMetric(metric: OverviewMetric): void {
  if (metric === overviewMetric) return;
  overviewMetric = metric;
  writePref(OVERVIEW_METRIC_KEY, metric);
  // Same reasoning as the window: `renderRoute()` off the overview would blank
  // and rebuild the project page (losing the Sessions tab's filter and scroll)
  // to restyle panels the page can repaint from data it already holds.
  if (projectWindowHook) {
    projectWindowHook("metric");
    return;
  }
  void renderRoute();
}

/**
 * Sum of `recent`'s per-model window totals — the same window/metric driving
 * the by-model chart, Recent usage, and Delegation, so this is exactly "what
 * those three panels currently add up to" for the selected window.
 */
function windowTotal(): { costUSD: number; tokens: number } {
  let costUSD = 0;
  let tokens = 0;
  for (const m of recent?.models ?? []) {
    costUSD += m.costUSD;
    tokens += m.tokens;
  }
  return { costUSD, tokens };
}

/**
 * The single "Activity window" control: one segmented toggle that drives the
 * by-model chart, Recent usage, Delegation, and Agents working at once
 * together, replacing their old per-panel window toggles. Rendered into the
 * header bar (#hwindow) so it costs no vertical space and the panels stay above
 * the fold. The Cost/Tokens metric toggle — shared by the first three of those
 * (the concurrency panel counts workers, so cost/tokens means nothing to it) — sits right next to
 * it, replacing what used to be a separate toggle repeated on each panel.
 * Trailing sum is that metric totaled over the selected window, so switching
 * window or metric always shows what's currently selected, not just Today/
 * Week/Month/All-time from the header totals.
 *
 * The project page reuses this exact bar (`showTotal: false`) so one control
 * drives both pages. The total is dropped there rather than reused: it sums
 * `recent`, which is ALL projects and is null outright on a deep link straight
 * to `#/project/…` — a "$0.00" or an all-projects figure sitting beside one
 * project's panels would be a wrong number in the header. The Stats tab's own
 * Cost/Tokens cards are that page's project-scoped totals.
 */
function renderWindowBar({
  showTotal = true,
  showProvider = false,
}: WindowBarMount = {}): HTMLElement {
  const bar = el("div", { class: "window-bar" });
  // THE PHONE'S HALF OF THIS CONTROL IS A CHIP AND A SHEET (phone campaign
  // PR 5). Eleven stops in a row is a toolbar, and at 393px it was 475px of
  // content in a 367px box — seven of its eleven options reachable only by a
  // blind sideways swipe past a fade. Eleven options is a MENU, so on a phone
  // the scale becomes a chip that says which window is on and opens a sheet
  // with the stops as rows; the metric toggle goes in the sheet with them,
  // because it is the same kind of choice and the header has no line for it.
  //
  // A `matchMedia` BRANCH, not a second copy of the bar hidden in CSS. That is
  // this codebase's own precedent — `phoneViewport()` is what `renderLivePanel`
  // and the twisty already ask (webshared.ts, and the sheet's own breakpoint is
  // pinned against it in test/stylesheet.test.ts) — and it means the eleven
  // buttons, their eleven handlers and the sheet's whole DOM simply do not
  // exist at desktop widths, rather than existing and being painted away.
  //
  // WHICH LEAVES ONE OBLIGATION, discharged in `mount()`: a bar rendered on one
  // side of 560px and READ on the other is wrong until something re-renders it,
  // so the `PHONE_MEDIA` listener that already repaints the live panel on a
  // rotation repaints this bar too. It is why `setWindowBar` remembers what the
  // route asked for instead of the four call sites each remembering.
  if (phoneViewport()) {
    // THE PROVIDER SWITCH GOES IN THE SHEET, not beside the chip, and it is the
    // three width measurements in this file's phone block that decide it: the
    // header's second line is already chip + total + Pipeline + Search with
    // ~34px of slack at 360px, and a two-segment control naming two products
    // does not fit in it. The sheet is where the metric toggle went for the
    // same reason, and this is the same kind of choice.
    bar.append(windowChip());
    if (showTotal) bar.append(windowBarTotal());
    return bar;
  }
  bar.append(el("span", { class: "window-bar-label" }, "Activity window"));
  const seg = el("div", { class: "seg" });
  seg.append(
    windowButton("Since reset", "weekly"),
    ...OVERVIEW_WINDOWS.map((w) => windowButton(w.text, w.min)),
  );
  bar.append(seg);
  bar.append(metricSeg());
  // LAST IN THE BAR, and only on the overview — and only where there is a second
  // corpus to switch to (`providerSwitchAvailable`).
  // Last because it is the least often touched of the three (a window is a
  // per-question choice, a provider a per-session one) and the two that move
  // together should stay adjacent.
  if (showProvider && providerSwitchAvailable()) bar.append(providerSeg("provider-seg"));

  if (showTotal) bar.append(windowBarTotal());
  return bar;
}

/**
 * One stop on the scale — the desktop's segmented button and the phone sheet's
 * row are the SAME element, and that is what keeps `button.active` meaning one
 * thing on this page. `after` is the sheet's close: the picker has to come down
 * on the click rather than when the four fetches land, which on a cold window
 * is a second later.
 */
function windowButton(
  text: string,
  win: number | "weekly",
  after?: (changes: boolean) => void,
): HTMLElement {
  const b = el("button", win === overviewWindow ? { class: "active" } : {}, text);
  b.onclick = () => {
    // Whether this pick will actually rebuild anything: `setOverviewWindow`
    // returns early on the already-active window, so a callback that arms
    // state for "the rebuild that follows" must know there won't be one.
    after?.(win !== overviewWindow);
    void setOverviewWindow(win);
  };
  return b;
}

/**
 * THE PROVIDER SWITCH — `Claude Code | Claude work | opencode`, each drawn only
 * where the host has its rows (`providersOffered`), in the header bar at desktop
 * and in the picker sheet on a phone, exactly where the metric toggle sits.
 *
 * A `.seg`, REUSED AND NOT RESTYLED. The stylesheet gains nothing for this
 * control, which is the check on it having stayed a switch instead of becoming a
 * redesign: it is the same segmented button the window scale and the Cost/Tokens
 * toggle are, in the same bar, and everything it changes is what the panels
 * COUNT rather than which panels there are.
 *
 * SEGMENTS, NOT A CHECKBOX, and no "both" option. The corpora do not share a
 * "Since reset" span — each Claude subscription has its own weekly reset and
 * opencode's is the 1st — so a combined column would have to pick one reset and be
 * wrong about the other half of its own total.
 */
function providerSeg(extraClass = "", after?: (changes: boolean) => void): HTMLElement {
  const seg = el("div", { class: extraClass ? `seg ${extraClass}` : "seg" });
  for (const p of offered()) {
    const b = el(
      "button",
      {
        ...(p === overviewProvider ? { class: "active" } : {}),
        // The label already says which is on, so this is for the reader who
        // cannot see it — the same reason the Codex switch carries one.
        "aria-pressed": String(p === overviewProvider),
      },
      PROVIDER_LABELS[p],
    );
    b.onclick = () => {
      // Same contract as `windowButton` and `metricSeg`: the setter no-ops on
      // the active provider, so a callback arming for "the rebuild that
      // follows" has to be told there will not be one.
      after?.(p !== overviewProvider);
      void setOverviewProvider(p);
    };
    seg.append(b);
  }
  return seg;
}

/** The Cost/Tokens toggle, in the header bar at desktop and in the sheet on a phone. */
function metricSeg(extraClass = "", after?: (changes: boolean) => void): HTMLElement {
  const seg = el("div", { class: extraClass ? `seg ${extraClass}` : "seg" });
  const mk = (text: string, metric: OverviewMetric) => {
    const b = el("button", metric === overviewMetric ? { class: "active" } : {}, text);
    b.onclick = () => {
      // Same contract as `windowButton`: `setOverviewMetric` no-ops on the
      // active metric, and the callback must not arm for a rebuild that
      // will not come.
      after?.(metric !== overviewMetric);
      setOverviewMetric(metric);
    };
    return b;
  };
  seg.append(mk("Cost", "cost"), mk("Tokens", "tokens"));
  return seg;
}

/** The trailing sum: the selected metric, totalled over the selected window. */
function windowBarTotal(): HTMLElement {
  const total = windowTotal();
  const fmt = overviewMetric === "cost" ? formatUsd(total.costUSD) : formatTokens(total.tokens);
  return el("span", { class: "window-bar-total" }, fmt);
}

/** The selected window in the scale's own short words — the chip's label. */
function windowShortText(): string {
  if (overviewWindow === "weekly") return "Since reset";
  return OVERVIEW_WINDOWS.find((w) => w.min === overviewWindow)?.text ?? String(overviewWindow);
}

/**
 * The phone's window control: a chip that names the selected window and opens
 * the picker.
 *
 * A REAL `<button>`, which is the whole keyboard story: focusable, Enter and
 * Space activate it natively, and Space activates on KEYUP so a held key cannot
 * repeat the toggle. (The live panel's twisty needs `role`, `tabindex` and an
 * `ev.repeat` guard for exactly that reason — it is a span inside a row whose
 * clicks are delegated, and it could not be a button. This can, so it is.)
 */
function windowChip(): HTMLElement {
  const chip = el(
    "button",
    {
      type: "button",
      class: "window-chip",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      // AN ACCESSIBLE NAME, NOT A `title`, and the fix round's own argument for
      // the reaper chip one panel down applies here unchanged: `title` is a
      // HOVER affordance, and this control is rendered at phone width only —
      // where nothing hovers, so the prose was simply unread. There is no
      // desktop half to keep it for; `renderWindowBar`'s other branch never
      // builds this element. What a screen reader needs instead is the label
      // plus the CURRENT VALUE, because the chip's own text ("7d") is an
      // abbreviation with no subject. Rebuilt with the chip on every
      // `setWindowBar`, so it cannot drift from the text beside it.
      "aria-label": `Activity window: ${windowShortText()}`,
    },
    windowShortText(),
  );
  chip.append(el("span", { class: "window-chip-caret", "aria-hidden": "true" }, "▾"));
  chip.onclick = () => {
    if (windowPicker) closeWindowPicker();
    else openWindowPicker(chip);
  };
  return chip;
}

/**
 * The open picker: the scrim, the sheet, and the chip to give focus back to.
 * Null when nothing is open, which is every desktop width.
 */
let windowPicker: { scrim: HTMLElement; sheet: HTMLElement; chip: HTMLElement } | null = null;
/**
 * Is the sheet up?
 *
 * Exported for the two REFRESH guards in `mount()` — the 60s overview tick and
 * the visibilitychange handler — which both end in `renderRoute`, and therefore
 * in `setWindowBar`, and therefore in this picker being taken down under the
 * reader's thumb. It sits beside `isSearchPaletteOpen()` and `isSplitDragging()`
 * in those lists and is the same kind of fact: a reader inside a dialog over the
 * page is not the unattended page those refreshes exist for.
 */
export function isWindowPickerOpen(): boolean {
  return windowPicker !== null;
}
/**
 * Whether THIS picker holds one of the shared scroll lock's counts.
 *
 * A boolean over `webshared.ts`'s depth counter, and it CLOSED the residue the
 * string version documented. The old shape kept the page's own overflow here,
 * and `closeWindowPicker` is called from places that have nothing to do with a
 * reader dismissing a sheet — every `setWindowBar`, i.e. every route change and
 * every rotation. The measured sequence: open picker → ⌘K → resize across 560px
 * (the rotation's `setWindowBar` closes the picker) → Escape closes the palette,
 * which writes back the `"hidden"` it captured off this picker's own lock, and
 * the page is stuck unscrollable until a reload. Two dialogs each holding a
 * string cannot fix that; only the FIRST locker knows the outer value, which is
 * exactly what the shared counter keeps.
 *
 * So the `isSearchPaletteOpen()` special case that used to guard the restore is
 * gone with it — it was one hard-coded pair out of the three dialogs that nest,
 * and the counter covers all three. What remains here is ownership: this picker
 * releases a count only if it took one.
 */
let pickerHoldsScrollLock = false;
/**
 * Everything this picker marked `inert`, to be un-marked on the way out.
 *
 * `aria-modal="true"` IS AN ANNOUNCEMENT, NOT AN ENFORCEMENT — `agentsheet.ts`
 * says so at its own `applyInert`, and this sheet shipped with the announcement
 * and none of the enforcement: Tab from the last row in the list walked straight
 * out onto the Pipeline link, the Search button and every control on the page
 * behind the scrim. The mechanism below is that module's, copied deliberately
 * rather than improvised.
 */
let pickerInerted: Element[] = [];
/**
 * Set when a PICK — not Escape, not the scrim — closed the sheet, so the next
 * bar rebuild puts focus on the chip that replaces the one the reader pressed
 * through.
 *
 * WHY A FLAG AND NOT A `focus()` AT THE CLICK: a pick ends in
 * `setOverviewWindow`, which awaits four fetches before `renderRoute` rebuilds
 * the bar — so the chip that exists at click time is a node on its way out, and
 * focusing it lands the reader on `<body>` a second later when it is replaced.
 * (Measured on the page: Escape restored focus, a pick dropped it to BODY.)
 * `closeWindowPicker`'s own `refocus` still runs, which is what covers the
 * pick that changes NOTHING — clicking the window already active returns early
 * from `setOverviewWindow` and no rebuild ever comes. That is also why the
 * picker only ARMS this flag when the pick changes the value: armed on a no-op
 * it would survive unconsumed and put focus on the chip of whatever route
 * rebuilds the bar next (measured before the guard: a project page navigation
 * minutes after the pick).
 */
let focusChipOnRebuild = false;

/**
 * Escape closes the picker, and STOPS — `webclient.ts` binds Escape on `window`
 * to collapse an expanded panel, and a reader dismissing a sheet has not asked
 * for that as well. The same rule (and the same reason) as the search palette's
 * own handler, one control down.
 */
function windowPickerKeydown(e: KeyboardEvent): void {
  if (e.key !== "Escape" || !windowPicker) return;
  e.stopPropagation();
  e.preventDefault();
  closeWindowPicker();
}

/**
 * Put the picker up: a scrim over the page and a bottom sheet holding the
 * eleven stops and the metric toggle.
 *
 * MOUNTED ON `document.body`, not inside `#hwindow`. Two reasons, both about
 * inheritance rather than taste: the sheet is `position: fixed` and has no
 * business being laid out inside a header that is itself being re-flowed, and
 * the phone block's `.window-bar .seg` rules (the scroll box and its right-edge
 * fade) would apply to the picker's own segments if they were descendants of
 * the bar — a fade over the last window in the list, promising a twelfth.
 */
function openWindowPicker(chip: HTMLElement): void {
  closeWindowPicker({ refocus: false });
  const scrim = el("div", { class: "wpick-scrim" });
  scrim.onclick = () => closeWindowPicker();
  const sheet = el("div", {
    class: "wpick",
    role: "dialog",
    "aria-modal": "true",
    // NAMES THE WHOLE SHEET, not its first section. It opened as a window
    // picker and is now three: the window stops, "Show" (Cost/Tokens) and
    // "Data" (the provider switch). "Activity window" as the dialog's
    // accessible name announced two of the three as something they are not —
    // and the first section keeps that heading in its own row, where it is
    // true.
    "aria-label": "View options",
  });
  // WHAT A PICK DOES TO FOCUS, both endings: the chip on screen now (for the
  // pick that changes nothing and rebuilds nothing — `refocus` covers it)
  // and the chip that replaces it (for the pick that refetches — the flag
  // covers it). `changes` is what keeps the flag honest: armed for a no-op
  // pick it would sit unconsumed and grab focus for the chip on whatever page
  // rebuilds the bar next (measured: a project page, minutes later).
  const close = (changes: boolean) => {
    focusChipOnRebuild = changes;
    closeWindowPicker();
  };
  const list = el("div", { class: "seg wpick-list" });
  list.append(
    // The long form of each stop, not the scale's abbreviation: a row has the
    // width for "Last 3 hours" and a menu that says "3h" is a toolbar with more
    // padding. `overviewScopeLabel` is the same phrase the panels head
    // themselves with, so the sheet names the window the way the page does.
    windowButton(overviewScopeLabel("weekly"), "weekly", close),
    ...OVERVIEW_WINDOWS.map((w) => windowButton(overviewScopeLabel(w.min), w.min, close)),
  );
  // A VISIBLE WAY OUT, and on a phone it is the only reliable one. Escape needs
  // a keyboard; the scrim needs somewhere to tap that the sheet is not covering,
  // and the sheet is `bottom: 0` with a `max-height: 82vh` cap — on a
  // 393x420 split-screen viewport that leaves a 76px strip, which is the whole
  // of the dismiss target on the smallest screen this page is read on. The ✕
  // sits in the first heading's row, where the search palette's own ✕ sits, and
  // does exactly what Escape does.
  const closeBtn = el(
    "button",
    { class: "wpick-close", type: "button", "aria-label": "Close" },
    "✕",
  );
  closeBtn.onclick = () => closeWindowPicker();
  sheet.append(
    el("div", { class: "wpick-head wpick-head-row" }, el("span", {}, "Activity window"), closeBtn),
    list,
    el("div", { class: "wpick-head" }, "Show"),
    metricSeg("wpick-metric", close),
  );
  // THE PROVIDER SWITCH, on the phone, and ONLY where the desktop bar would
  // have drawn it. The sheet is shared by every route that has a chip — the
  // project page has one — so the gate is the same `windowBarMount` flag the
  // desktop bar reads, not the mere fact that a sheet is open. Without it the
  // one control that is deliberately overview-only would be reachable from a
  // page it does not govern.
  if (windowBarMount?.showProvider && providerSwitchAvailable()) {
    sheet.append(
      el("div", { class: "wpick-head" }, "Data"),
      // BOTH CLASSES: "wpick-metric" is what sizes a sheet segment (its rule
      // is about the sheet's hit area, not about the metric), and
      // "wpick-provider" is what lets a reader — and a test — tell the two
      // apart. Reusing the sizing rule is what keeps this control out of the
      // stylesheet entirely.
      providerSeg("wpick-metric wpick-provider", close),
    );
  }
  document.body.append(scrim, sheet);
  // See `pickerHoldsScrollLock`: one count, claimed only if this picker does not
  // already hold one (`closeWindowPicker` above should have released it).
  if (!pickerHoldsScrollLock) {
    lockBodyScroll();
    pickerHoldsScrollLock = true;
  }
  applyPickerInert(sheet, scrim);
  document.addEventListener("keydown", windowPickerKeydown);
  chip.setAttribute("aria-expanded", "true");
  windowPicker = { scrim, sheet, chip };
  // The selected row, so a keyboard arrives ON the current choice and a screen
  // reader is told what the sheet is about. `preventScroll` — the sheet is a
  // scroll box and starting it part-way down would hide its own heading.
  sheet.querySelector<HTMLElement>("button.active")?.focus({ preventScroll: true });
}

/**
 * Take it down. `refocus` is false when the caller is about to re-render
 * the bar (the chip is then a node that is on its way out of the document) or
 * when a fresh open is replacing this one.
 */
function closeWindowPicker({ refocus = true }: { refocus?: boolean } = {}): void {
  if (!windowPicker) return;
  const { scrim, sheet, chip } = windowPicker;
  windowPicker = null;
  document.removeEventListener("keydown", windowPickerKeydown);
  scrim.remove();
  sheet.remove();
  // BEFORE THE `focus()` BELOW: the chip is one of the nodes this marked, and an
  // `inert` subtree cannot take focus. Unconditional, and it runs on every close
  // path there is — scrim, Escape, a pick, a rotation, a route change — because
  // this is the only teardown; `setWindowBar` calls it, and every one of those
  // paths calls `setWindowBar` or this directly.
  clearPickerInert();
  if (pickerHoldsScrollLock) {
    // No `isSearchPaletteOpen()` test any more: the shared counter keeps the
    // page locked while ANY dialog is still up, this one included.
    unlockBodyScroll();
    pickerHoldsScrollLock = false;
  }
  chip.setAttribute("aria-expanded", "false");
  if (refocus && chip.isConnected) chip.focus();
}

/**
 * Mark everything OUTSIDE the sheet `inert`, level by level up to `<body>` —
 * `agentsheet.ts`'s `applyInert`, with that function's reasoning and its two
 * carve-outs.
 *
 * The scrim and the sheet are skipped for the obvious reason; the SEARCH PALETTE
 * is skipped because ⌘K works with this sheet open and mounts on `document.body`
 * too, so the walk finds it as a sibling — and a modal must not disable the modal
 * above it. (That exact bug is on the record one control over: the palette went
 * dead, field unfocusable, with nothing on screen saying why.) An `inert` somebody
 * else set is left alone and never collected: it is not ours to clear.
 *
 * TWO KNOWN CONFINEMENTS, both deliberate. (1) This copies `applyInert`'s inert
 * half but NOT its keydown Tab-cycle fallback — an engine without `inert`
 * (happy-dom is one) gets the attributes and no focus containment. Chrome and
 * Safari both have `inert`; the fallback is ~20 lines if it is ever needed.
 * (2) This walk carves out only `.sp-*` — NOT the agent sheet — and the agent
 * sheet's own walk carves out only `.sp-*` too. Today they provably cannot
 * coexist: the agent sheet opens only from a session timeline, and the session
 * route calls `setWindowBar(null)`, so no chip exists there. The day a window
 * chip reaches a session or agent page, each modal will inert the other —
 * exactly the palette bug above — and both walks need the other's class added.
 */
function applyPickerInert(sheet: HTMLElement, scrim: HTMLElement): void {
  clearPickerInert();
  let cur: Element | null = sheet;
  while (cur && cur.parentElement) {
    const parent: HTMLElement = cur.parentElement;
    for (const sib of [...parent.children]) {
      if (sib === cur || sib === scrim || sib === sheet) continue;
      if (sib.classList.contains("sp-palette") || sib.classList.contains("sp-scrim")) continue;
      if (sib.hasAttribute("inert")) continue;
      sib.setAttribute("inert", "");
      pickerInerted.push(sib);
    }
    if (parent === document.body) break;
    cur = parent;
  }
}

/** Drop every `inert` this picker put on. */
function clearPickerInert(): void {
  for (const n of pickerInerted) n.removeAttribute("inert");
  pickerInerted = [];
}

/**
 * Mount (or clear) the header's window bar, remembering WHAT was asked for.
 *
 * Every route already decided this — the overview gets the bar with its
 * all-projects total, the project page gets it without one, and the session and
 * pipeline pages get nothing — but the decision used to live only in the DOM
 * that came out of it. It has to be recoverable, because the bar now renders
 * differently on either side of 560px and a reader can cross that line without
 * navigating (a rotation, a resize) — at which point something has to rebuild
 * the bar the CURRENT route asked for, without knowing which route that is.
 *
 * Also the one place the picker is guaranteed to be taken down: a route change
 * with the sheet open would otherwise leave a fixed-position menu over a page
 * whose control no longer exists.
 */
/**
 * What a route wants of the header bar. `showProvider` is what makes the
 * provider switch an OVERVIEW control: the overview asks for it, the project,
 * session, pipeline and plans routes do not, and a rotation re-renders whichever
 * the CURRENT route asked for rather than the one it came from.
 */
interface WindowBarMount {
  showTotal?: boolean;
  showProvider?: boolean;
}
let windowBarMount: Required<WindowBarMount> | null = null;
function setWindowBar(opts: WindowBarMount | null): void {
  closeWindowPicker({ refocus: false });
  if (!opts) {
    // Nothing to hand focus back TO on a route with no bar; dropping the flag
    // here keeps it from firing on some later, unrelated rebuild.
    focusChipOnRebuild = false;
    windowBarMount = null;
    hwindow.replaceChildren();
    return;
  }
  windowBarMount = {
    showTotal: opts.showTotal ?? true,
    showProvider: opts.showProvider ?? false,
  };
  hwindow.replaceChildren(renderWindowBar(windowBarMount));
  if (focusChipOnRebuild) {
    focusChipOnRebuild = false;
    // Absent at every desktop width, where the bar is a segmented scale and the
    // reader never went through a sheet to get here.
    hwindow.querySelector<HTMLElement>(".window-chip")?.focus();
  }
}

/**
 * Bumped on every `renderRoute` entry. The per-route renderers below await
 * several fetches before their single `app.replaceChildren`, so a slow route
 * that has since been navigated away from would otherwise paint its page over
 * whatever the newer route already rendered (pressing Back out of a heavy
 * session was the visible case). Each captures the token at entry and bails
 * right before it writes.
 */
let routeReq = 0;

/**
 * The session whose detail page is currently ON SCREEN (set only after its
 * `app.replaceChildren`), or null on any other route. What lets a hash change
 * within one session — opening, closing or switching the drilled-down agent —
 * skip the rebuild and just move the selection.
 */
let currentSessionId: string | null = null;

/**
 * The stored ratio of the overview's top row — LIVE beside the by-model chart.
 * `attachSplitter` takes the pref key itself, so a second row gets its own key
 * rather than inheriting this one's ratio.
 */
const ROW_TOP_SPLIT_KEY = "splitRowTop";

/**
 * Is the overview's top row a STACK of two full-width panels rather than two
 * columns? Stacked, both panels are sized by their own content, so there is no
 * box for the chart to fill and no height to pass it.
 *
 * ASKED OF `matchMedia`, THE WAY `phoneViewport` ASKS, and not of
 * `clientWidth` — that was this function's first draft and it disagrees with the
 * sheet by exactly the width of a CLASSIC scrollbar. Media queries measure the
 * viewport WITH the scrollbar; `documentElement.clientWidth` measures it
 * without. On Windows, on Linux, and on a Mac set to "always show scrollbars",
 * that is ~15px of disagreement, and every width in it (measured: 1101-1115)
 * laid the row out in two columns with a definite height while this function
 * called it stacked — so the chart was told nothing was holding it open and
 * kept its natural 220 in a 460px row. The pre-PR dead space, in a row 40px
 * taller than before, on a whole class of machine.
 */
function rowTopStacked(): boolean {
  return window.matchMedia(`(max-width: ${CHART_ROW_COLLAPSE}px)`).matches;
}

async function renderRoute(): Promise<void> {
  // NOTHING ABOUT THE SEARCH PALETTE HAPPENS HERE, and that is the fix rather
  // than an omission. This function used to open with `closeSearchPalette()`, on
  // the reasoning that a navigation must not strand the scroll lock and the
  // document keydown listener — true, and it belongs on the `hashchange`
  // listener that is the actual navigation (see `mount`). `renderRoute` is ALSO
  // the tail of `setOverviewWindow`, `submitCalibration` and half a dozen other
  // background rerenders, none of which the reader asked for: clicking the 30d
  // window and then pressing ⌘K made the palette vanish the moment those four
  // fetches landed. Reproduced in headless Chrome before this line was deleted.
  const hash = location.hash;
  const detail = hash.match(/^#\/project\/(.+)$/);
  // `#/session/<id>` with an optional `/agent/<agentId>` tail. Session ids are
  // UUIDs and agent ids are opaque tokens — neither contains a slash, and both
  // arrive percent-encoded, so `[^/]+` is the whole rule.
  const session = hash.match(/^#\/session\/([^/]+)(?:\/agent\/([^/]+))?$/);
  const sessionId = session ? decodeURIComponent(session[1]!) : null;
  // `#/plans` AND `#/plans?…`. Both sites below used to compare the whole hash,
  // so the first piece of page state mirrored into it (a facet, a filter) would
  // have fallen through to the overview — the plans page's own teardown never
  // run, and a back/forward silently landing on a different page. A prefix here
  // is a route match; the query is the page's business.
  //
  // ONE NAMED MATCH PER OWN-BODY ROUTE, and `#/pipeline` gets it for the same
  // reason rather than by symmetry: it too is read at two sites (the
  // `route-overview` class and its own branch), it too owns its whole body, and
  // its window control is a day count — the likeliest thing there is to end up
  // in that hash. The first round fixed the defect on one route and left it on
  // the identical one beside it, which is what a local match per site invites.
  const plans = hash === "#/plans" || hash.startsWith("#/plans?");
  const pipeline = hash === "#/pipeline" || hash.startsWith("#/pipeline?");
  const agentId = session?.[2] ? decodeURIComponent(session[2]) : null;
  // WHICH HEADER THE PHONE GETS, and it is a fix round's correction to PR 5.
  // That PR hid `.htitle` outright at <= 560px — the app's own name AND the
  // caption under it — on the argument that the page is the only thing on a
  // phone's screen. True of the name; false of the caption, because `#sub` is
  // not one caption. It is the overview's `mini · updated 2m ago` on ONE route
  // and the page's own identity on the other three: `claude-usage · mini` on a
  // session, the project name on a project page, `shipping pipeline` on the
  // ledger. On the session page that string is the ONLY place the host appears
  // (`d.hosts` has no second display site anywhere on the page), and mini vs
  // macpro is an invariant this dashboard is built around — so at phone width a
  // session read "which machine?" and had no answer.
  //
  // THE CLASS SAYS WHICH ROUTE, and the sheet decides what that costs: the
  // phone block hides the `h1` on every route and the whole group only here.
  // Set BEFORE the same-session fast path below, so a route that returns early
  // still leaves the class agreeing with the page. Toggled rather than assigned,
  // and idempotent — `renderRoute` also runs for background refreshes.
  // ...and every OWN-BODY route has to be in this condition, not just the first
  // one: the class is what hides the Home pill and keeps the phone's caption, so
  // a route missing from it renders the "go back to the overview" control on a
  // page that is not the overview.
  document.body.classList.toggle(
    "route-overview",
    !session && !detail && !pipeline && !plans,
  );
  // AND A SECOND CLASS FOR THE ONE ROUTE WHOSE NAV PILL POINTS AT ITSELF. The
  // header is static HTML in the shell, so "Pipeline" is a self-link here — and
  // at <= 560px, where the sheet hides `.hplans`, it is this page's only link to
  // ANOTHER page (the house pill still works). The phone block swaps it for the
  // plans link on this class alone; see there for the measurements. Toggled and
  // idempotent for the same reason as above.
  document.body.classList.toggle("route-pipeline", pipeline);
  // Back/Forward between two agents of the SAME session (or between an agent
  // and the bare session) is a selection change, not a navigation: rebuilding
  // the page would re-run four fetches, collapse every open prompt row and lose
  // the scroll position, all to move one highlight. Do that BEFORE bumping
  // routeReq — the after-paint fetches of the page we are KEEPING may still be
  // in flight (agent previews, extras, and the Session stats fold's tool
  // histogram if the reader has opened it), and a bump would make them discard
  // their own responses.
  if (sessionId !== null && sessionId === currentSessionId && openAgentHook) {
    openAgentFromRoute(agentId);
    return;
  }
  const token = ++routeReq;
  // The session page is the only route that publishes this, and leaving it must
  // withdraw the fast path above — the hooks are about to be reset anyway.
  if (sessionId === null) currentSessionId = null;
  // Session-page-only state, cleared on EVERY route rather than only on the way
  // into a session: the link hooks are closures over that page's DOM, so leaving
  // for the overview would otherwise pin the whole detached page in memory until
  // the next session visit. renderSessionDetail resets them again on entry —
  // cheap, and it keeps that function correct on its own.
  resetAgentSelection();
  resetPromptLink();
  // Project-page-only, same reasoning: the hook closes over that page's nodes,
  // and leaving it must put the window/metric setters back on their overview
  // path. `renderDetail` re-arms it once its page is on screen.
  projectWindowHook = null;
  // LEAVING THE OVERVIEW ENDS THE CALIBRATION FORM, which is what the DOM-only
  // version got for free: the form died with the page. `carriedOpenCards` reads
  // the document precisely to avoid this liability ("it would have to be reset
  // on every route change"), and module state has to pay it back here — without
  // this, a thumb brushing "enter Desktop %" on a phone arms an empty draft
  // that reopens the form on every later visit, for the life of the tab, with
  // the link that would undo it no longer drawn.
  //
  // NOT in the unconditional teardown above: that block runs on every
  // `renderRoute`, and this must not fire on the 60s refresh — which is the
  // whole point of the draft.
  if (session || detail || pipeline || plans) calDraft = null;
  try {
    if (session) {
      // Header stats belong to the overview only — clear them so a detail/session
      // page never shows the previous page's totals.
      hstats.replaceChildren();
      setWindowBar(null);
      // Full-screen expansion is an overview-only mode, and its state is
      // module-level: leaving the overview must clear it, or Escape on this
      // page would trigger a pointless re-render (collapsing every open prompt
      // row). Nothing else to undo — the `.panel-expanded` class and the
      // backdrop live on nodes renderRoute rebuilds from scratch.
      expandedPanel = null;
      // Same reasoning for the live panel's node: the overview layout it lived
      // in is about to be replaced wholesale, so holding the reference would
      // leave refreshLive with a detached node to "replace".
      liveNode = null;
      await renderSessionDetail(sessionId!, agentId);
      return;
    }
    // `#/pipeline` — the shipping-pipeline ledger. Its own module (see the
    // import), and like the session page it owns its whole body: the header's
    // window/metric bar drives four all-projects panels that are not on screen
    // here, and this page carries its own window control (a different window, in
    // days, over a different route), so leaving both bars up would be two
    // controls claiming to scope the same page.
    if (pipeline) {
      hstats.replaceChildren();
      setWindowBar(null);
      expandedPanel = null;
      liveNode = null;
      sub.textContent = "shipping pipeline";
      await renderPipelinePage(app, () => token !== routeReq);
      return;
    }
    // `#/plans` — one row per mimir plan file. Same teardown as the pipeline
    // page and for the same reason: it owns its whole body, and the header's
    // window/metric bar scopes four all-projects panels that are not on screen
    // here. `/api/plans` carries its own window (the full corpus by default),
    // so leaving that bar up would be a control claiming to scope a page it
    // does not reach.
    if (plans) {
      hstats.replaceChildren();
      setWindowBar(null);
      expandedPanel = null;
      liveNode = null;
      sub.textContent = "plan overview";
      await renderPlansPage(app, () => token !== routeReq);
      return;
    }
    if (detail) {
      hstats.replaceChildren();
      // The project page's Stats tab is scoped to the SAME window and metric as
      // the overview (same buttons, same storage keys), so the shared bar stays
      // in the header here rather than being cleared — minus its all-projects
      // total, see `renderWindowBar`.
      setWindowBar({ showTotal: false });
      expandedPanel = null;
      liveNode = null;
      // BEFORE the page's own two fetches, which are scoped to the preference —
      // see `reconcileProviderPref`. A no-op on the default, which is the
      // common path. It carries its OWN staleness check and bails before
      // writing anything when superseded; the check on the next line only
      // stops this route from painting a page it no longer owns.
      await reconcileProviderPref();
      if (token !== routeReq) return; // a newer route owns the page
      await renderDetail(decodeURIComponent(detail[1]!));
      return;
    }
    // WHAT THE OVERVIEW'S BAR IS, recorded before the first await — the other
    // three route branches call `setWindowBar` up here and this one cannot (its
    // bar carries the all-projects total, which must not be stamped into the
    // header of a page that superseded this load; see the call below the token
    // check). But `windowBarMount` is not the DOM: it is what a rotation asks
    // "which bar does the CURRENT route want", and until this line it still
    // answered for the route we just left — so a phone turned while the twelve
    // fetches were in flight rebuilt the previous page's bar (null on a session,
    // total-less on a project page) over the overview.
    windowBarMount = { showTotal: true, showProvider: true };
    if (
      !summary || !projects || !models || !agentTypes ||
      !skillTags || !mcpTags || !limits || !calHistory || !recent || !series ||
      !delegation || !concurrency
    )
      await loadOverview(++overviewReq);
    // Layout 1D — LIVE beside the by-model chart on top (in a ratio the reader
    // can drag; see `split.ts`), the limits block full
    // width under them, then Recent usage beside Delegation. Each row uses grid
    // align-items:stretch so the shorter panel grows to the taller; below
    // ~1100px every row collapses to a stack. The collapsed calibration history
    // sits last: reference material, below the fold.
    //
    // Why the chart came up here: the limits block outgrew the half-row it
    // shared with it (see `renderLimits`), and of the two things that could
    // take the chart's place beside it, LIVE is the one whose height varies
    // with what is actually running, so it is the one that benefits from a
    // neighbour to stretch against. The trade is that a busy moment makes the
    // row as tall as the live panel; `.row-top .live-panel` caps that (styles.ts)
    // and scrolls inside itself rather than inflating the chart.
    const layout = el("div", { class: "layout" });
    const topRow = el("div", { class: "row-top" });
    const row2 = el("div", { class: "row2" });
    row2.append(renderRecent(recent!), renderDelegationPanel(delegation!));
    // The live panel sits above everything: it is the only thing on the page
    // that is about NOW, and it is absent (not empty) when nothing is beating.
    // NOT assigned to `liveNode` yet — this render may still be superseded by a
    // newer route below, and publishing the node before that check left
    // `liveNode` pointing at a detached panel, so the next refreshLive found
    // nothing connected and prepended a SECOND live panel.
    // `phoneViewport()` READ HERE, at the render, and not stored: this is the
    // full route render, and the panel's own repaint reads it again below
    // (`repaintLive`). A rotation or a resize across 560px is picked up by the
    // `PHONE_MEDIA` change listener in `mount()` — which repaints immediately
    // and ungated — so this read never has to be the current one for long.
    //
    // WHAT IS STILL DEFERRED, said honestly: the twisty's own comparison. That
    // one is not deferred at all — `toggleTwisty` in `liveview.ts` reads the
    // width at the tap. And the LIMITS strip's ARIA still is: `renderLimits`
    // sets its roles at render time and nothing repaints it on a crossing, so
    // that trade (stated in its own comment) stands, unchanged and separate
    // from this one.
    const livePanel = livePanelNode();
    topRow.append(
      ...(livePanel ? [livePanel] : []),
      // The other half of `.row-top`, and the overview owns `seriesError`.
      // `fraction` is the chart's FIRST GUESS at its own width, and it has to
      // match the column it will actually land in: with no live panel the row
      // collapses to one column (`.row-top:has(> :only-child)`, styles.ts) and
      // the chart is full width. Guessing 0.5 there is not a cosmetic error —
      // `observeChartWidth`'s first callback is undebounced, so a guess that
      // disagrees with the measurement rebuilds the panel on every render and
      // every 60s refresh, which is the rebuild `fraction` exists to prevent.
      renderSeriesPanel(series!, limits, {
        error: seriesError,
        // ...and the BOX IT WILL BE STRETCHED TO, which is the row's own
        // definite height (styles.ts). The chart takes what is left of it after
        // the panel's chrome. Three boxes are possible and only one of them is
        // the row:
        //   * EXPANDED, where `.panel-expanded` is `position: fixed; inset:
        //     16px` and the box is the viewport less those two 16s. It is the
        //     one place the fill has real room, and the one place the reader
        //     asked for it by pressing a button, so it is also where
        //     CHART_FILL_MAX_HEIGHT does the deciding;
        //   * STACKED, below 1100px, where the row is two content-sized panels
        //     one above the other: no box to fill, and the chart's natural
        //     height is the right answer;
        //   * the top row, which is every other moment.
        //
        // A FUNCTION, NOT A NUMBER, since the row's height became the reader's
        // to drag: the observer asks again at every measurement, so a dragged
        // row is answered with the height it has now rather than the height it
        // had when this panel was built. Baked in as a number, the first
        // rebuild after a drag would resize the chart back to the old row —
        // and `rowHeightNow` rather than `readRowHeight` for the same reason
        // one step finer, since the stored height is a drag behind the laid-out
        // one for the whole of the gesture.
        fillTo: () =>
          expandedPanel === "series"
            ? window.innerHeight - 32
            : rowTopStacked()
              ? undefined
              : rowHeightNow(),
        // The chart is the RIGHT column, so its share is what the divider did
        // NOT give to LIVE. One gap between the two columns either way — with a
        // divider it is the handle's own 16px column (see `chartWidth`).
        fraction: livePanel ? 1 - readSplit(ROW_TOP_SPLIT_KEY) : 1,
        gaps: livePanel ? 1 : 0,
      }),
    );
    // Only with both halves present; with one the row is a single column and
    // there is no ratio to drag (`attachSplitter` enforces that itself).
    if (livePanel) attachSplitter(topRow, ROW_TOP_SPLIT_KEY);
    layout.append(
      topRow,
      // Full width, under both: three readings out of one snapshot, in one
      // panel. See `renderLimits`.
      renderLimits(limits!),
      row2,
      // Full width on its own row: the concurrency chart is a time axis like the
      // by-model chart, and squeezing it into half a row would halve the number
      // of readable columns for no gain.
      renderConcurrencyPanel(concurrency!),
      renderOverviewBody(projects!, models!, agentTypes!, skillTags!, mcpTags!),
    );
    // The row's bottom edge, draggable (`rowheight.ts`). AFTER the append, not
    // before: the divider inserts itself after the row, and a row with no parent
    // has nowhere to put it. Attached whatever the width — the sheet hides it
    // below 1101px, the same way the column divider is hidden, so a window
    // dragged back over the breakpoint does not need a render to get it back.
    attachRowResizer(topRow);
    // The provider goes IN: this panel is a Claude quota's calibration record,
    // and it keeps its slot with an empty body under the other one — the limit
    // cards' treatment, for the same reason. See `renderFableHistory`.
    const hist = renderFableHistory(calHistory ?? [], overviewProvider);
    if (hist) layout.append(hist);
    // A dimmed backdrop behind whichever panel is full-screen (see
    // `addExpandToggle`); clicking it collapses back to the normal layout.
    if (expandedPanel) {
      const backdrop = el("div", { class: "panel-backdrop" });
      backdrop.onclick = () => collapseExpandedPanel();
      layout.prepend(backdrop);
    }
    if (token !== routeReq) return; // navigated away while the overview loaded
    // WHERE THE KEYBOARD WAS, taken in the last moment the old page still
    // exists and put back in the first moment the new one does. Both halves are
    // needed here rather than around `app` alone: `setWindowBar` rebuilds the
    // header's window/metric buttons, which are outside `app` and are the
    // likeliest focused control on this page.
    //
    // NOT AT THE TOP OF THIS FUNCTION, though that reads more naturally: there
    // are up to twelve fetches between there and here, and a reader who tabs
    // somewhere else while they are in flight would be dragged back to whatever
    // they were on when the tick fired.
    const spot = captureFocus();
    // Below the guard, with the body: this bar carries the all-projects total,
    // and an aborted overview load must not stamp it into the header of the
    // project page that superseded it.
    // `showProvider` HERE AND AT THE `windowBarMount` LINE ABOVE, which must
    // agree: this call builds the bar and that one answers a rotation asking
    // which bar the current route wants. They disagreed once about `showTotal`
    // and a phone turned mid-load rebuilt the previous page's bar.
    setWindowBar({ showProvider: true }); // the shared window toggle sits in the header
    app.replaceChildren(renderHeader(summary!), layout);
    liveNode = livePanel; // only now is it the node actually on screen
    restoreFocus(spot);
  } catch (err) {
    if (token !== routeReq) return;
    // The page never rendered, so the shared window bar is a control for
    // nothing — and `renderDetail`'s provisional hook, armed before its first
    // await, would otherwise survive as the setters' only path while an error
    // message is on screen. Take both away with the page.
    projectWindowHook = null;
    setWindowBar(null);
    app.replaceChildren(el("div", { class: "warn" }, `Error: ${String(err)}`));
  }
}

/** Which project-page tab is showing. Persisted — see PROJECT_TAB_KEY. */
type ProjectTab = "sessions" | "stats";
const PROJECT_TAB_KEY = "projectTab";
function loadProjectTab(): ProjectTab {
  return readPref(PROJECT_TAB_KEY) === "stats" ? "stats" : "sessions";
}
let projectTab: ProjectTab = loadProjectTab();

/**
 * The Stats tab's live view: the node to mount, plus the two ways the shared
 * header bar drives it. `load` re-fetches (a window change means different
 * rows); `repaint` re-draws what is already in hand (a Cost/Tokens change is
 * client-side — every panel's data carries both).
 */
type ProjectStatsView = {
  node: HTMLElement;
  load: () => void;
  repaint: () => void;
};

/**
 * Stats tab: three panels, EVERY one of them scoped to the front page's own
 * window and Cost/Tokens selection (`overviewWindow`/`overviewMetric`, driven
 * by the same bar in the header) and to this project — Activity (window totals
 * + the per-model stacked bar), the front page's stacked by-model series
 * chart, and the Model split.
 *
 * What used to be here — two ALL-TIME daily charts (cost and tokens) and an
 * all-time model split — is gone: under a 6-hour window a chart of every day
 * this project ever ran answers a different question than the control above it
 * claims to be asking. `/api/usage?project=` had no other client and is no
 * longer fetched at all.
 *
 * The Model split does NOT come from `/api/models`: `store.modelSplit()` has no
 * time bound whatsoever (it groups the whole `messages` table), so that route
 * cannot honour a window without a server change. It is built from the
 * project-scoped `byModel` of `/api/recent`, which this tab already fetches.
 * The cost is two columns — `ModelUsage` carries {model, tokens, costUSD} where
 * `ModelSplit` also had `messages` and `priced`. `messages` was never rendered;
 * `priced` is inferred (see `renderProjectModelSplit`) rather than assumed.
 *
 * The query is built INSIDE `load`, not captured when the panels are
 * constructed: frozen at construction time, switching the window would relabel
 * all three panels while refetching exactly the same data.
 */
function renderProjectStats(
  project: string,
  onSettled: (ok: boolean) => void,
): ProjectStatsView {
  const node = el("div", {}, el("div", { class: "loading" }, "Loading…"));
  // Latest-issued-wins, exactly like the overview's `overviewReq`: rapid window
  // clicks can resolve out of order, and a stale batch must never paint under
  // the current window's labels.
  let req = 0;
  // `win` is the window the two payloads were FETCHED for, and it — not the live
  // `overviewWindow` — names them. The global moves on the click, the data
  // arrives later, so labelling off the global paints the old window's numbers
  // under the new window's heading for the length of the fetch.
  let held: { win: number | "weekly"; recent: RecentUsage; series: RecentModelSeries } | null = null;

  const paint = () => {
    if (!held) return;
    const scope = overviewScopeLabel(held.win);
    const p = held.recent.projects[0];
    if (!p || p.tokens <= 0) {
      node.replaceChildren(
        el(
          "div",
          { class: "panel" },
          el("div", { class: "muted" }, `No activity ${overviewScopeTail(held.win)}.`),
        ),
      );
      return;
    }
    node.replaceChildren(
      renderProjectActivity(p, scope),
      // Full-width on this tab (the overview mounts it at half a row), its own
      // error slot (never the overview's `seriesError`), and NO limits: the
      // weekly-pace reference line is an all-account allowance, which means
      // nothing beside one project's series — and `limits` is loaded only when
      // the visitor arrived via the overview, so leaving it in drew the line on
      // one navigation path and not on a deep link.
      //
      // DO NOT pass limits here to "improve" the chart: `lim` is now also the
      // only thing keeping the cumulative overlay off this panel, and that
      // overlay anchors its right-hand end to the ACCOUNT-WIDE gauge. Measured
      // 2026-08-09 on a project holding 2.24% of the week's budget against a
      // gauge of 79: offset 76.76, endpoint 79.00 — the line would claim that
      // one project had consumed 79% of the week. The ≤7d guard does not help;
      // this tab shares the overview's `overviewWindow`.
      renderSeriesPanel(held.series, null, {
        heading: `${overviewMetric === "cost" ? "Cost" : "Tokens"} by model · ${scope}`,
        expandable: false,
        error: null,
        fraction: 1,
      }),
      renderProjectModelSplit(p.byModel, held.win),
    );
  };

  const load = () => {
    const mine = ++req;
    // Captured, not read again in `.then`: see `held.win`.
    const win = overviewWindow;
    // THE SWITCH REACHES HERE TOO, even though its control does not. The
    // segmented control is an OVERVIEW control — it renders in the overview's
    // header bar and nowhere else — but the preference behind it is global, and
    // these panels share `overviewWindow`'s bar with the overview. A project
    // page that answered from the Claude corpus while the header's window said
    // "Since reset" over a month-to-date span would be two pages disagreeing
    // about which corpus is on screen. It is also what keeps the shared
    // `projects` cache honest: `renderDetail` reads its session counts out of
    // the list the overview loaded.
    const q = `window=${win}&project=${encodeURIComponent(project)}&${providerQuery()}`;
    // The header already says the new window, so the panels below it must stop
    // claiming to be about the old one for the length of the fetch. Dropping
    // `held` also parks `repaint()` (a Cost↔Tokens click mid-fetch has nothing
    // honest to redraw) until the new payloads land.
    held = null;
    node.replaceChildren(el("div", { class: "loading" }, "Loading…"));
    setRefreshing(true);
    void Promise.all([
      getJSON<RecentUsage>("/api/recent?" + q),
      getJSON<RecentModelSeries>("/api/recent-series?" + q),
    ])
      .then(([recentData, seriesData]) => {
        if (mine !== req) return; // a later window click owns the panels now
        held = { win, recent: recentData, series: seriesData };
        paint();
        onSettled(true);
      })
      .catch((err: unknown) => {
        if (mine !== req) return;
        held = null;
        node.replaceChildren(
          el("div", { class: "panel" }, el("div", { class: "warn" }, `Error: ${String(err)}`)),
        );
        // Mark the view stale so the next mount RETRIES. Without it the error
        // panel is the view forever: `renderDetail` keeps one Stats view per
        // page, so every Sessions→Stats flip would re-show the same failure
        // without ever asking the server again.
        onSettled(false);
      })
      .finally(() => {
        // Unconditional, like `setOverviewWindow`'s: `setRefreshing` is a
        // refcount, so a superseded load that skipped its decrement would leak
        // +1 and pin the header's refresh dot on for the rest of the page.
        setRefreshing(false);
      });
  };

  load();
  return { node, load, repaint: paint };
}

/**
 * Activity panel: this project's totals for the selected window, and the
 * per-model split as one stacked bar with a legend (the `.pm-*` idiom the
 * overview's Recent usage panel uses). Cost and tokens are BOTH shown whatever
 * the metric toggle says — they are the two headline numbers of the window, and
 * the toggle is about what the charts below are drawn in.
 *
 * `scope` is passed in rather than read off `overviewWindow`: it must name the
 * window `p` was fetched for, not the one the bar is showing right now (see
 * `renderProjectStats`).
 */
function renderProjectActivity(p: ProjectModelUsage, scope: string): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(el("div", { class: "panel-head" }, el("h2", {}, `Activity · ${scope}`)));

  const used = p.byModel.filter((m) => m.tokens > 0);
  panel.append(
    el(
      "div",
      { class: "cards", style: "margin-top:0" },
      statCard("Cost", formatUsd(p.costUSD), scope),
      statCard("Tokens", formatTokens(p.tokens), scope),
      statCard(
        "Models",
        String(used.length),
        used.map((m) => modelLabel(m.model)).join(", "),
      ),
    ),
  );

  panel.append(
    modelLegend(
      p.byModel,
      (m) => `${modelLabel(m.model)} · ${formatUsd(m.costUSD)} · ${formatTokens(m.tokens)}`,
      (m) => m.tokens > 0,
    ),
  );

  // Segments ∝ each model's TOKEN share of the window — the shape of the work,
  // which is why this one bar stays in tokens under both metric settings.
  const track = el("div", { class: "pm-track" });
  const fill = el("div", { class: "pm-fill" });
  fill.style.width = "100%";
  for (const m of used) {
    const seg = el("div", { class: "pm-seg" });
    seg.style.width = `${(m.tokens / p.tokens) * 100}%`;
    seg.style.background = modelColor(m.model);
    seg.title = `${modelLabel(m.model)}: ${formatTokens(m.tokens)} · ${formatUsd(m.costUSD)}`;
    fill.append(seg);
  }
  track.append(fill);
  panel.append(el("div", { class: "pm-row", style: "cursor:default" }, track));
  return panel;
}

/**
 * Model split for ONE window: a bar per model, ranked and scaled by the metric
 * currently selected, with both cost and tokens spelled out beside it.
 *
 * The window-scoped sibling of `renderModelSplit` (which still draws the
 * all-time split on the session page from `ModelSplit` rows). Two columns don't
 * survive the move to `/api/recent`'s `ModelUsage`: `messages`, which nothing
 * rendered, and `priced`. Rather than hardcode a `priced: true` that would
 * quietly drop the unpriced warning, it is INFERRED — a model with tokens in
 * the window and no cost at all has no pricing entry, which is exactly the
 * bucket the flag existed to mark (`costForTokens` returns a real, non-zero
 * figure for any priced model that has tokens).
 *
 * `win` is the window the rows were fetched for, not the live selection — see
 * `renderProjectStats`.
 */
function renderProjectModelSplit(models: ModelUsage[], win: number | "weekly"): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(
    el("div", { class: "panel-head" }, el("h2", {}, `Model split · ${overviewScopeLabel(win)}`)),
  );
  const used = models.filter((m) => m.tokens > 0);
  if (!used.length) {
    panel.append(el("div", { class: "muted" }, `No activity ${overviewScopeTail(win)}.`));
    return panel;
  }
  const value = (m: ModelUsage) => (overviewMetric === "cost" ? m.costUSD : m.tokens);
  // A cost-metric split of an unpriced-only window would be every bar at zero,
  // so fall back to ranking by tokens rather than drawing an empty panel.
  const max = Math.max(...used.map(value), 0);
  const scaleBy = max > 0 ? value : (m: ModelUsage) => m.tokens;
  // Floor at an epsilon, not at 1, exactly like `renderModelSplit`: a 1 is a
  // phantom $1 model in the scale, so a window whose priciest model cost $0.72
  // would draw its top bar at 72% instead of full.
  const scaleMax = Math.max(...used.map(scaleBy), 0.0001);
  for (const m of [...used].sort((a, b) => scaleBy(b) - scaleBy(a))) {
    // `costUSD <= 0` means unpriced only because PRICING has no zero-rate
    // models — the server's own test is `priceForModel(model) !== null`, and
    // every entry it can return costs something.
    const unpriced = m.costUSD <= 0;
    const fill = el("div", { class: "ubar-fill" });
    fill.style.width = `${Math.max(1, (scaleBy(m) / scaleMax) * 100)}%`;
    // Warn colour for the unpriced ones, as `renderModelSplit` does — the
    // "(unpriced)" suffix names it, the fill is what makes it visible in a
    // column of bars.
    fill.style.background = unpriced ? "var(--warn)" : modelColor(m.model);
    panel.append(
      el(
        "div",
        { class: "ubar-row", style: "cursor:default" },
        el(
          "div",
          { class: "ubar-label", title: m.model },
          modelLabel(m.model) + (unpriced ? " (unpriced)" : ""),
        ),
        el("div", { class: "ubar-track" }, fill),
        el("div", { class: "ubar-val" }, formatUsd(m.costUSD)),
        el("div", { class: "ubar-val" }, formatTokens(m.tokens)),
      ),
    );
  }
  return panel;
}

async function renderDetail(project: string): Promise<void> {
  const token = routeReq;
  app.replaceChildren(el("div", { class: "loading" }, "Loading project…"));
  // A PROVISIONAL hook, armed before the first await. The window bar is already
  // in the header (`renderRoute` put it there), so it is clickable during the
  // fetches below — and with no hook set that click takes the full overview
  // path: four unscoped fetches for panels that are not on screen, plus a
  // `renderRoute()` that rebuilds this page from the start. There is nothing to
  // refetch yet (the Stats tab has not mounted; when it does it reads
  // `overviewWindow`, which the setter has already persisted), so all this owes
  // the click is the bar's own active state. The real hook replaces it at the
  // end.
  projectWindowHook = () => {
    setWindowBar({ showTotal: false });
  };
  // The second fetch is the project's REAL session count, and only happens on a
  // cold entry (a reload or a deep link straight to #/project/…). Coming from
  // the overview, `projects` is already in hand — and filling it here also warms
  // the overview's own cache. Without it the tab badge can only report the size
  // of the slice it loaded, which is the number this list must NOT conflate with
  // the project total.
  //
  // Nothing window-scoped is fetched here: the Stats tab builds its own query
  // when it mounts (and again on every window change), so a visitor who never
  // opens that tab pays for neither request.
  const [sess, projectList] = await Promise.all([
    // `provider=` SENT EXPLICITLY, which on this route is the difference
    // between a scoped list and a blind one: `/api/sessions` keeps answering
    // provider-blind when the param is absent (its own comment says why), and a
    // blind list ranked by spend puts another provider's dollars at the top of
    // a page pointed at this one.
    getJSON<{ sessions: SessionSummary[] }>(
      "/api/sessions?project=" + encodeURIComponent(project) +
        "&limit=" + PROJECT_SESSION_LIMIT +
        "&" + providerQuery(),
    ),
    projects
      ? Promise.resolve({ projects })
      : getJSON<{ projects: ProjectSummary[] }>(`/api/projects?${providerQuery()}`),
  ]);
  if (token !== routeReq) return; // a newer route owns the page now
  projects = projectList.projects;
  // Fall back to the loaded slice only if this project is somehow not in the
  // summary list — then `total === loaded` and nothing claims truncation.
  const sessionTotal =
    projects.find((p) => p.project === project)?.sessionCount ?? sess.sessions.length;
  sub.textContent = project;
  const back = el("a", { class: "back" }, "← All projects");
  back.onclick = () => {
    location.hash = "";
  };

  // Tab flips repaint the body in place instead of going through renderRoute:
  // re-routing would refetch the endpoints above, and would drop the filter text
  // and the upgraded titles the Sessions tab has accumulated.
  const tabs = el("div", { class: "tabs" });
  const body = el("div", {});
  // One Stats view per page, built the first time that tab is opened and kept
  // afterwards: a flip back to Stats then costs nothing, and the header bar has
  // one live thing to talk to. A window change while Sessions is showing is
  // remembered instead of fetched — the panels are not on screen to be wrong.
  let stats: ProjectStatsView | null = null;
  // "What is on screen (or held) is not the current window" — set by a window
  // change while Sessions is showing, and by a FAILED load, which is stale in
  // exactly the same sense: the next mount must re-ask rather than re-show it.
  let statsStale = false;
  const paint = () => {
    if (projectTab === "sessions") {
      body.replaceChildren(renderSessionList(sess.sessions, project, sessionTotal, token));
      return;
    }
    if (!stats) stats = renderProjectStats(project, (ok) => { statsStale = !ok; });
    else if (statsStale) stats.load();
    statsStale = false;
    body.replaceChildren(stats.node);
  };
  // The badge is the project's session count, NOT the loaded slice: a badge
  // reading "200" on a project with 4283 sessions is a wrong number, and the
  // toolbar underneath it already says how much of that is on screen.
  const mkTab = (id: ProjectTab, label: string, count?: number): HTMLElement => {
    const t = el("div", { class: id === projectTab ? "tab active" : "tab" }, label);
    if (count !== undefined) {
      t.append(el("span", { class: "tab-count" }, count.toLocaleString()));
    }
    t.onclick = () => {
      if (id === projectTab) return;
      projectTab = id;
      writePref(PROJECT_TAB_KEY, id);
      for (const c of tabs.children) c.classList.toggle("active", c === t);
      paint();
    };
    return t;
  };
  tabs.append(mkTab("sessions", "Sessions", sessionTotal), mkTab("stats", "Stats"));
  paint();

  app.replaceChildren(
    back,
    el("h1", { style: "font-size:20px;margin:4px 0 0" }, projectLabel(project)),
    tabs,
    body,
  );

  // The header's window/metric bar now drives THIS page. Only the Stats panels
  // react — repainting the whole route (what the overview does) would rebuild
  // the page through `renderDetail` again, blanking the Sessions tab's filter
  // text and scroll position on a control the reader may be clicking while
  // reading that very list.
  projectWindowHook = (changed) => {
    setWindowBar({ showTotal: false }); // repaint the active button
    // Cost↔Tokens is a redraw of data already held, and works just as well on
    // the detached node of a tab that isn't showing — so it never needs to be
    // deferred. A window change means different ROWS, so off-tab it is deferred
    // to the mount rather than fetched for panels nobody is looking at.
    if (changed === "metric") {
      // Not while stale: what `stats` holds is then either the wrong window's
      // rows or nothing at all, and the pending `load()` on the next mount is
      // what fixes it. Redrawing it in the other metric only makes it wrong
      // twice over.
      if (!statsStale) stats?.repaint();
      return;
    }
    if (projectTab !== "stats") {
      statsStale = true;
      return;
    }
    stats?.load();
  };
}

// Pick a "nice" tick interval (minutes) so the timeline axis lands ~4–6 labels
// across its span, from a fixed ladder of readable steps (1 min … 1 day).
function timelineTickStep(spanMinutes: number): number {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];
  for (const s of steps) if (spanMinutes / s <= 6) return s;
  return steps[steps.length - 1]!;
}

// Trim a gutter label to `max` chars with an ellipsis — SVG <text> has no
// overflow, so long agent types must be cut in JS to stay inside the gutter.
function truncLabel(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/**
 * The rows whose effort the chart will ask about: `null` for the main loop, one
 * id per subagent. Over the WHOLE session, not the 40-row rendered subset — the
 * cap hides rows, it does not shrink the session.
 *
 * Shared by the renderer and by the arrival-time rebuild predicate, and it has
 * to be: `effortChangesTimeline` cannot tell that an agent is missing from the
 * payload without the list of agents that were expected in it.
 */
function timelineEffortRowIds(t: SessionTimeline): (string | null)[] {
  const ids: (string | null)[] = [];
  if (t.main) ids.push(null);
  for (const a of t.agents) if (a.agentId !== null) ids.push(a.agentId);
  return ids;
}

/**
 * The rows J/K walks, in chart order — every row that HAS something to open.
 *
 * THE MAIN LOOP LEADS IT, as `MAIN_AGENT`. It is not in `t.agents` at all
 * (it is `t.main`), so it is prepended here on the same `t.main !== null` gate
 * `timelineEffortRowIds` above uses — and it is prepended rather than appended
 * because it is the first row the chart draws. It has a transcript of its own
 * now (`/api/session-agent?agent=main`), which is what makes it a destination
 * instead of the dead row this comment used to describe.
 *
 * Two things it deliberately is not:
 *  - not the DRAWN rows. The 40-row cap hides rows without shrinking the
 *    session, so a set built from what is on screen would make J skip agents
 *    that a deep link can reach. Stepping onto a hidden one drops the cap.
 *  - not `t.agents` plus main. A subagent row can carry a null `agentId` — the
 *    same case `timelineEffortRowIds` filters for — and there is no URL, no
 *    fetch and no sheet for one of those.
 *
 * `t.agents` arrives start-sorted from the server, so this preserves that order
 * rather than imposing one — the chart draws the same sequence.
 *
 * Exported for the DOM tests: the traversal set is a rule about which rows J/K
 * can reach, and a test that rebuilt the filter itself would only assert its own
 * copy. The app reaches it through the sheet's host seam (`agentOrder`).
 */
export function timelineAgentOrder(t: SessionTimeline): string[] {
  return [
    ...(t.main ? [MAIN_AGENT] : []),
    ...t.agents.filter((a) => a.agentId !== null).map((a) => a.agentId!),
  ];
}

/**
 * The subagent whose sheet is open, or null for none.
 *
 * Stays HERE while the sheet's own state went to `agentsheet.ts`, because this
 * is the timeline's state and not the sheet's: it is what the bar highlight is
 * drawn from, and `renderSessionDetail` rebuilds the whole DOM on every call, so
 * a remembered selection would point at nodes that no longer exist. It is reset
 * there unconditionally. (The response cache moved with the sheet, along with
 * the rule about which of its answers may be kept — see `cacheAgentDetail`.)
 *
 * Also the page's answer to "did that agent id name anything?": the cold
 * deep-link path reads it right after `openAgentFromRoute` to decide whether the
 * hash it was handed was real.
 */
let selectedAgentId: string | null = null;
/** Whether the timeline is showing every agent row past its MAX_ROWS cap. */
let timelineShowAll = false;

/**
 * Open/close one agent's SHEET from OUTSIDE the timeline — the hash router's
 * half of the deep link (`#/session/<id>/agent/<agentId>`). Absolute, never a
 * toggle: the bar's own click handler decides what "clicking the open bar" means
 * and calls this with the answer.
 *
 * `preserveExpanded` / `flash` are for the REBUILD path, where this is not a
 * user opening anything: see the re-application block in the timeline's
 * `rebuild`. (A `scroll` option lived here while the detail was an inline panel
 * under the chart and there was a panel to scroll down to; every implementation
 * dropped it when the sheet became an overlay.)
 */
let openAgentHook:
  | ((agentId: string | null, opts?: { preserveExpanded?: boolean; flash?: boolean }) => void)
  | null = null;

/**
 * The session whose per-agent prompt snippets have been fetched, and them. Held
 * across renders (the bar labels survive a "show all" rebuild and a revisit)
 * and keyed by session so one session's snippets can never label another's.
 */
let agentPreviewsFor: string | null = null;
let agentPreviews: Record<string, string> = {};
/** Paint those snippets onto the bars — set by the timeline, needs live layout. */
let paintAgentPreviews: (() => void) | null = null;

/**
 * The session `/api/session-extras` has been fetched for, and its payload.
 *
 * Module-level and session-keyed for exactly the reasons `agentPreviewsFor`
 * above is: the payload arrives AFTER first paint and has to survive a timeline
 * REBUILD (which re-renders from the module state, not from a closure), and one
 * session's effort mix must never be able to label another's rows.
 *
 * It does NOT save the refetch. The route is asked again on every visit (the
 * fetch at the bottom of the session route is unconditional, deliberately — the
 * transcript may have grown since), so what this memo buys on a revisit is
 * purely that the headline paints right the FIRST time instead of visibly
 * correcting itself a beat later. Flicker, not bytes.
 *
 * Read it through `extrasFor(sessionId)`, never directly — the key check is the
 * whole safety property.
 */
let sessionExtrasFor: string | null = null;
let sessionExtras: SessionExtras | null = null;

/**
 * The session whose `/api/session-extras` fetch REJECTED — the third way the
 * effort read fails, and the only one that leaves no payload to read it off.
 *
 * Session-keyed for the same reason the payload above is: a rejection belongs to
 * the session it happened on, and must never make another session's timeline
 * claim its transcript went unread. Cleared when a fetch for that session is
 * fired again (a revisit re-asks the route) and when one lands.
 */
let sessionExtrasFailedFor: string | null = null;

/** The extras already in hand FOR THIS SESSION, or null. */
function extrasFor(sessionId: string): SessionExtras | null {
  return sessionExtrasFor === sessionId ? sessionExtras : null;
}

/**
 * What this page knows about the session's effort read — the four-state input
 * the gutter's decisions in `format.ts` are made from.
 *
 * `pending` (no payload, no rejection) is NOT `failed`: the fetch is fired after
 * first paint and streams a transcript that reaches ~100 MB, so for the first
 * seconds of every session page there is simply no answer yet, and the panel
 * must not accuse a request that is still running.
 */
function effortSourceFor(sessionId: string): EffortSource {
  const extras = extrasFor(sessionId);
  if (extras) return { state: "loaded", extras };
  return sessionExtrasFailedFor === sessionId ? { state: "failed" } : { state: "pending" };
}

/**
 * Whether the timeline gutter prints an effort segment per row: `auto` (only
 * when the head cannot state it once — see `showRowEffort`), `always`, or `off`.
 *
 * Persisted, like the overview's metric and the project page's tab: it is a
 * reading preference about a panel the user comes back to, not a property of the
 * session on screen.
 */
const TIMELINE_EFFORT_KEY = "timelineEffort";
/**
 * Read LAZILY, out of the render path (`pref.ts` owns the blocked-storage
 * guard). The cached value doubles as the fallback store: with storage blocked
 * the toggle still works for the life of the page, it just does not survive a
 * reload.
 */
let effortDisplay: EffortDisplay | null = null;
function currentEffortDisplay(): EffortDisplay {
  if (effortDisplay) return effortDisplay;
  const v = readPref(TIMELINE_EFFORT_KEY);
  effortDisplay = v === "always" || v === "off" ? v : "auto";
  return effortDisplay;
}
function setEffortDisplay(mode: EffortDisplay): void {
  // In-memory FIRST and unconditionally: a throwing `setItem` used to abort
  // this handler before its rebuild, leaving the button's label one press
  // behind the chart it controls.
  effortDisplay = mode;
  writePref(TIMELINE_EFFORT_KEY, mode);
}
/** The toggle's cycle order — one button, not three, in a crowded panel head. */
const EFFORT_DISPLAY_CYCLE: EffortDisplay[] = ["auto", "always", "off"];

/**
 * Redraw the session timeline panel from OUTSIDE it, keeping everything it
 * paints imperatively (the open agent's detail, the prompt snippets, the
 * selected prompt's band and in-window rings — see the doc on the closure that
 * implements this).
 *
 * A rebuild, not a mutation: the row count decides the SVG's height, every bar's
 * y, and the band's height, and the chart's WIDTH decides every x — so there is
 * no honest way to re-stretch a chart that has already been laid out.
 *
 * Deliberately does NOT touch `timelineShowAll`. Anything that means "drop the
 * 40-row cap" says so itself and then calls this; a caller that only wants the
 * chart redrawn (a window resize, a payload that landed late) must not silently
 * uncap it.
 *
 * `width` re-lays it out at a measured container width; leaving it out keeps
 * the width the panel is ALREADY laid out at, which is what a caller with no
 * opinion about width (a late payload) wants — not the viewport estimate, which
 * is a different number and would visibly jump the chart.
 *
 * Published narrower than the closure that implements it: `focusChart` and the
 * `then` callback exist for the "show all" button, which is inside that closure
 * and calls it directly. Nothing outside needs them.
 */
let rebuildTimeline: ((opts?: { width?: number }) => void) | null = null;

/**
 * Forget WHICH agent is open, without touching the hooks — closing the sheet on
 * a page that is staying put. The hooks point at live nodes of that same page.
 *
 * The clamp flags it used to reset moved to `agentsheet.ts` with the blocks they
 * govern, and `closeAgentSheet` resets them there. Every caller of this one
 * calls that one too.
 */
function resetAgentSelectionOnly(): void {
  selectedAgentId = null;
}

/**
 * Reset the timeline's per-page selection state (see the cache note above).
 *
 * TEARDOWN PATH ONE OF TWO for the sheet. The `#app` mount means a route's
 * `app.replaceChildren` disposes the sheet's NODE by itself, but its scroll
 * lock, its `inert` marks and its document keydown listener are not in that
 * node and would outlive the page — hence the explicit close. No focus restore:
 * the bar it would go back to is being replaced along with everything else.
 *
 * This does NOT cover every close. `renderRoute`'s same-session fast path
 * returns before this function is reached, so Back from
 * `#/session/X/agent/Y` to `#/session/X` never runs it — that is what teardown
 * path two, `applyAgent`'s null branch, is for.
 */
export function resetAgentSelection(): void {
  resetAgentSelectionOnly();
  closeAgentSheet({ restoreFocus: false });
  timelineShowAll = false;
  // All four hooks close over the nodes of the page being replaced, exactly
  // like the prompt-link hooks below.
  openAgentHook = null;
  paintAgentPreviews = null;
  rebuildTimeline = null;
  // The SHEET'S HOST SEAM is one of them, and the omission was not free: every
  // closure in it captures `t`, so a departed session's WHOLE `SessionTimeline`
  // — up to 363 agent spans — stayed reachable from module scope for as long as
  // the tab lived, and a `pushHash` left installed could still write that dead
  // session's id into the URL. `agentsheet.ts` is built to hold no host at all
  // (every call site is `host?.`), which is what makes this safe to null rather
  // than merely tidy.
  setAgentSheetHost(null);
}

/**
 * The same-session fast path's whole body: a Back/Forward between two agents of
 * one session (or between an agent and the bare session) is a SELECTION change,
 * not a navigation.
 *
 * A named function rather than the bare `openAgentHook?.(agentId)` it replaced,
 * because this is the one route transition that never runs `resetAgentSelection`
 * — the sheet's second teardown path hangs off it (see `closeAgentSheet`), and a
 * test that drives it has to drive THIS and not a look-alike.
 */
export function openAgentFromRoute(agentId: string | null): void {
  openAgentHook?.(agentId);
}

/**
 * The COLD deep link: `#/session/<id>/agent/<agentId>` opened on a page that has
 * just finished its first paint, plus the correction for an id that names
 * nothing.
 *
 * `applyAgent` already closes the sheet for an unknown id, which settles the
 * WARM case (Back/Forward onto a dead entry) on its own. A cold link has nothing
 * open to close, so the page renders perfectly and the address bar is left as
 * the only thing still claiming an agent that does not exist — reproduced by
 * every refresh, carried into every share of that URL, and enough to make the
 * next `pushSessionHash` REPLACE rather than push, because it sees a drilled-in
 * hash. `replaceState`, not `pushState`: this is a correction to an entry that
 * already exists, and the Back that got here must still go where it went.
 *
 * Its own exported function rather than three lines in `renderSessionDetail`
 * for the same reason `openAgentFromRoute` above is one: it is a route
 * transition with a rule in it, and a test has to be able to drive THAT rule and
 * not a look-alike.
 */
export function openAgentDeepLink(sessionId: string, agentId: string): void {
  openAgentFromRoute(agentId);
  if (selectedAgentId === null) history.replaceState(null, "", sessionHash(sessionId, null));
}

/**
 * Redraw the timeline panel from outside it: what a late `/api/session-extras`
 * asks for once it can change what the chart DRAWS. The other rebuild trigger,
 * a resize, goes through the panel's own width observer.
 */
export function rebuildOpenTimeline(): void {
  rebuildTimeline?.();
}

/** `#/session/<id>` or, with an agent open, `#/session/<id>/agent/<agentId>`. */
function sessionHash(sessionId: string, agentId: string | null): string {
  return (
    "#/session/" + encodeURIComponent(sessionId) +
    (agentId ? "/agent/" + encodeURIComponent(agentId) : "")
  );
}

/**
 * Record an opened/closed agent in the URL.
 *
 * Never `location.hash =`: assigning the hash fires `hashchange`, which would
 * re-run the router over a page that has already applied the change.
 * Back/Forward still fire it — and renderRoute's same-session fast path turns
 * that event into a selection change instead of a page rebuild.
 *
 * ONE history entry for a whole drill-down, not one per bar: entering an agent
 * from the bare session pushes, and every move from there (another agent, or
 * back to none) REPLACES. Inspecting ten agents otherwise cost ten presses of
 * Back to leave a page you visited once — which is what Back is for here.
 *
 * Module-private: the sheet reaches it through the host seam's `pushHash`, which
 * binds the session id, and nothing outside this file imports it.
 */
function pushSessionHash(sessionId: string, agentId: string | null): void {
  const next = sessionHash(sessionId, agentId);
  if (location.hash === next) return;
  const wasDrilledIn = /\/agent\/[^/]+$/.test(location.hash);
  if (wasDrilledIn) history.replaceState(null, "", next);
  else history.pushState(null, "", next);
}

/**
 * TIMELINE ↔ PROMPTS LINKING.
 *
 * The two panels are drawn by separate functions from separate payloads, so the
 * link between them lives here: the prompt list's timestamps (the bucket
 * boundaries — see timeline-util.ts), which prompt window is banded, and the
 * repaint hooks each panel registers as it renders.
 *
 * Hooks rather than a re-render, deliberately: re-rendering the timeline panel
 * on every selection change would drop the reader's place in the chart (focus,
 * the "show all" state, every measured task label) to move one highlight, and
 * the prompts panel would lose every row it had open. Both panels already paint
 * selection imperatively (`applySelection`); this is the same contract.
 *
 * All of it is per-page state pointing at live nodes, so renderSessionDetail
 * clears it unconditionally, like the agent selection above.
 */
let selectedPromptIdx = -1;
/** The rendered prompt rows' timestamps, in row order ("" = undated prompt). */
let promptTimestamps: string[] = [];
/**
 * The prompt OBJECTS behind those timestamps — what the main loop's drill-down
 * chapters its story by, handed to the sheet through the host seam.
 *
 * Retained at module scope for the same reason `promptTimestamps` beside it is:
 * the payload is a local in `renderSessionDetail`, the sheet is opened long
 * after that function returns, and a timeline REBUILD re-registers the host from
 * module state rather than from that closure.
 *
 * `null` is "do not chapter by prompt" — see `promptChapterList`, which is the
 * only thing that sets it.
 */
let promptChapters: SessionPrompt[] | null = null;
/** Move/hide the timeline band and the in-bucket bar strokes. */
let paintTimelineBand: ((idx: number) => void) | null = null;
/** Mark which prompt row owns the band. */
let paintPromptRows: ((idx: number) => void) | null = null;
/**
 * Briefly light up (and open) one prompt row. `-1` is the synthetic "before
 * first prompt" row.
 *
 * Deliberately does NOT scroll and does not move focus. The sheet is an overlay
 * with the page locked behind it, so there is nothing for a scroll to reveal
 * while it is up; the flash is a mark waiting for the reader when they close it.
 */
let flashPromptRow: ((idx: number) => void) | null = null;

/**
 * Pending `prompt-flash` removal timers, per row. Keyed on the node so a second
 * flash of the SAME row cancels the first one's timer — otherwise the older
 * timer would fire mid-way through the newer flash and cut it short.
 */
const flashTimers = new WeakMap<Element, number>();

function clearFlashTimer(row: Element): void {
  const t = flashTimers.get(row);
  if (t !== undefined) {
    clearTimeout(t);
    flashTimers.delete(row);
  }
}

function resetPromptLink(): void {
  selectedPromptIdx = -1;
  promptTimestamps = [];
  promptChapters = null;
  paintTimelineBand = null;
  paintPromptRows = null;
  flashPromptRow = null;
}

/** Band the clicked prompt's window (clicking the banded prompt again clears it). */
function selectPrompt(idx: number): void {
  // No timeline panel on the page (no spans, or its fetch failed) means there is
  // no band to move — half-committing here would leave the ◎ pressed and the row
  // tinted while pointing at nothing. Do nothing at all instead.
  if (!paintTimelineBand) return;
  selectedPromptIdx = selectedPromptIdx === idx ? -1 : idx;
  paintTimelineBand?.(selectedPromptIdx);
  paintPromptRows?.(selectedPromptIdx);
}

/**
 * The bucket boundaries of a prompts payload, positionally aligned with the rows
 * the panel renders. Undated prompts keep their slot as "" — timeline-util skips
 * them exactly the way the server's bucket walk does. A payload the panel would
 * refuse (unavailable, malformed) yields an empty list, which links nothing.
 */
function promptBoundaryList(p: SessionPrompts | null): string[] {
  if (!p || !p.available || !Array.isArray(p.prompts)) return [];
  return p.prompts.map((prompt) =>
    typeof prompt?.timestamp === "string" ? prompt.timestamp : "",
  );
}

/**
 * The same payload as a CHAPTERING of the main loop, or `null` when it is not
 * one — a much stricter question than `promptBoundaryList`'s.
 *
 * A band that points at roughly the right stretch of chart is still useful when
 * a prompt or two is missing. A chaptering is not: a missing prompt does not
 * drop its chapter, it MERGES that chapter into the one before it, and every
 * step inside then reads as work the previous prompt asked for. So any signal
 * that the list is short refuses the layer outright and the sheet falls back to
 * the narration fold, saying so on screen.
 *
 * `costUnavailable` counts as one: the route sets it precisely when the list is
 * too incomplete to bucket costs against, which is the same incompleteness.
 *
 * AN EMPTY LIST IS NOT A REFUSAL, and that distinction is the whole reason this
 * returns two different empties. `reason: "no-prompts"` is 4.9% of this corpus —
 * bot-driven sessions whose every turn was machine-injected — and the read
 * SUCCEEDED for them: there is genuinely nothing to cut the story at. They get
 * `[]`, which the sheet folds by narration in silence. `null` is reserved for a
 * list that cannot be trusted, and is the only thing that earns the apology line
 * telling the reader the chaptering was withheld.
 */
function promptChapterList(p: SessionPrompts | null): SessionPrompt[] | null {
  if (!p) return null;
  if (!p.available) return p.reason === "no-prompts" ? [] : null;
  if (!Array.isArray(p.prompts)) return null;
  if (p.truncation?.byBytes || p.truncation?.byCount || p.costUnavailable) return null;
  if ((p.filesMissing ?? 0) > 0) return null;
  return p.prompts;
}

/**
 * The main-loop bucket of the agent-type partition, spelled exactly as
 * `MAIN_SESSION_AGENT` in store.ts — hand-duplicated because this one is a
 * VALUE, and a value import from store.ts really would pull `bun:sqlite` into
 * the browser bundle. (The TYPE imports at the top of this file are a different
 * matter entirely: `import type` is erased and costs zero bytes.) Keep the
 * spelling in sync.
 */
const MAIN_SESSION_AGENT = "(main session)";

// The clamp constants, `AGENT_REASONS`, `agentTextBlock` and the whole of the
// old `renderAgentDetail` moved to `agentsheet.ts` (agent-sheet PR 2): the
// detail no longer renders into a slot under the chart, so its content, its
// clamp state and its fetch all live with the overlay that shows them. What is
// left here is the CHART — which that PR does not touch — plus the seam that
// hands the sheet the three things only this file knows.

/**
 * Per-session waterfall: the main loop as one bar
 * spanning first→last message, with one bar per subagent beneath at its real
 * times. Color = dominant model, width = duration, hover = full detail. A time
 * axis runs along the top. Long sessions cap at MAX_ROWS agents (costliest kept)
 * with a muted "+N more" note so nothing is silently dropped.
 *
 * Clicking a subagent bar (or its gutter label) opens that agent's delegation
 * prompt and final report in the full-screen SHEET (`agentsheet.ts`), fetched
 * lazily one agent per click — the whole reason the SVG tooltip stays a summary
 * and never carries prompt text.
 *
 * Exported for the DOM tests as well as for the route: most of what the sheet
 * can get wrong lives in the SEAM between it and this chart (the rebuild rule,
 * the two teardown paths, the traversal set), so the sheet's tests drive the
 * real render rather than the sheet in isolation.
 */
export function renderSessionTimeline(t: SessionTimeline, width?: number): HTMLElement {
  const panel = el("div", { class: "panel" });
  // A flex head rather than a bare <h2>: the summary line ("29 agents · all
  // general-purpose · all medium effort") and the effort toggle live up here
  // BECAUSE they are things the head can say once instead of the chart repeating
  // them on every row — see `timelineHeadSummary`.
  const head = el("div", { class: "panel-head tl-head" });
  head.append(el("h2", {}, "Session timeline"));
  const headRight = el("div", { class: "tl-head-right" });
  head.append(headRight);
  panel.append(head);

  const agents = t.agents; // already start-sorted by the server
  if (!t.main && agents.length === 0) {
    panel.append(el("div", { class: "muted" }, "No timeline data."));
    // This return sits ABOVE the `setAgentSheetHost` below, so a session with
    // nothing to draw would otherwise inherit whatever the last one registered —
    // a J press with no chart on screen stepping the PREVIOUS session's agents,
    // and its `pushHash` writing that session's id into this page's URL. A page
    // with no bars has no host, said explicitly.
    setAgentSheetHost(null);
    return panel;
  }

  // --- What the gutter says, decided in format.ts ---------------------------
  //
  // Over the WHOLE session, not the rendered subset: the 40-row cap hides rows,
  // it does not shrink the session, and "all general-purpose" is a claim about
  // the session. Keeping the abbreviation map over every type also makes it
  // stable across "show all" — a row must not change its label by being
  // uncapped.
  const effortSource = effortSourceFor(t.sessionId);
  const abbrevs = agentTypeAbbrevs(agents.map((a) => gutterAgentType(a.agentType)));
  const legend = abbrevLegend(abbrevs);
  const verdict = effortVerdict(timelineEffortRowIds(t), effortSource);
  // Read here rather than held at module scope: a preference is a property of
  // the render, and `localStorage` is a throwing API (see `pref.ts`).
  const effortDisplay = currentEffortDisplay();
  const rowEffortShown = showRowEffort(verdict, effortDisplay);
  headRight.append(
    el(
      "span",
      { class: "tl-summary" },
      timelineHeadSummary({
        agentCount: agents.length,
        uniformType: uniformAgentType(abbrevs),
        verdict,
      }),
    ),
  );

  // Cap agent rows so a fan-out of hundreds stays legible: keep the costliest,
  // draw them in start order, and offer the remainder rather than hiding it.
  const MAX_ROWS = 40;
  let visibleAgents = agents;
  let hiddenNote: string | null = null;
  if (agents.length > MAX_ROWS && !timelineShowAll) {
    const byCost = [...agents].sort((a, b) => b.costUSD - a.costUSD);
    const keep = new Set(byCost.slice(0, MAX_ROWS));
    const hidden = byCost.slice(MAX_ROWS);
    const hiddenCost = hidden.reduce((n, a) => n + a.costUSD, 0);
    hiddenNote = `show all ${agents.length} agents · +${hidden.length} more · ${formatUsd(hiddenCost)}`;
    visibleAgents = agents.filter((a) => keep.has(a));
  }

  const rows: TimelineSpan[] = [];
  if (t.main) rows.push(t.main);
  rows.push(...visibleAgents);

  // Time domain across every rendered span.
  let t0 = Infinity;
  let t1 = -Infinity;
  for (const s of rows) {
    const a = Date.parse(s.startIso);
    const b = Date.parse(s.endIso);
    if (a < t0) t0 = a;
    if (b > t1) t1 = b;
  }
  // A whole session at a single instant (or one message) would divide by zero;
  // give it a 1-minute nominal span so bars still map onto the axis.
  const denom = Math.max(60_000, t1 - t0);

  // Laid out at the panel's real width (see `chartWidth`), so the gutter labels,
  // the cost labels and the task snippets stay 10px however wide the window is —
  // and every extra pixel of window goes into the PLOT, which is the whole point
  // of a waterfall.
  const W = chartWidth(width);
  // Gutter for `gp · opus-5 · med`, 40px wider than the type-only label it
  // replaced. The label is anchored 6px in from the plot, so this leaves 184px
  // of text — and `gutterTail` CAPS the line at `GUTTER_MAX_CHARS`, whose widest
  // measured output is 176px. Both halves are needed: at 168px the real line
  // `main loop · sonnet-4-5 · med·high` had a bounding box starting at x = -11,
  // painting outside the card (this SVG sets `overflow: visible`, so nothing
  // clipped it), and no gutter width survives an uncapped label.
  const padL = 190;
  const padR = 56; // room for the trailing cost label
  const padT = 24; // top time axis
  const rowH = 24;
  const barH = 14;
  const plotW = W - padL - padR;
  const H = padT + rows.length * rowH + 8;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`,
    style: `width:${W}px;max-width:100%;height:auto;overflow:visible`,
  });

  const xOf = (ms: number) => padL + ((ms - t0) / denom) * plotW;

  // Time axis: vertical gridlines at nice intervals, labelled with local time.
  const stepMs = timelineTickStep((t1 - t0) / 60_000) * 60_000;
  // A multi-day or day-stepped span needs the date on tick labels and tooltips
  // so two ticks a day apart don't both read "09:00" (mirrors prepSessionHours).
  const withDate = timelineSpansDays(t0, t1, stepMs);
  const firstTick = Math.ceil(t0 / stepMs) * stepMs;
  for (let tk = firstTick; tk <= t1 + 1; tk += stepMs) {
    const x = xOf(tk);
    svg.append(
      svgEl("line", {
        class: "gridline",
        x1: String(x),
        y1: String(padT),
        x2: String(x),
        y2: String(H - 8),
      }),
    );
    const lbl = svgEl("text", {
      x: String(x),
      y: String(padT - 8),
      "text-anchor": "middle",
    });
    lbl.textContent = timelineTimeLabel(new Date(tk), withDate);
    svg.append(lbl);
  }

  // The translucent band over the selected prompt's cost window. Appended here,
  // BEFORE the bars: SVG paints in document order, so a later node would sit on
  // top of every bar it covers. One node, moved and shown/hidden by
  // `paintTimelineBand` — the chart is never re-rendered for a link change.
  const band = svgEl("rect", {
    class: "tl-band",
    y: String(padT),
    height: String(Math.max(0, H - 8 - padT)),
    x: String(padL),
    width: "0",
    visibility: "hidden",
  });
  svg.append(band);

  /**
   * One per subagent row that has room for a task label: the empty <text> node
   * the snippet goes into, the cost label it has to clear, and the tooltip it
   * also joins. Filled by `applyPreviews` once the snippets have been fetched
   * AND the chart is in the document — both are needed, because fitting the
   * text to the row measures it (`getComputedTextLength`), which a detached SVG
   * answers 0 for.
   */
  const previewSlots: {
    agentId: string;
    node: SVGElement;
    cost: SVGElement;
    title: SVGElement;
    baseTitle: string;
    /** Where the row's bar starts — the budget for a label placed BEFORE it. */
    barX: number;
  }[] = [];

  // The per-agent handles the selection highlight is toggled on. (The detail
  // itself is no longer here: it opens in the sheet, which is not in this
  // panel's DOM and survives every rebuild of it.)
  //
  // Keyed by ROW INDEX, not agent id: nothing guarantees a session's rows carry
  // distinct agent ids, and a duplicate would leave one row's highlight orphaned
  // (or lit forever) since a Map can hold only one entry per key.
  // `agentId` here is the row's KEY, not its span's id: the main-loop row is
  // `MAIN_AGENT`, and its span goes on carrying `agentId: null`. Everything that
  // reads this map — the highlight, the hash, the sheet — wants the key.
  const clickable = new Map<
    number,
    { agentId: string; span: TimelineSpan; nodes: SVGElement[] }
  >();
  /**
   * Paint the open agent's bar (and its gutter label) as selected.
   *
   * A CLASS AND NOTHING ELSE, since the detail became a modal sheet. The bar
   * used to carry `aria-expanded`, toggled here — the right word for the inline
   * panel that grew underneath it, and the wrong one for a dialog: nothing on
   * this bar expands, and `aria-expanded` on a control that opens a modal is a
   * claim about a disclosure that does not exist. What replaced it is a STATIC
   * `aria-haspopup="dialog"` at build time (below), which needs no toggling —
   * and while the sheet is up the whole chart is `inert` anyway, so there is no
   * assistive-technology reader who could observe an "expanded" state to begin
   * with.
   */
  const applySelection = () => {
    for (const { agentId, nodes } of clickable.values()) {
      const on = agentId === selectedAgentId;
      for (const n of nodes) n.classList.toggle("tl-selected", on);
    }
  };

  /**
   * What the SHEET needs from this page, injected rather than imported (see
   * `agentsheet.ts`'s header for why the dependency runs this way).
   *
   * Registered on every build, including a rebuild's, so the seam is never
   * older than the panel — and `openAgent` deliberately goes through the
   * MODULE-LEVEL hook rather than this closure's `applyAgent`, for the same
   * reason the rebuild's re-application does: after a rebuild this closure
   * belongs to a panel that has left the document.
   */
  setAgentSheetHost({
    openAgent: (agentId, opts) => openAgentHook?.(agentId, opts),
    pushHash: (agentId) => pushSessionHash(t.sessionId, agentId),
    agentOrder: () => timelineAgentOrder(t),
    // The SENTINEL COMES BACK OFF here: `/api/session-extras` keys the main
    // loop's effort as `main` at the top of its envelope, not as an entry in
    // `agents`, and `rowEffort` reads that one through a `null` agent id. Passing
    // "main" straight in would look up `agents["main"]`, find nothing, and drop
    // the pill on the one row whose effort the payload always carries.
    effortFor: (agentId) =>
      rowEffort(agentId === MAIN_AGENT ? null : agentId, effortSourceFor(t.sessionId)),
    flashPrompt: (startIso) => flashPromptRow?.(promptBucketForSpan(promptTimestamps, startIso)),
    sessionPrompts: () => promptChapters,
  });

  /**
   * Redraw this panel, keeping what was open. Published as the module-level
   * `rebuildTimeline` so a resize (and, later, a late-arriving payload) can ask
   * for a redraw from outside — see that declaration for why it is a rebuild and
   * why it must not touch `timelineShowAll`.
   *
   * The rebuilt panel installs its own hooks, which is why the re-application
   * below runs against the module-level ones and not this closure's.
   */
  const rebuild = (
    opts: { width?: number; focusChart?: boolean } = {},
    then?: () => void,
  ) => {
    // Whether the user is standing inside the panel we are about to throw away.
    // Must be read BEFORE the swap, and only the answer is kept: the node itself
    // is about to stop existing.
    const hadFocus = panel.contains(document.activeElement);
    // No width from the caller means "redraw at the size you already are", not
    // "re-estimate": W is the width this panel was actually laid out at, and a
    // fresh viewport estimate is a different (and for a half-width panel a very
    // different) number that would jump the chart for no reason.
    const next = renderSessionTimeline(t, opts.width ?? W);
    replaceChartPanel(panel, next);
    // Everything the new panel paints imperatively has to be re-applied, because
    // its nodes are new and every piece of that state is module-level and
    // SURVIVED the rebuild:
    //  - the open agent's BAR HIGHLIGHT (and, on the way, the sheet's host seam,
    //    which this closure re-registers on the way in),
    //  - the prompt snippets (they need live layout as well as new nodes),
    //  - the selected prompt's band and in-window rings — the prompts panel is
    //    NOT rebuilt, so its row stays tinted and its ◎ stays pressed; without
    //    this the row would claim to own a band that is no longer drawn.
    // …and two things that must NOT be re-applied. The launching prompt row's
    // flash: it answers "which prompt started this agent", nobody asked the
    // question again, and a row blinking on every window drag is just noise —
    // hence `flash: false`. And THE SHEET ITSELF: it is not in this panel's DOM,
    // nothing about it was thrown away, and re-rendering it would collapse the
    // reader's clamp toggles, jump their scroll position and, on a cold agent,
    // re-enter the fetch. `preserveExpanded` says so out loud; the rule that
    // enforces it lives on `openAgentSheet`.
    if (selectedAgentId)
      openAgentHook?.(selectedAgentId, {
        preserveExpanded: true,
        flash: false,
      });
    paintAgentPreviews?.();
    paintTimelineBand?.(selectedPromptIdx);
    // Focus would otherwise fall to <body> — either because the button that was
    // pressed no longer exists (there is nothing left to expand), or because a
    // resize rebuilt the panel out from under whatever the user had tabbed to.
    // Hand it to the chart: its first bar is the next thing they would tab to
    // anyway. A resize with focus somewhere ELSE on the page must not steal it.
    //
    // …unless the caller brought its own restorer. `then` exists precisely to
    // put focus somewhere better than the first bar (the effort toggle that was
    // just pressed), and doing both means focusing the top of the chart and then
    // the head — two scroll-into-views in one frame, which reads as a jump.
    if (!then && (opts.focusChart || hadFocus))
      next.querySelector<SVGElement>("rect.tl-click")?.focus();
    then?.();
  };

  /** Drop the MAX_ROWS cap and redraw. The ONLY thing that sets that flag. */
  const expandAllRows = (opts: { focusChart?: boolean } = {}, then?: () => void) => {
    timelineShowAll = true;
    rebuild(opts, then);
  };

  /**
   * Open (or close, with `null`) one agent's SHEET. ABSOLUTE, not a toggle —
   * the click handler works out what a second click on the open bar means, and
   * the hash router calls this with whatever the URL says.
   *
   * `preserveExpanded` and `flash: false` are what separate a REBUILD's
   * re-application from a real open, and the sheet reads both: see the rebuild
   * rule on `openAgentSheet`, which is what keeps a resize from re-entering the
   * fetch path or collapsing a clamp the reader had opened.
   */
  const applyAgent = (
    agentId: string | null,
    opts: { preserveExpanded?: boolean; flash?: boolean } = {},
  ) => {
    if (agentId === null) {
      resetAgentSelectionOnly();
      applySelection();
      // TEARDOWN PATH TWO OF TWO (see `resetAgentSelection` for the other).
      // This is the ONLY one that fires on browser Back from
      // `#/session/X/agent/Y` to `#/session/X`: `renderRoute`'s same-session
      // fast path calls `openAgentHook(null)` and returns, so the route-level
      // reset never runs. Clicking the already-open bar arrives here too.
      // Without this line the overlay, the scroll lock and the document key
      // bindings would all survive a close.
      closeAgentSheet();
      return;
    }
    const row = [...clickable.values()].find((c) => c.agentId === agentId);
    if (!row) {
      // A deep link (or a J/K step) to an agent the MAX_ROWS cap left out: drop
      // the cap and try again on the redrawn chart, rather than answering a
      // shared URL with a page that quietly does nothing.
      //
      // The rebuild inside there re-applies whichever agent is open RIGHT NOW,
      // which on a J/K step is still the PREVIOUS one — harmless only because of
      // the rebuild rule, which makes that re-application a no-op for the sheet.
      if (!timelineShowAll && agents.some((a) => a.agentId === agentId)) {
        expandAllRows({}, () => openAgentHook?.(agentId, opts));
        return;
      }
      // An id that is not in this session AT ALL — a stale link, another
      // session's agent, a hand-edited hash. This used to fall through to a
      // silent no-op, which is only harmless when nothing is open: with a sheet
      // up (Back/Forward onto a dead entry, a J step after the payload dropped
      // the row) the reader was left looking at the PREVIOUS agent's report
      // under a URL naming a different one, and every J from there stepped from
      // a selection the chart no longer had. Close, exactly as `null` closes.
      resetAgentSelectionOnly();
      applySelection();
      closeAgentSheet();
      return;
    }
    selectedAgentId = agentId;
    applySelection();
    // Everything else — the clamp state, the fetch, its staleness guard and the
    // launching-prompt flash (through the host's `flashPrompt`) — belongs to the
    // sheet now. What is left here is the bar highlight.
    //
    // `agent` carries the row's KEY across, because the span cannot: the main
    // loop's is `null` there and must stay `null` (see `clickable`).
    openAgentSheet(t.sessionId, row.span, { ...opts, agent: agentId });
  };

  /**
   * A bar's own click: the toggle rule ("clicking the open bar closes it")
   * lives here and nowhere else, and the result goes into the URL so a
   * drill-down survives a refresh and can be pasted to someone.
   *
   * No keyboard/mouse distinction any more: it existed to suppress the scroll
   * that pulled the page down to the detail panel, and an overlay has nothing
   * to scroll to.
   */
  const open = (key: string) => {
    const target = selectedAgentId === key ? null : key;
    applyAgent(target);
    pushSessionHash(t.sessionId, target);
  };

  const MIN_BAR = 3;
  rows.forEach((s, i) => {
    const y = padT + i * rowH;
    const cy = y + (rowH - barH) / 2;
    const a = Date.parse(s.startIso);
    const b = Date.parse(s.endIso);
    const x = xOf(a);
    const w = Math.max(MIN_BAR, xOf(b) - x);

    /**
     * IDENTITY AGAINST `t.main`, never `s.agentId === null`: a SUBAGENT row the
     * payload could not link carries a null id too, and the null test called it
     * the main loop — gutter label "main loop", the `tl-main` ink, the 0.92
     * opacity and no task preview, on a row that is a subagent. `rows` is built
     * as `[t.main?, ...visibleAgents]`, so this comparison is exact.
     */
    const isMain = s === t.main;
    const typeLabel = isMain ? MAIN_LOOP_LABEL : gutterAgentType(s.agentType);
    /**
     * This row's KEY for the sheet, the hash and the J/K set — `MAIN_AGENT` for
     * the main loop, the agent's own id for a subagent, and `null` for that
     * unlinked row, which has no URL, no fetch and so is not a control at all.
     */
    const rowKey = isMain ? MAIN_AGENT : s.agentId;

    // Faint full-width track so an idle row still reads as a lane.
    svg.append(
      svgEl("line", {
        class: "tl-track",
        x1: String(padL),
        y1: String(cy + barH / 2),
        x2: String(W - padR),
        y2: String(cy + barH / 2),
      }),
    );

    // The gutter line: `gp · opus-5 · med`. The abbreviated type is the row's
    // identity and stays in foreground ink; the model (and the effort, when the
    // head cannot state it once) follow in one muted <tspan>, so the eye can run
    // down the column of types without the rest of the line competing.
    //
    // The main row keeps its full "main loop" — there is exactly one of it, it
    // is already the boldest label on the chart, and abbreviating a unique thing
    // buys nothing.
    const eff = rowEffort(s.agentId, effortSource);
    const glabel = svgEl("text", {
      x: String(padL - 6),
      y: String(cy + barH - 3),
      "text-anchor": "end",
      class: isMain ? "tl-label tl-main" : "tl-label",
    });
    // `abbrevs` is built over EVERY agent of the session from this same
    // `gutterAgentType`, which never yields a blank name, and `agentTypeAbbrevs`
    // drops only blank ones — so a rendered subagent row is always a key of it.
    const ink = isMain ? typeLabel : abbrevs[typeLabel];
    const dim = svgEl("tspan", { class: "tl-dim" });
    // Sized against the ink beside it, and empty rather than a dangling " · "
    // when there is nothing to put after the type. See `gutterTail`.
    dim.textContent = gutterTail({
      ink,
      model: modelShortLabel(s.model),
      effort: rowEffortShown ? formatRowEffort(eff) : "",
    });
    glabel.append(document.createTextNode(ink), dim);
    svg.append(glabel);

    const rect = svgEl("rect", {
      x: String(x),
      y: String(cy),
      width: String(w),
      height: String(barH),
      rx: "3",
      fill: modelColor(s.model),
    });
    if (isMain) rect.setAttribute("opacity", "0.92");

    const dur = b <= a ? "instant" : formatDurationMinutes(spanMinutes(s.startIso, s.endIso));
    const title = svgEl("title");
    // The effort line is the ONE place the gutter's abbreviations are spelled
    // out with their counts — including, for a row that could not be read, why
    // it shows a "—", which is a different sentence when NOTHING was read than
    // when this row alone fell short. Both of those, and the silence while the
    // payload is still in flight, are the availability's business.
    const effLine = effortTooltipLine(eff, verdict.availability);
    const baseTitle = [
      typeLabel,
      ...(s.skill ? [`skill: ${s.skill}`] : []),
      `model: ${modelLabel(s.model)}`,
      ...(effLine ? [effLine] : []),
      `${timelineTimeLabel(new Date(a), withDate)}–${timelineTimeLabel(new Date(b), withDate)} (${dur})`,
      `cost: ${formatUsd(s.costUSD)}`,
      `tokens: ${formatTokens(s.totalTokens)}`,
      `${s.messages} messages`,
    ].join("\n");
    title.textContent = baseTitle;
    rect.append(title);
    svg.append(rect);

    // Cost label trailing the bar, flipped inside-left when it would overflow.
    // Budget the full right gutter (padR); the SVG is overflow:visible, so a
    // wide label on a near-max bar would otherwise spill past the panel edge.
    const overflow = x + w + padR > W;
    const clbl = svgEl("text", {
      x: String(overflow ? x + w - 4 : x + w + 4),
      y: String(cy + barH - 3),
      "text-anchor": overflow ? "end" : "start",
      class: "tl-cost",
    });
    clbl.textContent = formatUsd(s.costUSD);
    svg.append(clbl);

    // …and, past the cost, as much of this agent's delegation prompt as the row
    // has room for. THE point of the label: forty rows all reading
    // "general-purpose" say nothing about which one is which, and the cost alone
    // doesn't either. Empty until /api/session-agent-previews lands (see
    // `applyPreviews`), and skipped entirely on a bar that already reaches the
    // right edge — there is nowhere to put it.
    if (!isMain && s.agentId !== null && !overflow) {
      const slbl = svgEl("text", {
        x: "0", // placed in applyPreviews, once the cost label can be measured
        y: String(cy + barH - 3),
        "text-anchor": "start",
        class: "tl-task",
      });
      svg.append(slbl);
      previewSlots.push({ agentId: s.agentId, node: slbl, cost: clbl, title, baseTitle, barX: x });
    }

    // EVERY LINKED ROW is a control — the main loop's included, since PR 1 gave
    // it a transcript of its own to open. Its bar AND its gutter label open the
    // sheet, by click or by Enter/Space (same keyboard contract as the session
    // H1 below — a mouse-only control is not reachable at all by keyboard). The
    // one row that is not a control is a subagent the payload could not link:
    // `rowKey` is null there, and there is nothing to fetch.
    if (rowKey !== null) {
      const nodes = [rect, glabel];
      for (const n of nodes) {
        n.classList.add("tl-click");
        // ONE tab stop per row: the bar is the control, the gutter label is the
        // same control's second hit area. -1 keeps the label clickable and
        // focusable by script without doubling the keyboard path through the row.
        n.setAttribute("tabindex", n === rect ? "0" : "-1");
        n.setAttribute("role", "button");
        if (n === rect) {
          // What this control DOES, stated once and never toggled: it opens a
          // modal dialog. See `applySelection` for why the `aria-expanded` this
          // replaced was the wrong word for it.
          n.setAttribute("aria-haspopup", "dialog");
          // Where the sheet puts focus BACK on close. It re-queries this
          // attribute rather than being handed the node, because a rebuild
          // replaces every bar in the chart and a held reference would restore
          // focus into a detached SVG. On the bar only — the gutter label is
          // the same control's second hit area, not a second tab stop.
          //
          // `data-agent-bar`, not `data-agent`: the LIVE panel already marks its
          // subagent rows with the latter (`liveview.ts`), and a document-wide
          // query for a bar to focus must not be able to land on one of those.
          n.setAttribute("data-agent-bar", rowKey);
        }
        n.addEventListener("click", () => open(rowKey));
        n.addEventListener("keydown", (e) => {
          const ev = e as KeyboardEvent;
          // A held key would otherwise fire open/close dozens of times a second.
          if (ev.repeat) return;
          if (ev.key !== "Enter" && ev.key !== " ") return;
          e.preventDefault(); // Space would scroll the page
          open(rowKey);
        });
      }
      clickable.set(i, { agentId: rowKey, span: s, nodes });
    }
  });

  // Prompt → timeline: band that prompt's `[start, next)` window and ring every
  // agent bar that BILLED into it. `idx < 0` (or a prompt with no timestamp, or
  // an unparseable one) means "nothing to point at" and clears both.
  //
  // The ring is overlap, not ownership, and the two are deliberately different:
  // the ring must match the chip, whose `agentRuns` counts an agent in every
  // bucket it straddles (a long agent launched two prompts ago still bills
  // here), while the bar → prompt flash keys on `startIso` alone because there
  // the question is the other one — "which prompt LAUNCHED this agent".
  paintTimelineBand = (idx) => {
    const bounds = idx < 0 ? null : promptBucketBounds(promptTimestamps, idx);
    const a = bounds ? Date.parse(bounds.startIso) : NaN;
    // The last prompt's window has no right edge: it runs to the end of the
    // chart's own domain, which is where its cost bucket ends too.
    const b = bounds ? (bounds.endIso === null ? t1 : Date.parse(bounds.endIso)) : NaN;
    // A window that doesn't intersect the chart's own [t0, t1] domain at all
    // would clamp to a 1px sliver pinned at a plot edge — a marker pointing at
    // time that isn't drawn here, which reads as "the work is over there". Draw
    // nothing and ring nothing instead.
    const visible =
      bounds !== null && Number.isFinite(a) && Number.isFinite(b) && b >= t0 && a <= t1;
    if (!visible) {
      band.setAttribute("visibility", "hidden");
      for (const { nodes } of clickable.values())
        for (const n of nodes) n.classList.remove("tl-in-prompt");
      return;
    }
    const clamp = (ms: number) => Math.min(W - padR, Math.max(padL, xOf(ms)));
    const x0 = clamp(a);
    const x1 = clamp(Math.max(a, b));
    band.setAttribute("x", String(x0));
    // A window narrower than a pixel still has to be visible as a marker.
    band.setAttribute("width", String(Math.max(1, x1 - x0)));
    band.setAttribute("visibility", "visible");
    for (const { span, nodes } of clickable.values()) {
      const on = spanOverlapsBucket(span.startIso, span.endIso, bounds.startIso, bounds.endIso);
      for (const n of nodes) n.classList.toggle("tl-in-prompt", on);
    }
  };

  /**
   * Paint the fetched prompt snippets onto the bars that have room.
   *
   * Measured, not estimated: each row's budget is whatever is left between its
   * cost label and the right edge of the plot, and the text is trimmed until it
   * fits. `getComputedTextLength` needs live layout, so this does nothing while
   * the chart is detached and is called again once it is on the page.
   */
  const applyPreviews = () => {
    if (agentPreviewsFor !== t.sessionId || !svg.isConnected) return;
    for (const slot of previewSlots) {
      // Own-property only: `previews` is a server-supplied object, and a plain
      // lookup would answer "constructor" with a stringified function.
      if (!Object.hasOwn(agentPreviews, slot.agentId)) continue;
      const text = agentPreviews[slot.agentId]!;
      // The tooltip gets the whole snippet whatever the row's width allows.
      slot.title.textContent = `task: ${text}\n${slot.baseTitle}`;
      const costEnd = Number(slot.cost.getAttribute("x")) + measureText(slot.cost);
      const right = W - (costEnd + 10);
      // A bar late in the session leaves almost nothing after its cost label,
      // and a whole empty lane BEFORE it. Put the label there instead — the row
      // still reads left-to-right as "what it was · when it ran · what it cost",
      // and "Review PR46: cross-file/regres…" is worth more whole than aligned.
      const left = slot.barX - padL - 12;
      const useLeft = right < 140 && left > right;
      const avail = useLeft ? left : right;
      // Under ~8 characters a snippet is noise, not a label.
      if (avail < 40) continue;
      slot.node.setAttribute("text-anchor", useLeft ? "end" : "start");
      slot.node.setAttribute("x", String(useLeft ? slot.barX - 8 : costEnd + 10));
      fitText(slot.node, text, avail);
    }
  };
  paintAgentPreviews = applyPreviews;

  // The hash router's way in: `#/session/<id>/agent/<agentId>` opens that bar
  // without rebuilding the page (see renderRoute's same-session fast path).
  openAgentHook = (agentId, opts) => applyAgent(agentId, opts ?? {});

  // Redraw from outside: a resize below, and PR 3's late `/api/session-extras`.
  // Published last, with the other hooks, and typed narrower than it is —
  // `focusChart` and `then` belong to the "show all" button, which is in here.
  rebuildTimeline = rebuild;

  // The effort toggle, next to the summary it can override. Rendered only when
  // there is something for it to do — a session whose payload has not landed, or
  // that named no effort anywhere, has no segment to force on or off, and an
  // inert control in a panel head is worse than no control. Asked of the VERDICT,
  // the same object `showRowEffort` above is asked, so the button and the thing
  // it controls cannot disagree (they did — see `showEffortToggle`).
  if (showEffortToggle(verdict)) {
    const toggle = el(
      "button",
      {
        class: "tl-effort-toggle",
        title:
          "auto: show each row's reasoning effort only when the session mixes " +
          "levels (otherwise the head states it once)\nalways: show it on every " +
          "row\noff: never show it",
      },
      `effort: ${effortDisplay}`,
    );
    toggle.onclick = () => {
      const next =
        EFFORT_DISPLAY_CYCLE[
          (EFFORT_DISPLAY_CYCLE.indexOf(effortDisplay) + 1) % EFFORT_DISPLAY_CYCLE.length
        ]!;
      setEffortDisplay(next);
      // The rebuild destroys the button that was pressed. Without this its focus
      // falls to the chart's first bar (see `rebuild`), which is the right answer
      // for a resize and the wrong one for a click on a control the user is very
      // likely to press again. Queried off the document because the panel that
      // holds the replacement is `rebuild`'s local, and there is only ever one
      // timeline panel on the page.
      rebuild({}, () =>
        document.querySelector<HTMLElement>("button.tl-effort-toggle")?.focus(),
      );
    };
    headRight.append(toggle);
  }

  panel.append(svg);
  // The legend, only when the session mixes agent types — `abbrevLegend` returns
  // nothing for a single-type session, where the head already said it once.
  if (legend.length) {
    panel.append(
      el(
        "div",
        { class: "tl-legend" },
        legend.map((e) => `${e.abbrev} = ${e.type}`).join(" · "),
      ),
    );
  }
  if (hiddenNote) {
    // A control, not a note: the capped rows are the CHEAPEST ones, and the
    // cheap-but-interesting agent is exactly the one you go looking for.
    const more = el("button", { class: "show-more" }, hiddenNote);
    more.onclick = () => expandAllRows({ focusChart: true });
    // Wrapped: the chart is an inline <svg>, so a bare inline-block button
    // flows onto its last line and lands halfway across the panel.
    panel.append(el("div", {}, more));
  }
  // Re-lay the chart out at the container's REAL width once it has one, and on
  // every resize after that. Through `rebuild`, NOT `expandAllRows`: dragging a
  // window edge must not drop the 40-row cap. The replacement panel registers
  // its own observer (this same call, one level down), so a resize after a
  // rebuild — including after "show all" — still works, and `rebuild` disposes
  // this one on its way out so a queued relayout can never land on the corpse.
  observeChartWidth(panel, W, (w) => rebuild({ width: w }));
  return panel;
}

/** An SVG text node's rendered width, or 0 when it has no layout yet. */
function measureText(node: SVGElement): number {
  const len = (node as SVGTextContentElement).getComputedTextLength?.();
  return Number.isFinite(len) && len! > 0 ? len! : 0;
}

/**
 * Put as much of `text` into `node` as fits in `avail` user units, ending in an
 * ellipsis when it had to cut. Proportional first guess (text this size is
 * near enough to uniform), then a short verify-and-shrink loop — trimming one
 * character at a time from 200 would mean 200 layout measurements per row.
 */
function fitText(node: SVGElement, text: string, avail: number): void {
  node.textContent = text;
  const full = measureText(node);
  if (full === 0) return; // no layout — leave it and let the next call try
  if (full <= avail) return;
  const cut = (n: number) => {
    node.textContent =
      n <= 1 ? "" : text.slice(0, n - 1).replace(LONE_HIGH_SURROGATE_END, "") + "…";
  };
  let n = Math.max(0, Math.floor((text.length * avail) / full));
  cut(n);
  // Bounded: each step drops 2 chars from a guess that is already within a few
  // percent, so this runs a handful of times at most.
  while (n > 1 && measureText(node) > avail) {
    n -= 2;
    cut(n);
  }
}

/** Why `available: false`, in the user's words. Unknown reasons stay generic. */
const PROMPT_REASONS: Record<string, string> = {
  "file-missing": "transcript no longer on disk",
  "no-transcript": "no main transcript recorded",
  "no-prompts": "only machine-injected turns in this transcript",
  truncated: "transcript too large to read fully — no prompts recovered",
};

/**
 * The prose for a `reason`, or null when there is none to show. Own-property
 * only: `reason` is server-supplied, and a plain-object lookup would answer
 * `"toString"` with a stringified function. An empty/unknown reason falls back
 * to the generic line rather than rendering an empty note.
 */
function promptReasonText(reason: string | undefined): string {
  return reason && Object.hasOwn(PROMPT_REASONS, reason)
    ? PROMPT_REASONS[reason]!
    : "no prompts to show";
}

/**
 * What the prompt list is MISSING, or null when it is known complete. Rendered
 * as a banner in both branches (a truncated read can also come back empty), so
 * no cut is ever invisible: "nothing here" and "we couldn't read it all" must
 * never look the same.
 *
 * Every field is optional-chained: this is a 200 whose JSON shape we do not
 * control, and a missing `truncation` must not throw out of the render.
 */
function promptGapNote(p: SessionPrompts): string | null {
  const parts: string[] = [];
  if (p.truncation?.byBytes) parts.push("transcript too large to read fully");
  if (p.truncation?.byCount) parts.push("more than 500 prompts — only the most recent are kept");
  const missing = p.filesMissing ?? 0;
  if (missing > 0)
    parts.push(`${missing} transcript file${missing === 1 ? "" : "s"} missing`);
  return parts.length ? `Incomplete list: ${parts.join("; ")}.` : null;
}

/**
 * The ~100-char one-line summary of a prompt.
 *
 * Slices the RAW text first: a prompt can be 100k chars, and collapsing all of
 * it (a whole-string regex) just to keep the first 100 is wasted work. 400 raw
 * chars is more than enough to survive the worst realistic whitespace collapse.
 * Both cuts are by UTF-16 code unit, so either can leave the high half of a
 * surrogate pair behind (a split emoji renders as U+FFFD) — trim it.
 */
function promptPreview(text: string): string {
  const head = text.slice(0, 400).replace(LONE_HIGH_SURROGATE_END, "");
  const cut = truncLabel(collapseWs(head), 100);
  return cut.replace(/[\uD800-\uDBFF](?=…$)/, "");
}

/**
 * Why the cost chips read "—" when the WHOLE envelope was gated off: the
 * transcript read was incomplete, so no window can be trusted.
 */
const COST_UNAVAILABLE_TITLE =
  "Per-prompt cost needs the complete prompt list: a transcript file was " +
  "missing or too large to read, so work cannot be attributed to the right prompt.";

/**
 * Why ONE chip reads "—" inside an otherwise complete envelope: that prompt (or
 * the one right after it) carried no timestamp, so its window has no edge.
 */
const COST_UNDATED_TITLE =
  "This prompt's transcript line carried no timestamp, so its work cannot be attributed.";

/** A prompt window that saw no usage rows at all — queued prompts. */
const COST_EMPTY_TITLE =
  "No work in this prompt's window — queued prompts fold into the last one.";

/**
 * The right-aligned total-cost chip of one prompt row, or the "—" placeholder
 * when the bucket walk produced nothing for it. The tooltip distinguishes the
 * two reasons a cost can be missing: the envelope-wide gate (`costUnavailable`
 * on the response) versus a single undated prompt in a complete envelope.
 *
 * Own function because the pre-first-prompt row uses the exact same chip.
 */
function promptCostChip(
  cost: PromptCost | null | undefined,
  costUnavailable: boolean,
): HTMLElement {
  if (!cost)
    return el(
      "span",
      { class: "prompt-cost muted", title: nullCostTitle(costUnavailable) },
      "—",
    );
  return el(
    "span",
    {
      class: "prompt-cost",
      title: cost.messages
        ? `${formatTokens(cost.totalTokens)} tokens · ${cost.messages} messages`
        : COST_EMPTY_TITLE,
    },
    formatUsd(cost.totalUSD),
  );
}

/** The tooltip for a missing cost — see the two constants above. */
function nullCostTitle(costUnavailable: boolean): string {
  return costUnavailable ? COST_UNAVAILABLE_TITLE : COST_UNDATED_TITLE;
}

/**
 * "main $2.10 · agents $19.80 across 5 runs" — the split shown in the expanded
 * body. The agents half is dropped entirely when nothing was delegated, so an
 * undelegated prompt doesn't carry a permanent "agents $0.00".
 */
function promptCostSplit(cost: PromptCost): string {
  const main = `main ${formatUsd(cost.mainUSD)}`;
  if (!cost.agentRuns) return main;
  const runs = `${cost.agentRuns} run${cost.agentRuns === 1 ? "" : "s"}`;
  return `${main} · agents ${formatUsd(cost.agentsUSD)} across ${runs}`;
}

/**
 * Every prompt of the session (typed, or a peer message), one collapsible row
 * each (first open).
 *
 * The rows are `details.prompt-row`, NOT `details.panel`: that class carries
 * full panel chrome (own background, border, padding, margin — styles.ts) and
 * would render a panel box inside this panel per prompt.
 *
 * Prompt text is untrusted transcript content and only ever reaches the DOM as
 * a text node (el() appends its children, so strings become text nodes; nothing
 * here touches innerHTML).
 *
 * The envelope is treated as untrusted SHAPE too — a 200 whose JSON drifted
 * (no `truncation`, no `prompts` array) must degrade to the panel-scoped error
 * box, never throw out of renderSessionDetail and blank the page.
 */
export function renderPromptsPanel(
  p: SessionPrompts,
  opts: { openingShownAbove?: boolean } = {},
): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(el("h2", {}, "Prompts"));

  const gap = promptGapNote(p);
  if (gap) panel.append(el("div", { class: "warn" }, gap));

  // `available: true` promises a prompts array. If it isn't one, the envelope
  // is not what this panel was written against — say so in the panel's own
  // error box (the caller catches) rather than passing it off as "no prompts".
  if (p.available && !Array.isArray(p.prompts))
    throw new Error("malformed /api/session-prompts response (no prompts array)");

  const list = Array.isArray(p.prompts) ? p.prompts : [];
  if (!p.available || !list.length) {
    // `reason: "truncated"` fires under exactly the condition that produced the
    // gap banner above, so stating it again would say the same thing twice.
    if (gap && p.reason === "truncated") panel.append(el("div", { class: "muted" }, "No prompts."));
    else
      panel.append(
        el("div", { class: "muted" }, `No prompts — ${promptReasonText(p.reason)}.`),
      );
    return panel;
  }

  const costUnavailable = Boolean(p.costUnavailable);

  // Row nodes by prompt index, for the two link repaints registered below.
  // Index -1 is the synthetic pre-first-prompt row, when there is one: bars that
  // started before the first prompt bucket to -1, and flashing that row is the
  // honest answer to "which prompt launched this" for them.
  const rowByIdx = new Map<number, HTMLElement>();

  // Work that predates the first prompt shown (history shed by the 500-prompt
  // cap, or a resumed session): a plain, non-collapsible row so the cost is
  // accounted for visibly instead of quietly vanishing from the column.
  const pre = p.preFirstPrompt;
  if (pre && (pre.totalUSD > 0 || pre.messages > 0)) {
    const row = el("div", { class: "prompt-row prompt-pre" });
    row.append(
      el("span", { class: "prompt-time" }, "earlier"),
      el("span", { class: "prompt-preview muted" }, `before first prompt · ${promptCostSplit(pre)}`),
      promptCostChip(pre, costUnavailable),
    );
    rowByIdx.set(-1, row);
    panel.append(row);
  }

  list.forEach((prompt, i) => {
    const row = el("details", { class: "prompt-row" });
    rowByIdx.set(i, row);
    // The first row opens by default UNLESS the opening prompt is ALREADY on
    // screen above — otherwise the identical paragraph printed twice a few
    // hundred pixels apart, which is a bug that has shipped here once already.
    //
    // The guard used to compare this row's text against the H1's rendered text,
    // because the H1 WAS the first prompt in full and "did the H1 come from a
    // prompt" was wrong in both directions. That comparison cannot survive PR 3:
    // the H1 is now a short headline — Claude Code's ai-title when there is one
    // — so it never equals a prompt's full text, row 0 would always auto-open,
    // and the prompt would render twice again (once in the card, once expanded
    // below). So the contract moved to where the duplicate now lives: the caller
    // renders `prompts[0]` verbatim in the opening-prompt card and says so here.
    // A FLAG, not a text compare, and that is now exact rather than a heuristic
    // — the card renders this very object's `.text`, so there is nothing to
    // infer. When there is no card (an incomplete list, where `openingPrompt`
    // refuses to name an opening prompt at all) row 0 opens as it always did.
    //
    // ONE narrow case the old text-comparison covered and this flag does not,
    // accepted rather than fixed: an INCOMPLETE list (so no card, so row 0
    // auto-opens) whose stored `session_meta.title` happens to be the whole of a
    // short first prompt. The H1 falls through to that stored title, and the
    // identical text is then on screen twice — once as the H1, once in the open
    // row. It needs a truncated read AND a first prompt under the 120-char title
    // cap AND no ai-title, and it costs a repeated line rather than a wrong one.
    if (i === 0 && !opts.openingShownAbove) row.setAttribute("open", "");
    const when = prompt?.timestamp ? new Date(prompt.timestamp) : null;
    const stamp =
      when && !Number.isNaN(when.getTime()) ? timelineTimeLabel(when, true) : "—";

    const text = prompt?.text ?? "";
    const preview = promptPreview(text);
    const cost = prompt?.cost ?? null;
    const summary = el("summary", {}, el("span", { class: "prompt-time" }, stamp));
    // A small, subtle control — NOT the whole summary, whose click is the row's
    // open/close. Only a dated prompt gets one: an undated prompt owns no
    // window at all (the server can't bucket it either), so there is nothing to
    // band. A dated prompt whose cost still came back null inside an otherwise
    // complete envelope is a POISONED bucket (the server refuses to report a
    // window that swallowed an undated prompt's work) — its chip already says
    // "cost unavailable", so it gets no locate button either. `costUnavailable`
    // is the other thing entirely: every cost is null there by design, and
    // banding the window still tells the truth.
    // Known limitation: a button inside <summary> is not tab-reachable in
    // Firefox. Left as is — the ◎ is a shortcut, not the only path to the info.
    // Both handlers preventDefault: a click on a button inside <summary> still
    // toggles the <details> otherwise, and Enter/Space on the focused button
    // arrives as a click too.
    if (prompt?.timestamp && (cost != null || costUnavailable)) {
      const locate = el(
        "button",
        {
          class: "prompt-locate",
          type: "button",
          "aria-pressed": "false",
          "aria-label": "Show this prompt's window on the timeline",
          title: "Show this prompt's window on the timeline",
        },
        "◎",
      );
      locate.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectPrompt(i);
      };
      summary.append(locate);
    }
    if (prompt?.kind === "command")
      summary.append(el("span", { class: "pill" }, "/command"));
    if (prompt?.kind === "peer") summary.append(peerPill(prompt));
    summary.append(el("span", { class: "prompt-preview" }, preview));
    summary.append(promptCostChip(cost, costUnavailable));
    // Rightmost, past the cost chip's margin-left:auto, so every row offers the
    // copy in the same place regardless of what else the summary carries. Quiet
    // (borderless) until hovered or pressed — see `.copy-btn.prompt-copy`; the
    // row is already at its width budget with the preview. Its click contract is
    // the ◎'s and lives in `copyButton`.
    if (text) {
      const copy = promptCopyButton(prompt);
      copy.classList.add("prompt-copy");
      summary.append(copy);
    }
    row.append(summary);

    // The main-vs-agents split, only in the expanded body — the summary line is
    // already at its width budget with the preview.
    row.append(
      el(
        "div",
        cost
          ? { class: "muted prompt-cost-split" }
          : { class: "muted prompt-cost-split", title: nullCostTitle(costUnavailable) },
        cost ? promptCostSplit(cost) : "cost unavailable",
      ),
    );

    // pre-wrap + mono in the stylesheet: the raw text keeps its newlines here,
    // and only here (the summary is the collapsed one-liner).
    row.append(el("div", { class: "prompt-body" }, text));
    // Not "cut at 100k chars": see `SessionPrompt.truncated`. The cap is one of
    // its two causes and the payload never says which, so what is printed is the
    // half that is true of both.
    if (prompt?.truncated)
      row.append(
        el("div", { class: "muted prompt-cut" }, "prompt text incomplete — cut by a read limit"),
      );

    // What the model last said in this turn, under the prompt it answers.
    // Labelled, because an unlabelled second text block below a prompt reads as
    // more prompt. Absent when the turn produced no prose — no placeholder: the
    // newest row of a live session would carry one on every visit, and "nothing
    // to show yet" is not worth a line.
    const reply = prompt?.reply;
    if (reply) {
      row.append(
        el("div", { class: "muted prompt-reply-label" }, "reply"),
        // Untrusted transcript content, same as the prompt: a text node, never
        // innerHTML.
        el("div", { class: "prompt-body prompt-reply" }, reply),
      );
      if (prompt?.replyTruncated)
        row.append(el("div", { class: "muted prompt-cut" }, "cut at 4k chars"));
    }
    panel.append(row);
  });

  // Which row owns the band (the pressed state of its locate button included —
  // it is a toggle, and a screen reader has no other way to hear that).
  paintPromptRows = (idx) => {
    for (const [i, row] of rowByIdx) {
      // The pre row (-1) is never the SELECTED bucket: it has no locate button,
      // and idx === -1 is how "nothing is banded" is spelled.
      const on = idx >= 0 && i === idx;
      row.classList.toggle("prompt-located", on);
      // A flash left over from a bar click would outrank this tint while it
      // runs (and, under prefers-reduced-motion, forever). A deliberate
      // selection is the stronger signal, so clear them all.
      row.classList.remove("prompt-flash");
      clearFlashTimer(row);
      row.querySelector(".prompt-locate")?.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };

  // Bar → prompt: open the owning row and flash it, so it is already waiting
  // when the user scrolls down. Neither focus NOR scroll moves — the user
  // clicked a bar in the chart above and is reading the panel that opened
  // there; yanking the page down to this row (which v1 did) threw away the
  // thing they had just asked for.
  flashPromptRow = (idx) => {
    const row = rowByIdx.get(idx);
    if (!row || !row.isConnected) return;
    // The pre row is a plain <div>, not a <details> — nothing to open.
    if (row instanceof HTMLDetailsElement) row.open = true;
    // Restart the animation when the SAME row is pointed at twice: a class that
    // is already on does nothing, so drop it and force a reflow in between.
    clearFlashTimer(row);
    row.classList.remove("prompt-flash");
    void row.offsetWidth;
    row.classList.add("prompt-flash");
    // The class has to come back off: under prefers-reduced-motion the CSS
    // fallback is a STATIC tint with no animation to end, so every flashed row
    // would keep it and the panel would slowly light up entirely. animationend
    // covers the animated path promptly; the timer is the fallback for the
    // motion-free one (and for a row animating while hidden).
    const clear = () => {
      row.classList.remove("prompt-flash");
      clearFlashTimer(row);
    };
    row.addEventListener("animationend", clear, { once: true });
    flashTimers.set(row, window.setTimeout(clear, 1300));
  };

  return panel;
}

/**
 * The session's OPENING prompt — row 0 — for the card under the H1, or null when
 * the payload cannot honestly say which prompt that is.
 *
 * Gated on a completely-read list, and strictly: `byCount` sheds the OLDEST
 * prompts, so on a 500+ prompt session `prompts[0]` is simply the oldest
 * SURVIVING prompt, and a card headed "Opening prompt" would be captioning it
 * with a claim the payload never made. `byBytes` and a missing file can drop
 * prompts anywhere, including the front.
 *
 * The H1 reads this SAME object when there is no ai-title (see the headline
 * block in the session route), which is what makes the "from first prompt"
 * pill literally true. It used to come from a separate scan that skipped
 * `kind: "command"` and `<`-prefixed turns, so a session opening with `/clear`
 * showed that command in the card and a LATER prompt in the H1 — both badged as
 * the first prompt (observed on session b0712e21). One source, one claim: a
 * `/model` H1 on a command-opening session is the accepted cost, and the
 * ai-title replaces it a beat later anyway.
 */
export function openingPrompt(p: SessionPrompts | null): SessionPrompt | null {
  if (!p || !p.available || !Array.isArray(p.prompts) || !p.prompts.length) return null;
  if (p.truncation?.byBytes || p.truncation?.byCount || (p.filesMissing ?? 0) > 0) return null;
  const first = p.prompts[0];
  if (!first || typeof first.text !== "string" || !first.text.trim()) return null;
  return first;
}

/**
 * The opening prompt as a bordered card: three mono lines, Show all / Collapse,
 * its character count and the cost of the work that followed it.
 *
 * This is what lets the H1 be a HEADLINE. The prompt used to BE the H1 — a
 * three-line 20px wall of text — and demoting it here reads as the same kind of
 * thing a Prompts row is, which is the point: the panel below therefore leaves
 * its first row collapsed while this card is on screen.
 */
export function openingPromptCard(prompt: SessionPrompt, costUnavailable: boolean): HTMLElement {
  const when = prompt.timestamp ? new Date(prompt.timestamp) : null;
  const stamp = when && !Number.isNaN(when.getTime()) ? ` · ${timelineTimeLabel(when, true)}` : "";
  const body = el("div", { class: "opening-body clamped" }, prompt.text);
  const more = el(
    "button",
    { class: "show-more", type: "button", "aria-expanded": "false" },
    "Show all",
  );
  more.onclick = () => {
    const open = body.classList.toggle("clamped") === false;
    more.textContent = open ? "Collapse" : "Show all";
    more.setAttribute("aria-expanded", String(open));
  };
  // An incomplete prompt must say so here as well as in the panel row — the
  // count beside it would otherwise read as the whole prompt's length. Same
  // wording as the row's note, and for the same reason it does not name the
  // 100k cap: see `SessionPrompt.truncated`.
  const count = `${prompt.text.length.toLocaleString()} chars${
    prompt.truncated ? " shown — cut by a read limit" : ""
  }`;
  // The copy sits in the foot beside the char count, not in the head beside the
  // cost chip: the head is a baseline-aligned label/chip pair whose two ends are
  // already spoken for, and the foot is where the card's other control ("Show
  // all") lives — one row of buttons rather than two.
  const foot = el(
    "div",
    { class: "opening-foot" },
    el("span", { class: "sub" }, count),
    promptCopyButton(prompt),
  );
  const card = el(
    "div",
    { class: "opening" },
    el(
      "div",
      { class: "opening-head" },
      el(
        "span",
        { class: "opening-label" },
        `Opening prompt${prompt.kind === "peer" ? ` · ${peerLabel(prompt)}` : ""}${stamp}`,
      ),
      promptCostChip(prompt.cost, costUnavailable),
    ),
    body,
    foot,
  );
  // The button only appears once the clamp is ACTUALLY hiding something —
  // `agentTextBlock`'s rule, translated from its char count to this card's CSS
  // line clamp, which no character count can predict (three lines is a different
  // number of characters at every window width). Measured after layout, so it is
  // deferred to a frame in which the card is in the document; until then the
  // foot carries the count alone, which is what a short prompt keeps forever.
  requestAnimationFrame(() => {
    if (!card.isConnected) return;
    if (body.scrollHeight > body.clientHeight + 1) foot.prepend(more);
  });
  return card;
}

/**
 * The session's handoff prompt as its own panel: the resume prompt a
 * `/checkpoint-handoff` printed, verbatim, with one button that copies it.
 *
 * WHY THIS PANEL EXISTS. The skill used to `pbcopy` the prompt, and the
 * clipboard is one slot that the next copy silently overwrites — a handoff lost
 * that way is only noticed a session later. It prints the prompt in a `handoff`
 * fence instead and this panel is the channel: the drill-down keeps every
 * session's handoff, so they get history.
 *
 * Returns null when the session states none, which is MOST sessions. No
 * placeholder and no "no handoff here" line: a panel that appears on every
 * session to say nothing is noise, and the skill's absence is not a gap in the
 * page's story the way an unreadable transcript is.
 *
 * The text is a TEXT NODE inside a pre-wrap box, never innerHTML — untrusted
 * transcript content, the same rule `renderPromptsPanel` states for a prompt.
 */
export function renderHandoffPanel(p: SessionHandoff): HTMLElement | null {
  if (!p.available || typeof p.handoff !== "string" || !p.handoff.trim()) return null;
  const text = p.handoff;
  const panel = el("div", { class: "panel" });
  const when = p.timestamp ? new Date(p.timestamp) : null;
  const stamp = when && !Number.isNaN(when.getTime()) ? timelineTimeLabel(when, true) : null;
  // The shared .panel-head, not a bespoke one: same flex row, same baseline,
  // same space-between that puts the button opposite the heading.
  const head = el(
    "div",
    { class: "panel-head" },
    el("h2", {}, "Handoff prompt"),
    copyButton(text, {
      title: "Copy the resume prompt exactly",
      ariaLabel: "Copy handoff prompt",
    }),
  );
  panel.append(head);
  panel.append(
    el(
      "div",
      { class: "sub handoff-sub" },
      // What it IS and where it came from — a reader who has not run the skill
      // would otherwise have to guess what a "handoff prompt" is for.
      (stamp ? `printed ${stamp} · ` : "") +
        "paste into a fresh session to carry this work on",
    ),
  );
  // MAY NOT BE THE LATEST ONE. The server could not read every transcript file
  // newer than this fence, so a later checkpoint may exist above what it saw —
  // and this panel's whole promise is that what you paste is current. Say so
  // rather than let the reader find out in the next session.
  if (p.truncation?.byBytes || (p.filesMissing ?? 0) > 0)
    panel.append(
      el(
        "div",
        { class: "warn" },
        "A newer transcript file could not be read in full — if this session " +
          "checkpointed again later, that handoff is not the one shown here.",
      ),
    );
  panel.append(renderHandoffRuns(p.ranBy ?? []));
  panel.append(el("div", { class: "prompt-body handoff-body" }, text));
  return panel;
}

/**
 * Whether this handoff was pasted into a later session, and where: one line
 * per run, each linking to the session that ran it, or a single "not run yet".
 * Always present, unlike the panel's other lines — "not run yet" is the
 * answer the reader came for as often as a link is.
 */
export function renderHandoffRuns(
  runs: NonNullable<SessionHandoff["ranBy"]>,
): HTMLElement {
  const line = el("div", { class: "sub handoff-runs" });
  if (!runs.length) {
    line.append("not run yet — no session on this dashboard opens with this prompt");
    return line;
  }
  runs.forEach((r, i) => {
    const when = new Date(r.at);
    const stamp = Number.isNaN(when.getTime()) ? r.at : timelineTimeLabel(when, true);
    if (i > 0) line.append(" · ");
    line.append(
      i === 0 ? "run " : "and ",
      el(
        "a",
        { class: "handoff-run", href: sessionHash(r.sessionId, null) },
        stamp + " on " + r.host,
      ),
    );
  });
  return line;
}

/** Why the main-loop tool histogram is missing, in the user's words. */
const TOOL_REASONS: Record<string, string> = {
  "file-missing": "transcript no longer on disk",
  "no-transcript": "no main transcript recorded",
};

/**
 * Why there are no tool counts, in the user's words.
 *
 * `reason` wins over `toolCountsUnavailable` when both are set — and they often
 * are, because a session whose transcripts are all gone is BOTH `file-missing`
 * and an incomplete read. The specific cause is the useful one; saying "too
 * large to read fully" about a transcript that no longer exists is simply false.
 *
 * With only `toolCountsUnavailable`, the sentence is composed from the envelope's
 * own parts (as `promptGapNote` does) so it names the actual shortfall instead of
 * assuming one. Own-property lookup: `reason` is server-supplied, and a plain
 * object lookup would answer `"toString"` with a stringified function.
 */
function toolReasonText(t: SessionTools): string {
  const reason = t?.reason;
  if (reason && Object.hasOwn(TOOL_REASONS, reason)) return TOOL_REASONS[reason]!;
  if (t?.toolCountsUnavailable) {
    const parts: string[] = [];
    if (t.truncation?.byBytes) parts.push("a transcript file was too large to read fully");
    const missing = t.filesMissing ?? 0;
    if (missing > 0) parts.push(`${missing} transcript file${missing === 1 ? "" : "s"} missing`);
    const why = parts.length ? parts.join("; ") : "the transcript was only read in part";
    return `${why} — counts would undercount`;
  }
  return "no tool counts available";
}

/**
 * The main loop's tool histogram as ranked bars, in the `renderUsageBars`
 * vocabulary (`ubar-*`) but counting tool calls, so it carries none of that
 * helper's cost/tokens metric toggle.
 *
 * A subagent's tools are NOT here — they belong to that agent and are shown on
 * its timeline bar (`/api/session-agent`). The note says so, because "Bash ×3"
 * on a session that fanned out 40 agents otherwise reads as a bug.
 *
 * The envelope's shape is untrusted (a 200 whose JSON drifted must degrade to a
 * note, never throw): every field is optional-chained and the counts are checked
 * for being a real object before they are entered.
 */
function renderSessionToolsPanel(t: SessionTools): HTMLElement {
  const panel = el("div", { class: "panel" });
  panel.append(el("h2", {}, "Tools"));

  // Withheld counts and an unreadable transcript are the same sentence to the
  // user ("we can't tell you"), so they share one branch — the reason differs.
  const counts = t?.mainToolCounts;
  if (!t?.available || t?.toolCountsUnavailable || !counts || typeof counts !== "object") {
    panel.append(el("div", { class: "muted" }, `Tool counts unavailable — ${toolReasonText(t)}.`));
    return panel;
  }

  // Above the empty state as well as the bars (`renderUsageBars` places its note
  // the same way): "the main loop called no tools" on a session that fanned out
  // 40 agents needs the scoping caveat most of all.
  panel.append(
    el("div", { class: "recent-note" }, "Main loop only — a subagent's tools are on its timeline bar."),
  );

  const rows = Object.entries(counts)
    .filter(([, n]) => typeof n === "number" && n > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!rows.length) {
    panel.append(el("div", { class: "muted" }, "The main loop called no tools."));
    return panel;
  }

  const max = Math.max(...rows.map(([, n]) => n), 1);
  const total = rows.reduce((n, [, c]) => n + c, 0);
  for (const [name, n] of rows) {
    const row = el("div", { class: "ubar-row" });
    const track = el("div", { class: "ubar-track" });
    const fill = el("div", { class: "ubar-fill" });
    fill.style.width = `${Math.max(0.5, (n / max) * 100)}%`;
    track.append(fill);
    row.style.cursor = "default";
    row.append(
      el("div", { class: "ubar-label", title: name }, name),
      track,
      // Separators, like every other value in these tabular-nums cells: a
      // 1240-call Bash reads as "1240" next to a "1,204" everywhere else.
      el("div", { class: "ubar-val" }, n.toLocaleString()),
    );
    panel.append(row);
  }
  panel.append(
    el(
      "div",
      { class: "sub" },
      `${total.toLocaleString()} tool calls across ${rows.length} tools`,
    ),
  );
  return panel;
}

/**
 * Copy `text` to the clipboard, resolving to whether it worked.
 *
 * The dashboard is normally browsed over plain http on a Tailscale IP, which is
 * NOT a secure context — there `navigator.clipboard` is either absent or its
 * promise rejects. So fall back to a hidden textarea + `execCommand("copy")`,
 * deprecated but the only thing that works off https.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through — insecure context, or the user denied permission.
  }
  // readOnly keeps the mobile keyboard from popping up for the split second the
  // textarea is focused; the selection (and so the copy) still works.
  const ta = el("textarea", { style: "position:fixed;top:-1000px;opacity:0" });
  ta.value = text;
  ta.readOnly = true;
  // Where focus has to go back to: the button the user pressed. `.select()`
  // steals it, and without this the next Tab restarts from the top of the page.
  const previous = document.activeElement;
  document.body.append(ta);
  ta.select();
  // iOS Safari ignores select() on a readOnly field; setSelectionRange is what
  // it honours, and it is a no-op-shaped duplicate everywhere else.
  ta.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    if (previous instanceof HTMLElement) previous.focus();
  }
}

/**
 * A copy-to-clipboard button with idle/copied label states — the shape
 * `resumeButton` established, lifted out so the prompt rows, the opening-prompt
 * card and the handoff panel all behave identically.
 *
 * `text` is copied EXACTLY as given. Every caller here hands it a raw transcript
 * string, and preserving its tabs, newlines and trailing whitespace byte for
 * byte is the entire point of the affordance: a handoff prompt or a pasted stack
 * trace that comes back reflowed is worse than no button.
 *
 * `okLabel` exists for the one caller whose copy is not the whole truth: a
 * prompt the server cut at 100k chars. The button says so where the user is
 * looking rather than leaving the row's note to carry it alone. There is no
 * `label` option to match it — every site wears the same glyph, and an option
 * nobody passes is an option nobody can check.
 *
 * BOTH preventDefault AND stopPropagation, unconditionally. Half of these live
 * inside a `<summary>`, where a click on a button still toggles the `<details>`
 * and Enter/Space on the focused button arrives as a click too — the same
 * contract `.prompt-locate` holds. Outside a summary both are no-ops on a
 * `type="button"`, so one rule covers every site instead of a flag nobody can
 * check at the call.
 */
function copyButton(
  text: string,
  opts: { title: string; ariaLabel: string; okLabel?: string },
): HTMLElement {
  // The idle label and aria-label are captured HERE, not read back off the
  // button after the await: a second click during the feedback window would
  // otherwise "restore" it to the literal text "copied ✓" forever.
  const IDLE = "⧉";
  const IDLE_ARIA = opts.ariaLabel;
  const OK = opts.okLabel ?? "copied ✓";
  const btn = el(
    "button",
    { class: "copy-btn", type: "button", title: opts.title, "aria-label": IDLE_ARIA },
    IDLE,
  );
  // Pending restore timer, so rapid clicks re-arm one timer instead of racing
  // several (the first to fire would otherwise reset a still-fresh message).
  let restore: ReturnType<typeof setTimeout> | null = null;
  btn.onclick = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyText(text);
    const msg = ok ? OK : "copy failed";
    btn.textContent = msg;
    // The visible text IS the feedback, so the aria-label has to move with it —
    // a screen reader reading the static label would announce nothing changed.
    btn.setAttribute("aria-label", msg);
    btn.classList.add("copied");
    if (restore !== null) clearTimeout(restore);
    restore = setTimeout(() => {
      restore = null;
      btn.textContent = IDLE;
      btn.setAttribute("aria-label", IDLE_ARIA);
      btn.classList.remove("copied");
    }, 1200);
  };
  return btn;
}

/**
 * The "copy `claude --resume <id>`" button beside the session id.
 *
 * The tooltip carries the full command plus the host(s) and project dir it must
 * be run in — `project` is the worktree-STRIPPED root, so for a worktree session
 * the directory is approximate (accepted: the command itself is exact).
 */
function resumeButton(sessionId: string, hosts: string[], project: string): HTMLElement {
  const cmd = `claude --resume ${sessionId}`;
  const where = [hosts.join("/"), project].filter(Boolean).join(" · ");
  return copyButton(cmd, {
    title: where ? `${cmd}\nrun in: ${where}` : cmd,
    ariaLabel: "Copy resume command",
  });
}

/**
 * The copy button a prompt gets — in its row's `<summary>` and, for the opening
 * prompt, on its card.
 *
 * TRUNCATED PROMPTS COPY ANYWAY, and say so in the button's own label rather
 * than being disabled. The alternative was a dead control on the ~handful of
 * prompts the server could not read whole, which leaves the reader with
 * select-all-inside-a-scrollbox as their only route to text we are already
 * holding. What was read is almost always the whole of what they came for, the
 * row already prints its note, and the button repeats the cut where the click
 * happens — so what lands on the clipboard cannot be mistaken for the whole
 * prompt. Copy-with-warning strictly dominates disable here.
 *
 * The label does not name the 100k cap, because `truncated` has two causes and
 * does not say which — see `SessionPrompt.truncated`.
 */
function promptCopyButton(prompt: SessionPrompt): HTMLElement {
  return copyButton(prompt.text ?? "", {
    title: prompt.truncated
      ? "Copy this prompt — the text is incomplete, cut by a read limit"
      : "Copy this prompt exactly",
    ariaLabel: prompt.truncated ? "Copy prompt (incomplete — cut by a read limit)" : "Copy prompt",
    okLabel: prompt.truncated ? "copied (cut) ✓" : undefined,
  });
}

/**
 * The three numbers a session is actually judged on, above the waterfall: what
 * it cost (and how much of that was delegated), how big it got, and how long it
 * ran. All of it was previously derivable only by reading the bars and adding
 * them up — the page led with a chart and never stated a total.
 *
 * The main-vs-agents split comes from the agent-type partition on the detail
 * payload (`(main session)` is one of its buckets), so it holds even when the
 * timeline fetch failed; the timeline only supplies the subagent COUNT, which
 * is a count of runs and not of types.
 */
function sessionStatCards(d: SessionDetail, t: SessionTimeline | null): HTMLElement {
  const cards = el("div", { class: "cards" });

  let mainUSD = 0;
  let agentsUSD = 0;
  for (const a of d.agents) {
    if (a.agentType === MAIN_SESSION_AGENT) mainUSD += a.costUSD;
    else agentsUSD += a.costUSD;
  }
  const delegated = mainUSD + agentsUSD > 0 ? (agentsUSD / (mainUSD + agentsUSD)) * 100 : 0;
  cards.append(
    statCard(
      "Cost",
      formatUsd(d.totals.costUSD),
      agentsUSD > 0
        ? `main ${formatUsd(mainUSD)} · agents ${formatUsd(agentsUSD)} (${delegated.toFixed(0)}%)`
        : "no delegated work",
    ),
  );

  cards.append(
    statCard(
      "Tokens",
      formatTokens(d.totals.totalTokens),
      `${d.totals.messages.toLocaleString()} messages`,
    ),
  );

  // Wall-clock first→last, which is what the timeline axis spans — not the sum
  // of the bars (a fan-out runs its agents at the same time, so that number
  // would exceed the session's own length and mean nothing).
  const mins = spanMinutes(d.firstActivity, d.lastActivity);
  // Shared formatter under two days, so this card and the project session list
  // agree on "2 h" vs "2.0 h" for the same session. The day step above that is
  // this card's own: a resumed session spanning 213 h reads as "8.9 d" here,
  // where there is room for one honest number rather than a column of bars.
  const span =
    mins < 60 * 48 ? formatDurationMinutes(mins) : `${(mins / 1440).toFixed(1)} d`;
  const runs = t?.agents.length ?? 0;
  cards.append(
    statCard(
      "Duration",
      span,
      runs ? `${runs} subagent run${runs === 1 ? "" : "s"}` : "no subagents",
    ),
  );

  return cards;
}

/** The failure box an OPTIONAL session panel renders in place of its content. */
function panelError(heading: string, reason: unknown): HTMLElement {
  const p = el("div", { class: "panel" });
  p.append(el("h2", {}, heading));
  p.append(el("div", { class: "warn" }, `Error: ${errorText(reason)}`));
  return p;
}

async function renderSessionDetail(
  sessionId: string,
  openAgentId: string | null = null,
): Promise<void> {
  // This rebuilds the whole page DOM, so any remembered timeline selection
  // refers to nodes that are about to be thrown away — clear it unconditionally
  // (same reason renderRoute clears `expandedPanel`). The response cache is
  // deliberately NOT cleared: it is keyed by session+agent and never stale.
  resetAgentSelection();
  // Same story for the timeline ↔ prompts link: its hooks close over nodes of
  // the page being replaced, and a stale hook would paint into a detached SVG.
  resetPromptLink();
  // …and the same story for a REMEMBERED fetch failure. Cleared here, at the top
  // of the route, and not down beside the fetch it belongs to: the timeline's
  // FIRST paint happens in between, and revisiting a session whose extras fetch
  // had failed used to paint "effort unknown — no transcript read" off the stale
  // flag while the retry that would disprove it had not even been issued.
  sessionExtrasFailedFor = null;
  const token = routeReq;
  app.replaceChildren(el("div", { class: "loading" }, "Loading session…"));
  // Fetch the detail (required — its failure is the whole page) plus the
  // timeline and the prompts (both optional — panel-scoped warnings) together
  // so the page paints in one pass.
  const [detailRes, timelineRes, promptsRes, handoffRes] = await Promise.allSettled([
    getJSON<SessionDetail>("/api/session?id=" + encodeURIComponent(sessionId)),
    getJSON<SessionTimeline>(
      "/api/session-timeline?id=" + encodeURIComponent(sessionId),
    ),
    getJSON<SessionPrompts>(
      "/api/session-prompts?id=" + encodeURIComponent(sessionId),
    ),
    // In the SAME pass as the others, which is what makes a second endpoint
    // free: the tail scan runs while the prompts read does, and the page still
    // paints once. Optional in the strongest sense — most sessions answer
    // `available: false` and the panel is simply absent.
    getJSON<SessionHandoff>(
      "/api/session-handoff?id=" + encodeURIComponent(sessionId),
    ),
  ]);
  // A session load is the slowest route there is, so this is the one that
  // actually overwrote the page after a Back — bail before either write below.
  if (token !== routeReq) return;
  if (detailRes.status === "rejected") {
    app.replaceChildren(
      el("div", { class: "warn" }, `Error: ${errorText(detailRes.reason)}`),
    );
    return;
  }
  const d: SessionDetail = detailRes.value;

  const prompts = promptsRes.status === "fulfilled" ? promptsRes.value : null;
  // The bucket boundaries both panels link through, in place before either is
  // built (the timeline renders first and its band reads this list).
  promptTimestamps = promptBoundaryList(prompts);
  // …and the objects themselves, for the main-loop sheet's prompt chapters. A
  // second, stricter read of the same payload — see `promptChapterList`.
  promptChapters = promptChapterList(prompts);
  // The opening prompt gets its own card below the H1 — see `openingPromptCard`
  // and the dedup contract it owns in `renderPromptsPanel`. It is also the H1's
  // prompt-path source, so the "from first prompt" pill names this exact object.
  const opening = openingPrompt(prompts);
  // Extras already in hand for THIS session (a revisit within the page's life):
  // no reason to render the prompt-derived headline and then correct it a beat
  // later when we already know the answer. The fetch below still runs — the
  // payload may have grown — but the correction is invisible.
  const cachedExtras = extrasFor(sessionId);
  // WHERE you are, not WHAT the session was about: the headline right below
  // already answers that, and printing it here as well made the same text
  // appear twice before the page even started. The header's job on every other
  // route is the same one — host on the overview, project name on a project page.
  sub.textContent = [
    d.project ? projectLabel(d.project) : "session",
    ...(d.hosts.length ? [d.hosts.join(", ")] : []),
  ].join(" · ");

  // Back to the session's project page (falls back to all-projects if absent).
  const back = el("a", { class: "back" }, "← " + (d.project ? projectLabel(d.project) : "All projects"));
  back.onclick = () => {
    location.hash = d.project ? "#/project/" + encodeURIComponent(d.project) : "";
  };

  // Project and host moved up into the header subtitle; what is left here is
  // the session's own identity — when it ran, how big it is, and how to resume it.
  const metaBits: string[] = [];
  metaBits.push(`first ${formatRelative(d.firstActivity)}`);
  metaBits.push(`last ${formatRelative(d.lastActivity)}`);
  metaBits.push(`${d.totals.messages} messages`);

  // Session id + a one-click `claude --resume <id>`: the drill-down is where you
  // decide to go back into a session, so the command belongs right here.
  const metaLine = el(
    "div",
    { class: "sub", style: "margin-bottom:8px" },
    metaBits.join(" · ") + " · ",
    el("span", { class: "session-id" }, sessionId),
    resumeButton(sessionId, d.hosts, d.project ?? ""),
  );

  // The waterfall leads the page (the star of the drill-down); its fetch is
  // panel-scoped, so a timeline failure shows a warning here without taking down
  // the rest of the detail view.
  const timelinePanel =
    timelineRes.status === "fulfilled"
      ? renderSessionTimeline(timelineRes.value)
      : panelError("Session timeline", timelineRes.reason);

  // Prompts: same panel-scoped failure contract as the timeline, extended to
  // cover a fulfilled-but-malformed 200 — the panel fails, the page does not.
  let promptsPanel: HTMLElement;
  if (promptsRes.status === "rejected") {
    promptsPanel = panelError("Prompts", promptsRes.reason);
  } else {
    try {
      // The opening prompt is rendered ABOVE, in its own card, whenever
      // `opening` is non-null — so row 0 must stay collapsed. See the contract
      // comment at that check: it used to compare the H1's text, which a short
      // ai-title headline can never satisfy.
      promptsPanel = renderPromptsPanel(promptsRes.value, {
        openingShownAbove: opening !== null,
      });
    } catch (err) {
      promptsPanel = panelError("Prompts", err);
    }
  }

  // The handoff, when the session printed one. A REJECTED fetch still gets the
  // panel-scoped error box the timeline and prompts get — that is a route or
  // network failure, categorically different from the `available: false` that
  // most sessions legitimately answer and that renders nothing at all.
  let handoffPanel: HTMLElement | null = null;
  if (handoffRes.status === "rejected") {
    handoffPanel = panelError("Handoff prompt", handoffRes.reason);
  } else {
    try {
      handoffPanel = renderHandoffPanel(handoffRes.value);
    } catch (err) {
      handoffPanel = panelError("Handoff prompt", err);
    }
  }

  /**
   * The H1, in the order the reader would want it:
   *   /rename name → ai-title → the opening prompt's first line → the stored
   *   title → the id. The name is the user's own choice; `meta.renamed` is set
   *   only when the server's display rule picked it (`pickDisplayName`).
   *
   * The prompt-path headline is the first non-empty line of the RAW text of the
   * very prompt the card below renders — the same object, not a second scan of
   * the list — so the "from first prompt" pill is literally true rather than
   * approximately so. It also carries the same `/command` pill the matching
   * Prompts row shows, because a session that opens with `/clear` will now say
   * `/clear` up here and an unlabelled slash command reads as a typo.
   *
   * Only the prompt-derived one gets the "from first prompt" pill: an ai-title
   * is Claude Code's own summary of the session and needs no caveat, while a
   * first line is a fragment of one prompt and the reader has to know which of
   * the two they are looking at. The stored title and the id prefix are the same
   * fallbacks the page has always had and are unlabelled for the same reason.
   *
   * `title` carries the whole line whenever it was cut — an H1 ending in `…`
   * with no way to see the rest is a dead end, and the card below only holds the
   * prompt, not this line.
   */
  const h1 = el("h1", { class: "session-headline" });
  const paintHeadline = (text: string, full: string, fromPrompt: boolean): void => {
    h1.replaceChildren(text);
    h1.removeAttribute("title");
    if (text !== full) h1.title = full;
    if (fromPrompt) {
      if (opening?.kind === "command") h1.append(el("span", { class: "pill" }, "/command"));
      if (opening?.kind === "peer") h1.append(peerPill(opening));
      h1.append(el("span", { class: "pill" }, "from first prompt"));
    }
  };
  const aiTitle = cachedExtras?.aiTitle?.trim() ? headline(cachedExtras.aiTitle) : null;
  // The RAW text: `headline` splits on newlines, and a pre-collapsed string has
  // none left to split on.
  const promptHeadline = opening ? headline(opening.text) || null : null;
  const renamed = d.meta?.renamed ? d.meta.title : null;
  const chosen =
    renamed ?? aiTitle ?? promptHeadline ?? d.meta?.title ?? sessionId.slice(0, 8);
  paintHeadline(
    chosen,
    renamed === null && aiTitle !== null
      ? (cachedExtras?.aiTitle ?? chosen)
      : renamed === null && promptHeadline !== null
        ? firstLine(opening!.text)
        : chosen,
    renamed === null && aiTitle === null && promptHeadline !== null,
  );

  const children: (Node | string)[] = [
    back,
    h1,
    metaLine,
    ...(opening ? [openingPromptCard(opening, Boolean(prompts?.costUnavailable))] : []),
    sessionStatCards(d, timelineRes.status === "fulfilled" ? timelineRes.value : null),
    timelinePanel,
    // ABOVE the prompts, not below: the Prompts panel runs to 500 rows, and the
    // one thing a reader opens a checkpointed session for would be at the far
    // bottom of it. It also reads in session order — the timeline is what
    // happened, the handoff is what comes next.
    ...(handoffPanel ? [handoffPanel] : []),
    promptsPanel,
  ];

  /**
   * The Session stats fold. THIS COMMENT IS THE ONE HOME for why it exists —
   * the CSS (`details.stats-fold` in styles.ts) and the README both point back
   * here rather than restating it.
   *
   * Everything below the prompts is REFERENCE material — the per-model, per-hour
   * and per-tool numbers you look up once you already know which session you are
   * in — so it goes behind one fold instead of standing between the reader and
   * the end of the page.
   *
   * A fold and not a tab strip: the timeline and the prompts above are two halves
   * of one story and link to each other (the band, the ◎ locate button), so a tab
   * would have to hide half of that story to show a lookup table. A fold costs
   * nothing when it is not wanted and hides nothing that is.
   *
   * Not `details.panel` either: every child here is already a `.panel` with its
   * own box, and a panel box drawn around panel boxes reads as a mistake. The
   * fold adds no horizontal padding, which is what keeps the hourly chart's
   * first-paint width ESTIMATE (`chartWidth`, viewport minus page chrome) exactly
   * as true inside the section as it was outside it.
   *
   * Two constraints the code below holds to:
   *   - the section is COLLAPSED on every entry and the state is never persisted.
   *     The session page does not re-render itself (the 60s refresh is
   *     overview-only), so there is no "snaps shut under you" problem a
   *     remembered flag would solve — it would only make the page's shape depend
   *     on what the reader did last week.
   *   - the tool histogram is fetched ONLY when the fold is opened, never on
   *     load (see `fetchSessionTools`). Building it closed every time is what
   *     lets that gate be a one-shot `toggle` listener.
   *
   * One list and not two parallel ones: each panel carries the short name the
   * summary line prints for it, so the hint and the panel it names cannot drift.
   */
  const stats: { name: string; panel: HTMLElement }[] = [
    { name: "model split", panel: renderModelSplit(d.models) },
  ];

  // Hourly usage (message-time). The store buckets in UTC (correct for the API);
  // here we relabel to LOCAL time like every other surface, zero-fill idle hours
  // so gaps are visible, and carry the local date into the label for multi-day
  // sessions (prepSessionHours). Adapt to the DayTotals shape renderChart reads:
  // `date` holds the full local timestamp (which becomes the tooltip), and a
  // per-bar Map supplies the shorter x-axis label.
  if (d.hours.length) {
    const prepared = prepSessionHours(d.hours);
    const labelByDay = new Map<DayTotals, string>();
    const asDays: DayTotals[] = prepared.map((b) => {
      const day: DayTotals = {
        date: b.tooltip,
        totalTokens: b.totalTokens,
        costUSD: b.costUSD,
        messages: b.messages,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
      };
      labelByDay.set(day, b.label);
      return day;
    });
    const hourLabel = (dd: DayTotals) => labelByDay.get(dd) ?? dd.date;
    stats.push({
      name: "hourly cost",
      panel: renderChart(asDays, "costUSD", { heading: "Hourly cost", xLabel: hourLabel }),
    });
  }

  // Main-loop tool histogram. DELIBERATELY not part of the fan-out above: it is
  // its own streaming pass over the same ~100 MB transcripts, and the page has
  // nothing to gain from waiting for it. Behind the fold it is not fetched at
  // page load AT ALL — this placeholder goes in, and the first open of the
  // section runs the fetch that replaces it (see `fetchSessionTools`).
  const toolsPanel = el("div", { class: "panel" });
  const paintToolsLoading = (): void =>
    toolsPanel.replaceChildren(
      el("h2", {}, "Tools"),
      el("div", { class: "muted" }, "Loading tool counts…"),
    );
  paintToolsLoading();
  stats.push({ name: "tools", panel: toolsPanel });

  // Empty slices drop out quietly, but in practice only the two tag ones ever
  // do: a session with no messages at all is a 404 upstream, so `d.agents`
  // always carries at least the `(main session)` bucket. Most sessions carry no
  // skill or MCP tags.
  if (d.agents.length) stats.push({ name: "agent types", panel: renderAgentUsageBars(d.agents) });
  if (d.skills.length)
    stats.push({ name: "skills", panel: renderTagUsageBars("Usage during skill turns", d.skills) });
  if (d.mcp.length)
    stats.push({ name: "MCP servers", panel: renderTagUsageBars("Usage by MCP server", d.mcp) });

  const statsFold = el("details", { class: "stats-fold" });
  statsFold.append(
    el(
      "summary",
      {},
      el("h2", {}, "Session stats"),
      el("span", { class: "muted" }, stats.map((s) => s.name).join(" · ")),
    ),
    ...stats.map((s) => s.panel),
  );

  /**
   * The tool histogram's fetch, on FIRST open and never on load.
   *
   * `{ once: true }` IS the open-gate, with no flag beside it: the fold is built
   * closed on every entry (see above), so the first `toggle` event it can fire is
   * the first open. A listener that removes itself after that event can neither
   * double-fetch under rapid toggling nor re-run the ~100 MB transcript pass when
   * the reader closes and reopens the section.
   *
   * A FAILED fetch is the one thing that re-arms, deliberately. Opening the
   * section is a request for these numbers, and a request that fails once must
   * not leave a permanently dead panel only a page reload can revive. So the
   * failure paints INTO the placeholder (`replaceChildren`, not `replaceWith`,
   * which would drop the only node a retry has left to write to) and offers a
   * Retry button that runs this again. Success is still once and for all: it
   * replaces the placeholder outright, and the toggle listener is long gone.
   *
   * Same staleness contract as every other after-paint write on this page —
   * open the section, navigate away before the pass finishes, and the response
   * must not paint into the next session's DOM. `isConnected` covers the second
   * half of it; note that a panel inside a CLOSED `<details>` is still connected
   * (it is `display:none`, not detached), so closing the section mid-flight
   * correctly still paints the answer it will show when reopened.
   */
  const fetchSessionTools = (): void => {
    // Doubles as the retry button's double-click guard: repainting the loading
    // state takes the button out of the DOM before a second click can land.
    paintToolsLoading();
    void getJSON<SessionTools>("/api/session-tools?id=" + encodeURIComponent(sessionId))
      .then((t) => {
        if (token !== routeReq || !toolsPanel.isConnected) return;
        toolsPanel.replaceWith(renderSessionToolsPanel(t));
      })
      .catch((err) => {
        if (token !== routeReq || !toolsPanel.isConnected) return;
        const retry = el("button", { class: "show-more", type: "button" }, "Retry");
        retry.addEventListener("click", fetchSessionTools);
        toolsPanel.replaceChildren(
          el("h2", {}, "Tools"),
          el("div", { class: "warn" }, `Error: ${errorText(err)}`),
          retry,
        );
      });
  };
  statsFold.addEventListener("toggle", fetchSessionTools, { once: true });

  children.push(statsFold);

  app.replaceChildren(...children);
  // Only now is this the page on screen, which is what the same-session fast
  // path in renderRoute keys on.
  currentSessionId = sessionId;
  // Snippets already fetched for this session (a revisit within the page's
  // life) can be painted straight away — the chart is in the document now.
  paintAgentPreviews?.();
  // A deep link (`#/session/<id>/agent/<x>`) opens that agent's SHEET as if the
  // bar had been clicked — the user asked for that agent by URL, so landing on
  // the chart alone would be the wrong answer — and drops the id from the URL if
  // it names nothing. Both halves live in `openAgentDeepLink`; this used to call
  // the raw hook, which was a second spelling of `openAgentFromRoute` with no
  // correction in it.
  if (openAgentId) openAgentDeepLink(sessionId, openAgentId);

  // After first paint: same staleness contract as the lazy agent-detail fetch —
  // the response is only ever written into a panel that is still the current
  // route's AND still in the document, so a slow response for session A can
  // never paint into the freshly-rendered page of session B.
  //
  // One line of every subagent's delegation prompt, for the bar labels. Its own
  // fetch (not part of the fan-out above) because it opens one file per agent:
  // the bars are worth showing long before the labels are ready, and a session
  // with no subagents never pays for it at all.
  if (timelineRes.status === "fulfilled" && timelineRes.value.agents.length)
    void getJSON<AgentPreviews>(
      "/api/session-agent-previews?id=" + encodeURIComponent(sessionId),
    )
      .then((p) => {
        if (token !== routeReq) return;
        agentPreviewsFor = sessionId;
        agentPreviews = p?.previews && typeof p.previews === "object" ? p.previews : {};
        paintAgentPreviews?.();
      })
      // A bar with no task label is the status quo, not a failure worth a
      // warning box — the whole panel still works without it.
      .catch(() => {});

  // (The tool histogram is NOT fetched here: it hangs off the Session stats
  // fold's first open — see `fetchSessionTools` above.)

  // The ai-title and the reasoning-effort mix. Also deliberately outside the
  // fan-out at the top: this is a streaming pass over the same ~98 MB main
  // transcript, and putting it there would hold the WHOLE page behind it. So the
  // page paints the real timeline now, at today's latency and with no effort
  // segment, and this upgrades it in place when it lands — the same shape as the
  // agent-preview upgrade above, and the same guards.
  //
  // Nothing here is deferred or stranded: `renderSessionTimeline` has already
  // installed openAgentHook / paintAgentPreviews / paintTimelineBand at first
  // paint exactly as before, and `rebuildTimeline` re-applies all three (plus
  // the open agent's expanded blocks) against the panel it builds. There is no
  // timeout to speak of: `getJSON` sets no AbortSignal, so a request that never
  // answers leaves this pending for as long as the browser allows, which is
  // exactly the status quo for every other after-paint fetch on this page — and
  // `pending` is a state the gutter renders honestly (no effort segment at all,
  // rather than a claim about a read that has not finished).
  //
  // A REJECTED fetch is NOT that state, and this is the one place that knows the
  // difference: it records the failure and rebuilds, so the panel head says
  // "effort unknown — no transcript read" instead of leaving a silence that
  // reads as "this session ran at no effort". (The flag is CLEARED at the top of
  // this route, before first paint — see there.)
  const extrasFailed = () => {
    if (token !== routeReq || !h1.isConnected) return;
    sessionExtrasFailedFor = sessionId;
    rebuildOpenTimeline();
  };
  // The rows the chart drew, which is what makes "an agent is missing from
  // `agents`" a fact rather than a shape — see `effortChangesTimeline`. A
  // timeline whose own fetch failed drew no rows and expects nothing.
  const extrasRowIds =
    timelineRes.status === "fulfilled" && timelineRes.value
      ? timelineEffortRowIds(timelineRes.value)
      : [];
  void getJSON<SessionExtras>("/api/session-extras?id=" + encodeURIComponent(sessionId)).then(
    (x) => {
      // `h1.isConnected` is the "still the page on screen" half of the guard the
      // fetches above use on their own panels — a rebuild against a detached
      // panel would re-publish the module-level hooks at nodes nobody can see,
      // which is how the live page's prompt ◎ went dead once before.
      if (token !== routeReq || !h1.isConnected) return;
      // A 200 with no body is a read that produced nothing, same as a rejection.
      if (!x) {
        extrasFailed();
        return;
      }
      sessionExtrasFor = sessionId;
      sessionExtras = x;
      sessionExtrasFailedFor = null;
      // THE ONE THING THAT REACHES INTO AN OPEN SHEET. The rebuild below is
      // correctly a no-op for it (see the rebuild rule on `openAgentSheet`), and
      // that left a deep-linked sheet — which opens BEFORE this payload lands,
      // every time — as the one sheet that could never show the effort pill the
      // README promises. This refreshes that pill and nothing else: no re-render,
      // no re-fetch, no clamp or scroll touched.
      refreshAgentSheetHeader();
      // Upgrade the headline in place, and drop the "from first prompt" pill
      // with it — the reader is no longer looking at a prompt fragment.
      const arrived = x.aiTitle?.trim() ? headline(x.aiTitle) : null;
      if (arrived && renamed === null) paintHeadline(arrived, x.aiTitle!, false);
      // Only when the payload changes what the timeline DRAWS — an effort level
      // to print, a row it cannot account for, or a read that failed and has to
      // say so. A session whose transcript predates the effort field re-renders
      // byte-identical SVG, and would pay for it by yanking focus to the first
      // bar. See `effortChangesTimeline`, which owns that predicate.
      if (effortChangesTimeline(x, extrasRowIds)) rebuildOpenTimeline();
    },
    // The REJECTION handler, passed as `then`'s second argument rather than
    // chained as a `.catch`: chained, it also catches whatever the success
    // handler above throws, and a `paintHeadline` that blew up would have the
    // page announce "no transcript read" about a transcript it had just read
    // perfectly. The headline staying the opening prompt's first line is the
    // status quo and not worth a warning box; the timeline is not — see
    // `extrasFailed`.
    extrasFailed,
  );
}

/** Set by the first `mount()`; see the doc there for why the guard is real. */
let mounted = false;

/**
 * Bind the shell, install the listeners, paint the current route and start the
 * two polls — everything that used to happen by the mere act of IMPORTING this
 * file.
 *
 * That is the whole point of the seam: a module that painted a route and
 * installed two polling timers on import could not be imported by a test at all
 * (see the header of `test/webclient.test.ts`, which had to reach past it into
 * `liveview.ts`). The browser entry at the bottom of this file calls this
 * immediately, and the statements below are in the order they ran in at module
 * scope, so the real page boots exactly as it did.
 *
 * IDEMPOTENT, and by a flag rather than by convention. Nothing below can dedupe
 * itself: a second call installs a second 60s interval and a second 10s one, and
 * `addEventListener` cannot collapse the hashchange/keydown/visibilitychange
 * handlers either, because each call hands it a FRESH closure — so the page would
 * quietly do everything twice. One caller on the real page; the guard is what
 * lets a test call this without first having to know whether a client is already
 * up.
 */
export function mount(): void {
  if (mounted) return;
  mounted = true;
  app = document.getElementById("app")!;
  sub = document.getElementById("sub")!;
  hstats = document.getElementById("hstats")!;
  hwindow = document.getElementById("hwindow")!;
  refreshDot = document.getElementById("refreshDot")!;

  window.addEventListener("hashchange", () => {
    // A NAVIGATION CLOSES THE PALETTE, and this is the only place that does it.
    // The palette mounts on `document.body`, so no render removes it and its
    // scroll lock plus document keydown listener would outlive a Back press out
    // of an open palette (`overflow: hidden` on a page with no palette on it is
    // a dashboard that cannot scroll). Here rather than inside `renderRoute`,
    // which also runs for background refreshes: see the note at the top of it.
    // Idempotent, and the palette's own `activate` already closed itself before
    // setting the hash, so the ordinary "click a result" path is a no-op.
    closeSearchPalette({ restoreFocus: false });
    void renderRoute();
  });
  // The search button in the shell's header (INDEX_HTML) — the pointer half of
  // the ⌘K binding below. Optional-chained rather than asserted: a test that
  // builds its own shell need not carry every control the real one has.
  document.getElementById("searchOpen")?.addEventListener("click", () => openSearchPalette());
  // THE SHORTCUT IS NAMED FOR THE KEYBOARD IN FRONT OF THE READER. The shell's
  // HTML is one string served to every client, so it ships the Mac spelling and
  // this line corrects it where that is wrong — the binding below has always
  // taken Ctrl+K too, and a Linux reader being told to press ⌘K was being told
  // about a key their keyboard does not have.
  const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  if (!mac) {
    const kbd = document.querySelector(".search-open-kbd");
    if (kbd) kbd.textContent = "Ctrl K";
    document
      .getElementById("searchOpen")
      ?.setAttribute("title", "Search transcripts (Ctrl+K, or / anywhere on the page)");
  }

  // Escape collapses whichever panel is full-screen (see `addExpandToggle`).
  // Installed once at mount — never re-added on rerender — so it can't
  // accumulate stale listeners the way one added per-panel-render would.
  window.addEventListener("keydown", (e) => {
    // ⌘K / Ctrl+K opens the search palette from anywhere on the page, including
    // from inside it (where it re-focuses and selects the query — see
    // `openSearchPalette`). It is bound here rather than in the palette because
    // the palette's own listener only exists while it is up, and this is the
    // binding that puts it up.
    // BARE ⌘K / Ctrl+K only. ⌘⇧K is a different chord — bound by browsers and
    // extensions, and not the one the button, the README and the shell's key cap
    // all name — so it is not this door.
    if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      openSearchPalette();
      return;
    }
    // `/` is the same door without a modifier — and it is only a door when the
    // reader is not typing. A `/` in a text field is a `/`: this page has one
    // real input (the palette's own) and the guard is written against the whole
    // class anyway, the same way the agent sheet guards its bare-letter keys.
    if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
      e.preventDefault();
      openSearchPalette();
      return;
    }
    // H IS THE WAY HOME, and it is the keyboard half of the header's home pill.
    // Bare, like `/` above and like the agent sheet's own J/K/T — and guarded
    // the same way, because an `h` typed into a field is an `h`. It needs no
    // route check: the overview's own hash is the empty one this writes, so
    // pressing it there is a no-op that does not even fire `hashchange`.
    // WHAT IT REPLACES is two or three Escapes — an open agent sheet, then the
    // session, then its project — each of which was a separate one-step-up
    // control. The route change tears the sheet down on its way past
    // (`resetAgentSelection`), so one key is enough from the deepest page there
    // is. Not ⌘H: that is "hide the window" on macOS, which is the browser's.
    if ((e.key === "h" || e.key === "H") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
      // AND NOT OUT FROM UNDER AN OPEN PALETTE, which is a second lock on the
      // same door rather than a restatement of it. The palette's own field is
      // focused on open, so the typing guard above covers the ordinary case —
      // but its Tab cycle reaches the ✕ and the result rows, and `paletteKeydown`
      // stops only the keys it handles (Escape, Tab, the arrows, Enter), so an
      // `h` pressed from a focused row would otherwise navigate the page out
      // from under the dialog. A reader inside a dialog is not asking to leave
      // the page. (`hashchange` does close the palette, so nothing is stranded
      // either way — this is about the gesture, not about cleanup.)
      if (isSearchPaletteOpen()) return;
      e.preventDefault();
      location.hash = "";
      return;
    }
    // The palette owns Escape while it is up, and it says so by STOPPING the
    // event on `document` — which is why this line normally never runs during an
    // open palette. The state check is the second lock on the same door: it
    // catches the case where the palette node was torn out without its handler
    // running, and it is the one a reader of THIS file can see. It cannot carry
    // the case on its own, because the palette has already closed itself by the
    // time an un-stopped event reaches window.
    if (e.key === "Escape" && expandedPanel && !isSearchPaletteOpen()) collapseExpandedPanel();
  });
  // The row handlers live in `liveview.ts`, which deliberately does not know about
  // `liveNode`; this hands them the one repaint they are allowed to ask for.
  //
  // BEFORE the bootstrap render below, not after it. `renderRoute` is async today
  // so nothing paints a live panel synchronously here — but a panel painted while
  // the module-scope default (a no-op) is still installed would be fully
  // clickable and its `+N more` toggle would flip the expansion set and then draw
  // nothing, which reads as a dead control rather than as a bug. Registering
  // first costs nothing and removes the ordering hazard outright.
  // (`repaintLive` is a function DECLARATION further down this file, so it is
  // hoisted and defined by the time this line runs — which is why a reference
  // pointing BELOW its own definition is fine here and would not be if it were
  // a `const`.)
  setLiveRepaint(repaintLive);
  void renderRoute();

  // Light auto-refresh of the overview so the recurring ingest shows up. Old
  // state stays in place until loadOverview's fetches resolve and overwrite it
  // in one go — unlike nulling the state up front, nothing on screen (header
  // stats, window bar, panels) ever goes blank while the request is in flight.
  // The refresh dot is the only visible sign a fetch is happening.
  //
  // NOT WHILE THE SEARCH PALETTE IS OPEN. The palette now SURVIVES the
  // `renderRoute()` this ends in (it mounts on `document.body`, and only a
  // navigation closes it), so this is no longer the difference between a palette
  // and no palette — it is the same guard as `document.hidden` and for the same
  // reason: this refresh exists to keep an UNATTENDED page current, and neither
  // a hidden tab nor a reader typing into a dialog over the page is that page.
  // Rebuilding four charts behind a scrim on the minute is work nobody sees.
  // NOR WHILE EITHER DIVIDER IS BEING DRAGGED, for a stronger reason than the
  // two above: `renderRoute` builds a NEW row and new handles, and removing the
  // captured one from the document releases pointer capture — so a drag still
  // under the reader's finger at the 60s tick snaps back to the stored value and
  // never reaches `pointerup`, which is where it would have been saved. A drag
  // takes a second or two; this defers the refresh by one tick at most.
  // NOR WHILE THE WINDOW PICKER IS OPEN, which is the same argument as the
  // palette's and a sharper failure than either: this refresh ends in
  // `renderRoute`, `renderRoute` ends in `setWindowBar`, and `setWindowBar` is
  // the one place the picker is guaranteed to come down. So a reader on a phone
  // who opened the sheet and read down the eleven stops watched it vanish on the
  // minute, mid-choice, with the page behind it unchanged.
  // AND NOTHING WAS ADDED HERE FOR THE READER'S PLACE, deliberately. Everything
  // this rebuild used to cost someone reading the page — the cards they had
  // tapped open, the control they were on, a half-typed calibration — is now
  // CARRIED across it (`carriedOpenCards`, `captureFocus`/`restoreFocus`,
  // `calDraft`) rather than waited out. A guard was the first fix and it was the
  // wrong shape: every guard above clears itself in seconds, while "the reader
  // is mid-interaction" can be held for as long as a form is open — measured at
  // 0 requests in 205s, with nothing on the page to say the dashboard had
  // stopped. A carry cannot starve.
  setInterval(() => {
    if (
      !location.hash && !document.hidden && !isSearchPaletteOpen() && !isSplitDragging() &&
      !isRowResizing() && !isWindowPickerOpen()
    )
      void refreshOverview();
  }, 60_000);

  // The live panel polls six times faster than that, so it gets its own timer —
  // and, unlike the 60s refresh, it is worth nothing at all to a tab nobody is
  // looking at: a backgrounded dashboard would otherwise keep asking "what is
  // running right now" 360 times an hour to paint a page in another workspace.
  // Both timers therefore take the same `document.hidden` guard (the overview's
  // is new here too: its data ages in minutes, and the visibilitychange handler
  // below re-fetches everything the moment the tab comes back, so a hidden tab
  // gains nothing from polling on either cadence).
  setInterval(() => {
    if (!location.hash && !document.hidden) void refreshLive();
  }, LIVE_POLL_MS);

  // CROSSING THE PHONE BREAKPOINT REPAINTS THE LIVE PANEL AND THE HEADER'S
  // WINDOW BAR — the two things on this page whose CONTENT, not just their
  // layout, depends on the width. Since the phone campaign's PR 4 a fan-out
  // defaults closed at <= 560px, and since PR 5 the eleven-stop scale is a chip
  // and a sheet there; both are decided in JS at render time
  // (`renderLivePanel`'s third argument, `renderWindowBar`'s `phoneViewport()`
  // branch). CSS re-lays-out on a rotation by itself; these decisions cannot.
  //
  // ONE LISTENER FOR BOTH, rather than a second one beside it: they answer the
  // same question at the same instant, and two subscriptions to one media query
  // is how the two halves of a rotation end up one frame apart.
  //
  // WHY A LISTENER AND NOT "the next poll". The 10s poll is gated four ways —
  // `location.hash` (the reader is on a drill-down), `document.hidden`, a
  // failed `/api/live` fetch, and the panel not being mounted at all — so
  // "stale until the next poll" is really "stale until the next SUCCESSFUL,
  // UNGATED poll", which on a phone that rotated while reading a session is
  // unbounded. This repaint is not gated on any of them: it repaints what is
  // already on screen from the data already in hand.
  //
  // `repaintLive` RATHER THAN `refreshLive`: nothing about the payload changed,
  // only the width that reads it, so this must not cost a request. It is the
  // same path the `+N more` toggle and the narration switch take.
  //
  // MOUNTED-ONLY, and `repaintLive`'s own `liveNode?.isConnected` check is what
  // enforces it — a rotation on a drill-down route builds a panel nothing is
  // going to insert, and that check is exactly the guard that drops it. Stated
  // here because the guard is one file away from the listener that needs it.
  //
  // `addEventListener` on the MediaQueryList, not `window.onresize`: it fires
  // only on the crossing, which is the only moment the answer changes.
  window.matchMedia(PHONE_MEDIA).addEventListener("change", () => {
    repaintLive();
    // ONLY IF A ROUTE HAS ONE UP: `windowBarMount` is null on the session and
    // pipeline pages, and re-rendering there would put a control for four
    // panels that are not on screen back into their header. Rebuilding it also
    // takes the picker down, which is right — the chip it belongs to has just
    // been replaced, and on the desktop side of the crossing there is no chip.
    if (windowBarMount) setWindowBar(windowBarMount);
  });

  // Coming back to the tab must not show a frozen panel for up to a full poll
  // period — a live dot that is 10s stale reads as fact, and after a long
  // background stretch the whole overview is stale too. Refresh both at once.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || location.hash) return;
    void refreshLive();
    // Same carve-out as the 60s timer, and both halves of it: the live panel's
    // swap is local and harmless, the overview's rebuild is a page nobody is
    // looking at — and it would take an open dialog down with it. Coming BACK to
    // a tab is exactly the moment a phone reader arrives with the sheet still
    // up (rotating, or switching apps mid-choice).
    if (!isSearchPaletteOpen() && !isWindowPickerOpen()) void refreshOverview();
  });
}

// The LIVE panel lives in `liveview.ts` (what it is and why, in its header).
// All that is left here is the poll spacing below and `repaintLive`, which owns
// `liveNode` — the node actually on screen.

/** Poll spacing for /api/live, matching the capture script's own cadence. */
const LIVE_POLL_MS = 10_000;

/**
 * Re-fetch /api/live and swap the panel in place.
 *
 * Deliberately NOT a renderRoute() call: this runs every 10s, and a full
 * re-render would rebuild every chart, collapse open rows and lose scroll
 * position to move one dot. The new node only ever replaces one that is still
 * in the document, so a poll that lands after a navigation paints nothing.
 */
async function refreshLive(): Promise<void> {
  // NOT EVEN FETCHED under a provider whose panel is suppressed (see
  // `livePanelNode`). This runs every ten seconds for as long as the tab is
  // open, and `/api/live` is the dashboard's most expensive poll — a request
  // whose only possible use is to feed a panel that will not be drawn.
  // `loadOverview`'s own `/api/live` is deliberately NOT gated the same way, so
  // that switching back to Claude paints a live panel on the first batch rather
  // than up to ten seconds later.
  if (overviewProvider !== DEFAULT_PROVIDER) return;
  let next: Live;
  try {
    next = await getJSON<Live>("/api/live");
  } catch {
    // Keep the last good panel; the next tick retries in 10s.
    return;
  }
  if (!acceptLive(next)) return; // an even fresher payload is already on screen
  if (location.hash) return; // navigated away while the poll was in flight
  repaintLive();
}

/**
 * The live panel, or NOTHING under a provider the live layer cannot speak for.
 *
 * THE ONE PANEL THE SWITCH REMOVES INSTEAD OF RE-POINTING, and the reason is
 * that there is nothing to re-point it at. Everything on it comes from the
 * heartbeat registry and the hook capture (`/api/live`), both of which are
 * Claude Code's own instrumentation and PROVIDER-BLIND — they do not record a
 * provider because until PR 1 there was only one. Left in place under opencode
 * it would not go empty; it would show CLAUDE sessions, live, on a page whose
 * every other number is about a different corpus. That is the worst of the three
 * possible answers, worse than an empty panel and much worse than none.
 *
 * ABSENT, NOT EMPTY, and the layout already knows how: `.row-top` collapses to
 * one column when the chart is its only child, which is exactly the shape the
 * overview takes when every session has gone stale. So this is the same null the
 * panel already returns on a quiet machine, and no call site learns a new case.
 */
function livePanelNode(): HTMLElement | null {
  if (overviewProvider !== DEFAULT_PROVIDER) return null;
  return renderLivePanel(liveData, limits, phoneViewport());
}

/**
 * Paint the panel from whatever payload is already in hand, keeping the node
 * the poll loop holds.
 *
 * THE ONLY WAY the panel is repainted, and named rather than inlined because it
 * has a second caller now: the `+N more` toggle inside a row (live-nesting PR
 * 2) has to redraw its own block, and the obvious `liveNode.replaceWith(fresh)`
 * is a trap. It detaches the element `liveNode` points at without updating the
 * variable, so `refreshLive`'s `isConnected` branch never fires again — and its
 * fallback refuses to prepend a second panel while one is in the layout. One
 * click on `+N more` would freeze the live panel for the life of the page.
 */
function repaintLive(): void {
  // THE SECOND OF THE TWO CALL SITES, and it must ask the same question the
  // first one does: this is the path a `+N more` click, the narration toggle
  // and every 10s poll take, so a `renderLivePanel(liveData, limits)` here
  // would repaint a phone's panel at the DESKTOP default ten seconds after the
  // route render drew it folded, and the reader would watch every fan-out
  // spring open by itself.
  const panel = livePanelNode();
  if (liveNode?.isConnected) {
    // Since the panel became a scroll container in the top row (the 460px cap
    // in styles.ts), the swap has a scroll position to lose: swapLivePanel ends
    // in replaceWith, and a fresh element starts at scrollTop 0. Ten seconds
    // after scrolling down to the sixth session, the poll would put you back at
    // the first — every ten seconds, for as long as the burst lasted. Carry it
    // across. Zero when the panel is not scrolling (any width below 1100px, or
    // few enough sessions to fit), where assigning it is a no-op.
    const scrolled = liveNode.scrollTop;
    // …BUT NOT THE FOCUS, and that is a decision rather than an omission.
    //
    // `swapLivePanel` already carries it, and it carries it by the only
    // identity this panel's churn cannot invalidate: the row's `data-session`,
    // and the reaper chip's host. The page-wide `captureFocus`/`restoreFocus`
    // pair was added here too, so that the narration toggle — which
    // `swapLivePanel` does not carry — would survive the 10s poll like
    // everything else. It cost three rounds of review and three different
    // wrong-session landings to establish that it cannot be made safe here:
    //
    //   * the panel's controls are LABEL-IDENTICAL across rows (`▸` twisties,
    //     `❯_` attach links, `▾ more`), so the key's label half cannot pick a
    //     row, and its position half cannot either — the rows are re-sorted by
    //     state on every poll (`liveStateRank`, liveview.ts);
    //   * refusing the positional branch is not enough: when the reader's own
    //     session leaves the payload, the last remaining `❯_` is UNIQUE, the
    //     label branch fires, and the keyboard lands on another session's
    //     terminal link. Measured against the real renderer, twice.
    //   * and every guard added for one of those made the other's test pass
    //     for the wrong reason.
    //
    // A control that opens the wrong session is worse than one that loses the
    // focus, so this panel keeps the carry it can prove — the session-keyed one
    // — and the narration toggle keeps the behaviour it has always had. What a
    // fix for THAT needs is an identity for these rows, the way `swapLivePanel`
    // has one; it does not belong in a generic key.
    //
    // Replacing with nothing (every session went stale) removes the panel.
    if (panel) {
      swapLivePanel(liveNode, panel);
      panel.scrollTop = scrolled;
    } else {
      // Last session went stale: the row is about to be one panel wide, so the
      // divider goes with it (`.row-top:has(> :only-child)` would otherwise
      // never see an only child, and the chart would keep its fraction of a row
      // it now has to itself).
      const row = liveNode.closest<HTMLElement>(".row-top");
      liveNode.remove();
      if (row) detachSplitter(row);
    }
    liveNode = panel;
    return;
  }
  // Nothing to replace: either the panel was absent last render (first session
  // to start beating) or the overview isn't on screen. Only the first case is
  // actionable, and only when the overview layout is actually mounted. The
  // querySelector guard is belt to `isConnected`'s braces — a stale `liveNode`
  // must never turn into a SECOND panel prepended above the first.
  //
  // It goes into `.row-top`, NOT the layout: since layout 1D the live panel is
  // the left half of the top row, and prepending to the layout would put the
  // first session of the day in a full-width band ABOVE the row it belongs in —
  // which then stays wrong until the next full render. Falling back to the
  // layout keeps the old behaviour for any route that has no `.row-top`.
  const layout = document.querySelector(".layout");
  const host = layout?.querySelector(".row-top") ?? layout;
  if (panel && layout && host && !layout.querySelector(".live-panel")) {
    host.prepend(panel);
    liveNode = panel;
    // The row just became two panels wide again — restore the stored ratio
    // without waiting for the next full render.
    if (host.classList.contains("row-top")) attachSplitter(host as HTMLElement, ROW_TOP_SPLIT_KEY);
  }
}

async function refreshOverview(): Promise<void> {
  const token = ++overviewReq;
  setRefreshing(true);
  try {
    await loadOverview(token); // no-ops if a window toggle supersedes it first
  } catch (err) {
    // Keep showing the last good data; a transient poll failure shouldn't
    // blank the dashboard. It'll retry on the next tick.
    console.error("overview refresh failed", err);
    // Unless this tick's fallback took that data down: then the route render
    // tries once more, and says so if it fails too.
    if (token === overviewReq && fallbackNotice?.isConnected) void renderRoute();
    return;
  } finally {
    setRefreshing(false);
  }
  void renderRoute();
}

// --- the browser entry -------------------------------------------------------
//
// The bundle is loaded by one `<script type="module">` at the END of the shell's
// body (INDEX_HTML in server.ts), so on the real page the five shell nodes exist
// by the time this line runs and the dashboard boots exactly as it did when this
// was fifty lines of module-scope statements.
//
// The GUARD is `#app`, the shell's own root: a test process importing this
// module has a document that does not contain it (happy-dom starts empty), so
// the import is inert — nothing paints, no timer is installed — and the test
// builds its own shell and calls `mount()` when it is ready. `typeof document`
// first, because a plain `bun test` file that never registered a DOM has no
// `document` binding at all and the reference alone would throw.
//
// AND IT SAYS SO WHEN IT DOESN'T BOOT. A guard is exactly the wrong shape for a
// shell that has lost its `#app`: the old module-scope `getElementById("app")!`
// at least failed loudly (the first `app.replaceChildren` threw a TypeError into
// the console), while a bare `if` turns the same breakage into a blank page with
// a spotless console — the hardest kind of bug to be handed. In a browser there
// is a document and no `#app` only if the shell is broken, so that case gets a
// warning; the no-`document` case is the ordinary non-browser import and is
// silent by design.
if (typeof document !== "undefined") {
  if (document.getElementById("app")) mount();
  else
    console.warn(
      "agent-usage: no #app element in the document — the dashboard did not " +
        "boot. Expected only when this module is imported outside the browser " +
        "shell (a test); on the page it means the shell HTML is broken.",
    );
}
