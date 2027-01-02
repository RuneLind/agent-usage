// CLI entrypoint:
//
//   bun run src/main.ts ingest [--db <path>] [--config <path> | --no-config]
//                              [--relink] [roots...]
//   bun run src/main.ts report [--db <path>]
//   bun run src/main.ts serve  [--db <path>] [--config <path> | --no-config]
//                              [--port N] [--host H[,H...]] [--interval M]
//                              [roots...]
//   bun run src/main.ts sync   [--config <path>] [--db <path>]
//
// `$CLAUDE_USAGE_CONFIG` overrides the path the default config is read from,
// for every verb that falls back to one (`defaultConfigPath`).
//
// `ingest` scans the given Claude roots (default ~/.claude/projects), the local
// Codex rollout root (default ~/.codex/sessions) and — only where `opencodeDb`
// names one — the local opencode database, and upserts Claude and opencode
// messages plus native Codex session/turn facts into a SQLite DB (default
// data/usage.db). With `--config` it also
// ingests each configured remote Claude tree, attributing rows per host.
// `ingest` and `serve` fall back to the default config (`claude-usage.json`
// beside this repo, or `$CLAUDE_USAGE_CONFIG`) when `--config` is absent;
// `--no-config` is how to run without one on purpose. `--no-config` is honoured
// per verb: `ingest`/`serve`/`report` run configless, `sync` refuses (it has
// nothing to pull or attribute without one), and pairing it with `--config` is
// an error rather than a silent winner.
// `report` prints per-project and per-day totals straight from the DB. `serve`
// starts the web dashboard, running an incremental ingest on startup and every
// --interval minutes so it stays current. `sync` rsync-pulls each configured
// remote's transcripts over Tailscale SSH, then runs a multi-host ingest. Day
// buckets are local-time, to match ccusage.

import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { RootConfig } from "./scan";
import { OPENCODE_PROVIDER } from "./opencode-ingest";
import {
  DEFAULT_PROVIDER,
  MAIN_SESSION_AGENT,
  normalizePathSpelling,
  shortHostname,
  SqliteStore,
  type SqliteStoreOptions,
} from "./store";
import { formatConfirmLine, formatDatingLine, formatHeadFailures, MergeConfirmRefresher } from "./merge-confirm";
import {
  CONFIRM_EXPORT_DEFAULT_OWNERS,
  defaultExportSince,
  exportIsStale,
  exportSlugs,
  formatExportLog,
  exportedMergesByUser,
  indexPrNodeIds,
  indexHeadRefs,
  readRemoteConfirmExports,
  runConfirmExport,
  staleExportLine,
  type RemoteConfirmIndex,
} from "./confirm-export";
import { withDerivedRepoPaths } from "./repo-derive";
import {
  buildPipelineLedger,
  parsePipelineSince,
  parsePipelineUntil,
  renderPipelineMarkdown,
  repoAliasMap,
  repoKeyResolver,
} from "./pipeline-ledger";
import {
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_WEEKLY_GAUGE_PATH,
  DEFAULT_FABLE_RESET_PATH,
  DEFAULT_WEEKLY_RESET_PATH,
  runIngest,
  startServer,
  type IngestCounts,
  type IngestSources,
} from "./server";
import { DEFAULT_SESSION_REGISTRY_DIR } from "./reaper";
import { readBuildInfo, serveCommitLine } from "./buildinfo";
import { registerServe } from "./serve-registry";
import {
  CONFIG_PATH_ENV,
  codexRootDir,
  configKnownRepos,
  defaultConfigPath,
  knownHostsFromConfig,
  opencodeDbPath,
  loadConfig,
  remoteRootDir,
  rootsFromConfig,
  rsyncArgs,
  type SyncConfig,
} from "./config";

const DEFAULT_DB = "data/usage.db";
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_INTERVAL = 5;

const usd = (n: number) => `$${n.toFixed(2)}`;
const num = (n: number) => n.toLocaleString("en-US");

/**
 * Pull `--db <path>`, `--config <path>` and `--no-config` out of argv; the rest
 * are positional args (roots). `--config` with no value means "use the default
 * config path".
 */
export function parseArgs(argv: string[]): {
  db: string;
  /**
   * Whether `--db` was TYPED, as opposed to `db` being the default. `resolveDb`
   * needs the difference: `--db data/usage.db` and no `--db` at all produce the
   * same string, and only one of them is an instruction.
   */
  dbExplicit: boolean;
  config: string | undefined;
  /**
   * `--no-config`: run with NO config at all, even though the default one is on
   * disk. See `configForWrites` — since `ingest`/`serve` fall back to the
   * default config, "configless" needs a spelling of its own, and this is it.
   * The test suite is the reason it exists as a flag rather than an unwritten
   * convention: `test/main.test.ts` drives the CLI over a temp tree, and without
   * this it would exercise the developer's real `claude-usage.json` on a machine
   * that has one and the configless path in CI, which does not.
   */
  noConfig: boolean;
  /**
   * `report --pipeline`: emit the shipping-pipeline ledger INSTEAD of the usage
   * report. A flag rather than a subcommand because `report` has no subcommand
   * layer and adding one for this would change how every existing invocation is
   * spelled.
   */
  pipeline: boolean;
  /** `--since <ISO instant or YYYY-MM-DD>`. Only `--pipeline` reads it. */
  since: string | undefined;
  /** `--until <ISO instant or YYYY-MM-DD>`, the window's exclusive end (round-20 P4). */
  until: string | undefined;
  /**
   * `report --pipeline --no-refresh`: read the confirmations already stored
   * instead of scraping `git log` and WRITING to the database. `report` reads
   * everywhere else, so the write has to be refusable.
   */
  noRefresh: boolean;
  rest: string[];
} {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | undefined;
  let noConfig = false;
  let pipeline = false;
  let since: string | undefined;
  let until: string | undefined;
  let noRefresh = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        db = argv[++i];
        dbExplicit = true;
      }
    } else if (argv[i] === "--config") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        config = next;
        i++;
      } else {
        // A bare `--config` means "the default path", which is what
        // `defaultConfigPath()` resolves — `CLAUDE_USAGE_CONFIG` included.
        config = defaultConfigPath();
      }
    } else if (argv[i] === "--no-config") {
      noConfig = true;
    } else if (argv[i] === "--pipeline") {
      pipeline = true;
    } else if (argv[i] === "--no-refresh") {
      noRefresh = true;
    } else if (argv[i] === "--since") {
      const next = argv[i + 1];
      // A bare `--since` used to be dropped silently and the report then covered
      // the default window while looking like it covered the one that was asked
      // for. An empty value reaches the shared parser, which rejects it.
      since = next && !next.startsWith("--") ? argv[++i] : "";
    } else if (argv[i] === "--until") {
      const next = argv[i + 1];
      until = next && !next.startsWith("--") ? argv[++i] : "";
    } else {
      rest.push(argv[i]!);
    }
  }
  return { db, dbExplicit, config, noConfig, pipeline, since, until, noRefresh, rest };
}

/**
 * Open the DB for a CLI command.
 *
 * `cfg`, when there is one, supplies the three things the store cannot work out
 * for itself and must never guess:
 *
 *   * `pathBase` — the config file's own directory, the base the one-time
 *     path-absolutization migration rewrites relative `source_file`/`cursors`
 *     keys against, and the base the write-time path guard measures new keys
 *     against. Without a config the migration declines rather than inventing a
 *     base (which is what `process.cwd()` was).
 *   * `knownHosts` — every host label the config can legitimately produce, so an
 *     ingest that would write anything else fails loudly instead of silently
 *     relabelling history.
 *   * `host` — the label THIS machine's own rows get. It must come from the same
 *     file as `knownHosts` or the two contradict each other: the store defaults
 *     to `shortHostname()` ("example-mini"), the config's labels are "mini" and
 *     "macpro", and a store built from both would refuse its own first local row.
 *     That is not hypothetical — it is `ingest --config X <root>` and
 *     `serve --config X --root <dir>`, both of which take the positional-root
 *     path where nothing else stamps a host.
 *
 * `roots` is the fourth, and unlike the other three it does NOT come from the
 * config: it is `resolveRoots`' answer, so a positional root the operator typed
 * is as legitimate a place to store a key as a configured one. See
 * `storableRoots` for the union it becomes and `SqliteStoreOptions.roots` for
 * what the store does with it.
 *
 * IT IS REQUIRED, and `null` is the spelling of "this command scans nothing"
 * (`report`, and the two one-shot backfill scripts) — which leaves the
 * containment half of the path guard off. An OPTIONAL parameter is how the
 * guard could be un-wired by deletion: `openStore(dbPath, cfg)` at either write
 * call site compiles, runs, ingests, and silently drops the second half of the
 * guard, and no test in this repo can see the difference (a scanner's keys are
 * under the roots it was given by construction, so nothing a CLI run produces
 * ever trips containment). Required, that same deletion is a type error, which
 * `make test` catches.
 *
 * The histogram line goes to `log`, which defaults to stdout: it is the
 * pre-flight before a migration touches history, and until now the only place it
 * existed was as an instruction in a code comment. `report` passes a stderr sink
 * instead, because its stdout is an artifact (`--pipeline` emits markdown).
 */
export function openStore(
  db: string,
  cfg: SyncConfig | null | undefined,
  roots: Array<string | RootConfig> | null,
  log: (line: string) => void = (line) => console.log(line),
  /**
   * Per-command store options. OPTIONAL and empty by default, unlike `roots`
   * above: nothing here is a guard, so a caller that omits it loses no check —
   * it gets SQLite's own defaults, which is what every command but `serve`
   * wants (see `SqliteStoreOptions.pageCacheKiB`).
   */
  opts: Pick<SqliteStoreOptions, "pageCacheKiB"> = {},
): SqliteStore {
  mkdirSync(dirname(db), { recursive: true });
  return new SqliteStore(db, {
    ...(cfg?.baseDir ? { pathBase: cfg.baseDir } : {}),
    ...(roots ? { roots: storableRoots(cfg, roots) } : {}),
    ...(cfg
      ? {
          knownHosts: knownHostsFromConfig(cfg),
          host: cfg.localHost ?? shortHostname(),
          ...(cfg.repoPaths ? { repoPaths: cfg.repoPaths } : {}),
        }
      : {}),
    onOpenLog: log,
    ...opts,
  });
}

/**
 * The dashboard's SQLite page cache, in KiB — 64 MiB.
 *
 * `serve` alone passes this. It is the one long-lived process in the repo, and
 * its routes fold the same corpus over and over: without it every whole-corpus
 * `GROUP BY` re-reads the same pages off disk through SQLite's own default,
 * which on this build is 2,000 pages of 4,096 bytes — about 8 MB.
 *
 * SIZED AGAINST RSS, not against latency alone. Measured 2026-09-06 on a frozen
 * copy of the deployed database (725 MB, 454,189 Claude rows) with the fold
 * caches already in place, three runs per size, each run a fresh process paying
 * one cold paint and then five warm ones; medians of the same 15-request
 * overview sequence, RSS from `ps -o rss=` after the sequence:
 *
 *   size            RSS after   warm paint   cold paint
 *   default (~8 MB)  115 MB      142 ms       2,988 ms
 *   64 MiB           271 MB      125 ms       2,911 ms
 *   128 MiB          344 MB      124 ms       3,011 ms
 *   256 MiB          446 MB      126 ms       2,575 ms
 *
 * 64 MiB captures 17 of the 18 ms there is to win — everything past it is
 * inside the run-to-run spread — and 256 MiB asks another 175 MB for it, on a
 * host that also runs Prometheus and Grafana. The cold column is printed to be
 * DISREGARDED: it has no monotone trend across the four sizes and is dominated
 * by the OS page cache, so nobody should read a trend into it later.
 */
const SERVE_PAGE_CACHE_KIB = 65_536;

/**
 * Every directory this run may store a path key under: the scan roots, plus the
 * two sources that are NOT roots.
 *
 * Codex is one of them because `codexRootDir(cfg)` is a DEFAULT, not a config
 * field — the live config sets no `codexRoot`, so a union built from `cfg`'s
 * literal keys would refuse all 28 `~/.codex/sessions` cursor keys. The
 * opencode database is the other, and it contributes its DIRECTORY: its rows'
 * `source_file` is the database file itself, so the directory is the smallest
 * root that contains it.
 *
 * EMPTY STRINGS ARE DROPPED. An empty root is not a narrow root, it is the
 * absence of one: the store's containment test asks whether the key starts with
 * `<root>/`, and for `""` that is `/`, which every absolute key on this machine
 * satisfies. One such entry would turn the whole guard into a rubber stamp
 * without failing anything, so it is removed here and refused outright by the
 * store (see `SqliteStoreOptions.roots`) if one ever reaches it another way.
 */
export function storableRoots(
  cfg: SyncConfig | null | undefined,
  roots: Array<string | RootConfig>,
): string[] {
  const dirs = roots.map((r) => (typeof r === "string" ? r : r.dir));
  dirs.push(codexRootDir(cfg));
  const opencode = opencodeDbPath(cfg);
  if (opencode) dirs.push(dirname(opencode));
  return dirs.filter((d) => d !== "");
}

/**
 * Which DB file a command opens: a TYPED `--db` always wins, otherwise the
 * config's (already absolute) `db`, otherwise the cwd-relative default.
 *
 * Preferring the config's path is what makes the deployed job independent of its
 * working directory: the serve LaunchAgent passes an absolute `--config` and no
 * `--db` at all, and relied on `WorkingDirectory` being the repo for
 * `data/usage.db` to mean the right file. Only `sync` already did this; the
 * other three, `serve` — the one that runs unattended — included, did not.
 *
 * `explicit` is why this takes three arguments instead of comparing to
 * `DEFAULT_DB`: `--db data/usage.db` and no `--db` are the same string, and
 * string-comparing them silently ignored an operator who had typed the path out.
 */
export function resolveDb(
  db: string,
  cfg: SyncConfig | null | undefined,
  explicit: boolean,
): string {
  return !explicit && cfg?.db ? cfg.db : db;
}

function requireConfig(path: string): SyncConfig {
  let cfg: SyncConfig | null;
  try {
    cfg = loadConfig(path);
  } catch (e) {
    console.error(`Invalid config ${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  if (!cfg) {
    console.error(`Config not found: ${path}`);
    console.error(
      `Copy claude-usage.example.json to ${defaultConfigPath()} and edit it.`,
    );
    process.exit(1);
  }
  return cfg;
}

/**
 * The config a READ-ONLY command should use when none was named: the default
 * path if it is there, and nothing if it is not.
 *
 * A typed `--config` stays `requireConfig` — a path the operator spelled out and
 * that fails to load is an error. Its ABSENCE is not, because `report` has
 * always worked configless on a machine that has no `claude-usage.json`.
 *
 * What it fixes: `report --pipeline` without `--config` ran with an empty
 * `repoPaths`, so the ledger's repo ALIASES were empty and one real merge
 * recorded under two keys stayed two rows — `gh pr merge 313 --repo
 * acme-org/acme-platform-e2e` in one Bash block and its squash message composed in
 * `/Users/rune/source/work/acme-platform-e2e` in another split acme-platform-e2e#313 into a
 * phantom merged row plus a phantom composed-unconfirmed one. The same run also
 * read `data/usage.db` relative to the cwd rather than the configured database.
 *
 * READ-ONLY IS THE WHOLE CONDITION. An invalid default config here is reported
 * and then ignored, because the worst a wrong `report` can do is print the wrong
 * window at somebody. The write paths cannot afford that — see
 * `configForWrites`, which is this function with the ignore replaced by an exit.
 */
function defaultConfigIfPresent(): SyncConfig | null {
  const path = defaultConfigPath();
  try {
    return loadConfig(path);
  } catch (e) {
    console.error(`Ignoring invalid config ${path}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * `--config X --no-config` is a CONTRADICTION, and it exits rather than picking.
 *
 * Both flags are parsed by both parsers, and `configForWrites` reads `noConfig`
 * first — so the pair used to resolve, silently, to configless: the exact
 * unguarded path (cwd-relative DB, no `pathBase`, no `knownHosts`,
 * `host = shortHostname()`) that the flag the operator ALSO typed was asking to
 * close. A wrapper script that grew a `--no-config` while a plist kept its
 * `--config` would have looked like it was running under the config it names.
 */
function assertConfigFlagsAgree(config: string | undefined, noConfig: boolean): void {
  if (!config || !noConfig) return;
  console.error(
    `--config ${config} and --no-config contradict each other: one names a ` +
      `config to run under, the other says to run with none. Drop whichever ` +
      `one is not meant — resolving it here would silently pick the configless ` +
      `path, which is what --config was asking to avoid.`,
  );
  process.exit(1);
}

/**
 * The config a READ-ONLY command runs under: `--no-config` means none, a typed
 * `--config` must load, and an untyped one falls back to the default path if it
 * is there (see `defaultConfigIfPresent` for why a broken one is only a warning
 * on this side).
 *
 * `report` is the only caller. It honours `--no-config` for the same reason the
 * write paths do — the flag is parsed for every verb, and a verb that parses it
 * and then loads the config anyway is worse than one that rejects it, because
 * the operator's evidence that it was honoured is a report that looks right
 * either way.
 */
function configForReads(
  config: string | undefined,
  noConfig: boolean,
): SyncConfig | null {
  assertConfigFlagsAgree(config, noConfig);
  if (noConfig) return null;
  return config ? requireConfig(config) : defaultConfigIfPresent();
}

/**
 * The config `ingest` and `serve` run under: `--no-config` means none, a typed
 * `--config` is required to load, and an untyped one falls back to the default
 * path — present or not, but never broken.
 *
 * THE FLOOR THIS PR IS NAMED FOR. `ingest` and `serve` used to treat an absent
 * `--config` as "run configless", and a bare `usage ingest` from the repo
 * therefore opened the production database (`data/usage.db` resolves off the
 * cwd) with no `pathBase`, no `knownHosts` and `host = shortHostname()`. Ten
 * rows landed under `example-mini` that way; migration 11 is cleaning them up.
 * The documented bare command was the one mislabelling history, so the default
 * config is now the floor rather than an option.
 *
 * ABSENT IS NOT INVALID, and the distinction is the point. `loadConfig` returns
 * null for a file that is not there and THROWS for one that will not parse or
 * validate. Swallowing the throw into a null — which is what
 * `defaultConfigIfPresent` does, correctly, for `report` — would re-open the
 * exact door this closes: a typo in `claude-usage.json` would drop `serve` back
 * onto the cwd-relative DB with no host guard, unattended, under launchd. So a
 * broken default config exits 1 with the same message a broken `--config` gets.
 *
 * A POSITIONAL ROOT STILL WINS (`serve <root>`, `ingest --db x.db /tree`): only
 * the config's DEFAULTS change here. `pathBase` is not one of those defaults,
 * though — every loaded config carries a `baseDir` — so a RELATIVE positional
 * root, which used to work and store relative keys, is now refused at the first
 * upsert. That is intended: relative keys are what the absolutize-paths
 * migration exists to remove, and `--no-config` is the spelling for anyone who
 * really wants the old behaviour.
 */
function configForWrites(
  config: string | undefined,
  noConfig: boolean,
): SyncConfig | null {
  assertConfigFlagsAgree(config, noConfig);
  if (noConfig) return null;
  if (config) return requireConfig(config);
  // ONE load, and its two failure modes kept apart: null is "no file", the throw
  // is "a file that does not work".
  const path = defaultConfigPath();
  try {
    return loadConfig(path);
  } catch (e) {
    console.error(`Invalid config ${path}: ${(e as Error).message}`);
    console.error(
      `Fix it, pass a working --config, point ${CONFIG_PATH_ENV} at a working ` +
        `one, or pass --no-config to run without one.`,
    );
    process.exit(1);
  }
}

/**
 * Refuse a RELATIVE scan root before anything opens a database.
 *
 * A relative positional root under a config is refused anyway — the store has a
 * `pathBase`, so the first upsert throws (see `assertStorableKey`) — but it
 * threw from inside the scan, which meant an unhandled stack trace, exit 1, and
 * a freshly created, freshly migrated `<db>` plus its `-wal` and `-shm` left on
 * disk for a command that stored nothing. Rejecting at argument-resolution time
 * is the same refusal with none of the debris and a diagnostic instead of a
 * trace.
 *
 * SCOPED TO A CONFIGURED RUN, because that is the only case that is refused
 * downstream: `--no-config` has no `pathBase`, relative keys are what it stores,
 * and `ingest --no-config ./tree` is a documented (if legacy) way to run. Roots
 * that came from a config are already absolute (`absolutizeConfig`), so in
 * practice this only ever sees a positional one.
 */
function assertAbsoluteRoots(
  cfg: SyncConfig | null,
  roots: Array<string | RootConfig>,
): void {
  if (!cfg?.baseDir) return;
  for (const r of roots) {
    const dir = typeof r === "string" ? r : r.dir;
    if (isAbsolute(dir)) continue;
    console.error(
      `refusing to scan the relative root ${JSON.stringify(dir)}: under a ` +
        `config every stored key must be absolute, so this run could not store ` +
        `a single row. A relative root resolves against the process cwd, which ` +
        `is exactly what the absolutize-paths migration exists to remove. Pass ` +
        `it absolute, or pass --no-config to run the old way.`,
    );
    process.exit(1);
  }
}

/**
 * Refuse an EVERYTHING-ROOT — `/`, or a spelling that normalizes to it —
 * before anything opens a database.
 *
 * The store refuses these too (`SqliteStoreOptions.roots`: a root that contains
 * every absolute path turns the containment half into a rubber stamp), but it
 * refuses them from its CONSTRUCTOR, and a constructor throw is the wrong shape
 * for something the CLI can reach: unhandled stack trace, exit 1, and under the
 * serve LaunchAgent a KeepAlive loop — the failure mode this PR exists to
 * remove, re-entering through the guard that was meant to close it. So the same
 * refusal is made here, where it is a one-line diagnostic, and the constructor
 * keeps its own as the last resort for a caller that is not the CLI.
 *
 * MEASURED AGAINST `storableRoots`, not the scan roots: neither way in is a
 * root the operator typed. `dirname` of an `opencodeDb` at the filesystem root
 * is `/`, and the Codex rollout root joins the same set. (`""` is dropped by
 * `storableRoots` itself; it is checked anyway, because a root that only
 * normalizes to nothing would otherwise reach the constructor.)
 */
function assertNarrowRoots(
  cfg: SyncConfig | null,
  roots: Array<string | RootConfig>,
): void {
  for (const dir of storableRoots(cfg, roots)) {
    const norm = normalizePathSpelling(dir);
    if (norm !== "" && norm !== "/") continue;
    console.error(
      `refusing to scan ${JSON.stringify(dir)} as a root: it contains every ` +
        `absolute path on this machine, so the containment half of the path ` +
        `guard would accept anything while still looking enabled — and ` +
        `scanning the whole filesystem is not a thing this tool does. It is a ` +
        `scan root, a config \`opencodeDb\` whose directory is the filesystem ` +
        `root, or a config \`codexRoot\`; name a real directory.`,
    );
    process.exit(1);
  }
}

/**
 * Resolve the roots for ingest/serve: explicit positional roots win (each the
 * store's default local host); otherwise a `--config` gives local + per-host
 * remote roots; otherwise the single-host default (`~/.claude/projects`).
 *
 * Exported for scripts/backfill-search.ts, which resolves the same three cases
 * and must not be a second opinion about them. It pins the host label on the
 * positional case itself (`--root` there REQUIRES `--host`), which is the one
 * thing it needs that this cannot give it: a bare positional root here means
 * "the store's own default label", and for a rsync'd remote tree that label is
 * a lie that first-seen-wins then makes permanent.
 */
export function resolveRoots(
  cfg: SyncConfig | null,
  positional: string[],
): Array<string | RootConfig> {
  if (positional.length) return positional;
  if (cfg) return rootsFromConfig(cfg);
  return [`${homedir()}/.claude/projects`];
}

function describeRoots(roots: Array<string | RootConfig>): string {
  return roots
    .map((r) => (typeof r === "string" ? r : `${r.dir} [${r.host ?? "local"}]`))
    .join(", ");
}

function ingest(argv: string[]): void {
  // --relink: clear every main-transcript cursor first, forcing a full re-read
  // that re-collects agentId -> subagent-type links. The recovery path when an
  // old-code ingest consumed the migration's one-time cursor reset (see
  // SqliteStore.resetNonSubagentCursors).
  const relink = argv.includes("--relink");
  const { db, dbExplicit, config, noConfig, rest } = parseArgs(
    argv.filter((a) => a !== "--relink"),
  );
  // ONE load, so the roots, the host allow-list and the migration base all come
  // from the same file — two loads could not disagree today, but the base is the
  // sort of thing that must be provably the same one.
  const cfg = withDerivedRepoPaths(configForWrites(config, noConfig));
  // Before `openStore`, like the two root guards below it — see
  // `assertOpencodeSource`.
  assertOpencodeSource(cfg);
  const roots = resolveRoots(cfg, rest);

  // `--relink` clears every main-transcript cursor, and the re-read that follows
  // re-runs `host = excluded.host` over all of history. That is the 2026-07-07
  // mechanism with the safety off, so it refuses to run without the host
  // allow-list a config supplies: there is no configless spelling of a recovery
  // path whose whole risk is relabelling.
  if (relink && !cfg) {
    console.error(
      `--relink needs a config: it re-reads every main transcript, and that ` +
        `re-read rewrites messages.host on every row it touches. Without ` +
        `knownHosts nothing would stop it relabelling history (2026-07-07). ` +
        // NOT "fix <default path>" when `--no-config` is what got us here: the
        // operator did not fail to have a config, they said not to use one, and
        // pointing them at a file they deliberately opted out of is advice for a
        // different problem. Same reason the message names the resolved default
        // rather than the compiled-in one — `CLAUDE_USAGE_CONFIG` may have moved it.
        (noConfig
          ? `Drop --no-config and pass --config.`
          : `Pass --config, or fix ${defaultConfigPath()}.`),
    );
    process.exit(1);
  }

  assertAbsoluteRoots(cfg, roots);
  assertNarrowRoots(cfg, roots);
  const dbPath = resolveDb(db, cfg, dbExplicit);
  const store = openStore(dbPath, cfg, roots);
  if (relink) {
    const cleared = store.resetNonSubagentCursors();
    console.log(`--relink: cleared ${num(cleared)} main-transcript cursors`);
  }
  const counts = runIngest(store, ingestSources(cfg, roots));
  const codex = store.codexCounts();
  const claudeTotal = store.countByProvider(DEFAULT_PROVIDER);
  const opencodeTotal = store.countByProvider(OPENCODE_PROVIDER);
  store.close();

  console.log(`Ingested into ${dbPath} (default host: ${store.host})`);
  console.log(`Roots: ${describeRoots(roots)}`);
  console.log(`Codex root: ${codexRootDir(cfg)}`);
  console.log(`Claude message rows: ${num(claudeTotal)} total, ${num(counts.claude)} new`);
  console.log(
    `Codex native rows: ${num(codex.sessions)} sessions, ${num(codex.turns)} turns`,
  );
  console.log(opencodeLine(opencodeSource(cfg), counts, opencodeTotal));
}

/**
 * The `opencode message rows:` summary line, or why there is none.
 *
 * A LINE EVEN WHEN NOTHING RAN. "no database configured" and "the read failed"
 * look identical in silence, and this is the line an operator reads to decide
 * whether the ingest worked.
 */
export function opencodeLine(
  source: { path: string; host: string } | null,
  counts: IngestCounts,
  total: number,
): string {
  const path = source?.path;
  if (!path) return "opencode: no database configured (config.opencodeDb)";
  // `!== null`, not truthiness — the same test `makeIngestLogger` makes. The two
  // readers of this field disagreeing is how an empty reason would have printed
  // a FAILED pass as a caught-up one here while the serve tick called it a skip.
  // (`ingestOpencode` also coerces an empty reason at the throw site; two
  // guards, because the field's contract is "null means the pass ran".)
  if (counts.opencodeSkipped !== null) {
    return `opencode: SKIPPED — ${counts.opencodeSkipped}`;
  }
  // THE HOST TOO, on all three verbs. It is a decision the config makes now
  // rather than a property of this machine (see `opencodeSource`), so the line
  // an operator reads to check the ingest worked has to say which label the rows
  // landed under — otherwise the only way to find out is to query the database.
  const pipeline = counts.opencodePipeline
    ? `, ${num(counts.opencodePipeline)} pipeline rows offered`
    : "";
  return (
    `opencode message rows: ${num(total)} total, ${num(counts.opencode)} new${pipeline} ` +
    `(${path} as host ${source!.host})`
  );
}

/**
 * The host label opencode rows carry: THE MACHINE THIS PROCESS RUNS ON.
 *
 * NOT `cfg.localHost`, which is what this used to be and what the 2026-07-07
 * host-corruption class is about. `localHost` is the label of the machine that
 * SERVES the dashboard, and this repo's deployment splits the two: the config
 * this checkout carries says `localHost: "mini"` while opencode's database (and
 * this process) is on the other machine, so `localHost` filed every opencode row
 * under a host that has never run opencode. It is not even the only accepted
 * label — `knownHosts` is `[localHost, ...remotes[].host]`, so the remote's own
 * label is accepted too, which is the one that is TRUE here.
 *
 * So: resolve this machine's `shortHostname()` through `hostAliases` — the map
 * whose whole job is raw hostname -> dashboard label (`example-laptop` ->
 * `macpro`) — and use that when the store would accept it. The raw hostname is
 * tried next, for a config that names machines by their real names and has no
 * aliases. Only when neither is a configured label does this fall back to
 * `localHost`: a single-machine deployment, where `localHost` IS this machine.
 *
 * Configless (`cfg` absent) there are no labels to honour and no guard to
 * satisfy, so the raw hostname stands.
 *
 * `raw` is a parameter with a default so the RULE can be tested without the
 * machine the test runs on being part of the assertion.
 */
export function opencodeHostLabel(
  cfg: SyncConfig | null | undefined,
  raw: string = shortHostname(),
): string {
  if (!cfg) return raw;
  const known = new Set(knownHostsFromConfig(cfg));
  const alias = cfg.hostAliases?.[raw];
  if (alias && known.has(alias)) return alias;
  if (known.has(raw)) return raw;
  return cfg.localHost ?? raw;
}

/**
 * The opencode database this machine ingests and the host its rows belong to,
 * or null when the key is absent.
 *
 * THE ONE HELPER BOTH INGEST SEAMS TAKE — `ingestSources` (the `ingest`/`sync`
 * verbs) and `runServe`'s `startServer` options (the tick that runs on the
 * dashboard host under launchd). They used to resolve the path and the label
 * separately, from `opencodeDbPath` and `opencodeHostLabel`, which is correct
 * only while the database is the ingesting machine's OWN: `opencodeHostLabel`
 * answers "which of this config's labels names THIS machine", and on the mini
 * that is `mini`. Point the mini at a snapshot pushed from the laptop and every
 * opencode session would be filed under the machine that has never run
 * opencode — the 2026-07-07 shape, in a column no total can show is wrong.
 *
 * So the OBJECT spelling of `opencodeDb` carries the label with the path and
 * this returns them together; the BARE STRING keeps `opencodeHostLabel` exactly
 * as it was, which is what makes the laptop's live config mean today what it
 * meant yesterday.
 *
 * THE OBJECT FORM'S `host` GOES THROUGH `hostAliases` TOO, which is the map
 * whose whole job is raw machine name -> dashboard label. The string form has
 * always done it (`opencodeHostLabel`), and the object form refusing
 * `example-laptop` while the string form accepted it steered an operator toward
 * inventing a second `remotes[]` entry for a machine that already had one.
 *
 * REFUSES AN UNKNOWN LABEL rather than storing under it. `SqliteStore` would
 * refuse the row anyway (`knownHosts` is a write-time assertion), so the choice
 * here is only between failing at config resolution with the label named and
 * failing on the first row with a store error. It THROWS, and every CLI verb
 * turns that into one line and exit 1 before opening anything —
 * `assertOpencodeSource`. TWO REFUSALS, not one, because two different things
 * can be wrong: the label is unknown and no alias touches it, or an alias
 * resolved it onto a TARGET that is unknown. See the throw.
 */
export function opencodeSource(
  cfg: SyncConfig | null | undefined,
): { path: string; host: string } | null {
  const v = cfg?.opencodeDb;
  if (!v) return null;
  if (typeof v === "string") return { path: v, host: opencodeHostLabel(cfg) };
  const known = knownHostsFromConfig(cfg!);
  const aliased = cfg!.hostAliases?.[v.host];
  const host = aliased ?? v.host;
  if (!known.includes(host)) {
    // TWO CHECKS CAN FAIL HERE AND THE MESSAGE SAYS WHICH ONE DID. The single
    // sentence this replaces reported the RAW label, listed that same label
    // among the ones it accepts, and asserted "hostAliases maps it to nothing"
    // — three claims at once, none of them true — whenever the alias existed
    // and its TARGET was the unknown one. Reproduced on `localHost:
    // example-laptop` with `hostAliases: { example-laptop: macpro }` and no
    // remotes, which is one edit away from this machine's own config.
    const labels = `this config's host labels (${known.join(", ")})`;
    throw new Error(
      aliased
        ? `config.opencodeDb.host ${JSON.stringify(v.host)} resolves through ` +
            `hostAliases to ${JSON.stringify(aliased)}, which is not one of ${labels}. ` +
            `Rows would be refused by the store on the first write; add that machine ` +
            `to remotes[], point the hostAliases entry at a label this config knows, ` +
            `or fix the label.`
        : `config.opencodeDb.host ${JSON.stringify(v.host)} is not one of ${labels}, ` +
            `and hostAliases does not map it. Rows would be refused by the store on ` +
            `the first write; add the machine to remotes[], add a hostAliases entry, ` +
            `or fix the label.`,
    );
  }
  return { path: v.path, host };
}

/**
 * Turn a `config.opencodeDb` this process could never store a row from into ONE
 * line and exit 1, BEFORE anything opens a database.
 *
 * WHY THE PLACEMENT IS THE FIX. `opencodeSource` threw from inside the serve
 * options, which the store open already precedes: under the serve LaunchAgent's
 * KeepAlive that is a stack trace every few seconds from a process that has just
 * migrated a schema on its way past — the shape `assertNarrowRoots` already
 * refuses one guard above. A config typo is an operational failure and gets an
 * operational diagnostic.
 *
 * `exit` is a parameter so the RULE can be driven by a test without the test
 * process exiting.
 */
export function assertOpencodeSource(
  cfg: SyncConfig | null | undefined,
  exit: (code: number) => never = process.exit as (code: number) => never,
): void {
  try {
    opencodeSource(cfg);
  } catch (err) {
    console.error((err as Error).message);
    exit(1);
  }
}

/**
 * The derived `repoPaths` as opencode's `repoKeyOf` (`repoKeyResolver`) and
 * its known checkouts (`configKnownRepos`, v35), or nothing.
 */
export function opencodeRepoKeys(cfg: SyncConfig | null): {
  opencodeRepoKeyOf?: (repo: string) => string;
  opencodeKnownRepos?: ReadonlySet<string>;
} {
  const repoKeyOf = repoKeyResolver(cfg?.repoPaths);
  const known = configKnownRepos(cfg);
  return { ...(repoKeyOf ? { opencodeRepoKeyOf: repoKeyOf } : {}), ...(known.size ? { opencodeKnownRepos: known } : {}) };
}

/**
 * The sources one ingest pass reads, built from ONE config — so `ingest`,
 * `sync` and `serve` cannot disagree about what a source is.
 */
function ingestSources(
  cfg: SyncConfig | null,
  roots: Array<string | RootConfig>,
): IngestSources {
  const opencode = opencodeSource(cfg);
  return {
    roots,
    codexSessionsDir: codexRootDir(cfg),
    opencodeDbPath: opencode?.path ?? null,
    opencodeHost: opencode?.host,
    ...opencodeRepoKeys(cfg),
  };
}

/**
 * `report --pipeline --since <date>`: the shipping-pipeline ledger as markdown
 * — the "round-N report starter" five audits produced by hand.
 *
 * IT WRITES, and says so on stderr before it does. `report` is a read-only verb
 * everywhere else, so the one command that scrapes `git log` and upserts
 * `merge_confirm` into the DB announces the database it is about to write and
 * offers `--no-refresh`, which reads the confirmations already stored.
 *
 * The refresh runs FIRST and is FORCED (bypassing the refresher's interval,
 * never its in-flight guard): a one-shot CLI run that printed a stale
 * confirmation set because a dashboard had scraped nine minutes earlier would be
 * reporting merges as unconfirmed for no reason the operator can see. It is also
 * fail-soft — a repo that cannot be resolved or whose `git log` fails is a LINE
 * in the report, not an aborted report.
 */
async function pipelineReport(
  store: SqliteStore,
  cfg: SyncConfig | null,
  dbPath: string,
  configPath: string | null,
  since: string | undefined,
  noRefresh: boolean,
  until?: string,
): Promise<void> {
  const sinceIso = parsePipelineSince(since, Date.now());
  const untilIso = parsePipelineUntil(until, Date.now());
  if (untilIso !== undefined && Date.parse(untilIso) <= Date.parse(sinceIso)) {
    throw new RangeError(`until ${untilIso} is not after since ${sinceIso}`);
  }
  let refresh: { ranAt: string; caveat: string; lines: string[] } | null = null;
  // Read once: the refresh confirms from it, and the ledger reads its merges
  // for `landed-unledgered` rows (R13-3) — with or without `--no-refresh`.
  const exports = remoteExports(cfg);
  if (noRefresh) {
    console.error(`Reading ${dbPath} (no merge_confirm refresh: --no-refresh).`);
  } else {
    console.error(
      `Refreshing merge_confirm in ${dbPath} from local git checkouts (gh for repos with none) ` +
        `(read-only elsewhere; pass --no-refresh to skip the write).`,
    );
    const refresher = new MergeConfirmRefresher();
    const report = await refresher.refresh(
      {
        sink: store,
        // The SAME canonicalization the ledger keys its merges with, so a
        // confirmation is filed under the key a ledger row carries.
        repos: store.pipelineRepoKeys(sinceIso, repoAliasMap(cfg?.repoPaths)),
        repoPaths: cfg?.repoPaths,
        // The `gh` path's inputs (v19): a repo with no checkout here is asked
        // of GitHub about these, and only these.
        repoUrls: cfg?.repoUrls,
        ...(cfg?.formerRepos ? { formerRepos: cfg.formerRepos } : {}),
        unconfirmed: store.pipelineUnconfirmedPrs(sinceIso, repoAliasMap(cfg?.repoPaths)),
        // The head-ref half (migration 18): landed PRs, and the heads stored.
        merged: store.pipelineMergedPrs(sinceIso, repoAliasMap(cfg?.repoPaths)),
        knownHeads: store.answeredHeadAsks(),
        // Stored open heads, re-asked whatever the 90-day lists hold (fix round 1).
        openHeads: store.openHeadAsks(),
        // Git-dated confirmations asked of gh for `mergedAt` (round-20 P4).
        undated: store.undatedMergeConfirms(sinceIso),
        // Its later pages, past rows held or unaskable here (fix round 1 batch 3).
        moreUndated: (after) => store.undatedMergeConfirms(sinceIso, undefined, after),
        // One sibling-fold set for every page (fix round 2 batch 1, finding 2).
        confirmProjects: store.mergeConfirmProjects(),
        sinceIso,
        // The confirm exports pushed into the remote trees, and the
        // owners `gh` may ask — the serve tick's inputs, read the same way.
        remoteExports: exports,
        ...(cfg?.ghConfirmOwners ? { ghOwners: cfg.ghConfirmOwners } : {}),
      },
      true,
    );
    const lines = report.repos.map(formatConfirmLine);
    if (report.heads) {
      lines.push(
        `PR head refs (gh, ghConfirmOwners only): ${report.heads.asked} asked, ` +
          `${report.heads.recorded} recorded, ${report.heads.open ?? 0} open recorded, ` +
          `${report.heads.notMerged ?? 0} answered not merged, ` +
          `${report.heads.deferred} deferred to a later refresh`,
      );
      if (report.heads.failed) lines.push(formatHeadFailures(report.heads));
    }
    // The dating half (round-20 P4), as the serve log prints it.
    if (report.dated) lines.push(formatDatingLine(report.dated));
    for (const err of exports.errors) lines.push(`remote export unreadable: ${err}`);
    const nowMs = Date.parse(report.ranAt);
    for (const e of exports.exports) if (exportIsStale(e, nowMs)) lines.push(staleExportLine(e, nowMs));
    refresh = { ranAt: report.ranAt, caveat: report.caveat, lines };
  }
  const ledger = buildPipelineLedger(
    store.pipelineLedgerInput(sinceIso, {
      repoPaths: cfg?.repoPaths,
      repoUrls: cfg?.repoUrls,
      exportedMerges: exportedMergesByUser(exports),
      headRefs: indexHeadRefs(exports),
      prNodeIds: indexPrNodeIds(exports),
      ...(untilIso ? { untilIso } : {}),
    }),
  );
  console.log(
    renderPipelineMarkdown(ledger, {
      generatedAt: new Date().toISOString(),
      sinceIso,
      ...(untilIso ? { untilIso } : {}),
      configPath,
      dbPath,
      refresh,
    }),
  );
}

/** The confirm exports pushed into this config's remote trees. */
function remoteExports(cfg: SyncConfig | null): RemoteConfirmIndex {
  return readRemoteConfirmExports(
    (cfg?.remotes ?? []).map((r) => ({ host: r.host, dir: remoteRootDir(r) })),
  );
}

/**
 * `confirm-export --out <file> [--since <iso>] [--config <path>]`: on the
 * machine whose `gh` can read an owner's repos, list their merged PRs into a
 * file the transcript push carries to the dashboard host. See
 * `confirm-export.ts`. Opens no database. Exits 1 only when nothing could be
 * written — a single repo's failure is a line, not an exit.
 */
async function confirmExport(argv: string[]): Promise<void> {
  let out: string | undefined;
  let since: string | undefined;
  let config: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if ((a === "--out" || a === "--since" || a === "--config") && (!next || next.startsWith("--"))) {
      throw new Error(`${a} needs a value`);
    }
    if (a === "--out") out = argv[++i];
    else if (a === "--since") since = argv[++i];
    else if (a === "--config") config = argv[++i];
    else throw new Error(`confirm-export: unknown argument ${a}`);
  }
  if (!out) throw new Error("confirm-export: --out <file> is required");
  const nowMs = Date.now();
  const sinceIso = since === undefined ? defaultExportSince(nowMs) : new Date(since).toISOString();
  const cfg = withDerivedRepoPaths(configForReads(config, false));
  const owners = cfg?.confirmExportOwners ?? [...CONFIRM_EXPORT_DEFAULT_OWNERS];
  const slugs = exportSlugs(owners, cfg?.repoPaths, cfg?.repoUrls, cfg?.confirmExportRepos);
  const host = cfg?.localHost ?? shortHostname();
  if (!slugs.length) {
    console.error(
      `confirm-export: no repoPaths/repoUrls repo has an owner in ${JSON.stringify(owners)} and ` +
        `confirmExportRepos is empty; nothing written.`,
    );
    process.exit(1);
  }
  const result = await runConfirmExport({ out, slugs, owners, host, sinceIso, repoPaths: cfg?.repoPaths });
  // One summary line per run (and one per failing repo): a launchd job every
  // 10 minutes into a log nothing rotates.
  for (const line of formatExportLog(result, out, sinceIso, new Date().toISOString())) console.log(line);
  if (!result.written) process.exit(1);
}

async function report(argv: string[]): Promise<void> {
  const { db, dbExplicit, config, noConfig, pipeline, since, until, noRefresh } = parseArgs(argv);
  // A named config is required; an unnamed one falls back to the default path if
  // it exists — see `defaultConfigIfPresent` for the ledger this silently broke.
  // `--no-config` is honoured here too: see `configForReads`.
  const cfg = withDerivedRepoPaths(configForReads(config, noConfig));
  const dbPath = resolveDb(db, cfg, dbExplicit);
  // NO ROOTS: `report` scans nothing, so the containment half of the path guard
  // has nothing to be measured against. STDERR for the store's open line, and
  // that is not tidiness — `report --pipeline`'s stdout is a markdown artifact
  // people paste, and the histogram-at-every-open change put a `[store] …` line
  // at the top of it.
  const store = openStore(dbPath, cfg, null, (line) => console.error(line));
  // The path that was actually LOADED, which is what the report echoes: `config`
  // when one was typed, the resolved default when that is what answered, and
  // null when neither did.
  const configPath = cfg ? (config ?? defaultConfigPath()) : null;

  if (pipeline) {
    try {
      await pipelineReport(store, cfg, dbPath, configPath, since, noRefresh, until);
    } finally {
      store.close();
    }
    return;
  }

  console.log(`Report from ${dbPath}\n`);

  const projects = store.projectTotals();
  console.log("Per-project totals:");
  const pad = Math.min(60, Math.max(...projects.map((p) => p.project.length), 7));
  for (const p of projects) {
    console.log(
      `  ${p.project.padEnd(pad)}  ${usd(p.costUSD).padStart(10)}  ` +
        `${num(p.totalTokens).padStart(14)} tok  ${num(p.messages).padStart(6)} msg`,
    );
  }

  const g = store.grandTotals();
  console.log(
    `\nGrand total: ${usd(g.costUSD)}  ${num(g.totalTokens)} tokens  ` +
      `${num(g.messages)} messages`,
  );

  // Slices per subagent type (plus main-session / unknown buckets) — these sum
  // to the grand total, unlike the built-in insights' overlapping percentages.
  // Skipped when there is nothing beyond the main session (or nothing at all).
  const agents = store.agentTypeTotals();
  if (agents.some((a) => a.agentType !== MAIN_SESSION_AGENT)) {
    console.log("\nPer-agent-type totals:");
    const apad = Math.min(40, Math.max(...agents.map((a) => a.agentType.length)));
    for (const a of agents) {
      const share = g.costUSD > 0 ? ` ${((a.costUSD / g.costUSD) * 100).toFixed(1).padStart(5)}%` : "";
      console.log(
        `  ${a.agentType.padEnd(apad)}  ${usd(a.costUSD).padStart(10)}${share}  ` +
          `${num(a.totalTokens).padStart(14)} tok  ${num(a.messages).padStart(6)} msg`,
      );
    }
  }

  // Skill / MCP slices are OVERLAPPING (a message can carry several tags), so
  // shares can exceed 100% in total and never claim to be a breakdown.
  for (const [kind, title] of [
    ["skill", "Per-skill usage (overlapping slices)"],
    ["mcp", "Per-MCP-server usage (overlapping slices)"],
  ] as const) {
    const tags = store.tagTotals(kind);
    if (!tags.length) continue;
    console.log(`\n${title}:`);
    const tpad = Math.min(40, Math.max(...tags.map((t) => t.name.length)));
    for (const t of tags) {
      const share = g.costUSD > 0 ? ` ${((t.costUSD / g.costUSD) * 100).toFixed(1).padStart(5)}%` : "";
      console.log(
        `  ${t.name.padEnd(tpad)}  ${usd(t.costUSD).padStart(10)}${share}  ` +
          `${num(t.totalTokens).padStart(14)} tok  ${num(t.messages).padStart(6)} msg`,
      );
    }
  }

  const unknown = store.unknownModelTokens();
  if (unknown.size > 0) {
    console.log("\nUnknown-model buckets (unpriced tokens):");
    for (const [model, tokens] of unknown) {
      console.log(`  ${model}  ${num(tokens)} tokens`);
    }
  }

  const days = store.dayTotals();
  console.log("\nPer-day totals (local tz):");
  for (const d of days) {
    console.log(
      `  ${d.date}  ${usd(d.costUSD).padStart(10)}  ${num(d.totalTokens).padStart(14)} tok`,
    );
  }

  store.close();
}

/**
 * How long an all-quiet ingest loop may stay silent before it says so anyway.
 * See `makeIngestLogger`.
 */
export const IDLE_INGEST_LOG_MS = 60 * 60_000;

/**
 * The `serve` ingest tick's logger — QUIET BY DEFAULT.
 *
 * The tick runs about once a minute — the serve plist's `--interval 1`, which
 * is the GAP after a tick returns, so ~1,440 a day is the ceiling a quiet box
 * approaches (a 2.07 s tick makes it 1,392) rather than a count. It used to log
 * unconditionally, so the deployed job wrote ~1,400 lines a day whose
 * overwhelming majority read `ingest: 0 new Claude message rows`; the log this
 * replaces had reached 39,000 lines, in which every line that meant something
 * was buried.
 *
 * So: a tick that ingested nothing prints nothing — EXCEPT once an hour, which
 * is the difference between "the loop is running and there is no work" and "the
 * loop died on Tuesday". That heartbeat line is cheap (24/day) and is the only
 * evidence of liveness a human reading the log has; `/metrics` carries the
 * machine-readable version (`claudeusage_ingest_last_success_timestamp_seconds`).
 *
 * `now` and `log` are injectable so the policy can be tested without sleeping
 * for an hour or capturing stdout.
 */
export function makeIngestLogger(
  total: () => number,
  opts: { now?: () => number; log?: (line: string) => void; idleMs?: number } = {},
): (counts: IngestCounts) => void {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((l: string) => console.log(l));
  const idleMs = opts.idleMs ?? IDLE_INGEST_LOG_MS;
  // Starts at "never logged", so the first tick after a restart always prints —
  // a startup line is exactly when a human is looking.
  let lastLoggedMs: number | null = null;
  // The skip reason the PREVIOUS tick carried, `null` meaning "the pass ran".
  // Starting at null makes the first skip a change, which is what prints it.
  let lastSkipped: string | null = null;
  return (counts: IngestCounts) => {
    const at = now();
    // The QUIET test reads the TOTAL, not the Claude count: a tick that wrote
    // only opencode rows did work, and staying silent about it would be the same
    // "nothing is happening" reading the hourly heartbeat exists to prevent.
    //
    // A skipped opencode pass breaks the silence when the REASON CHANGES, and
    // that qualifier is the whole fix: `opencodeSkipped` is recomputed from a
    // PERSISTENT condition every tick, so "a source was configured and did not
    // run" stays true forever once the path is wrong. Unqualified it printed on
    // every tick — roughly one a minute under the serve plist's `--interval 1`
    // (the gap BETWEEN ticks, so ~1,400 a day rather than exactly 1,440) saying
    // the same sentence, which is the log this logger exists to stop. A change
    // (including back to null, which is the recovery) is news; the same reason
    // an hour later is not, and the hourly heartbeat still carries it.
    const skipChanged = counts.opencodeSkipped !== lastSkipped;
    lastSkipped = counts.opencodeSkipped;
    const notable = counts.claude + counts.opencode !== 0 || skipChanged;
    if (!notable && lastLoggedMs !== null && at - lastLoggedMs < idleMs) return;
    lastLoggedMs = at;
    // PER PROVIDER, because one number could not say which source moved: 5,723
    // opencode rows landing while the Claude push is broken must not read as a
    // healthy Claude ingest.
    // Pipeline OFFERS ride along on a line that prints, but never make one
    // print: the overlap window re-offers them on every tick that reads the
    // database, whether or not they are new.
    const opencode =
      counts.opencodeSkipped !== null
        ? `, opencode SKIPPED (${counts.opencodeSkipped})`
        : (counts.opencodeUnchanged ? ", opencode unchanged" : "") +
          (counts.opencode ? `, ${num(counts.opencode)} new opencode rows` : "") +
          (counts.opencodePipeline
            ? `, ${num(counts.opencodePipeline)} opencode pipeline rows offered`
            : "");
    log(
      `[${new Date(at).toISOString()}] ingest: ${num(counts.claude)} new Claude message rows ` +
        `(${num(total())} total)${opencode}`,
    );
  };
}

/**
 * `serve`'s tick logger, with the running total SCOPED TO CLAUDE.
 *
 * A named function rather than an inline argument because the scope is the
 * whole point and an inline `() => store.count()` is how it was wrong: the line
 * reads "N new Claude message rows (M total)", and `count()` is deliberately
 * all-providers (it is the ingest row counter — see `SqliteStore.count`), so on
 * this machine the M silently became Claude plus opencode. `ingest` and `sync`
 * already print `countByProvider(DEFAULT_PROVIDER)`; the verb that runs
 * unattended was the one printing something else.
 */
export function serveIngestLogger(
  store: SqliteStore,
  opts: Parameters<typeof makeIngestLogger>[1] = {},
): (counts: IngestCounts) => void {
  return makeIngestLogger(() => store.countByProvider(DEFAULT_PROVIDER), opts);
}

/** Parse the serve flags out of argv; leftover positionals are roots. */
export function parseServeArgs(argv: string[]): {
  db: string;
  /** See `parseArgs`. */
  dbExplicit: boolean;
  config: string | undefined;
  port: number;
  /**
   * One bind address, or a comma-separated list of them — passed through
   * verbatim and split by `parseHostList` in `startServer`, which binds one
   * listener per address. `127.0.0.1,100.64.0.10` is the mini's setting: it
   * keeps loopback (the smoke probe, the local browser) and Tailscale (macpro,
   * the phone) while dropping the home LAN, which reached an unauthenticated
   * dashboard holding verbatim prompt text.
   */
  host: string;
  interval: number;
  roots: string[];
  /** `--no-config`: run with no config even when the default one exists. */
  noConfig: boolean;
} {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | undefined;
  let noConfig = false;
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;
  let interval = DEFAULT_INTERVAL;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        db = argv[++i];
        dbExplicit = true;
      }
    } else if (a === "--config") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) config = argv[++i];
      else config = defaultConfigPath();
    } else if (a === "--no-config") noConfig = true;
    else if (a === "--port") port = Number(argv[++i]);
    else if (a === "--host") host = argv[++i] ?? DEFAULT_HOST;
    else if (a === "--interval") interval = Number(argv[++i]);
    else roots.push(a!);
  }
  if (!Number.isFinite(port) || port < 0) port = DEFAULT_PORT;
  if (!Number.isFinite(interval) || interval < 0) interval = DEFAULT_INTERVAL;
  return { db, dbExplicit, config, noConfig, port, host, interval, roots };
}

/**
 * The two process-level things a verb does that a test cannot let it do.
 *
 * Defaulted to the real ones, so every caller but a test is unchanged. `serve`
 * takes them because it is the verb that runs under launchd: its failure modes
 * are a KeepAlive loop and a wrong `opencodeHost`, and both are only provable
 * by driving the verb itself. A source-text grep is not — one reflow escapes it,
 * measured: the headline defect of this PR was reintroduced with `make test`
 * green.
 */
export interface VerbDeps {
  startServer?: typeof startServer;
  exit?: (code: number) => never;
}

export async function serve(argv: string[], deps: VerbDeps = {}): Promise<void> {
  const boot = deps.startServer ?? startServer;
  const exit = deps.exit ?? (process.exit as (code: number) => never);
  // FIRST, before openStore's migrations: the code is loaded now, so a pull
  // during a long migration must not become the reported sha or start time.
  const startedAtMs = Date.now();
  const build = readBuildInfo(dirname(import.meta.dir));
  const { db, dbExplicit, config, noConfig, port, host, interval, roots: rootArgs } =
    parseServeArgs(argv);
  // Loaded before the store: it needs the config's baseDir before it migrates, and
  // the server needs it before it resolves a single stored source_file.
  //
  // `requireConfig`, like every other command — NOT `loadConfig`. A `--config`
  // that fails to load used to yield a null cfg and carry on: no `knownHosts`
  // guard, no `pathBase`, no `sourceBase`, and `resolveDb` falling back to the
  // cwd-relative `data/usage.db`. Under the serve plist (WorkingDirectory = the
  // repo, no `--db`) that IS the live DB, so a typo in the plist's config path
  // would have re-ingested all of history under `shortHostname()` — the
  // 2026-07-07 incident, re-armed and unattended. Exiting 1 with a directed
  // message also ends the stack-trace-per-KeepAlive-restart loop.
  //
  // NO `--config` FALLS BACK TO THE DEFAULT ONE, and that reverses what this
  // comment said through #190 ("the flag's absence is a choice"). It is not a
  // choice anyone was making deliberately: the documented bare invocations are
  // the ones that ran with no `pathBase`, no `knownHosts` and
  // `host = shortHostname()`, and ten rows in the deployed database are the
  // receipt. `--no-config` is now the way to say it on purpose. See
  // `configForWrites` for the absent-vs-invalid split.
  const cfg = withDerivedRepoPaths(configForWrites(config, noConfig));
  // Before `openStore` — see `assertOpencodeSource`. This is the verb whose
  // failure mode the placement is about: a KeepAlive loop under launchd.
  assertOpencodeSource(cfg, exit);
  const roots = resolveRoots(cfg, rootArgs);
  assertAbsoluteRoots(cfg, roots);
  assertNarrowRoots(cfg, roots);
  const dbPath = resolveDb(db, cfg, dbExplicit);
  // Before the store opens (its migrations write too): the registry
  // `backfill-pipeline --rebuild` refuses on. Removed by an exit hook.
  if (dbPath !== ":memory:") {
    const reg = registerServe(dbPath, port);
    if ("refused" in reg) {
      console.error(`serve refused: ${reg.refused} — it would write ${dbPath} while the rebuild deletes and re-walks it`);
      exit(1);
    }
    if ("error" in reg) {
      // Unregistered, it would be invisible to a rebuild of a copy (fix round 1 batch 2).
      console.error(`serve refused: could not write the serve registry pidfile beside ${dbPath} (${reg.error})`);
      exit(1);
    }
  }
  const store = openStore(dbPath, cfg, roots, undefined, {
    pageCacheKiB: SERVE_PAGE_CACHE_KIB,
  });
  const fableWeeklyBudgetUSD = cfg?.fableWeeklyBudgetUSD;
  const opencodeMonthlyBudgetUSD = cfg?.opencodeMonthlyBudgetUSD;
  const opencodeReportedUSD = cfg?.opencodeReportedUSD;
  const fableWeeklyOffsetUSD = cfg?.fableWeeklyOffsetUSD;
  const weeklyWindowStartISO = cfg?.weeklyWindowStartISO;

  const opencodeSourceForServe = opencodeSource(cfg);

  const running = await boot({
    store,
    port,
    host,
    roots,
    intervalMinutes: interval,
    // The base every stored `source_file` resolves against — see
    // `StartServerOptions.sourceBase`. Absent without a config, in which case a
    // relative key renders as an unreadable file rather than a cwd guess.
    ...(cfg?.baseDir ? { sourceBase: cfg.baseDir } : {}),
    fableWeeklyBudgetUSD,
    fableWeeklyOffsetUSD,
    weeklyWindowStartISO,
    opencodeMonthlyBudgetUSD,
    opencodeReportedUSD,
    codexSessionsDir: codexRootDir(cfg),
    // The local opencode database, absent everywhere but the machine that runs
    // opencode (see `SyncConfig.opencodeDb`), and its rows' host label.
    // ONE helper for both — see `opencodeSource`. The serve tick is the ingest
    // that runs on the dashboard host, so this is the seam where a snapshot
    // pushed from another machine would otherwise be filed under the mini.
    opencodeDbPath: opencodeSourceForServe?.path ?? null,
    ...(opencodeSourceForServe ? { opencodeHost: opencodeSourceForServe.host } : {}),
    ...opencodeRepoKeys(cfg),
    // Maps the raw `hostname -s` each live heartbeat carries onto this
    // dashboard's host labels; without it every machine shows up under its own
    // real hostname in the live panel (see `SyncConfig.hostAliases`).
    hostAliases: cfg?.hostAliases,
    // Per-host ttyd bases, so a live row under zmx can offer an attach link
    // (see `SyncConfig.liveAttach`). Absent — no links.
    liveAttach: cfg?.liveAttach,
    // The shipping-pipeline ledger's repo-key aliases (see `SyncConfig.repoPaths`).
    repoPaths: cfg?.repoPaths,
    // ...and the repo-key → `owner/repo` map the plan page's PR links are built
    // from (see `SyncConfig.repoUrls`). Absent, every PR number is unlinked —
    // which is the common case, and never a guessed coordinate.
    repoUrls: cfg?.repoUrls,
    ...(cfg?.formerRepos ? { formerRepos: cfg.formerRepos } : {}),
    // The owners the merge-confirm `gh` path may ask (`SyncConfig.ghConfirmOwners`).
    ...(cfg?.ghConfirmOwners ? { ghConfirmOwners: cfg.ghConfirmOwners } : {}),
    // The mimir plan directory the live strip joins against, and muninn's base
    // URL for its reader link (see `SyncConfig.planDir`/`muninnUrl`). Both
    // absent on a host with no mimir checkout, which turns the strip off rather
    // than guessing a path — `planDir` arrives ABSOLUTE, resolved against the
    // config file's own directory by `absolutizeConfig`.
    planDir: cfg?.planDir,
    // How often the tick runs the plans stage (`SyncConfig.plansEveryNTicks`);
    // absent, the server's default.
    ...(cfg?.plansEveryNTicks !== undefined ? { plansEveryNTicks: cfg.plansEveryNTicks } : {}),
    muninnUrl: cfg?.muninnUrl,
    // Providers the header's switch does not offer on this host (see
    // `SyncConfig.hiddenProviders`). Ingest is not affected.
    hiddenProviders: cfg?.hiddenProviders,
    allowedHosts: cfg?.allowedHosts,
    // Off unless the config asks for it: forwards "needs a human" and "probably
    // finished" to a user command (see `SyncConfig.notifyCommand`).
    notifyCommand: cfg?.notifyCommand,
    calibrationPath: DEFAULT_CALIBRATION_PATH,
    // Records what the seven-day gauge read, per week, forever forward — the
    // one number in this dashboard that a re-ingest cannot recover once its
    // window has rolled (see `weeklygauge.ts`). Passed HERE and not defaulted
    // inside `startServer` so no test constructing a server starts writing to
    // the production record.
    weeklyGaugePath: DEFAULT_WEEKLY_GAUGE_PATH,
    // The prepass memo sidecar sits beside the database it was built for; an
    // in-memory database gets none. To reset it, stop serve before deleting:
    // shutdown writes the in-memory memo back.
    startCwdMemoPath: dbPath === ":memory:" ? null : join(dirname(dbPath), "prepass-memo.json"),
    // ...and where a counter reset declared on the card persists (same rule).
    weeklyResetPath: DEFAULT_WEEKLY_RESET_PATH,
    fableResetPath: DEFAULT_FABLE_RESET_PATH,
    // The PR 7 pid reaper, swept in-process every 60 s: sessions whose claude
    // process is gone (kill -9 and Ctrl-C emit no `SessionEnd` on either host)
    // are tombstoned off the LIVE panel. Passed HERE rather than defaulted
    // inside `startServer`, because the sweep shells out to ps/sysctl/pgrep and
    // reads a directory under $HOME — production behaviour that no unit test
    // constructing a server should inherit. A push-only host runs
    // `scripts/reap-sessions.sh` under launchd instead.
    sessionRegistryDir: DEFAULT_SESSION_REGISTRY_DIR,
    // Read at the top of this verb, once: a later pull without a restart then
    // shows as a sha that differs from HEAD. Not defaulted inside `startServer`
    // so no test server shells out to git.
    build,
    startedAtMs,
    onIngest: serveIngestLogger(store),
  });

  // The RESOLVED path, not the flag: with a config and no `--db` those differ,
  // and the banner naming a file the process never opened is how you spend an
  // afternoon looking at the wrong DB.
  console.log(`Agent Usage dashboard on ${running.url}  (db: ${dbPath})`);
  console.log(serveCommitLine(build));
  // "BETWEEN TICKS", because that is what the number now means: the loop arms
  // the next tick `interval` minutes after the previous one returns, so on a
  // slow box the ticks are further apart than the interval and a reader
  // counting ticks per day off this line would be counting an upper bound.
  console.log(
    `Ingesting ${describeRoots(roots)} every ${interval} min between ticks` +
      (interval === 0 ? " (once, loop disabled)" : " (measured from the end of the previous tick)"),
  );
  console.log(`Ingesting Codex rollouts from ${codexRootDir(cfg)}`);
  // The third source gets a startup line for the same reason the other two do:
  // this is where an operator finds out WHICH sources this process is reading,
  // and "no opencode database configured" is a fact worth being able to read
  // rather than infer from a missing line.
  // ...and the HOST, which is now a decision the config makes rather than a
  // property of this machine: the snapshot ingested here can belong to another
  // one, and the boot line is where an operator sees which label it landed
  // under without querying the database.
  console.log(
    opencodeSourceForServe
      ? `Ingesting opencode usage from ${opencodeSourceForServe.path} as host ${opencodeSourceForServe.host}`
      : "Not ingesting opencode usage (no config.opencodeDb)",
  );

  const shutdown = () => {
    console.log("\nShutting down…");
    running.stop();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * `sync` (docs/cross-machine.md): rsync-pull each configured remote's transcript
 * tree over Tailscale SSH into data/remote/<host>/, then run a multi-host
 * ingest across the local + remote trees. Pulling from the dashboard host means
 * only the source machines need Remote Login/SSH enabled. rsync replaces files via
 * temp+rename, which the scanner's offset-invalidation rule already tolerates.
 */
function sync(argv: string[]): void {
  const { db, dbExplicit, config, noConfig } = parseArgs(argv);
  // `--no-config` is REJECTED here rather than honoured, and rejected rather
  // than ignored. `sync` reads `remotes[]` for its rsync targets and
  // `rootsFromConfig` for what it then ingests: with no config there is nothing
  // to pull and nothing to attribute, so the flag cannot mean anything except a
  // mistake — and the parser accepts it on every verb, so `sync --no-config`
  // used to run a full configured sync while looking like it had opted out.
  if (noConfig) {
    console.error(
      `sync cannot run without a config: its rsync targets are the config's ` +
        `remotes[] and its host attribution is the config's labels. Drop ` +
        `--no-config, or run ingest, which does have a configless mode.`,
    );
    process.exit(1);
  }
  const cfg = withDerivedRepoPaths(requireConfig(config ?? defaultConfigPath()));
  // Before the rsync too, for the same reason the root guard below is: this verb
  // pulls gigabytes before it opens anything, and a config it was never going to
  // accept should cost nothing. See `assertOpencodeSource`.
  assertOpencodeSource(cfg);
  // Before the rsync, not before the store: `sync` pulls gigabytes and THEN
  // opens the database, so a root it was never going to accept should cost
  // nothing. (Its roots are the config's, already absolute — this is the
  // `opencodeDb`/`codexRoot` way in, not a typed one.)
  assertNarrowRoots(cfg, rootsFromConfig(cfg));

  if (!cfg.remotes.length) {
    console.log("No remotes configured — nothing to pull. Running local ingest.");
  }

  for (const remote of cfg.remotes) {
    const dest = remoteRootDir(remote);
    mkdirSync(dest, { recursive: true });
    const args = rsyncArgs(remote, dest);
    console.log(`rsync ${remote.sshTarget} -> ${dest}/  (host: ${remote.host})`);
    const proc = Bun.spawnSync(["rsync", ...args], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!proc.success) {
      console.error(
        `rsync failed for ${remote.host} (exit ${proc.exitCode}); ` +
          `ingesting whatever is already on disk.`,
      );
    }
  }

  // Ingest local + every remote tree into the one DB, attributing per host.
  const roots = rootsFromConfig(cfg);
  const store = openStore(resolveDb(db, cfg, dbExplicit), cfg, roots);
  const counts = runIngest(store, ingestSources(cfg, roots));
  const codex = store.codexCounts();
  const claudeTotal = store.countByProvider(DEFAULT_PROVIDER);
  const opencodeTotal = store.countByProvider(OPENCODE_PROVIDER);
  store.close();

  console.log(`Ingested roots: ${describeRoots(roots)}`);
  console.log(`Ingested Codex root: ${codexRootDir(cfg)}`);
  console.log(`Claude message rows: ${num(claudeTotal)} total, ${num(counts.claude)} new`);
  console.log(
    `Codex native rows: ${num(codex.sessions)} sessions, ${num(codex.turns)} turns`,
  );
  console.log(opencodeLine(opencodeSource(cfg), counts, opencodeTotal));
}

function main(): void {
  const [cmd, ...argv] = process.argv.slice(2);
  switch (cmd) {
    case "ingest":
      return ingest(argv);
    case "report":
      // The rejection is HANDLED, not fired and forgotten: `report --pipeline`
      // is async, and a floating promise turned a rejected `--since` into an
      // unhandled-rejection trace with exit code 0 — a wrong window reported as
      // a successful run.
      report(argv).catch((e: unknown) => {
        console.error(`report failed: ${(e as Error).message}`);
        process.exit(1);
      });
      return;
    case "serve":
      void serve(argv);
      return;
    case "sync":
      return sync(argv);
    case "confirm-export":
      confirmExport(argv).catch((e: unknown) => {
        console.error(`confirm-export failed: ${(e as Error).message}`);
        process.exit(1);
      });
      return;
    default:
      console.error(
        "Usage: bun run src/main.ts <ingest|report|serve|sync|confirm-export> [--db <path>] [options] [roots...]",
      );
      process.exit(1);
  }
}

// Only when RUN, never when imported: the ingest-log policy above is unit-tested
// by importing this module, and a bare `main()` would fire on that import with
// the test runner's argv (printing usage and calling process.exit).
if (import.meta.main) main();
