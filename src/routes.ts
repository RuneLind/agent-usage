// The dashboard's routes, as a TABLE rather than a 1500-line if-chain.
//
// What this file replaces was a single `handle(req)` closure inside
// `startServer`: thirty `if (path === "…")` blocks in a row, each one reaching
// into whichever of `startServer`'s ~25 locals it happened to need. That shape
// had three costs worth naming, because they are what the table buys back:
//
//   * WHAT A ROUTE DEPENDS ON WAS INVISIBLE. Closure capture is silent, so the
//     only way to learn that `/api/live` needs the reaper reports was to read
//     it. `ServerContext` below is that list, written down once and checked by
//     the compiler.
//   * A WRONG METHOD ON A KNOWN PATH ANSWERED 404. The method test rode along
//     in the `if` condition (`path === "/api/live" && req.method === "GET"`),
//     so a POST to it fell through the whole chain to the not-found line at the
//     bottom — telling a client the route does not exist when what is wrong is
//     the verb. Methods are keys here, and the dispatcher answers 405 with an
//     `Allow` header.
//   * THE CHAIN WAS ORDER-SENSITIVE AND LINEAR. Thirty string compares per
//     request, and two routes could silently shadow each other.
//
// The table is a `Map`, deliberately, and not an object literal: the key is a
// path off the wire, and `routes["constructor"]` on a plain object is a
// function rather than `undefined`. `/api/proto/…` 404ing is a tested contract.

import { lstatSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { readCodexUsage } from "./codex-usage";
import { desktopUsage } from "./desktop";
import { DESKTOP_HTML } from "./desktop-page";
import {
  AgentProseReader,
  agentProseKey,
  type LiveSentence,
  MAX_AGENTS_PER_POLL,
  sanitizeProse,
  SENTENCE_MAX_CHARS,
} from "./agent-prose";
import { hostAllowed, originAllowed } from "./hostcheck";
import { clampInt, json, positiveIntParam, readBoundedJson } from "./http";
import { promptTokens } from "./prompt-tokens";
import {
  buildLimits,
  FABLE_MODEL_LIKE,
  fableWindowFor,
  limitsGauges,
  resolveWindow,
  SEVEN_DAY_SECONDS,
  sessionBurnPerHour,
  weeklyWindowFor,
} from "./limits";
import {
  AGENT_EFFORT_BUDGET,
  AGENT_EFFORT_RAW_CEILING,
  bucketPromptCosts,
  type CollectedEfforts,
  collectAgentDescriptions,
  collectAgentDetail,
  collectAgentPromptPreviews,
  collectAgentSteps,
  collectMainLoopFeed,
  collectSessionEfforts,
  collectSessionHandoff,
  collectSessionPrompts,
  collectSessionTools,
  effortReadComplete,
  findSessionTranscript,
  headScan,
  MAIN_LOOP_AGENT,
  type MainLoopFeed,
  mapPool,
  PREVIEW_CONCURRENCY,
} from "./transcripts";
import {
  opencodeHandoff,
  opencodeMainFeed,
  opencodePrompts,
  opencodeToolCounts,
  type OpencodeSessionRead,
  readOpencodeHandoffParts,
  readOpencodeSessionParts,
} from "./opencode-drilldown";
import { OPENCODE_PROVIDER } from "./opencode-ingest";
import type { OpencodeReportedReading } from "./config";
import { buildOpencodeBudget } from "./opencode-budget";
import type {
  LiveAgent,
  MetricsRow,
  SessionFacts,
  SessionMergeRow,
  SqliteStore,
} from "./store";
import { SESSIONS_LIMIT_MAX, UNATTRIBUTED_PARENT, liveSessionTitle, type FolderNameTest } from "./store";
import {
  corpusOf,
  DEFAULT_PROVIDER,
  hasClaudeQuota,
  isProvider,
  PROVIDER_ERROR,
  type Provider,
} from "./providers";
import type { RootConfig } from "./scan";
import { jiraKeyPrefixesInUse } from "./session-files";
import { monthStartStr, todayStr, weekStartStr } from "./format";
import {
  type AgentTypeRecord,
  firstUserTitleFromEntry,
  parseEntry,
} from "./parse";
import { bestSnapshotFor, bestSnapshots, readSnapshotsFrom } from "./ratelimits";
import { renderMetrics, type OpsMetricsInput } from "./metrics";
import type { BuildInfo } from "./buildinfo";
import {
  ATTENTION_MAX_BYTES,
  ATTENTION_MIN_INTERVAL_MS,
  ATTENTION_TIMER_TYPE,
  HEARTBEAT_MAX_BYTES,
  type HeartbeatRecord,
  type HeartbeatStore,
  HOST_RE,
  type HostResolver,
  parseAttention,
  parseHeartbeat,
} from "./heartbeat";
import {
  EVENT_MAX_BYTES,
  EVENT_SHED_EXEMPT,
  HEADLESS_ENTRYPOINT,
  type HookEvent,
  isInternalSubagentStop,
  parseHookEvent,
  REAPER_EVENT,
  type TokenBucket,
} from "./events";
import type { ReaperReports } from "./reaper";
import type { LivePlanIndex } from "./planlive";
import { campaignCardData, type LivePlanStrip } from "./plans";
import {
  canonicalRepoUrls,
  filterPlansSince,
  OWNER_REPO_RE,
  PLANS_DEFAULT_DAYS,
  PLANS_MAX_DAYS,
  type PlanRollupIndex,
} from "./planrollup";
import {
  agentLiveState,
  agentToolsSinceAnchor,
  agentWindowMs,
  applyHookEvent,
  hasFinishedHint,
  type HostSignalLag,
  isFoldedIdle,
  isGone,
  lastActiveAtMs,
  liveAgentTools,
  liveAgentToolCounts,
  liveState,
  type LiveSessionState,
  subagentFinish,
  toldIdleAuthoritative,
  toldWorkingCorroborated,
  toolsSinceAnchor,
  toolsThisTurn as toolsThisTurnCount,
} from "./livestate";
import {
  ACTIVITY_GAP_MS,
  activitySpans,
  type ActivityRow,
  concurrencyBuckets,
} from "./concurrency";
import {
  type CalibrationHistory,
  findWeek,
  loadCalibrationHistory,
  MIN_SINGLE_POINT_FIT_PCT,
  recordCalibrationPoint,
  saveCalibrationHistory,
} from "./calibrate";
import { interpolateGaugePct, type WeeklyGaugeRecord } from "./weeklygauge";
import {
  detectCounterReset,
  latestDeclaredReset,
  loadWeeklyResetHistory,
  saveWeeklyResetHistory,
} from "./weeklyreset";
import { MERGE_CONFIRM_STALE_CAVEAT, mergeCoordinateResolver } from "./merge-confirm";
import { isConfirmExportFileName } from "./confirm-export";
import {
  buildPipelineLedger,
  markersVersionCaveat,
  parsePipelineSince,
  parsePipelineUntil,
  type LedgerExportedMerge,
  type LedgerPrNodeId,
  type PrHeadRef,
  type PipelineMerge,
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
  PIPELINE_DEFAULT_DAYS,
  PIPELINE_MAX_DAYS,
  PIPELINE_PRECISION_BAR_MET,
  PIPELINE_RULES_STANDARDIZED,
  PIPELINE_RULES_STANDARDIZED_DATE,
  repoAliasMap,
} from "./pipeline-ledger";
import {
  capQuery,
  emptySearchResult,
  isSearchKind,
  isSearchSort,
  parseSearchBound,
  SEARCH_DEFAULT_SESSION_LIMIT,
  SEARCH_KINDS,
  SEARCH_MAX_SESSION_LIMIT,
  SEARCH_MIN_QUERY_CHARS,
  SEARCH_SORTS,
  type SearchIndex,
} from "./search";

/**
 * TTL for the cached `/metrics` row totals. Rendering is a full-table
 * `GROUP BY` with no time bound, so a scrape that re-aggregates on every hit
 * pays it for counters that move once a tick.
 *
 * JUST UNDER TWO SCRAPE INTERVALS, not one. Prometheus scrapes every 60 s, so
 * a 60 s TTL had expired by nearly every scrape and the cache saved almost
 * nothing; at 115 s every other scrape is a hit, and the 5 s margin under 120
 * keeps scrape jitter from stretching one build across three scrapes. The
 * counters and the transport-freshness gauge (the other reading on this TTL)
 * read up to 115 s old; the tick, ingest and rate-limit gauges are built per
 * scrape and are not affected.
 */
const METRICS_CACHE_MS = 115_000;
/**
 * TTL for the cached all-time FOLDS behind the overview's slow routes, on the
 * same reasoning as `METRICS_CACHE_MS` above but NOT the same number: these are
 * whole-corpus `GROUP BY`s with no time bound, and the ingest they can move
 * with ticks once a minute in production. The metrics TTL is sized to the
 * scrape interval; this one is sized to the tick, since a reader reloading the
 * overview should not wait two ticks for a row.
 *
 * WHAT IT COSTS, said out loud: worst-case staleness roughly DOUBLES. A row
 * ingested just after a fold was built is invisible for up to the tick (60 s)
 * plus this TTL (60 s) instead of just the tick. The overview is a history
 * dashboard whose smallest displayed unit is a day, and the live panel — the one
 * surface where a minute matters — is not cached at all.
 *
 * NO INVALIDATION, deliberately. A tick-keyed invalidation seam would make every
 * cached route depend on ingest's write bookkeeping being right, which is a
 * second thing to get wrong for an answer that is a day-grained rollup. What
 * makes a bare TTL safe here is the BASE it is measured against: `foldClock` is
 * monotonic (`performance.now()`), so an entry cannot be wedged by the wall
 * clock stepping backwards — with `Date.now()`, `now - at < FOLD_CACHE_MS` is
 * trivially true for a negative difference and every entry would be served
 * forever after an NTP step back.
 */
const FOLD_CACHE_MS = 60_000;
/**
 * Distinct fold keys kept at once.
 *
 * `/api/sessions` and `/api/models` key on the caller's `project`, which is not
 * a closed vocabulary: without a bound, an unauthenticated local ingress could
 * grow this map for the life of the process. That is a RULE this repo applies
 * wherever a per-request map is fed by that ingress — `saidMemo` obeys it by
 * pruning against the live heartbeat set, this map by capping, and the two
 * mechanisms are different because the sets they bound are.
 *
 * The dashboard uses six keys (five routes, two tag kinds); a project page adds
 * one per project visited. Sixty-four is room for every page anyone opens in a
 * TTL and a bound either way.
 *
 * A BOUND ON KEYS IS NOT A BOUND ON BYTES, which is why `?limit=` is clamped at
 * the ingress (`/api/sessions`, `clampInt(..., 1, 1000)`) rather than keyed
 * verbatim: one key holding a fold of every session is a megabyte-scale entry,
 * and 64 of those were measured at 1,908 MB of RSS before the clamp.
 *
 * EXPORTED so the test can drive the eviction rather than assert the number: a
 * bound nothing evicts against is a comment, and this one is here because an
 * unbounded per-request map is a shape this repo has shipped before.
 */
export const FOLD_CACHE_MAX = 64;
/**
 * The fold cache's clock, in milliseconds since an arbitrary origin.
 *
 * MONOTONIC BY CONSTRUCTION — see `FOLD_CACHE_MS`. `performance.now()` counts
 * forward from process start and is not moved by NTP, a daylight-saving step or
 * a hand-set clock, none of which a TTL comparison survives.
 *
 * INJECTABLE because the expiry is otherwise unpinnable: a test cannot wait 60
 * seconds, so without a seam the whole TTL branch is dead weight the suite can
 * neither exercise nor mutate. Setting `FOLD_CACHE_MS` to infinity passed every
 * test in the repo before this existed.
 */
let foldClock: () => number = () => performance.now();
/**
 * Replace the fold cache's clock for one test, or restore the real one with
 * `null`. TESTS ONLY — process-global, so a test that sets it must restore it.
 */
export function setFoldClockForTest(clock: (() => number) | null): void {
  foldClock = clock ?? (() => performance.now());
}
/**
 * Body cap for `POST /api/limits/calibrate`. The body is `{"pct": 12.3}` — a
 * kilobyte is three orders of magnitude of slack, and the point of the cap is
 * that the route no longer buffers an arbitrary declared length before looking
 * at it. Local-GUI-only, unlike the live ingresses, but the same door.
 */
const CALIBRATE_MAX_BYTES = 1024;

/**
 * An ISO 8601 instant WITH a zone designator, as epoch seconds; null for
 * anything else. `Date.parse` accepts a zone-less string and reads it as local
 * time, which silently moves an instant by the host's offset; every reset
 * instant the route accepts — from a client body or from the gauge record —
 * goes through this and nothing else.
 */
export function parseZonedInstant(raw: unknown): number | null {
  if (typeof raw !== "string" || !/(Z|[+-]\d\d:?\d\d)$/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms / 1000 : null;
}
/**
 * Cap for `said.text` on `/api/live` — the main loop's own last line, which
 * replaces the tool tail as that row's narration.
 *
 * DEFINED IN `agent-prose.ts` SINCE THE PER-AGENT SENTENCE ARRIVED, and only
 * aliased here. The reasoning behind the number is unchanged and lives there;
 * what changed is that there are now two producers of a live sentence — the
 * loop's, from `message_text`, and each subagent's, from a tail read — and they
 * sit in the same column, one indented under the other. Two constants would be
 * two caps, and the day they diverged the panel would cut one row's prose at a
 * different width than the row below it for no reason a reader could see.
 *
 * STILL SHARED, AND NO LONGER 240 — it is `SENTENCE_MAX_CHARS`, which
 * live-uniform PR 4 raised to **1000** when the renderer landed. The value lives
 * in `agent-prose.ts` and this alias exists only so the two producers cannot
 * drift; reading a number out of it here is what made this comment wrong once,
 * so it names the constant instead.
 *
 * THE SHARING IS THE PART THAT SURVIVES ITS ORIGINAL ARGUMENT. The two corpora
 * were re-measured for the prose payload and disagree about how much prose there
 * is (an agent's newest line was over 240 chars 99.6% of the time against the
 * loop's 89.0%, and five times longer at the median) while agreeing about
 * everything the cap governs — the number of LINES inside the cut was 8 at the
 * 90th percentile for both. What differs is the tail the cap is cutting off;
 * what is shared is the column it is cut to fit. One cap.
 */
const SAID_MAX_CHARS = SENTENCE_MAX_CHARS;
/**
 * Server-chosen bucket size (minutes) for a RESOLVED window span, so each
 * window toggle lands on a readable column count: ≤1h → 2-min buckets (31
 * cols), ≤3h → 5-min (37), ≤6h → 10-min (37), ≤12h → 15-min (49), ≤24h → 30-min
 * (49), ≤7d → 1h (169 for a full week; a young weekly window simply has fewer
 * columns), ≤6m (30d/3m/6m) → 1-day (up to 181 cols), otherwise (1y) → 1-week
 * (≈53 cols).
 *
 * Those counts are span/bucket PLUS ONE: the dense grid is inclusive at both
 * ends (`floor(now / b) − floor(start / b) + 1`, `store.recentByModelBuckets`),
 * so a full week at 60-min buckets is 168 intervals and 169 columns.
 *
 * Shared by `/api/recent-series` and `/api/concurrency` so the two charts under
 * the same window toggle have columns that line up instant for instant — their
 * grids also share one floor origin (`floor(t / bucket)`), so column i of one is
 * column i of the other.
 *
 * `/api/recent-series` also takes an opt-in `bucket=` OVERRIDE (see the route),
 * which is why this ladder is what the two overview charts get and not
 * necessarily what every caller gets. The invariant above is unaffected: the
 * caller that overrides is the weekly gauge's own chart, which is pinned to the
 * reset window and was never one of the pair.
 */
export function seriesBucketMinutes(windowMinutes: number): number {
  return windowMinutes <= 60
    ? 2
    : windowMinutes <= 180
    ? 5
    : windowMinutes <= 360
    ? 10
    : windowMinutes <= 720
    ? 15
    : windowMinutes <= 1440
    ? 30
    : windowMinutes <= 10080
    ? 60
    : windowMinutes <= 259_200
    ? 1440
    : 10080;
}

/**
 * Bounds on `/api/recent-series?bucket=` — the opt-in override of the ladder
 * above. BOTH are load-bearing, and neither alone is enough.
 *
 * The grid this feeds is DENSE (`store.recentByModelBuckets`: idle slots are
 * emitted, not skipped), so the column count is materialised and serialised
 * whatever the data looks like. A whitelist of bucket VALUES would still admit
 * `?window=525600&bucket=2` — 262,800 empty columns off one unauthenticated
 * request. So the span is capped first (the override is
 * only ever needed for the reset-window charts, all of which are ≤7 d), and the
 * resulting COLUMN COUNT is capped after that — the quantity that actually
 * costs memory and bytes. 1000 leaves comfortable room above the widest real
 * ask (a 7-day window at 60-min buckets is 169 columns / 38 KB measured) and
 * bounds the worst ACCEPTED request — a full 7 days at `bucket=11`, since
 * `bucket=10` comes to 1009 columns and is refused — at 918 columns / 146 KB,
 * measured against the production DB (330k rows). Nearly 4× the real ask's
 * bytes, which is the price of a single bound no caller has to think about.
 */
const SERIES_BUCKET_MAX_SPAN_MINUTES = 10080; // 7 days
const SERIES_MAX_COLUMNS = 1000;

// --- the provenance routes' caps, at module scope so a test names the constant
// rather than restating the number (`test/session-files.test.ts`).

/** Rows one `?root=` page may return before the caller must paginate. */
export const FILES_ROOT_LIMIT = 2_000;
/** Rows a single `?path=` may return — a page with more than this has a bug behind it. */
export const FILES_PATH_LIMIT = 500;
/**
 * Pages one `?root=&summary=1` answer may return.
 *
 * ITS OWN CONSTANT, and a much larger one, because the grouped read has no
 * `offset` to page with: `FILES_ROOT_LIMIT` bounds a page of a paginated row
 * list, where this bounds the WHOLE answer. The largest wiki on this account
 * holds 1,323 pages (the jarvis knowledge wiki; mimir is 817 — both measured
 * on disk 2026-09-22), so a real corpus never reaches this — and a root like
 * `/Users/rune` reports `truncated` rather than answering with a silently
 * clipped list.
 */
export const FILES_SUMMARY_LIMIT = 5_000;
/**
 * `bulk=`'s default — the pages-per-session count at which a session's touches
 * stop being authorship and become a sweep.
 *
 * MEASURED: the pages-per-session distribution has a clean gap on both authored
 * wikis (mimir's 467 writing sessions run a median of 2 and a p90 of 4, with 8
 * over 10; meadow-kode-wiki's 173 run 3 and 5, with 8 over). It is a query
 * parameter so a caller can tune it without an upstream release.
 */
export const FILES_SUMMARY_BULK = 10;
/** Sessions one `?root=&sessions=1` answer may return (newest `last` first). */
export const FILES_SESSIONS_LIMIT = 200;
/** Files per session in a `?sessions=1` answer (most edits first). */
export const FILES_SESSIONS_FILE_LIMIT = 200;
/** The widest `until - since` a `?sessions=1` read may span: 31 days. */
export const FILES_SESSIONS_WINDOW_MS = 31 * 86_400_000;
/**
 * Sessions one `/api/jira` answer may name.
 *
 * ITS OWN CONSTANT, not `FILES_ROOT_LIMIT`, although the numbers agree today.
 * This one bounds an ACCOUNTING total: past it, `totalCost` is the cost of the
 * 2,000 sessions that fit, and the two caps moving independently is exactly
 * what a shared constant would hide.
 */
export const JIRA_SESSIONS_LIMIT = 2_000;
/** Ids one `/api/sessions-by-id` or `/api/merges` call may name. */
export const SESSION_IDS_MAX = 200;
/**
 * Keys one `/api/jira/keys` call may name.
 *
 * ITS OWN CONSTANT, not `SESSION_IDS_MAX`, although the numbers agree today:
 * that one bounds a list of ids, this one bounds how many `JIRA_SESSIONS_LIMIT`
 * windows one request folds. The caller is a wiki's key board (a real wiki
 * holds ~90 keys), and 200 keys of ~13 characters stay far under the 16 KiB
 * header block `idList` describes.
 */
export const JIRA_KEYS_MAX = 200;
/**
 * Session ids per `sessionFacts` and `jiraKeysNamed` call inside `/api/jira/keys`.
 *
 * The bound is SQLite's host-parameter limit: measured on bun 1.3.10 (SQLite
 * 3.51.0), an `IN` of 65,535 parameters runs and 65,536 fails. The batch's
 * union of session ids reaches `JIRA_KEYS_MAX × JIRA_SESSIONS_LIMIT` = 400,000
 * in the worst case, so one `IN` cannot carry it. `JIRA_SESSIONS_LIMIT` per
 * call is what `/api/jira` already sends in one `IN`, so a batch whose union
 * fits one key's cap reads its facts in one call; the worst case is 200.
 */
export const JIRA_FACTS_CHUNK = JIRA_SESSIONS_LIMIT;

/**
 * THE OVERVIEW SWITCH'S `?provider=`, parsed once for the eleven routes it
 * re-points.
 *
 * Three answers, and the middle one is the whole reason this is a function
 * rather than `q.get("provider") ?? DEFAULT_PROVIDER`:
 *
 *   * ABSENT — the Claude default, which is what keeps every saved URL, every
 *     Grafana panel and every `curl` in the docs answering exactly what it did
 *     before the switch existed. The client always sends the param explicitly,
 *     so nothing on the dashboard depends on this branch; the compatibility does.
 *   * PRESENT AND UNKNOWN — `null`, which every caller turns into a 400. A
 *     PRESENT-BUT-EMPTY `provider=` is unknown too, on the precedent
 *     `/api/recent-series` sets for its `bucket=`: this is an explicit param on
 *     an unauthenticated endpoint, so explicit garbage is refused rather than
 *     quietly defaulted to a corpus nobody asked for. Refusing also keeps the
 *     column from becoming a probe — a free-text `provider` bound into eleven
 *     predicates would answer "does the database hold rows tagged X" for any X.
 *   * PRESENT AND KNOWN — that provider.
 */
function providerParam(q: URLSearchParams): Provider | null {
  const raw = q.get("provider");
  if (raw === null) return DEFAULT_PROVIDER;
  return isProvider(raw) ? raw : null;
}

/** Serialize a Map<string, number> as [{ model, tokens }] for JSON. */
function unknownBucket(m: Map<string, number>): { model: string; tokens: number }[] {
  return [...m.entries()]
    .map(([model, tokens]) => ({ model, tokens }))
    .sort((a, b) => b.tokens - a.tokens);
}
/**
 * Newest file mtime (ms) anywhere under `dir`, or null when the tree holds no
 * readable file. The transport-freshness probe behind
 * `claudeusage_remote_transport_timestamp_seconds`.
 *
 * WHY THE WHOLE TREE and not something cheaper. Both transports are `rsync -a`,
 * which PRESERVES SOURCE MTIMES, so a landed file's mtime is when the source
 * machine wrote it — exactly the number worth alerting on. Directory mtimes are
 * not a shortcut: rsync restores those from the source too, and appending to an
 * existing transcript changes neither the source dir's mtime nor the dest's. And
 * the push job deliberately makes NO network call when nothing changed (see the
 * stamp guard in the push plist), so there is no "job ran" artifact on this side
 * to read instead — data freshness is the only honest signal available here.
 *
 * Iterative rather than recursive: a synced tree is a few levels deep with tens
 * of thousands of files, and a symlink loop must not be able to blow the stack.
 * Unreadable entries are skipped, never thrown: a scrape must not fail because
 * one file lost its permissions mid-walk.
 *
 * `lstat`, NOT `stat` — the walk must not follow symlinks. `isDirectory()` on a
 * Dirent already declines to descend into a linked directory, but `statSync` on
 * the leaf would still resolve the link and report its TARGET's mtime, so one
 * symlink pointing anywhere outside the synced tree makes an unrelated file's
 * mtime read as transport freshness. Reproduced: a tree whose only real file is
 * from 2020, plus a link to a 2026 file elsewhere, reported 2026.
 *
 * MINUS THE CONFIRM EXPORT (`isConfirmExportFileName`): the laptop rewrites
 * that file every 10 minutes whether or not it has any session, so counting it
 * would read an idle laptop as "transport fresh" and turn the documented
 * "transport fresh + messages stale = ingest stuck" diagnosis into a false one.
 *
 * CLAMPED TO NOW, because the value feeds `time() - metric` alerting and a
 * timestamp in the future makes that expression negative — permanently below
 * any threshold, so the alert is not merely wrong but disarmed, and stays
 * disarmed until someone deletes the file. One file with a bad mtime is enough:
 * rsync -a preserves source mtimes, so a clock-skewed source machine (or a
 * `touch -t 2029…`) exports its skew straight into this gauge. Clamping loses
 * nothing real — "newer than now" is not a freshness reading, it is a broken
 * clock, and reporting it as "fresh right now" is the safe reading of it.
 */
export function newestFileMtimeMs(dir: string): number | null {
  let newest: number | null = null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      // `isDirectory()` on a Dirent does NOT follow symlinks, so a link back up
      // the tree is treated as a leaf and lstat'ed, not descended into.
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (isConfirmExportFileName(e.name)) continue;
      try {
        const m = lstatSync(p).mtimeMs;
        if (newest === null || m > newest) newest = m;
      } catch {
        // Vanished between readdir and lstat (rsync --delete), or unreadable.
      }
    }
  }
  return newest === null ? null : Math.min(newest, Date.now());
}

/**
 * EVERYTHING A ROUTE IS ALLOWED TO REACH — the explicit replacement for what
 * `handle`'s closure used to capture implicitly.
 *
 * Assembled once by `startServer` and handed to `makeRoutes` once. Two kinds of
 * member, and the distinction is the point:
 *
 *   * DATA and CONFIGURATION (`store`, `rateLimitsDirs`, the Fable calibration
 *     knobs) — read-only from a route's point of view.
 *   * BEHAVIOUR the server owns and a route only triggers (`applyDerived`,
 *     `applyReap`, `queueAgentFinish`). These stay functions rather than being
 *     inlined here because each one is a rule about the LIVE layer that must be
 *     spelled once and shared with the in-process reaper sweep, which is not a
 *     route at all.
 *
 * What is deliberately NOT here: the two `/metrics` caches and the lazily-built
 * browser bundle. They are per-server mutable state that nothing outside the
 * routes reads, so they live inside `makeRoutes` where their lifetime is the
 * table's.
 *
 * THE RULE FOR ADDING A MEMBER: `makeRoutes` destructures this object ONCE, at
 * table-build time, so every handler closes over the VALUE a member had then.
 * That is safe today only because every member whose contents change later is
 * an object or a function — `ingestStats` is mutated in place, `calibration` is
 * called per hit. A member that must be reassignable after the table is built
 * has to enter as an object or a function too; a bare scalar reassigned on the
 * context would silently never be seen by a route. The scalars below are
 * therefore `readonly`, so that mistake is a compile error rather than a stale
 * read.
 */
export interface ServerContext {
  store: SqliteStore;
  /** See `StartServerOptions.sourceBase` — the base a relative source key resolves against. */
  readonly sourceBase?: string;
  /** See `StartServerOptions.mainLoopByteBudget` — test-only, `MAIN_LOOP_BYTE_BUDGET` otherwise. */
  readonly mainLoopByteBudget?: number;
  /** See `StartServerOptions.opencodePartByteBudget` — test-only. */
  readonly opencodePartByteBudget?: number;
  /** Snapshot dirs folded into the per-window selection pool (local + synced remotes). */
  rateLimitsDirs: string[];
  /** The work subscription's own pool. Never merged with the one above. */
  workRateLimitsDirs: string[];
  /** Local Codex rollout root; null/undefined keeps the optional card absent. */
  readonly codexSessionsDir?: string | null;
  /**
   * `config.opencodeDb` — the local opencode database, or null/absent where the
   * feature is off (the NORMAL state: the mini has no opencode database).
   *
   * The drill-down's SECOND transcript source. The session routes read it only
   * for a session whose rows are all opencode's, so a host without it serves
   * exactly the envelopes it served before this field existed.
   */
  readonly opencodeDbPath?: string | null;
  /**
   * Providers `/api/summary`'s `providersPresent` leaves out
   * (`SyncConfig.hiddenProviders`). Presentation only: every `?provider=` read
   * still answers.
   */
  readonly hiddenProviders?: readonly string[];
  /**
   * The opencode monthly allowance the budget gauge divides by, in list-price
   * dollars (`SyncConfig.opencodeMonthlyBudgetUSD`). Absent on every host but
   * the one running opencode, where `buildOpencodeBudget` returns null and
   * `/api/limits` carries no `opencodeBudget` block.
   */
  readonly opencodeMonthlyBudgetUSD?: number;
  /** The seat's own spend readings (`SyncConfig.opencodeReportedUSD`). */
  readonly opencodeReportedUSD?: Record<string, OpencodeReportedReading>;
  readonly fableWeeklyBudgetUSD?: number;
  readonly fableWeeklyOffsetUSD?: number;
  /**
   * The weekly window-start clamp: the config's `weeklyWindowStartISO` or a
   * reset declared from the GUI, whichever is later (`effectiveWindowStartISO`).
   * A thunk, like `calibration`, so a declaration lands without a restart.
   */
  readonly weeklyWindowStart: () => string | undefined;
  /** Where declared resets persist (`weeklyreset.ts`); absent in most tests. */
  readonly weeklyResetPath?: string;
  /** Where declared FABLE-ONLY resets persist (`fableWindowFor`); absent in most tests. */
  readonly fableResetPath?: string;
  readonly calibrationPath?: string;
  /** The calibration history, re-read per hit so an rsynced copy lands without a restart. */
  calibration: () => CalibrationHistory | null;
  /**
   * The seven-day gauge's tick record, or null where it is not configured
   * (tests) — the source of `usedPercentageFine`. A value, not a thunk like
   * `calibration`: `sampleWeeklyGauge` mutates this very object in place on the
   * tick that writes, so the reference never goes stale and there is nothing to
   * re-read.
   */
  readonly weeklyGauge: WeeklyGaugeRecord | null;
  /** The work subscription's record, on the same terms. */
  readonly workWeeklyGauge: WeeklyGaugeRecord | null;
  heartbeats: HeartbeatStore;
  hostResolver: HostResolver;
  reaperReports: ReaperReports;
  eventBucket: TokenBucket;
  /** Host label → that machine's ttyd base URL (`config.liveAttach`). */
  attachBases: Map<string, string>;
  /**
   * `config.repoPaths` — the shipping-pipeline ledger's repo-key aliases. One
   * real merge is recorded under a GitHub coordinate in one Bash block and under
   * a checkout path in another, and without this the ledger reports two.
   */
  readonly repoPaths?: Record<string, string>;
  /**
   * `config.repoUrls` — repo key → `owner/repo`. The plan surfaces link through
   * it alone (`planPrUrl`). `GET /api/merges` resolves links server-side through
   * a merges-only map that starts from it (`mergeCoordinates`), rather than
   * handing the raw map to a caller who would have to re-implement the
   * canonicalization (`stripWorktree`, then the `repoPaths` alias map) and would
   * get it subtly wrong. A coordinate is never guessed from a checkout's name.
   */
  readonly repoUrls?: Record<string, string>;
  /**
   * `config.ghConfirmOwners`: owners whose `repoPaths` slugs `/api/merges` may
   * link with no confirm export vouching for them (`mergeCoordinates`).
   */
  readonly ghConfirmOwners?: string[];
  /**
   * The pushed confirm exports, parsed once per file change
   * (`cachedConfirmExports`) — one small JSON file per remote: the merges by their user (`exportedMergesByUser`, R13-3)
   * for its `landed-unledgered` rows, and every exported PR's head ref
   * (`indexHeadRefs`) for branch-target review credit. Absent: neither.
   */
  readonly pipelineExports?: () => {
    exportedMerges: LedgerExportedMerge[];
    headRefs: PrHeadRef[];
    prNodeIds?: LedgerPrNodeId[];
    /** Every export's `owners` and `user`, lower-cased — see `mergeCoordinates`. */
    owners?: string[];
  };
  /**
   * The warm plan index (`config.planDir`), refreshed on the ingest tick and
   * read once per live session. Always present as an OBJECT — a server with no
   * `planDir` gets an inert one whose every lookup is null — so no route has to
   * branch on the feature being configured.
   */
  readonly planIndex: LivePlanIndex;
  /**
   * The warm plan ROLLUP (`GET /api/plans`), rebuilt on the ingest tick off the
   * same attribution `planIndex` holds. Always present as an OBJECT — an
   * unconfigured host gets one whose payload says `configured: false` — so the
   * route has no branch for the feature being off.
   */
  readonly planRollup: PlanRollupIndex;
  applyDerived: (
    rec: HeartbeatRecord,
    next: LiveSessionState,
    nowMs: number,
    known?: { project: string | null; isFolderName?: FolderNameTest },
  ) => LiveSessionState;
  applyReap: (
    rec: HeartbeatRecord,
    ev: HookEvent,
    nowMs: number,
  ) => { outcome: string; transition?: string };
  queueAgentFinish: (rec: AgentTypeRecord) => void;
  /** The reaper fields for one host group, all null until a pass reports in. */
  reaperFields: (hostLabel: string, nowMs: number) => Record<string, unknown>;
  /** Lag allowance for a host the roots don't name — see the `/api/live` note. */
  lagFor: (host: string) => HostSignalLag;
  /** The ingest loop's own health, written by the tick and read by `/metrics`. */
  ingestStats: {
    lastSuccessMs: number | null;
    lastDurationMs: number | null;
    errors: number;
  };
  /**
   * The WHOLE tick's wall clock and its stage breakdown, written by the same
   * tick and read by `/metrics` — see `startServer`, where the two are defined
   * and the `boot`/`steady` split is argued.
   */
  tickStats: {
    bootMs: number | null;
    steadyMs: number | null;
    /**
     * `plansMs` is null on a tick the `plansEveryNTicks` cadence skipped, one the
     * overrun backoff shed, or one that threw out of the body — no reading, not 0.
     */
    stages: {
      prepassMs: number;
      scanMs: number;
      warmMs: number;
      plansMs: number | null;
    };
    /**
     * The overrun backoff's state in real ticks, mirrored at both ends of a
     * tick through `PlanCadence` (which sits in front of `PlanShedBackoff`).
     * A ROUTE-CONTEXT ADDITION read by two surfaces, not one: `/metrics`
     * publishes `plansTotal` as `claudeusage_tick_stage_shed_total`, and
     * `/api/plans` renders the other three so the plan page can say its rollup is
     * stale ON PURPOSE rather than looking like a dead loop.
     */
    shed: {
      /** Plan stages skipped since the process started — monotonic. */
      plansTotal: number;
      /** Ticks since the last refresh; 0 when the last tick carried one. */
      skippedSinceRefresh: number;
      /** Ticks until the tick that runs the next refresh — 1 means "the next tick". */
      nextRefreshInTicks: number;
      /**
       * A shed run is in progress. NOT `skippedSinceRefresh > 0`: the decision
       * is taken at the bottom of a tick and the first skip happens at the top
       * of the next one, so the count is still 0 for a whole interval after the
       * loop has committed to shedding. See `PlanShedBackoff.shedding`.
       */
      shedding: boolean;
    };
  };
  /** Every REMOTE ingest root, `accountRoots` included, for the transport-freshness gauges. */
  transportRoots: RootConfig[];
  /**
   * Read-only handle on the search index, or null when the server could not
   * open one (see `startServer`). Null makes `/api/search` a 503 rather than
   * taking the whole dashboard down over a feature nothing else depends on.
   */
  readonly searchIndex: SearchIndex | null;
  /** The single self-contained page, served at `/` and `/index.html`. */
  readonly indexHtml: string;
  /** The commit read at boot, or null when none was passed (tests). */
  readonly build: BuildInfo | null;
  /** When `serve` began booting (else when `startServer` ran), for `/api/version` and the start-time gauge. */
  readonly startedAtMs: number;
}

/**
 * One route's implementation. `q` rather than the whole `URL` because the
 * pathname has already been spent on the lookup and nothing else in a handler
 * ever wanted it.
 */
export type RouteHandler = (
  req: Request,
  q: URLSearchParams,
) => Response | Promise<Response>;

/**
 * The methods one path answers. A method absent here is a 405, not a 404.
 *
 * `headOk: false` opts the entry out of the HEAD→GET dispatch below. Only
 * `/api/live` sets it; see the note on `handleRequest`.
 */
export type RouteEntry = Partial<Record<"GET" | "POST", RouteHandler>> & {
  headOk?: boolean;
};

export type RouteTable = Map<string, RouteEntry>;

/** One (page, session) entry of `GET /api/files`. See the provenance API block. */
interface FilesGroup {
  path: string;
  sessionId: string;
  title: string | null;
  provider: string | null;
  host: string | null;
  hosts: string[];
  first: string | null;
  last: string | null;
  cost: number;
  messages: number;
  ops: Array<{
    op: string;
    agentId: string | null;
    firstTs: string;
    lastTs: string;
    n: number;
  }>;
}

/**
 * One live subagent with the verdict `/api/live` reached about it — running, or
 * briefly-visible just-finished. A DROPPED agent never gets one of these.
 *
 * Named because the verdicts are now computed in a pass of their own, above the
 * row loop: the per-agent sentence read is one capped pass over the whole poll,
 * so it has to see every agent that will be drawn before the first row is built.
 */
type LiveAgentWithState = LiveAgent & {
  agentState: NonNullable<ReturnType<typeof agentLiveState>>;
};

/**
 * What this entry would put in an `Allow` header — the methods it implements,
 * plus HEAD when the GET handler is safe to reach that way.
 *
 * Built from the method keys rather than `Object.keys(entry)` because the entry
 * also carries `headOk`, and because HEAD is served without being a key: a GET
 * route that answers HEAD but advertises `Allow: GET` violates RFC 9110 §10.2.1
 * and makes a conformant client fall back to full GETs it did not need.
 */
function allowHeader(entry: RouteEntry): string {
  const methods: string[] = [];
  if (entry.GET) {
    methods.push("GET");
    if (entry.headOk !== false) methods.push("HEAD");
  }
  if (entry.POST) methods.push("POST");
  return methods.join(", ");
}

/** The 403 for a request the host check turns away, or null to go on. */
function refuse(req: Request, allowedHosts?: readonly string[]): Response | null {
  const host = req.headers.get("host");
  const error = !hostAllowed(host, allowedHosts)
    ? "host not allowed; a dotted name needs an entry in config.allowedHosts"
    : req.method === "POST" && !originAllowed(req.headers.get("origin"), host)
      ? "cross-origin POST refused"
      : null;
  return error === null ? null : json({ error }, 403);
}

/**
 * Look one request up in the table and run it, once `refuse` lets it in.
 *
 * THE 405. A known path asked with the wrong verb used to fall through the
 * if-chain to the not-found line, which told a client the route does not exist.
 * The `Allow` header is derived from the entry, so it cannot drift from what
 * the table actually implements.
 *
 * HEAD IS DISPATCHED AS GET for read routes that do not opt out — matching the
 * if-chain, whose read routes tested only the path and so answered any verb,
 * and matching RFC 9110: `Bun.serve` drops the body on the way out.
 *
 * `/api/live` OPTS OUT (`headOk: false`), because it is the one read route the
 * if-chain DID method-guard (`path === "/api/live" && req.method === "GET"`),
 * and the guard was load-bearing rather than incidental: its handler is not
 * pure. It calls `applyDerived` — which writes back through
 * `heartbeats.setDerived` — and can fire a push notification via
 * `notifier.forward`. Dispatching HEAD into it would let a `curl -I` or an
 * uptime monitor drive live-session state transitions and send phone alerts.
 * So HEAD lands on the 405 below, with `Allow: GET`.
 */
export async function handleRequest(
  req: Request,
  table: RouteTable,
  allowedHosts?: readonly string[],
): Promise<Response> {
  const refused = refuse(req, allowedHosts);
  if (refused) return refused;
  // Parsed ONCE — the pathname and the query come off the same object, as they
  // did in the `handle` preamble. `/api/live` is polled every 10 s per open
  // browser, so a second parse here is a second parse on the hot path.
  const url = URL.parse(req.url);
  // An accepted `Host` can still make no URL: `localhost:99999`, `xn--a`.
  if (!url) return json({ error: "malformed host" }, 400);
  const entry = table.get(url.pathname);
  if (!entry) return json({ error: "not found" }, 404);
  const method =
    req.method === "HEAD" && entry.headOk !== false ? "GET" : req.method;
  const handler =
    method === "GET" || method === "POST" ? entry[method] : undefined;
  if (!handler) {
    const res = json({ error: "method not allowed" }, 405);
    res.headers.set("allow", allowHeader(entry));
    return res;
  }
  return handler(req, url.searchParams);
}

/**
 * Build the route table for one server.
 *
 * The context is destructured ONCE, here, and the handler bodies below are
 * unchanged from the if-chain they came out of — which is what makes this
 * decomposition reviewable as a move. Anything a body says it needs is a name
 * in the destructure, and anything missing from the destructure is a compile
 * error rather than a runtime `undefined`.
 */
export function makeRoutes(ctx: ServerContext): RouteTable {
  const {
    store,
    sourceBase,
    mainLoopByteBudget,
    opencodePartByteBudget,
    rateLimitsDirs,
    workRateLimitsDirs,
    codexSessionsDir,
    opencodeDbPath,
    hiddenProviders = [],
    opencodeMonthlyBudgetUSD,
    opencodeReportedUSD,
    fableWeeklyBudgetUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStart,
    weeklyResetPath,
    fableResetPath,
    calibrationPath,
    calibration,
    weeklyGauge,
    workWeeklyGauge,
    heartbeats,
    hostResolver,
    reaperReports,
    eventBucket,
    attachBases,
    applyDerived,
    applyReap,
    queueAgentFinish,
    reaperFields,
    lagFor,
    ingestStats,
    tickStats,
    transportRoots,
    searchIndex,
    build,
    startedAtMs,
  } = ctx;

  // Shed hook events per event kind, for `claudeusage_events_shed_total`.
  //
  // Lives HERE, in the route table built once per server, for the lifetime the
  // counter needs: a per-request map would reset 1,440 times a day and a
  // `rate()` over it would be meaningless. Bounded by construction — the key is
  // `ev.event`, and `parseHookEvent` admits only `HOOK_EVENTS` + `Reaped`.
  const eventsShed = new Map<string, number>();
  // `config.repoUrls`, canonicalized ONCE for the process — config does not
  // change under a running server, and `canonicalRepoUrls` is the same two
  // steps in the same order the ledger keys a merge with. See
  // `ServerContext.repoUrls`.
  const mergeRepoUrls = canonicalRepoUrls(ctx.repoUrls, ctx.repoPaths);
  // ...and the alias map itself, for `mergesForSessions`. The store canonicalizes
  // every merge's repo key with it BEFORE the dedupe key, the confirmation join
  // and this url lookup, which is the order `buildPipelineLedger` applies. Built
  // once for the same reason: config does not change under a running server.
  const mergeRepoAliases = repoAliasMap(ctx.repoPaths);
  // Bound under the name the `/` handler already used — see `makeRoutes`' note
  // about the bodies being unchanged.
  const INDEX_HTML = ctx.indexHtml;

  // The weekly gauge's one-decimal refinement, handed to `buildLimits` by both
  // of its call sites. Bound here rather than inlined twice so `/api/limits` and
  // the calibrate POST — which returns a complete replacement payload — cannot
  // drift into disagreeing about how precise the gauge is.
  //
  // This is the caller's half of the injection `buildLimits` documents: the
  // record lives with the routes because `weeklygauge.ts` imports
  // `weeklyWindowFor` from `limits.ts`, so limits cannot import it back.
  const finePct = (
    windowStartISO: string,
    reportedPct: number,
    spendSince: (basisISO: string) => number,
  ) => interpolateGaugePct(weeklyGauge, windowStartISO, reportedPct, spendSince);

  // The snapshot pool and window-start clamp the four windowed routes anchor
  // to, picked together so one subscription's reset cannot frame the other's
  // rows. The clamp (config or declared reset) is the personal account's only.
  const windowFor = (windowParam: string | null, now: Date, provider: Provider) =>
    provider === "claude-work"
      ? resolveWindow(windowParam, now, workRateLimitsDirs, undefined, provider)
      : resolveWindow(windowParam, now, rateLimitsDirs, weeklyWindowStart(), provider);

  // Cached `metricsRows()` result — the expensive full-table GROUP BY (see
  // METRICS_CACHE_MS). Two readings are cached on that TTL, this one and the
  // transport-freshness walk below; the Prometheus text and the rate-limit
  // gauges are cheap to (re)build, so the gauges are recomputed from the best
  // snapshot on every scrape — that keeps the reset countdown and stale flag
  // point-in-time accurate instead of frozen for the cache TTL.
  // Per-table (i.e. per-server) so tests don't share cached rows across servers.
  let rowsCache: { rows: MetricsRow[]; at: number } | null = null;
  // THE ALL-TIME FOLDS behind /api/summary, /api/sessions, /api/projects,
  // /api/agents and /api/tags — see FOLD_CACHE_MS. Per-server, exactly like
  // `rowsCache` above and for the same reason.
  //
  // THE FOLDS, NOT THE RESPONSES. `/api/summary` also carries `generatedAt`,
  // `today` and `thisWeek`, which are point-in-time answers a reader would
  // notice frozen; caching the payload would freeze them with the expensive
  // half. Each route builds its response fresh around whatever this hands back.
  const foldCache = new Map<string, { at: number; value: unknown }>();
  /**
   * A fold's cache key: the route plus the RAW value of each param it varies on,
   * `null` when the param is absent.
   *
   * ABSENT IS NOT DEFAULTED, and on one route that is a correctness rule rather
   * than tidiness: `/api/sessions` with no `provider` is provider-BLIND by
   * ruling and `?provider=claude` is scoped, two different queries with two
   * different answers. A key built from the resolved provider would collapse
   * them and serve the blind reader the Claude fold. `JSON.stringify` of the raw
   * `URLSearchParams.get` results keeps `null` and `""` apart for free.
   *
   * ONE PARAM IS DELIBERATELY NOT RAW, and it is passed through `extra` rather
   * than named here: `/api/sessions`'s `limit`. It is not a semantic switch the
   * way `provider` is — every spelling of fifty asks for the same fifty rows —
   * so keying it raw minted `50`, `050`, `50.0`, `+50`, `" 50 "` and `abc` as
   * six entries for one fold. It rides in `extra` as the RESOLVED integer
   * `clampInt` returns, which is also what bounds the entry's SIZE (see
   * `FOLD_CACHE_MAX`).
   *
   * `extra` is also where a component that is not a request param at all goes —
   * `/api/projects` mixes in the week start it derives from the clock — so that
   * every key in this map is built by one function rather than by string concat
   * at the call site.
   */
  const foldKey = (
    route: string,
    q: URLSearchParams,
    names: readonly string[],
    extra: readonly (string | number)[] = [],
  ): string => JSON.stringify([route, ...names.map((n) => q.get(n)), ...extra]);
  const cachedFold = <T>(key: string, build: () => T): T => {
    const now = foldClock();
    const live = (e: { at: number }): boolean => now - e.at < FOLD_CACHE_MS;
    const hit = foldCache.get(key);
    if (hit && live(hit)) {
      // RE-INSERTED ON A HIT, which is what makes the eviction below LRU rather
      // than FIFO-by-build. Without this, a burst of cheap one-off keys (a
      // scripted sweep of `?project=` values) evicts the six keys the overview
      // actually reads, in the order they were built, and the next paint pays
      // the full cold cost — 2,370 ms against 122 ms warm, measured 2026-09-06
      // on the deployed copy.
      foldCache.delete(key);
      foldCache.set(key, hit);
      return hit.value as T;
    }
    const value = build();
    foldCache.delete(key);
    if (foldCache.size >= FOLD_CACHE_MAX) {
      // EXPIRED ENTRIES FIRST: they answer nobody, so evicting a live entry
      // while one is still holding a slot spends the cap on rows already dead.
      for (const [k, e] of foldCache) if (!live(e)) foldCache.delete(k);
    }
    while (foldCache.size >= FOLD_CACHE_MAX) {
      const oldest = foldCache.keys().next().value;
      if (oldest === undefined) break;
      foldCache.delete(oldest);
    }
    foldCache.set(key, { at: now, value });
    return value;
  };
  // Newest file mtime under each REMOTE root — transport freshness. Cached on
  // the same TTL as the row rollup and for the same reason: the walk is
  // SYNCHRONOUS and covers the whole synced tree (34k files / ~130 ms on this
  // deployment, measured 2026-08-03), so it holds the event loop for that long.
  // Once a minute that is the same order as the full-table GROUP BY above it;
  // on every scrape it would not be.
  let transportCache: { hosts: OpsMetricsInput["remoteTransportByHost"]; at: number } | null =
    null;
  // THE PER-AGENT SENTENCE READER, one per server because its mtime cache is the
  // whole reason it is an object (see `AgentProseReader`). Built here rather than
  // per request for the same reason `rowsCache` is: a reader constructed inside
  // the handler would start cold on every 10 s poll and turn a cache into an
  // allocation.
  const agentProse = new AgentProseReader({ sourceBase });
  /** Has the per-agent sentence cap been reported? See the `shed` note below. */
  let proseShedWarned = false;
  // WHAT EACH LIVE SESSION'S MAIN LOOP LAST SAID, memoized per session against
  // the activity span's `lastIso` — see `SAID_MEMO_NOTE` at the `/api/live`
  // batch, which is where the key's one accepted gap is stated.
  const saidMemo = new Map<string, { key: string; said: LiveSentence | null }>();
  // WHICH PLAN EACH LIVE SESSION IS EXECUTING is memoized INSIDE the per-poll
  // snapshot `LivePlanIndex.observeLive` hands out, not in a map here — see
  // `LivePlanSnapshot`. There are two reasons it lives there instead:
  //
  // A MEMO KEYED ON MUTABLE STATE IS A MEMO THAT CAN OUTLIVE IT. This one was a
  // `Map<sessionId, { key, plan }>` keyed on the index's generation and live
  // set, both read off the index one row at a time — so an ingest tick landing
  // at the route's `await` moved the key AND reshaped the answer halfway through
  // a payload. A snapshot cannot: the object is frozen at the top of the poll,
  // and its cache is scoped to it.
  //
  // ...AND ITS SIZE IS BOUNDED BY CONSTRUCTION, so the prune this map needed
  // (`saidMemo`'s discipline: an unauthenticated ingress must not be able to
  // grow a per-session map for the life of the process) is gone with it. The
  // snapshot is rebuilt whenever the live set moves, so it can only ever hold
  // entries for sessions that are on the panel right now.
  // Lazily built (and cached) browser bundle. The API tests never hit "/app.js"
  // so they never pay the bundle cost.
  let clientJs: string | null = null;
  const buildClient = async (): Promise<string> => {
    if (clientJs !== null) return clientJs;
    const out = await Bun.build({
      entrypoints: [new URL("./webclient.ts", import.meta.url).pathname],
      target: "browser",
      minify: true,
    });
    if (!out.success) {
      throw new AggregateError(out.logs, "webclient bundle failed");
    }
    clientJs = await out.outputs[0]!.text();
    return clientJs;
  };

  const table: RouteTable = new Map();

  table.set("/", {
    GET: async (req, q) => {
      return new Response(INDEX_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  table.set("/index.html", table.get("/")!);
  table.set("/app.js", {
    GET: async (req, q) => {
      return new Response(await buildClient(), {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    },
  });

  table.set("/api/summary", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const now = new Date();
      // The two whole-corpus scans, from one query and behind the fold cache.
      // Everything else on this payload is a windowed or metadata read that
      // costs a few milliseconds, and stays live.
      const allTime = cachedFold(foldKey("summary", q, ["provider"]), () =>
        store.allTimeSummary(provider),
      );
      return json({
        host: store.host,
        generatedAt: now.toISOString(),
        allTime: allTime.totals,
        today: store.totalsForDate(todayStr(now), provider),
        // CALENDAR week and CALENDAR month, under every provider. These two are
        // not the "Since reset" window — that one is `?window=weekly` on the
        // four windowed routes, and it is the one whose span differs per
        // provider. A Monday-to-now figure means the same thing whoever ran the
        // rows, so it keeps its name here.
        thisWeek: store.totalsSince(weekStartStr(now), provider),
        thisMonth: store.totalsSince(monthStartStr(now), provider),
        unknownModel: unknownBucket(allTime.unknownTokens),
        // WHICH CORPORA THIS DATABASE HOLDS — a fact about the machine, not
        // about the provider asked for, so it is identical on both arms and
        // every existing field is untouched. The dashboard reads it to decide
        // whether to OFFER the switch: on a host with no opencode rows (the
        // mini, permanently, by ruling) the control was one click to an all-zero
        // page that survived a reload with no explanation. A provider the config
        // hides (`hiddenProviders`) reads as absent, so the client hides the
        // switch and resets a stored preference for it.
        providersPresent: store
          .providersPresent()
          .filter((p) => !hiddenProviders.includes(p)),
      });
    },
  });
  table.set("/api/projects", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      // The week start rides in the KEY rather than only in the call: it is
      // derived from the clock, so without it a fold built at 23:59:30 on a
      // Sunday would answer for the first half-minute of the new week.
      const weekStart = weekStartStr();
      return json({
        projects: cachedFold(foldKey("projects", q, ["provider"], [weekStart]), () =>
          store.projectSummaries(weekStart, provider),
        ),
      });
    },
  });
  table.set("/api/usage", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      // bucket=hour: message-time hourly buckets split by project, for the
      // Grafana Infinity panel (exact placement, unlike Prometheus ingest
      // time). from/to are ISO instants here, not local dates.
      if (q.get("bucket") === "hour") {
        const hours = Number(q.get("hours"));
        // Optional model filter for the $model dashboard dropdown. That
        // variable is a PromQL regex fragment (All => ".*", a family =>
        // "claude-opus.*") so it also works as model=~"$model" on the
        // Prometheus panels; here we normalise it to a SQL LIKE prefix: strip a
        // trailing ".*", then honour only a real model-id shape and append the
        // "%" wildcard (kept out of the URL because Grafana's Infinity
        // datasource doesn't URL-encode it). Everything else (".*", "*",
        // "$__all", blank, an unresolved "${model}", or a mis-parsed "All :")
        // degrades to all-models rather than zeroing the panels.
        const modelParam = (q.get("model") ?? "").replace(/\.\*$/, "");
        const modelLike = /^claude[a-z0-9.-]+%?$/i.test(modelParam)
          ? modelParam.includes("%")
            ? modelParam
            : `${modelParam}%`
          : undefined;
        return json({
          hours: store.hourTotalsByProject({
            from: q.get("from") ?? undefined,
            to: q.get("to") ?? undefined,
            hours:
              Number.isFinite(hours) && hours > 0
                ? Math.min(hours, 24 * 90)
                : undefined,
            modelLike,
            provider,
          }),
        });
      }
      return json({
        days: store.dayTotalsFor({
          project: q.get("project") ?? undefined,
          from: q.get("from") ?? undefined,
          to: q.get("to") ?? undefined,
          provider,
        }),
      });
    },
  });
  table.set("/api/sessions", {
    GET: async (req, q) => {
      // THE ONE ROUTE WHOSE NO-PARAM DEFAULT IS NOT `claude`, and the asymmetry
      // is deliberate rather than an oversight.
      //
      // PR 1 ruled the list PROVIDER-BLIND (`SqliteStore.sessions`): it is where
      // every drill-down is reached from, and a list that hides a provider's
      // sessions makes them unreachable. Defaulting this route to Claude would
      // retract that ruling for every caller — including the ones that predate
      // the switch — so the ABSENT param keeps answering blind, byte for byte
      // what it answered before.
      //
      // What the switch gets instead is an EXPLICIT provider, which the client
      // always sends. That fixes the ranking the blind list produced: sorted by
      // spend, another provider's dollars sat at the top of a page pointed at
      // this one. A present-but-unknown value is still a 400, exactly as
      // everywhere else — the vocabulary is the same, only the default differs.
      const rawProvider = q.get("provider");
      if (rawProvider !== null && !isProvider(rawProvider)) {
        return json({ error: PROVIDER_ERROR }, 400);
      }
      // CLAMPED AT THE INGRESS, by the same helper and on the same terms as the
      // sibling `/api/session-titles` below (`clampInt`, default 50). This route
      // used to hand `Number(raw)` straight to the store, which made the page
      // size caller input: `50.5` reached a `LIMIT ?` bind as a float, and a
      // five-digit limit made every request a fold of the whole corpus that the
      // cache then kept. A thousand is an order of magnitude above the largest
      // page the client asks for (`PROJECT_SESSION_LIMIT` = 200).
      const limit = clampInt(q.get("limit"), 50, 1, SESSIONS_LIMIT_MAX);
      return json({
        sessions: cachedFold(
          foldKey("sessions", q, ["project", "provider"], [limit]),
          () =>
            store.sessions({
              project: q.get("project") ?? undefined,
              limit,
              provider: rawProvider ?? undefined,
            }),
        ),
      });
    },
  });
  table.set("/api/search", {
    GET: async (req, q) => {
      // Session-ranked full-text search over the transcript index (search.ts).
      // One row per SESSION, ordered by the best bm25 rank any of its matching
      // text rows scored, each carrying the newest matching timestamp, a
      // `snippet()` around the best hit, how many of its rows matched, and
      // whether the session exists in `messages` — a session the index knows
      // but the usage table does not cannot be opened in the drill-down, and
      // the client renders those non-navigable rather than linking into a 404.
      //
      // A SHORT QUERY IS A 200 WITH A `reason`, not a 400 — the same shape
      // `/api/session-prompts` uses for "nothing to show, and here is why". The
      // caller is a type-ahead that necessarily passes through `s`, `st` and a
      // lone `"` on its way to a real query, and a request that is merely NOT
      // YET a search is not a client error. The client shows its empty state
      // for both this and a genuine no-hits answer, which is why they are the
      // same envelope. A query that is long enough but tokenizes to nothing
      // (`"!!!"`) needs no reason at all: it really is a search, and it found
      // nothing.
      //
      // EVERY OTHER MALFORMED INPUT IS A 400, because it is one: an unknown
      // `kind` or an unparseable `from`/`to` would otherwise be answered with a
      // confident empty list, which reads as "no results" for what is really a
      // typo. An EMPTY facet is not malformed — it is the `<option value="">`
      // an HTML select sends for "any" — so `|| undefined` drops it, uniformly
      // across all five facets (`?? undefined` kept `kind=` as the string "",
      // which then failed the closed-set check and 400d where `project=` was
      // quietly ignored).
      if (!searchIndex) return json({ error: "search index unavailable" }, 503);
      // `sort` is validated BEFORE the short-query exit, because the empty
      // envelope echoes it: a type-ahead sends its first two characters with
      // whatever order the reader picked, and an envelope that answered those
      // with `sort: "rank"` would have the client's chips disagree with the
      // response for exactly as long as the field is under the floor. An
      // unknown value is a 400 for the same reason an unknown `kind` is — the
      // alternative is silently searching in an order nobody asked for.
      const sortRaw = q.get("sort") || undefined;
      if (sortRaw !== undefined && !isSearchSort(sortRaw)) {
        return json({ error: `sort must be one of ${SEARCH_SORTS.join(", ")}` }, 400);
      }
      const raw = capQuery(q.get("q") ?? "");
      if (raw.length < SEARCH_MIN_QUERY_CHARS) {
        return json({
          generatedAt: new Date().toISOString(),
          ...emptySearchResult(raw, null, sortRaw),
          reason: `q must be at least ${SEARCH_MIN_QUERY_CHARS} characters`,
        });
      }
      const kind = q.get("kind") || undefined;
      if (kind !== undefined && !isSearchKind(kind)) {
        return json(
          { error: `kind must be one of ${SEARCH_KINDS.join(", ")}` },
          400,
        );
      }
      const from = q.get("from") || undefined;
      const to = q.get("to") || undefined;
      for (const [name, value] of [
        ["from", from],
        ["to", to],
      ] as const) {
        if (value !== undefined && parseSearchBound(value, name) === null) {
          return json(
            { error: `${name} must be an ISO instant or a YYYY-MM-DD date` },
            400,
          );
        }
      }
      // WRAPPED, because this is the one route whose body is a live query
      // against a second connection. `busy_timeout` is 2 s and the writer
      // checkpoints a 513 MiB WAL, so SQLITE_BUSY is reachable; so is a schema
      // change under a running server. Either would otherwise be an unhandled
      // throw and a raw 500 on a SEARCH BOX, where the contract is the same as
      // the null-index path above: say the index is unavailable and let the
      // client retry the next keystroke.
      try {
        return json({
          generatedAt: new Date().toISOString(),
          ...searchIndex.search({
            q: raw,
            kind,
            project: q.get("project") || undefined,
            host: q.get("host") || undefined,
            from,
            to,
            sort: sortRaw,
            limit: clampInt(
              q.get("limit"),
              SEARCH_DEFAULT_SESSION_LIMIT,
              1,
              SEARCH_MAX_SESSION_LIMIT,
            ),
          }),
        });
      } catch (err) {
        console.warn(`[search] query failed: ${String((err as Error)?.message ?? err)}`);
        return json({ error: "search index unavailable" }, 503);
      }
    },
  });
  // ---------------------------------------------------------- the provenance API
  //
  // FOUR ROUTES, ONE ENRICHMENT. Every one of them answers with the same
  // per-session block — title, provider, host, span, cost, top model, delegated
  // cost — because the caller is a wiki page asking "who wrote me and what did
  // it cost", and a shape that returned bare session ids would make that one
  // request per session. See `SqliteStore.sessionFacts`, whose cost arithmetic
  // is `sessionDetail`'s own so `/api/files` and `/api/session?id=` cannot
  // disagree about a session.
  //
  // `/api/jira/keys`, `/api/jira`'s batch form, reads the same facts and
  // answers with NO per-session block: one row of `/api/jira`'s totals per key.
  // Its cost is one windowed `IN (...)` on `idx_session_jira_key` (at most
  // `JIRA_SESSIONS_LIMIT` rows per key), then `sessionFacts` — two queries —
  // and `jiraKeysNamed` once per `JIRA_FACTS_CHUNK` of the union of session ids.
  //
  // NONE OF THEM IS CACHED, and that is a decision rather than an omission.
  // The six folds behind `FOLD_CACHE_MS` are whole-corpus GROUP BYs with no
  // time bound; these are indexed seeks — a point lookup on
  // `idx_session_files_path`, a range scan under it, a point lookup on
  // `idx_session_jira_key`, and an `IN (...)` on `messages.session_id` /
  // `pipeline_event.session_id`, which are SECONDARY indexes and not the PK of
  // either table — each bounded by a clamped limit. ONE EXCEPTION, and it is
  // named rather than buried: `?root=&summary=1` groups every row inside its
  // range scan, so it is a `GROUP BY` and not a seek. It is bounded by the same
  // range and by `FILES_SUMMARY_LIMIT`, and it stays outside the cache with the
  // rest: its key would be a caller-supplied root, and the answer is cheap
  // enough not to need one — ~90-145 ms for an 82k-row root, synchronous on the
  // request thread like every `bun:sqlite` read. The measurement is stated once,
  // in `docs/api.md`'s cached-folds section; see `sessionPagesUnderRoot`.
  //
  // A TTL would also be keyed on a caller-supplied path or id list, which is
  // the unbounded key space `FOLD_CACHE_MAX` exists to bound, and a tick-warmed
  // index (the `LivePlanIndex` shape) would have to hold the whole table to
  // answer an arbitrary path. No git and no subprocess runs in any of them.
  //
  // TWO OF THEM ADD A READ THAT IS NOT A SEEK, and both are measured rather
  // than assumed (2026-09-16, production corpus: 2,852 `pipeline_event` rows,
  // 153 merge sessions, 238 merges rows). `/api/merges?prs=` SCANS
  // `pipeline_event` filtered to a bounded `pr_number` list, which is why no
  // index was added for it; the `gate` block then builds the shipping-pipeline
  // ledger over the sessions that scan named. END TO END over HTTP, median of
  // 7: one coordinate 1.0 ms, a full 200 coordinates 4.8 ms, and `?sessions=`
  // with all 153 merge sessions 11.0 ms.
  //
  // The ledger's reads are bounded by that session list WITH ONE EXCEPTION:
  // `ledgerInputForSessions` reads ALL of `merge_confirm` per request — it is
  // the ledger's own confirm map and a confirmation is keyed by (repo, PR)
  // rather than by session. It is bounded by the corpus's CONFIRMED merges (0
  // rows on this laptop, which runs no confirm refresher; one row per confirmed
  // merge where one runs), and the figures above include whatever it costs.
  //
  // WHAT A `?prs=` COORDINATE COSTS is the number of sessions that merged that
  // PR NUMBER in any repo, not the number of rows returned — see
  // `mergesForCoordinates` for why the candidate set cannot be narrowed by repo
  // in SQL. Measured over the corpus, the widest PR number reaches 2 sessions
  // (#182, #179, #109, #1), so the ledger builds are the small ones above.

  /** One session's answer on the three session-listing routes. */
  const factsBlock = (id: string, facts: Map<string, SessionFacts>) => {
    const f = facts.get(id);
    if (!f) return null;
    return {
      sessionId: f.sessionId,
      title: f.title,
      provider: f.provider,
      host: f.hosts[0] ?? null,
      hosts: f.hosts,
      first: f.first,
      last: f.last,
      cost: f.costUSD,
      messages: f.messages,
      // The two facts a provenance chain reads beside the cost: WHAT ran, and
      // how much of the spend was below the main loop. Both on every non-missing
      // row of all three session-listing routes — see `SessionFacts`.
      model: f.model,
      delegatedCost: f.delegatedCostUSD,
    };
  };

  /**
   * `?sessions=a,b,c` / `?ids=a,b,c`, split, trimmed, deduped and capped — and
   * the cap is REPORTED. A caller holding 300 ids got 200 answers and nothing
   * saying the other 100 were dropped, which on `/api/merges` reads as "those
   * sessions merged nothing".
   *
   * A SECOND, LOWER BOUND is not ours, and it is measured IN BYTES because
   * that is the unit it is in: the server's HEADER BLOCK — the request line
   * (`GET`, the path, the query, the HTTP version) PLUS every request header —
   * is capped at 16 KiB (16,384 bytes); at or past it the reply is an
   * empty-bodied 431 before any handler runs. Bisected on this build over a raw
   * socket with minimal headers: a 16,352-byte request line answers 200 and
   * 16,353 answers 431, and adding a ~2 KB header at a passing line flips it
   * to 431. So the usable query shrinks by whatever a proxy adds
   * (`X-Forwarded-For`, `Cookie`, `Authorization`), and an id COUNT is not the
   * unit at all. The cap here is reached long before that, so `truncated` is
   * the signal for any list a caller should be sending. Documented in
   * `docs/api.md`.
   */
  const idList = (raw: string | null): { ids: string[]; truncated: boolean } => {
    const ids = [...new Set((raw ?? "").split(",").map((v) => v.trim()).filter(Boolean))];
    return { ids: ids.slice(0, SESSION_IDS_MAX), truncated: ids.length > SESSION_IDS_MAX };
  };

  /**
   * A Jira key as the table stores it — trimmed and UPPERCASE — or null when
   * the caller did not send a key shape at all.
   *
   * NORMALIZED RATHER THAN MATCHED VERBATIM: `meadow-8045` is the kode-wiki's
   * own tag spelling and a reader pastes it straight into this route, where it
   * used to answer an empty list. A REFUSAL for anything that is not a key
   * shape, for the same reason: on an accounting surface, "no sessions, $0" is
   * an answer, and it must not be what a typo returns.
   */
  const jiraKey = (raw: string | null): string | null => {
    const key = (raw ?? "").trim().toUpperCase();
    return /^[A-Z][A-Z0-9_]*-[0-9]+$/.test(key) ? key : null;
  };

  /**
   * A key's `splitCost`: Σ cost / keysNamed over its sessions, in row order,
   * a missing session adding nothing. ONE helper for `/api/jira` and
   * `/api/jira/keys`, so the two agree exactly, as `totalCost` does. Unlike
   * `totalCost` it sums across keys: each session's cost is spread over its
   * `session_jira` keys, so Σ splitCost over every key is each session counted once.
   */
  const jiraSplitCost = (
    ids: readonly string[],
    facts: Map<string, SessionFacts>,
    keysNamed: Map<string, number>,
  ): number => {
    let sum = 0;
    for (const id of ids) {
      const f = facts.get(id);
      if (f) sum += f.costUSD / (keysNamed.get(id) ?? 1);
    }
    return sum;
  };

  /**
   * An epoch-ms query value: digits only, and no later than 9999-12-31 so
   * `toISOString` keeps the four-digit year the stored timestamps compare against.
   */
  const epochMsParam = (raw: string): number | null => {
    const n = positiveIntParam(raw);
    return n !== null && n <= 253_402_300_799_999 ? n : null;
  };

  /** A `?root=` value as a directory prefix — always one trailing slash. */
  const rootPrefix = (root: string): string => (root.endsWith("/") ? root : `${root}/`);

  /**
   * A `?root=` value CANONICALIZED for the summary form, or null to refuse it.
   *
   * ONE ROOT, ONE KEY. `/wiki` and `/wiki/` name the same corpus, and this form
   * echoes the root it answered for a client that memoizes by it — so the two
   * spellings had to fold into one before that echo, or the client would hold
   * two entries for one answer. One trailing slash is stripped and the rest must
   * already be normalized: `//`, `/./`, `/../` and a relative path are refused
   * rather than quietly rewritten, because a rewritten root is an answer about a
   * directory the caller did not name.
   *
   * THE RAW `?root=` FORM IS UNTOUCHED. It has answered whatever prefix it was
   * given since it shipped, and tightening it here would change an answer a
   * caller already has.
   */
  const canonicalRoot = (raw: string): string | null => {
    const root = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
    if (!root.startsWith("/")) return null;
    // ONE trailing slash was stripped above; a SECOND one is refused here on
    // purpose, because `posix.normalize` keeps a trailing slash and so would
    // call `/wiki//` canonical.
    if (root.length > 1 && root.endsWith("/")) return null;
    return posix.normalize(root) === root ? root : null;
  };

  /**
   * A `session_files` timestamp as epoch ms — through `parseZonedInstant`, so a
   * zone-less string is rejected rather than read as local time, and null for
   * anything that is not an instant at all.
   *
   * ON THE SUMMARY FORM this is the last line of defence, not a dead branch:
   * that query ignores any `last_ts` outside the ingest's canonical SHAPE, but a
   * shape-conforming impossible date (`9999-99-99T99:99:99.999Z`) still reaches
   * this, parses to NaN, and drops its page here — so a `truncated: true`
   * answer can carry fewer than `FILES_SUMMARY_LIMIT` rows. No ingest seam
   * writes such a row; the guard is what keeps one from becoming a `NaN` date.
   */
  const touchMs = (iso: string | null): number | null => {
    if (iso === null) return null;
    const sec = parseZonedInstant(iso);
    return sec === null ? null : Math.round(sec * 1000);
  };

  /**
   * `?root=&sessions=1&since=<ms>[&until=<ms>]` — the sessions that edited
   * anything under a root in a window, each with the files it edited and the
   * path/link/file-name tokens of its first prompt (else its title). See
   * `store.sessionsUnderRoot` for the row rules and `promptTokens` for the
   * tokens; muninn matches them, this service does not.
   */
  const filesSessionsForm = (q: URLSearchParams, root: string | null): Response => {
    if (!root) return json({ error: "sessions=1 is the root= form only" }, 400);
    for (const name of ["offset", "limit"]) {
      if (q.get(name) !== null) {
        return json({ error: `sessions=1 sets its own limits — ${name}= is refused` }, 400);
      }
    }
    const canonical = canonicalRoot(root);
    if (canonical === null) {
      return json({ error: "root must be an absolute, normalized path" }, 400);
    }
    const rawSince = q.get("since");
    if (rawSince === null) return json({ error: "sessions=1 requires since=" }, 400);
    const since = epochMsParam(rawSince);
    if (since === null) return json({ error: "since must be epoch milliseconds" }, 400);
    const rawUntil = q.get("until");
    const until = rawUntil === null ? Date.now() : epochMsParam(rawUntil);
    if (until === null) return json({ error: "until must be epoch milliseconds" }, 400);
    if (until < since) return json({ error: "until must not be before since" }, 400);
    if (until - since > FILES_SESSIONS_WINDOW_MS) {
      const defaulted = rawUntil === null ? " (until defaults to now)" : "";
      return json({ error: `until - since may be at most 31 days${defaulted}` }, 400);
    }
    const rawBulk = q.get("bulk");
    const bulk = rawBulk === null ? FILES_SUMMARY_BULK : positiveIntParam(rawBulk, 2);
    if (bulk === null) return json({ error: "bulk must be an integer of at least 2" }, 400);

    const prefix = rootPrefix(canonical);
    const found = store.sessionsUnderRoot(
      prefix,
      new Date(since).toISOString(),
      new Date(until).toISOString(),
      bulk,
      FILES_SESSIONS_LIMIT,
      FILES_SESSIONS_FILE_LIMIT,
    );
    const ids = found.sessions.map((r) => r.sessionId);
    const prompts = store.sessionsFirstPrompt(ids);
    const names = store.sessionNames(ids);
    const sessions = found.sessions.map((r) => {
      // An empty or whitespace-only prompt names nothing: the title stands in.
      const raw = prompts.get(r.sessionId);
      const prompt = raw?.trim() ? raw : undefined;
      const name = names.get(r.sessionId);
      const title = name?.name ?? null;
      return {
        id: r.sessionId,
        provider: r.provider,
        title,
        first: touchMs(r.firstTs),
        last: touchMs(r.lastTs),
        bulk: r.bulk,
        text: {
          from: prompt === undefined ? "title" : "prompt",
          // The PROMPT title before the display name: a `/rename` name is no
          // prompt, and only a name-only session falls back to it.
          ...promptTokens(prompt ?? name?.promptTitle ?? title ?? ""),
        },
        files: r.files.map((f) => ({
          p: f.path.slice(prefix.length),
          edits: f.edits,
          firstMs: touchMs(f.firstTs),
          lastMs: touchMs(f.lastTs),
        })),
      };
    });
    return json({
      form: "sessions",
      root: canonical,
      since,
      until,
      limit: FILES_SESSIONS_LIMIT,
      truncated: found.truncated,
      sessions,
    });
  };

  table.set("/api/files", {
    GET: async (req, q) => {
      // TWO FORMS ON ONE ROUTE because they answer one question at two
      // granularities and share their whole response shape: `?path=` is one
      // page's provenance, `?root=` is a whole wiki's in one sweep (what a
      // backfill reads). EXACTLY ONE of them, so a request naming both cannot
      // silently get the answer to the other.
      const path = q.get("path");
      const root = q.get("root");
      if (!!path === !!root) {
        return json({ error: "exactly one of path= or root= is required" }, 400);
      }
      // THE AGGREGATED FORM — one row per page instead of one per (path,
      // session, op), with the fan-out discount applied. Additive: everything
      // below this block answers exactly what it answered before, byte for
      // byte, because a caller that does not ask for `summary=1` never enters
      // it.
      //
      // EXPLICIT GARBAGE IS REFUSED rather than quietly answering the other
      // form, the `?provider=` rule: `summary=` with any value but `1` is a
      // 400, because the alternative is a typo being served the 791 KB row
      // list. So is every param that belongs to the other form — `path=` (one
      // page has no fan-out to discount), `offset=` and `limit=` (the grouped
      // read does not page and sets its own cap; `truncated` is how it reports
      // a clip) — and `bulk=` the other way round, on a request that never
      // asked for this form.
      //
      // SPELLED ONCE: `q.get` takes the FIRST of a repeated param, so
      // `summary=1&summary=0` was served the summary form to a caller who
      // spelled both. Two is a typo either way, so it is a 400.
      if (q.getAll("summary").length > 1) {
        return json({ error: "summary may be given once" }, 400);
      }
      for (const name of ["sessions", "since", "until"]) {
        if (q.getAll(name).length > 1) return json({ error: `${name} may be given once` }, 400);
      }
      const summary = q.get("summary");
      const sessionsForm = q.get("sessions");
      if (sessionsForm !== null) {
        if (sessionsForm !== "1") return json({ error: "sessions must be 1" }, 400);
        if (summary !== null) return json({ error: "sessions=1 and summary=1 are two forms" }, 400);
        return filesSessionsForm(q, root);
      }
      if (q.get("since") !== null) return json({ error: "since= is the sessions=1 form only" }, 400);
      // `until=` on the summary form replays its answer as of that instant.
      const rawUntil = q.get("until");
      if (rawUntil !== null && summary === null) {
        return json({ error: "until= is the summary=1 or sessions=1 form only" }, 400);
      }
      if (summary !== null) {
        if (summary !== "1") return json({ error: "summary must be 1" }, 400);
        if (path) return json({ error: "summary=1 is the root= form only" }, 400);
        if (q.get("offset") !== null) {
          return json({ error: "summary=1 does not page — it reports truncated" }, 400);
        }
        if (q.get("limit") !== null) {
          return json({ error: "summary=1 sets its own limit — it is echoed, not chosen" }, 400);
        }
        const rawBulk = q.get("bulk");
        // MINIMUM TWO. At `bulk=1` every session that wrote a page is a sweep
        // and the answer is always empty — a threshold below the one write it
        // takes to be a writer. There is no maximum: 999 is the documented way
        // to read a root with the discount off.
        const bulk = rawBulk === null ? FILES_SUMMARY_BULK : positiveIntParam(rawBulk, 2);
        if (bulk === null) return json({ error: "bulk must be an integer of at least 2" }, 400);
        const canonical = canonicalRoot(root!);
        if (canonical === null) {
          return json({ error: "root must be an absolute, normalized path" }, 400);
        }
        const until = rawUntil === null ? null : epochMsParam(rawUntil);
        if (rawUntil !== null && until === null) {
          return json({ error: "until must be epoch milliseconds" }, 400);
        }
        const prefix = rootPrefix(canonical);
        const grouped = store.sessionPagesUnderRoot(
          prefix,
          bulk,
          FILES_SUMMARY_LIMIT,
          until === null ? null : new Date(until).toISOString(),
        );
        // WIKI-RELATIVE, so the caller matches rows against its own page paths
        // without re-deriving the prefix: the range bound guarantees every path
        // starts with it (nothing sorts between `<root>/` and `<root>0`).
        const pages = grouped.pages.flatMap((r) => {
          const w = touchMs(r.writeTs);
          if (w === null) return [];
          const b = touchMs(r.bashTs);
          return [{ p: r.path.slice(prefix.length), w, ...(b === null ? {} : { b }), s: r.sessions }];
        });
        return json({
          // THE CANONICAL ROOT, not the spelling asked for: see `canonicalRoot`.
          root: canonical,
          pages,
          pageCount: pages.length,
          // ECHOED, because it is the answer's own definition of a sweep: two
          // reads of one root at different thresholds are different corpora,
          // and a client that memoizes them has to be able to tell them apart.
          bulk,
          limit: FILES_SUMMARY_LIMIT,
          truncated: grouped.truncated,
          // Present only when asked for, so the unbounded answer is unchanged.
          ...(until === null ? {} : { until }),
        });
      }
      if (q.get("bulk") !== null) {
        return json({ error: "bulk= is the summary=1 or sessions=1 form only" }, 400);
      }
      const offset = clampInt(q.get("offset"), 0, 0, 10_000_000);
      // HONOURED ON BOTH FORMS. `?path=` parsed `offset` and then ignored it,
      // so a page with more than `FILES_PATH_LIMIT` touches had no second page
      // at all — the caller could see `truncated: true` and had no way to read
      // the rest.
      const rows = path
        ? store.sessionFilesForPath(path, FILES_PATH_LIMIT, offset)
        : store.sessionFilesUnderRoot(rootPrefix(root!), FILES_ROOT_LIMIT, offset);
      // Grouped per (path, session) so the caller reads one entry per page per
      // session with the ops beside it — the ops are the point: a `bash` row is
      // what says "this page's provenance cannot be trusted" (see
      // `src/session-files.ts`).
      const facts = store.sessionFacts([...new Set(rows.map((r) => r.sessionId))]);
      const groups = new Map<string, FilesGroup>();
      for (const r of rows) {
        const key = JSON.stringify([r.path, r.sessionId]);
        let g = groups.get(key);
        if (!g) {
          // The fallback is for a session_files row whose session has no
          // `messages` rows. Measured 2026-09-29: 19 of 19 such sessions are a
          // continuation or fork, transcript on disk, whose usage rows (and the
          // same touches) sit under the session they continue, not a reaped
          // transcript. Dropping the row would still answer "nobody wrote it".
          groups.set(
            key,
            (g = {
              path: r.path,
              ...(factsBlock(r.sessionId, facts) ?? {
                sessionId: r.sessionId,
                title: null,
                provider: r.provider,
                host: r.host,
                hosts: [r.host],
                first: r.firstTs,
                last: r.lastTs,
                cost: 0,
                messages: 0,
                // FLAGGED, because `cost: 0` is a fabrication here: the touch
                // survived and the usage rows did not, so the honest reading is
                // "unknown", and a client summing these gets a total that is
                // silently short. The three session-listing routes flag it the
                // same way.
                missing: true,
              }),
              ops: [],
            }),
          );
        }
        g.ops.push({
          op: r.op,
          agentId: r.agentId,
          firstTs: r.firstTs,
          lastTs: r.lastTs,
          n: r.n,
        });
      }
      return json({
        ...(path ? { path } : { root }),
        sessions: [...groups.values()],
        // TRUNCATION IS REPORTED, never silent: a wiki backfill that read 2,000
        // of 5,000 rows and was told nothing would file 3,000 pages as
        // never-written.
        ...(path
          ? {
              // `sessionFilesForPath` orders by `last_ts DESC`, so a capped read
              // keeps the NEWEST touches and an `offset` walks backwards in
              // time: the oldest provenance is what falls off the end.
              truncated: rows.length >= FILES_PATH_LIMIT,
              limit: FILES_PATH_LIMIT,
              offset,
            }
          : {
              // ROW-DENOMINATED, all three, while `sessions` is grouped by
              // (path, session): one page can hold up to three rows (read,
              // write, bash), so `sessions.length` is normally smaller than
              // `rows` and a caller that paged by it would skip rows. Page with
              // `offset + limit` and stop when `offset >= total`.
              total: store.sessionFilesUnderRootCount(rootPrefix(root!)),
              rows: rows.length,
              limit: FILES_ROOT_LIMIT,
              offset,
            }),
      });
    },
  });

  table.set("/api/jira", {
    GET: async (req, q) => {
      const raw = q.get("key");
      if (!raw) return json({ error: "key is required" }, 400);
      const key = jiraKey(raw);
      if (!key) {
        return json({ error: "key must be an issue key, e.g. MEADOW-8045" }, 400);
      }
      const rows = store.sessionsForJira(key, JIRA_SESSIONS_LIMIT);
      const ids = rows.map((r) => r.sessionId);
      const facts = store.sessionFacts(ids);
      const keysNamed = store.jiraKeysNamed(ids);
      const sessions = rows.map((r) => ({
        ...(factsBlock(r.sessionId, facts) ?? {
          sessionId: r.sessionId,
          title: null,
          provider: null,
          host: null,
          hosts: [],
          first: null,
          last: null,
          cost: 0,
          messages: 0,
          missing: true,
        }),
        refs: r.refs,
        // Every key the session names, this one included: a session naming
        // hundreds of keys is a sweep, not work on this issue.
        keysNamed: keysNamed.get(r.sessionId) ?? 1,
      }));
      const costed = sessions.filter((x) => !("missing" in x && x.missing));
      return json({
        key,
        sessions,
        // The whole point of the table: an issue's cost with no page in the loop.
        // A `missing` session (no usage rows: a continuation or fork, or one
        // that never ran a model) contributes nothing to it and is not counted
        // as a $0 one either — `costedSessions` is the denominator that says
        // how much of the list the total is actually over.
        totalCost: costed.reduce((a, b) => a + (b.cost ?? 0), 0),
        // Over the same capped rows as `totalCost`.
        splitCost: jiraSplitCost(ids, facts, keysNamed),
        costedSessions: costed.length,
        // AND THE CAP IS REPORTED. Past it the total is the cost of the first
        // 2,000 sessions and nothing said so — on an accounting surface that is
        // a wrong number, not a partial one.
        truncated: rows.length >= JIRA_SESSIONS_LIMIT,
        limit: JIRA_SESSIONS_LIMIT,
      });
    },
  });

  table.set("/api/jira/keys", {
    GET: async (req, q) => {
      // SPELLED ONCE, the `summary=` rule: `q.get` reads the first of a
      // repeated param, so `keys=A&keys=B` answered A alone.
      if (q.getAll("keys").length > 1) {
        return json({ error: "keys may be given once — separate keys with commas" }, 400);
      }
      const raw = (q.get("keys") ?? "").split(",").map((v) => v.trim()).filter(Boolean);
      if (!raw.length) return json({ error: "keys is required" }, 400);
      const all: string[] = [];
      for (const v of raw) {
        const key = jiraKey(v);
        // A malformed key fails the WHOLE request, `/api/jira`'s rule: a typo
        // must not come back as a "0 sessions, $0" row.
        if (!key) {
          return json({ error: `"${v}" is not an issue key — the form is PROJECT-123` }, 400);
        }
        all.push(key);
      }
      // Deduped AFTER normalizing, so `meadow-1` and `MEADOW-1` are one row.
      const unique = [...new Set(all)];
      const keys = unique.slice(0, JIRA_KEYS_MAX);
      const byKey = store.sessionsForJiraKeys(keys, JIRA_SESSIONS_LIMIT);
      // Keys share sessions, so the facts are read once over the union.
      const ids = [...new Set([...byKey.values()].flat())];
      const facts = new Map<string, SessionFacts>();
      const keysNamed = new Map<string, number>();
      for (let i = 0; i < ids.length; i += JIRA_FACTS_CHUNK) {
        const chunk = ids.slice(i, i + JIRA_FACTS_CHUNK);
        for (const [k, f] of store.sessionFacts(chunk)) facts.set(k, f);
        for (const [k, n] of store.jiraKeysNamed(chunk)) keysNamed.set(k, n);
      }
      const prefixes: readonly string[] = jiraKeyPrefixesInUse();
      return json({
        // One row per key, in request order. No total across keys: `totalCost`
        // counts a session in full under every key it names, so its sum
        // double-counts; `splitCost` is the one that sums (untruncated keys).
        keys: keys.map((key) => {
          const sessionIds = byKey.get(key) ?? [];
          let totalCost = 0;
          let costedSessions = 0;
          let lastSeen: string | null = null;
          // `/api/jira`'s arithmetic, in its row order: a `missing` session adds
          // nothing and is left out of `costedSessions`.
          for (const id of sessionIds) {
            const f = facts.get(id);
            if (!f) continue;
            totalCost += f.costUSD;
            costedSessions++;
            if (lastSeen === null || f.last > lastSeen) lastSeen = f.last;
          }
          return {
            key,
            // False for a prefix ingest never records: its zeros mean "not
            // tracked", not "no sessions".
            tracked: prefixes.includes(key.slice(0, key.indexOf("-"))),
            sessionCount: sessionIds.length,
            totalCost,
            splitCost: jiraSplitCost(sessionIds, facts, keysNamed),
            costedSessions,
            lastSeen,
            truncated: sessionIds.length >= JIRA_SESSIONS_LIMIT,
          };
        }),
        sessionsLimit: JIRA_SESSIONS_LIMIT,
        limit: JIRA_KEYS_MAX,
        truncated: unique.length > JIRA_KEYS_MAX,
      });
    },
  });

  table.set("/api/sessions-by-id", {
    GET: async (req, q) => {
      const { ids, truncated } = idList(q.get("ids"));
      if (!ids.length) return json({ error: "ids is required" }, 400);
      const facts = store.sessionFacts(ids);
      // AN UNKNOWN ID IS A ROW, NOT AN ERROR. The caller is a page holding a
      // list of session ids it read somewhere else; one with no usage rows
      // must not cost it the answer for the other nineteen.
      return json({
        sessions: ids.map((id) => factsBlock(id, facts) ?? { sessionId: id, missing: true }),
        limit: SESSION_IDS_MAX,
        truncated,
      });
    },
  });

  /**
   * `owner/repo#n` — the one shape a `?prs=` coordinate may take.
   *
   * `[1-9]\d*` and not `\d+`: `#0` is not a PR number and `#042` is not PR 42.
   * The first cut accepted both and answered the second as 42, which is a
   * different question than the one asked (fix round 1).
   */
  const PR_COORDINATE_RE = /^([^/\s#]+\/[^/\s#]+)#([1-9]\d*)$/;

  /** Every `owner/repo` the config NAMES, case-folded — `unmapped`'s first half. */
  const configuredCoordinates = new Set(
    [...mergeRepoUrls.values()].filter((v) => OWNER_REPO_RE.test(v)).map((v) => v.toLowerCase()),
  );

  /**
   * The GitHub coordinate a repo KEY stands for, or null when nothing names one.
   *
   * FORWARD, never reversed, and fix round 1 is the whole reason. The first cut
   * read `repoUrls` BACKWARDS — coordinate to key — and matched the stored
   * `repo` column against the result. That column is a raw per-event spelling:
   * a session that composed PR 2's squash message standing in `muninn` and ran
   * `gh pr merge` after a `cd` to `mimir` has a `muninn` row for PR 2, so
   * `?prs=RuneLind/muninn#2` answered with a session, a `…/muninn/pull/2` link
   * and a gate — about a PR that never existed. Which repo a merge was AIMED at
   * is a judgement only the ledger makes (`blockRepo` + `reconcileRepos`), so
   * the mapping runs over the LEDGER's reconciled rows and in the one direction
   * that has no fold to undo.
   *
   * The source is `mergeCoordinates`, built once per request; its second step
   * — the key ITSELF when it already has the `owner/repo` shape — is what keeps
   * a merge recorded under a coordinate the config does not name (the case that
   * dropped `acme/widget#42`'s confirmed row when only the reverse map was
   * consulted).
   */
  type CoordinateOf = (repo: string) => string | null;

  /**
   * The merges-only coordinate map (`mergeCoordinateResolver`), built once per
   * request: `owners` is that request's one read of the export view, and the
   * covered set adds `config.ghConfirmOwners`, so the configured owner links
   * with no export at all. The plan page keeps the never-guessed `planPrUrl` map.
   */
  const mergeCoordinates = (owners: readonly string[] | undefined): CoordinateOf =>
    mergeCoordinateResolver({
      configured: mergeRepoUrls,
      repoPaths: ctx.repoPaths,
      repoUrls: ctx.repoUrls,
      covered: [...(ctx.ghConfirmOwners ?? []), ...(owners ?? [])],
    });

  /**
   * The shipping-pipeline ledger over EXACTLY these sessions, plus the join both
   * forms of `/api/merges` read it through.
   *
   * A CROSS-KEYED JOIN, not an additive field, and the key is `(sessionId,
   * prNumber)` — never the repo. `docs/api.md` says why at `/api/merges`: this
   * route canonicalizes the raw event column per event while the ledger DERIVES
   * a repo per Bash block (`blockRepo`) and then folds two blocks of one merge
   * that named two repos (`reconcileRepos`), so the two spell repos differently
   * and count rows differently BY CONSTRUCTION — measured, session
   * `05c4a046-…`: 2 ledger rows against 3 rows here. Joining on the repo would
   * drop exactly the rows the reconciliation moved.
   *
   * The repo is used for ONE thing: telling apart a session that merged
   * `muninn#12` and `mimir#12`. With a single ledger candidate for the PR it is
   * not consulted at all, which is what lets a reconciled row still reach its
   * merges twin.
   *
   * THE LEDGER IS BUILT OVER EXACTLY THESE SESSIONS, never over a time window:
   * `store.ledgerInputForSessions` reads their whole history and
   * `buildPipelineLedger` reports all of it, because a `sinceIso` would silently
   * drop a merge for being old — the same reason this route has no window clamp.
   * `gated`/`gatedBy` depend on the session's MODE (a campaign's closing gate can
   * cover its sole merge), so reusing that input is the only way to get the
   * verdict `/api/pipeline` shows rather than a second, disagreeing assignment.
   */
  /** The export's node ids and merges for one `/api/merges` request — the cached view, not a re-parse. */
  type MergeExports = { prNodeIds?: LedgerPrNodeId[]; exportedMerges?: LedgerExportedMerge[]; owners?: string[] };
  const mergeExports = (): MergeExports => {
    const view = ctx.pipelineExports?.();
    return view ? { prNodeIds: view.prNodeIds, exportedMerges: view.exportedMerges, owners: view.owners } : {};
  };
  const exportedFor = (exports: MergeExports) =>
    exports.exportedMerges?.length ? { merges: exports.exportedMerges, repoUrls: ctx.repoUrls } : undefined;
  const gateJoin = (sessionIds: readonly string[], exports: MergeExports) => {
    const ledgerMerges = sessionIds.length
      ? buildPipelineLedger(
          // The alias map this route already built, not a fourth rebuild of it:
          // `repoAliasMap` is a pure function of `repoPaths`, which does not
          // change under a running server.
          {
            ...store.ledgerInputForSessions(sessionIds, {
            repoPaths: ctx.repoPaths,
            repoAliases: mergeRepoAliases,
            repoUrls: ctx.repoUrls,
            // ...and the export's node ids (v31), so a numberless enqueue is
            // numbered here as on `/api/pipeline` — and its merges, which
            // confirm that enqueue there (fix round 2). The `landed-unledgered`
            // rows they also raise belong to no session, and are dropped.
            ...(exports.prNodeIds ? { prNodeIds: exports.prNodeIds } : {}),
            }),
            ...(exports.exportedMerges?.length ? { exportedMerges: exports.exportedMerges } : {}),
          },
        ).merges.filter((m) => m.state !== "landed-unledgered")
      : [];
    const byPr = new Map<string, PipelineMerge[]>();
    for (const m of ledgerMerges) {
      if (!m.sessionId || m.prNumber === null) continue;
      const key = `${m.sessionId}\u0000${m.prNumber}`;
      const list = byPr.get(key);
      if (list) list.push(m);
      else byPr.set(key, [m]);
    }
    /** The ledger row this merges row is the twin of, or null for none. */
    const twin = (m: SessionMergeRow): PipelineMerge | null => {
      if (m.prNumber === null) return null;
      const candidates = byPr.get(`${m.sessionId}\u0000${m.prNumber}`) ?? [];
      return (
        (candidates.length === 1 ? candidates[0] : candidates.find((c) => c.repo === m.repo)) ??
        null
      );
    };
    return { ledgerMerges, twin };
  };

  const mergeUrl = (coordinate: string | null, prNumber: number | null): string | null =>
    coordinate && prNumber !== null ? `https://github.com/${coordinate}/pull/${prNumber}` : null;

  /**
   * One merges row, with the gate its ledger twin assigns it.
   *
   * `gate` IS ONE UNION with three shapes, and `null` is not the same as
   * unmatched:
   *   * `null` — the row has no PR number (a bare `gh pr merge`). A deliberate
   *     simplification: `buildPipelineLedger` DOES associate gates to bare merges
   *     through its block-key fallback, and this route leaves that data out until
   *     a surface needs it.
   *   * `{ matched: false }` — a PR-numbered row no ledger row claimed, so a
   *     client renders "gate not matched" rather than nothing at all.
   *   * `{ matched: true, gated, gatedBy, gates }` — the ledger's own verdict.
   */
  const mergeRow = (m: SessionMergeRow, hit: PipelineMerge | null, coordinateOf: CoordinateOf) => ({
    sessionId: m.sessionId,
    repo: m.repo,
    prNumber: m.prNumber,
    // Resolved HERE, through the merges-only map (`mergeCoordinates`). Null
    // with no PR number or for a repo it does not resolve.
    url: mergeUrl(m.prNumber === null ? null : coordinateOf(m.repo), m.prNumber),
    subject: m.subject,
    mergedAt: m.mergedAt,
    mergeOk: m.mergeOk,
    queued: m.queued,
    gate:
      m.prNumber === null
        ? null
        : hit
          ? { matched: true as const, gated: hit.gated, gatedBy: hit.gatedBy, gates: hit.gates }
          : { matched: false as const },
    // DECIDED SERVER-SIDE, so a client says "no gate data before <date>"
    // instead of rendering a merge from before the gate phrases existed as
    // unreviewed. The constant is an INSTANT (Europe/Oslo midnight, 22:00Z the
    // day before), which is why this compares against it rather than building
    // one out of a bare date.
    preStandardization: m.mergedAt < PIPELINE_RULES_STANDARDIZED,
  });

  /** `?sessions=`: every merge of the sessions asked for, each with its gate. */
  const mergesForSessions = (ids: string[]) => {
    const exports = mergeExports();
    const rows = store.mergesForSessions(ids, mergeRepoAliases, exports.prNodeIds, exportedFor(exports));
    const { twin } = gateJoin([...new Set(rows.map((r) => r.sessionId))], exports);
    const coordinateOf = mergeCoordinates(exports.owners);
    return rows.map((m) => mergeRow(m, twin(m), coordinateOf));
  };

  /**
   * `?prs=`: the merges these GitHub coordinates name, found through the ledger.
   *
   * TWO THINGS ARE CALLED A COORDINATE, so this comment names them apart. A
   * REQUEST value is `owner/repo#n` — a repo coordinate AND a PR number, which
   * `PR_COORDINATE_RE` splits into `w.coordinate` and `w.prNumber`. Everywhere
   * below, a bare "coordinate" is the REPO half, `owner/repo`: what
   * `coordinateOf` returns and what `unmapped` is about.
   *
   * THREE STEPS, and the middle one is the fix. (1) The CANDIDATES are every
   * session with a merge event carrying one of the PR numbers, in any repo —
   * `store.sessionsMergingPrs`, which does not look at the repo column at all.
   * (2) The ledger is built ONCE over them, and each of its reconciled rows is
   * mapped FORWARD to a repo coordinate (`coordinateOf`) and compared to the
   * request case-insensitively — so the repo half of the answer is the ledger's
   * own judgement rather than a raw event's spelling. (3) The rows returned are
   * the `?sessions=` rows those matched ledger rows are the twins of, so both
   * forms answer with the same row for the same merge.
   *
   * ONE ROW PER (session, MATCHED REPO COORDINATE, PR NUMBER) — the coordinate
   * is the one step (2) mapped the row's ledger twin to, never the row's own
   * raw `repo` column; and the PR number is in the key because one session can
   * merge two PRs of the SAME repo (`acme/widget#11` and `acme/widget#12`),
   * which share a session and a coordinate and are still two merges. The two
   * spellings of ONE merge share a ledger row and so share a coordinate, and
   * still collapse into one answer: the `merge-cmd` row is preferred over a
   * `squash-composed` one, because the command that RAN answers "who merged
   * this PR" better than the message that was composed, with `mergeOk` then
   * repo codepoint breaking the remaining ties so the answer is a function of
   * the rows and not of their arrival order.
   *
   * Keying on (session, PR) instead made the answer a function of the BATCH (fix
   * round 2). Two repos mint `#12` independently, so one session can merge
   * `acme/widget#12` and `acme/notes#12` — two commands, which `reconcileRepos`
   * declines to fold, so two ledger rows and two coordinates. Asked one at a
   * time each resolved; asked together they collided on `(session, 12)` and
   * `prefer`'s repo tie-break dropped one of two real merges. Keying on the raw
   * repo instead is the other wrong answer: it splits the two spellings of one
   * merge back into two rows, which is the phantom this form exists to remove.
   *
   * `unmapped` is a coordinate this box knows nothing about: neither a
   * configured `repoUrls` value nor a coordinate any candidate session's ledger
   * rows name. It is NOT "no merges found" — a configured repo with no merge of
   * that PR answers with an empty list — and it is not an error, because a
   * caller sending five coordinates must keep the four that resolved.
   */
  const mergesForCoordinates = (
    wanted: ReadonlyArray<{ raw: string; coordinate: string; prNumber: number }>,
  ) => {
    const sessionIds = store.sessionsMergingPrs(wanted.map((w) => w.prNumber));
    const exports = mergeExports();
    const { ledgerMerges, twin } = gateJoin(sessionIds, exports);
    const coordinateOf = mergeCoordinates(exports.owners);
    const asked = new Set(
      wanted.map((w) => `${w.coordinate.toLowerCase()}\u0000${w.prNumber}`),
    );
    /** Every coordinate the candidates' ledger rows name — `unmapped`'s other half. */
    const named = new Set<string>();
    /**
     * Each matched ledger row WITH the coordinate it matched — the key the
     * answer is grouped by. Carried from here rather than recomputed at the
     * grouping site so the two can never drift apart.
     */
    const matched = new Map<PipelineMerge, string>();
    for (const m of ledgerMerges) {
      const coordinate = coordinateOf(m.repo)?.toLowerCase();
      if (!coordinate) continue;
      named.add(coordinate);
      if (m.sessionId && m.prNumber !== null && asked.has(`${coordinate}\u0000${m.prNumber}`)) {
        matched.set(m, coordinate);
      }
    }
    const best = new Map<string, { row: SessionMergeRow; hit: PipelineMerge }>();
    for (const row of store.mergesForSessions(sessionIds, mergeRepoAliases, exports.prNodeIds, exportedFor(exports))) {
      const hit = twin(row);
      if (!hit) continue;
      const coordinate = matched.get(hit);
      if (coordinate === undefined) continue;
      const key = `${row.sessionId}\u0000${coordinate}\u0000${row.prNumber}`;
      const prev = best.get(key);
      if (!prev || prefer(row, prev.row) === row) best.set(key, { row, hit });
    }
    return {
      merges: [...best.values()]
        .sort(
          (a, b) =>
            cmp(a.row.mergedAt, b.row.mergedAt) ||
            cmp(a.row.sessionId, b.row.sessionId) ||
            cmp(a.row.repo, b.row.repo),
        )
        .map(({ row, hit }) => mergeRow(row, hit, coordinateOf)),
      unmapped: wanted
        .filter(
          (w) =>
            !configuredCoordinates.has(w.coordinate.toLowerCase()) &&
            !named.has(w.coordinate.toLowerCase()),
        )
        .map((w) => w.raw),
    };
  };

  /** Codepoint order — never `localeCompare`, whose answer moves with the locale. */
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  /** Which of two merges rows for one (session, PR) `?prs=` answers with. */
  const prefer = (a: SessionMergeRow, b: SessionMergeRow): SessionMergeRow => {
    const score = (m: SessionMergeRow) => (m.via === "merge-cmd" ? 0 : 2) + (m.mergeOk ? 0 : 1);
    const d = score(a) - score(b);
    return d !== 0 ? (d < 0 ? a : b) : cmp(a.repo, b.repo) <= 0 ? a : b;
  };

  table.set("/api/merges", {
    GET: async (req, q) => {
      // TWO FORMS ON ONE ROUTE, `/api/files`' rule: they answer one question
      // from two directions — "what did these sessions merge" and "who merged
      // this PR" — and share their whole response shape. EXACTLY ONE of them, so
      // a request naming both cannot silently get the answer to the other.
      //
      // BY PRESENCE, not by truthiness (fix round 1): `?sessions=x&prs=` names
      // both forms, and a `!!` test read the empty one as absent and answered
      // with the `?sessions=` answer — the exact silent-wrong-answer this check
      // exists to refuse. An empty value is a named form; it is refused below,
      // by the message for its OWN form, which is a different mistake to fix
      // than naming two.
      const sessions = q.get("sessions");
      const prs = q.get("prs");
      if ((sessions !== null) === (prs !== null)) {
        return json({ error: "exactly one of sessions= or prs= is required" }, 400);
      }
      // NO WINDOW CLAMP, unlike `/api/pipeline`'s 90 days. That route reads a
      // whole ledger and the clamp bounds the scan; this one is already bounded
      // by the session ids or coordinates it was given, and a provenance answer
      // that silently dropped a merge because it happened four months ago would
      // be worse than no answer.
      //
      // The envelope's two standardization fields are on BOTH forms: a client
      // rendering a row's `preStandardization` has to be able to name the date
      // it is about.
      const envelope = {
        limit: SESSION_IDS_MAX,
        rulesStandardized: PIPELINE_RULES_STANDARDIZED,
        rulesStandardizedDate: PIPELINE_RULES_STANDARDIZED_DATE,
      };
      if (sessions !== null) {
        const { ids, truncated } = idList(sessions);
        if (!ids.length) return json({ error: "sessions is required" }, 400);
        return json({ ...envelope, truncated, merges: mergesForSessions(ids) });
      }
      // THE SAME CAP AS `?sessions=`, and for the same reason — see `idList`,
      // whose 16 KiB header-block note applies verbatim to a list of
      // coordinates, which are longer than session ids rather than shorter.
      const { ids: coordinates, truncated } = idList(prs);
      if (!coordinates.length) return json({ error: "prs is required" }, 400);
      const wanted: Array<{ raw: string; coordinate: string; prNumber: number }> = [];
      for (const raw of coordinates) {
        const m = PR_COORDINATE_RE.exec(raw);
        // A malformed coordinate fails the WHOLE request, `jiraKey`'s rule: on
        // an accounting surface a typo must not come back as "this PR merged
        // nothing". A well-formed coordinate nothing names is `unmapped`.
        if (!m) {
          return json(
            {
              error: `"${raw}" is not a PR coordinate — the form is owner/repo#number, e.g. RuneLind/muninn#553`,
            },
            400,
          );
        }
        wanted.push({ raw, coordinate: m[1]!, prNumber: Number(m[2]) });
      }
      const { merges, unmapped } = mergesForCoordinates(wanted);
      return json({
        ...envelope,
        truncated,
        // NOT an error and not an empty answer for the whole request: a caller
        // holding five coordinates must keep the four that resolved.
        unmapped,
        merges,
      });
    },
  });

  table.set("/api/session", {
    GET: async (req, q) => {
      // Full drill-down for one session (model/hour/tag/agent slices). 400 on a
      // missing id, 404 when the session has no messages.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const detail = store.sessionDetail(id);
      if (!detail) return json({ error: "session not found" }, 404);
      return json(detail);
    },
  });
  table.set("/api/session-timeline", {
    GET: async (req, q) => {
      // Per-session waterfall for the session-detail timeline panel: the
      // main-loop span + one span per subagent.
      // 400 on a missing id, 404 when the session has no messages. `agents` are
      // already start-sorted by the store, so the client lays them out top-down
      // without re-sorting.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const timeline = store.sessionTimeline(id);
      if (!timeline) return json({ error: "session not found" }, 404);
      return json({
        sessionId: id,
        generatedAt: new Date().toISOString(),
        main: timeline.main,
        agents: timeline.agents,
      });
    },
  });
  /**
   * THE DRILL-DOWN'S PROVIDER DISPATCH, in one place because four routes make
   * the same decision and a second copy of these three conditions would be a
   * silent divergence the day one of them changed.
   *
   * Returns the session's opencode parts, or null to mean "carry on with the
   * Claude envelope you already had". All three conditions must hold:
   *
   *   1. The STORE found no Claude main-loop file for the session. This is first
   *      because it is the invariant that makes the whole feature additive: a
   *      Claude session's answer is computed by exactly the code that computed
   *      it before, byte for byte, and never reaches this helper. The list is
   *      always the DB-derived one — `sessionTranscriptFiles` for the prompt and
   *      tool routes, `sessionTranscriptFilesByStart` for the two agent routes —
   *      never the file `mainLoopFiles` may have found by PROBING THE DISK. That
   *      probe walks up from any known file of the session looking for
   *      `<sessionId>.jsonl`, so a stray transcript of that name would put the
   *      two agent routes on the Claude path while the other two stayed here:
   *      half a drill-down from each corpus, with nothing in either response
   *      saying so. (No such session exists today, and the reason is in another
   *      module: `sessionTranscriptFiles` scopes `anySourceFile` to Claude, so
   *      the probe never runs for a session whose rows are all opencode's. That
   *      is a fact about the store, not about this dispatch, which is why this
   *      does not rely on it.)
   *   2. This host has an opencode database configured (`config.opencodeDb`).
   *      The mini does not, so nothing here can change what it serves.
   *   3. The session's rows are EXACTLY opencode's — see `sessionProviders`.
   *
   * CONDITION 1 CHANGES NO ANSWER THAT 3 WOULD NOT ALSO CHANGE, and that is an
   * enumeration of the state space rather than an untested claim: a non-empty
   * file list is built from rows with `provider = 'claude'`, so it EXISTS only
   * if `sessionProviders` returns a list containing `"claude"` — which, being
   * length ≥ 1 with `"claude"` first in `PROVIDERS` order, condition 3 rejects
   * anyway. There is no session for which the two disagree, so no test can
   * distinguish dropping condition 1; what it buys is that the ordinary Claude
   * request never pays for the two `EXISTS` probes at all. Condition 3 alone IS
   * distinguishable, and is pinned: a session carrying a Claude SUBAGENT row
   * under an opencode id has an empty main-loop file list, so condition 1 lets
   * it through and only this one refuses (`opencode-drilldown-routes.test.ts`).
   *
   * FAIL-SOFT, and that is what the `catch` is for rather than tidiness: the
   * opencode database is someone else's live file and may be mid-write,
   * missing a WAL sidecar, or gone. Any of those must degrade to the
   * `no-transcript` envelope the routes served before this existed, never to a
   * 500 on a session page. A session opencode itself has DELETED reaches the
   * same place through `found: false`.
   */
  /** Sessions already warned about, so a refresh loop logs once, not per hit. */
  const warnedOpencodeReads = new Set<string>();
  const opencodeParts = (
    sessionId: string,
    claudeFiles: string[],
    // The handoff route swaps in its targeted read (`readOpencodeHandoffParts`);
    // the dispatch and the fail-soft stay this function's.
    reader: (dbPath: string, sessionId: string) => OpencodeSessionRead = (dbPath, sid) =>
      readOpencodeSessionParts(dbPath, sid, { byteBudget: opencodePartByteBudget }),
  ): OpencodeSessionRead | null => {
    if (claudeFiles.length || !opencodeDbPath) return null;
    const providers = store.sessionProviders(sessionId);
    if (providers.length !== 1 || providers[0] !== OPENCODE_PROVIDER) return null;
    try {
      const read = reader(opencodeDbPath, sessionId);
      return read.found ? read : null;
    } catch (err) {
      // Once per session per process. A broken configuration is one fact, and a
      // reader refreshing a session page turns it into a line per request.
      if (!warnedOpencodeReads.has(sessionId)) {
        warnedOpencodeReads.add(sessionId);
        console.warn(
          `[opencode] drill-down read failed for ${sessionId}: ` +
            String((err as Error)?.message ?? err),
        );
      }
      return null;
    }
  };

  /**
   * Is this session one the opencode reader would serve — the dispatch's
   * conditions 2 and 3, without the read?
   *
   * The per-agent routes need the ANSWER without the parts: they do not serve a
   * child's transcript, they only need to know whether a missing Claude agent
   * file means "wrong request" (404) or "this corpus, not served" (an envelope).
   */
  const isOpencodeSession = (sessionId: string): boolean => {
    if (!opencodeDbPath) return false;
    const providers = store.sessionProviders(sessionId);
    return providers.length === 1 && providers[0] === OPENCODE_PROVIDER;
  };

  table.set("/api/session-prompts", {
    GET: async (req, q) => {
      // Every prompt of one session (typed, or a peer session's message as
      // `kind: "peer"` with `from`), in full, read on demand from
      // the transcript files the scanner indexed (the DB stores only the
      // truncated title). 400 on a missing id, 404 when the session has no
      // messages at all; every other failure is a 200 with `available: false`
      // and a `reason`, so the client can say WHY there is nothing to show.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };
      const oc = opencodeParts(id, files);
      if (oc) {
        // opencode's prompts, out of its `part` table, in the SAME envelope —
        // so the client's renderer, which consumes this JSON and never a
        // transcript, is unchanged. `filesMissing` is 0 rather than absent
        // because the field is not optional and 0 is the truth: nothing was
        // missing; there are no files.
        const read = opencodePrompts(oc);
        const truncation = { byBytes: read.byBytes, byCount: read.byCount };
        // The same three-way reason the Claude read gives, minus `file-missing`
        // — a read that got here HAS its source open, so "the transcript aged
        // out" is not a state this branch can be in.
        const reason = read.prompts.length
          ? undefined
          : read.byBytes || read.byCount
            ? "truncated"
            : "no-prompts";
        // Cost bucketing is provider-blind (`sessionMessageRows` is), and it is
        // gated on exactly what it is gated on for Claude: a list missing
        // history ANYWHERE would fold one prompt's work into a neighbour's.
        const buckets =
          read.byBytes || read.prompts.length === 0
            ? null
            : bucketPromptCosts(read.prompts, store.sessionMessageRows(id));
        return json({
          ...base,
          available: read.prompts.length > 0,
          ...(reason ? { reason } : {}),
          truncation,
          filesMissing: 0,
          ...(buckets ? { preFirstPrompt: buckets.preFirstPrompt } : {}),
          ...(read.byBytes ? { costUnavailable: "incomplete-prompt-list" } : {}),
          prompts: read.prompts.map((p, i) => ({
            ...p,
            cost: buckets ? buckets.perPrompt[i] : null,
          })),
        });
      }
      let toRead = files;
      if (!toRead.length) {
        // No main-loop rows — but the transcript is usually still on disk (a
        // session whose every usage row belongs to a subagent). Probe for it
        // before declaring there is nothing to read.
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (!found) {
          return json({
            ...base,
            available: false,
            reason: "no-transcript",
            truncation: { byBytes: false, byCount: false },
            filesMissing: 0,
            prompts: [],
          });
        }
        toRead = [found];
      }

      const read = await collectSessionPrompts(toRead, id, { sourceBase });
      const truncation = { byBytes: read.byBytes, byCount: read.byCount };
      let reason: string | undefined;
      if (!read.prompts.length) {
        if (read.filesRead === 0) {
          // Every file is gone/unreadable — the transcripts aged out.
          reason = "file-missing";
        } else if (read.byBytes || read.byCount || read.filesMissing > 0) {
          // Read only part of the history and found nothing in it: "couldn't
          // read far enough", NOT "no prompts were typed".
          reason = "truncated";
        } else {
          // Fully read, genuinely no typed prompts — common (~6% of sessions
          // are bot-driven, every user turn an injected block we drop).
          reason = "no-prompts";
        }
      }
      // Per-prompt cost of the work that FOLLOWED each prompt, bucketed from the
      // session's usage rows. Gated on the prompt list being complete: a skipped
      // oversized file or an unreadable one can drop prompts ANYWHERE in the
      // timeline, which silently folds their work into a neighbour's bucket.
      // `byCount` is deliberately not gated — it only sheds the OLDEST prompts,
      // leaving the surviving windows intact; the shed history's rows land in
      // `preFirstPrompt`, which the client renders visibly.
      // With no prompts there is nothing to attribute work TO, and the client
      // renders the "no prompts" message instead of any cost column — so skip
      // the whole row scan (~20% of sessions are bot-driven `no-prompts`).
      const incomplete = truncation.byBytes || read.filesMissing > 0;
      const buckets =
        incomplete || read.prompts.length === 0
          ? null
          : bucketPromptCosts(read.prompts, store.sessionMessageRows(id));
      return json({
        ...base,
        available: read.prompts.length > 0,
        ...(reason ? { reason } : {}),
        truncation,
        filesMissing: read.filesMissing,
        ...(buckets ? { preFirstPrompt: buckets.preFirstPrompt } : {}),
        ...(incomplete ? { costUnavailable: "incomplete-prompt-list" } : {}),
        prompts: read.prompts.map((p, i) => ({
          ...p,
          cost: buckets ? buckets.perPrompt[i] : null,
        })),
      });
    },
  });
  table.set("/api/session-handoff", {
    GET: async (req, q) => {
      // The session's own handoff prompt: the newest `handoff` fence its
      // assistant prose printed, verbatim — see `extractHandoffFence` for the
      // contract with the `checkpoint-handoff` skill and for why a message that
      // merely QUOTES the fence states nothing.
      //
      // ITS OWN ENDPOINT, and the reason is not latency. The client fetches it
      // inside the same `Promise.allSettled` as the prompts and the timeline, so
      // the page blocks on the SLOWEST of the four — a second request is free
      // only while it is not that one, which is a measurement, not a property.
      // It holds here by a wide margin: on the biggest transcripts on this box
      // this route runs 13-15 ms against `/api/session-prompts`' 21-169 ms over
      // the same files (see `HANDOFF_WINDOW_LADDER`, which carries the numbers).
      //
      // What actually earns the separate pass is that the two reads DISAGREE
      // ABOUT WHAT INCOMPLETE MEANS. `collectSessionPrompts` spends a 256 MB
      // budget at whole-file granularity and SKIPS a file that does not fit; a
      // handoff in that file would vanish with nothing in the envelope able to
      // say a fence had been missed. This read is tail-first and reports its own
      // shortfall as `truncated`, which is a different fact about a different
      // window. Folding them would make one of the two answers a lie.
      //
      // Same status contract as `/api/session-prompts`: 400 without an id, 404
      // for an unknown session, and every other outcome a 200 carrying
      // `available` + a `reason`.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };
      const oc = opencodeParts(id, files, readOpencodeHandoffParts);
      if (oc) {
        // opencode's arm, in the Claude arm's envelope, so the client's panel
        // renders it unchanged. `ranBy` joins on `message_text`, which holds
        // Claude prompts only: it finds a Claude session that pasted this
        // handoff, never an opencode one.
        const got = opencodeHandoff(oc);
        // Constant: `readOpencodeHandoffParts` has no byte budget to run out of.
        const scan = { truncation: { byBytes: false }, filesMissing: 0 };
        if (got.text !== null) {
          return json({
            ...base,
            available: true,
            handoff: got.text,
            ...(got.timestamp ? { timestamp: got.timestamp } : {}),
            ranBy: store.handoffRuns(id, got.text, got.timestamp),
            ...scan,
          });
        }
        return json({ ...base, available: false, reason: "no-handoff", ...scan });
      }
      let toRead = files;
      if (!toRead.length) {
        // No main-loop rows — the transcript is usually still on disk anyway,
        // exactly as the prompts route probes for it.
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (!found) return json({ ...base, available: false, reason: "no-transcript" });
        toRead = [found];
      }

      const read = await collectSessionHandoff(toRead, id, { sourceBase });
      // `filesMissing` and `truncation` ride on EVERY branch, exactly as
      // `/api/session-prompts` and `/api/session-tools` publish theirs: they are
      // the only thing that lets a client tell a complete answer from a partial
      // one, and that distinction survives on the success branch too — see
      // below.
      const scan = { truncation: { byBytes: read.truncated }, filesMissing: read.filesMissing };
      if (read.text !== null) {
        return json({
          ...base,
          available: true,
          handoff: read.text,
          ...(read.timestamp ? { timestamp: read.timestamp } : {}),
          // WHO RAN IT. "Did I already paste this?" is the question a handoff
          // panel gets asked most, and the DB can answer it: the sessions
          // whose prompt (typed or peer) opens with this text (`handoffRuns`). Empty
          // means no transcript on this box shows a run — not that none
          // happened somewhere unsynced.
          ranBy: store.handoffRuns(id, read.text, read.timestamp ?? null),
          // A HIT CAN STILL BE STALE. `truncated` here means a NEWER transcript
          // file was cut short or missing, so this fence is the newest of what
          // was readable rather than the newest there is — see
          // `CollectedHandoff.truncated`, where the resumed-session case that
          // produced it is written down. Publishing it is what lets the panel
          // say so instead of presenting a previous phase's prompt as current.
          ...scan,
        });
      }
      // WHY there is nothing. The client renders no panel for any of these — but
      // the reason is what makes a support question answerable, and it is what
      // distinguishes "this session printed no handoff" from "we could not read
      // far enough to say".
      //
      // `filesMissing > 0` FOLDS INTO `truncated`, which is the rule
      // `/api/session-prompts` states two routes up ("read only part of the
      // history and found nothing in it: couldn't read far enough, NOT no
      // prompts were typed"). Without it a resumed session whose newest
      // transcript aged off disk, and whose surviving parent reads clean, would
      // answer `no-handoff` — asserting the one thing the data cannot support.
      const reason =
        read.filesRead === 0
          ? "file-missing"
          : read.truncated || read.filesMissing > 0
            ? "truncated"
            : "no-handoff";
      return json({ ...base, available: false, reason, ...scan });
    },
  });
  table.set("/api/session-tools", {
    GET: async (req, q) => {
      // The MAIN LOOP's tool histogram for one session, read on demand from the
      // same transcript files as `/api/session-prompts` but in its own pass (see
      // `collectSessionTools`). The client fetches this AFTER first paint, so it
      // never delays the drill-down. Same status contract as the prompts route:
      // 400 without an id, 404 for an unknown session, everything else a 200
      // with `available` + a `reason`.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };
      const oc = opencodeParts(id, files);
      if (oc) {
        // Same withholding rule as the Claude read below: a histogram counted
        // off PART of a session undercounts every tool with nothing in the
        // numbers to say so, so it is omitted rather than shown.
        return json({
          ...base,
          available: true,
          ...(oc.byBytes
            ? { toolCountsUnavailable: "incomplete-transcript-read" }
            : { mainToolCounts: opencodeToolCounts(oc) }),
          truncation: { byBytes: oc.byBytes },
          filesMissing: 0,
        });
      }
      let toRead = files;
      if (!toRead.length) {
        // No main-loop rows — the transcript is usually still on disk anyway.
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (!found) {
          return json({
            ...base,
            available: false,
            reason: "no-transcript",
            // `mainToolCounts` is OMITTED, as in every other unavailable
            // branch: `{}` is the positive statement "the main loop called no
            // tools", which is not what "there is no transcript" means.
            truncation: { byBytes: false },
            filesMissing: 0,
          });
        }
        toRead = [found];
      }

      const read = await collectSessionTools(toRead, id, { sourceBase });
      // A histogram read from PART of a transcript silently undercounts every
      // tool, and nothing in the numbers says so — so it is withheld entirely
      // rather than shown as if it were the session's real total. (There is no
      // `byCount` here: a histogram has no list to shed.)
      const incomplete = read.byBytes || read.filesMissing > 0;
      return json({
        ...base,
        available: read.filesRead > 0,
        ...(read.filesRead === 0 ? { reason: "file-missing" } : {}),
        ...(incomplete
          ? { toolCountsUnavailable: "incomplete-transcript-read" }
          : { mainToolCounts: read.mainToolCounts }),
        truncation: { byBytes: read.byBytes },
        filesMissing: read.filesMissing,
      });
    },
  });
  /**
   * The ordered transcript file list a MAIN-LOOP feed is read from — the one
   * definition, called by both `/api/session-agent` and
   * `/api/session-agent-step`.
   *
   * Shared rather than spelled twice because the two routes must derive the
   * IDENTICAL line sequence: a step index is only meaningful if the list it was
   * read off and the expand that resolves it are folding the same lines in the
   * same order. A second copy of these three rules would be a silent
   * off-by-N in the sheet the day one of them drifted.
   *
   * EARLIEST-STARTING first (`sessionTranscriptFilesByStart`): a feed reads
   * forwards, so it wants the file the session opened with, and NOT
   * `sessionTranscriptFiles`, whose newest-activity order is what makes a byte
   * budget drop the oldest prompts.
   *
   * An empty list is NOT an unknown session, and the reason is not the one an
   * earlier version of this comment gave: `messages.source_file` is `NOT NULL`
   * (0 null rows on this box), so no row is filtered out for predating the
   * column. The real empty case is a session with no `agent_id IS NULL` rows at
   * all — every row belongs to a subagent, so a main-loop file list is empty
   * while `<sessionId>.jsonl` may be sitting on disk (123 real sessions, and
   * fixtures `k3`/`k5`). So: ask for the ordered list first, and only when it
   * comes back empty pay for the membership probe and the disk fallback — one
   * query on the ordinary path, and the caller answers a fail-soft 200 rather
   * than a 404 when the probe says the session is real but nothing was found.
   *
   * `exists` is that membership check and the only 404 in main mode — the same
   * probe `/api/session-prompts`, `/api/session-tools` and
   * `/api/session-handoff` 404 on.
   */
  const mainLoopFiles = async (
    sessionId: string,
  ): Promise<{ exists: boolean; files: string[]; dbFiles: string[] }> => {
    const files = store.sessionTranscriptFilesByStart(sessionId);
    // Files means rows, and rows mean the session exists — no probe needed.
    if (files.length) return { exists: true, files, dbFiles: files };
    const { exists, anySourceFile } = store.sessionTranscriptFiles(sessionId);
    if (!exists) return { exists: false, files: [], dbFiles: [] };
    const found = await findSessionTranscript(anySourceFile, sessionId, sourceBase);
    // `dbFiles` stays empty even when the probe found something: it is what the
    // STORE knows, and the provider dispatch reads it rather than `files` so
    // that a stray `<sessionId>.jsonl` cannot send these two routes down a
    // different path than the other two. See the dispatch comment.
    return { exists: true, files: found ? [found] : [], dbFiles: [] };
  };
  /**
   * The main-loop envelope for a read that never happened: `mainLoopFiles` found
   * nothing to open, so there is no `MainLoopFeed` to take the fields off.
   *
   * Written once, and as a `MainLoopFeed`, because both routes need it and the
   * alternative — a hand-spelled `?? default` per field at each of them — is nine
   * copies of "the zero of this envelope" that the compiler cannot check against
   * the type they are standing in for.
   */
  const emptyMainLoopFeed = (reason: string): MainLoopFeed => ({
    available: false,
    reason,
    steps: [],
    files: [],
    // Prototype-less like every tool histogram here — this one is empty, but the
    // shape a client gets must not depend on which branch produced it.
    toolCounts: Object.create(null),
    errors: 0,
    thinkTurns: 0,
    result: null,
    resultTruncated: false,
    truncation: { byBytes: false },
    filesMissing: 0,
    filesRead: 0,
  });

  /**
   * The per-agent envelope for an opencode session's subagent.
   *
   * Not a 404, and not a transcript either. The ingest files a child session's
   * rows under the root with the child's session id as `agent_id`, so the
   * timeline draws a clickable bar for it — 25 of 78 live opencode sessions have
   * at least one. `sessionAgentSourceFile` is Claude-scoped (it returns a path a
   * Claude reader parses), so every one of those bars opened a sheet that
   * answered `404 {"error":"agent not found in session"}`: an error dialog for a
   * bar the page itself drew.
   *
   * The honest answer is the same one the main loop gives when there is nothing
   * to read — `available: false` with a reason — because the agent IS there and
   * this build does not serve its parts. What it costs to serve them properly is
   * in `docs/session-drilldown.md`.
   */
  const OPENCODE_AGENT_REASON = "opencode-agent-not-served";
  const opencodeAgentEnvelope = (agentId: string) => ({
    agentId,
    prompt: null,
    result: null,
    // Prototype-less, like every tool histogram here.
    toolCounts: Object.create(null) as Record<string, number>,
    available: false,
    reason: OPENCODE_AGENT_REASON,
    promptTruncated: false,
    resultTruncated: false,
  });

  table.set("/api/session-agent", {
    GET: async (req, q) => {
      // ONE subagent's delegation prompt + final report + tool histogram, read
      // on demand from that agent's own transcript (the timeline fetches this
      // lazily per clicked bar — never in bulk). 400 on a missing param, 404
      // when the session has no rows for the agent (which is also the
      // session-membership check: a few agent ids recur across sessions).
      // Everything else is a fail-soft 200 with `available` + `reason`.
      //
      // `?steps=1` ADDS the agent sheet's activity feed to the same response;
      // without it the payload is byte-identical to what it has always been.
      // One route rather than two because the sheet needs both halves at once
      // and the client caches the pair on one predicate (`available` AND a
      // non-null `result` — a merged response that dropped `result` would be
      // cached forever as "no report"), so splitting them would buy a second
      // round trip and a cross-response finality rule nobody wants to own.
      //
      // `agent=main` asks the same two questions about the MAIN LOOP instead of
      // a subagent, so the sheet can open on it without a second fetch path.
      // Answered in ONE fused pass (`collectMainLoopFeed`) rather than by the
      // two concurrent collectors below: on a main transcript those are two
      // whole-file reads of the same megabytes, and the only thing the detail
      // half owns that the steps read does not produce is the delegation
      // prompt, which the main loop does not have.
      const id = q.get("id");
      const agentId = q.get("agent");
      if (!id) return json({ error: "id is required" }, 400);
      if (!agentId) return json({ error: "agent is required" }, 400);
      const wantSteps = q.get("steps") === "1";
      if (agentId === MAIN_LOOP_AGENT) {
        const { exists, files, dbFiles } = await mainLoopFiles(id);
        // The sentinel changes WHICH history is read, not the status contract:
        // an unknown session is still a 404, the same one every other session
        // route answers. Everything past this point is a fail-soft 200.
        if (!exists) return json({ error: "session not found" }, 404);
        // The opencode branch produces the SAME `MainLoopFeed` out of `part`
        // rows, so everything below this line — the detail envelope, the
        // `?steps=1` merge, `stepsReason` — is provider-blind.
        const oc = opencodeParts(id, dbFiles);
        const read = oc
          ? opencodeMainFeed(oc, { skipPreviews: !wantSteps })
          : files.length
            ? await collectMainLoopFeed(files, id, {
                sourceBase,
                byteBudget: mainLoopByteBudget,
                // Without `?steps=1` this response ships no feed, so the collector
                // skips the preview machinery entirely rather than capping and
                // serializing text nothing will read.
                skipPreviews: !wantSteps,
              })
            : // No file to read at all — the store has main-loop rows whose files
              // are all subagents' and nothing matching on disk. Same
              // `no-transcript` reason `/api/session-prompts` and
              // `/api/session-tools` give.
              emptyMainLoopFeed("no-transcript");
        const reason = read.reason;
        const detail = {
          agentId,
          // No delegation prompt exists for the main loop: it was not
          // delegated. Null rather than absent, so the field means the same
          // thing it does for an agent whose prompt could not be recovered.
          prompt: null,
          result: read.result,
          toolCounts: read.toolCounts,
          available: read.available,
          ...(reason === undefined ? {} : { reason }),
          promptTruncated: false,
          resultTruncated: read.resultTruncated,
          truncation: read.truncation,
          filesMissing: read.filesMissing,
          filesRead: read.filesRead,
        };
        if (!wantSteps) return json(detail);
        return json({
          ...detail,
          steps: read.steps,
          files: read.files,
          ...(read.filesPrefix === undefined ? {} : { filesPrefix: read.filesPrefix }),
          errors: read.errors,
          thinkTurns: read.thinkTurns,
          ...(read.textOmitted ? { textOmitted: read.textOmitted } : {}),
          // Mirrors `reason` rather than carrying a second story: with one fused
          // collector there is only one read, so "why is there no feed" and
          // "why is there no report" have the same answer. Set ONLY when there
          // is no feed at all — a partial read stays silent here and says so
          // with `truncation.byBytes`, because the client reads a present
          // `stepsReason` as "these counts are not knowable" and would drop the
          // steps and files it does have.
          ...(reason === undefined ? {} : { stepsReason: reason }),
        });
      }
      const file = store.sessionAgentSourceFile(id, agentId);
      if (!file) {
        // An agent the session HAS, whose transcript this build cannot reach:
        // an envelope. Anything else — including an agent id belonging to some
        // other session — is still the wrong request it always was.
        if (isOpencodeSession(id) && store.sessionHasAgent(id, agentId)) {
          const envelope = opencodeAgentEnvelope(agentId);
          return json(
            wantSteps
              ? {
                  ...envelope,
                  steps: [],
                  files: [],
                  errors: 0,
                  thinkTurns: 0,
                  stepsReason: OPENCODE_AGENT_REASON,
                }
              : envelope,
          );
        }
        return json({ error: "agent not found in session" }, 404);
      }
      if (!wantSteps) {
        const detail = await collectAgentDetail(file, id, agentId, { sourceBase });
        return json({ agentId, ...detail });
      }
      // Two passes over one file, run together: the prompt/report read is what
      // every bar click already costs, and the feed read is a different fold of
      // the same lines. Merging them into one collector would make the cheap,
      // always-fired half pay for the expensive, rarely-opened one.
      const [detail, steps] = await Promise.all([
        collectAgentDetail(file, id, agentId, { sourceBase }),
        collectAgentSteps(file, id, agentId, { sourceBase }),
      ]);
      // Merged FIELD BY FIELD, never `{...detail, ...steps}`: the two collectors
      // share four key names and mean different things by them, so a spread let
      // the second half silently answer the first half's question. Both failures
      // are real and reproduced — a fallback agent whose prompt was recovered
      // from its launching Task call got the steps half's
      // `reason: "no-agent-lines-in-transcript"` stamped next to that prompt, and
      // an agent-file agent with 892 steps kept the detail half's
      // `reason: "no-prompt-in-agent-file"` next to a full feed. One `reason` key
      // cannot serve "why is there no prompt" and "why is there no feed".
      //
      // So the DETAIL half is authoritative for everything it owns, including
      // `toolCounts` (the two collectors' histograms agreed on 297 of 297 real
      // agents, so this is a tie-break, not a correction), and the steps half's
      // own reason rides separately as `stepsReason` — set only when it HAS one,
      // which is the "no steps to show" state the client keys on.
      return json({
        agentId,
        ...detail,
        steps: steps.steps,
        files: steps.files,
        ...(steps.filesPrefix === undefined ? {} : { filesPrefix: steps.filesPrefix }),
        errors: steps.errors,
        thinkTurns: steps.thinkTurns,
        ...(steps.textOmitted ? { textOmitted: steps.textOmitted } : {}),
        ...(steps.reason === undefined ? {} : { stepsReason: steps.reason }),
      });
    },
  });
  table.set("/api/session-agent-step", {
    GET: async (req, q) => {
      // ONE step of the feed above, at full length — what the sheet fetches when
      // the reader expands a truncated tool input or result. Deliberately a
      // fresh read of the transcript every time rather than a fatter list
      // payload: the list ships 600-char previews for hundreds of steps, and the
      // handful a reader actually opens are not worth carrying in all of them.
      // Same param contract, same 400/404 semantics and same
      // `sessionAgentSourceFile` membership check as `/api/session-agent`.
      const id = q.get("id");
      const agentId = q.get("agent");
      const rawStep = q.get("step");
      if (!id) return json({ error: "id is required" }, 400);
      if (!agentId) return json({ error: "agent is required" }, 400);
      if (rawStep === null || rawStep.trim() === "")
        return json({ error: "step is required" }, 400);
      // Matched on the RAW STRING, not on what `Number()` makes of it: a client
      // bug must not become a silent answer about a different step. The rule
      // (and why each rejected form matters) lives on `positiveIntParam`, which
      // `/api/recent-series?bucket=` shares.
      const index = positiveIntParam(rawStep);
      if (index === null)
        return json({ error: "step must be a non-negative integer" }, 400);
      if (agentId === MAIN_LOOP_AGENT) {
        // Same sentinel, same file list, same collector as `/api/session-agent`
        // above — which is the whole point of `mainLoopFiles` being one
        // function: `index` here has to select the step the LIST at that index
        // showed.
        const { exists, files, dbFiles } = await mainLoopFiles(id);
        if (!exists) return json({ error: "session not found" }, 404);
        // Same dispatch as the list route, and it has to be: `index` here
        // selects the step the LIST at that index showed, so both routes must
        // fold the same source into the same sequence.
        const oc = opencodeParts(id, dbFiles);
        const read = oc
          ? opencodeMainFeed(oc, { fullStep: index })
          : files.length
            ? await collectMainLoopFeed(files, id, {
                sourceBase,
                fullStep: index,
                byteBudget: mainLoopByteBudget,
              })
            : emptyMainLoopFeed("no-transcript");
        const reason = read.reason;
        return json({
          agentId,
          index,
          available: read.available,
          ...(reason === undefined ? {} : { reason }),
          ...(read.filesPrefix === undefined ? {} : { filesPrefix: read.filesPrefix }),
          truncation: read.truncation,
          filesMissing: read.filesMissing,
          filesRead: read.filesRead,
          step: read.steps[index] ?? null,
        });
      }
      const file = store.sessionAgentSourceFile(id, agentId);
      if (!file) {
        // Same split as `/api/session-agent` above, and it has to be: a sheet
        // that opened on an envelope must not have its expand answer 404.
        if (isOpencodeSession(id) && store.sessionHasAgent(id, agentId))
          return json({
            agentId,
            index,
            available: false,
            reason: OPENCODE_AGENT_REASON,
            step: null,
          });
        return json({ error: "agent not found in session" }, 404);
      }
      const read = await collectAgentSteps(file, id, agentId, {
        sourceBase,
        fullStep: index,
      });
      // An index past the end is `step: null`, not a 404: the list it came from
      // is a snapshot of a file that is still being written, so "that step is
      // not there (yet)" is an ordinary answer and not a wrong request.
      return json({
        agentId,
        index,
        available: read.available,
        ...(read.reason === undefined ? {} : { reason: read.reason }),
        // The same prefix the list computed, because the step's `path` was
        // shortened by it — without this a deep-linked step says `store.ts` and
        // there is nothing in the response that says which `store.ts`.
        ...(read.filesPrefix === undefined ? {} : { filesPrefix: read.filesPrefix }),
        step: read.steps[index] ?? null,
      });
    },
  });
  table.set("/api/session-agent-previews", {
    GET: async (req, q) => {
      // One line of every subagent's delegation prompt, for the timeline's bar
      // labels. Fetched ONCE per session-detail page after first paint (the bars
      // are already on screen by then), never per bar — that is what
      // /api/session-agent above is for. Fail-soft throughout: an agent with no
      // readable prompt is simply absent from `previews`.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const files = store.sessionAgentFiles(id);
      // Two sources, best first. The launching call's `description` is what the
      // caller actually wrote to tell one fan-out agent from another; the head
      // of the delegation prompt is the fallback, and on a fan-out it is often
      // the SAME paragraph of boilerplate for every agent. Both passes run
      // together — the parent transcript and the agent files are different
      // files, so there is nothing to serialise.
      const [described, fromPrompts] = await Promise.all([
        collectAgentDescriptions(store.sessionTranscriptFiles(id).files, id, {
          sourceBase,
        }),
        collectAgentPromptPreviews(files, id, { sourceBase }),
      ]);
      const previews: Record<string, string> = Object.create(null);
      for (const [agentId, text] of Object.entries(fromPrompts)) previews[agentId] = text;
      for (const [agentId, text] of Object.entries(described)) previews[agentId] = text;
      return json({ sessionId: id, previews });
    },
  });
  table.set("/api/session-titles", {
    GET: async (req, q) => {
      // Longer session-list titles than the stored ones, for the project page's
      // Sessions tab. `session_meta.title` is capped at SESSION_TITLE_MAX (120)
      // AT SCAN TIME and written first-wins, so raising the constant would
      // only help sessions ingested afterwards; the existing rows would stay
      // short until a re-scan, which this repo does not do casually (cursor
      // resets have corrupted host labels before). So this re-reads the first
      // prompt line per session instead — HEAD-scanned with an early exit at
      // the first match, which is a few KB per session, not the ~100 MB file.
      // The client fires it AFTER first paint and upgrades the rows in place.
      //
      // `?provider=` ON THE SAME TERMS AS `/api/sessions`, which is not a
      // symmetry argument: this route upgrades THAT route's rows, and the two
      // pick their top-N with the same `store.sessions` call. A provider on one
      // and not the other is two different top-Ns — a title keyed to a session
      // the list never showed, and the sessions it did show left short. So the
      // ABSENT param stays blind here too (its default is the list's default),
      // an unknown one is the same 400 as everywhere, and the client sends the
      // active provider explicitly.
      const rawProvider = q.get("provider");
      if (rawProvider !== null && !isProvider(rawProvider)) {
        return json({ error: PROVIDER_ERROR }, 400);
      }
      const project = q.get("project") ?? undefined;
      const limit = clampInt(q.get("limit"), 50, 1, 200);
      const maxChars = clampInt(q.get("chars"), 300, 60, 2000);

      // NOTHING TO UPGRADE UNDER ANOTHER PROVIDER, answered before any I/O. The
      // upgrade re-reads the first typed line out of a CLAUDE TRANSCRIPT, and an
      // opencode session has none: its rows come from opencode's own SQLite, and
      // `sessionTranscriptFilesByStart` is Claude-only in SQL, so every scan
      // would resolve no file and every answer would be the same empty map — at
      // the price of a query per session. The stored title (written at ingest
      // from that database, not truncated by a head scan) is already the whole
      // title, so "no upgrades" is the honest answer and not a degraded one.
      if (rawProvider !== null && !hasClaudeQuota(rawProvider)) {
        return json({ project: project ?? null, titles: {} });
      }
      const sessions = store.sessions({ project, limit, provider: rawProvider ?? undefined });

      // Decoded CHARACTERS of complete lines, not bytes off the wire — the same
      // unit (and the same reasoning) as PREVIEW_HEAD_CHARS. A first prompt this
      // far into a transcript is not the first prompt.
      const TITLE_HEAD_CHARS = 256 * 1024;
      const headTitle = async (
        sessionId: string,
      ): Promise<{ text: string; peer: boolean } | null> => {
        // The EARLIEST-STARTING file, not the newest-activity one: the upgraded
        // title must be the same prompt `session_meta.title` holds, only longer,
        // or a resumed session's row would change its mind about what it was
        // when this lands. See `sessionTranscriptFilesByStart`.
        const file = store.sessionTranscriptFilesByStart(sessionId)[0];
        if (!file) return null;
        let found: { text: string; peer: boolean } | null = null;
        await headScan(
          file,
          (line) => {
            const entry = parseEntry(line) as { sessionId?: string } | null;
            if (!entry || entry.sessionId !== sessionId) return false;
            const title = firstUserTitleFromEntry(entry, maxChars);
            if (!title) return false;
            found = title;
            return true;
          },
          { budgetChars: TITLE_HEAD_CHARS, sourceBase },
        );
        return found;
      };

      // #213's upgrade, with two refusals. A RENAMED session (its `/rename`
      // name is what the list shows, `pickDisplayName`) is not upgraded: the
      // longer line would replace the name. And a head line a PEER sent never
      // replaces a stored title the user typed: since peers became a title
      // source, a session pinged by another one before its first typed turn
      // has the peer message at its head (34e229d1: stored "Please check
      // edit…", head "Heads-up from muninn-1f…"). The store keeps no title
      // origin, so a stored title counts as typed unless the peer line extends
      // it (ellipsis dropped), as a title harvested from that line does.
      // Everything else upgrades as before, a `/command` head line included.
      const names = store.sessionNames(sessions.map((s) => s.sessionId));
      const titles: Record<string, string> = Object.create(null);
      await mapPool(sessions, PREVIEW_CONCURRENCY, async (s) => {
        const name = names.get(s.sessionId);
        if (name?.renamed) return;
        const head = await headTitle(s.sessionId);
        if (!head) return;
        const stored = name?.promptTitle ?? null;
        if (head.peer && stored !== null && !head.text.startsWith(stored.replace(/…$/, ""))) return;
        titles[s.sessionId] = head.text;
      });
      return json({ project: project ?? null, titles });
    },
  });
  table.set("/api/session-extras", {
    GET: async (req, q) => {
      // Two facts the store does not carry, read on demand off the transcripts:
      //   - `aiTitle`: Claude Code's own short session title (`type:"ai-title"`
      //     lines in the main transcript), a far better H1 than the first 120
      //     characters of the opening prompt.
      //   - the reasoning-effort mix per timeline row, from the top-level
      //     `effort` field assistant lines carry.
      // Neither becomes a column: a new column only holds data for rows scanned
      // AFTER it exists, and backfilling means a cursor reset — which has
      // corrupted host labels on this box before. So this reads them, and the
      // client fires it AFTER first paint (see webclient.ts) because the main
      // transcript reaches ~100 MB.
      //
      // INCOMPLETENESS IS SCOPED PER READ, not per response, and that is the
      // one thing to preserve here. The obvious port of `/api/session-tools`'
      // `byBytes || filesMissing > 0` over the SUMMED counters would let a
      // single aged-out `agent-<id>.jsonl` — one of up to 363 — suppress a
      // main-loop effort map that was read perfectly. `sessionAgentFiles`
      // returns a resolved PATH, not a proven-present file, so that is the
      // COMMON case on old sessions, not a corner. Hence: `main` keyed on the
      // main read alone, each agent entry on its own read, and the summed
      // counters kept as diagnostics only.
      const id = q.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const { exists, files, anySourceFile } = store.sessionTranscriptFiles(id);
      if (!exists) return json({ error: "session not found" }, 404);

      const base = { sessionId: id, generatedAt: new Date().toISOString() };

      // Same main-transcript fallback as `/api/session-prompts` and
      // `/api/session-tools`: 123 real sessions have no `agent_id IS NULL` rows
      // at all while `<sessionId>.jsonl` is sitting right there on disk, and
      // without this they would answer `aiTitle: null` having opened nothing.
      let mainFiles = files;
      if (!mainFiles.length) {
        const found = await findSessionTranscript(anySourceFile, id, sourceBase);
        if (found) mainFiles = [found];
      }

      // No main transcript at all: answer BEFORE touching the agent pool, the
      // same early return the two sibling routes make. Reading up to 363 agent
      // files to then say `available: false` burns the whole budget for a
      // response whose shape the README does not describe — nothing paints a
      // per-agent effort mix on a page that has no main-loop row.
      if (!mainFiles.length) {
        return json({
          ...base,
          available: false,
          reason: "no-transcript",
          aiTitle: null,
          // `main` OMITTED, and no `effortUnavailable`: there was no read to be
          // incomplete. Exactly the sibling routes' no-transcript branch.
          mainFilesRead: 0,
          mainByBytes: false,
          agents: {},
          truncation: { byBytes: false },
          filesMissing: 0,
          filesRead: 0,
        });
      }

      // One file per subagent, over a pool of PREVIEW_CONCURRENCY — NOT a
      // `Promise.all` over every agent, which on the 363-agent session of this
      // corpus would open 364 concurrent streams per page load.
      const agentFiles = store.sessionAgentFiles(id);
      const agents: Record<string, Record<string, number>> = Object.create(null);
      // Filled from INSIDE the worker (as `collectAgentPromptPreviews` does), so
      // there is no sparse array to reconcile afterwards.
      let agentsMissing = 0;
      let agentsRead = 0;
      let agentsByBytes = false;
      const agentWorker = async (a: { agentId: string; file: string }) => {
        let read: CollectedEfforts;
        try {
          read = await collectSessionEfforts([a.file], null, {
            byteBudget: AGENT_EFFORT_BUDGET,
            rawCeiling: AGENT_EFFORT_RAW_CEILING,
            sourceBase,
          });
        } catch {
          // The stated contract is that one unreadable agent is ABSENT, not a
          // 500 for the whole page. `streamTranscriptFiles` swallows the
          // ordinary failures itself, so reaching here means something outside
          // its try (an OOM on a pathological line, say) — still one agent's
          // problem and not the route's.
          agentsMissing++;
          return;
        }
        agentsMissing += read.filesMissing;
        agentsRead += read.filesRead;
        agentsByBytes = agentsByBytes || read.byBytes;
        // An agent whose OWN read fell short is ABSENT, not `{}` — `{}` is the
        // positive statement "this agent ran at no effort at all".
        if (effortReadComplete(read)) agents[a.agentId] = read.efforts;
      };

      // Both started before either is awaited: the main transcript and the agent
      // files are different files, so there is nothing to serialise. Settled
      // together rather than awaited in sequence — a throwing main read must not
      // leave the agent pool running unobserved behind an unhandled rejection.
      const [mainSettled] = await Promise.all([
        collectSessionEfforts(mainFiles, id, { sourceBase }).then(
          (r) => r,
          // Same fail-soft as one agent, one level up: an unreadable main
          // transcript is `available: false`, never a 500.
          () => null,
        ),
        mapPool(agentFiles, PREVIEW_CONCURRENCY, agentWorker),
      ]);
      const mainRead = mainSettled;

      const mainComplete = effortReadComplete(mainRead);
      const reason =
        mainRead === null || mainRead.filesRead === 0
          ? // `no-transcript` is the early return above; by here there IS a main
            // file and it could not be read through. `file-missing` covers both
            // "gone" and "there but over the byte budget", which are the same
            // fact to a reader — nothing of the main loop was counted — and are
            // told apart by `mainByBytes` below.
            "file-missing"
          : undefined;
      return json({
        ...base,
        available: mainRead !== null && mainRead.filesRead > 0,
        ...(reason ? { reason } : {}),
        aiTitle: mainRead?.aiTitle ?? null,
        // OMITTED, never `{}`, when the main read was incomplete — the contract
        // `/api/session-tools` keeps for `mainToolCounts`, and for the same
        // reason: `{}` says "this session ran at no effort", which is not what
        // "we could not read it" means.
        ...(mainComplete ? { main: mainRead!.efforts } : {}),
        ...(mainComplete ? {} : { effortUnavailable: "incomplete-transcript-read" }),
        // The MAIN read's own counters, which is what the `main` gate keys on
        // and what a latency measurement of this route has to be read against:
        // a timing near zero with `mainFilesRead: 0` measured nothing.
        mainFilesRead: mainRead?.filesRead ?? 0,
        mainByBytes: mainRead?.byBytes ?? false,
        agents,
        // Sums across every read — DIAGNOSTICS. Nothing above is gated on them.
        truncation: { byBytes: (mainRead?.byBytes ?? false) || agentsByBytes },
        filesMissing: (mainRead?.filesMissing ?? 0) + agentsMissing,
        filesRead: (mainRead?.filesRead ?? 0) + agentsRead,
      });
    },
  });
  table.set("/api/models", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      // No project => split across all projects (overview Models tab).
      const project = q.get("project") ?? undefined;
      // The overview's paint fetches this unprojected (`loadOverview`, in
      // `webclient.ts`), which makes it a whole-corpus fold like the four above
      // it — and once those were cached it was the largest thing left on a warm
      // paint. Measured 2026-09-06 on the deployed copy, five runs, median:
      // `modelSplit(undefined, "claude")` is 150 ms, against a whole warm paint
      // of 125 ms with it cached. Cached on the same terms; `project` rides in
      // the key, so a project page's split is its own entry rather than the
      // overview's.
      return json({
        models: cachedFold(foldKey("models", q, ["project", "provider"]), () =>
          store.modelSplit(project, provider),
        ),
      });
    },
  });
  table.set("/api/agents", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      // Totals per subagent type (plus main-session / unknown buckets).
      // ?hours=N restricts to a trailing window; absent/0 = all time.
      const hours = clampInt(q.get("hours"), 0, 0, 24 * 365);
      const sinceIso =
        hours > 0
          ? new Date(Date.now() - hours * 3_600_000).toISOString()
          : undefined;
      // `undefined` in the SESSION slot: this route is the overview rollup, so
      // it never scopes to one session, and the provider is the third argument.
      //
      // ONLY THE ALL-TIME SHAPE IS CACHED. A `?hours=` read's window start is
      // computed from `Date.now()` at every call, so caching one would freeze
      // the window rather than the answer — a trailing hour that stops trailing.
      // The overview sends no `hours`, which is the read this is here for.
      const agents = sinceIso
        ? store.agentTypeTotals(sinceIso, undefined, provider)
        : cachedFold(foldKey("agents", q, ["provider"]), () =>
            store.agentTypeTotals(undefined, undefined, provider),
          );
      return json({ agents });
    },
  });
  table.set("/api/tags", {
    GET: async (req, q) => {
      // Totals per skill / MCP server — overlapping slices, not a partition
      // (see SqliteStore.tagTotals). Same ?hours= convention as /api/agents.
      //
      // THE PROVIDER IS CHECKED FIRST, as on every other route that takes one.
      // Both are 400s and this route is the only one that had them in the other
      // order, so a client sending two bad params got a different error here
      // than one route over — the kind of asymmetry nobody notices until it is
      // the thing being debugged.
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const kind = q.get("kind");
      if (kind !== "skill" && kind !== "mcp") {
        return json({ error: "kind must be 'skill' or 'mcp'" }, 400);
      }
      const hours = clampInt(q.get("hours"), 0, 0, 24 * 365);
      const sinceIso =
        hours > 0
          ? new Date(Date.now() - hours * 3_600_000).toISOString()
          : undefined;
      // All-time only, exactly as on `/api/agents` above and for the same
      // reason — the overview fetches both kinds unwindowed on every paint.
      const tags = sinceIso
        ? store.tagTotals(kind, sinceIso, undefined, provider)
        : cachedFold(foldKey("tags", q, ["kind", "provider"]), () =>
            store.tagTotals(kind, undefined, undefined, provider),
          );
      return json({ tags });
    },
  });
  table.set("/api/pipeline", {
    GET: async (req, q) => {
      // ?days=N (default 14, matching `report --pipeline`'s own default) or an
      // explicit ?since=. The two are not both allowed to be authoritative: an
      // explicit `since` wins, and an unparseable one is a 400 rather than a
      // confident report about a window nobody asked for — a ledger whose
      // numbers look authoritative is the worst place to guess. The parser is
      // `parsePipelineSince`, SHARED with the CLI: the two had drifted, and the
      // CLI accepted `2026-99-99` as a window starting in 2034.
      const sinceParam = q.get("since");
      let sinceIso: string;
      if (sinceParam) {
        try {
          sinceIso = parsePipelineSince(sinceParam, Date.now());
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
        // ...and then held to the SAME floor `?days=` is clamped to. The two
        // parameters name one window, so a bound on one that the other walks
        // straight past is not a bound. `?since=1970-01-01` returned 1012 merges
        // in 802 KB (1.4 s), with an unbounded `campaignUsage` IN-query behind it
        // — and the number it reports is the `?days=365` number the clamp exists
        // to prevent: sessions scored against gate phrases that did not exist.
        // Clamped rather than 400'd, because `since` is also how a reader asks
        // for "everything you have" and the honest answer to that is the floor.
        //
        // COMPARED AS INSTANTS, never as strings. ISO 8601's expanded-year form
        // starts with a `+`, which sorts below every digit, so
        // `?since=+275760-09-13` — the largest instant JavaScript can represent
        // — read as older than the floor and got clamped to it: the narrowest
        // window there is answered with the whole 90 days, which is the exact
        // inverse of what this clamp is for. `parsePipelineSince` now clamps
        // that form to `MAX_SORTABLE_ISO` upstream, so nothing can reach this
        // line with one and it has no test of its own; kept as a `Date.parse`
        // rather than reverted, because a string compare here would be correct
        // only for as long as that upstream ceiling holds.
        const floorMs = Date.now() - PIPELINE_MAX_DAYS * 86_400_000;
        if (Date.parse(sinceIso) < floorMs) sinceIso = new Date(floorMs).toISOString();
      } else {
        const days = clampInt(q.get("days"), PIPELINE_DEFAULT_DAYS, 1, PIPELINE_MAX_DAYS);
        sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
      }
      // ...and the window's other end (round-20 P4), `?until=`, exclusive, by
      // the same parser. An until at or before since is a 400: an empty
      // window reported as zero merges reads like a quiet fortnight.
      let untilIso: string | undefined;
      try {
        untilIso = parsePipelineUntil(q.get("until") ?? undefined, Date.now());
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
      if (untilIso !== undefined && Date.parse(untilIso) <= Date.parse(sinceIso)) {
        return json({ error: `until ${untilIso} is not after since ${sinceIso}` }, 400);
      }
      // NO `merge_confirm` refresh here, deliberately. Scraping `git log` across
      // every audited repo is seconds of work that a request must never wait
      // for; the serve process runs it off the ingest tick (`refreshFromServe`,
      // v15) and the CLI on demand. So this route reports the confirmations
      // that exist and carries the caveat that says what their absence does and
      // does not mean.
      const ledger = buildPipelineLedger(
        store.pipelineLedgerInput(sinceIso, {
          repoPaths: ctx.repoPaths,
          repoUrls: ctx.repoUrls,
          ...(ctx.pipelineExports?.() ?? {}),
          ...(untilIso ? { untilIso } : {}),
        }),
      );
      // The campaign cards' spend half. STILL BUILT AND STILL SERVED, though the
      // Pipeline page stopped drawing them in the plan-overview campaign's PR 6:
      // this is a route with consumers this repo does not own, `usage report
      // --pipeline` reads the same ledger, and the join below is two queries for
      // the whole set. Removing a payload field because one client stopped
      // reading it is a breaking change bought for nothing.
      //
      // The ledger is pure and knows only marker
      // events, so tokens, cost and the dispatch census are joined HERE, from the
      // attribution tables the Agents tab already reads — two queries for the
      // whole set, not a pair per card. A session whose rows are all on the other
      // machine (markers synced, usage rows not yet) simply has no entry, and the
      // card renders without a census rather than with zeros that read as "this
      // campaign dispatched nothing".
      const usage = store.campaignUsage(ledger.campaigns.map((c) => c.sessionId));
      const campaigns = ledger.campaigns.map((c) => campaignCardData(c, usage.get(c.sessionId)));
      return json({
        generatedAt: new Date().toISOString(),
        since: sinceIso,
        until: untilIso ?? null,
        windowSec: ledger.windowSec,
        afterPenalty: ledger.afterPenalty,
        confirmCaveat: MERGE_CONFIRM_STALE_CAVEAT,
        // A window reaching past the day the gate phrases were standardized is
        // scoring sessions against rules that did not exist yet, and the client
        // has to be able to say so: `?days=365` reported 666 "silently
        // unreviewed" merges, essentially all of them pre-rules.
        // The constant is an INSTANT (Europe/Oslo midnight, which is 22:00Z the
        // day before), so the comparison no longer builds one out of a bare date
        // and no longer drew the line two hours late.
        preStandardization: sinceIso < PIPELINE_RULES_STANDARDIZED,
        rulesStandardized: PIPELINE_RULES_STANDARDIZED,
        rulesStandardizedDate: PIPELINE_RULES_STANDARDIZED_DATE,
        // ...and the LATER boundary that belongs to the campaign line alone: the
        // compressed "campaign gate PR N/M:" shape was standardized a week after
        // the rest, so a campaign card older than this has NO DATA about it
        // rather than a violation (`CampaignCard.preStandardPhrase` says which
        // cards those are).
        campaignPhraseStandardized: PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
        campaignPhraseStandardizedDate: PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED_DATE,
        // How OLD the rows behind these numbers are. `markers_version` was
        // written by both sinks and read by nobody, so a database half-extracted
        // by an older rule set rendered byte-identically to a rebuilt one; the
        // caveat string is the ledger's own, so the panel and the CLI report say
        // the same sentence.
        markersVersion: ledger.markersVersion,
        markersVersionCaveat: markersVersionCaveat(ledger.markersVersion),
        // The one flag that decides whether a client may render any of these
        // counts as a PERCENTAGE — see `PIPELINE_PRECISION_BAR_MET`. Carried in
        // the payload rather than compiled into the page so that flipping the
        // constant moves every client at once, including one that is not this
        // dashboard.
        precisionBarMet: PIPELINE_PRECISION_BAR_MET,
        compliance: ledger.compliance,
        campaigns,
        merges: ledger.merges,
        silences: ledger.silences,
      });
    },
  });
  table.set("/api/plans", {
    GET: async (req, q) => {
      // ONE ROW PER PLAN, served from the memo the ingest tick built (see
      // `src/planrollup.ts`). What this handler does is parse a window, filter
      // and serialize.
      //
      // THE WARM-REQUEST FIGURE, MEASURED ONCE AND QUOTED HERE — `docs/api.md`
      // and `docs/architecture.md` point at this comment rather than carrying
      // their own number, because four places had four different ranges.
      // Measured 2026-08-14 over HTTP against the production corpus (then 178
      // plan files, 177 rows once `plans/index.md` was excluded, a 506 KB body,
      // 20 requests through a scratch server on a copy of the live database):
      // **p50 0.95 ms, p95 1.56 ms, worst 2.54 ms**, against a 150 ms budget —
      // a REQUEST budget, hand-set at the bar below which a click still feels
      // attached (the same ~150 ms `searchpalette.ts` cites), and no relation to
      // `PLAN_INDEX_BUDGET_MS`, which happened to read 150 when this was
      // measured and is now 1,100. Nothing in this PR's re-baseline touches it.
      // Re-measured 2026-08-15 with the campaign cards folded in (a 599 KB
      // body): **p50 1.5 ms**. RE-MEASURED 2026-08-17 with the build-vs-rework
      // split on every row — 186 plan files, 185 rows, 20 requests through a
      // scratch server on a snapshot: a **674 KB body, p50 1.60 ms, p95 2.16 ms,
      // worst 2.16 ms**. The split's own cost is the same payload with the eight
      // `rework` numbers deleted and re-serialized — **642 KB**, so **+32 KB,
      // +5.0%**, which is the byte cost measured rather than two servers'
      // bodies differenced. The body has grown 33% since the first figure here
      // and the request has grown with it; the shape of the cost has not, since
      // both halves are serialization. A `?since` request is cheaper, not
      // dearer: it serializes fewer rows. It is that cheap
      // because the memo is handed out by reference and `?since` filters the
      // rows rather than rebuilding them. What it does NOT do is read the plan
      // directory, build a ledger, run an `IN`-query or spawn a subprocess; all
      // four are on the tick, and the first tick is synchronous, before the
      // first request is served.
      //
      // `parsePipelineSince` IS CALLED ONLY WHEN `?since` IS PRESENT, and that
      // condition is the whole window decision. Its `undefined` branch returns
      // now − 14 days (`PIPELINE_DEFAULT_DAYS`), so an unconditional call would
      // silently give this route the pipeline page's fortnight — no error, no
      // caveat, just a plan list missing every campaign older than the last two
      // weeks. The absent case takes the FULL CORPUS (`PLANS_DEFAULT_DAYS`,
      // null), which is the default a page about plans wants: a plan built in
      // June is exactly the row it exists to show.
      const sinceParam = q.get("since");
      let sinceIso: string | null =
        PLANS_DEFAULT_DAYS === null
          ? null
          : new Date(Date.now() - PLANS_DEFAULT_DAYS * 86_400_000).toISOString();
      if (sinceParam) {
        try {
          sinceIso = parsePipelineSince(sinceParam, Date.now());
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
        // Clamped to this route's OWN ceiling, not `/api/pipeline`'s 90 days:
        // that clamp exists because ledger VERDICTS are meaningless before the
        // gate phrases were standardized, and a plan's leg count is not a
        // verdict. `?since=1970-01-01` is a legitimate way to ask for
        // everything, and the honest answer to it is the floor the memo covers.
        //
        // AS INSTANTS, not as strings — the same defect, the same fix and the
        // same unreachability as the clamp on `/api/pipeline` above: an
        // expanded-year `?since=+275760-09-13` sorts BELOW "1" as a string, so
        // the largest instant there is looked ancient, was clamped to the floor,
        // and returned the entire corpus. `filterPlansSince` does carry a direct
        // test of the compare, because it is exported and its callers are not
        // required to have gone through the parser first.
        const floorMs = Date.now() - PLANS_MAX_DAYS * 86_400_000;
        if (Date.parse(sinceIso) < floorMs) sinceIso = new Date(floorMs).toISOString();
      }
      // A FILTER OVER THE MEMO, never a rebuild — see `PLANS_WINDOW_CAVEAT`,
      // which the payload carries so the page can say what the window did rather
      // than imply that the costs are windowed. They are not: a shown plan is
      // shown whole.
      // THE SHED IS READ HERE, not stamped into the memo: the memo is built by
      // the last tick that RAN the refresh, so a flag stored with it would be
      // false for the whole of every shed run — exactly the window the page
      // needs it. Null once the loop catches up (`shedding` goes back to false
      // on the next tick that carries a refresh), so "shed" on the page means
      // "right now", not "at some point" — and non-null from the moment the
      // decision is taken, which is at least a whole interval (N of them at
      // cadence N) before the first tick actually goes without.
      const s = ctx.tickStats.shed;
      return json({
        ...filterPlansSince(ctx.planRollup.payload(), sinceIso),
        shed:
          s.shedding
            ? {
                skippedTicks: s.skippedSinceRefresh,
                nextRefreshInTicks: s.nextRefreshInTicks,
              }
            : null,
      });
    },
  });
  /**
   * The weekly counter-reset block `/api/limits` and its two POSTs carry:
   * what has been declared for this window, and what the gauge record has
   * seen but nobody has confirmed (`detectCounterReset`). Null-null in the
   * ordinary week. Read against the window the card is showing, so a
   * declaration that has already moved the window start reports as declared
   * and not as a suggestion.
   */
  const latestFableReset = (nowSec: number) =>
    fableResetPath ? latestDeclaredReset(loadWeeklyResetHistory(fableResetPath), nowSec) : null;
  const resetState = (nowSec: number) => {
    const history = weeklyResetPath ? loadWeeklyResetHistory(weeklyResetPath) : null;
    const declared = latestDeclaredReset(history, nowSec);
    const override = weeklyWindowStart();
    const snap = bestSnapshotFor(readSnapshotsFrom(rateLimitsDirs), nowSec, "sevenDay", override);
    const w = weeklyWindowFor(snap, nowSec, override);
    const inWindow = declared && Date.parse(declared.at) / 1000 > w.derivedStartSec ? declared : null;
    // A Fable-only reset counts for this window only when it narrows it — the
    // rule `fableWindowFor` applies, so the card and the gauge agree.
    const fable = latestFableReset(nowSec);
    const fableIn = fable && fableWindowFor(w.weeklyStartSec, fable.at).narrowed ? fable : null;
    const drop = snap?.sevenDay ? detectCounterReset(weeklyGauge, w.weeklyStartIso, declared) : null;
    // A Fable reset declared at or after the drop explains it: Fable's share
    // left the all-models counter. Offering "Mark reset" on top would invite
    // restarting a window that did not restart. The same test is what tells
    // `buildLimits` the all-models percentage lost Fable's pre-reset spend.
    const fableExplainsDrop = !!(drop && fableIn && Date.parse(fableIn.at) >= Date.parse(drop.at));
    return { inWindow, fableIn, suggested: fableExplainsDrop ? null : drop, fableExplainsDrop };
  };
  const weeklyResetBlock = (nowSec: number, state = resetState(nowSec)) => {
    const { inWindow, fableIn, suggested } = state;
    return {
      declared: inWindow ? { at: inWindow.at, declaredAt: inWindow.declaredAt } : null,
      suggested,
      fableDeclared: fableIn ? { at: fableIn.at, declaredAt: fableIn.declaredAt } : null,
    };
  };
  /**
   * `/api/limits?provider=claude-work`: the same payload shape off the work
   * subscription's snapshots, spend and gauge record. What only the personal
   * account has is absent — the Fable budget and calibration, a declared reset
   * (`weeklyReset`), Codex and the opencode allowance.
   */
  const workLimitsPayload = (now: Date) => ({
    ...buildLimits(
      store,
      workRateLimitsDirs,
      now,
      undefined,
      undefined,
      undefined,
      null,
      (windowStartISO, reportedPct, spendSince) =>
        interpolateGaugePct(workWeeklyGauge, windowStartISO, reportedPct, spendSince),
      undefined,
      false,
      "claude-work",
    ),
    codex: null,
    codexFiveHour: null,
    opencodeBudget: null,
    weeklyReset: null,
  });
  const limitsPayload = (now: Date) => {
    const nowSec = Math.floor(now.getTime() / 1000);
    const state = resetState(nowSec);
    return {
      ...buildLimits(
        store,
        rateLimitsDirs,
        now,
        fableWeeklyBudgetUSD,
        fableWeeklyOffsetUSD,
        weeklyWindowStart(),
        calibration(),
        finePct,
        latestFableReset(nowSec)?.at,
        state.fableExplainsDrop,
      ),
      ...readCodexUsage(codexSessionsDir, now),
      // Beside `codex` and outside `buildLimits` for the same reason that one is:
      // `buildLimits` is the status-line snapshot's own arithmetic — Claude's
      // quota, every figure back-extrapolated from a reported percentage — and
      // this block shares none of that machinery. It is folded straight from the
      // database against a configured allowance, and null on every host that has
      // not configured one.
      opencodeBudget: buildOpencodeBudget(
        store,
        now,
        opencodeMonthlyBudgetUSD,
        opencodeReportedUSD,
      ),
      weeklyReset: weeklyResetBlock(nowSec, state),
    };
  };
  table.set("/api/limits", {
    GET: async (req, q) => {
      const provider = providerParam(q);
      // opencode has no quota of its own: it answers the personal payload, which
      // is where its monthly allowance rides.
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const now = new Date();
      return json(provider === "claude-work" ? workLimitsPayload(now) : limitsPayload(now));
    },
  });
  // Desktop polling shares one short cache per server, irrespective of how
  // many menu-bar clients are open. Expiry is still checked by each client.
  let desktopCache: { at: number; data: ReturnType<typeof desktopUsage> } | null = null;
  table.set("/api/desktop", {
    GET: async () => {
      const now = new Date();
      if (!desktopCache || now.getTime() - desktopCache.at >= 30_000) {
        desktopCache = { at: now.getTime(), data: desktopUsage(limitsPayload(now), now) };
      }
      return new Response(JSON.stringify(desktopCache.data), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    },
  });
  table.set("/desktop", {
    GET: async () => new Response(DESKTOP_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    }),
  });
  table.set("/api/limits/reset", {
    POST: async (req, q) => {
      // Declare an out-of-band weekly counter reset: from here on the weekly
      // window starts at `at`, for every figure that reads it (the all-models
      // estimate, the Fable gauge, the calibration window, the gauge record,
      // the snapshot selector). The runtime form of the config's
      // `weeklyWindowStartISO` — see `weeklyreset.ts`.
      //
      // `{ "scope": "fable" }` declares a FABLE-ONLY reset instead: it narrows
      // the Fable gauge's window (`fableWindowFor`) and leaves every all-models
      // figure alone. Persisted to its own file so no reader of the weekly
      // record can mistake one for the other.
      const read = await readBoundedJson(req, CALIBRATE_MAX_BYTES);
      if (!read.ok) return read.res;
      const body = (read.value ?? {}) as Record<string, unknown>;
      if (body.scope !== undefined && body.scope !== "weekly" && body.scope !== "fable") {
        return json({ error: 'scope must be "weekly" or "fable"' }, 400);
      }
      const fableScope = body.scope === "fable";
      const resetPath = fableScope ? fableResetPath : weeklyResetPath;
      if (!resetPath) {
        return json(
          { error: `${fableScope ? "fable" : "weekly"}-reset persistence is not configured` },
          400,
        );
      }
      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      const block = weeklyResetBlock(nowSec);
      // The instant defaults to the record's own detection, so the card's
      // one-click confirm sends an empty body and cannot mistype a date.
      const explicit = body.at !== undefined;
      const atRaw = explicit ? body.at : block.suggested?.at;
      if (!explicit && atRaw === undefined) {
        return json(
          { error: "no counter drop has been recorded for this window — pass an explicit `at`" },
          409,
        );
      }
      // ONE contract for both sources. The instant must carry its zone:
      // `Date.parse` reads a bare `2026-09-05T07:05:55` as LOCAL time, which on
      // this host is two hours off — and moving the weekly window by two hours
      // with a 200 is exactly the silent kind of wrong. Fix round 2 of #190
      // exempted the record's own instant from this and shipped precisely that
      // shift over a hand-edited zone-less `spendBasis`; the record's instant
      // is a string from a file, and gets the same check as one from a client.
      const atSec = parseZonedInstant(atRaw);
      if (atSec === null) {
        return json(
          {
            error: explicit
              ? "at must be an ISO 8601 instant with a zone (Z or ±hh:mm)"
              : "the recorded drop's instant has no zone — pass an explicit `at`",
          },
          explicit ? 400 : 409,
        );
      }
      const override = weeklyWindowStart();
      const snap = bestSnapshotFor(readSnapshotsFrom(rateLimitsDirs), nowSec, "sevenDay", override);
      const w = weeklyWindowFor(snap, nowSec, override);
      if (atSec > nowSec) return json({ error: "a reset cannot be in the future" }, 400);
      // Only the lower bound: the window's reset is always ahead of `nowSec`
      // (`currentResetAt` rolls an expired one forward), so the future check
      // above already covers the upper one.
      if (atSec <= w.derivedStartSec) {
        return json(
          { error: "the reset instant must fall inside the current weekly window" },
          409,
        );
      }
      // A Fable reset at or before the effective weekly start (a later
      // all-models reset already covers it) would narrow nothing: refused
      // rather than recorded as a silent no-op that answers 200.
      if (fableScope && !fableWindowFor(w.weeklyStartSec, new Date(atSec * 1000).toISOString()).narrowed) {
        return json(
          { error: "a Fable reset must fall after the current weekly window start" },
          409,
        );
      }
      const history = loadWeeklyResetHistory(resetPath);
      history.resets.push({
        at: new Date(atSec * 1000).toISOString(),
        declaredAt: now.toISOString(),
        resetsAt: w.weeklyResetSec ? new Date(w.weeklyResetSec * 1000).toISOString() : null,
      });
      saveWeeklyResetHistory(resetPath, history);
      return json(limitsPayload(now));
    },
  });
  table.set("/api/limits/calibrate", {
    POST: async (req, q) => {
      // Record one Claude Desktop reading of the Fable weekly % against our
      // measured spend, refit the window's line, persist, and return the fresh
      // limits payload so the client can re-render in place.
      if (!calibrationPath) {
        return json({ error: "calibration persistence is not configured" }, 400);
      }
      // The same bounded ingress the live POST endpoints use: this route used to
      // `await req.json()` unbounded, which buffers whatever a client declares
      // before discovering it is too big. The body is one number.
      const read = await readBoundedJson(req, CALIBRATE_MAX_BYTES);
      if (!read.ok) return read.res;
      const body = read.value;
      const pct = Number((body as Record<string, unknown>)?.pct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        return json({ error: "pct must be a number in (0, 100]" }, 400);
      }
      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      // The WEEKLY-bearing selection: a calibration point has to land in the
      // same window the gauge reads, and that window is `weeklyWindowFor`'s.
      const override = weeklyWindowStart();
      const snap = bestSnapshotFor(readSnapshotsFrom(rateLimitsDirs), nowSec, "sevenDay", override);
      const w = weeklyWindowFor(snap, nowSec, override);
      // …narrowed by a Fable-only reset exactly as the gauge is, so the point
      // is measured from, and keyed by, the start the gauge reads.
      const fw = fableWindowFor(w.weeklyStartSec, latestFableReset(nowSec)?.at);
      const spentUSD = store.usageSince(fw.startIso, FABLE_MODEL_LIKE).costUSD;
      if (!(spentUSD > 0)) {
        return json(
          { error: "no measured Fable spend in this window to calibrate against" },
          409,
        );
      }
      const history = loadCalibrationHistory(calibrationPath);
      // A reading this low cannot define the line BY ITSELF: the single-point
      // fit divides by it, and Desktop reports whole percent (see
      // `MIN_SINGLE_POINT_FIT_PCT`). Rejected only when it would be the
      // window's lone point — with an earlier point to pair against, a low
      // reading is a perfectly good second anchor for the least-squares path
      // and is recorded as usual. Refusing rather than recording-and-ignoring,
      // because the fit would come back null and the click would look like it
      // did nothing.
      if (
        pct < MIN_SINGLE_POINT_FIT_PCT &&
        !findWeek(history, fw.startIso)?.points.length
      ) {
        return json(
          {
            error:
              `the first calibration point of a window needs Desktop at ` +
              `${MIN_SINGLE_POINT_FIT_PCT}% or more (got ${pct}%) — a single ` +
              `point is fitted by dividing by it, and a whole-percent reading ` +
              `that low sets the budget to within a factor of two`,
          },
          409,
        );
      }
      recordCalibrationPoint(
        history,
        fw.startIso,
        w.weeklyResetSec ? new Date(w.weeklyResetSec * 1000).toISOString() : null,
        { at: now.toISOString(), spentUSD, pct },
        fableWeeklyOffsetUSD ?? 0,
      );
      saveCalibrationHistory(calibrationPath, history);
      // A calibration response replaces the client's complete limits payload,
      // so it is GET's payload exactly (Codex card, reset block and all).
      return json(limitsPayload(now));
    },
  });
  table.set("/api/limits/calibration", {
    GET: async (req, q) => {
      // Per-week calibration history, newest first, each window annotated with
      // the spend measured inside it — the record that shows whether Anthropic
      // changed the weekly cap (fitted budget moving week over week) or our
      // usage pattern changed.
      const history = calibration();
      const nowIso = new Date().toISOString();
      const weeks = (history?.weeks ?? [])
        .map((wk) => {
          const endIso =
            wk.resetsAt ??
            new Date(Date.parse(wk.windowStart) + SEVEN_DAY_SECONDS * 1000).toISOString();
          const fable = store.usageBetween(wk.windowStart, endIso, FABLE_MODEL_LIKE);
          const total = store.usageBetween(wk.windowStart, endIso);
          return {
            ...wk,
            fableCostUSD: fable.costUSD,
            fableTokens: fable.totalTokens,
            totalCostUSD: total.costUSD,
            current: endIso > nowIso,
          };
        })
        .reverse();
      return json({ weeks });
    },
  });
  table.set("/api/heartbeat", {
    POST: async (req, q) => {
      // Live-session ingress: one condensed status-line blob from
      // `scripts/capture-session-heartbeat.sh`, ~10s per open session per
      // machine. This is the only WRITE path on the dashboard reachable from
      // another host, so it is defensive on every axis and never throws:
      //
      //   * SIZE, the bounded drain on refusal, and malformed JSON are
      //     `readBoundedJson`'s — the preamble all three live ingresses share.
      //   * THROTTLING and the per-host session ceiling answer 200. They are
      //     normal steady state for an unauthenticated ingress, and a 4xx would
      //     only teach senders to retry — see `HeartbeatStore.record`.
      const read = await readBoundedJson(req, HEARTBEAT_MAX_BYTES);
      if (!read.ok) return read.res;
      const hb = parseHeartbeat(read.value);
      if (!hb) return json({ error: "malformed heartbeat" }, 400);
      // Server clock, deliberately: `hb.capturedAt` comes from a different
      // machine whose clock drifts independently (see heartbeat.ts).
      const nowMs = Date.now();
      // Cheap gates BEFORE host resolution, which can cost a DB query: a beat
      // that is throttled or over the global ceiling never needed the answer,
      // and resolving first would let a sender invent session ids to buy an
      // unthrottled query per beat. `via` is unknown at this point by
      // construction — the outcome is what the sender is told either way.
      const early = heartbeats.precheck(hb.sessionId, nowMs);
      if (early) return json({ ok: true, host: null, via: null, outcome: early });
      const resolved = hostResolver.resolve(hb.host, hb.sessionId, nowMs);
      const outcome = heartbeats.record(hb, resolved, nowMs);
      if (outcome === "accepted") {
        // Fold the COUNTER signal here, not at poll time. It needs nothing but
        // the beat, so folding it on the sender's ~10s cadence keeps every
        // session's working/idle clock honest whether or not a browser is
        // open — the alternative dated a session that stopped two minutes ago
        // as freshly `working` at the first poll after a gap, which the client's
        // own `document.hidden` guard turned into a routine event on refocus.
        // The DB/agent signals still fold at poll time (see `/api/live`); this
        // fold carries their last verdict forward untouched.
        const rec = heartbeats.find(hb.sessionId);
        if (rec) applyDerived(rec, liveState(rec.derived, rec.latest, null, nowMs), nowMs);
      }
      return json({ ok: true, host: resolved.host, via: resolved.via, outcome });
    },
  });
  table.set("/api/attention", {
    POST: async (req, q) => {
      // The OTHER live ingress: one stamp from `scripts/capture-needs-attention.sh`,
      // wired to Claude Code's `Notification` hook, which fires when the CLI
      // needs the human — a permission prompt (raised only once it has gone ~6s
      // unanswered), or a turn left idle-waiting past the CLI's configurable
      // idle timeout. NOT every `Notification`: the informational ones
      // (`agent_completed`, `auth_success`) are filtered out by the hook matcher
      // AND by the capture script, or a session whose subagent just returned
      // would go red while it was working.
      //
      // It is a separate endpoint rather than a `kind` on `/api/heartbeat`
      // because the two bodies are validated against different shapes for a
      // load-bearing reason: `parseHeartbeat`'s COUNTERS are the input to the
      // working/idle fold, and a stamp has none. Routed through `record()`, an
      // attention body would land as a beat whose counters had all VANISHED —
      // which `advanced()` reads as movement (deliberately; a torn blob must
      // not mask a real advance) and would answer a permission prompt with a
      // fabricated `working`. Same size cap, same charset validation, same
      // drain-on-reject, same 200-for-throttled discipline as its neighbour.
      const read = await readBoundedJson(req, ATTENTION_MAX_BYTES);
      if (!read.ok) return read.res;
      const stamp = parseAttention(read.value);
      if (!stamp) return json({ error: "malformed attention stamp" }, 400);
      const nowMs = Date.now();
      // A stamp marks a session the store already knows, and does no host
      // resolution of its own: the label was resolved by the heartbeat that put
      // the session there, and re-resolving here would hand an unauthenticated
      // sender a DB lookup per POST. A session that isn't beating therefore has
      // no row to mark — the live layer only shows what beats — so that answers
      // 200 with `unknown-session`, like every other non-error outcome here.
      //
      // `host` is on EVERY answer, explicitly null when there is no accepted
      // stamp to attach a label to — the same shape discipline as the
      // heartbeat's early-outcome reply above, so a client can read one field
      // rather than test for its presence.
      const rec = heartbeats.find(stamp.sessionId);
      if (!rec) return json({ ok: true, host: null, outcome: "unknown-session" });
      // A TOMBSTONED record is not on the panel and is about to be evicted, so
      // there is no row for a stamp to mark — and marking it anyway wrote a red
      // state onto a record that `entries` filters out, which then survived the
      // mirror and came back red if anything ever revived it. `gone` means gone
      // for writes too, not only for reads.
      if (isGone(rec.derived)) return json({ ok: true, host: null, outcome: "gone" });
      // TOLD-WORKING OUTRANKS THE IDLE TIMER (PR 6). `idle_prompt` is the CLI's
      // 60-second "waiting for your input" notification, and the mini's probe
      // caught it firing on a session whose backgrounded shell was still
      // running — the server painted it needs-attention, which is the exact
      // false red this feature exists to avoid. Now that the hooks TELL us the
      // session is mid-turn, that contradiction is resolvable instead of
      // guessed at. Deliberately narrow: a `permission_prompt` on a working
      // session is not a contradiction at all (the tool call that raised it IS
      // the work), so only the timer type is overridden, and only on a record
      // the hooks have armed.
      //
      // ...and only while that told `working` is still CORROBORATED. Reading the
      // raw flag made the override strictly stronger than the state machine that
      // produces it: a turn whose `Stop` was lost sits told-working for the full
      // ten-minute decay, the CLI fires its ONE `idle_prompt` at +60 s into that
      // window, and dropping it meant the session never went red at all — a
      // silent miss, on the one row the panel exists to surface. See
      // `toldWorkingCorroborated`.
      if (
        stamp.notificationType === ATTENTION_TIMER_TYPE &&
        toldWorkingCorroborated(rec.derived, nowMs)
      ) {
        return json({ ok: true, host: null, outcome: "told-working" });
      }
      // ...AND TOLD-IDLE OUTRANKS IT TOO, which is the other half of the same
      // idea and the one that decides what red MEANS on this panel.
      //
      // The timer cannot tell "I asked you a question and stopped" from "I
      // finished the work and stopped": the CLI fires it 60 s after EVERY
      // `Stop`, both cases identically. So letting it through does not buy a
      // question detector — it paints every session anyone walks away from red
      // for the full `ATTENTION_STALE_MS`, in the same colour, at the same sort
      // priority, as "Claude is blocked at a permission dialog and physically
      // cannot continue". One of those is actionable in seconds and the other
      // usually is not actionable at all, and a red that means both is a red
      // nobody reads.
      //
      // It also costs precision the rest of v2 was built to win. `Stop` dates
      // the idle exactly; the stamp then overwrites `stateSinceIso`, so a row
      // that could say "idle 13m" says "waiting 12m" instead and the real age
      // is gone.
      //
      // WHAT THIS COSTS, stated rather than discovered later. Returning here
      // skips `applyDerived`, which is the only thing that fires `notifyCommand`
      // — so on an armed session the idle timer no longer produces a push
      // either, and `finishedHintFor` does not fully cover the gap (it wants a
      // working spell of `FINISHED_HINT_MIN_WORK_MS`, so a 40-second turn that
      // ends with a question arms no hint). That is the accepted trade: the
      // timer fires after EVERY `Stop`, so keeping it meant a push after every
      // turn, and a notification that fires every time is one you turn off. If
      // the question case turns out to matter in practice, the fix is a signal
      // that can actually tell a question from a completion — not this one.
      //
      // Deliberately narrow, in the same two ways as the rule above it. Only
      // the TIMER type — a `permission_prompt`, `agent_needs_input` or an
      // elicitation dialog on an idle session is a genuine request and still
      // goes red. And only on an AUTHORITATIVE told-idle: an unarmed session
      // has no `Stop` to reason from and keeps the timer as its only signal, an
      // INFERRED idle must keep it too, and so must a STALE one — a told-idle
      // older than the trust window cannot be the verdict this timer belongs
      // to. See `toldIdleAuthoritative`.
      if (
        stamp.notificationType === ATTENTION_TIMER_TYPE &&
        toldIdleAuthoritative(rec.derived, nowMs)
      ) {
        return json({ ok: true, host: null, outcome: "told-idle" });
      }
      const prevStampMs = rec.derived?.needsAttentionAtMs ?? null;
      if (prevStampMs !== null && nowMs - prevStampMs < ATTENTION_MIN_INTERVAL_MS) {
        return json({ ok: true, host: null, outcome: "throttled" });
      }
      applyDerived(
        rec,
        liveState(rec.derived, null, null, nowMs, { atMs: nowMs, message: stamp.message }),
        nowMs,
      );
      return json({ ok: true, host: rec.host, outcome: "accepted" });
    },
  });
  table.set("/api/event", {
    POST: async (req, q) => {
      // THE TOLD-STATE INGRESS (live-agents v2, PR 6): one hook event from
      // `scripts/capture-hook-event.sh`, ~350 bytes, one POST per event.
      //
      // This is the endpoint that makes the panel exact. Through PR 5 the only
      // liveness signal was the status-line heartbeat, and PR 0h measured that
      // signal to be a repaint side effect — an idle session renders NOTHING —
      // so working/idle had to be inferred from counter movement and could only
      // ever be approximately right. Hook events are the CLI SAYING what
      // happened, so `Stop` means idle at the instant it says so.
      //
      // Same ingress discipline as its two neighbours (Content-Length before
      // the body, bounded and time-limited drain on reject, charset validation,
      // 200 for every non-error outcome), plus one thing they don't have: a
      // per-HOST TOKEN BUCKET instead of a per-session minimum-interval floor.
      // The floor shape is actively wrong here — it would drop the `Stop` that
      // lands milliseconds after a turn's last `PostToolUse`, and `Stop` is what
      // clears the in-tool set. The bucket sheds only a genuine flood's surplus,
      // and the events that carry transitions are exempt from shedding outright.
      const read = await readBoundedJson(req, EVENT_MAX_BYTES);
      if (!read.ok) return read.res;
      const ev = parseHookEvent(read.value);
      if (!ev) return json({ error: "malformed event" }, 400);
      // THE INTERNAL SUMMARISER, dropped before anything at all — before the
      // bucket, before the store, before the clock. A `SubagentStop` with an
      // empty `agent_type` trails almost every `Stop` by ~2 s, and letting it
      // reach `upsertFromEvent` (which is where it used to be filtered, one
      // layer too late) minted a phantom record for a session that had sent
      // nothing else and refreshed `lastEventAtMs` on the ones that had. It is
      // ignored for ALL state and counting purposes, which has to mean this
      // early to be true.
      if (isInternalSubagentStop(ev)) {
        return json({ ok: true, host: null, outcome: "ignored", transition: "ignored" });
      }
      // Server clock for everything that ages; the sender's `capturedAt` orders
      // transitions WITHIN this session and nothing else (see events.ts).
      const nowMs = Date.now();
      // ONE lookup for the whole request — it decides suppression, capacity and
      // the upsert below. It is a scan over a map the caps hold to a few hundred
      // entries, with no side effects and no DB access, which is exactly why it
      // can come first.
      const known = heartbeats.find(ev.sessionId);
      // THE REAPER'S `gone` (PR 7), which is not a hook event and does not go
      // through `upsertFromEvent` at all. Two rules the store must not be asked
      // to encode:
      //
      //   * it NEVER CREATES a record. A `Reaped` for a session this server has
      //     never heard of answers 200 and does nothing — the ordinary case
      //     after a restart, where the host's registry still lists sessions
      //     whose records died with the old process. Minting a record in order
      //     to immediately tombstone it would fill the store with rows whose
      //     only content is that they are dead.
      //   * it NEVER ARMS one. `hooksFirstSeenMs` means "the hooks told us about
      //     this session", and the panel labels an unarmed row as running on
      //     inference. A reap is this machine's own sweep talking, not the CLI,
      //     and letting it set that stamp would relabel a row's whole provenance
      //     on the way out. `lastEventAtMs` is left alone for the same reason —
      //     a tombstone ages on `goneAtMs`, not on its last event.
      if (ev.event === REAPER_EVENT) {
        if (!known) return json({ ok: true, host: null, outcome: "unknown" });
        // Exempt from shedding (see `EVENT_SHED_EXEMPT`): a shed `Reaped` still
        // answers 200, so the sweep would delete the registry entry believing it
        // landed and no later pass would have anything to retry with.
        eventBucket.take(ev.host, nowMs, true);
        const verdict = applyReap(known, ev, nowMs);
        return json({ ok: true, host: known.host, ...verdict });
      }
      // HEADLESS SUPPRESSION AHEAD OF EVERYTHING IT WOULD OTHERWISE PAY FOR. A
      // `claude -p` invocation that would CREATE a record is dropped outright
      // (95 of 127 sessions on a sampled mac pro day were headless), and a
      // dropped event must cost nothing: no bucket token, no eviction pass, and
      // above all no `reclaim` — a probe caught the capacity precheck deleting a
      // real folded-idle row on behalf of an event that was then suppressed.
      // No host resolution either, which is the only DB touch on this path.
      if (!known && ev.entrypoint === HEADLESS_ENTRYPOINT) {
        return json({ ok: true, host: null, outcome: "suppressed" });
      }
      // Rate ceiling, keyed on the RAW host — before capacity, before
      // resolution, before anything that touches the DB.
      if (!eventBucket.take(ev.host, nowMs, EVENT_SHED_EXEMPT.has(ev.event))) {
        // THE ONE SITE THAT KNOWS WHAT WAS SHED. `TokenBucket.take` sees only a
        // host and answers `ok || exempt`, so counting inside it would score an
        // exempt event that overran the bucket — and was then served in full —
        // as a drop. Here the event is both named and actually being dropped.
        eventsShed.set(ev.event, (eventsShed.get(ev.event) ?? 0) + 1);
        return json({ ok: true, host: null, outcome: "shed" });
      }
      // ...then capacity, still before resolution: a novel session id must not
      // buy an unthrottled DB lookup (the `precheck` lesson, kept).
      const early = heartbeats.precheckEvent(known, nowMs);
      if (early) return json({ ok: true, host: null, outcome: early });
      const resolved = hostResolver.resolve(ev.host, ev.sessionId, nowMs);
      const { outcome, rec } = heartbeats.upsertFromEvent(ev, resolved, nowMs, known);
      if (!rec) return json({ ok: true, host: null, outcome });
      // THE EXACT AGENT FINISH (PR 8), read off the state BEFORE the fold — the
      // `SubagentStop` transition removes the agent from `agentSeen`, which is
      // the very thing this is gated on. It joins the shipped
      // notification-derived path as a SECOND writer to a greatest-wins column
      // (see `upsertAgentType`), so the two can only ever agree on the later
      // finish; nothing here replaces the transcript path, which is what an
      // unarmed host still runs on.
      //
      // AND THE ONE PATH HERE THAT DOES NOT CONSULT THE WATERMARK — deliberate,
      // and bounded on three sides. Every told-STATE transition is ordered by
      // `capturedAt` because a straggler pulse would otherwise un-say a `Stop`;
      // a finish is not a state, it is a fact about an agent that has already
      // returned, so a late-arriving one is still a TRUE one and dropping it
      // would only cost the exactness this writer exists for. What could be
      // abused is bounded elsewhere: the column is greatest-wins (a stale
      // finish loses to the later real one), `AGENT_ID_RE` bounds which ids can
      // be written at all, `agentSeen` bounds them to agents THIS session was
      // seen running, and the clock is clamped to `now + MAX_SIGNAL_SKEW_MS` so
      // no sender can pin the column with a future timestamp.
      const finish = subagentFinish(rec.derived, ev, nowMs);
      if (finish) {
        // BUFFERED, NOT WRITTEN. `upsertAgentType` behind a 60 s busy timeout on
        // the request path would let a sync-job lock stall every route — see
        // `queueAgentFinish`; the ingest tick drains this.
        queueAgentFinish({
          agentId: finish.agentId,
          agentType: finish.agentType,
          finishedAt: finish.finishedAtIso,
        });
        // CORROBORATION ONLY, and the reason the payload carries the path at
        // all: if the two ever disagree, the id we filed under is still the
        // payload's, and this line is how that becomes visible instead of
        // silently splitting one agent across two rows.
        if (finish.pathAgentId !== null && finish.pathAgentId !== finish.agentId) {
          console.warn(
            `[live] SubagentStop agent id mismatch: payload "${finish.agentId}" vs ` +
              `transcript path "${finish.pathAgentId}" — filed under the payload id.`,
          );
        }
      }
      const applied = applyHookEvent(rec.derived, ev, nowMs);
      // `stale` and `ignored` still return the record's CURRENT state unchanged,
      // so filing it is a no-op rather than a special case — but it must not
      // fire a notification, and `applyDerived` compares stamps, so an unchanged
      // state fires nothing by construction.
      applyDerived(rec, applied.next, nowMs);
      return json({ ok: true, host: resolved.host, outcome, transition: applied.outcome });
    },
  });
  table.set("/api/reaper", {
    POST: async (req, q) => {
      // THE SWEEP'S PASS REPORT (PR 7) — "the reaper ran", with counts.
      //
      // A separate ingress from the `gone` events on purpose, and the reason is
      // the whole point of the field: a healthy pass reaps NOTHING and therefore
      // sends no `Reaped` at all, so without a report of its own, "twelve live
      // sessions, all fine" and "the launchd job has been dead for a week" are
      // the same observation on `/api/live`. `lastReaperIso` exists to tell them
      // apart, which it can only do if a zero-reap pass still says something.
      //
      // It touches no session record, so it skips the token bucket and the
      // capacity precheck that guard the state path. It is NOT free, though, and
      // saying so is the point of this paragraph: a report now decides which
      // told-idle bound this host's records are evicted under (see
      // `reaperFresh`), so a forged one buys a day of retention for someone
      // else's machine. Both its bounds are per-host maps — `ReaperReports`' 64
      // hosts, and `HOST_RE` on the name — which is why an unaliased sender
      // cannot grow either without limit.
      const read = await readBoundedJson(req, EVENT_MAX_BYTES);
      if (!read.ok) return read.res;
      const body = read.value as Record<string, unknown> | null;
      const rawHost = typeof body?.host === "string" ? body.host.trim() : "";
      if (!HOST_RE.test(rawHost)) return json({ error: "malformed report" }, 400);
      const nowMs = Date.now();
      // ALIAS-OR-RAW, never the DB tier: there is no session to look up, so the
      // query could only ever miss, and the resolver's per-name diagnostics
      // (`unaliased`, the one-shot warning) are about sessions that appear in a
      // host group — not about a report from a name nothing else mentions. See
      // `aliasOrRaw`, which is that reasoning at the resolver.
      const resolved = hostResolver.aliasOrRaw(rawHost);
      const count = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(0, Math.trunc(v)), 1e6) : 0;
      const exemption = body?.exemption;
      reaperReports.record(resolved.host, {
        atMs: nowMs,
        examined: count(body?.examined),
        reaped: count(body?.reaped),
        refused: body?.refused === true,
        exemption:
          exemption === "reboot" || exemption === "no-claude" ? exemption : null,
      });
      return json({ ok: true, host: resolved.host });
    },
  });
  table.set("/api/live", {
    // NOT HEAD-DISPATCHABLE — the one read route the if-chain method-guarded on
    // purpose. The poll folds live state and can push a notification (see
    // `applyDerived` below), so a `curl -I` must not run it. `handleRequest`
    // answers HEAD here with 405 + `Allow: GET`.
    headOk: false,
    GET: async (req, q) => {
      // Every session currently heartbeating, grouped by host — and THE BUDGET
      // THIS HANDLER SPENDS TO SAY SO, which is what this note is for: it runs
      // every 10 s per open browser, so the shape of the work is a contract and
      // not an implementation detail. It is:
      //
      //   * the in-memory live store, folded — free;
      //   * THREE batched queries for the whole payload — activity spans, live
      //     subagents, and (live-row v3 PR 4) the main-loop sentences, that last
      //     one asked only for the sessions whose `lastIso` moved since the
      //     previous poll (`saidMemo`);
      //   * per session, one indexed point lookup for attribution, and — for the
      //     ones that aren't folded-away ghosts — one session-scoped scan for
      //     burn. That burn query is NOT a point lookup: it seeks
      //     `idx_messages_session` and walks all of that session's rows,
      //     applying the timestamp range as a filter (confirmed by EXPLAIN),
      //     which is why it is skipped for the long-idle majority;
      //   * BOUNDED DISK TAIL READS, at most `MAX_AGENTS_PER_POLL` of them, for
      //     the per-agent sentences. This route's old "read-only, no disk I/O"
      //     line stopped being true in that same PR, deliberately and in one
      //     merge — the three bounds that keep it safe (windowed, cached,
      //     capped) are stated at `AgentProseReader` and again at the call site
      //     below. Measured worst case ~10.7 ms for an uncached 32-agent poll.
      //
      // Anything per-session that could be batched has been.
      //
      // Attribution is deliberately DB-first: `project` is the same normalized
      // string every other panel groups by, taken from the session's own rows
      // rather than re-derived from the heartbeat's cwd — re-running the
      // scanner's root resolution here would mean walking a REMOTE machine's
      // synced tree on every poll, and would drift from the stored value the
      // moment the two disagreed. A session with no rows yet (brand new, or
      // ingest hasn't caught up) falls back to a bare cwd basename, marked
      // `projectPending` so the client can render it as provisional. That label
      // is display-only and is never written anywhere.
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const live = heartbeats.entries(nowMs);
      // ONE grouped query for every beating session's activity span, not one
      // per session: it feeds both the transcript-growth signal below and each
      // session's burn anchor, and this handler runs every 10s per open browser.
      const spans = store.sessionActivitySpans(live.map((r) => r.sessionId));
      // ...and ONE more for every beating session's recently-active subagents,
      // on the same budget rule. Its lower bound is the widest window any agent
      // could still read `running` or `just finished` in, taken over the LAGGIEST
      // host present — per-host precision comes back below, where each agent is
      // judged against its OWN session's host allowance. Bounding the query at
      // all is what keeps it off a session's full history and, just as
      // importantly, keeps a days-old agent from ever reaching the fold.
      const maxLagMs = live.reduce((m, r) => Math.max(m, lagFor(r.host).lagMs), 0);
      const agentsBySession = store.liveSessionAgents(
        live.map((r) => r.sessionId),
        new Date(nowMs - agentWindowMs(maxLagMs)).toISOString(),
      );
      // ...and ONE more for what EVERY live session's main loop last SAID, on
      // the same budget rule. This is the sentence line under every row.
      //
      // BOTH `said` GATES ARE LIFTED HERE (live-row v3 PR 4), together, in the
      // merge that also renders the field. They had to move together: this query
      // filter and the `agents.length === 0` half of the emission gate below
      // each independently forced `said: null` on a non-delegating row, so
      // lifting either alone would have changed nothing a reader could see. What
      // the lift buys is the campaign's whole point — one uniform sentence line
      // for all three actors (session, main loop, subagent) instead of narration
      // that only delegating sessions got. Cost, measured on the production DB:
      // ~0.010 ms per added ghost row, ~1.0 ms per added heavy one.
      //
      // THE `folded` HALF STAYS, in the emission gate below: a days-idle ghost
      // keeps its one line and narrates nothing. `folded` is computed per session
      // ~90 lines down, long after this batch is issued, so it cannot narrow the
      // QUERY — it narrows the EMISSION, exactly as it did before.
      //
      // SAID_MEMO_NOTE — THE MITIGATION, and its one stated gap. Widening the set
      // from "delegating sessions" to "every live session" multiplies a ~1 ms
      // grouped MAX over `message_text` by the row count, every 10 s, per open
      // browser. So the answer is memoized per session and only the sessions
      // whose key MOVED are put in the id list: one batched call still, with a
      // shorter list.
      //
      // KEYED ON `sessionActivitySpans`' `lastIso` — MAX(timestamp) over
      // `messages` — and NOT on the payload's `lastActiveAtMs`. That field's
      // clock FREEZES outside `WORKING_WINDOW_MS`, so an idle row would key on a
      // constant and be served its sentence from this memo forever: precisely the
      // rows this design keeps sentences on.
      //
      // THE GAP, accepted and bounded: `lastIso` is a MAX over `messages` while
      // `said` reads `message_text`. A synthetic or interrupt assistant line
      // moves the sentence without moving the key, so a stale sentence survives
      // until the next USAGE-BEARING row lands. Measured on the production DB:
      // 0.09% of sessions disagree.
      // THE EMPTY STRING MERGES TWO NULLS ON PURPOSE: no span row at all (a
      // brand-new session, or one whose rows have not been ingested yet) and a
      // span row whose `lastIso` is null. Both mean the same thing to this memo
      // — "this session has no `messages` rows to have said anything in" — so
      // both must key to the same value, and both correctly stop keying the
      // moment a first row lands. A `??` per null would have made them two keys
      // for one state and re-queried the emptiest sessions every poll.
      const saidKeyFor = (id: string): string => spans.get(id)?.lastIso ?? "";
      const saidStale = live.filter((r) => {
        const memo = saidMemo.get(r.sessionId);
        return memo === undefined || memo.key !== saidKeyFor(r.sessionId);
      });
      const proseBySession = store.sessionsLastProse(saidStale.map((r) => r.sessionId));
      for (const r of saidStale) {
        const prose = proseBySession.get(r.sessionId);
        // SANITIZED INTO THE MEMO, not on the way out of it: the caps and the
        // control-character strip are a pure function of the text, so paying them
        // once per CHANGE rather than once per poll is free, and it keeps one
        // `sanitizeProse` call on the path (a second would re-cap and eat the
        // ellipsis).
        //
        // `sanitizeProse`, THE SUBAGENT READER'S OWN FUNCTION, at the same cap:
        // the loop's sentence and its agents' sit in one column, and the whole
        // point of the prose payload is that the panel gets ONE shape from both
        // producers — structure preserved, markup not left dangling at the cut.
        const cut = prose ? sanitizeProse(prose.text, SAID_MAX_CHARS) : null;
        saidMemo.set(r.sessionId, {
          key: saidKeyFor(r.sessionId),
          // `atIso` is the one field here with no ingress validation —
          // `message_text.timestamp` is NOT NULL but copied verbatim from the
          // JSONL, defaulting to `""` (`parse.ts`). Unparseable drops the whole
          // field, so a consumer doing `Date.parse(said.atIso)` never gets NaN.
          //
          // `skipped` IS LIVE SINCE live-uniform PR 4 and is now an array on
          // every row this server serves — `[]` where the turn opened with
          // prose, one entry where it opened with a payload. `null` survives on
          // the wire type only as "a server that predates the skip", which this
          // one is not.
          //
          // AN EMPTY `text` IS A SENTENCE HERE, and the test below must not be
          // `cut.text ? …`. A turn that is a fenced payload and nothing else —
          // 18.0% of what this panel draws — comes back with empty text and one
          // skipped block, and the row draws that block as a chip. Testing the
          // text would send `said: null` for exactly the rows the chip exists
          // for, which is the regression PR 1 accepted as temporary and this PR
          // is here to end.
          said:
            prose && cut !== null && Number.isFinite(Date.parse(prose.atIso))
              ? {
                  text: cut.text,
                  atIso: prose.atIso,
                  skipped: cut.skipped,
                  truncated: cut.truncated,
                }
              : null,
        });
      }
      // The memo is keyed by session id and fed by an unauthenticated ingress, so
      // it is pruned against the live set on every poll rather than left to grow
      // for the life of the process — the same rule `pruneLiveExpansion` applies
      // to the client's own per-session state, for the same reason.
      if (saidMemo.size > live.length) {
        const beating = new Set(live.map((r) => r.sessionId));
        for (const id of [...saidMemo.keys()]) if (!beating.has(id)) saidMemo.delete(id);
      }
      // WHICH SESSIONS THIS PAYLOAD HOLDS, told to the plan index ONCE, before
      // any row asks it anything — and taken back as a SNAPSHOT that the row loop
      // reads and the index cannot reshape.
      //
      // TWO REASONS IT IS A SNAPSHOT AND NOT A CALL PER ROW. The leg count is a
      // property of the PLAN, so a session resolving its legs on its own — corpus
      // attribution plus itself — let two sessions on one plan report `leg 2 of
      // 2` and `leg 3 of 3` in the same response. And this handler AWAITS the
      // per-agent sentence read below before the row loop, while the ingest tick
      // that rebuilds the index is SYNCHRONOUS — a `setTimeout` chain since
      // `startTickLoop`, and the timer it rides makes no difference: reading mutable
      // index state after that await meant a tick could drop the resolved live
      // set mid-payload, push every row onto the unbatched per-session fallback
      // the batch exists to replace, and grow the leg universe underneath rows
      // already rendered. Two concurrent pollers did the same to each other.
      //
      // Every row below therefore asks THIS object and nothing else. An unchanged
      // set at an unchanged generation gets the same object back, caches and all
      // (see `observeLive`), which is the common case on a 10 s poll.
      //
      // FOLDED GHOSTS ARE IN THE SET DELIBERATELY, and it is a semantic choice
      // rather than an oversight: a ghost's own strip is thrown away below
      // (`folded ? null`), but it stays a LEG of its plan, because it is a real
      // session that really worked the plan and the corpus attribution counts it
      // as one the moment the next ingest tick runs. Dropping it would make a
      // sibling's `leg 2 of 3` become `leg 2 of 2` because a tab went quiet for
      // half an hour. It costs one entry in the batched `sessionPromptTitles` and one
      // in the batched gate query; it costs no `planDispatches`, because the
      // `folded` check below runs above `snapshot.strip`.
      const planSnapshot = ctx.planIndex.observeLive(store, live.map((r) => r.sessionId));
      // THE PER-AGENT VERDICTS, computed for every live session BEFORE the row
      // loop rather than inside it — because the per-agent sentence read below is
      // ONE capped pass over the whole poll, and it needs to know every agent
      // that will be drawn before it can shed a stable subset (see
      // `AgentProseReader.read`: the shed order is part of the contract).
      //
      // Each agent is judged against ITS OWN session's host lag: running, briefly
      // visible just-finished, or dropped. The running ones are the third signal
      // behind the session's dot — the one that keeps a session whose main loop
      // is blocked delegating from reading idle on flat counters.
      const liveAgentsBySession = new Map<string, LiveAgentWithState[]>();
      for (const rec of live) {
        const lagMs = lagFor(rec.host).lagMs;
        liveAgentsBySession.set(
          rec.sessionId,
          (agentsBySession.get(rec.sessionId) ?? []).flatMap((a) => {
            const agentState = agentLiveState(
              Date.parse(a.lastActivityIso),
              a.finishedAt === null ? null : Date.parse(a.finishedAt),
              lagMs,
              nowMs,
            );
            return agentState === null ? [] : [{ ...a, agentState }];
          }),
        );
      }
      // ...and WHAT EACH OF THOSE SUBAGENTS LAST SAID, off the end of its own
      // `agent-<id>.jsonl` — the one narration on this panel that cannot come
      // from the database, because `message_text` holds main-loop prose only
      // (`messageTextsFromEntry` drops sidechain entries by contract).
      //
      // THIS IS WHERE `/api/live`'S "NO DISK I/O" INVARIANT ENDS, deliberately
      // and in this merge. The three bounds that make it safe on a 10 s poll are
      // `AgentProseReader`'s and are stated there: windowed (a tail read costs
      // its window, not the file), cached (an agent that has not written since
      // the last poll costs one `stat`), capped (`MAX_AGENTS_PER_POLL`, shed in a
      // stated order, `PREVIEW_CONCURRENCY` lanes wide). Measured worst case:
      // ~10.7 ms for an uncached 32-agent poll.
      //
      // THE FILE COMES FROM `liveAgentFiles` AND NOWHERE ELSE. An agent with no
      // own transcript has no row there and therefore no target here, which is
      // the rule that makes "the parent's prose on a child row" impossible rather
      // than merely unlikely — see that method, and the `isSidechain` gate inside
      // the reader that closes the same door from the other side.
      //
      // FOLDED SESSIONS ARE NOT EXCLUDED HERE, AND THAT IS A BOUNDS ARGUMENT
      // RATHER THAN AN OVERSIGHT. A folded ghost's agents draw nothing — the row
      // loop below discards their sentences at `folded ? null` — so any target
      // one contributed would be work done and thrown away, and worse, it would
      // occupy one of `MAX_AGENTS_PER_POLL`'s 32 slots and could shed an agent
      // that IS drawn. It cannot happen today, twice over:
      //
      //   * `agentLiveState` (applied one block up, building
      //     `liveAgentsBySession`) drops any agent quiet longer than
      //     `WORKING_WINDOW_MS` (90 s) + host lag, or `AGENT_LINGER_MS` (3 min)
      //     + lag once returned — ~5.5 min at the worst observed lag, against
      //     `IDLE_FOLD_MS`'s 30 minutes of session quiet. A session cannot be
      //     folded and still have an agent in this list.
      //   * a running agent feeds `runningAgentCount` into `deriveLiveState`,
      //     which reads the session `working` — so it never reaches the fold.
      //
      // WHY THE COMMENT RATHER THAN THE GUARD: `folded` needs `derived`, which
      // is computed per row inside the loop below (and `applyDerived` mutates
      // `rec` as it goes), so excluding here would mean hoisting the whole
      // derive pass above the pair list. THE TWO BOUNDS ARE TUNED IN DIFFERENT
      // FILES AND FOR DIFFERENT REASONS — 30 min of fold in `livestate.ts`,
      // 90 s/3 min of agent visibility beside it, 32 slots in `agent-prose.ts`.
      // If `IDLE_FOLD_MS` is ever cut toward the agent window (or the agent
      // window widened toward it), this stops being unreachable and the hoist
      // becomes the fix. That is the load-bearing half of this note.
      const agentFileByKey = new Map<string, string>();
      for (const f of store.liveAgentFiles(
        [...liveAgentsBySession].flatMap(([sessionId, as]) =>
          as.map((a) => ({ sessionId, agentId: a.agentId })),
        ),
      )) {
        agentFileByKey.set(agentProseKey(f.sessionId, f.agentId), f.file);
      }
      const prose = await agentProse.read(
        [...liveAgentsBySession].flatMap(([sessionId, as]) =>
          as.flatMap((a) => {
            const file = agentFileByKey.get(agentProseKey(sessionId, a.agentId));
            return file === undefined
              ? []
              : [{ sessionId, agentId: a.agentId, file, lastActivityIso: a.lastActivityIso }];
          }),
        ),
      );
      // THE ONE BOUND THAT IS INVISIBLE IN THE PAYLOAD, said out loud ONCE.
      // `filesRead`, `cacheHits` and `retries` are cost — they show up as
      // latency, which is observable from outside. `shed` is different: it means
      // some agent that IS on the panel got no sentence for no reason a reader
      // can see, and the row renders exactly as it does for an agent that simply
      // has not spoken. Nothing else would ever say so.
      //
      // ONCE PER PROCESS, not per poll: this route runs every 10 s per open
      // browser, and a cap that is being hit is being hit continuously — a line
      // per poll would be a log flood that says one thing. The flag is
      // deliberately never reset; the message is "this deployment has crossed
      // the cap", which is a tuning fact, not an incident.
      if (prose.shed > 0 && !proseShedWarned) {
        proseShedWarned = true;
        console.warn(
          `[live] per-agent sentence cap reached: ${prose.shed} of ` +
            `${prose.shed + MAX_AGENTS_PER_POLL} live agents were shed this poll and will ` +
            `render without a sentence. The shed order is stable (least-recently-active ` +
            `first), so the same rows are affected until the fan-out changes. Raise ` +
            `MAX_AGENTS_PER_POLL in agent-prose.ts if this is now the normal shape. ` +
            `Logged once per process.`,
        );
      }
      const agentSentences = prose.sentences;
      const byHost = new Map<string, Record<string, unknown>[]>();
      // A HOST WITH A REAPER BUT NO LIVE SESSIONS IS STILL A HOST. The groups
      // below are built from live records, so a machine whose sessions have all
      // ended disappears from the payload entirely — and takes `lastReaperIso`
      // with it, which is the one field that could have said its sweep is still
      // running. That makes "this host is quiet" and "this host's reaper died
      // and its sessions were evicted" the same picture, which is the exact
      // ambiguity the report exists to remove. Seeded as EMPTY GROUPS (rather
      // than a second top-level map) so the client's host type is unchanged and
      // rendering one stays a panel decision.
      for (const hostLabel of reaperReports.hosts()) {
        if (!byHost.has(hostLabel)) byHost.set(hostLabel, []);
      }
      // ONE folder-set read and one name read for the whole poll
      // (`liveSessionTitle`).
      const isFolderName = store.folderNameTest();
      const storedNames = store.sessionDisplayNames(
        live.map((r) => r.sessionId),
        isFolderName,
      );
      for (const rec of live) {
        const origin = store.sessionOrigin(rec.sessionId);
        // An EVENT-ONLY row has no blob at all, so its cwd comes from the hook
        // payload — which is the whole reason the capture script forwards one.
        // Without it a beat-less row would render a bare session id, which is
        // the least useful thing on a panel whose columns are all identity.
        const cwd = rec.latest?.cwd || rec.eventCwd || "";
        const cwdName = cwd.replace(/\/+$/, "").split("/").pop() || null;
        const span = spans.get(rec.sessionId);

        // The DB/agent half of the fold. The counter half already ran on the
        // ingest path (see `POST /api/heartbeat`), so this call passes no
        // heartbeat: it re-ages the counter window against the current instant
        // and ORs in the two signals that only exist here. Idempotent — a
        // second poll a second later returns the same verdict with the same
        // `sinceMs` — which is what makes persisting the merged record safe.
        //
        // The DB-derived signals are lag-compensated per host — a pushed
        // remote's rows are minutes old even mid-burst, so on a 90s recency
        // test they would never fire and the busiest machine in the house would
        // read idle. Hosts the config doesn't know (an unaliased sender,
        // grouped under its raw name) get the REMOTE allowance: they are more
        // likely to be a machine we sync from than this one, and the failure
        // modes are not symmetric — these signals can only ever extend
        // `working`, so an over-generous lag costs a late idle, while a
        // too-tight one calls live work dead.
        const hostLag = lagFor(rec.host);
        // This session's agents with their verdicts, from the pass above — see
        // `liveAgentsBySession`, which had to run before the row loop so the
        // sentence read could cap and shed over the whole poll at once.
        const agents = liveAgentsBySession.get(rec.sessionId) ?? [];
        const runningAgentCount = agents.filter(
          (a) => a.agentState === "running",
        ).length;
        const derived = liveState(
          rec.derived,
          null,
          {
            // Main-loop rows only (see `sessionActivitySpans`): a session whose
            // only fresh rows are a subagent's has no transcript signal, and
            // reads `working` through the running-agent signal instead.
            transcriptMaxTsMs: span?.lastIso ? Date.parse(span.lastIso) || null : null,
            runningAgentCount,
            signalLagMs: hostLag.lagMs,
          },
          nowMs,
        );
        applyDerived(rec, derived, nowMs, { project: origin.project, isFolderName });
        // The per-agent tool tails, aged out HERE rather than in the fold: the
        // map has no clearing event but `SubagentStop`, and an agent that went
        // quiet is one whose tail should stop being narrated, not one whose
        // stored entry must be rewritten on every poll.
        const agentTools = liveAgentTools(derived.agentTool, nowMs);
        // ...and their tool COUNTS, aged out on the same bound but by a FILTER:
        // the stored entry survives, because an entry that is dropped and later
        // re-created restarts at 1 and reports a confident wrong number for an
        // agent that has been working for an hour (see `liveAgentToolCounts`).
        const agentCounts = liveAgentToolCounts(derived.agentToolCount, nowMs);
        // Ghosts skip the burn query entirely: it walks every row the session
        // ever wrote, and in the real corpus 4 of 6 beating sessions are
        // days-idle tabs that the panel folds away unread.
        const sessionDurationMs = rec.latest?.sessionDurationMs ?? null;
        const folded = isFoldedIdle(derived, sessionDurationMs, nowMs);
        // What this session's main loop last SAID, and how many tool calls it
        // has made since — read out of the memo ABOVE the row literal, because
        // the second is meaningless without the first and both must answer to
        // one gate. Restating the gate twice inside the literal is how the two
        // fields would eventually disagree about which rows get narration.
        //
        // THE GATE IS NOW `folded` AND NOTHING ELSE (live-row v3 PR 4). The
        // `agents.length === 0` half is gone with the query filter it partnered:
        // every non-folded live session gets its sentence, delegating or not.
        // What the fold keeps out is a ghost — a row whose whole job is to be one
        // quiet line — and it keeps the COUNT out with it on the client, since
        // `Stop` nulls the turn anchor but a decay to idle does not, and a folded
        // ghost printing `12 tools` beside `idle 4h` would be narrating a turn
        // that ended hours ago.
        const said = folded ? null : (saidMemo.get(rec.sessionId)?.said ?? null);
        // ...and WHICH PLAN this session is executing, read out of the poll's
        // snapshot. Read here rather than in a pass of its own because it is
        // per-row work with no cross-row cap to coordinate (unlike the agent
        // sentences), and skipped entirely for a folded ghost on the same rule
        // `said` follows: a folded block is one quiet line, and a plan strip on
        // it would be the plan a tab left open for six hours WAS working on.
        //
        // THE FOLD IS CHECKED FIRST, not applied to the answer: a ghost's strip
        // is discarded, so computing one costs a `planDispatches` to throw away.
        // The ghost is still a leg of its plan — that half was decided at
        // `observeLive`, where the reasoning is.
        const plan: LivePlanStrip | null = folded
          ? null
          : planSnapshot.strip(store, rec.sessionId);
        byHost.set(rec.host, byHost.get(rec.host) ?? []);
        byHost.get(rec.host)!.push({
          sessionId: rec.sessionId,
          // Which view of the provider switch this row belongs to. The payload
          // carries every row; the client draws the ones its view names.
          corpus: corpusOf(DEFAULT_PROVIDER, rec.account ?? undefined),
          project: origin.project ?? cwdName,
          projectPending: origin.project === null,
          title:
            liveSessionTitle(
              { sessionName: rec.latest?.sessionName, eventTitle: rec.eventTitle },
              isFolderName,
              storedNames.get(rec.sessionId),
            ) ?? cwdName,
          model: rec.latest?.model ?? rec.eventModel,
          cwd: cwd || null,
          // The zmx/supacode session this row is running inside, sanitized on
          // ingress (`ZMX_SESSION_RE`). Null on an event-only row and on any
          // session not under zmx — both mean the same thing to the panel: no
          // attach link.
          zmxSession: rec.latest?.zmxSession ?? null,
          // Every counter below is BLOB-ONLY and stays null on an event-only
          // row. That is the honest rendering: the status line is where cost and
          // context live, and a session that has never rendered one has not told
          // anyone what it spent. Null says "not reported"; 0 would say "free".
          contextPct: rec.latest?.contextPct ?? null,
          contextTokens: rec.latest?.contextTokens ?? null,
          sessionCostUSD: rec.latest?.sessionCostUSD ?? null,
          sessionDurationMs,
          // NULLABLE since PR 6 — a client-type change, called out in the README
          // rather than hidden behind "additive". An event-only row has never
          // received a heartbeat, and dating one from `lastEventAtMs` would be a
          // lie about which pipe delivered it.
          lastHeartbeatIso: rec.receivedAtMs === null ? null : new Date(rec.receivedAtMs).toISOString(),
          lastHeartbeatAgeSeconds:
            rec.receivedAtMs === null ? null : Math.round((nowMs - rec.receivedAtMs) / 1000),
          // When the hooks first told us about this session ("armed since") and
          // when they last did. Held apart deliberately: a healthy all-idle host
          // emits nothing for hours, so a single "last event" field would make
          // the panel unable to tell a quiet armed host from an unarmed one.
          hooksFirstSeenIso:
            rec.hooksFirstSeenMs === null ? null : new Date(rec.hooksFirstSeenMs).toISOString(),
          lastEventIso:
            rec.lastEventAtMs === null ? null : new Date(rec.lastEventAtMs).toISOString(),
          // This row's `idle` was DECAYED, not told: every event that would have
          // ended the turn was lost. The panel says so rather than presenting a
          // guess as the CLI's word.
          inferred: derived.inferred,
          // `PreCompact` fired and nothing has closed it out — the row's
          // compaction chip, and since PR 8 the ONLY thing that raises it. The
          // 15%-context-remaining heuristic it replaced was a guess about a
          // threshold nothing here knows, on a number a session that never
          // renders a status line does not report at all.
          compactionPending: derived.compactionPending,
          // The tool tail (PR 8): what this session's main loop is on right
          // now, or was when its turn ended. Null between turns by design —
          // `UserPromptSubmit`, `Stop` and `SessionEnd` all clear it, because a
          // stale tool name reads exactly like a live one.
          toolName: derived.lastToolName,
          toolSummary: derived.lastToolSummary,
          // What this session's main loop last SAID, as the model wrote it —
          // the sentence line under this row, and the one thing on the panel
          // that says what the work is FOR rather than which file it touched.
          //
          // GATED ON `folded` ALONE (live-row v3 PR 4). The old second half,
          // "only a session with subagents", went with the query filter above:
          // every non-folded live session narrates now, which is the campaign's
          // whole point. The fold is restated rather than shared — the two
          // `folded`s run on different clocks (`isFoldedIdle` here, `liveFolds`
          // in `liveview.ts`) and can disagree at the `IDLE_FOLD_MS` boundary, so
          // this is the same RULE and not the same verdict, and a non-folded
          // block with `said: null` (no ingested prose yet) stays ordinary.
          //
          // SANITIZED, not merely escaped, in exactly ONE call, up in the memo: a
          // text node covers HTML (which is why `toolSummary` is raw) but not the
          // C0 controls and BIDI overrides that let a line forge the rows around
          // it, and ingest strips only the two snippet markers. Null for an
          // all-whitespace result is the no-prose null: the row draws no sentence
          // line at all.
          //
          // `{ text, atIso, skipped, truncated }` SINCE THE PROSE PAYLOAD, and
          // the text now carries its own NEWLINES: the sanitizer stopped
          // flattening them (88.3% of the loop's newest lines have one), so the
          // shape had to grow the flag that says the text was cut and the field
          // the fence-skip fills. BOTH ARE LIVE SINCE live-uniform PR 4:
          // `skipped` is an array on every row this server serves (`[]` where
          // the turn opened with prose), and a row whose turn was a payload and
          // nothing else arrives with an EMPTY `text` beside a non-empty
          // `skipped` — see the memo above, which is where both are set.
          said,
          // WHICH PLAN THIS SESSION IS EXECUTING, and where it has got to —
          // `{ slug, title, url, step, total, round, leg, legs, handovers }` or
          // null, with leg/legs/handovers null for a first-prompt-only session
          // (see `LivePlanStrip` and `LivePlanIndex.observeLive`). NO `via`:
          // under the agreement gate it could only ever say "both", and it is
          // where the discriminator goes if the rule is ever widened.
          //
          // NULL IS THE COMMON ANSWER and is not a defect: this is a
          // `/fable-orchestrate`-shaped surface, gated on the session having
          // dispatched an implementation-class subagent, and only 34 SESSIONS of
          // the corpus's 18,655 ever have (2026-08-14). A session that merely
          // READ a plan file gets null, deliberately — a wrong attribution is
          // worse than no strip, which is this feature's own stop trigger.
          //
          // FRESHNESS IS ONE INGEST TICK (1 minute as deployed), not the poll:
          // every field is derived from ingested rows, and the join that produces
          // them is warmed on the tick. See `planlive.ts`.
          //
          // ZERO DISK I/O IN THE REQUEST PATH, stated in the `AgentProseReader`
          // form because this is the other surface that could have had some: the
          // plan FILES are read on the ingest tick and mtime-cached there
          // (`PlanDirCache`), never here, so nothing on this route stats or opens
          // a file for the strip. THE PER-POLL BOUND IS A MAP LOOKUP — the
          // snapshot is keyed on the warm generation and the live set, neither of
          // which moves between two polls of an unchanged panel, and a poll that
          // moves neither gets the same object and its filled caches back. The
          // FIRST poll after an ingest tick pays, per non-folded session: one batched
          // `sessionPromptTitles` and one batched gate query for the whole payload
          // (`observeLive`), then one `planDispatches` per session with a strip
          // and one `planSessionAggregates` per PLAN — measured 5.5-12.4 ms per
          // session, against a 90 ms tick-side refresh it does not repeat.
          plan,
          // How many MAIN-LOOP tool calls this server has seen at or after the
          // instant of `said` — the honesty counter beside the narration. A
          // sentence twenty tool calls old reads exactly like a fresh one, and
          // this is the only field that tells a reader which they are looking
          // at.
          //
          // NULL means UNKNOWN, and it is the only thing null means. Three
          // ways to get one, and they are the same statement: there is no
          // sentence to count from (`said` is null, same gate — the count is
          // meaningless without it), or the sentence falls outside the stretch
          // the ring can vouch for — older than its observation window (the
          // restart case) or further ahead of this server's clock than skew
          // explains (a fast sender, whose entries would otherwise all sort
          // below every sentence and read a permanent zero). Both window tests
          // live in `toolsSinceAnchor`, which is why `nowMs` is threaded in.
          //
          // A genuine ZERO — ring warm, nothing done since it spoke — is a `0`,
          // distinct from all three, because downstream a zero is not neutral:
          // it is what will route the row to the "waiting on N" reading, and
          // claiming that about a busy session is the one error this counter
          // must not make.
          //
          // A LOWER BOUND, always: fire-and-forget POSTs can be shed, and the
          // ring saturates at `MAX_TOOL_RING` (64), which is meant to be drawn
          // as `64+`. The cap is the ring's own size on purpose — one number
          // behind count and label, so the two cannot disagree.
          toolsSince:
            said === null ? null : toolsSinceAnchor(derived, Date.parse(said.atIso), nowMs),
          // How many tool calls this session's main loop has made SINCE ITS
          // CURRENT PROMPT — the count the tool tail draws instead of an input
          // summary.
          //
          // READ IT ALONGSIDE `working 4m`, NOT AS THE SAME SPAN. An earlier
          // version of this comment claimed they shared one anchor and
          // therefore "cannot disagree"; they do not and they can. `sinceMs`
          // moves on any told transition (a permission prompt, a decay) and
          // this anchor moves only on a prompt, so a blocked row can honestly
          // read `waiting 20s · 12 tools`. That is the fix, not a discrepancy:
          // the version where the two agreed by construction was the version
          // that reported `0 tools` on every blocked row.
          //
          // THE POINT IS WHAT IT REPLACES. The tail used to spend the row on one
          // scalar out of `tool_input` — for `Bash` that is the command line
          // verbatim, so a row read `curl -s "http://127.0.0.1:8787/api/live"
          // -o /tmp/live.json -w "http %{ht…`: 120 characters of shell to say
          // the session is busy. The count says that in eight, and the command
          // moves to the tooltip where a reader who wants it can still get it.
          //
          // FREE, WHICH `toolsSince` IS NOT, and that asymmetry is the whole
          // reason this field exists rather than the prose gate being lifted:
          // `said` needs a grouped MAX over `message_text` (~1 ms per heavy
          // session, every 10 s, per open browser), while this reads a
          // memory-resident ring against a memory-resident stamp. No query, no
          // ingest window, no join — so unlike `said` it is emitted for EVERY
          // live session, delegating or not.
          //
          // NULL IS UNKNOWN, same contract as `toolsSince`, and here the common
          // way to get one is a dashboard restarted mid-turn: the ring is
          // memory-only, so it cannot vouch for a turn that started before it
          // did. The row draws no count at all rather than a confident
          // undercount. Saturates at `MAX_TOOL_RING` (64), drawn `64+`.
          // ANCHORED TO `turnStartMs`, NOT TO `sinceMs`. The first version of
          // this used `sinceMs` on the reasoning that it is what the row's own
          // `working 4m` counts from — true, and wrong: that stamp is this
          // SERVER's receive clock while the ring holds the SENDER's, and it
          // moves on any state change. Review measured all three consequences
          // on a branch server (a 25 s-behind sender reporting `0 tools` on ten
          // real calls; every `needs-attention` row reading zero; a decayed row
          // the same). `turnStartMs` is set only by `UserPromptSubmit` and
          // clamped exactly as ring entries are — see its own doc comment.
          //
          // Its own function rather than the prose counter with a knob: the
          // two differ in whether a cold-ring guard is needed at all, which is
          // a fact about where each anchor comes from and not a setting. See
          // `toolsThisTurn` in livestate.ts — a live probe caught the version
          // that spelled the guard out in time.
          toolsThisTurn: toolsThisTurnCount(derived, nowMs),
          state: derived.state,
          stateSinceIso: new Date(derived.sinceMs).toISOString(),
          // The hook's own words, sanitized and capped ("Claude needs your
          // permission to use Bash"). Present only while the row is red — it is
          // the context that makes a red dot actionable without opening the
          // terminal, and it is meaningless attached to any other state.
          attentionMessage: derived.state === "needs-attention" ? derived.attentionMessage : null,
          // "Was working for a while, then stopped" — a HINT, never a claim.
          // Nothing in the transcripts says a session finished, so this is the
          // shape of a finish (a long working spell that ended) shown for a few
          // minutes and then dropped, rather than a state of its own.
          finishedHint: hasFinishedHint(derived, nowMs),
          // Server-clock ms of the last observed counter move, and of the last
          // moment ANY signal vouched for this session. The panel folds
          // long-idle ghosts on the latter (PR 0: 4 of 6 real sessions were
          // days-idle re-renders) and renders `null` — never observed moving —
          // as indefinitely quiet rather than as an age. Payload, not
          // diagnostics.
          lastAdvancedAtMs: derived.lastAdvancedAtMs,
          lastActiveAtMs: lastActiveAtMs(derived),
          burnPerHour: folded
            ? null
            : sessionBurnPerHour(
                store,
                rec.sessionId,
                sessionDurationMs,
                span?.firstIso ?? null,
                hostLag.lagMs,
                nowMs,
              ),
          // Delegated work, from the transcripts rather than the heartbeat: the
          // status line has no idea its session spawned anything. `agentType` is
          // null only inside the seconds-wide window before the agent's first
          // assistant line is ingested, and for legacy transcripts that predate
          // `attributionAgent` and whose link half hasn't arrived either.
          agents: agents.map((a) => {
            // This agent's own tool tail, from the hook events its PARENT's
            // `session_id` delivered — aged out on read (`liveAgentTools`), so
            // an agent nothing has been heard from for half an hour narrates
            // nothing rather than narrating something half an hour stale.
            // Absent for every agent on an unarmed host, and for one whose
            // `SubagentStop` has landed: both are null, like the main loop's
            // tail between turns.
            //
            // Indexed, not `hasKey`-guarded, and safe only because
            // `liveAgentTools` returns a NULL-PROTOTYPE map: `a.agentId` comes
            // from `messages.agent_id`, which the scanner takes verbatim off a
            // transcript, so an agent named `constructor` would otherwise index
            // straight into `Object.prototype` and be served `toolName:
            // "Object"`.
            const tail = agentTools[a.agentId] ?? null;
            // ...and this agent's OWN SENTENCE, off its own transcript's tail
            // (`AgentProseReader`, read once for the whole poll above). Null is
            // the ordinary answer roughly half the time and is NOT an error: 18%
            // of live instants have no agent prose at all yet (a subagent's
            // opening move is usually a tool call), and the ladder's window can
            // miss a line on the fastest writers. A null draws NO sentence line —
            // never a blank one, and never the parent's words on a child row.
            //
            // Suppressed on a folded ghost with the loop's own, on that row's one
            // rule: a folded block draws no child rows at all, so serving prose
            // for them would be shipping model text over an unauthenticated route
            // to nothing.
            const agentSaid = folded
              ? null
              : (agentSentences.get(agentProseKey(rec.sessionId, a.agentId)) ?? null);
            return {
              agentId: a.agentId,
              agentType: a.agentType,
              skill: a.skill,
              // The launching call's own label for this agent
              // ("review:correctness"), from `agent_links.description`. Null is
              // ROUTINE and renders as nothing at all: the column is
              // forward-only, and a synchronous agent has no `agent_id` to join
              // on until it returns. Typed nowhere on the way out of this
              // literal (it lands in `Record<string, unknown>[]`), so this line
              // is the one site the compiler cannot check — the store
              // round-trip test is what covers it.
              description: a.description,
              model: a.model,
              state: a.agentState,
              tokens: a.totalTokens,
              costUSD: a.costUSD,
              startedAt: a.startedAt,
              toolName: tail?.name ?? null,
              toolSummary: tail?.summary ?? null,
              // HOW MANY calls this agent has been observed making — the row's
              // half of the campaign's one uniform answer (the loop gets
              // `toolsThisTurn` above; this is the same question asked of an
              // actor that has no turn of its own).
              //
              // NULL IS THE ORDINARY ANSWER for an agent on an unarmed host, in
              // the seconds before its first call, and in the minutes after a
              // restart — the map is memory-only. The panel draws NOTHING for a
              // null: no placeholder, no `0`. A count of 0 is not among the
              // values this field can take, since the entry that carries it is
              // created BY a call.
              //
              // Only `n`. The RING itself stays off the wire — 64 numbers per
              // agent, per poll, to answer one arithmetic question — and the
              // question is answered here instead, in `toolsSince` below.
              //
              // Indexed rather than `hasKey`-guarded for the reason the tail
              // above is: `liveAgentToolCounts` returns a null-prototype map.
              toolCount: agentCounts[a.agentId]?.n ?? null,
              said: agentSaid,
              // HOW MANY OF THIS AGENT'S CALLS LANDED AT OR AFTER ITS SENTENCE —
              // the same honesty clause the main loop's `toolsSince` carries,
              // asked of the agent's own ring against the agent's own words, and
              // computed server-side so the ring never has to cross the wire.
              //
              // A FILTER OVER THE RING, never an index into it: the ring is
              // append-ordered by ARRIVAL and a straggler POST parks an old stamp
              // at the end, so nothing here may assume the stamps are sorted (see
              // `agentToolsSinceAnchor`, and `AgentToolCount.ring`).
              //
              // NULL IS UNKNOWN AND RENDERS AS NO CLAUSE AT ALL — never "0 calls
              // since". Four ways to one: no sentence to anchor on, no counter
              // entry (an unarmed host, or the minutes after a restart, when the
              // map is dropped from the mirror), a sentence older than the window
              // this ENTRY has been watching (its own `bornMs`, which is what
              // makes a post-eviction rebirth read `null` instead of a confident
              // "1 call since"), or a sender clock too far ahead to compare.
              //
              // THE WHOLE ENTRY IS PASSED, not its `ring`: the ring and its birth
              // instant have to come from the same entry, and a call site that
              // had to remember both is one that will eventually pass one.
              //
              // SATURATES AT `MAX_TOOL_RING`. The ring holds 64 stamps, so an
              // agent that has made 200 calls since it spoke returns exactly 64 —
              // which the panel draws as "64 or more", never as an exact number.
              toolsSince:
                agentSaid === null
                  ? null
                  : agentToolsSinceAnchor(
                      derived,
                      agentCounts[a.agentId],
                      Date.parse(agentSaid.atIso),
                      nowMs,
                    ),
            };
          }),
        });
      }
      return json({
        generatedAt: nowIso,
        // How long an UNARMED row survives heartbeat silence — unchanged, and
        // still fed from `STALE_SNAPSHOT_SECONDS`, which is deliberately NOT
        // redefined for the told-idle bound: that constant also governs
        // rate-limit snapshot staleness at two unrelated sites, and widening it
        // to 90 minutes there would have quietly stopped the limits panel
        // flagging a stale snapshot.
        staleAfterSeconds: Math.round(heartbeats.staleMs / 1000),
        // The sibling: how long a row the HOOKS told us about survives with no
        // events. An interim ~90 min in PR 6; PR 7's reaper raises it to 24 h,
        // because only then is there something that can detect a gone session —
        // and only ON A HOST WHERE THE REAPER IS ACTUALLY REPORTING, which is
        // why this is the covered-host number and each host group carries the
        // bound it is really living under.
        toldIdleAfterSeconds: Math.round(heartbeats.toldIdleMs / 1000),
        // The bound a host with no fresh reaper report falls back to.
        toldIdleNoReaperSeconds: Math.round(heartbeats.toldIdleNoReaperMs / 1000),
        // Loud, structured surfacing of hosts whose raw name no `hostAliases`
        // entry covered — they are grouped separately above, so a phantom host
        // group with SESSIONS in it always has a matching line here explaining
        // it. It no longer covers every group on the panel: a host that only
        // ever posted a reaper report is seeded as an empty group below and
        // resolves through `aliasOrRaw`, which does not feed this set on
        // purpose (see its doc comment — an unauthenticated ingress must not be
        // able to crowd a bounded diagnostic with invented names). The panel
        // explains that case where it arises instead, in the empty group's own
        // body line.
        unaliasedHosts: [...hostResolver.unaliased].sort(),
        hosts: [...byHost.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([hostLabel, sessions]) => ({
            host: hostLabel,
            sessions,
            // The PR 7 sweep's last pass on this host, with its counts. Held
            // apart from the sessions for the reason the field exists: a pass
            // that reaps nothing produces no other trace anywhere, so "ran, saw
            // zero" and "has not run since Tuesday" would otherwise look
            // identical. `reaperRefused` is the >50% safety valve having fired —
            // visible rather than silent, because a refused pass means the panel
            // is knowingly showing rows the sweep believes are dead.
            ...reaperFields(hostLabel, nowMs),
            // How far behind reality this host's DB-derived figures are (burn,
            // and the transcript signal behind the dot). Non-zero even for the
            // local machine — its own ingest loop runs once a minute — so
            // `synced` is what marks a PUSHED remote, which is the only case
            // worth a caveat in the panel.
            signalLagSeconds: Math.round(lagFor(hostLabel).lagMs / 1000),
            synced: lagFor(hostLabel).remote,
            // This machine's ttyd, from `config.liveAttach` — the half of the
            // attach link the sessions cannot carry. Null (the default) means
            // no row in this group offers one.
            attachBase: attachBases.get(hostLabel) ?? null,
          })),
      });
    },
  });
  table.set("/metrics", {
    GET: async (req, q) => {
      const now = Date.now();
      if (!rowsCache || now - rowsCache.at >= METRICS_CACHE_MS) {
        rowsCache = { rows: store.metricsRows(), at: now };
      }
      // Gauges are cheap (small file reads + arithmetic), so re-select both
      // windows every scrape rather than freezing them in the row cache — under
      // the same declared reset `/api/limits` reads, or the export contradicts
      // the card (2026-09-06: 0.49 here, 30 % there, for 80 minutes).
      const nowSec = Math.floor(now / 1000);
      const gauges = limitsGauges(
        bestSnapshots(readSnapshotsFrom(rateLimitsDirs), nowSec, weeklyWindowStart()),
        nowSec,
      );
      if (!transportCache || now - transportCache.at >= METRICS_CACHE_MS) {
        transportCache = {
          at: now,
          hosts: transportRoots.flatMap((r) => {
            // A root with no host label has nothing to label the series with;
            // `rootsFromConfig` always sets one on a remote, so this is the type
            // being wider than the producer, not a case in the wild.
            if (!r.host) return [];
            const ms = newestFileMtimeMs(r.dir);
            // An empty or absent tree emits NO sample rather than a 0: a remote
            // that has never pushed has no freshness to report, and 1970 would
            // page someone.
            if (ms === null) return [];
            return [{ host: r.host, sec: Math.floor(ms / 1000), ...(r.account ? { account: r.account } : {}) }];
          }),
        };
      }
      const transport = transportCache.hosts;
      // Newest INGESTED message per host — end-to-end freshness, read FRESH on
      // every scrape. It carried a 60 s TTL until this PR, an explicitly-labelled
      // stopgap for a missing index; `idx_messages_host_timestamp` (store.ts
      // SCHEMA, where the reasoning and the measurement are) made the cache cost
      // resolution on a freshness gauge to save nothing.
      const lastMessage = store.lastMessageByHost().flatMap(({ host, iso }) => {
        // A row whose timestamp will not parse is DROPPED, not emitted: a NaN
        // sample is a parse error for the whole scrape, not one bad series.
        const ms = Date.parse(iso);
        return Number.isFinite(ms) ? [{ host, sec: Math.floor(ms / 1000) }] : [];
      });
      const ops: OpsMetricsInput = {
        ingest: {
          lastSuccessSec:
            ingestStats.lastSuccessMs === null
              ? null
              : Math.floor(ingestStats.lastSuccessMs / 1000),
          lastDurationSec:
            ingestStats.lastDurationMs === null
              ? null
              : ingestStats.lastDurationMs / 1000,
          errorsTotal: ingestStats.errors,
        },
        lastMessageByHost: lastMessage,
        remoteTransportByHost: transport,
        // Milliseconds in the accounting, seconds on the wire — the same
        // boundary conversion `ingest.lastDurationSec` above makes. A phase with
        // no sample yet is dropped rather than sent as 0, because 0 s is a
        // legitimate reading for a tick with nothing to do — and `steady` HAS no
        // sample for the first interval of a process, since the boot tick writes
        // `bootMs` alone. Dropping it there is the point: a `steady` series
        // holding boot's cold pre-pass is the misreading the phase label exists
        // to prevent.
        tickDurations: [
          ...(tickStats.bootMs === null
            ? []
            : [{ phase: "boot", sec: tickStats.bootMs / 1000 }]),
          ...(tickStats.steadyMs === null
            ? []
            : [{ phase: "steady", sec: tickStats.steadyMs / 1000 }]),
        ],
        tickStages: [
          { stage: "prepass", sec: tickStats.stages.prepassMs / 1000 },
          { stage: "scan", sec: tickStats.stages.scanMs / 1000 },
          { stage: "warm", sec: tickStats.stages.warmMs / 1000 },
          // DROPPED on a tick the cadence skipped, one the backoff shed, and one
          // that threw, on the same rule as an unmeasured `phase`: a 0 s plan
          // stage reads as a rollup that ran and cost nothing, which is the
          // opposite of what happened in each case. `tickStageShed` below is
          // where a shed tick is visible; `ingest_errors_total` is where a
          // thrown one is; a cadence skip is the configured schedule.
          ...(tickStats.stages.plansMs === null
            ? []
            : [{ stage: "plans", sec: tickStats.stages.plansMs / 1000 }]),
        ],
        tickStageShed: [{ stage: "plans", count: tickStats.shed.plansTotal }],
        eventsShed: [...eventsShed].map(([event, count]) => ({ event, count })),
        ...(build ? { build } : {}),
        processStartSec: Math.floor(startedAtMs / 1000),
      };
      return new Response(renderMetrics(rowsCache.rows, gauges, ops), {
        headers: {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    },
  });
  // Which commit this process serves — a sha that differs from the checkout's
  // HEAD means pulled but never restarted.
  table.set("/api/version", {
    GET: () =>
      json({
        sha: build?.sha ?? null,
        dirty: build?.dirty ?? null,
        startedAt: new Date(startedAtMs).toISOString(),
        pid: process.pid,
      }),
  });
  table.set("/api/recent", {
    GET: async (req, q) => {
      // Recent usage over a rolling window, broken down by project and model.
      // `window` is minutes (default 60 = last hour; the client's shared
      // activity bar — one control, driving the overview and the project page's
      // Stats tab alike — offers 60/180/360/720/1440/10080/43200/129600/259200/
      // 525600), OR one of the two limit
      // tokens: `weekly` — usage since the last weekly limit reset, resolved
      // from the same snapshot the "Weekly · all models" gauge uses — and
      // `fivehour`, the same thing for the 5-hour window. Each falls back to a
      // rolling span of its own length when no snapshot carries that window. An
      // optional `project` restricts the fold to a single project.
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const project = q.get("project") ?? undefined;
      const now = new Date();
      // Only the span here: this response carries its own `{ sinceIso, nowIso,
      // windowMinutes }` window object from the store and never echoes a label.
      // `provider` reaches BOTH halves — the span (`weekly` is a different reset
      // per provider) and the rows — because a month-to-date span folded over
      // Claude rows is a number about neither.
      const { sinceIso } = windowFor(q.get("window"), now, provider);
      return json(
        store.recentByProjectModel(sinceIso, now.toISOString(), project, provider),
      );
    },
  });
  table.set("/api/delegation", {
    GET: async (req, q) => {
      // Parent-model → child-model delegation breakdown over a rolling window.
      // `window` uses the same vocabulary as /api/recent — minutes, or one of
      // the limit tokens `weekly` / `fivehour` — and the RESOLVED label is
      // echoed back, so a `fivehour` that had no live window to anchor to says
      // `300` rather than claim the alignment. The
      // flat store rows are grouped into per-parent stacks here: each parent
      // carries its child slices (cost-desc, the "kept for itself" slice marked
      // `isSelf`), its own vs delegated split, and window totals. Parents are
      // sorted total-cost-desc; the UNATTRIBUTED_PARENT bucket rides along as a
      // parent so unattributable spend stays visible. The sum over every
      // parent's totals equals /api/recent's window total (same rows, different
      // grouping) — the reconciliation invariant.
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const now = new Date();
      const { sinceIso, label: windowLabel } = windowFor(q.get("window"), now, provider);
      const rows = store.delegationByModel(sinceIso, now.toISOString(), provider);

      interface Child {
        childModel: string;
        costUSD: number;
        totalTokens: number;
        messages: number;
        isSelf: boolean;
      }
      interface Parent {
        parentModel: string;
        unattributed: boolean;
        totalCostUSD: number;
        totalTokens: number;
        ownCostUSD: number;
        ownTokens: number;
        delegatedCostUSD: number;
        delegatedTokens: number;
        children: Child[];
      }
      const byParent = new Map<string, Parent>();
      for (const r of rows) {
        let p = byParent.get(r.parentModel);
        if (!p) {
          byParent.set(
            r.parentModel,
            (p = {
              parentModel: r.parentModel,
              unattributed: r.parentModel === UNATTRIBUTED_PARENT,
              totalCostUSD: 0,
              totalTokens: 0,
              ownCostUSD: 0,
              ownTokens: 0,
              delegatedCostUSD: 0,
              delegatedTokens: 0,
              children: [],
            }),
          );
        }
        // "Kept for itself" is only the parent's own main-loop spend, which the
        // store flags with `r.isSelf` — NOT `childModel === parentModel`, since a
        // same-model subagent (opus main → opus subagent) also has that equality
        // yet is real delegation and must land under `children`. The unattributed
        // bucket has no "own" concept (each child is a raw model), so it never
        // counts toward ownCostUSD.
        const isSelf = !p.unattributed && r.isSelf;
        p.children.push({
          childModel: r.childModel,
          costUSD: r.costUSD,
          totalTokens: r.totalTokens,
          messages: r.messages,
          isSelf,
        });
        p.totalCostUSD += r.costUSD;
        p.totalTokens += r.totalTokens;
        if (isSelf) {
          p.ownCostUSD += r.costUSD;
          p.ownTokens += r.totalTokens;
        } else {
          p.delegatedCostUSD += r.costUSD;
          p.delegatedTokens += r.totalTokens;
        }
      }
      const parents = [...byParent.values()]
        .map((p) => ({
          ...p,
          // Self slice first (so the stacked bar leads with "kept for itself"),
          // then children cost-desc.
          children: p.children.sort(
            (a, b) =>
              Number(b.isSelf) - Number(a.isSelf) ||
              b.costUSD - a.costUSD ||
              b.totalTokens - a.totalTokens,
          ),
        }))
        // Real parents cost-desc; the unattributed bucket always sinks last so
        // it reads as a footnote, not a peer.
        .sort(
          (a, b) =>
            Number(a.unattributed) - Number(b.unattributed) ||
            b.totalCostUSD - a.totalCostUSD ||
            b.totalTokens - a.totalTokens,
        );
      return json({
        window: windowLabel,
        generatedAt: now.toISOString(),
        parents,
      });
    },
  });
  table.set("/api/recent-series", {
    GET: async (req, q) => {
      // By-model time series for the stacked chart. `window` speaks the same
      // vocabulary as /api/recent and
      // /api/delegation: minutes (60 | 180 | 360 | 720 | 1440 | 10080 | 43200
      // | 129600 | 259200 | 525600) or the limit tokens `weekly` / `fivehour`
      // — usage since the last weekly / 5-hour limit reset. The bucket size is
      // server-chosen from the RESOLVED span by `seriesBucketMinutes` (shared
      // with /api/concurrency) so each toggle lands on a readable column count.
      // Full-screen (see `addExpandToggle` in webclient.ts) reuses this SAME
      // bucket size — it just gives the existing columns more room, not more of
      // them. `generatedAt`, `sinceIso`, and the window/bucket sizes ride along
      // so the client can shade the trailing "still filling in" region and
      // detect a partial first bucket.
      //
      // `bucket=<minutes>` OVERRIDES the ladder, for a caller whose chart is
      // not one of the two the ladder exists to align: the limit gauges' own
      // burn-up charts, which are pinned to a reset window regardless of the
      // overview toggle and so need a grid that does not move when it moves.
      // (Since the ≤7d rung became 1h, the weekly gauge's `bucket=60` asks for
      // exactly what the ladder would give it — same grid, two URLs; see the
      // note in docs/api.md.) Opt-in — omitted, nothing about this route
      // changes — and bounded on the span, on the bucket-vs-span relation and
      // on the resulting column count (see SERIES_BUCKET_MAX_SPAN_MINUTES).
      //
      // `?provider=` RE-POINTS THE ROWS, and the CLAUDE DEFAULT ON THIS ROUTE IS
      // LOAD-BEARING beyond backward compatibility: this is the endpoint behind
      // the weekly gauge's burn-up curve, and that curve is the measured input
      // to the projection the gauge extrapolates from (`weeklygauge.ts`). Both
      // of the client's pinned URLs for it spell `provider=claude` outright, but
      // the default is the second lock — a caller that forgets cannot feed
      // another provider's spend into a Claude quota's chain.
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const now = new Date();
      const { sinceIso, label: windowLabel, bucketOriginIso } = windowFor(q.get("window"), now, provider);
      const windowMinutes = Math.round(
        (now.getTime() - Date.parse(sinceIso)) / 60_000,
      );
      const bucketParam = q.get("bucket");
      let bucketMinutes = seriesBucketMinutes(windowMinutes);
      if (bucketParam !== null) {
        // Digits, safe-integer, ≥ 1 — `positiveIntParam`, the same check
        // `/api/session-agent-step` puts on its index. A PRESENT-BUT-EMPTY
        // `bucket=` is a 400 here, unlike `clampInt`'s empty-means-absent: this
        // is an explicit param on an unauthenticated endpoint, so explicit
        // garbage is refused rather than quietly defaulted to the ladder.
        const requested = positiveIntParam(bucketParam, 1);
        if (requested === null) {
          return json(
            { error: "bucket must be a positive integer (minutes)" },
            400,
          );
        }
        // A resolved span can be zero or NEGATIVE — a snapshot whose
        // `resets_at` is far in the future puts the window start after `now` —
        // and every bound below is a no-op on one (a negative span "fits" any
        // bucket in any column count). A backwards grid is not a grid.
        if (windowMinutes < 1) {
          return json(
            { error: "bucket needs a resolved window of at least 1 minute" },
            400,
          );
        }
        if (windowMinutes > SERIES_BUCKET_MAX_SPAN_MINUTES) {
          return json(
            {
              error: `bucket is only accepted for windows of ${SERIES_BUCKET_MAX_SPAN_MINUTES} minutes or less`,
            },
            400,
          );
        }
        // A bucket wider than the span is one column starting before the window
        // — at `bucket=1e15`, one 1970-epoch column holding the whole corpus.
        if (requested > windowMinutes) {
          return json(
            { error: "bucket must not exceed the resolved window span" },
            400,
          );
        }
        // The EXACT column count `recentByModelBuckets` will materialise, by its
        // own arithmetic (`floor(t / bucketSeconds)` at both ends, inclusive) —
        // not an estimate. `ceil(span / bucket)` is short by one: the grid spans
        // whole slots, so a span of exactly 1000 buckets covers 1001 of them,
        // which is how `?window=10000&bucket=10` measured 1001 columns against a
        // guard that thought it was asking for 1000.
        const bucketSeconds = requested * 60;
        const columns =
          Math.floor(Math.floor(now.getTime() / 1000) / bucketSeconds) -
          Math.floor(Math.floor(Date.parse(sinceIso) / 1000) / bucketSeconds) +
          1;
        if (columns > SERIES_MAX_COLUMNS) {
          return json(
            { error: `bucket too small: over ${SERIES_MAX_COLUMNS} columns` },
            400,
          );
        }
        bucketMinutes = requested;
      }
      // An optional `project` scopes the whole series to one project, like
      // /api/recent's — that is what the project drill-down asks for.
      const series = store.recentByModelBuckets(
        sinceIso,
        now.toISOString(),
        bucketMinutes,
        q.get("project") ?? undefined,
        provider,
        // Absent on every window but opencode's month-to-date, where the grid
        // has to floor from the 1st rather than from the epoch — see
        // `ResolvedWindow.bucketOriginIso`. The concurrency route below takes
        // the same value from the same resolver, which is what keeps the two
        // charts' columns lined up instant for instant.
        bucketOriginIso,
      );
      return json({
        ...series,
        window: windowLabel,
        windowMinutes,
        sinceIso,
        generatedAt: now.toISOString(),
      });
    },
  });
  table.set("/api/concurrency", {
    GET: async (req, q) => {
      // How many agents were working AT ONCE over time, derived entirely from
      // `messages` timestamps — no new collection,
      // so it backfills over the whole corpus. `window` speaks the same
      // vocabulary as /api/recent, /api/delegation and /api/recent-series, and
      // the bucket ladder is literally the same function, so this chart's
      // columns line up with the by-model chart's — as long as that one is on
      // the ladder too. There is deliberately no `bucket=` override here (a
      // `bucket=` in the query string is ignored): the override exists for the
      // gauge charts, which have no concurrency counterpart to line up with.
      //
      // Two steps, both in the pure `concurrency.ts` module: rows → per-actor
      // working SPANS (closing a span on a quiet gap over ACTIVITY_GAP_MS —
      // see that constant for why 5 minutes), then a sweep of those spans into
      // the bucket grid. An actor is a session's main loop or one subagent, and
      // both are reported: the stack's total is the honest "agents at once", and
      // the split says how much of it was delegated work.
      //
      // Rows are read from `sinceIso − ACTIVITY_GAP_MS`, not `sinceIso`: a span
      // straddling the left edge must be JOINED across it, or the first row
      // inside the window would always open a fresh span and the leftmost
      // columns would tell a slightly different story than the same window
      // fetched a minute earlier. The extra rows only affect span boundaries —
      // the grid still starts at `sinceIso`, and the sweep clips to it.
      const provider = providerParam(q);
      if (provider === null) return json({ error: PROVIDER_ERROR }, 400);
      const now = new Date();
      const { sinceIso, label: windowLabel, bucketOriginIso } = windowFor(q.get("window"), now, provider);
      const sinceMs = Date.parse(sinceIso);
      const nowIso = now.toISOString();
      const windowMinutes = Math.round((now.getTime() - sinceMs) / 60_000);
      const bucketMinutes = seriesBucketMinutes(windowMinutes);
      const rows: ActivityRow[] = store
        .activityRows(
          new Date(sinceMs - ACTIVITY_GAP_MS).toISOString(),
          nowIso,
          provider,
        )
        .map((r) => ({
          actor: r.actor,
          isAgent: r.isAgent === 1,
          tsMs: Date.parse(r.timestamp),
        }));
      const spans = activitySpans(rows);
      const buckets = concurrencyBuckets(
        spans,
        sinceMs,
        now.getTime(),
        bucketMinutes * 60_000,
        // Same origin as the by-model grid one route up, out of the same
        // resolver — see `ResolvedWindow.bucketOriginIso`.
        bucketOriginIso ? Date.parse(bucketOriginIso) : 0,
      );
      // Window headline: the highest concurrency any single bucket saw, and
      // where. Taken from the buckets (not a second sweep) so the number on the
      // stat tile is always a bar the chart actually draws.
      let spanCount = 0;
      for (const s of spans) if (s.endMs >= sinceMs) spanCount++;
      let peak = 0;
      let peakAtIso: string | null = null;
      for (const b of buckets) {
        if (b.peak > peak) {
          peak = b.peak;
          peakAtIso = new Date(b.startMs).toISOString();
        }
      }
      return json({
        window: windowLabel,
        windowMinutes,
        sinceIso,
        generatedAt: nowIso,
        bucketMinutes,
        gapMinutes: ACTIVITY_GAP_MS / 60_000,
        peak,
        peakAtIso,
        // Spans that INTERSECT the window, so the count matches what the chart
        // can show (a span joined across the left edge counts once). Counted in
        // place rather than via `.filter().length`, which would allocate a
        // 30k-element array on every request just to read its size.
        spans: spanCount,
        buckets: buckets.map((b) => ({
          start: new Date(b.startMs).toISOString(),
          peak: b.peak,
          peakMain: b.peakMain,
          peakAgents: b.peakAgents,
          active: b.active,
          activeMain: b.activeMain,
          activeAgents: b.activeAgents,
        })),
      });
    },
  });

  return table;
}
