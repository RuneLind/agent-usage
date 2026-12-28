// Take a consistent, dated snapshot of the usage DB.
//
//   bun run scripts/backup-db.ts [--db data/usage.db] [--out data/backups] [--keep 3]
//   make backup                        # the same thing, with the repo's paths
//
// WHY `VACUUM INTO` AND NOT `cp`. The database runs in WAL mode with a live
// writer (the `serve` job ingests every minute), so copying `usage.db` alone
// captures a file whose newest committed transactions are still in
// `usage.db-wal` — a "backup" that silently loses the last few minutes, or is
// outright torn if the copy races a checkpoint. `VACUUM INTO` is executed BY
// SQLite against a read transaction: the destination is a complete, already
// compacted database as of one consistent instant, with no lock held on the
// original beyond that read.
//
// This is the thing to run BY HAND before any migration that touches ingest
// cursors — the 2026-07-07 host-label incident is why the campaign's later
// migration PR is allowed to assume a backup exists.
//
// It REFUSES to overwrite. A backup that clobbers the previous one is one bad
// command away from being no backup at all, and the minute-resolution filename
// means "run it twice in a row" is a plausible accident rather than an exotic
// one. That guard is MINUTE-resolution only: two runs either side of a minute
// boundary get different filenames and both succeed, so it stops the double-tap
// accident, not a determined operator.
//
// RETENTION: after a successful VACUUM, all but the newest 3
// `usage-YYYY-MM-DD-HHMM.db` snapshots are deleted (`--keep N` to change it). Each one is a full copy of
// the DB — ~1.1 GiB as of 2026-11 — and 41 of them had filled 31 GB of the
// mini's disk by 2026-10-26. Snapshots exist to undo a migration, so only the
// last few are ever restored. No local copy survives a prune (the restic repo on
// the mini holds the laptop's backups, not this dir); `data/backups/` is a Telia Sky (jotta-cli)
// backup root, so a pruned snapshot may still be found among its deleted files.
// Only names this script writes are touched, the one just written is
// never deleted, and the JSON state-file copies (kilobytes) are left alone.
//
// COUNT, NOT AGE. Retrying `make backup && <migration>` three times while
// debugging a bad migration evicts the last good snapshot. To pin one, rename
// it out of the pattern first (e.g. `keep-usage-2026-11-05-1347.db`): only
// exact `usage-YYYY-MM-DD-HHMM.db` names are ever deleted.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DEFAULT_CALIBRATION_PATH, DEFAULT_WEEKLY_GAUGE_PATH } from "../src/limits";
import { accountGaugePath } from "../src/weeklygauge";
import { DEFAULT_WEEKLY_RESET_PATH } from "../src/weeklyreset";
import { Database } from "bun:sqlite";
import { absPath, flagValue } from "./argv";

/** Repo root (this file lives in scripts/), so defaults work from any cwd. */
const REPO = dirname(import.meta.dir);
const DEFAULT_DB = join(REPO, "data", "usage.db");
const DEFAULT_OUT = join(REPO, "data", "backups");
export const DEFAULT_KEEP = 3;

export interface BackupResult {
  path: string;
  bytes: number;
}

/**
 * `usage-YYYY-MM-DD-HHMM.db`, in LOCAL time — the operator reading the
 * directory listing is in local time, and this file is read by a human deciding
 * "which one is from before I ran the migration".
 */
export function backupStamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}` +
    `-${p(at.getHours())}${p(at.getMinutes())}`
  );
}

export function backupName(at: Date): string {
  return `usage-${backupStamp(at)}.db`;
}

/**
 * `VACUUM INTO` `db` at `dest`. Throws rather than overwriting an existing
 * file, and throws if the source is missing (SQLite would otherwise happily
 * create an empty database and back THAT up, which is the worst possible
 * outcome: a green run and a useless file).
 *
 * NOT `{ readonly: true }`, which is the obvious thing to write here and is
 * wrong. A read-only connection cannot create the `-shm` file that a DB with a
 * WAL header requires, so opening one fails outright — `unable to open database
 * file` — on any copy of the live DB whose sidecars were not copied with it,
 * which is every `cp usage.db /tmp/x.db && make backup DB=/tmp/x.db`. The
 * read-only flag was never what kept the source safe anyway: `VACUUM INTO`
 * reads the source and writes only the destination. (A read-write connection
 * may checkpoint the WAL back into the main file when it is the last one to
 * close — routine SQLite maintenance that changes no logical content, and on
 * the deployed host `serve` holds a connection open so it never happens.)
 */
export function backupDb(db: string, dest: string): BackupResult {
  if (!existsSync(db)) throw new Error(`no database at ${db}`);
  if (existsSync(dest)) throw new Error(`refusing to overwrite ${dest}`);
  mkdirSync(dirname(dest), { recursive: true });
  const src = new Database(db);
  try {
    // The source has a live writer (the serve job ingests every minute). Without
    // this, a VACUUM that starts while that tick holds the write lock dies
    // instantly with `database is locked` — observed on one of nine runs against
    // the live DB. Five seconds is far longer than a tick.
    src.run("PRAGMA busy_timeout = 5000");
    // Bound as a parameter, not interpolated: the destination is a path from
    // argv, and SQL string-quoting a path with an apostrophe in it is exactly
    // the kind of thing that works until someone's directory is named O'Brien.
    src.run("VACUUM INTO ?", [dest]);
  } catch (e) {
    // A FAILED VACUUM LEAVES THE DESTINATION BEHIND, and what it leaves is the
    // most dangerous possible artifact: a zero-length or truncated file that
    // `PRAGMA integrity_check` reports as "ok" while containing no tables at
    // all. Worse, the overwrite refusal above then treats that corpse as a
    // backup and blocks the retry. Reproduced by pointing --out at a full
    // volume. So: unlink it (and the journal SQLite may have left next to it)
    // before the error propagates, and let the operator retry into the same
    // name.
    for (const p of [dest, `${dest}-journal`]) {
      try {
        unlinkSync(p);
      } catch {
        // Never created — the common case for the journal.
      }
    }
    throw e;
  } finally {
    src.close();
  }
  return { path: dest, bytes: statSync(dest).size };
}

/**
 * The small JSON state files that live beside the DB. Neither can be rebuilt
 * from the transcripts the way `usage.db` can: `fable-calibration.json` holds
 * Desktop readings taken by hand, `weekly-gauge.json` holds percentages the
 * status line reported once and overwrote (see `src/weeklygauge.ts`; the work
 * subscription's `weekly-gauge.work.json` likewise), and
 * `weekly-reset.json` holds counter resets an operator declared. The DB is
 * the thing this script exists for and the only thing that needs `VACUUM INTO`;
 * these ride along because a snapshot that captures only the REPRODUCIBLE half
 * of `data/` is a strange definition of backup.
 *
 * Spelled off the server's own constants, not re-typed: renaming a state file
 * in one place and silently dropping it from every future backup in the other
 * is not a failure anyone would notice until they needed the backup.
 */
const STATE_FILES = [
  DEFAULT_CALIBRATION_PATH,
  DEFAULT_WEEKLY_GAUGE_PATH,
  accountGaugePath(DEFAULT_WEEKLY_GAUGE_PATH, "work"),
  DEFAULT_WEEKLY_RESET_PATH,
].map((p) => basename(p));

/**
 * Copy each present state file next to `dest`, sharing its timestamp stamp:
 * `usage-2026-08-09-1042.db` gets `weekly-gauge-2026-08-09-1042.json`.
 *
 * INCLUDING ITS `.corrupt-*` ASIDES. When `weeklygauge.ts` cannot parse the
 * record it renames the file aside and starts over, which makes that aside the
 * only surviving copy of history nothing can rebuild — precisely the file a
 * backup must not skip. They are copied under their own names (already unique
 * and already timestamped), not re-stamped.
 *
 * BEST EFFORT, and after the VACUUM: a missing file is the normal case on a
 * fresh deployment, and a copy that fails must not undo the DB backup that has
 * already succeeded. It is NOT silent, though — `main` exits non-zero if any
 * copy failed, because "the backup ran" and "the irrecoverable half is in it"
 * have to be the same statement.
 */
export function backupStateFiles(
  dbPath: string,
  dest: string,
  stamp: string,
): { written: string[]; failed: number } {
  const written: string[] = [];
  let failed = 0;
  const dir = dirname(dbPath);
  const outDir = dirname(dest);
  const present = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of STATE_FILES) {
    const asides = present.filter((f) => f.startsWith(`${name}.corrupt-`));
    for (const [file, outName] of [
      [name, name.replace(/\.json$/, `-${stamp}.json`)] as const,
      ...asides.map((a) => [a, a] as const),
    ]) {
      const src = join(dir, file);
      if (!existsSync(src)) continue;
      const out = join(outDir, outName);
      try {
        if (existsSync(out)) throw new Error(`refusing to overwrite ${out}`);
        copyFileSync(src, out);
        written.push(out);
      } catch (e) {
        console.error(`state file ${file} not backed up: ${(e as Error).message}`);
        failed++;
      }
    }
  }
  return { written, failed };
}

/** Exactly the names `backupName` produces — nothing else in the dir is ours to delete. */
const SNAPSHOT_RE = /^usage-\d{4}-\d{2}-\d{2}-\d{4}\.db$/;

/**
 * Delete all but the newest `keep` snapshots in `outDir`. The stamp sorts by
 * name, so "newest" is the lexically largest. `justWritten` is never deleted,
 * even if a clock change made an older name sort above it. Returns the paths
 * removed; a failed unlink is reported and counted, not thrown, because the
 * new snapshot is already safe.
 */
export function pruneBackups(
  outDir: string,
  keep: number,
  justWritten: string,
): { removed: string[]; failed: number } {
  if (!Number.isInteger(keep) || keep < 1) throw new Error(`keep must be >= 1 (got ${keep})`);
  const names = readdirSync(outDir).filter((f) => SNAPSHOT_RE.test(f)).sort().reverse();
  const removed: string[] = [];
  let failed = 0;
  for (const name of names.slice(keep)) {
    const p = join(outDir, name);
    if (p === justWritten) continue;
    try {
      unlinkSync(p);
      removed.push(p);
    } catch (e) {
      console.error(`old snapshot ${name} not removed: ${(e as Error).message}`);
      failed++;
    }
  }
  return { removed, failed };
}

/** Human-sized bytes — the printed line is for a person, not a parser. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/**
 * Parse `--db` / `--out`. A missing value is a usage error rather than a silent
 * default — see `flagValue` in scripts/argv.ts for the two ways that bit.
 */
export function parseArgs(argv: string[]): { db: string; out: string; keep: number } {
  let db = DEFAULT_DB;
  let out = DEFAULT_OUT;
  let keep = DEFAULT_KEEP;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db") db = flagValue("--db", argv[++i]);
    else if (argv[i] === "--out") out = flagValue("--out", argv[++i]);
    else if (argv[i] === "--keep") {
      const v = argv[++i];
      if (v === undefined || !/^[1-9]\d*$/.test(v)) {
        throw new Error(`--keep needs a whole number >= 1 (got ${v ?? "nothing"})`);
      }
      keep = Number(v);
    } else throw new Error(`unknown argument ${argv[i]}`);
  }
  return { db: absPath(db), out: absPath(out), keep };
}

function main(): void {
  let result: BackupResult;
  let state: { written: string[]; failed: number } = { written: [], failed: 0 };
  let pruned: { removed: string[]; failed: number } = { removed: [], failed: 0 };
  try {
    const { db, out, keep } = parseArgs(process.argv.slice(2));
    const stamp = backupStamp(new Date());
    const dest = join(out, `usage-${stamp}.db`);
    result = backupDb(db, dest);
    state = backupStateFiles(db, dest, stamp);
    // Pruning depends on the DB snapshot only. A state-copy failure is not
    // one-off: an already-copied .corrupt- aside fails every later run, and
    // gating on it would turn retention off for good. State copies are never
    // pruned, so their history is not at risk here.
    pruned = pruneBackups(out, keep, dest);
  } catch (e) {
    // One directed line, no stack: every failure here is operational (wrong
    // path, ran it twice, disk full) and a stack trace hides which.
    console.error(`backup failed: ${(e as Error).message}`);
    process.exit(1);
  }
  console.log(`Backup: ${result.path} (${humanBytes(result.bytes)})`);
  for (const p of state.written) console.log(`        ${p}`);
  for (const p of pruned.removed) console.log(`Pruned: ${p}`);
  if (state.failed) {
    // The DB snapshot is real and stays; the exit code is what stops a script —
    // or an operator about to run a migration — from reading a green backup as
    // "everything irrecoverable is safe".
    console.error(
      `backup INCOMPLETE: ${state.failed} state file(s) not copied (the DB snapshot is fine)`,
    );
    process.exit(1);
  }
  if (pruned.failed) {
    console.error(`backup OK, but ${pruned.failed} old snapshot(s) could not be removed`);
    process.exit(1);
  }
}

if (import.meta.main) main();
