// One-shot backfill of the two session-provenance tables — `session_files` and
// `session_jira` — from the transcript trees on disk and, where one is
// configured, the opencode database.
//
//   make backup && make backfill-session-files          # the deployed invocation
//   bun run scripts/backfill-session-files.ts --config claude-usage.json --limit 200
//
// `make backup` FIRST, and it is the Makefile target's stated precondition for
// the same reason `backfill-pipeline`'s is: the plain run only upserts into two
// provenance tables and cannot lose usage history, but it is a long write
// against the database the dashboard is serving, and a snapshot from before it
// is the difference between "undo" and "restore from a week ago". `--replace`
// (scripts/replace-session-files.ts) also DELETEs and UPDATEs rows in those two
// tables, which only the backup can undo.
//
// WHY A STANDALONE SCRIPT AND NOT `ingest --backfill`, restated because it is the
// same trap both earlier backfills document: cursors are PER FILE and shared by
// every sink, so on an already-ingested machine every file sits at EOF and these
// two sinks read zero historical bytes forever. Clearing the cursors would
// replay all of history through EVERY sink, host relabelling included, which is
// the 2026-07-07 incident. So this walks the trees itself and TOUCHES NO CURSOR
// — checked rather than intended: `prepareBackfill` (the shared entry point, in
// the search backfill) takes the `snapshotCursors` reading BEFORE the store is
// constructed and hands it back, and `checkCursors` — which IS imported here —
// compares it afterwards. On top of `assertSchemaCurrent`, which refuses a
// database whose pending migrations would delete them.
//
// RESUMABLE BY BEING IDEMPOTENT, rather than by keeping a progress file. Both
// sinks fold per read and the store's conflict rules widen the span and take the
// LARGER count (`SqliteStore.upsertSessionFile`), so re-offering a whole file
// writes what is already there. A run killed halfway is resumed by running it
// again; the second pass costs the walk and writes nothing new. That is what
// `--limit` is safe for, too: bound a first run to N files, look at the numbers,
// then run it unbounded. It bounds the TRANSCRIPT walk; the opencode read is
// whole-database by construction and `--limit` therefore SKIPS it unless
// `--opencode` asks for it.
//
// THE ONE INVERSION FROM THE SEARCH BACKFILL'S PRECEDENT, and it is the whole
// point of the table: that walk drops subagent transcripts at FILE level,
// because subagent chatter must never enter the search corpus. Copied as-is it
// would backfill nothing for the sessions that matter most — a campaign's file
// writes happen inside its implementer's own transcript. So this asks for them
// (`includeSubagents`) and the extractor keeps the `agent_id`.
//
// EXTRACTION IS THE LIVE SCANNER'S OWN — `sessionFilesFromEntry` and
// `jiraKeysFromEntry`, folded through the same `SessionFileAggregate` — and the
// plain run's writes go through the same `SqliteStore` methods the scanner's
// sinks call, so a backfilled row and a live one cannot differ by construction
// rather than by two implementations agreeing. `--replace` extracts through the
// same `touchesFromFile` and inserts through those upserts too, but its deletes
// and in-place UPDATEs are its own statements: no sink ever narrows a row.

import { openStore, opencodeSource } from "../src/main";
import { type RootConfig } from "../src/scan";
import {
  jiraKeysFromEntry,
  SessionFileAggregate,
  sessionFilesFromEntry,
} from "../src/session-files";
import { readOpencodeTouches } from "../src/opencode-ingest";
import { SqliteStore } from "../src/store";
import {
  checkCursors,
  collectFiles,
  prepareBackfill,
  readEntries,
  type PendingFile,
} from "./backfill-search";
import { humanBytes } from "./backup-db";
import {
  applyReplace,
  openDryRun,
  planLines,
  planReplace,
  replayTrees,
  statsLines,
} from "./replace-session-files";

/**
 * Rows buffered before a commit.
 *
 * Batched for both of the reasons the search backfill spells out: an exclusive
 * transaction spanning the whole run would outlast the database's 60 s
 * `busy_timeout` and fail the serve job's own ingest tick, while an autocommit
 * per row turns the run into an fsync per touch. These tables are DENSE
 * (unlike `pipeline_event`), so a row-counted batch is reached often and the
 * progress line can ride on it.
 */
const BATCH_ROWS = 5_000;

/** Files walked between progress lines, for the stretches a batch does not fill. */
const PROGRESS_FILES = 4_000;

export interface SessionFilesBackfillResult {
  files: number;
  /** Files that could not be READ at all — see the search backfill's `unreadable`. */
  filesUnreadable: number;
  /** `session_files` rows offered, after the per-file fold. */
  filesOffered: number;
  /** `session_jira` rows offered, after the per-file fold. */
  jiraOffered: number;
  /**
   * Rows the sink actually CHANGED, by SQLite's `changes()`. A re-run reports
   * close to zero here and that is the resumability claim, measured rather than
   * asserted — see the header.
   */
  filesWritten: number;
  jiraWritten: number;
  /** `session_files` rows the opencode pass offered, or null when it did not run. */
  opencodeFiles: number | null;
  /** `session_jira` rows the opencode pass offered, or null when it did not run. */
  opencodeJira: number | null;
  /**
   * Why the opencode pass was DECLINED before it was attempted — null when it
   * ran, and null when no opencode source is configured at all.
   *
   * A DELIBERATE SKIP, not a failure, and the two are separate fields because
   * they mean opposite things to an operator: this one says the run did exactly
   * what the flags asked for and the exit code stays 0. The only reason today
   * is `--limit` without `--opencode` — see the call site for why a bounded run
   * cannot bound a whole-database read.
   */
  opencodeSkipped: string | null;
  /**
   * Why the opencode pass FAILED after it was attempted — null when it
   * succeeded, and null when it was skipped or not configured.
   *
   * A STRING RATHER THAN A THROW, the identical policy `ingestOpencode` states:
   * the transcript half is already committed by the time this runs, and a
   * secondary source that is closed or absent must not discard it. `run()`
   * still exits non-zero for THIS field (never for `opencodeSkipped`), so the
   * operator re-runs — which is free, because both sinks are idempotent.
   *
   * The reachable case is not hypothetical: a `.backup` snapshot INHERITS the
   * source's journal mode, so a copy taken without the
   * `PRAGMA journal_mode=DELETE` the push job applies
   * (deploy/com.rune.agent-usage-push-opencode.plist) cannot be opened
   * read-only at all.
   */
  opencodeError: string | null;
  seconds: number;
}

/**
 * Everything one transcript file contributes, already folded, plus every entry
 * `sessionId` it carries whether or not that entry yields a row (`--replace`
 * decides which sessions a file belongs to from these).
 */
export function touchesFromFile(f: PendingFile): {
  agg: SessionFileAggregate;
  unreadable: boolean;
  sessionIds: Set<string>;
} {
  const agg = new SessionFileAggregate();
  const sessionIds = new Set<string>();
  const read = readEntries(f);
  if (!read) return { agg, unreadable: true, sessionIds };
  for (const entry of read.entries) {
    const sid = (entry as { sessionId?: unknown })?.sessionId;
    if (typeof sid === "string" && sid) sessionIds.add(sid);
    for (const t of sessionFilesFromEntry(entry, read.ctx)) agg.addFile(t);
    for (const j of jiraKeysFromEntry(entry)) agg.addJira(j);
  }
  return { agg, unreadable: false, sessionIds };
}

/** Walk `roots` and write every file touch and Jira reference into `store`. */
export function backfill(
  store: SqliteStore,
  roots: RootConfig[],
  opts: {
    limit?: number;
    opencode?: { path: string; host: string } | null;
    /** Run the opencode pass even under `--limit`. See the `--opencode` flag. */
    opencodeUnderLimit?: boolean;
    onProgress?: (done: number, total: number, rows: number) => void;
  } = {},
): SessionFilesBackfillResult {
  const started = Date.now();
  const all = collectFiles(roots, { includeSubagents: true });
  const files = opts.limit ? all.slice(0, opts.limit) : all;
  const changes = store.db.query("SELECT changes() AS n");

  const result: SessionFilesBackfillResult = {
    files: files.length,
    filesUnreadable: 0,
    filesOffered: 0,
    jiraOffered: 0,
    filesWritten: 0,
    jiraWritten: 0,
    opencodeFiles: null,
    opencodeJira: null,
    opencodeSkipped: null,
    opencodeError: null,
    seconds: 0,
  };

  let batch: SessionFileAggregate[] = [];
  let batchRows = 0;
  const commit = store.db.transaction((chunk: SessionFileAggregate[]) => {
    for (const agg of chunk) {
      for (const row of agg.fileRows()) {
        store.upsertSessionFile(row);
        result.filesWritten += (changes.get() as { n: number }).n;
      }
      for (const row of agg.jiraRows()) {
        store.upsertSessionJira(row);
        result.jiraWritten += (changes.get() as { n: number }).n;
      }
    }
  });
  const flush = () => {
    if (!batch.length) return;
    commit(batch);
    batch = [];
    batchRows = 0;
  };

  for (const [i, f] of files.entries()) {
    const { agg, unreadable } = touchesFromFile(f);
    if (unreadable) result.filesUnreadable++;
    result.filesOffered += agg.fileRows().length;
    result.jiraOffered += agg.jiraRows().length;
    batch.push(agg);
    batchRows += agg.size;
    if (batchRows >= BATCH_ROWS) {
      flush();
      opts.onProgress?.(i + 1, files.length, result.filesWritten);
    }
    if ((i + 1) % PROGRESS_FILES === 0) {
      flush();
      opts.onProgress?.(i + 1, files.length, result.filesWritten);
    }
  }
  flush();
  opts.onProgress?.(files.length, files.length, result.filesWritten);

  // The opencode half, from byte 0 of its own watermark rather than from the
  // stored one: this is a backfill, and the stored watermark is at EOF on any
  // machine the serve job has been running on.
  //
  // `--limit` BOUNDS THIS TOO, by skipping it. The flag exists so a first run
  // can be watched before the unbounded one, and this pass has no notion of "the
  // first N": it reads the whole `part` table in one go. Measured, a
  // `--limit 300` run took 81% of its rows from here — so the bounded run an
  // operator ran to see what a backfill costs was mostly an unbounded one.
  // `--opencode` asks for it anyway, for the operator who wants exactly that.
  if (opts.opencode && opts.limit && !opts.opencodeUnderLimit) {
    result.opencodeSkipped =
      "--limit bounds the transcript walk only; the opencode read is whole-database. " +
      "Pass --opencode to include it, or drop --limit.";
  } else if (opts.opencode) {
    try {
      const t = readOpencodeTouches(opts.opencode.path, { host: opts.opencode.host });
      const agg = new SessionFileAggregate();
      for (const f of t.files) agg.addFile(f);
      for (const j of t.jira) agg.addJira(j);
      // COUNTED ON THEIR OWN, not added into the file totals. They were both
      // added there AND printed again as a third number that is their sum, so
      // one line reported the same rows twice in two different units.
      result.opencodeFiles = agg.fileRows().length;
      result.opencodeJira = agg.jiraRows().length;
      commit([agg]);
    } catch (err) {
      // See `opencodeError`. The transcript half above is committed already.
      result.opencodeError =
        (err instanceof Error ? err.message : String(err)) || "unknown error";
    }
  }

  result.seconds = (Date.now() - started) / 1000;
  return result;
}

/**
 * This script's own flags — `--limit N`, `--opencode`, `--replace`, `--dry-run`
 * — filtered out before the shared parser, which rejects unknown arguments.
 */
export function parseLimit(argv: string[]): {
  limit: number | undefined;
  opencode: boolean;
  replace: boolean;
  dryRun: boolean;
  rest: string[];
} {
  const rest: string[] = [];
  let limit: number | undefined;
  let opencode = false;
  let replace = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--opencode") {
      opencode = true;
      continue;
    }
    if (a === "--replace") {
      replace = true;
      continue;
    }
    if (a === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (a === "--limit") {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`--limit takes a positive integer (got ${JSON.stringify(raw ?? "")})`);
      }
      limit = n;
      continue;
    }
    if (a.startsWith("--limit=")) {
      const n = Number(a.slice("--limit=".length));
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`--limit takes a positive integer (got ${JSON.stringify(a)})`);
      }
      limit = n;
      continue;
    }
    rest.push(a);
  }
  // A bounded walk sees only part of a session, and opencode rows have no
  // per-session file to re-stat — see scripts/replace-session-files.ts.
  if (replace && limit) {
    throw new Error("--replace refuses --limit: a bounded walk sees only part of a session");
  }
  if (replace && opencode) {
    throw new Error("--replace refuses --opencode: opencode rows are out of its scope");
  }
  // The shared parser accepts `--force`; under --replace it would mean nothing.
  if (replace && rest.includes("--force")) {
    throw new Error("--replace refuses --force: nothing in it is gated by that flag");
  }
  if (dryRun && !replace) throw new Error("--dry-run applies to --replace only");
  return { limit, opencode, replace, dryRun, rest };
}

/**
 * `--replace [--dry-run]`: correct each eligible Claude session's rows to the
 * replay's. The dry run plans through `openDryRun` (read-only, no read-write
 * fallback); the shared `prepareBackfill` before it reads the cursors read-only
 * as well, falling back to read-write (`openForReading`) on a WAL database
 * without its `-shm`/`-wal` sidecars, which creates them and writes no rows.
 * `beforeApply` runs between the plan and the apply, for the lock-time test.
 */
export function runReplace(
  rest: string[],
  dryRun: boolean,
  hooks: { beforeApply?: (store: SqliteStore) => void } = {},
): void {
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(rest);
  // With neither, the default root is unlabelled and the store has no config
  // host, so an inserted row would get this machine's hostname as its `host`.
  if (!args.config && !args.roots.length) {
    throw new Error(
      "--replace needs --config (or --root with --host): an unlabelled root's rows " +
        "get this machine's hostname",
    );
  }
  console.log(`${dryRun ? "Dry run: " : ""}replacing Claude session provenance in ${dbPath} from:`);
  for (const r of roots) {
    console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
  }
  console.log("  (opencode rows are out of scope for --replace and stay as they are)");
  const started = Date.now();
  const replay = replayTrees(roots);
  const replayed = (Date.now() - started) / 1000;
  const elapsed = () => `replay ${replayed.toFixed(1)}s, total ${((Date.now() - started) / 1000).toFixed(1)}s`;

  if (dryRun) {
    const db = openDryRun(dbPath);
    try {
      const plan = planReplace(db, replay);
      for (const line of planLines(plan)) console.log(line);
      console.log(`Dry run: nothing written (${elapsed()})`);
      if (plan.sentinel.length) throw sentinelError(plan.sentinel.length, "a real run writes nothing");
    } finally {
      db.close();
    }
    return;
  }

  const store = openStore(dbPath, cfg, null);
  try {
    let cursorsSaid = false;
    try {
      const plan = planReplace(store.db, replay);
      for (const line of planLines(plan)) console.log(line);
      // ANY refusal stops the run before it writes: a partial replay means a
      // lost file, and the operator looks before anything is corrected.
      if (plan.sentinel.length) {
        console.log(`Nothing written (${elapsed()})`);
        throw sentinelError(plan.sentinel.length, "nothing was written");
      }
      hooks.beforeApply?.(store);
      const res = applyReplace(store, plan);
      console.log(
        `Applied ${res.applied} of ${plan.sessions.length} sessions; skipped under the lock: ` +
          `${res.moved} moved (a file or message changed), ${res.opencode} opencode, ` +
          `${res.sentinel} sentinel`,
      );
      console.log(
        `Rows: planned ${plan.stats.rows}, of sessions skipped under the lock ${res.skippedRows}, ` +
          `applied ${res.appliedRows} (planned - skipped = ${plan.stats.rows - res.skippedRows}; the ` +
          "two differ when the ingest changed a planned session's rows in between, because " +
          "each diff is recomputed under the lock)",
      );
      for (const line of statsLines(res.stats)) console.log(line);
      console.log(`Done (${elapsed()})`);
      const cursors = checkCursors(cursorsBefore, store.db);
      cursorsSaid = true;
      if (!cursors.ok) throw new Error(cursors.line);
      console.log(cursors.line);
      if (res.sentinel) {
        throw sentinelError(res.sentinel, "they were left untouched and the rest applied");
      }
    } catch (e) {
      // The cursor claim matters most when the run died, as in the plain backfill.
      if (!cursorsSaid) console.error(checkCursors(cursorsBefore, store.db).line);
      throw e;
    }
  } finally {
    store.close();
  }
}

function sentinelError(n: number, outcome: string): Error {
  return new Error(
    `${n} session(s) REFUSED by the sentinel: production has read/write rows their ` +
      `replay lacks or shrinks, so the replay is partial; ${outcome}. Stop and look ` +
      "before re-running.",
  );
}

function run(): void {
  // This script's flags are filtered out before the SHARED parser sees them:
  // `parseArgs` lives in the search backfill and rejects unknown arguments, and
  // accepting one there that only this script honours is how a flag comes to be
  // silently ignored by the other two.
  const { limit, opencode: opencodeUnderLimit, replace, dryRun, rest } = parseLimit(
    process.argv.slice(2),
  );
  if (replace) return runReplace(rest, dryRun);
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(rest);

  // NULL ROOTS: the containment half of the path guard stays off for the
  // one-shot backfill scripts, exactly as it does for the other two. They
  // re-read the trees an ingest already stored keys from, are run by hand with a
  // human watching, and `warnForeignCheckoutKeys` still reports a foreign
  // spelling after the fact. Spelled out rather than omitted — `openStore`'s
  // third argument is required so this is a decision somebody made.
  const store = openStore(dbPath, cfg, null);
  try {
    // NO `--force` GATE, unlike the other two backfills, and the difference is
    // in what a re-run does rather than in how careful this script is. The
    // search backfill refuses because rowid ORDER is load-bearing there; the
    // pipeline backfill refuses because a re-walk against the live database is a
    // minute of work somebody should have meant. Here a re-run is the RESUME
    // mechanism (see the header): both sinks are idempotent under replay, so
    // demanding a flag would put one between the operator and the recovery.
    const before = countTargets(store);
    console.log(`Backfilling session provenance into ${dbPath} from:`);
    for (const r of roots) {
      console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
    }
    const opencode = opencodeSource(cfg);
    console.log(
      opencode
        ? `  ${opencode.path} [${opencode.host}] (opencode database)`
        : "  (no opencode database configured)",
    );
    if (limit) {
      console.log(`  --limit ${limit}: the first ${limit} files by mtime only`);
      if (opencode && !opencodeUnderLimit) {
        console.log("  --limit skips the opencode read (whole-database); pass --opencode to run it");
      }
    }
    if (before.files || before.jira) {
      console.log(
        `session_files already has ${before.files} rows and session_jira ${before.jira}. ` +
          "A re-run is the resume mechanism: both sinks widen a span and take the larger " +
          "count, so re-offering a file writes what is already there.",
      );
    }

    let result: SessionFilesBackfillResult;
    try {
      result = backfill(store, roots, {
        ...(limit ? { limit } : {}),
        opencode,
        ...(opencodeUnderLimit ? { opencodeUnderLimit } : {}),
        onProgress: (done, total, rows) => {
          const pct = total ? ((done / total) * 100).toFixed(0) : "100";
          console.log(`  ${done}/${total} files (${pct}%), ${rows} rows written`);
        },
      });
    } catch (e) {
      // The cursor claim is most worth making when the walk DIED — a crash
      // halfway through is exactly the run whose damage nobody would otherwise
      // look for, and the check below is only reached on the success path.
      console.error(checkCursors(cursorsBefore, store.db).line);
      throw e;
    }

    const cursors = checkCursors(cursorsBefore, store.db);
    const after = countTargets(store);
    const bytes =
      (store.db.query("PRAGMA page_count").get() as { page_count: number }).page_count *
      (store.db.query("PRAGMA page_size").get() as { page_size: number }).page_size;

    console.log(
      `Offered ${result.filesOffered} session_files rows and ${result.jiraOffered} ` +
        `session_jira rows from ${result.files} files` +
        (result.opencodeFiles === null
          ? ""
          : ` plus ${result.opencodeFiles} and ${result.opencodeJira} from the opencode database`) +
        ` in ${result.seconds.toFixed(1)}s`,
    );
    console.log(
      `Tables now ${after.files} session_files rows (+${after.files - before.files}) ` +
        `and ${after.jira} session_jira rows (+${after.jira - before.jira})`,
    );
    if (result.opencodeSkipped) console.log(`opencode: SKIPPED — ${result.opencodeSkipped}`);
    if (result.filesUnreadable) {
      console.log(`${result.filesUnreadable} file(s) could not be read and were skipped`);
    }
    console.log(`Database now ${humanBytes(bytes)}`);
    if (!cursors.ok) throw new Error(cursors.line);
    console.log(cursors.line);
    // AFTER the cursor claim, so the transcript half's report is complete
    // whatever happened here, and LOUD, because an operator who reads only the
    // row counts would otherwise believe the opencode sessions were covered.
    if (result.opencodeError) {
      throw new Error(
        `the transcript half is committed, but the opencode database could not be ` +
          `read: ${result.opencodeError}. Re-run this — both sinks are idempotent, ` +
          `so the transcript half costs only the walk.`,
      );
    }
    // `args.force` is accepted by the shared parser and means nothing here; say
    // so rather than letting an operator believe it did something.
    if (args.force) console.log("(--force has no effect on this backfill — a re-run is always safe)");
  } finally {
    store.close();
  }
}

/** Rows already in the two target tables, for the before/after report. */
export function countTargets(store: SqliteStore): { files: number; jira: number } {
  const one = (sql: string) => (store.db.query(sql).get() as { n: number }).n;
  return {
    files: one("SELECT COUNT(*) AS n FROM session_files"),
    jira: one("SELECT COUNT(*) AS n FROM session_jira"),
  };
}

function main(): void {
  try {
    run();
  } catch (e) {
    // One directed line, no stack: every failure here is operational (a wrong
    // path, a schema behind this code, a bad --limit) and a stack trace hides
    // which. Same convention as the other two backfills and scripts/backup-db.ts.
    console.error(`backfill failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
