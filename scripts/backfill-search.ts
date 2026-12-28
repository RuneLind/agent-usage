// One-shot backfill of `message_text` (and, through the schema's triggers, the
// FTS index) from the transcript trees on disk.
//
//   bun run scripts/backfill-search.ts --config claude-usage.json
//   make backfill-search                       # the same thing, with the repo's paths
//
// CONFIG-FIRST, and the examples say so on purpose. `--config` is the only
// invocation that labels each root the way the ingest pipeline labels it; the
// `--root` form below exists for scratch databases and has to be told:
//
//   bun run scripts/backfill-search.ts --db /tmp/scratch.db \
//     --root ~/.claude/projects --host mini
//   bun run scripts/backfill-search.ts --db /tmp/scratch.db \
//     --root data/remote/macpro --host macpro --remote
//
// `--root` REQUIRES `--host`, because a root with no label gets the store's
// default one — this machine's short hostname — and the rows are FIRST-SEEN
// WINS: a bare `--root data/remote/macpro` stamps 241k macpro rows `mini` (as
// measured) and no later run can correct them, because the later run's writes
// are the ones that get ignored. `--remote` goes with it for a rsync'd tree, so
// project roots come from the data-derived heuristic rather than from a `.git`
// check against paths that only exist on the other machine. When `--root` is
// given, a `--config`'s own roots are IGNORED (the config is still read for the
// DB path and the path base).
//
// RUN `make backup` FIRST when pointing this at the live DB. It only ever
// INSERTs into one new table, so it cannot lose usage history — but it is a
// long write against the database the dashboard is serving, and a snapshot from
// before it is the difference between "undo" and "restore from a week ago".
//
// WHY A STANDALONE SCRIPT AND NOT `ingest --backfill`.
//
// Wired normally, the text sink sees nothing historical: `cursors` sits at EOF
// for all ~27k files, so an ordinary ingest reads zero bytes and the corpus
// stays empty forever. The obvious fix — clear the cursors and let the scanner
// re-read — is exactly the shape of the 2026-07-07 host-label incident: it
// would replay 321k rows through EVERY sink (host relabelling included) to
// populate one table. So this walks the trees itself and TOUCHES NO CURSOR,
// which is CHECKED rather than merely intended — see `snapshotCursors`. The
// first-seen-wins insert is what makes that safe to overlap with a live ingest:
// whichever writes an entry first wins and the other's write is a no-op.
//
// WALK ORDER IS LOAD-BEARING: files are visited in ASCENDING MTIME, globally
// across all roots, so `message_text.id` comes out roughly chronological. The
// search UI samples by rowid window, and that only approximates a time window if
// this holds. It is an approximation, not an invariant — a resumed session's
// file carries today's mtime and last month's opening turns — so downstream code
// must treat rowid order as a HINT and read `timestamp` when it needs the truth.
//
// It is also why the script REFUSES to run against a non-empty `message_text`
// without `--force`: rows the live serve job wrote before the backfill got there
// hold the low rowids, and 265k historical rows landing above them is exactly
// the ordering the sampling cannot survive. Deploy code, then run this, then let
// the overlap take care of itself.
//
// Extraction is `messageTextsFromEntry`, the same function the live scanner
// calls — a second definition of "which turns are searchable" living in this
// file is the one thing that would make the backfill and the live corpus
// disagree. What that does NOT promise is that a row is byte-identical
// whichever path wrote it: for a uuid that several files REPLAY, the two walks
// disagree about which file gets there first (this one is mtime-ascending, the
// scanner's is readdir order), and first-seen-wins then keeps a different
// winner. Measured over the full corpus, 2026-08-04: 1.7% of macpro rows come
// out with a different `session_id`, 150 with a different `project`, 1 with
// different text. That is the accepted replay-linking risk, not a
// drift bug — the text of a given uuid is the same text, attributed to a
// different one of the transcripts that carry it.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isSubagentTranscript,
  messageTextsFromEntry,
  parseEntry,
  type MessageTextRecord,
  type ParseContext,
} from "../src/parse";
import { hostStartCwds, knownRepoTest, memoizedStartCwds, projectDirName, walkJsonl, type RootConfig } from "../src/scan";
import { remoteProjectRoot, type IsProjectRoot } from "../src/project";
import { gitProjectRoot } from "../src/projectroot";
import { applyDefaultJiraKeyPrefixes, loadConfig, type SyncConfig } from "../src/config";
import { withDerivedRepoPaths } from "../src/repo-derive";
import { openStore, resolveDb, resolveRoots } from "../src/main";
import { SqliteStore } from "../src/store";
import { Database } from "bun:sqlite";
import { humanBytes } from "./backup-db";
import { absPath, flagValue } from "./argv";

/** Repo root (this file lives in scripts/), so defaults work from any cwd. */
const REPO = dirname(import.meta.dir);
export const DEFAULT_DB = join(REPO, "data", "usage.db");

/**
 * Rows buffered before a commit.
 *
 * Batched rather than one transaction for the whole run: the serve job ingests
 * every minute and the DB's `busy_timeout` is 60s, which comfortably covers a
 * batch and would NOT cover a multi-minute exclusive transaction — that would
 * make the dashboard's own ingest tick fail rather than wait. Batched rather
 * than per-statement for the opposite reason: an autocommit per row turns the
 * backfill into ~1M fsyncs.
 */
const BATCH_ROWS = 20_000;

export interface PendingFile {
  file: string;
  mtimeMs: number;
  host: string | undefined;
  isProjectRoot: IsProjectRoot;
  /** `ParseContext.isKnownRepo` — the scanner's `knownRepoTest`, per root. */
  isKnownRepo?: (path: string) => boolean;
  /** `ParseContext.repoKeyOf` — the root's `repoKeyOf`. */
  repoKeyOf?: (repo: string) => string;
  /** Root dir, for the no-cwd project fallback (`projectDirName`'s job). */
  root: string;
}

/**
 * Throw unless every root is a directory on disk.
 *
 * A missing root is an ERROR here, not a skip. `walkJsonl` swallows ENOENT and
 * live ingest depends on that — a remote root whose rsync has not run yet must
 * not fail the minute's tick — but a one-shot backfill inheriting that
 * tolerance is how `--root data/remote/macpro` launched from a non-repo cwd
 * indexed 0 of 26k macpro files and exited 0, green.
 *
 * Called by `collectFiles` (so no caller can forget it) and again by `main`
 * before the store is opened (so a typo'd root does not leave a freshly created
 * database file behind).
 */
export function assertRootsExist(roots: RootConfig[]): void {
  for (const root of roots) {
    let dir = false;
    try {
      dir = statSync(root.dir).isDirectory();
    } catch {
      dir = false;
    }
    if (!dir) throw new Error(`root is not a directory on disk: ${root.dir}`);
  }
}

/** Options for `collectFiles`. */
export interface CollectOptions {
  /**
   * Include subagent transcripts, which this walk drops by default.
   *
   * OFF for the search corpus and ON for the pipeline backfill
   * (scripts/backfill-pipeline.ts), whose `review_run` rows exist ONLY inside
   * subagent transcripts — the exact inverse of the exclusion below. It is a
   * flag on the shared walk rather than a second walk in that script because
   * everything else here (mtime order, the per-root host label, the remote
   * project-root heuristic) has to be the same on both, and the one copy that
   * drifted would attribute a backfilled row to a different project than a live
   * one.
   */
  includeSubagents?: boolean;
  /** The store's `knownRepoKeys`, as the scanner reads them (`knownRepoTest`). */
  knownRepoKeys?: Iterable<string>;
}

/**
 * Every searchable file under every root, ASCENDING BY MTIME — see the header.
 *
 * Subagent transcripts are dropped here, at file level, by the same predicate
 * the scanner applies (`isSubagentTranscript`), unless the caller asks for them
 * (`includeSubagents`). Remote roots get the data-derived project-root
 * heuristic, resolved by the same cwd pre-pass the scanner runs, so a macpro
 * session lands under the same project either way.
 */
export function collectFiles(roots: RootConfig[], opts: CollectOptions = {}): PendingFile[] {
  assertRootsExist(roots);
  const out: PendingFile[] = [];
  const cwdsOf = memoizedStartCwds();
  for (const root of roots) {
    const isProjectRoot: IsProjectRoot = root.remote
      ? remoteProjectRoot(hostStartCwds(root, roots, cwdsOf))
      : gitProjectRoot;
    const isKnownRepo = knownRepoTest(root, isProjectRoot, opts.knownRepoKeys);
    for (const file of walkJsonl(root.dir)) {
      if (!opts.includeSubagents && isSubagentTranscript(file)) continue;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        continue; // vanished between walk and stat
      }
      out.push({ file, mtimeMs, host: root.host, isProjectRoot, isKnownRepo, ...(root.repoKeyOf ? { repoKeyOf: root.repoKeyOf } : {}), root: root.dir });
    }
  }
  // Ties broken by path so a re-run visits an unchanged tree in the same order.
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : 1));
}

/** One file's parsed entries, with the context every extractor needs beside it. */
export interface FileEntries {
  ctx: ParseContext;
  entries: unknown[];
  /**
   * The file's RAW first line, unparsed and possibly not JSON at all.
   *
   * `entries[0]` is not the same fact: unparseable lines are skipped, so on a
   * file with a corrupt head `entries[0]` is the SECOND line. The live scanner
   * asks the same question of the raw first line (`isReviewerTranscriptHead`),
   * and the two sinks must not be able to disagree about whether a transcript
   * was launched as a reviewer — so the raw line is what both of them read.
   */
  firstLine: string;
}

/**
 * Read one transcript file and parse it, or `null` if it could not be read.
 *
 * Shared with `scripts/backfill-pipeline.ts` for the `ctx`, not for the loop:
 * `project` and `repo` on every backfilled row are derived from this context, so
 * a second construction of it that differed in any field would file a
 * backfilled row under a different project than the live pipeline files the same
 * entry under. Built exactly as `src/scan.ts` builds it — `sourceFile`, the
 * root's project-root predicate, the dash-encoded directory fallback, the root's
 * host.
 *
 * `null` (unreadable) is distinct from an empty entry list on purpose: the
 * pipeline backfill counts those files and says so, because a tree it cannot
 * read otherwise reports a green "backfilled 0 rows".
 *
 * `text` is the file's contents when the caller already read them (a
 * prefilter on the raw text), so the file is not read twice.
 */
export function readEntries(f: PendingFile, text?: string): FileEntries | null {
  if (text === undefined) {
    try {
      text = readFileSync(f.file, "utf8");
    } catch {
      return null; // vanished between the walk and the read, or unreadable
    }
  }
  const ctx: ParseContext = {
    sourceFile: f.file,
    isProjectRoot: f.isProjectRoot,
    isKnownRepo: f.isKnownRepo,
    ...(f.repoKeyOf ? { repoKeyOf: f.repoKeyOf } : {}),
    fallbackProject: projectDirName(f.file, f.root),
    host: f.host,
  };
  const entries: unknown[] = [];
  const lines = text.split("\n");
  for (const line of lines) {
    if (!line) continue;
    const entry = parseEntry(line);
    if (entry) entries.push(entry);
  }
  return { ctx, entries, firstLine: lines[0] ?? "" };
}

/** Every searchable record one transcript file yields. */
export function recordsFromFile(f: PendingFile): MessageTextRecord[] {
  const read = readEntries(f);
  if (!read) return [];
  const out: MessageTextRecord[] = [];
  for (const entry of read.entries) out.push(...messageTextsFromEntry(entry, read.ctx));
  return out;
}

export interface BackfillResult {
  files: number;
  offered: number;
  inserted: number;
  seconds: number;
}

/**
 * Walk `roots` and write every searchable record into `store`.
 *
 * `onProgress` is called per batch so a multi-minute run says something; the
 * function itself is silent, which is what lets the tests call it.
 *
 * `inserted` is counted with SQLite's `changes()` per statement rather than by
 * differencing `COUNT(*)`. Two reasons, and the second is the one that matters:
 * a full count per batch is ~15 scans of a 265k-row table on the real corpus,
 * and — since the serve job keeps ingesting throughout — a difference of counts
 * silently credits this run with rows the LIVE ingest wrote. `changes()` is per
 * statement and excludes rows written by triggers, so the FTS index's own
 * inserts do not inflate it (`Statement.run()`'s `changes` DOES include them:
 * measured 7 for one row, which is why it is not used here).
 */
export function backfill(
  store: SqliteStore,
  roots: RootConfig[],
  onProgress?: (done: number, total: number, inserted: number) => void,
): BackfillResult {
  const started = Date.now();
  const files = collectFiles(roots);
  const changes = store.db.query("SELECT changes() AS n");

  let batch: MessageTextRecord[] = [];
  let offered = 0;
  let inserted = 0;
  const commit = store.db.transaction((rows: MessageTextRecord[]) => {
    for (const r of rows) {
      store.upsertText(r);
      inserted += (changes.get() as { n: number }).n;
    }
  });
  const flush = () => {
    if (!batch.length) return;
    commit(batch);
    batch = [];
  };

  for (const [i, f] of files.entries()) {
    const recs = recordsFromFile(f);
    offered += recs.length;
    batch.push(...recs);
    if (batch.length >= BATCH_ROWS) {
      flush();
      onProgress?.(i + 1, files.length, inserted);
    }
  }
  flush();
  // The last flush is usually a partial batch, so without this the final line
  // reads N-of-M with the run already over.
  onProgress?.(files.length, files.length, inserted);

  return { files: files.length, offered, inserted, seconds: (Date.now() - started) / 1000 };
}

function countText(store: SqliteStore): number {
  return (store.db.query("SELECT COUNT(*) AS n FROM message_text").get() as { n: number }).n;
}

/**
 * The `cursors` table as it stood at a moment: which columns it had, and each
 * row serialized over exactly those.
 *
 * Column-agnostic on purpose, and not for tidiness. The columns are not a
 * constant — the tag-attribution migration ADDs `open_skills` — and the DB most
 * in need of this check is precisely the version-behind one that lacks it: a
 * hardcoded column list turned the guard into `no such column: open_skills` on
 * the real 2026-07-07 backup, which is a guard that fails to run on its own
 * worked example.
 */
export interface CursorSnapshot {
  columns: string[];
  /** cursors.file -> its columns serialized in `columns` order. */
  rows: Map<string, string>;
  /**
   * `PRAGMA user_version` as it stood BEFORE the store was opened — read on the
   * same connection, because it is the same question: what is this database
   * about to have done to it. See `assertSchemaCurrent`.
   */
  userVersion: number;
}

/**
 * Read-only first, then read-write on failure. A `readonly: true` connection
 * cannot create the `-shm` file that a WAL-headered database wants, so it fails
 * outright on any copy taken without its sidecars (`cp usage.db /tmp/x.db`) —
 * the same trap documented at length in scripts/backup-db.ts. Read-only is the
 * belt here, not the guarantee: the callers issue only SELECTs. Bun opens
 * lazily, so the failure shows at the first statement: hence the probe. The
 * fallback never creates a missing file.
 */
export function openForReading(dbPath: string): Database {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.query("SELECT 1 FROM sqlite_master").get();
    return db;
  } catch {
    db?.close();
    return new Database(dbPath, { readwrite: true });
  }
}

/**
 * The `cursors` table as it stands BEFORE this script opens the DB for writing,
 * read through a separate connection that migrates nothing.
 *
 * THE ORDER MATTERS MORE THAN THE CHECK. `new SqliteStore(...)` runs `migrate()`
 * in its constructor, and two of those migrations `DELETE FROM cursors` on a
 * version-behind database — verified against the real 2026-07-07 backup, where
 * one plain open drops all 22,155 rows. A baseline taken after the store was
 * opened reads 0 before and 0 after, prints "untouched, as required", and has
 * just described the incident as a clean run.
 *
 * ...and the ROWS, not a count. A count-only comparison FAILED a correct run:
 * the serve job ingested a new file mid-backfill, `cursors` grew by one row, and
 * the script exited 1 on a database it had not touched. Rows ADDED by the
 * concurrent live ingest are fine and are only reported; what must not happen is
 * a snapshotted row disappearing or changing.
 */
export function snapshotCursors(dbPath: string): CursorSnapshot {
  const empty: CursorSnapshot = { columns: [], rows: new Map(), userVersion: 0 };
  if (!existsSync(dbPath)) return empty; // a DB this run is about to create
  const db = openForReading(dbPath);
  try {
    const userVersion = (db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    const columns = (db.query("PRAGMA table_info(cursors)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    // No table at all: a fresh or pre-schema DB the store is about to create.
    if (!columns.length) return { ...empty, userVersion };
    return { columns, rows: readCursors(db, columns), userVersion };
  } finally {
    db.close();
  }
}

/**
 * Refuse a database that is BEHIND this code's migrations, before it is opened.
 *
 * The cursor guard below is a detector, not a preventer: `new SqliteStore(...)`
 * migrates in its constructor, two of those migrations wipe `cursors` outright,
 * and the guard can only report that afterwards — on the real corpus, a minute
 * of writes after the damage. The version is knowable in the same read that
 * takes the snapshot, so a version-behind DB is refused up front instead.
 *
 * Deliberately NOT a migration: raising a database's schema is `serve`/`ingest`'s
 * job, deliberately, with the store's own host histogram printed first. A
 * backfill script silently doing it as a side effect of an unrelated one-shot is
 * the shape this repo has an incident about.
 *
 * Only for a database that already HAS the schema — a fresh file (no `cursors`
 * table) has nothing to lose and is exactly what a scratch run creates.
 */
export function assertSchemaCurrent(snap: CursorSnapshot, dbPath: string): void {
  const expected = SqliteStore.latestVersion();
  if (!snap.columns.length || snap.userVersion >= expected) return;
  throw new Error(
    `${dbPath} is at schema user_version ${snap.userVersion}, behind this ` +
      `code's ${expected}. Opening it here would run the pending migrations, ` +
      `two of which WIPE the cursors table — all ${snap.rows.size} cursor ` +
      `row${snap.rows.size === 1 ? "" : "s"} of it — and the next ingest would ` +
      `then replay every transcript through every sink. Bring the database up ` +
      `to date with the deployed job first (\`make restart\`, or one \`ingest\` ` +
      `run), then re-run this.`,
  );
}

/**
 * The cursor claim, checked and turned into the ONE line that says it.
 *
 * Never throws — the callers differ on what a failure means (the success path
 * turns `!ok` into a fatal error, the failure path only reports it beside the
 * error that already happened), and a guard that throws cannot be used from a
 * `catch`.
 */
export function checkCursors(
  before: CursorSnapshot,
  db: Database,
  openSkillsReset: ReadonlyMap<string, string | null> = new Map(),
): { ok: boolean; line: string } {
  const verdict = verifyCursors(withOpenSkills(before, openSkillsReset), db);
  if (verdict.missing.length || verdict.changed.length) {
    return {
      ok: false,
      line:
        `CURSORS WERE MODIFIED — ${verdict.missing.length} of ` +
        `${before.rows.size} snapshotted rows are gone and ` +
        `${verdict.changed.length} changed. This script must never touch them; ` +
        `the next ingest will now RE-READ those transcripts through every ` +
        `sink. First few: ${[...verdict.missing, ...verdict.changed].slice(0, 3).join(", ")}`,
    };
  }
  const added = verdict.added ? ` (+${verdict.added} added by the live ingest meanwhile)` : "";
  // Forward-only offsets are the live serve job, not this script — named in the
  // line so the run is still fully accounted for, but not a failure. See
  // `verifyCursors`.
  const moved = verdict.advanced.length
    ? `; ${verdict.advanced.length} advanced by concurrent ingest (benign): ` +
      verdict.advanced.slice(0, 3).join(", ")
    : "";
  // A reset row reads as unchanged through `withOpenSkills`, so it is taken out
  // of `held` here: "N of N unchanged; 1 reset" contradicted itself.
  const advanced = new Set(verdict.advanced);
  const resetHeld = [...openSkillsReset.keys()].filter((f) => before.rows.has(f) && !advanced.has(f)).length;
  const reset = openSkillsReset.size ? `; ${openSkillsReset.size} open_skills reset by this run (allowed)` : "";
  const held = before.rows.size - verdict.advanced.length - resetHeld;
  // "all 0 snapshotted rows unchanged, as required" was the line a run against a
  // FRESH or mistyped `--db` printed, which reads as a verified claim and is in
  // fact the guard having nothing to compare. And "0 of 1 ... unchanged, as
  // required" was the line an entirely correct run printed when the live ingest
  // advanced its only cursor: the numbers were right and the grammar claimed
  // the opposite of what they said.
  return {
    ok: true,
    line: !before.rows.size
      ? `Cursors: none to verify — this database had no cursor rows before the run${added}`
      : held
        ? `Cursors: ${held} of ${before.rows.size} snapshotted rows unchanged, as required${added}${moved}${reset}`
        : `Cursors: none of the ${before.rows.size} snapshotted rows was ${resetHeld ? "otherwise " : ""}modified${added}${moved}${reset}`,
  };
}

/**
 * The snapshot with `open_skills` replaced for the files a script reset on
 * purpose (`scripts/rederive-api-request.ts`), so exactly that column change on
 * exactly those files reads as unchanged and any other change still counts.
 */
function withOpenSkills(before: CursorSnapshot, reset: ReadonlyMap<string, string | null>): CursorSnapshot {
  const at = before.columns.indexOf("open_skills");
  if (!reset.size || at < 0) return before;
  const rows = new Map(before.rows);
  for (const [file, value] of reset) {
    const was = rows.get(file);
    if (was === undefined) continue;
    const cols = JSON.parse(was) as unknown[];
    cols[at] = value;
    rows.set(file, JSON.stringify(cols));
  }
  return { ...before, rows };
}

/** `file` -> the row's `columns` serialized, for whole-row comparison. */
function readCursors(db: Database, columns: string[]): Map<string, string> {
  const rows = new Map<string, string>();
  const select = columns.map((c) => `"${c}"`).join(", ");
  for (const r of db.query(`SELECT ${select} FROM cursors`).all() as Record<string, unknown>[]) {
    rows.set(String(r.file), JSON.stringify(columns.map((c) => r[c] ?? null)));
  }
  return rows;
}

export interface CursorVerdict {
  /** Snapshotted rows that are gone — the 2026-07-07 shape. */
  missing: string[];
  /** Snapshotted rows whose columns moved BACKWARDS or sideways. Fatal. */
  changed: string[];
  /**
   * Snapshotted rows whose `offset` only went UP, for a file still on disk —
   * the live serve job ingesting more of a transcript while this ran. Benign;
   * reported, never fatal. See `verifyCursors`.
   */
  advanced: string[];
  /** Rows that appeared during the run. Expected: the live ingest kept going. */
  added: number;
}

/**
 * Compare `before` against the cursors table as it stands now, over the columns
 * the snapshot was taken with — a migration that ADDs a column is not a change
 * to the data that was there, and this script's whole claim is about the data.
 *
 * ADVANCED vs CHANGED, and why the distinction had to be made. The claim these
 * scripts make is "I did not touch your cursors", and the thing that would make
 * it false is a cursor moving BACKWARDS or disappearing — that is what causes a
 * re-read of a transcript through every sink. A cursor moving FORWARD is the
 * opposite: it is the serve job doing its job on a file that is still being
 * written, and it happened on 3 live-session transcripts in a real backfill run,
 * which the guard then called "CURSORS WERE MODIFIED" and exited 1 on a run that
 * had been correct. So a row whose `offset` strictly increased, for a file that
 * still exists, is reported as concurrent ingest and does not fail the run.
 *
 * The narrowness is the point. Only `offset` may move, only upward, the file
 * must still be there, and the file must not have SHRUNK; a row whose
 * `size`/`mtime_ms` moved without the offset moving, or whose file is gone,
 * stays FATAL. `existsSync` is checked because a forward offset on a file that
 * no longer exists is not an ingest — it is a snapshot of something this script
 * can no longer reason about.
 *
 * The size conditions are what keep a TRUNCATE-AND-REWRITE out: probed with a
 * cursor whose offset went up while `size` fell from 5000 to 10, the guard
 * called it benign concurrent ingest. That is the one shape that looks like an
 * advance and is a data loss — the file was replaced, and the rows the old
 * offset accounted for describe bytes that are gone.
 */
export function verifyCursors(before: CursorSnapshot, db: Database): CursorVerdict {
  if (!before.columns.length) return { missing: [], changed: [], advanced: [], added: 0 };
  const now = readCursors(db, before.columns);
  const offsetAt = before.columns.indexOf("offset");
  const sizeAt = before.columns.indexOf("size");
  const missing: string[] = [];
  const changed: string[] = [];
  const advanced: string[] = [];
  for (const [file, was] of before.rows) {
    const is = now.get(file);
    if (is === undefined) {
      missing.push(file);
      continue;
    }
    if (is === was) continue;
    if (onlyOffsetAdvanced(was, is, offsetAt, sizeAt) && existsSync(file)) advanced.push(file);
    else changed.push(file);
  }
  return {
    missing,
    changed,
    advanced,
    added: now.size - (before.rows.size - missing.length),
  };
}

/**
 * Whether the only difference between two serialized cursor rows is an `offset`
 * that went UP.
 *
 * The other columns are allowed to move WITH it — a file that grew has a new
 * `size` and `mtime_ms`, and a scan that ended mid-skill-span has new
 * `open_skills` — but the offset is what must have advanced for any of that to
 * be an ingest rather than a rewrite. Parsed off the same JSON the snapshot
 * stores, so this cannot drift from `readCursors`' serialization.
 *
 * `size` is checked too, and it is not decoration: a truncate-and-rewrite can
 * raise the offset while the file shrinks (probed: offset up, size 5000 -> 10),
 * and that is a rewrite wearing an advance's clothes. So the file must not have
 * shrunk, and the offset must still be inside it.
 */
function onlyOffsetAdvanced(
  was: string,
  is: string,
  offsetAt: number,
  sizeAt: number,
): boolean {
  if (offsetAt < 0) return false;
  let a: unknown[];
  let b: unknown[];
  try {
    a = JSON.parse(was) as unknown[];
    b = JSON.parse(is) as unknown[];
  } catch {
    return false;
  }
  const from = a[offsetAt];
  const to = b[offsetAt];
  if (typeof from !== "number" || typeof to !== "number" || to <= from) return false;
  if (sizeAt < 0) return true;
  const sizeWas = a[sizeAt];
  const sizeIs = b[sizeAt];
  if (typeof sizeWas !== "number" || typeof sizeIs !== "number") return true;
  return sizeIs >= sizeWas && to <= sizeIs;
}

/** The argv both backfills take — they share this parser, see `parseArgs`. */
export interface BackfillArgs {
  db: string;
  dbExplicit: boolean;
  config: string | null;
  roots: string[];
  /** Host label for `--root` trees. Required with `--root`, rejected without. */
  host: string | null;
  /** `--remote`: a rsync'd copy of another machine's tree. `--root` only. */
  remote: boolean;
  /**
   * `--force`: run even though the script's target table already has rows —
   * `message_text` here, `pipeline_event`/`review_run` in the pipeline backfill.
   * Each script's refusal message says what its own non-empty table means.
   */
  force: boolean;
}

/**
 * Parse `--db` / `--config` / `--root` (repeatable) / `--host` / `--remote` /
 * `--force`. A missing flag value is a usage error — see scripts/argv.ts.
 *
 * The `--root`/`--host` pairing is enforced HERE rather than in `main` so it is
 * a testable rule and not a startup message: it is the difference between a
 * correct corpus and 241k permanently mislabelled rows.
 */
export function parseArgs(argv: string[]): BackfillArgs {
  let db = DEFAULT_DB;
  let dbExplicit = false;
  let config: string | null = null;
  let host: string | null = null;
  let remote = false;
  let force = false;
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") {
      db = flagValue("--db", argv[++i]);
      dbExplicit = true;
    } else if (argv[i] === "--config") config = flagValue("--config", argv[++i]);
    else if (argv[i] === "--root") roots.push(flagValue("--root", argv[++i]));
    else if (argv[i] === "--host") host = flagValue("--host", argv[++i]);
    else if (argv[i] === "--remote") remote = true;
    else if (argv[i] === "--force") force = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (roots.length && !host) {
    throw new Error(
      "--root needs --host <label>: an unlabelled root is stamped with this " +
        "machine's hostname, and first-seen-wins makes that permanent",
    );
  }
  if (!roots.length && (host || remote)) {
    throw new Error("--host/--remote only apply to --root (config roots carry their own)");
  }
  return {
    db: absPath(db),
    dbExplicit,
    config: config ? absPath(config) : null,
    roots: roots.map(absPath),
    host,
    remote,
    force,
  };
}

/** Everything a backfill needs settled before it may open the database. */
export interface PreparedBackfill {
  args: BackfillArgs;
  cfg: SyncConfig | null;
  dbPath: string;
  roots: RootConfig[];
  cursorsBefore: CursorSnapshot;
}

/**
 * The prologue both backfill scripts run, in the ONE order that is correct.
 *
 * Shared as a function rather than as two copies because the order is the whole
 * safety argument and it is not visible from any one line: the cursor snapshot
 * and the version check must happen BEFORE `openStore` (whose constructor
 * migrates, and three migrations `DELETE FROM cursors`), and `assertRootsExist`
 * must happen before it too, so a typo'd root does not leave a freshly created
 * database file behind. A second copy that reordered any of that would still
 * pass its own cursor guard — reading 0 before and 0 after and calling the
 * 2026-07-07 incident a clean run.
 */
export function prepareBackfill(argv: string[]): PreparedBackfill {
  const args = parseArgs(argv);
  const loaded = args.config ? loadConfig(args.config) : null;
  if (args.config && !loaded) throw new Error(`config not found: ${args.config}`);
  // Without --config the roots and db come from the flags (or code defaults),
  // but the Jira prefix list must still be the configured one, or a
  // `--replace` drops real keys.
  if (!args.config) applyDefaultJiraKeyPrefixes();
  // The derived repo keys, as `ingest` reads them (#247 fix round 1): the
  // roots' `knownRepos` come from `repoPaths`, so a `--force --rebuild` with
  // the configured map alone re-keyed history the live scanner keys right.
  const cfg = withDerivedRepoPaths(loaded);
  const dbPath = resolveDb(args.db, cfg, args.dbExplicit);

  // BEFORE the store is constructed — see `snapshotCursors`.
  const cursorsBefore = snapshotCursors(dbPath);
  assertSchemaCurrent(cursorsBefore, dbPath);

  // `resolveRoots` is the CLI's own three-case resolution (positional roots,
  // else config roots, else the local default); the label is pinned on here,
  // where `--root` has already been made to carry one.
  const roots: RootConfig[] = resolveRoots(cfg, args.roots).map((r) =>
    typeof r === "string"
      ? { dir: r, ...(args.host ? { host: args.host } : {}), ...(args.remote ? { remote: true } : {}) }
      : r,
  );
  // Before the store, so a typo'd root does not leave a new DB file behind.
  assertRootsExist(roots);

  return { args, cfg, dbPath, roots, cursorsBefore };
}

function run(): void {
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(process.argv.slice(2));

  // NULL ROOTS: the containment half of the path guard stays off for the two
  // one-shot backfill scripts. They re-read the same trees an ingest already
  // stored keys from, are run by hand with a human watching, and
  // `warnForeignCheckoutKeys` still reports a foreign spelling after the fact.
  // Spelled out rather than omitted — `openStore`'s third argument is required
  // exactly so this is a decision somebody made.
  const store = openStore(dbPath, cfg, null);
  try {
    const already = countText(store);
    if (already && !args.force) {
      throw new Error(
        `message_text already has ${already} rows. This script writes ids in ` +
          `mtime order so they come out roughly chronological, and rows already ` +
          `written by the live ingest hold the LOW ids — backfilling above them ` +
          `breaks the rowid-window sampling the search UI depends on. Run it ` +
          `right after deploying the code, or pass --force if you know this DB ` +
          `does not need that ordering.`,
      );
    }

    console.log(`Backfilling ${dbPath} from:`);
    for (const r of roots) {
      console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
    }

    let result: BackfillResult;
    try {
      result = backfill(store, roots, (done, total, inserted) => {
        const pct = ((done / total) * 100).toFixed(0);
        console.log(`  ${done}/${total} files (${pct}%), ${inserted} rows`);
      });
    } catch (e) {
      // The cursor claim is most worth making when the walk DIED — a crash
      // halfway through is exactly the run whose damage nobody would otherwise
      // look for, and the check below is only reached on the success path.
      console.error(checkCursors(cursorsBefore, store.db).line);
      throw e;
    }

    const cursors = checkCursors(cursorsBefore, store.db);
    const bytes =
      (store.db.query("PRAGMA page_count").get() as { page_count: number }).page_count *
      (store.db.query("PRAGMA page_size").get() as { page_size: number }).page_size;

    console.log(
      `Backfilled ${result.inserted} rows (${result.offered} offered, ` +
        `${result.offered - result.inserted} already present) from ${result.files} files ` +
        `in ${result.seconds.toFixed(1)}s`,
    );
    console.log(`Database now ${humanBytes(bytes)}`);
    if (!cursors.ok) throw new Error(cursors.line);
    console.log(cursors.line);
  } finally {
    store.close();
  }
}

function main(): void {
  try {
    run();
  } catch (e) {
    // One directed line, no stack: every failure here is operational (wrong
    // path, missing --host, a DB that already has rows) and a stack trace hides
    // which. Same convention as scripts/backup-db.ts.
    console.error(`backfill failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) main();
