// The serve pidfile registry (review 5, D5). Every `serve` writes
// `<db>.serve-<pid>.pid` beside its database before it opens it and removes the
// file at exit, so `backfill-pipeline --rebuild` can refuse while any serve —
// the installed job, `make run`, `make preview`, one `scripts/ensure-serve.sh`
// spawned — may be writing that database, without knowing its port.
//
// NOT ensure-serve.sh's `ensure-serve.pid`: that file lives in the script's
// state dir and is its spawn lock, one per host, whatever DB the server opens.
//
// A pidfile can outlive its process (SIGKILL, a crash before the exit hook, a
// SIGTERM during the boot tick, before serve installs its signal handlers), so a
// reader never trusts one on its own: the pid must be alive and have started no
// later than the file was written (or, when either time is unknown, be running
// `main.ts serve`). The next serve on the same DB removes the dead ones
// (`sweepDeadPidfiles`), on a narrower rule than the reader's.

import { mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** One registered serve, as its pidfile states it. */
export interface ServeRegistration {
  pid: number;
  port: number | null;
  startedAtMs: number | null;
  file: string;
}

/** A pidfile whose process is gone or is no longer a serve. */
export interface StaleRegistration {
  file: string;
  reason: string;
}

/**
 * The database path both sides key on: absolute and symlink-resolved, so a
 * serve that opened `data/usage.db` and a guard handed the absolute path find
 * the same pidfiles. A file that does not exist yet keeps its resolved parent.
 */
export function canonicalDbPath(db: string): string {
  const abs = resolve(db);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

const PIDFILE_RE = /^(.+)\.serve-(\d+)\.pid$/;

export function servePidfilePath(db: string, pid: number): string {
  const c = canonicalDbPath(db);
  return join(dirname(c), `${basename(c)}.serve-${pid}.pid`);
}

const owned = new Set<string>();
let exitHookInstalled = false;

/**
 * Write this process's pidfile beside `db` and arrange its removal at exit.
 *
 * Removal rides `process.on("exit")`, which fires on `process.exit()` (serve's
 * SIGINT/SIGTERM shutdown) and on a normal or uncaught-exception exit; one hook
 * per process however many serves a test process starts.
 *
 * Creates the DB's directory first, as `openStore` would (fix round 1 batch 2:
 * a fresh checkout without `data/` ran its first serve unregistered).
 * Returns `error` instead of throwing when the pidfile still cannot be
 * written; `serve` refuses on it, since a rebuild cannot see that serve.
 *
 * `refused` (fix round 1): a live rebuild holds `db`'s lock. Asked AFTER the
 * pidfile is written (see `rebuildLockPath`), and the pidfile is taken back.
 */
export function registerServe(
  db: string,
  port: number,
  pid: number = process.pid,
  now: number = Date.now(),
  probe: ProcessProbe = probeProcess,
): { file: string } | { error: string } | { refused: string } {
  let file: string;
  try {
    mkdirSync(dirname(resolve(db)), { recursive: true });
    file = servePidfilePath(db, pid);
    writeFileSync(file, JSON.stringify({ pid, port, startedAtMs: now, db: canonicalDbPath(db), host: hostname() }) + "\n");
    owned.add(file);
    installExitHook();
  } catch (e) {
    return { error: (e as Error).message };
  }
  const holder = rebuildLockHolder(db, probe);
  if (holder) {
    owned.delete(file);
    try {
      unlinkSync(file);
    } catch {
      // Gone already: nothing to take back.
    }
    return {
      refused: `a rebuild (pid ${holder.pid}) holds ${holder.file}; serve starts once it exits (make rebuild-pipeline starts it)`,
    };
  }
  sweepDeadPidfiles(db);
  return { file };
}

/** `kill -0` says no such process: weaker answers (EPERM, a reused pid, an unreadable `ps`) are not "gone". */
function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Remove the pidfiles a killed serve left beside `db`. The reader calls more
 * files stale than this deletes: a wrong delete would hide a live serve from
 * `--rebuild`, a kept file costs nothing. So a file goes only when it is a
 * plain file whose name AND body name one pid and this DB, no other host wrote
 * it (its pid means nothing here; files from before `host` was written carry
 * none), and the pid is gone.
 *
 * The pid is asked last, right before the unlink: a new serve reusing it would
 * have to start and write its file between those two calls.
 */
export function sweepDeadPidfiles(db: string, gone: (pid: number) => boolean = pidGone): string[] {
  const c = canonicalDbPath(db);
  const removed: string[] = [];
  try {
    for (const entry of readdirSync(dirname(c), { withFileTypes: true })) {
      const pid = Number(PIDFILE_RE.exec(entry.name)?.[2] ?? NaN);
      const file = servePidfilePath(c, pid);
      if (!entry.isFile() || entry.name !== basename(file) || owned.has(file)) continue;
      try {
        const body = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; db?: unknown; host?: unknown };
        if (body.pid !== pid || typeof body.db !== "string" || canonicalDbPath(body.db) !== c) continue;
        if ((body.host ?? hostname()) !== hostname() || !gone(pid)) continue;
        unlinkSync(file);
        removed.push(file);
      } catch {
        // Mid-write, hand-edited or already removed: left for the reader to judge.
      }
    }
  } catch {
    // An unlistable directory: nothing to sweep, and serve still starts.
  }
  return removed;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    unregisterAll();
    releaseRebuildLock();
  });
}

/** Remove every pidfile this process wrote. Idempotent. */
export function unregisterAll(): void {
  for (const f of owned) {
    try {
      unlinkSync(f);
    } catch {
      // Already gone (a test's temp dir removed first): nothing to undo.
    }
  }
  owned.clear();
}

/** What `ps` says about a pid, or that it is gone. */
export type ProcessProbe = (pid: number) =>
  | { alive: false }
  | { alive: true; command: string | null; startedAtMs: number | null };

/** `[[dd-]hh:]mm:ss` → seconds. */
export function etimeSeconds(etime: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3]) * 60 + Number(m[4]);
}

export const probeProcess: ProcessProbe = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM is a live process this user may not signal; anything else is gone.
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return { alive: false };
  }
  const ps = Bun.spawnSync(["ps", "-o", "etime=,command=", "-p", String(pid)]);
  const line = ps.stdout.toString().trim();
  // `ps` exits 1 with no row for a pid that died between the two calls.
  if (ps.exitCode === 1 && !line) return { alive: false };
  // Unreadable: alive by `kill -0`, identity unknown — counted as live.
  const m = /^(\S+)\s+(.*)$/.exec(line);
  if (!ps.success || !m) return { alive: true, command: null, startedAtMs: null };
  const secs = etimeSeconds(m[1]!);
  return { alive: true, command: m[2]!, startedAtMs: secs === null ? null : Date.now() - secs * 1000 };
};

/** `ps` rounds elapsed time to the second; the pid also starts before it writes. */
const START_SLACK_MS = 3_000;
const SERVE_COMMAND_RE = /\bmain\.ts\s+serve(?:\s|$)/;

/**
 * The pidfiles beside `db`, split into serves that may be writing it and stale
 * files. A dead pid and a pid whose process started after the file was written
 * (reused) are stale and never block; so is one running something other than
 * `main.ts serve` when either start time is unknown.
 */
export function serveRegistrations(
  db: string,
  probe: ProcessProbe = probeProcess,
): { live: ServeRegistration[]; stale: StaleRegistration[] } {
  const c = canonicalDbPath(db);
  const live: ServeRegistration[] = [];
  const stale: StaleRegistration[] = [];
  let names: string[];
  try {
    names = readdirSync(dirname(c));
  } catch {
    return { live, stale };
  }
  for (const name of names.sort()) {
    const m = PIDFILE_RE.exec(name);
    if (!m || m[1] !== basename(c)) continue;
    const file = join(dirname(c), name);
    const pid = Number(m[2]);
    let port: number | null = null;
    let startedAtMs: number | null = null;
    try {
      const body = JSON.parse(readFileSync(file, "utf8")) as { port?: unknown; startedAtMs?: unknown };
      if (typeof body.port === "number") port = body.port;
      if (typeof body.startedAtMs === "number") startedAtMs = body.startedAtMs;
    } catch {
      // Mid-write or hand-edited: the pid in the name still answers.
    }
    // A reused pid belongs to a process that started after the file was
    // written, so the start time answers identity whenever both are known; the
    // command line is the fallback (a serve under a wrapper is not `main.ts serve`).
    const reason = staleReason(pid, startedAtMs, probe(pid), SERVE_COMMAND_RE, "pidfile");
    if (reason) stale.push({ file, reason });
    else live.push({ pid, port, startedAtMs, file });
  }
  return { live, stale };
}
/**
 * The rebuild lock (review 5 P7 fix round 1): `<db>.rebuild.lock`, held by
 * `backfill-pipeline --rebuild` from before its guard reads the registry until
 * it exits. The guard is read once, and a serve started during the delete-and-walk
 * (131.7-219.6 s on copies of the production DB) (ensure-serve.sh, `make run`) wrote anyway; `registerServe`
 * now refuses while a live lock names its DB.
 *
 * Each side writes its own file BEFORE it reads the other's, so whichever runs
 * second sees the first: at worst both refuse, never both proceed.
 *
 * Removed by an exit hook (`process.exit` and a normal exit). A signal-killed
 * rebuild leaves it behind, and the same dead/reused-pid rule as a serve
 * pidfile makes it stale: no signal handler, which would hold Ctrl-C until the
 * synchronous walk returned.
 */
export function rebuildLockPath(db: string): string {
  const c = canonicalDbPath(db);
  return join(dirname(c), `${basename(c)}.rebuild.lock`);
}

const REBUILD_COMMAND_RE = /backfill-pipeline/;
let heldLock: { file: string; pid: number; startedAtMs: number } | null = null;

/** Why a recorded (pid, written-at) is not the live process it names, or null when it is. */
function staleReason(
  pid: number,
  writtenAtMs: number | null,
  p: ReturnType<ProcessProbe>,
  commandRe: RegExp,
  what: string,
): string | null {
  if (!p.alive) return `pid ${pid} is not running`;
  const timed = p.startedAtMs !== null && writtenAtMs !== null;
  if (timed && p.startedAtMs! > writtenAtMs! + START_SLACK_MS) {
    return `pid ${pid} started after the ${what} was written (reused)`;
  }
  if (!timed && p.command !== null && !commandRe.test(p.command)) {
    return `pid ${pid} is now \`${p.command.slice(0, 80)}\`, not a ${what === "pidfile" ? "serve" : "rebuild"}`;
  }
  return null;
}

/** What `db`'s lock file says: absent, unreadable, or a pid and whether it is live. */
function readRebuildLock(
  db: string,
  probe: ProcessProbe,
):
  | { file: string; state: "none" | "unreadable" }
  | { file: string; state: "held"; pid: number; live: boolean; raw: string } {
  const file = rebuildLockPath(db);
  let raw: string;
  let body: { pid?: unknown; startedAtMs?: unknown };
  try {
    raw = readFileSync(file, "utf8");
    body = JSON.parse(raw);
  } catch (e) {
    return { file, state: (e as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable" };
  }
  if (typeof body.pid !== "number") return { file, state: "unreadable" };
  const writtenAtMs = typeof body.startedAtMs === "number" ? body.startedAtMs : null;
  const live = staleReason(body.pid, writtenAtMs, probe(body.pid), REBUILD_COMMAND_RE, "lock") === null;
  return { file, state: "held", pid: body.pid, live, raw };
}

/**
 * The live rebuild holding `db`'s lock, or null when there is none, it is
 * stale, or it cannot be read. Unreadable does not block a serve: it is a
 * rebuild between its exclusive create and its write, and that rebuild reads
 * the registry only after the write, so it sees this serve's pidfile.
 */
export function rebuildLockHolder(
  db: string,
  probe: ProcessProbe = probeProcess,
): { pid: number; file: string } | null {
  const l = readRebuildLock(db, probe);
  return l.state === "held" && l.live ? { pid: l.pid, file: l.file } : null;
}

/**
 * Take `db`'s rebuild lock for this process, replacing a stale one; throws
 * while another live rebuild holds it.
 *
 * Fix round 2: a stale lock was unlinked by path, so a rebuild that read it
 * stale could unlink the live lock another rebuild had just put in its place,
 * and both won. Only the holder of `<lock>.replace` (exclusive create) may
 * unlink a stale lock now, and only after re-reading the same bytes it judged
 * stale; a live lock is never unlinked by anyone else, so the bytes cannot be
 * a new lock. A rebuild killed while holding `.replace` leaves it behind and
 * later rebuilds refuse on it until it is removed: closed, not open.
 */
export function acquireRebuildLock(
  db: string,
  probe: ProcessProbe = probeProcess,
  pid: number = process.pid,
): { file: string } {
  const file = rebuildLockPath(db);
  const startedAtMs = Date.now();
  const body = JSON.stringify({ pid, startedAtMs, db: canonicalDbPath(db) }) + "\n";
  try {
    writeFileSync(file, body, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // Unreadable refuses here, unlike for a serve: two rebuilds must not both win.
    const l = readRebuildLock(db, probe);
    if (l.state === "unreadable" || (l.state === "held" && l.live)) {
      const who = l.state === "held" ? `a rebuild (pid ${l.pid})` : "an unreadable lock";
      throw new Error(`${who} already holds ${file}; wait for it, or remove the file if no rebuild is running`);
    }
    replaceStaleLock(file, l.state === "held" ? l.raw : null, body, pid);
  }
  heldLock = { file, pid, startedAtMs };
  installExitHook();
  return { file };
}

/** Under `<file>.replace`: unlink `file` if it still holds `staleRaw`, then create ours; throws otherwise. */
function replaceStaleLock(file: string, staleRaw: string | null, body: string, pid: number): void {
  const guard = `${file}.replace`;
  try {
    writeFileSync(guard, JSON.stringify({ pid }) + "\n", { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    throw new Error(
      `another rebuild is replacing the stale lock ${file} (${guard} exists); retry, or remove ${guard} if no rebuild is running`,
    );
  }
  try {
    let now: string | null = null;
    try {
      now = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    // `staleRaw` null: the lock was gone when read, so only absence is still it.
    if (now !== staleRaw) throw new Error(`another rebuild took ${file} first`);
    if (now !== null) unlinkSync(file);
    writeFileSync(file, body, { flag: "wx" });
  } finally {
    unlinkSync(guard);
  }
}

/**
 * Remove the lock this process took, and only if the file still names this
 * process (pid and startedAtMs): a lock another rebuild wrote after ours was
 * judged stale is not ours to delete. Idempotent.
 */
export function releaseRebuildLock(): void {
  if (heldLock === null) return;
  const { file, pid, startedAtMs } = heldLock;
  heldLock = null;
  try {
    const body = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; startedAtMs?: unknown };
    if (body.pid === pid && body.startedAtMs === startedAtMs) unlinkSync(file);
  } catch {
    // Gone, or not readable as ours: leave it.
  }
}
