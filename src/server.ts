// Web dashboard server (docs/dashboard.md): a dependency-free `Bun.serve` HTTP server
// exposing a small JSON API over the SQLite store plus a single self-contained
// HTML page (inline CSS; the JS is bundled from `webclient.ts` by Bun's own
// bundler, so the browser code shares the tested `format.ts` module).
//
// On startup and every N minutes the server runs an incremental ingest against
// the same store, so the dashboard stays current without a separate cron.
//
// WHAT IS LEFT IN THIS FILE, after the decomposition, is the WIRING: turning
// `StartServerOptions` into the live layer's long-lived objects (the heartbeat
// store, the host resolver, the reaper reports, the notifier), the two rules
// those objects share with the in-process sweep (`applyDerived`, `applyReap`),
// the ingest/reaper timers, and the page itself. The request handling moved
// out, in three pieces:
//
//   * `http.ts`        — the JSON envelope, the bounded-ingress preamble, the
//                        query clamp.
//   * `limits.ts`      — the rate-limit/calibration arithmetic and the
//                        `?window=` vocabulary.
//   * `transcripts.ts` — every on-demand read of a `.jsonl` file.
//   * `routes.ts`      — the route TABLE and `ServerContext`, which is the
//                        written-down version of what `handle`'s closure used
//                        to capture by accident.
//
// The symbols those files own are re-exported below rather than moved out of
// this module's public surface: `src/main.ts` and three test files import them
// from here, and this decomposition is meant to be invisible to them.

import type { FormerRepos } from "./former-repos";
import { join } from "node:path";
import type { OpencodeReportedReading } from "./config";
import type { AgentTypeRecord } from "./parse";
import { makeScanner, startCwdMemoSidecar, type RootConfig } from "./scan";
import type { FolderNameTest, SqliteStore } from "./store";
import { liveSessionTitle, shortHostname } from "./store";
import { stylesheet } from "./styles";
import { json } from "./http";
import {
  DEFAULT_RATELIMITS_DIR,
  STALE_SNAPSHOT_SECONDS,
  SYNCED_RATELIMITS_SUBDIR,
  warmWindowHourly,
} from "./limits";
import { handleRequest, makeRoutes, type ServerContext } from "./routes";
import type { BuildInfo } from "./buildinfo";
import {
  DEFAULT_HEARTBEAT_PATH,
  HeartbeatStore,
  HostResolver,
  REAPER_FRESH_MS,
  reaperFreshWithStartupGrace,
  type HeartbeatRecord,
} from "./heartbeat";
import { type HookEvent, makeReaperEvent, TokenBucket } from "./events";
import {
  REAPER_INTERVAL_MS,
  ReaperReports,
  ReapWindow,
  runReaperPass,
} from "./reaper";
import {
  applyHookEvent,
  isGone,
  REMOTE_SIGNAL_LAG_MS,
  signalLagByHost,
  type HostSignalLag,
  type LiveSessionState,
} from "./livestate";
import { Notifier, startedEvents } from "./notify";
import { loadCalibrationHistory, type CalibrationHistory } from "./calibrate";
import { effectiveWindowStartISO, loadWeeklyResetHistory } from "./weeklyreset";
import {
  emptyGaugeRecord,
  loadWeeklyGaugeRecord,
  accountGaugePath,
  sampleWeeklyGauge,
  type WeeklyGaugeRecord,
} from "./weeklygauge";
import { SearchIndex } from "./search";
import { LivePlanIndex, PLAN_INDEX_BUDGET_MS } from "./planlive";
import { PLAN_ROLLUP_BUDGET_MS, PlanRollupIndex } from "./planrollup";
import {
  DEFAULT_PLANS_EVERY_N_TICKS,
  PlanCadence,
  PlanShedBackoff,
  startTickLoop,
  type TickLoopHandle,
} from "./tickloop";
import { CodexRolloutScanner } from "./codex-ingest";
import { ingestOpencode } from "./opencode-scan";
import { MergeConfirmRefresher, refreshFromServe } from "./merge-confirm";
import { cachedConfirmExports, readRemoteConfirmExports } from "./confirm-export";

// ── Re-export shims ──────────────────────────────────────────────────────────
// Import-invisible moves. `src/main.ts` reads `DEFAULT_CALIBRATION_PATH` from
// here; `test/server.test.ts` and `test/timeline-util.test.ts` read the
// transcript collectors, `headScan`, `drainAtMost`, `resolveSourceFile` and
// `newestFileMtimeMs` from here. Keeping the names on this module is what makes
// the extraction a pure move rather than a rename of every call site.
export { drainAtMost } from "./http";
export {
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_RATELIMITS_DIR,
  DEFAULT_WEEKLY_GAUGE_PATH,
  SYNCED_RATELIMITS_SUBDIR,
} from "./limits";
export { DEFAULT_FABLE_RESET_PATH, DEFAULT_WEEKLY_RESET_PATH } from "./weeklyreset";
export {
  bucketPromptCosts,
  collectAgentDescriptions,
  collectAgentDetail,
  collectAgentPromptPreview,
  collectAgentPromptPreviews,
  collectAgentSteps,
  collectMainLoopFeed,
  collectSessionEfforts,
  collectSessionPrompts,
  collectSessionTools,
  headScan,
  // The sentinel and its budget travel together: both are part of what
  // `agent=main` means on the wire, and a test reaching for one wants the other.
  MAIN_LOOP_AGENT,
  MAIN_LOOP_BYTE_BUDGET,
  type AgentFileOps,
  type AgentStep,
  type AgentSteps,
  type MainLoopFeed,
  type PromptCost,
  type PromptCostBuckets,
  resolveSourceFile,
  toolSummary,
} from "./transcripts";
export { newestFileMtimeMs } from "./routes";

export interface StartServerOptions {
  /** The (already-open) store to read from and ingest into. */
  store: SqliteStore;
  port?: number;
  /**
   * Bind address, or a comma-separated list of them (`127.0.0.1,100.64.0.10`)
   * — see `parseHostList`. A list binds one listener per address in this one
   * process, which is how the mini reaches macpro and the phone over Tailscale
   * while refusing the home LAN. `port: 0` accepts ONE address only.
   */
  host?: string;
  /**
   * Transcript roots to incrementally ingest. Bare strings use the store's
   * default host; `RootConfig`s pin a per-host label (and remote detection) for
   * multi-machine dashboards. Empty disables ingest entirely (used by the
   * tests, which pre-populate the store).
   */
  roots?: Array<string | RootConfig>;
  /**
   * Absolute base a RELATIVE `messages.source_file` resolves against — `SyncConfig.baseDir`,
   * i.e. the config file's own directory, and the same base `absolutizeConfig`
   * resolves the ingest roots against.
   *
   * The four transcript readers used to resolve those keys against
   * `process.cwd()`, so what a stored key meant depended on where the process was
   * launched. Given here, the answer is a property of the deployment instead. Omitted
   * (tests, and any server with no config behind it), a relative key is simply
   * UNRESOLVABLE and renders as an unreadable file — never a cwd guess, and never
   * a 500. In the deployed configuration nothing is relative anyway: the
   * `absolutize-paths` migration rewrites the stored keys before the server that
   * reads them ever starts.
   */
  sourceBase?: string;
  /**
   * Kept bytes one `agent=main` feed request may read, overriding
   * `MAIN_LOOP_BYTE_BUDGET` (the raw ceiling follows it, at four times).
   *
   * TEST-ONLY, and the reason it has to exist at the server rather than at the
   * collector: no real session is both multi-file and over the 16 MiB cap, so
   * the only way to exercise the truncated envelope the ROUTES publish
   * (`truncation.byBytes`, and the `file-too-large` / partial-read mapping) is
   * to lower the cap under a fixture. Never set in the deployed configuration.
   */
  mainLoopByteBudget?: number;
  /**
   * Bytes one opencode drill-down request may read, overriding
   * `OPENCODE_PART_BYTE_BUDGET`.
   *
   * TEST-ONLY for exactly the reason its Claude sibling above is: the live
   * opencode database's largest session is 6.1 MB against a 16 MiB cap, so the
   * only way to exercise the withholding the ROUTES do on a squeezed read
   * (`truncation.byBytes`, and the histogram and cost buckets suppressed with
   * it) is to lower the cap under a fixture. Never set in the deployed
   * configuration.
   */
  opencodePartByteBudget?: number;
  /**
   * Minutes BETWEEN incremental ingests — a gap, not a period: the next tick is
   * armed this long after the previous one RETURNS (`startTickLoop`), so a tick
   * costs the interval plus its own duration and a slow one delays the next
   * rather than being chased by it. 0 disables the recurring loop.
   */
  intervalMinutes?: number;
  /** Called after each ingest with that pass's per-provider new-row counts. */
  onIngest?: (counts: IngestCounts) => void;
  /**
   * Directory of per-host rate-limit snapshot files (see `ratelimits.ts`).
   * Defaults to `DEFAULT_RATELIMITS_DIR`. Read fresh on each `/api/limits` hit.
   */
  rateLimitsDir?: string;
  /** Codex CLI rollout root. Omitted disables Codex ingest and the usage card. */
  codexSessionsDir?: string | null;
  /**
   * Local opencode database. Omitted disables the opencode ingest, which is the
   * normal state everywhere but the machine that runs opencode — see
   * `config.opencodeDb`.
   */
  opencodeDbPath?: string | null;
  /** Host label for opencode rows (the config's `localHost`). */
  opencodeHost?: string;
  /** `ParseContext.repoKeyOf` for opencode's pipeline read — see `IngestSources`. */
  opencodeRepoKeyOf?: (repo: string) => string;
  /** The configured checkouts for opencode's `isKnownRepo` — see `IngestSources`. */
  opencodeKnownRepos?: ReadonlySet<string>;
  /**
   * Calibration for the estimated Fable-5 weekly gauge (see
   * `SyncConfig.fableWeeklyBudgetUSD`). Omit to hide the estimated Fable gauge.
   */
  fableWeeklyBudgetUSD?: number;
  /**
   * The opencode provider's monthly allowance in list-price dollars (see
   * `SyncConfig.opencodeMonthlyBudgetUSD`). Omit to draw no opencode gauge.
   */
  opencodeMonthlyBudgetUSD?: number;
  /** The seat's own spend readings (see `SyncConfig.opencodeReportedUSD`). */
  opencodeReportedUSD?: Record<string, OpencodeReportedReading>;
  /**
   * Optional baseline offset for the Fable gauge (see
   * `SyncConfig.fableWeeklyOffsetUSD`); 0/omitted keeps the origin model.
   */
  fableWeeklyOffsetUSD?: number;
  /**
   * Clamp the weekly window start forward after an out-of-band counter reset
   * (see `SyncConfig.weeklyWindowStartISO`); only narrows, never widens.
   */
  weeklyWindowStartISO?: string;
  /**
   * File where GUI-driven Fable calibrations persist (see `calibrate.ts`).
   * When set, a fitted calibration for the current weekly window OVERRIDES the
   * static `fableWeeklyBudgetUSD`/`fableWeeklyOffsetUSD`, and the calibrate
   * endpoints are enabled. Omit (tests) to disable calibration entirely.
   */
  calibrationPath?: string;
  /**
   * File where the seven-day gauge's per-week readings accumulate (see
   * `weeklygauge.ts`). Set, the ingest tick appends a point whenever the
   * reported percentage steps up. Omit (tests) to record nothing.
   */
  weeklyGaugePath?: string;
  /**
   * Where GUI-declared weekly counter resets persist (`weeklyreset.ts`).
   * Passed by `main.ts`, not defaulted here, for the same reason as
   * `weeklyGaugePath`: no test server should write the production record.
   */
  weeklyResetPath?: string;
  /** Where declared Fable-only resets persist (same rule as `weeklyResetPath`). */
  fableResetPath?: string;
  /**
   * The commit this process runs (`buildinfo.ts`), for `/api/version` and
   * `/metrics`. Passed by `main.ts` so no test server shells out to git.
   */
  build?: BuildInfo;
  /** When the process started; `serve` takes it before the store migrates. Defaults to now. */
  startedAtMs?: number;
  /**
   * Raw `hostname -s` → dashboard host label, for the live heartbeat layer (see
   * `SyncConfig.hostAliases`). Omitted/empty makes every sender fall back to the
   * DB probe and then to its raw hostname.
   */
  hostAliases?: Record<string, string>;
  /**
   * Host label → that machine's ttyd base URL, served per host group on
   * `/api/live` as `attachBase` (see `SyncConfig.liveAttach`). Omitted, no host
   * offers an attach link — which is what a deployment that has not stood a
   * ttyd up gets.
   */
  liveAttach?: Record<string, string>;
  /**
   * `config.repoPaths` — the ledger's repo-key aliases, passed straight through
   * to `/api/pipeline`. See `ServerContext.repoPaths`.
   */
  repoPaths?: Record<string, string>;
  /**
   * `config.repoUrls` — repo key → `owner/repo`, the ONLY source of PR links on
   * `/api/plans`. Omitted, every PR number renders unlinked; nothing guesses a
   * coordinate. See `SyncConfig.repoUrls`.
   */
  repoUrls?: Record<string, string>;
  /** `config.formerRepos`, for the merge-confirm refresh. */
  formerRepos?: FormerRepos;
  /**
   * `config.ghConfirmOwners` — the owners the merge-confirm `gh` path may
   * ask. Absent, any owner no pushed confirm export speaks for.
   */
  ghConfirmOwners?: string[];
  /**
   * `config.planDir` — the mimir `plans/` directory the live strip joins
   * against. OMITTED IS THE FEATURE OFF: no index is built, the tick does no
   * plan work, and every `/api/live` session carries `plan: null`. mimir lives
   * on one machine, so this is a per-host fact and not a default.
   */
  planDir?: string;
  /**
   * `config.plansEveryNTicks` — run the plans stage on every Nth tick (default
   * `DEFAULT_PLANS_EVERY_N_TICKS`; 1 = every tick). See `PlanCadence`.
   */
  plansEveryNTicks?: number;
  /**
   * `config.muninnUrl` — the base the strip's reader link is built from. Absent,
   * the strip still renders; it just has nothing to click.
   */
  muninnUrl?: string;
  /**
   * `config.hiddenProviders` — providers `/api/summary`'s `providersPresent`
   * leaves out, which hides the header's provider switch (see
   * `SyncConfig.hiddenProviders`). Absent, every provider the database holds.
   */
  hiddenProviders?: readonly string[];
  /**
   * `config.allowedHosts` — dotted names a request may use as its `Host`,
   * beside the names in `host`, which are always accepted.
   */
  allowedHosts?: readonly string[];
  /**
   * Mirror file for the live heartbeat store, so a restart doesn't blank the
   * panel. Defaults to `DEFAULT_HEARTBEAT_PATH`; `null` disables persistence
   * (the tests, which must not read or write the repo's real `data/`).
   */
  heartbeatPath?: string | null;
  /**
   * Age at which a live session with no fresh heartbeat is evicted. Defaults to
   * `STALE_SNAPSHOT_SECONDS` — the same 15 minutes a rate-limit snapshot is
   * considered abandoned, and for the same reason: nothing is refreshing it.
   */
  heartbeatStaleSeconds?: number;
  /**
   * Argv for forwarding the two attention-worthy live events (see
   * `SyncConfig.notifyCommand` and `notify.ts`). Omitted — the default —
   * disables forwarding entirely.
   */
  notifyCommand?: string[] | null;
  /**
   * Host-local session registry to sweep IN-PROCESS every
   * `reaperIntervalMs` — the dashboard host's half of the PR 7 reaper (see
   * `reaper.ts`). A push-only host runs `scripts/reap-sessions.sh` under launchd
   * instead and POSTs its results; there is no point making the machine that
   * serves `/api/live` talk to itself over HTTP to say the same thing.
   *
   * DEFAULTS TO OFF (undefined), and that is a test decision as much as a
   * deployment one: the sweep shells out to `ps`/`sysctl`/`pgrep` and reads a
   * real directory under `$HOME`, none of which a unit test should do because it
   * constructed a server. `main.ts serve` passes
   * `DEFAULT_SESSION_REGISTRY_DIR`, so production gets it and nothing else does.
   */
  sessionRegistryDir?: string | null;
  /**
   * The prepass memo sidecar (`startCwdMemoSidecar`): loaded before the boot
   * tick so its pre-pass reads warm, written after a tick at most every 10 min
   * and at `stop()`. `main.ts serve` passes one beside its database; absent or
   * null, nothing is read or written — the default for every test server.
   */
  startCwdMemoPath?: string | null;
  /**
   * Sweep cadence for the in-process reaper. Defaults to `REAPER_INTERVAL_MS`
   * (60 s — the interval the acceptance test's "gone within one reaper interval"
   * is written against). 0 disables the timer while leaving the endpoint that
   * receives a remote host's reports alive.
   */
  reaperIntervalMs?: number;
  /**
   * How long after startup every host counts as reaper-covered, no matter what
   * has reported. Defaults to `REAPER_FRESH_MS`; see
   * `reaperFreshWithStartupGrace` for why it exists at all.
   *
   * Settable so a test can watch BOTH sides of it — the grace holding a
   * just-reloaded idle row, and the bound tightening again once it lapses —
   * without a test that has to wait ten minutes to find out.
   */
  reaperFreshGraceMs?: number;
}

export interface RunningServer {
  /**
   * The listener on the FIRST address of `host`. With a list there is one
   * listener per address, all on the same port and all sharing one route table;
   * this is the one `port`/`url` describe, and `stop()` stops every one of them.
   */
  server: ReturnType<typeof Bun.serve>;
  /** The actual bound port (resolves `port: 0` to the OS-assigned one). */
  port: number;
  url: string;
  /**
   * Drain the buffered exact-agent-finishes into SQLite.
   *
   * The recurring ingest tick and `stop()` both call it; it is on the interface
   * because "the write happens on the tick, not on the request" is a property
   * worth asserting directly rather than by sleeping past a timer.
   */
  flushAgentFinishes(): void;
  stop(): void;
}

/** The three sources one ingest pass reads. See `runIngest`. */
export interface IngestSources {
  /** Claude transcript roots (local + every remote tree). */
  roots: Array<string | RootConfig>;
  /** Codex rollout root, or null/absent to skip it. */
  codexSessionsDir?: string | null;
  /**
   * Local opencode database, or null/absent to skip it. Absent is the NORMAL
   * state — the mini has no opencode database and must never grow opencode rows
   * (see `config.opencodeDb`).
   */
  opencodeDbPath?: string | null;
  /**
   * Host label for opencode rows — REQUIRED whenever `opencodeDbPath` is set,
   * and `runIngest` throws without it rather than guessing. Optional here only
   * because the two fields cannot be paired in this type without splitting it.
   */
  opencodeHost?: string;
  /** `ParseContext.repoKeyOf` for opencode's pipeline read — see `repoKeyResolver`. */
  opencodeRepoKeyOf?: (repo: string) => string;
  /** The configured checkouts (`configKnownRepos`), for opencode's `isKnownRepo` (v35). */
  opencodeKnownRepos?: ReadonlySet<string>;
  /**
   * Where a soft opencode failure is reported. Absent, `ingestOpencode` writes
   * it to `console.warn`, which is right for the one-shot CLI verbs.
   *
   * `serve` passes a SINK instead: its skip reason already reaches the log
   * through `onIngest`, once per change (see `makeIngestLogger`), while this
   * channel is recomputed from the same persistent condition every tick and so
   * printed a second copy of the same sentence 1,440 times a day.
   */
  opencodeWarn?: (line: string) => void;
  /**
   * Called once per pass with the wall-clock ms spent in the remote cwd
   * PRE-PASS (`UsageScanner.prepassMs`) — 0 when it was not reached, which is
   * the common case, since the pre-pass sits behind a cursor gate and only runs
   * when a mirror moved. Absent on the one-shot CLI verbs, which have nowhere to
   * put it.
   *
   * ONCE PER PASS INCLUDING A PASS THAT THREW: the call is in a `finally`, so a
   * scan that fails after the pre-pass still reports what the pre-pass cost.
   * That is the case the number matters most in — a tick slow enough to fail is
   * a tick someone is trying to account for.
   *
   * AN OPTION AND NOT A FIELD ON `IngestCounts`, which is the other seam that
   * would work: the scanner is built and dropped inside `runIngest`, so a caller
   * that wants this number needs one of the two — and `IngestCounts` is defined
   * as the rows a pass wrote, per provider. A duration is not a count, and
   * widening it would make every constructed `IngestCounts` in the tests carry a
   * field none of them are about. `serve` feeds this to
   * `claudeusage_tick_stage_seconds{stage="prepass"}`.
   */
  onPrepassMs?: (ms: number) => void;
  /**
   * Run each `remote: true` root's cwd pre-pass once per PROCESS even when its
   * cursor gate is shut, so the memo behind it is warm for every later pass.
   * See `ScannerOptions.primeStartCwds`.
   *
   * SERVE ONLY, and default off. Priming is a long-lived-process concern: it
   * spends ~10 s of cold reads on one tick to make every later tick of the same
   * process cheap, and pins that spend on `phase="boot"` rather than letting it
   * fall on a `phase="steady"` tick. `ingest` and `sync` are a fresh process per
   * invocation with no later pass to spend it on, so they leave it off and keep
   * the gated behaviour: 0.86-0.87 s per `usage ingest` with every cursor
   * current (3 runs), against 10.43-10.76 s if they primed (2 runs) — measured
   * 2026-09-05 against the same copy of the production database.
   */
  primeStartCwds?: boolean;
}

/**
 * New rows one ingest pass wrote, SPLIT BY PROVIDER.
 *
 * It used to be a single number, and a single number stopped being honest the
 * moment a second provider could write: the line an operator reads to decide
 * whether the ingest worked says "new Claude message rows", and 5,723 opencode
 * rows landing on a broken Claude push would have read as a healthy ingest.
 */
export interface IngestCounts {
  claude: number;
  opencode: number;
  /**
   * Why the opencode pass did not run, or null (it ran, or none is configured).
   *
   * NEVER THE EMPTY STRING — `ingestOpencode` coerces one at the throw site — so
   * every reader may test it for null and none has to guess whether a falsy
   * value means "ran" or "failed with nothing to say".
   */
  opencodeSkipped: string | null;
  /**
   * Pipeline-ledger rows the opencode pass OFFERED (`OpencodeIngestResult.
   * pipeline`) — routinely non-zero on a caught-up pass that reads, because the
   * overlap window re-offers rows the store already holds. 0 when the database
   * was unchanged and not read.
   */
  opencodePipeline: number;
  /**
   * True when the opencode database was not opened because nothing about it had
   * moved since the last complete pass. Set only then: it is not a skip.
   */
  opencodeUnchanged?: boolean;
}

/**
 * Run one incremental ingest of every configured source into the store.
 *
 * THE ONE PASS, and all three entry points (`serve`'s tick, `ingest`, `sync`)
 * call it. They each used to build their scanners inline, which is how a source
 * added to the serve tick could be silently missing from `bun run src/main.ts
 * ingest` — the verb a first backfill and `--relink` recovery actually use.
 *
 * opencode runs LAST, and cannot abort the pass: `ingestOpencode` reports a
 * source-side failure instead of throwing (see there).
 */
export function runIngest(store: SqliteStore, sources: IngestSources): IngestCounts {
  const before = store.count();
  // Reported even with no roots — 0 is a reading, and a caller that gets none at
  // all cannot tell "the pre-pass was free" from "the tick did not report".
  let prepassMs = 0;
  try {
    if (sources.roots.length) {
      // No `isProjectRoot` override — production always wants the `.git` check
      // (or, for a remote root, the data-derived one `scan` swaps in).
      const scanner = makeScanner(store, undefined, sources.primeStartCwds);
      try {
        scanner.scan(sources.roots);
      } finally {
        // Read off the scanner even when the scan threw: the pre-pass is the
        // FIRST thing `scan` does for a remote root, so a failure anywhere after
        // it has still paid it, and losing the number there loses it on exactly
        // the passes worth looking at.
        prepassMs = scanner.prepassMs;
      }
    }
  } finally {
    // Once per pass, and a pass is a pass whether or not it finished.
    sources.onPrepassMs?.(prepassMs);
  }
  if (sources.codexSessionsDir) {
    new CodexRolloutScanner(store).scan(sources.codexSessionsDir);
  }
  const claudeSide = store.count() - before;

  if (!sources.opencodeDbPath) {
    return { claude: claudeSide, opencode: 0, opencodeSkipped: null, opencodePipeline: 0 };
  }
  // NO FALLBACK TO `store.host`, which is what this used to do. That is the
  // store's CLAUDE label — on a producer host, the label of the machine that
  // serves the dashboard rather than of the one running opencode (see
  // `main.ts`'s `opencodeHostLabel`) — so falling back to it would file every
  // opencode row under a host that never ran opencode, and the write would
  // succeed, because the guard accepts it. A source with no label is a caller
  // bug, and this module's policy for one is to be loud (see `ingestOpencode`).
  if (!sources.opencodeHost) {
    throw new Error(
      "runIngest: opencodeDbPath was given without opencodeHost. The host label " +
        "for opencode rows is a decision the CONFIG makes — the machine that RAN " +
        "opencode, which is not necessarily this one — and cannot be guessed " +
        "from the store. Build the sources with main.ts's `opencodeSource(cfg)`, " +
        "which returns the path and the label together.",
    );
  }
  const oc = ingestOpencode(store, sources.opencodeDbPath, {
    host: sources.opencodeHost,
    ...(sources.opencodeRepoKeyOf ? { repoKeyOf: sources.opencodeRepoKeyOf } : {}),
    ...(sources.opencodeKnownRepos ? { knownRepos: sources.opencodeKnownRepos } : {}),
    ...(sources.opencodeWarn ? { warn: sources.opencodeWarn } : {}),
  });
  return {
    claude: claudeSide,
    opencode: oc.added,
    opencodeSkipped: oc.skipped,
    opencodePipeline: oc.pipeline,
    ...(oc.unchanged ? { opencodeUnchanged: true } : {}),
  };
}

/** What one tick knows about the two plan refreshes. See `planTickLine`. */
export interface PlanTickState {
  planCount: number;
  attributedCount: number;
  /** Rows in the warm rollup — `PlanRollupIndex.planCount`. */
  rowCount: number;
  indexMs: number | null;
  rollupMs: number | null;
  /** `PlanRollupIndex.lastError`: the last refresh THREW, and this is why. */
  rollupError: string | null;
  /** The first refresh in this process — a cold build, and not an overrun. */
  boot: boolean;
}

/**
 * The `[plans]` tick line, or **null** when this tick has nothing to say.
 *
 * QUIET BY DEFAULT, which is what makes it readable: a line a minute for the
 * life of the process is a line nobody reads. It prints on the first refresh, on
 * every tick where a count moved (a plan file added, a session newly
 * attributed), on an overrun, and on a FAILURE. A host with no `planDir` never
 * gets here at all.
 *
 * THREE THINGS THIS FUNCTION EXISTS TO GET RIGHT, all of them regressions the
 * one-line version shipped with:
 *
 *   * TWO BUDGETS, NOT ONE. The two terms have different steady states — p50
 *     221 ms index against p50 670 ms rollup (2026-09-05) — so one constant
 *     cannot bound both, and the single budget it started with printed "index
 *     750 ms, rollup 371 ms, OVER the 500 ms budget" about a rollup that was
 *     130 ms inside its own. The pair now stands at
 *     `PLAN_INDEX_BUDGET_MS` / `PLAN_ROLLUP_BUDGET_MS` (1,100 / 1,450), chosen
 *     together against a joint print rate; those docstrings own the rule.
 *   * NAME THE TERM THAT CROSSED. The reader's next question after "over
 *     budget" is "which half", and the line had the two numbers in it but
 *     attributed neither.
 *   * THE BOOT TICK IS NOT AN OVERRUN. The first refresh parses every plan file
 *     against an empty mtime cache and whatever the page cache is missing —
 *     median 165 ms index over the 75 boots in the deployed log, but with a tail
 *     the steady state has not got: 5 of the 75 over the 1,100 ms budget, worst
 *     10,851 ms (rollup median 430 ms, 2 of 75 over 1,450 ms). `PLAN_INDEX_
 *     BUDGET_MS` owns the full distribution and the method those 75 were
 *     selected by. It is documented expected-high and prints via the
 *     counts-changed path anyway.
 *
 * It is pure and returns the memo key beside the line so the caller cannot
 * dedupe on a different string than the one it printed.
 */
export function planTickLine(
  s: PlanTickState,
  lastCounts: string,
): { line: string; counts: string } | null {
  const counts =
    `${s.planCount} plans, ${s.attributedCount} sessions attributed, ${s.rowCount} rows`;
  const notes: string[] = [];
  if (!s.boot) {
    if ((s.indexMs ?? 0) > PLAN_INDEX_BUDGET_MS) {
      notes.push(`index over its ${PLAN_INDEX_BUDGET_MS} ms budget`);
    }
    if ((s.rollupMs ?? 0) > PLAN_ROLLUP_BUDGET_MS) {
      notes.push(`rollup over its ${PLAN_ROLLUP_BUDGET_MS} ms budget`);
    }
  }
  // A FAILING REFRESH ALWAYS PRINTS. The counts do not move when a refresh
  // throws — the warm payload is still the last good one — so a dedupe on the
  // counts alone kept a rollup that failed every tick for an hour completely
  // silent outside the one stderr line the throw itself wrote.
  if (s.rollupError !== null) notes.push(`rollup FAILED: ${s.rollupError}`);
  if (counts === lastCounts && !notes.length) return null;
  const line =
    `[plans] ${counts} (index ${s.indexMs ?? "—"} ms, rollup ${s.rollupMs ?? "—"} ms` +
    `${notes.length ? `, ${notes.join("; ")}` : ""})`;
  return { line, counts };
}

/** `loadWeeklyGaugeRecord`, degraded to an empty cache when the read fails. */
function tryLoadWeeklyGauge(path: string): WeeklyGaugeRecord {
  try {
    return loadWeeklyGaugeRecord(path);
  } catch (e) {
    console.error(`weekly-gauge record unreadable at boot (will retry on the tick): ${path}`, e);
    return emptyGaugeRecord();
  }
}

/**
 * Split a `--host` value into the addresses to bind, in order.
 *
 * Blanks are dropped and duplicates collapsed, so `127.0.0.1, ,127.0.0.1` binds
 * once rather than throwing `EADDRINUSE` against itself. A value that yields
 * NOTHING (`""`, `"  "`, `","`) returns empty and is `startServer`'s error — see
 * there for why it must not fall back.
 */
export function parseHostList(host: string): string[] {
  const seen = host.split(",").map((h) => h.trim()).filter(Boolean);
  return [...new Set(seen)];
}

/** What a caller already read for a session, so the notify side need not. */
export interface NotifyKnown {
  project: string | null;
  isFolderName?: FolderNameTest;
}

/**
 * Forward whatever a fold just started (`startedEvents`) to the notifier.
 *
 * Runs inside the heartbeat/attention request path, so it costs at most one
 * origin point lookup and one folder-set read per fold that fires, shared by
 * every event in it, and none at all when the caller passes both (`known`).
 * Rule 1 of notify.ts: never let the notifier hurt what it observes, so the
 * whole side is wrapped — a throw here would 500 an ingress.
 */
export function forwardFiredEvents(
  deps: {
    notifier: Pick<Notifier, "enabled" | "forward">;
    store: Pick<SqliteStore, "sessionOrigin" | "folderNameTest">;
  },
  rec: HeartbeatRecord,
  prev: LiveSessionState | null,
  next: LiveSessionState,
  nowMs: number,
  known?: NotifyKnown,
): void {
  const { notifier, store } = deps;
  if (!notifier.enabled) return;
  const fired = startedEvents(prev, next, nowMs);
  if (!fired.length) return;
  try {
    const project = (known ?? store.sessionOrigin(rec.sessionId)).project;
    // Blob title first, then the one an event carried: a `session_name` is the
    // live user-visible title, and `session_title` only appears on a
    // `SessionStart` for a session named at launch. A folder name in either
    // falls through (`liveSessionTitle`) to null.
    const title = liveSessionTitle(
      { sessionName: rec.latest?.sessionName, eventTitle: rec.eventTitle },
      known?.isFolderName ?? store.folderNameTest(),
    );
    for (const event of fired) {
      notifier.forward(
        {
          event,
          host: rec.host,
          sessionId: rec.sessionId,
          project,
          title,
          message: event === "needs-attention" ? next.attentionMessage : null,
          at: new Date(nowMs).toISOString(),
        },
        nowMs,
      );
    }
  } catch (e) {
    console.warn(`[live] notify forward failed: ${(e as Error).message}`);
  }
}

export async function startServer(opts: StartServerOptions): Promise<RunningServer> {
  const startedAtMs = opts.startedAtMs ?? Date.now();
  const { store } = opts;
  const roots = opts.roots ?? [];
  // See `StartServerOptions.sourceBase`: handed to every transcript reader below
  // so none of them has to invent one.
  const sourceBase = opts.sourceBase;
  // ABSENT means the default (loopback). PRESENT but naming no address —
  // `--host ""` from `SERVE_HOST=` rendering an empty <string> into the plist —
  // is an error, not a default: an empty hostname reaches `Bun.serve` as EVERY
  // interface, and falling back would hide that the setting could not be read.
  const hostSpec = opts.host ?? "127.0.0.1";
  const hosts = parseHostList(hostSpec);
  if (hosts.length === 0) {
    throw new Error(
      `--host ${JSON.stringify(hostSpec)} names no address; ` +
        "give one address or a comma list (omit it entirely for 127.0.0.1)",
    );
  }
  // A name the operator binds is one the dashboard is opened under.
  const allowedHosts = [...(opts.allowedHosts ?? []), ...hosts];
  const port = opts.port ?? 8787;
  // `port: 0` asks the OS to pick, and it picks PER LISTENER — two hosts would
  // land on two different ports, making the single `port` this returns a lie for
  // one of them. The 59 test sites that pass `port: 0` all pass one host, so this
  // is a usage error rather than a case to support: refuse it loudly instead of
  // silently reporting the first listener's port for all of them.
  if (port === 0 && hosts.length > 1) {
    throw new Error(
      `--host takes one address when --port is 0 (got ${hosts.length}: ${hosts.join(", ")});` +
        " an OS-assigned port differs per listener",
    );
  }
  const intervalMinutes = opts.intervalMinutes ?? 5;
  const fableWeeklyBudgetUSD = opts.fableWeeklyBudgetUSD;
  const opencodeMonthlyBudgetUSD = opts.opencodeMonthlyBudgetUSD;
  const opencodeReportedUSD = opts.opencodeReportedUSD;
  const fableWeeklyOffsetUSD = opts.fableWeeklyOffsetUSD;
  const weeklyResetPath = opts.weeklyResetPath;
  // The clamp every weekly figure reads: the config's `weeklyWindowStartISO`
  // or a counter reset declared from the GUI, whichever is later. Re-read per
  // call (a tiny file, like the calibration history) so a declaration lands
  // without a restart and an rsynced copy is picked up.
  const weeklyWindowStart = (): string | undefined =>
    effectiveWindowStartISO(
      opts.weeklyWindowStartISO,
      weeklyResetPath ? loadWeeklyResetHistory(weeklyResetPath) : null,
      Math.floor(Date.now() / 1000),
    );
  const codexSessionsDir = opts.codexSessionsDir;
  const opencodeDbPath = opts.opencodeDbPath;
  const opencodeHost = opts.opencodeHost;
  const calibrationPath = opts.calibrationPath;
  // Tiny file, read fresh per hit (like the snapshots) so an edit or an rsynced
  // copy from another host is picked up without a restart.
  const calibration = (): CalibrationHistory | null =>
    calibrationPath ? loadCalibrationHistory(calibrationPath) : null;

  // The seven-day gauge record, held across ticks as a CACHE — enough to answer
  // "is this reading new?" without touching the disk on the ~99% of ticks where
  // it is not. `sampleWeeklyGauge` re-reads the file before it writes, so a
  // second writer or a hand-restore is merged with rather than clobbered.
  const weeklyGaugePath = opts.weeklyGaugePath;
  // An unreadable file throws here rather than being renamed aside (only an
  // unPARSEable one is), so boot starts on an empty cache and the first tick
  // re-reads. A blocked read must not cost the dashboard its startup.
  const weeklyGauge = weeklyGaugePath ? tryLoadWeeklyGauge(weeklyGaugePath) : null;
  // The work subscription's own record, in its own file.
  const workGaugePath = weeklyGaugePath ? accountGaugePath(weeklyGaugePath, "work") : undefined;
  const workWeeklyGauge = workGaugePath ? tryLoadWeeklyGauge(workGaugePath) : null;

  // WHICH PLAN EACH LIVE SESSION IS EXECUTING, warmed on the ingest tick below.
  // Constructed unconditionally and INERT without a `planDir` (`configured` is
  // false, `refresh` returns immediately, every lookup is null), so the tick has
  // one shape on every host — including the tests, none of which configure one.
  const planIndex = new LivePlanIndex({ planDir: opts.planDir, muninnUrl: opts.muninnUrl });
  // ...and the PLAN ROLLUP the page reads (`GET /api/plans`), warmed on the same
  // tick off the same attribution — see `LivePlanIndex.corpus`. Inert on the same
  // condition: no `planDir` means no corpus, which means no rollup and a payload
  // that says `configured: false` rather than an error.
  // The pushed confirm exports, parsed once per file change and shared by the
  // plan rollup, `/api/pipeline` and `/api/merges`. Called after `remoteRoots`
  // exists.
  const confirmExports = cachedConfirmExports(() =>
    remoteRoots.map((r) => ({ host: r.host ?? r.dir, dir: r.dir })),
  );
  const planRollup = new PlanRollupIndex({
    planDir: opts.planDir,
    muninnUrl: opts.muninnUrl,
    ...(opts.repoUrls ? { repoUrls: opts.repoUrls } : {}),
    ...(opts.repoPaths ? { repoPaths: opts.repoPaths } : {}),
    // What `/api/pipeline` reads (`pipelineExports` below): head refs, node
    // ids and the export's merges, so a branch-target review and a node-id
    // enqueue the export confirms read the same on both surfaces.
    pipelineExports: confirmExports,
  });

  // Snapshot dirs to fold into the per-window selection pool: this host's own local
  // capture dir, plus the synced snapshot subdir under every remote transcript
  // tree (a push-only machine's capture rides its transcript rsync into
  // `data/remote/<host>/`). Read fresh on each `/api/limits` hit.
  const localRateLimitsDir = opts.rateLimitsDir ?? DEFAULT_RATELIMITS_DIR;
  const rateLimitsDirs = [
    localRateLimitsDir,
    ...roots
      // Another subscription's snapshot must never compete here: the winner is
      // the reading every quota card divides PERSONAL spend by.
      .filter((r): r is RootConfig => typeof r !== "string" && !!r.remote && !r.account)
      .map((r) => join(r.dir, SYNCED_RATELIMITS_SUBDIR)),
  ];
  // The work subscription's pool. No `remote` test, unlike the one above: an
  // account root on this machine carries its captures the same way.
  const workRateLimitsDirs = roots
    .filter((r): r is RootConfig => typeof r !== "string" && r.account === "work")
    .map((r) => join(r.dir, SYNCED_RATELIMITS_SUBDIR));

  // LIVE layer: what is running right now, fed by `POST /api/heartbeat` from
  // every machine's status line and read back by `GET /api/live`. Entirely
  // in-memory (plus a small JSON mirror so a restart doesn't blank the panel) —
  // heartbeats are worthless the moment they are stale, so nothing about them
  // belongs in the DB the retrospective pipeline owns.
  // Last sweep per host — the `lastReaperIso` source, and (since PR 45's review
  // round) the thing that decides which told-idle bound each host's records
  // live under. Fed by the in-process sweep below on this machine, and by
  // `POST /api/reaper` from a push-only host. In memory only and deliberately
  // not mirrored: "when did the reaper last run" is a question about THIS server
  // process, and a value restored from disk after a restart would answer it with
  // the previous process's word.
  //
  // DECLARED BEFORE THE STORE because the store now asks it a question. See
  // `reaperFresh` below.
  const reaperReports = new ReaperReports();
  // When THIS process started, for the reaper-freshness startup grace below.
  // Read once here rather than per call so the grace is measured from a fixed
  // instant and cannot be slid forward.
  const serverStartedMs = Date.now();
  const heartbeats = new HeartbeatStore({
    path: opts.heartbeatPath === undefined ? DEFAULT_HEARTBEAT_PATH : opts.heartbeatPath,
    staleMs: (opts.heartbeatStaleSeconds ?? STALE_SNAPSHOT_SECONDS) * 1000,
    // THE 24 H TOLD-IDLE BOUND IS EARNED PER HOST. Reaper coverage is per
    // machine — the mini sweeps in-process, the mac pro needs a launchd job a
    // human installs — so a host whose sweep is not reporting keeps PR 6's
    // 90-minute bound and its crashed sessions stop ghosting for a day. See
    // `TOLD_IDLE_NO_REAPER_MS`.
    //
    // WITH A STARTUP GRACE, which is not a nicety: no report is mirrored and
    // the in-process sweep skips its first pass, so for the first interval
    // after a restart every host would read as uncovered — and the first
    // `/api/live` poll, milliseconds in, would evict on the 90-minute bound
    // exactly the long-idle rows the mirror had just restored on the 24 h one.
    // See `reaperFreshWithStartupGrace`.
    reaperFresh: reaperFreshWithStartupGrace(
      serverStartedMs,
      (host, nowMs) => reaperReports.isFresh(host, nowMs, REAPER_FRESH_MS),
      opts.reaperFreshGraceMs ?? REAPER_FRESH_MS,
    ),
  });
  // The server's own ceiling on how much one host may tombstone per minute. The
  // sender-side valve in `planReap` runs on a machine this process does not
  // control, so it is advisory; this is the bound that actually holds. See
  // `ReapWindow`.
  const reapWindow = new ReapWindow();
  // Per-host allowance for how late this DB's view of a host is (see
  // livestate.ts): 0 for the machine the dashboard runs on, push+ingest for
  // every synced remote. Derived from the ingest roots, which is the only place
  // that already knows which hosts are remote.
  const signalLag = signalLagByHost(roots, store.host, {
    onDuplicate: (host) =>
      console.warn(
        `[live] host "${host}" is declared by more than one ingest root with ` +
          `conflicting local/remote settings — the LAST declaration wins, so ` +
          `its signal-lag allowance may be wrong. Check config.roots.`,
      ),
  });
  /** Lag allowance for a host the roots don't name — see the `/api/live` note. */
  const lagFor = (host: string): HostSignalLag =>
    signalLag[host] ?? { lagMs: REMOTE_SIGNAL_LAG_MS, remote: true };
  // Optional, off by default: forwards "this session needs you" and "this
  // session looks finished" to a user command. Every path that files a verdict
  // goes through `applyDerived` below, so the two events fire whether or not a
  // browser is polling — a notification you only get while looking at the page
  // is not a notification.
  const notifier = new Notifier({ command: opts.notifyCommand ?? null });
  // The per-host ttyd bases, as a MAP rather than the config object itself: it
  // is looked up by a host label that can be a raw hostname off the wire, and a
  // Map cannot be indexed into Object.prototype whatever shape the caller passed.
  const attachBases = new Map(Object.entries(opts.liveAttach ?? {}));
  // THE KEY IS THE HALF `parseConfig` CANNOT CHECK. It validates every VALUE in
  // `liveAttach` eagerly, and the comment there used to imply that covered the
  // typo case the way `hostAliases`'s does. It does not: a key naming no host —
  // "minni" for "mini" — is a perfectly well-formed entry that simply never
  // matches a lookup, so the attach links do not appear and nothing anywhere
  // says why. That is the same silent-nothing failure the unaliased-host warning
  // below exists for, so it gets the same treatment: said once, at startup,
  // naming the labels that would have worked.
  //
  // The vocabulary is what this process can know before any traffic: the labels
  // the ingest roots declare, this machine's own, and everything `hostAliases`
  // maps TO. A host that only ever shows up as an unaliased raw sender is not in
  // it, so this warns rather than throws — the config may be ahead of the roots.
  if (attachBases.size) {
    const known = new Set<string>([
      ...Object.keys(signalLag),
      store.host,
      ...Object.values(opts.hostAliases ?? {}),
    ]);
    for (const key of attachBases.keys()) {
      if (!known.has(key)) {
        console.warn(
          `[live] config.liveAttach has an entry for "${key}", which is not a ` +
            `known host label — no live row will ever match it, so that ttyd ` +
            `base renders no attach link. Known labels: ` +
            `${[...known].sort().join(", ") || "(none)"}.`,
        );
      }
    }
  }
  // The rate ceiling in front of `POST /api/event`, per RAW host. Sized from PR
  // 0h's measurement (peak 6 events/s on both machines) with more than 3x
  // headroom, so a tool-heavy turn never notices it — see events.ts.
  const eventBucket = new TokenBucket();
  /** The reaper fields for one host group, all null until a pass reports in. */
  const reaperFields = (hostLabel: string, nowMs: number) => {
    const r = reaperReports.get(hostLabel);
    return {
      lastReaperIso: r === null ? null : new Date(r.atMs).toISOString(),
      reaperExamined: r?.examined ?? null,
      reaperReaped: r?.reaped ?? null,
      reaperRefused: r?.refused ?? null,
      reaperExemption: r?.exemption ?? null,
      // THE BOUND THIS HOST IS ACTUALLY LIVING UNDER — 24 h where the sweep is
      // reporting, 90 min where it is not. Per host rather than per payload
      // because that is where reaper coverage is decided; the top-level
      // `toldIdleAfterSeconds` is the reaper-backed number and says what a
      // covered host gets.
      toldIdleAfterSeconds: Math.round(heartbeats.toldIdleFor(hostLabel, nowMs) / 1000),
    };
  };
  /**
   * Exact agent finishes waiting for the ingest tick — the ONE place PR 8's
   * `SubagentStop` marker touches SQLite, deliberately not on the request path.
   *
   * `upsertAgentType` was the only DB WRITE in any handler, and this process
   * opens the database with `busy_timeout = 60000`. A write that arrives while
   * the sync job holds the lock therefore blocks the event loop for up to a
   * minute — which is not one late chip, it is every route on the dashboard
   * (`/api/live`, the page itself, the other two ingresses) stalled behind a
   * console-log-grade improvement to one agent row. Buffering makes the ingress
   * pure in-memory again and hands the write to the loop that already owns the
   * lock contention.
   *
   * The freshness cost is one tick, and it is the right thing to spend: the
   * agent chips are DB-derived and lag-bound by `signalLagMs` anyway (the panel
   * polls every ~10 s over data up to 2.5 min old), so a finish landing at the
   * next ingest is still minutes ahead of the transcript-notification path this
   * writer exists to beat.
   */
  const finishQueue: AgentTypeRecord[] = [];
  /** Bound on `finishQueue` — see `queueAgentFinish`. */
  const FINISH_QUEUE_MAX = 256;
  /**
   * How often the queue is drained when the INGEST loop is off (`--interval 0`).
   *
   * The drain is otherwise the ingest tick's passenger; with no tick it needs a
   * heartbeat of its own or a buffered finish waits for shutdown. A minute is
   * the same order as the ingest loop's own cadence and costs nothing when the
   * queue is empty (`flushAgentFinishes` returns immediately).
   */
  const FINISH_DRAIN_INTERVAL_MS = 60_000;
  /**
   * Drops since the last time the log said so — see `queueAgentFinish`.
   *
   * One WARN per drop turns a flood into a second flood, in the log, from
   * inside the handler that is already the hot path. A full queue is ONE
   * condition, so it gets one line when it starts and one when it clears.
   */
  let finishDropsSuppressed = 0;
  let finishDropWarned = false;
  /**
   * Enqueue one finish, DROPPING THE OLDEST past the bound.
   *
   * Unbounded is not an option on an unauthenticated ingress, and oldest-first
   * is the right end to drop: `finished_at` is greatest-wins, so the newest
   * finishes are the ones that can still change a row, and every dropped one is
   * still covered by the shipped notification path minutes later. Reaching the
   * bound at all means either the flush stopped running or something is
   * flooding, and both deserve a line in the log — ONE line, at the start of
   * the fill, with the rest counted and reported when it drains.
   */
  const queueAgentFinish = (rec: AgentTypeRecord) => {
    finishQueue.push(rec);
    if (finishQueue.length > FINISH_QUEUE_MAX) {
      const dropped = finishQueue.splice(0, finishQueue.length - FINISH_QUEUE_MAX);
      if (finishDropWarned) {
        finishDropsSuppressed += dropped.length;
      } else {
        finishDropWarned = true;
        console.warn(
          `[live] agent finish queue full (${FINISH_QUEUE_MAX}) — dropping the ` +
            `oldest; the transcript notification path still covers them. ` +
            `Further drops are counted, not logged, until the queue drains.`,
        );
      }
    }
  };
  /**
   * Drain the queue into the DB. Called from the ingest tick, never a handler.
   *
   * Wrapped whole rather than per row for the same reason the old inline write
   * was wrapped at all: a DB error here must cost finish markers and nothing
   * else. The rows left in the array on a throw are deliberately dropped — a
   * locked or broken database is not a thing to retry into forever from a
   * timer, and greatest-wins means the next `SubagentStop` or the notification
   * path files the same instant again.
   */
  const flushAgentFinishes = () => {
    if (!finishQueue.length) return;
    const batch = finishQueue.splice(0, finishQueue.length);
    // The fill is over: close the one WARN it opened with the total it cost.
    if (finishDropWarned) {
      const suppressed = finishDropsSuppressed;
      finishDropWarned = false;
      finishDropsSuppressed = 0;
      console.warn(
        `[live] agent finish queue drained (${batch.length} written)` +
          (suppressed ? `; ${suppressed} further finishes were dropped while it was full.` : "."),
      );
    }
    try {
      for (const rec of batch) store.upsertAgentType(rec);
    } catch (e) {
      console.warn(`[live] agent finish write failed: ${(e as Error).message}`);
    }
  };
  /**
   * Persist a freshly folded state AND forward whatever it just started.
   *
   * The transition test compares the two stamps rather than the two `state`
   * words, which is what makes a SECOND prompt (a new `needsAttentionAtMs`
   * while the row is already red) its own event, and what keeps a run of
   * identical folds — the poll path re-folds every 10s per open browser — from
   * re-firing the first one. `Notifier` rate-limits per session per event on
   * top of that, so even a flapping session cannot turn into a buzzing phone.
   */
  const applyDerived = (
    rec: HeartbeatRecord,
    next: LiveSessionState,
    nowMs: number,
    /**
     * What the caller already read for this session: the `/api/live` poll has
     * the origin and the poll's folder test in hand, so passing them in keeps
     * the notify side off the DB there (`forwardFiredEvents`).
     */
    known?: NotifyKnown,
  ): LiveSessionState => {
    const prev = rec.derived;
    heartbeats.setDerived(rec, next, nowMs);
    forwardFiredEvents({ notifier, store }, rec, prev, next, nowMs, known);
    return next;
  };
  const hostResolver = new HostResolver({
    aliases: opts.hostAliases ?? {},
    // The DB fallback for a sender with no configured alias: one indexed point
    // lookup, memoized with a TTL by the resolver (including the "no rows yet"
    // answer every brand-new session gives).
    lookup: (sessionId) => store.sessionOrigin(sessionId).host,
    onUnaliased: (rawHost) =>
      console.warn(
        `[live] heartbeat from unaliased host "${rawHost}" — its sessions will ` +
          `group under that raw name unless config.hostAliases maps it to a ` +
          `dashboard host label (e.g. {"${rawHost}": "mini"}).`,
      ),
  });

  /**
   * Apply ONE `Reaped` to a record this server owns — the server's half of the
   * safety valve, and the only place a reap is allowed to tombstone anything.
   *
   * The sweep's own valve (`planReap`) runs on the sender, so from here it is
   * ADVICE: the mac pro's copy of `reap-sessions.sh` is whatever was last
   * installed there, `/api/event` is unauthenticated on the tailnet, and the
   * failure this whole feature must not have is one broken host wiping its own
   * panel. Three rules, each a way that was reachable:
   *
   *   1. HOST MUST MATCH. Nothing checked it: a `Reaped` naming any session id
   *      tombstoned that session, whichever machine it was actually running on.
   *      Records are found by session id alone (they have to be — the id is the
   *      identity), so the check has to be here.
   *   2. AN ALREADY-TOMBSTONED RECORD IS A NO-OP. Re-stamping `toldGoneAtMs` on
   *      every repeat pinned the tombstone's clock forward: the 10-minute TTL
   *      never elapsed, and — worse — the 15 s revival grace is measured from
   *      that stamp, so a live session that had been wrongly reaped could never
   *      accumulate the 15 seconds it needs for its own heartbeat to revive it.
   *      A sweep that keeps re-reporting the same session (which is exactly what
   *      a sweep whose POST outcome it misreads does) could therefore hold a
   *      live session dead indefinitely.
   *   3. A PER-HOST RATE CEILING on applied reaps — see `ReapWindow`. Refused
   *      ones answer 200 with `outcome: "refused"`, so the sender keeps its
   *      registry entry and tries again next pass.
   *
   * The `transition` half of the answer is the sender's delete-or-retry signal,
   * and every value of it is load-bearing: only `applied` and `tombstoned` mean
   * the record is actually dead.
   */
  const applyReap = (
    rec: HeartbeatRecord,
    ev: HookEvent,
    nowMs: number,
  ): { outcome: string; transition?: string } => {
    // Raw hostnames first (the normal case: the same machine both wrote the
    // registry entry and heartbeats), then the resolved labels, which is what
    // makes a host whose sessions resolve through the DB tier still able to reap
    // its own. Never the DB itself — this is on the ingress path.
    if (rec.rawHost !== ev.host && rec.host !== hostResolver.aliasOrRaw(ev.host).host) {
      return { outcome: "host-mismatch" };
    }
    // Already dead. Answered as a success so the sender stops retrying, but
    // NOTHING is written — see rule 2.
    if (isGone(rec.derived)) return { outcome: "accepted", transition: "tombstoned" };
    if (!reapWindow.allow(rec.host, heartbeats.liveCount(rec.host), nowMs)) {
      console.warn(
        `[live] refused a reap of ${rec.sessionId} on host "${rec.host}": more ` +
          `than half of that host's live rows have been reaped in the last ` +
          `minute. The sender keeps the registry entry and will retry.`,
      );
      return { outcome: "refused" };
    }
    const reaped = applyHookEvent(rec.derived, ev, nowMs);
    applyDerived(rec, reaped.next, nowMs);
    // ONLY A REAP THAT LANDED SPENDS THE BUDGET. `allow` has to be asked before
    // the transition, but a `Reaped` that loses to a newer watermark tombstones
    // nothing — and the sender keeps its entry and re-sends it every pass, so
    // an unrefunded slot would be re-burned once a minute forever. See
    // `ReapWindow.refund`.
    if (reaped.outcome !== "applied") reapWindow.refund(rec.host, nowMs);
    return { outcome: "accepted", transition: reaped.outcome };
  };

  // The ingest loop's own health, exported on /metrics (see `OpsMetricsInput`).
  // Written by `tick` below, read by the scrape. Milliseconds here, seconds on
  // the wire — Prometheus timestamps are seconds and the conversion belongs at
  // the boundary, not in the accounting.
  const ingestStats = {
    lastSuccessMs: null as number | null,
    lastDurationMs: null as number | null,
    errors: 0,
  };

  // THE WHOLE TICK, which `ingestStats.lastDurationMs` above is not: that one
  // stops when `runIngest` returns, before `onIngest`, `flushAgentFinishes`,
  // `warmWindowHourly` and the two plan refreshes — so it has been reading
  // ~0.8 s while the tick it names took ~13 s, and nothing exported said so.
  //
  // TWO DURATIONS, NOT ONE, because a single last-value gauge cannot say which
  // tick it is holding, and the deployed tick (60 s) and a Prometheus scrape
  // (60 s) alias: a scrape that happened to land on the boot tick would show
  // the cold build as the steady state until it wandered off it. `bootMs` is
  // written by the FIRST tick of the process and then never again; `steadyMs`
  // by every tick AFTER it, boot excluded — so `steadyMs` is null, and its
  // series absent, for the first interval. Boot's cold pre-pass must never be
  // published as a steady reading; see the write at the bottom of `tick`.
  //
  // The stage breakdown beside them attributes that whole number. It is a
  // partition of the tick with two deliberate gaps, both at the BOTTOM of the
  // tick, after `plansMs` has been taken: `logPlanTick` and the weekly-gauge
  // sample, the first sub-millisecond and the second a no-op on all but ~100
  // ticks a week. So the stages sum to slightly less than the tick's own
  // gauge — `bootMs` on the first tick, `steadyMs` after — rather than to it. There used to be a third one — `opts.onIngest`, a `COUNT(*)`
  // over every message row on every tick that ingested anything — and it is now
  // the first term of `warmMs`; a gap that size is a hole in the attribution,
  // not a rounding remainder.
  const tickStats = {
    bootMs: null as number | null,
    steadyMs: null as number | null,
    stages: {
      /** `collectStartCwds` over the remote roots — 0 when it was not reached. */
      prepassMs: 0,
      /**
       * The rest of `runIngest` — the file walk, the parse and the writes —
       * over ALL THREE providers: the Claude scanner, the Codex rollout scanner
       * and the opencode reader run inside one `runIngest` and this one number
       * covers the three of them.
       */
      scanMs: 0,
      /** `opts.onIngest` + `flushAgentFinishes` + `warmWindowHourly`. */
      warmMs: 0,
      /**
       * `planIndex.refresh` + `planRollup.refresh` — see `planTickLine`.
       *
       * NULL, not 0, on a tick the cadence skipped (`PlanCadence`) or the
       * backoff shed (`PlanShedBackoff`): 0 ms reads
       * as "ran, instantly", and the whole point of shedding is that it did not
       * run. `/metrics` drops the sample instead, the way an unmeasured
       * `phase="steady"` is dropped, and `claudeusage_tick_stage_shed_total`
       * beside it counts the ticks that went without.
       */
      plansMs: 0 as number | null,
    },
    /**
     * The overrun backoff's state, mirrored out of `PlanShedBackoff` once per
     * tick so the routes read a plain object rather than the live machine.
     * `plansTotal` is monotonic — a counter; the other two describe the run of
     * shed ticks in progress and are what `/api/plans` renders.
     */
    shed: {
      plansTotal: 0,
      skippedSinceRefresh: 0,
      nextRefreshInTicks: 1,
      shedding: false,
    },
  };
  const remoteRoots = roots.filter(
    // The confirm export rides the personal tree only (`confirm-export.ts`).
    (r): r is RootConfig => typeof r !== "string" && !!r.remote && !r.account,
  );

  // The search index's own read-only connection on the store's file (see
  // `SearchIndex`). Opened here so the cost is paid once per server rather than
  // per request, and CAUGHT rather than allowed to propagate: a DB that cannot
  // be opened a second time read-only is a reason for `/api/search` to answer
  // 503, not a reason for the dashboard to fail to start.
  //
  // The store's own `db.filename` names the file — `SqliteStore` is handed to
  // this function already open, so its connection is the only record of what it
  // was opened on. The `messages` half of a result (which sessions have usage
  // rows) is handed IN as a function rather than queried by the index, which
  // reads the FTS tables and nothing else.
  let searchIndex: SearchIndex | null = null;
  try {
    searchIndex = new SearchIndex(store.db.filename, (ids) => store.sessionsWithUsage(ids));
  } catch (err) {
    console.warn(
      `[search] could not open a read-only handle on ${store.db.filename}; ` +
        `/api/search will answer 503: ${String((err as Error)?.message ?? err)}`,
    );
  }

  // THE HANDOVER TO `routes.ts`. Everything above this line is state with a
  // lifetime; everything below it is a request. `ServerContext` is the list of
  // what a route may reach — written down, type-checked, and built once, so a
  // route can no longer quietly grow a dependency on a local that happened to
  // be in scope.
  const ctx: ServerContext = {
    store,
    sourceBase,
    mainLoopByteBudget: opts.mainLoopByteBudget,
    opencodePartByteBudget: opts.opencodePartByteBudget,
    rateLimitsDirs,
    workRateLimitsDirs,
    codexSessionsDir,
    // The same path the ingest tick reads, handed to the routes as the
    // drill-down's second transcript source (`ServerContext.opencodeDbPath`).
    opencodeDbPath,
    hiddenProviders: opts.hiddenProviders ?? [],
    fableWeeklyBudgetUSD,
    opencodeMonthlyBudgetUSD,
    opencodeReportedUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStart,
    weeklyResetPath,
    fableResetPath: opts.fableResetPath,
    calibrationPath,
    calibration,
    weeklyGauge,
    workWeeklyGauge,
    heartbeats,
    hostResolver,
    reaperReports,
    eventBucket,
    attachBases,
    ...(opts.repoPaths ? { repoPaths: opts.repoPaths } : {}),
    // ...and the coordinate map beside it: `/api/merges` resolves PR links
    // server-side through the same pair the plan surfaces use.
    ...(opts.repoUrls ? { repoUrls: opts.repoUrls } : {}),
    // ...and the owners `/api/merges` links without an export vouching for them.
    ...(opts.ghConfirmOwners ? { ghConfirmOwners: opts.ghConfirmOwners } : {}),
    // The pushed exports, cached per file change: their merges for the
    // `landed-unledgered` rows, their head refs for branch targets.
    pipelineExports: confirmExports,
    planIndex,
    planRollup,
    applyDerived,
    applyReap,
    queueAgentFinish,
    reaperFields,
    lagFor,
    ingestStats,
    tickStats,
    transportRoots: roots.filter((r): r is RootConfig => typeof r !== "string" && !!r.remote),
    searchIndex,
    indexHtml: INDEX_HTML,
    build: opts.build ?? null,
    startedAtMs,
  };
  // Built ONCE per server, not per request: the table owns the `/metrics` row
  // cache and the lazily-bundled `/app.js`, so rebuilding it per hit would
  // throw both away every time.
  const routes = makeRoutes(ctx);

  // One listener per address, all sharing the route table built above. A later
  // bind that fails (a Tailscale address not up yet at boot) takes the earlier
  // ones down with it: half a bind is not a running dashboard, and a listener
  // left behind by a thrown `startServer` outlives the test that made it.
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  for (const hostname of hosts) {
    try {
      servers.push(Bun.serve({
        port,
        hostname,
        fetch: (req) =>
          handleRequest(req, routes, allowedHosts).catch(
            (err) => json({ error: String(err?.message ?? err) }, 500),
          ),
      }));
    } catch (err) {
      for (const s of servers) s.stop(true);
      // ...and the search connection, opened above and now owned by nobody: the
      // caller never gets the `stop()` that would close it, so a throw here
      // leaks a file handle and a WAL read mark for the life of the process.
      searchIndex?.close();
      // NAME THE ADDRESS, AND BOTH CAUSES. Bun's own message is "Failed to start
      // server. Is port N in use?" with `code: EADDRINUSE` — which names one
      // cause and no address. A list makes the OTHER cause routine: an address
      // that does not exist on this machine yet, because tailscaled has not come
      // up. Bun reports EADDRINUSE for both, so nothing here can tell them
      // apart, and picking one is how the first version of this message sent an
      // operator with a duplicate server hunting for a missing interface. Under
      // the plist (RunAtLoad + KeepAlive) either one crash-loops the WHOLE
      // dashboard, loopback included, so this line is the only evidence there is.
      throw new Error(
        `serve could not bind ${hostname}:${port} (--host ${JSON.stringify(hostSpec)}): ` +
          "either something already holds that port, or that address does not " +
          "exist on this machine — a Tailscale address is not up before " +
          `tailscaled is. Bun says: ${(err as Error)?.message ?? err}`,
        { cause: err },
      );
    }
  }
  const server = servers[0]!;

  // THE PLAN TICK'S OWN LINE, and the only place either plan refresh is
  // visible: `ingestStats.lastDurationMs` is taken before the warm calls run, so
  // a rollup that doubled in cost would not move a single number `/metrics`
  // publishes.
  let lastPlanLine = "";
  let planTicked = false;
  const logPlanTick = (): void => {
    if (!planIndex.configured) return;
    const out = planTickLine(
      {
        planCount: planIndex.planCount,
        attributedCount: planIndex.attributedCount,
        rowCount: planRollup.planCount,
        indexMs: planIndex.lastDurationMs,
        rollupMs: planRollup.lastDurationMs,
        rollupError: planRollup.lastError,
        boot: !planTicked,
      },
      lastPlanLine,
    );
    planTicked = true;
    if (!out) return;
    lastPlanLine = out.counts;
    console.log(out.line);
  };

  // The `--interval 0` agent-finish drain, and NOTHING ELSE — the recurring
  // ingest is `tickLoop` below. See the `else` branch at the bottom of this
  // block for why a server with no ingest loop still owes the queue a writer.
  let timer: ReturnType<typeof setInterval> | undefined;
  // Startup + recurring incremental ingest.
  //
  // It also drains the exact-agent-finish queue, which is why the loop is no
  // longer conditional on there being roots to scan: `POST /api/event` buffers
  // its only DB write for this loop (see `queueAgentFinish`), and a dashboard
  // configured with no local roots — a pure remote receiver — still takes hook
  // events and still owes those finishes a writer.
  let tickLoop: TickLoopHandle | undefined;
  const tickIntervalMs = intervalMinutes * 60_000;
  // ONE refresher per process, as `MergeConfirmRefresher` intends: its interval
  // and in-flight guard only bind if every trigger shares the instance.
  const mergeConfirm = new MergeConfirmRefresher();
  // The plan stage's load shedder. It is armed with the interval the loop below
  // runs on, because "the tick did not fit in its interval" is its whole
  // trigger — see `PlanShedBackoff`. Under `--interval 0` there IS no interval
  // and no second tick to shed: `Infinity` is what stops the one tick that runs
  // from logging a shed decision nothing would ever act on.
  const plansEveryNTicks = opts.plansEveryNTicks ?? DEFAULT_PLANS_EVERY_N_TICKS;
  const planShed = new PlanShedBackoff(
    intervalMinutes > 0 ? tickIntervalMs : Infinity,
    plansEveryNTicks,
  );
  // ...behind the CADENCE, which only lets every Nth tick reach it: the boot
  // tick always runs plans, and a tick the cadence skips spends no shed skip.
  const planCadence = new PlanCadence(plansEveryNTicks, planShed);
  /**
   * Copy the shed's state onto `tickStats` for the routes to read — through
   * the cadence, which turns the backoff's due-tick counts into real ticks.
   *
   * CALLED TWICE PER TICK, at both ends, because the state machine moves at
   * both ends: `beginTick` at the top decides whether this tick refreshes, and
   * `endTick` at the bottom arms the next run. Mirrored only at the top, the
   * arming was invisible until the following tick began — a whole interval of
   * `/api/plans` reporting a loop that was keeping up when it had already
   * decided to shed. See `PlanShedBackoff.shedding`.
   */
  const mirrorShed = (): void => {
    tickStats.shed.plansTotal = planCadence.shedTotal;
    tickStats.shed.skippedSinceRefresh = planCadence.ticksSinceRefresh;
    tickStats.shed.nextRefreshInTicks = planCadence.nextRefreshInTicks;
    tickStats.shed.shedding = planCadence.shedding;
  };
  // THE TICK, and the `merge_confirm` refresh in its `finally` (v15, fix round
  // 1): FIRED and not awaited, so its `git log`s run on the event loop after
  // the tick returns and cannot hold a request, and fired even when a stage
  // above throws. Rate-limited and single-flight by the refresher itself — see
  // `refreshFromServe`, which never throws either.
  const tick = () => {
    try {
      tickBody();
    } finally {
      refreshFromServe(mergeConfirm, {
        store,
        repoPaths: opts.repoPaths,
        repoUrls: opts.repoUrls,
        ...(opts.formerRepos ? { formerRepos: opts.formerRepos } : {}),
        // The confirm exports other machines push into their remote trees
        // (`confirm-export.ts`), read only when the refresh is due.
        loadRemoteExports: () =>
          readRemoteConfirmExports(remoteRoots.map((r) => ({ host: r.host ?? r.dir, dir: r.dir }))),
        ...(opts.ghConfirmOwners ? { ghOwners: opts.ghConfirmOwners } : {}),
      });
    }
  };
  const tickBody = () => {
    const tickStartedMs = Date.now();
    // Reset per tick, not accumulated: these are "the last tick's shape", and a
    // stage that did not run this time reports 0 rather than last time's value.
    //
    // A LIVE PATH, not a floor. The enumeration that stood here in fix round 1 —
    // "every one of the four is also written on every path this tick can take" —
    // was false, and `prepass` is where: `runIngest`'s first statement is
    // `const before = store.count()`, OUTSIDE its `try`/`finally`, so a throw
    // there never reaches `onPrepassMs` and nothing else writes the stage. The
    // paths this tick body can take, and what each of them writes:
    //
    //   * SUCCESS — all four, `plans` a duration.
    //   * SUCCESS ON A SHED TICK — `prepass`, `scan` and `warm` as usual, and
    //     `plans` set to NULL by the `else` below rather than left at the 0 this
    //     line writes. Null is a fifth value the other three cannot take, and it
    //     is the one `/metrics` drops the sample for and `endTick` reads as "this
    //     tick decided nothing".
    //   * `store.count()` throws, BEFORE the pre-pass seam — `scan` (from the
    //     catch), then `warm` and `plans`. `prepass` is UNWRITTEN and reads 0
    //     only because of the line below. Pinned by "a tick that threw BEFORE
    //     the pre-pass seam" in `test/server.test.ts`, which fails without it.
    //   * The Claude scan throws AFTER the pre-pass, or the Codex scanner or the
    //     opencode host guard throws — all four; the seam reports from a
    //     `finally`, so the pre-pass survives the throw.
    //   * `opts.onIngest` throws — all four: `scan` was written before the call
    //     and `warm` charges the failed callback where it ran.
    //   * No ingest sources configured at all (a pure remote receiver with no
    //     `planDir`) — `prepass` and `scan` are unwritten on every tick, so they
    //     read 0 from here for the life of the process.
    //   * The warm calls and the plan refreshes CANNOT throw out of this
    //     function: `flushAgentFinishes`, `warmWindowHourly`, `LivePlanIndex
    //     .refresh` and `PlanRollupIndex.refresh` each swallow their own errors,
    //     which is why `warm` and `plans` have no UNWRITTEN path of their own —
    //     `plans` has a deliberately null one, the shed above.
    tickStats.stages.prepassMs = 0;
    tickStats.stages.scanMs = 0;
    tickStats.stages.warmMs = 0;
    tickStats.stages.plansMs = 0;
    // WHERE THE `warm` STAGE OPENS, and it is reassigned below the moment the
    // scan's own clock stops — so `opts.onIngest`, which runs between the two,
    // falls inside a stage instead of between them. On a host with no sources to
    // ingest the block below never runs and `warm` opens at the top of the tick,
    // which is also where the work then starts.
    let warmStartedMs = tickStartedMs;
    if (roots.length || codexSessionsDir || opencodeDbPath) {
      const startedMs = Date.now();
      // The SCAN's own wall clock, or null while it is still running. It is also
      // what the catch below reads to tell the two failure shapes apart: null
      // means `runIngest` itself threw and nothing has stopped the scan's clock,
      // non-null means the scan finished and `opts.onIngest` was what threw.
      let passMs: number | null = null;
      try {
        const counts = runIngest(store, {
          roots,
          codexSessionsDir,
          opencodeDbPath,
          // Written straight onto the stage: `runIngest` reports from a
          // `finally`, so a pass that throws later has still paid whatever the
          // pre-pass cost and the number arrives anyway — which is worth more
          // than the tidiness of only recording it on success, since the
          // pre-pass is what makes the BOOT tick slow — ~10 s of cold reads
          // over the macpro mirror. Warm it is ~0.2 s and no longer the
          // dominant term of a steady tick.
          onPrepassMs: (ms) => {
            tickStats.stages.prepassMs = ms;
          },
          // THE SERVE TICK IS THE ONE CALLER THAT ASKS FOR PRIMING, because it
          // is the one caller with later ticks to spend the primed memo on. It
          // buys two things: the cold read lands on `phase="boot"`, the tick
          // already understood to be slow, and no later `phase="steady"` tick
          // inherits it. The one-shot `ingest`/`sync` verbs leave it off — see
          // `IngestSources.primeStartCwds`.
          primeStartCwds: true,
          ...(opencodeHost ? { opencodeHost } : {}),
          ...(opts.opencodeRepoKeyOf ? { opencodeRepoKeyOf: opts.opencodeRepoKeyOf } : {}),
          ...(opts.opencodeKnownRepos ? { opencodeKnownRepos: opts.opencodeKnownRepos } : {}),
          // Only when there IS a tick logger to carry the reason instead; with
          // no `onIngest` the default `console.warn` is the only channel there
          // is, and silence would be worse than repetition.
          ...(opts.onIngest ? { opencodeWarn: () => {} } : {}),
        });
        // The SCAN's clock stops here, before the callback: `onIngest` is the
        // caller's logging, and how long that takes is not how long the ingest
        // took. Held in a local rather than written to `ingestStats` yet — see
        // the two assignments at the bottom of this block.
        passMs = Date.now() - startedMs;
        // The pre-pass is a TERM OF that duration, not extra to it, so `scan` is
        // the remainder: on a tick that ingested successfully the two together
        // ARE `ingest_duration_seconds`, which is what makes the stage series
        // add up against the gauge beside it. (Not on a tick that threw — see
        // the catch below, where they deliberately stop being the same number.)
        tickStats.stages.scanMs = passMs - tickStats.stages.prepassMs;
        // ...and the CALLBACK IS THE WARM STAGE'S FIRST TERM, not a gap between
        // two stages. `onIngest` is the caller's logging, but on the deployed
        // server that logging is `serveIngestLogger`, whose `countByProvider` is
        // a `COUNT(*)` over every message row, run on every tick that ingested
        // anything: 11.0-17.4 ms over the live 451,443-row database, measured
        // read-only over four fresh processes on 2026-09-05, with the first call
        // in a process the top of that range and the rest 11.0-11.6 ms. Left
        // unattributed it was the largest single thing the stage series could
        // not see — the unattributed remainder of a boot tick measured 27 ms
        // before this line and 9 ms after it, on the same rig. `warm` rather
        // than `scan` because `scan` is named after the scan and the caller's
        // logging is not part of it; the cost is the tick's either way.
        warmStartedMs = Date.now();
        opts.onIngest?.(counts);
        // LAST, and only once the callback has returned too. Both fields are the
        // record of a tick that SUCCEEDED, and `opts.onIngest` is part of the
        // tick: on the deployed server it is `serveIngestLogger`, whose
        // `COUNT(*)` can fail under a lock or an IO error. Assigned before the
        // call — where they sat until fix round 2 — a persistent callback
        // failure counted `ingest_errors_total` up while `last_success` still
        // read THIS tick, so the `time() - last_success` alert the pair exists
        // for stayed green right through it.
        //
        // The cost of putting them here is that a scan whose callback failed is
        // not reported at all: `ingest_duration_seconds` holds the last pass
        // that fully succeeded. That is the same rule the gauge already had for
        // a failed scan, and it is what keeps it the duration of the pass
        // `ingest_last_success_timestamp_seconds` names.
        ingestStats.lastDurationMs = passMs;
        ingestStats.lastSuccessMs = Date.now();
      } catch (err) {
        // The counter, not the timestamp: a failed tick must leave
        // `last_success` where the last GOOD tick put it, which is the whole
        // point of an alert on its age. `lastDurationMs` stays with it, for the
        // same reason and as a PAIR: `ingest_duration_seconds` is the duration
        // of the pass `ingest_last_success_timestamp_seconds` names, and a
        // failed pass's wall clock reported under that name would read as a
        // healthy ingest that took a while. The consequence is stated where it
        // is visible: on a tick that threw, `prepass + scan` is this tick and
        // the duration gauge is the last good one, so the two do NOT add up —
        // exactly and only when `ingest_errors_total` moves.
        ingestStats.errors++;
        if (passMs === null) {
          // `runIngest` itself threw, so nothing has stopped the scan's clock:
          // attribute the wall clock the pass burnt to `scan` rather than losing
          // it. The pre-pass keeps whatever its seam already reported — which is
          // nothing at all when the throw beat the seam to it, and the per-tick
          // reset at the top is what makes that read 0.
          tickStats.stages.scanMs =
            Date.now() - startedMs - tickStats.stages.prepassMs;
          warmStartedMs = Date.now();
        }
        // ...otherwise the scan finished and `opts.onIngest` was what threw.
        // `scan` already holds this tick's scan and must NOT be recomputed from
        // the top of the pass — doing that charged the failed callback to the
        // scan, which is the attribution this round's other half exists to
        // prevent. `warmStartedMs` opened before the call, so the warm clock
        // below charges the callback where it actually ran.
        console.error("ingest failed:", err);
      }
    }
    // After the ingest, not before: the scan is the other writer to
    // `agent_types`, and letting it go first means the greatest-wins column
    // resolves against rows that are already current.
    flushAgentFinishes();
    // ...and the /api/limits hourly series last of all, on the rows this tick
    // just wrote (see `warmWindowHourly`). It rides HERE, and not on a timer of
    // its own, for the property this call site has and a timer does not: the
    // first tick runs synchronously between `Bun.serve` binding and the first
    // request being handled, so the cold five-week build cannot be raced into a
    // request's first paint. Every later tick is what keeps the weekly rollover
    // and any late-arrival invalidation off the request path too.
    //
    // OUTSIDE the `roots.length` guard above: a pure remote receiver ingests
    // nothing itself, which makes it the host most dependent on the sync job's
    // out-of-process writes — exactly the case that most needs a re-warm.
    warmWindowHourly(store, rateLimitsDirs, new Date(), weeklyWindowStart());
    if (workRateLimitsDirs.length) {
      warmWindowHourly(store, workRateLimitsDirs, new Date(), undefined, "claude-work");
    }
    // ...and the plan join the live strip reads, on the same argument, in the
    // same place and OUTSIDE the roots guard for the same reason: the corpus
    // attribution costs ~45 ms incremental and ~780-880 ms on a full rescan
    // (2026-11-24 — the figures and the rescan triggers live in `planlive.ts`'s
    // `refresh`, and both docs pages quote them) and its inputs move only when
    // ingest (local or the sync job's) writes rows, so it belongs on this clock
    // and not on the 10-second poll. Inert without a `planDir` — see
    // `planIndex`.
    //
    // Its cost is NOT in `ingestStats.lastDurationMs`, which was taken above
    // before any of these warm calls ran; the two `lastDurationMs` fields below
    // are where these terms are readable, `logPlanTick` is what makes them
    // visible without attaching a profiler, and
    // `claudeusage_tick_stage_seconds{stage="plans"}` is the same number on the
    // scrape.
    tickStats.stages.warmMs = Date.now() - warmStartedMs;
    // ...UNLESS THE LAST TICKS DID NOT FIT IN THEIR INTERVAL, in which case
    // this is the stage that goes. Both refreshes go together: the rollup is
    // built off `planIndex.corpus()`, so shedding one and keeping the other
    // would pay the expensive half and skip the cheap one. The live strip's
    // plan attribution goes stale by the same ticks — see `docs/live-sessions.md`.
    const runPlans = planCadence.beginTick();
    // MIRRORED UNCONDITIONALLY, on every tick and not only in the shed branch
    // below: `shedding` going back to false is exactly what tells `/api/plans`
    // the shed is OVER (at N > 1 `skippedSinceRefresh` is non-zero on every
    // cadence-skipped tick, shed or not), and a sync that only ran while shedding
    // could never deliver that edge. The other end of the tick mirrors again —
    // see `mirrorShed`.
    mirrorShed();
    if (runPlans) {
      const plansStartedMs = Date.now();
      planIndex.refresh(store);
      // ...and the ROLLUP the plan page is served from, off the attribution that
      // call just built (`corpus()`), so the two surfaces cannot disagree and the
      // plan files are read once between them. p50 670 ms on the production corpus
      // against a 1,450 ms budget (re-baselined 2026-09-05 — see
      // `PLAN_ROLLUP_BUDGET_MS`); it runs here for the same reason everything else
      // on this tick does — the first tick is synchronous, before the first
      // request, so the cold build lands in startup rather than in a page load.
      planRollup.refresh(store, planIndex.corpus());
      // A WALL CLOCK OVER THE TWO CALLS, not the sum of their two
      // `lastDurationMs` fields, which is what the log line reads. The fields go
      // null on a rollup that threw and stale on an index that did — so summing
      // them under-reports the tick exactly on the ticks where the tick is slow,
      // which is the one case this gauge exists for. The two agree on every
      // healthy tick, to within the `corpus()` call between them.
      tickStats.stages.plansMs = Date.now() - plansStartedMs;
      logPlanTick();
    } else {
      // No reading rather than a zero one — see the field — on a shed tick and
      // a cadence-skipped one alike, so the plans-stage series on `/metrics`
      // holds only ticks that ran the stage. It is also what `endTick` reads
      // to know this tick decided nothing.
      tickStats.stages.plansMs = null;
    }
    // ...and then the one thing on this tick that WRITES something no rebuild
    // could reproduce: the seven-day gauge's percentage, paired with the spend
    // it was reported against (see `weeklygauge.ts`). Here rather than on a
    // timer of its own for the same reason as the line above — it wants rows
    // this tick's ingest has already written — and after it, because on all but
    // ~100 ticks a week it does nothing at all.
    if (weeklyGauge && weeklyGaugePath) {
      try {
        sampleWeeklyGauge(
          store,
          rateLimitsDirs,
          new Date(),
          weeklyGauge,
          weeklyGaugePath,
          weeklyWindowStart(),
        );
      } catch (err) {
        // A full disk or an unwritable path must not take the ingest loop down
        // with it: this is a side record, not the dashboard's data.
        console.error("weekly-gauge record failed:", err);
      }
    }
    // The work record, in a try of its own so neither failure costs the other.
    if (workWeeklyGauge && workGaugePath && workRateLimitsDirs.length) {
      try {
        sampleWeeklyGauge(
          store,
          workRateLimitsDirs,
          new Date(),
          workWeeklyGauge,
          workGaugePath,
          undefined,
          "claude-work",
        );
      } catch (err) {
        console.error("work weekly-gauge record failed:", err);
      }
    }
    // THE END OF THE TICK, and therefore the end point of the whole-tick gauge:
    // every stage above plus the two gaps the stages leave, both of them here at
    // the bottom — the `[plans]` line and the weekly-gauge sample (measured 9 ms
    // of a 13.2 s tick on the production corpus, 2026-09-05).
    // Taken here and not after the plan refresh so the number cannot quietly
    // stop covering whatever lands at the bottom of this function next.
    const elapsedMs = Date.now() - tickStartedMs;
    // ONE TICK WRITES ONE PHASE. The first tick of the process is `boot` and
    // nothing else; `steady` is written from the second tick on and stays
    // unpublished until then (the phase with no reading is omitted from
    // `/metrics`, see `tickDurations` in routes.ts).
    //
    // It used to alias — `steadyMs = elapsed; bootMs ??= steadyMs` — so for the
    // first interval a scrape read `phase="steady"` holding the boot tick's ~10
    // s cold pre-pass. That is exactly the reading `docs/otel-grafana.md` says a
    // restart can no longer produce, and a steady-tick alert would have fired on
    // it. The cost of the split is that `boot` and `steady` are two different
    // ticks rather than the same one measured twice, which is what a reader
    // comparing them wants anyway.
    if (tickStats.bootMs === null) tickStats.bootMs = elapsedMs;
    else tickStats.steadyMs = elapsedMs;
    // ...and the shed decision, off the same number and the plan stage's share
    // of it: whether this tick fitted in the interval it is scheduled on, and
    // whether dropping the rollup would have made it fit. `stages.plansMs` is
    // null on a tick that already shed, which is how `endTick` knows this tick
    // decides nothing. One line per DECISION — not per tick that goes without —
    // which is what keeps a long overrun to a single line.
    const shedLine = planCadence.endTick(elapsedMs, tickStats.stages.plansMs);
    // ...and mirror AGAIN, because that call is what arms the next run: without
    // this line `/api/plans` reported "keeping up" for the whole interval
    // between the decision to shed and the tick that acts on it.
    mirrorShed();
    if (shedLine) console.log(shedLine);
  };
  // THE FOLDER-NAME SET, built here and not on its first use: the display-name
  // rule (`pickDisplayName`) reads it from the tick's plan rollup, the live
  // panel and the session routes, and its cold build is a full scan of
  // `messages` (0.35-1.9 s). Outside `tick` so the boot tick's stages do not
  // carry it; it delays the first request by that once per process.
  try {
    const warm = store.warmFolderNames();
    console.log(`[names] folder set: ${warm.names} names in ${Math.round(warm.ms)} ms (boot)`);
  } catch (e) {
    console.warn(`[names] folder set warm failed: ${(e as Error).message}`);
  }
  // The boot tick's pre-pass is ~23 s cold over the macpro mirror, ~0.3 s warm:
  // seed the memo first, then persist it after ticks (throttled) and at stop.
  const memoSidecar = opts.startCwdMemoPath
    ? startCwdMemoSidecar(opts.startCwdMemoPath, { roots: roots.flatMap((r) => (typeof r !== "string" && r.remote ? [r.dir] : [])) })
    : null;
  memoSidecar?.load();
  const tickThenPersist = () => {
    try {
      tick();
    } finally {
      memoSidecar?.afterTick(Date.now());
    }
  };
  tickThenPersist();
  if (intervalMinutes > 0) {
    // FROM THE END OF THE TICK, not from its start: see `startTickLoop`. With
    // `setInterval` a 93.8 s tick on a 60 s interval had the next one already
    // due when it returned, so ticks chained and the request path got the
    // sliver between them (measured 2026-09-06).
    tickLoop = startTickLoop({
      tick: tickThenPersist,
      intervalMs: tickIntervalMs,
      // A CAUGHT THROW IS STILL A FAILED TICK, and without this handler it was
      // invisible to everything except the log. `claudeusage_ingest_errors_total`
      // counted only the scan's own catch inside the tick body, so a throw from
      // anywhere else on the tick — the seam this catch exists to survive —
      // moved no counter at all, and the one alert on the pair
      // (`time() - last_success` beside a rising error count) stayed green
      // through it.
      onError: (err) => {
        ingestStats.errors++;
        // ...and the plan stage loses its reading, because `endTick` never ran
        // and this tick did not finish. Two shapes, both wrong to publish: a
        // throw BEFORE the plan block leaves the 0 the top-of-tick reset wrote,
        // which reads as a rollup that ran for free; a throw after it leaves a
        // real duration for a tick with no whole-tick gauge, no `[plans]` line
        // and no shed decision beside it. Null drops the sample either way —
        // the same rule as a shed tick. `prepass`, `scan` and `warm` keep the
        // reset-to-0 reading they already had on a failed tick (documented in
        // the path enumeration at the top of `tick`), and `bootMs`/`steadyMs`
        // keep the last COMPLETE tick's duration, on the same last-value rule
        // as `ingest_duration_seconds`.
        tickStats.stages.plansMs = null;
        console.error("ingest tick threw:", err);
      },
    });
  } else {
    // `--interval 0` is documented as "ingest once, no loop" — and it means the
    // INGEST loop, which is the expensive thing a human turns off. It cannot
    // also mean "and never write a buffered agent finish again": the ingress
    // keeps taking `SubagentStop`s, the queue keeps filling, and every one of
    // them would sit there until shutdown (and past `FINISH_QUEUE_MAX`, be
    // dropped un-drained). So the drain keeps its own minimal timer here — no
    // scan, no roots, just the flush the request path is not allowed to do.
    timer = setInterval(flushAgentFinishes, FINISH_DRAIN_INTERVAL_MS);
    timer.unref?.();
  }

  // THE IN-PROCESS REAPER SWEEP (PR 7), on the dashboard host only.
  //
  // Same algorithm as `scripts/reap-sessions.sh`, minus the HTTP hop: it reads
  // the local registry directly and applies each `gone` to the record in memory,
  // through the SAME `applyHookEvent` transition the wire path uses, so an
  // in-process reap and a remote one cannot diverge in what `gone` means.
  //
  // `unref()` so this timer alone never holds the process open — the reaper is a
  // background sweep, not a reason for `serve` to keep running.
  const reaperDir = opts.sessionRegistryDir ?? null;
  const reaperIntervalMs = opts.reaperIntervalMs ?? REAPER_INTERVAL_MS;
  let reaperTimer: ReturnType<typeof setInterval> | undefined;
  if (reaperDir && reaperIntervalMs > 0) {
    const localRawHost = shortHostname();
    const sweep = async () => {
      const nowMs = Date.now();
      const report = await runReaperPass({
        dir: reaperDir,
        nowMs,
        reap: (sessionId) => {
          const rec = heartbeats.find(sessionId);
          // An unknown session is a SUCCESSFUL reap from the sweep's point of
          // view — exactly as the wire path's 200/no-op is — so its registry
          // entry is deleted rather than retried forever. The record may have
          // aged out, or died with a previous server process; either way there
          // is nothing left to tell.
          if (!rec) return true;
          // THE SAME GUARD THE WIRE PATH GETS, deliberately: host match,
          // repeat-reap no-op, per-host cap. An in-process sweep is not more
          // trustworthy than a remote one — it reads the same registry with the
          // same probes — and a bound that only one of the two doors enforces is
          // not a bound. It also returns the same delete-or-retry answer, so a
          // refused reap keeps its registry entry here too.
          const verdict = applyReap(
            rec,
            makeReaperEvent(rec.rawHost || localRawHost, sessionId, nowMs),
            nowMs,
          );
          return verdict.transition === "applied" || verdict.transition === "tombstoned";
        },
      });
      reaperReports.record(hostResolver.aliasOrRaw(localRawHost).host, report);
    };
    // NOT ON STARTUP, and the push-only host's launchd job (RunAtLoad in
    // deploy/com.rune.agent-usage-reap.plist) deliberately IS — the two
    // policies differ because the two hosts start from different states, which
    // is worth stating in both places:
    //
    //   * this process has just LOADED THE MIRROR. Its store is a snapshot of
    //     what was live before the restart and the registry is at its most stale
    //     (every entry predates it), so the first pass is the one most likely to
    //     be judging fresh rows on old facts. One interval of patience costs a
    //     dead row 60 s and removes that whole class.
    //   * the launchd job holds no state at all between passes, so it has
    //     nothing to be wrong about — and RunAtLoad is what makes the first
    //     post-reboot sweep prompt, which is the pass with the most to do (the
    //     entire stale-boot cohort).
    //
    // Both machines therefore reap a genuinely dead session within one interval;
    // only the very first pass after a start differs.
    reaperTimer = setInterval(() => {
      sweep().catch((err) => console.error("reaper sweep failed:", err));
    }, reaperIntervalMs);
    reaperTimer.unref?.();
  }

  return {
    server,
    port: server.port ?? port,
    url: `http://${hosts[0]}:${server.port ?? port}`,
    flushAgentFinishes,
    stop() {
      if (timer) clearInterval(timer);
      tickLoop?.stop();
      if (reaperTimer) clearInterval(reaperTimer);
      // The same argument as the forced mirror below: an orderly restart is
      // exactly when a buffered write should be paid, not dropped.
      flushAgentFinishes();
      memoSidecar?.atShutdown();
      // Force the mirror out on the way down: an orderly restart is exactly the
      // case the mirror exists for, and the normal write throttle would
      // otherwise drop the last ~15s of heartbeats on the floor.
      heartbeats.mirror(Date.now(), true);
      // The store belongs to the caller and is closed by it; this connection is
      // ours, so it is closed here. Leaving it open holds a file handle (and, on
      // a WAL database, a read mark) for the lifetime of the process — which the
      // test suite, which starts and stops many servers, would accumulate.
      searchIndex?.close();
      for (const s of servers) s.stop(true);
    },
  };
}

// Single self-contained page. Inline CSS, dark-friendly; the JS is served from
// /app.js (bundled from webclient.ts). No CDN, no external assets.
// EXPORTED for test/stylesheet.test.ts, which needs the sheet AS SERVED and
// slices it back out of this string on purpose — see that file's header.
// The sheet still has no compiler — `tsc` sees a string, the browser sees CSS.
// It moved to `styles.ts` for its own sake, not because that changed.
export const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Usage</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>📊</text></svg>" />
<style>${stylesheet}</style>
</head>
<body>
<header>
  <!-- NAMED so the phone block can take the whole title group away in one rule
       (styles.ts, "<= 560px"): the page is the only thing on a phone's screen
       and does not need its own name, but the group is CSS-HIDDEN rather than
       removed — test/webclient.test.ts binds "#sub" out of this shell, the
       project page still writes the project name into it, and every desktop
       width still shows both lines. -->
  <div class="htitle">
    <h1>Agent Usage</h1>
    <div class="sub" id="sub">loading…</div>
  </div>
  <div class="hwindow" id="hwindow"></div>
  <div class="header-right">
    <!-- THE WAY BACK TO THE FRONT PAGE, and it exists only when there is one:
         "renderRoute" writes "route-overview" on the body and the sheet hides
         this pill there. Until it, every subpage had one-step-UP links only
         (".back" goes agent sheet -> session -> project), so the overview was
         two or three Escapes away from a drilled-in agent and a phone, which
         has no Escape at all, had nothing to press.
         THE HOUSE ALONE, AT EVERY WIDTH, and that is a measurement rather than
         a taste: this pill joins a group that already wraps to a second header
         line when it runs out of room, so widening it moves that wrap RIGHT.
         Swept on the running page at 1px resolution, with the discarded
         variants rebuilt as real DOM. The session and pipeline headers are one
         line at every desktop width either way; the PROJECT page, the one that
         still carries the eleven-stop window scale, is the binding case. The
         width at which its header first fits on ONE line: 1303 with no pill at
         all, 1354 with the house alone, 1378 with a bare "H" cap beside it,
         1417 with the word "Home". So the house costs a 40px header line over
         1303-1353 (51px of width) and the word would have cost it over
         1303-1416 (114px) — through 1366 and 1400, which are ordinary laptop
         widths. The name and the shortcut moved into the attributes, where they
         cost no layout at all.
         (No backticks: this file is one template literal.) -->
    <a class="hnav hhome" href="#" aria-label="Home"
       title="Home — back to the overview (press H)"><span
        class="hhome-icon" aria-hidden="true">⌂</span></a>
    <!-- "hpipe" IS A HOOK, NOT A LOOK: the sheet's phone block hides this pill on
         the pipeline route itself, and an attribute selector on the href is a
         worse thing to pin a rule to than a class the way ".hplans" and ".hhome"
         already are. It carries no style of its own. -->
    <a class="hnav hpipe" href="#/pipeline"
       title="The shipping-pipeline ledger: merges, gates, reviews and campaigns">Pipeline</a>
    <!-- THE PLANS PAGE, AND IT IS AN ICON BECAUSE THE HEADER IS MEASURED. The
         sweep quoted above rejected the WORD "Home" for the pill beside it, so
         a second nav WORD here would be the same change made twice. Re-swept at
         1px on this branch, on the project page (still the binding case — it
         carries the eleven-stop window scale), with both discarded variants
         rebuilt as real DOM on the running page. The width at which its header
         first fits on one line: 1354 with this link REMOVED — the same number
         the pill above was measured at, which is the rig agreeing with the
         earlier sweep — 1409 with the glyph, 1427 with the word "Plans". So
         this costs 55px of threshold and the word would have cost 73.
         WHAT THE 55px BUYS AND WHAT IT COSTS, stated rather than buried: the
         project page's header takes a second 40px line between 1354 and 1408,
         which includes 1366. That is the same price the house pill was accepted
         at (51px) in the same shape, and the alternative that would be cheaper
         — folding both nav links into one segmented pill — is a change to a
         shipped control this PR does not otherwise touch. Every other route is
         one line at every desktop width either way.
         "aria-label" so the name survives for a screen reader, and the title
         carries it for a pointer.
         (No backticks: this file is one template literal.) -->
    <!-- AND THE WORD IS HERE FOR THE PHONE, where the glyph's argument reverses.
         On a desktop this pill is ADDED to a header that already fits, so it is
         priced against zero and the icon wins by 18px. At <= 560px it REPLACES
         the Pipeline pill on the ledger, so it is priced against the word it
         displaces: 53px against 67px. See the sheet's phone block. -->
    <a class="hnav hplans" href="#/plans" aria-label="Plans"
       title="Plan overview — one row per plan, its legs and what it landed"><span
        class="hplans-icon" aria-hidden="true">▤</span><span
        class="hplans-word">Plans</span></a>
    <!-- THE WORD IS A SPAN so the phone block can drop it (styles.ts, the
         palette's own "<= 560px" block, beside the ⌘K cap it already hides
         there): at 360px the header's second line is chip + total + Pipeline +
         Search and it overflowed by 17px on the widest window label, which cost
         a whole third line. A magnifier is the one icon a touch screen does not
         need a caption for. "aria-label" so the name survives the cut without
         falling back to "title", which is a hover affordance no phone has. -->
    <button class="search-open" id="searchOpen" type="button"
            aria-label="Search transcripts"
            title="Search transcripts (⌘K, or / anywhere on the page)">
      <span class="search-open-icon" aria-hidden="true">⌕</span><span
        class="search-open-label">Search</span><span class="search-open-kbd">⌘K</span>
    </button>
    <div class="hstats" id="hstats"></div>
    <div class="refresh-dot" id="refreshDot" title="Refreshing…"></div>
  </div>
</header>
<main id="app"><div class="loading">Loading…</div></main>
<script type="module" src="/app.js"></script>
</body>
</html>`;
