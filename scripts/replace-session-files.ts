// `backfill-session-files --replace`: correct each idle Claude session's
// `session_files` / `session_jira` rows to what a whole replay of its
// transcripts yields. It deletes rows the replay no longer produces, inserts
// rows only the replay has, and sets `n`, `refs`, `first_ts` and `last_ts` to the
// replay's values, which the plain backfill (an upsert that only widens) can
// never do. It leaves `agent_id`, `host` and `provider` of a kept row alone.
//
// WHY BY SESSION AND NOT BY FILE. Rows key on each entry's own `sessionId`, so
// one session's rows come from its main transcript AND its `subagents/` files.
// Deleting per file would delete a row another file of the same session still
// yields. So the replay folds every file with the backfill's own
// `touchesFromFile`, combines a session's files the way the store's upsert
// combines two reads (`combineFileRow` / `combineJiraRow`), and only then
// compares.
//
// ONLY ELIGIBLE SESSIONS ARE TOUCHED (`planReplace`): the session appears in the
// replay, every file attributed to it read cleanly, it has no opencode presence,
// it is idle (no `messages` row and no contributing-file mtime inside
// `ACTIVE_WINDOW_MS`), its `subagents/` tree re-lists as the walk saw it, and the
// sentinel passes. The sentinel refuses a production read/write row the replay
// lacks, counts fewer times, or spans more narrowly: under the upsert's MAX rule
// only a lost file makes a replay smaller. Any refusal stops the real run before
// it writes.
//
// EACH SESSION IS APPLIED UNDER `BEGIN IMMEDIATE` (`applyReplace`). Bun's
// default `db.transaction` is a deferred BEGIN that takes no lock until its first
// write, so the re-stat inside it would race the ingest tick; `.immediate()` takes
// the write lock first. Under that lock every contributing file and every file
// under the session's `subagents/` dirs is re-stat'ed, the dirs re-listed, and
// the opencode check and newest `messages` timestamp re-read; anything that
// moved skips the session. One short transaction per session keeps each lock far
// under the 60 s `busy_timeout`.
//
// opencode is OUT OF SCOPE: its rows come from one database file the push job
// replaces wholesale, so there is no per-session file to re-stat. A session id
// with any opencode presence is skipped whole, which also keeps every insert off
// a (session, path, op) key another provider holds.
//
// KNOWN GAP: the pre-`subagents/` layout keeps agent files as top-level
// `agent-*.jsonl` beside the main transcripts (`isSubagentTranscript`). One is
// re-stat'ed when it contributes, and an unreadable one marks every session with
// a file in its directory unreadable. One that is empty at walk time and fills
// later is not watched: that layout is historical, so its sessions are idle.

import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { isSubagentTranscript } from "../src/parse";
import { walkJsonl, type RootConfig } from "../src/scan";
import type { SessionFileRow, SessionJiraRow } from "../src/session-files";
import type { SqliteStore } from "../src/store";
import { collectFiles, type PendingFile } from "./backfill-search";
import { touchesFromFile } from "./backfill-session-files";

/** A session with a `messages` row or a file mtime inside this window is active. */
export const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The ops the sentinel guards: no extractor change in scope narrows them. */
const SENTINEL_OPS = new Set(["read", "write"]);

interface FileStamp {
  mtimeMs: number;
  size: number;
}

/** One session, as the whole replay sees it. */
export interface ReplaySession {
  /** `path\0op` → the combined row. */
  files: Map<string, SessionFileRow>;
  /** Jira key → combined refs. */
  jira: Map<string, number>;
  /** Contributing files: every file carrying an entry with this `sessionId`. */
  sources: Map<string, FileStamp>;
  /** `subagents/` dirs to re-list under the lock. */
  watchDirs: Set<string>;
  /** Some file attributed to this session could not be read. */
  unreadable: boolean;
}

export interface Replay {
  sessions: Map<string, ReplaySession>;
  /**
   * `subagents/` dir → every file the walk found under it and its stamp (null
   * when it could not be stat'ed), contributing or not: an empty subagent file
   * can fill after the walk.
   */
  walkedUnder: Map<string, Map<string, FileStamp | null>>;
  files: number;
  filesUnreadable: number;
}

/** A pre-`subagents/` agent file: a top-level `agent-*.jsonl`. */
function isTopLevelAgentFile(file: string): boolean {
  return isSubagentTranscript(file) && !file.includes("/subagents/");
}

/** The `subagents/` dir that belongs to the session a transcript file is in. */
export function watchDirOf(file: string): string {
  const i = file.indexOf("/subagents/");
  if (i >= 0) return file.slice(0, i) + "/subagents";
  return file.replace(/\.jsonl$/, "") + "/subagents";
}

/** The session id a file's PATH names — used only when the file cannot be read. */
function sessionIdFromPath(file: string): string {
  const i = file.indexOf("/subagents/");
  const base = i >= 0 ? file.slice(0, i) : file.replace(/\.jsonl$/, "");
  return base.slice(base.lastIndexOf("/") + 1);
}

function emptySession(): ReplaySession {
  return {
    files: new Map(),
    jira: new Map(),
    sources: new Map(),
    watchDirs: new Set(),
    unreadable: false,
  };
}

/**
 * Combine one file's folded row into a session's, by the rule
 * `SqliteStore.upsertSessionFile`'s ON CONFLICT applies to two reads
 * (src/store.ts): MIN `first_ts`, MAX `last_ts`, MAX `n` (never a sum), first
 * non-null `agent_id`. Change one, change the other.
 */
export function combineFileRow(into: Map<string, SessionFileRow>, row: SessionFileRow): void {
  const k = `${row.path}\u0000${row.op}`;
  const prev = into.get(k);
  if (!prev) {
    into.set(k, { ...row });
    return;
  }
  if (row.firstTs < prev.firstTs) prev.firstTs = row.firstTs;
  if (row.lastTs > prev.lastTs) prev.lastTs = row.lastTs;
  if (row.n > prev.n) prev.n = row.n;
  if (!prev.agentId && row.agentId) prev.agentId = row.agentId;
}

/** `refs` by `upsertSessionJira`'s ON CONFLICT rule: MAX, never a sum. */
export function combineJiraRow(into: Map<string, number>, row: SessionJiraRow): void {
  if (row.refs > (into.get(row.key) ?? 0)) into.set(row.key, row.refs);
}

function stampOf(file: string): FileStamp | null {
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Walk every root (subagents included) and fold a whole replay, by session.
 * `touches` exists for the stat-before-read test; production passes nothing.
 */
export function replayTrees(
  roots: RootConfig[],
  opts: { touches?: (f: PendingFile) => ReturnType<typeof touchesFromFile> } = {},
): Replay {
  const touches = opts.touches ?? touchesFromFile;
  const all = collectFiles(roots, { includeSubagents: true });
  const sessions = new Map<string, ReplaySession>();
  const session = (id: string) => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = emptySession()));
    return s;
  };
  const out: Replay = { sessions, walkedUnder: new Map(), files: all.length, filesUnreadable: 0 };
  const unreadableAgentDirs = new Set<string>();

  for (const f of all) {
    // STAT BEFORE READ: a file that grows between the two then re-stats as
    // changed under the lock and skips, instead of matching a stamp taken after
    // the bytes the replay never saw.
    const stamp = stampOf(f.file);
    if (f.file.includes("/subagents/")) {
      const dir = watchDirOf(f.file);
      let under = out.walkedUnder.get(dir);
      if (!under) out.walkedUnder.set(dir, (under = new Map()));
      under.set(f.file, stamp);
    }
    const got = stamp ? touches(f) : null;
    if (!stamp || !got || got.unreadable) {
      out.filesUnreadable++;
      // A top-level agent file's path names no session; see the header.
      if (isTopLevelAgentFile(f.file)) {
        unreadableAgentDirs.add(dirname(f.file));
        continue;
      }
      const s = session(sessionIdFromPath(f.file));
      s.unreadable = true;
      s.watchDirs.add(watchDirOf(f.file));
      continue;
    }
    for (const sid of got.sessionIds) {
      const s = session(sid);
      s.sources.set(f.file, stamp);
      if (!isTopLevelAgentFile(f.file)) s.watchDirs.add(watchDirOf(f.file));
    }
    for (const row of got.agg.fileRows()) combineFileRow(session(row.sessionId).files, row);
    for (const j of got.agg.jiraRows()) combineJiraRow(session(j.sessionId).jira, j);
  }
  if (unreadableAgentDirs.size) {
    for (const s of sessions.values()) {
      for (const file of s.sources.keys()) {
        if (unreadableAgentDirs.has(dirname(file))) s.unreadable = true;
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ production

interface ProdFileRow {
  n: number;
  firstTs: string;
  lastTs: string;
}

interface ProdSession {
  files: Map<string, ProdFileRow>;
  jira: Map<string, number>;
}

const PROD_FILES_SQL =
  "SELECT session_id AS s, path, op, n, first_ts AS f, last_ts AS l FROM session_files WHERE provider = 'claude'";
const PROD_FILES_ONE_SQL =
  "SELECT path, op, n, first_ts AS f, last_ts AS l FROM session_files WHERE provider = 'claude' AND session_id = ?";
const PROD_JIRA_ONE_SQL = "SELECT key, refs FROM session_jira WHERE session_id = ?";
const LAST_MESSAGE_SQL = "SELECT MAX(timestamp) AS t FROM messages WHERE session_id = ?";
/**
 * The ONE definition of the sessions `--replace` never touches: any opencode
 * presence in `session_files` or `messages`. `session_jira` carries no provider,
 * so this is also what keeps opencode Jira rows out. Read whole at plan time and
 * per session under the lock (`OPENCODE_ONE_SQL`, the same query filtered).
 */
const OPENCODE_SESSIONS_SQL = `SELECT session_id AS s FROM session_files WHERE provider = 'opencode'
  UNION SELECT session_id AS s FROM messages WHERE provider = 'opencode' AND session_id IS NOT NULL`;
const OPENCODE_ONE_SQL = `SELECT 1 AS hit FROM (${OPENCODE_SESSIONS_SQL}) WHERE s = ? LIMIT 1`;

function loadProduction(db: Database): {
  sessions: Map<string, ProdSession>;
  lastMessage: Map<string, string>;
  opencode: Set<string>;
} {
  const sessions = new Map<string, ProdSession>();
  const session = (id: string) => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { files: new Map(), jira: new Map() }));
    return s;
  };
  for (const r of db.query(PROD_FILES_SQL).all() as {
    s: string; path: string; op: string; n: number; f: string; l: string;
  }[]) {
    session(r.s).files.set(`${r.path}\u0000${r.op}`, { n: r.n, firstTs: r.f, lastTs: r.l });
  }
  const opencode = new Set((db.query(OPENCODE_SESSIONS_SQL).all() as { s: string }[]).map((r) => r.s));
  for (const r of db.query("SELECT session_id AS s, key, refs FROM session_jira").all() as {
    s: string; key: string; refs: number;
  }[]) {
    if (opencode.has(r.s)) continue;
    session(r.s).jira.set(r.key, r.refs);
  }
  const lastMessage = new Map<string, string>();
  for (const r of db
    .query(
      "SELECT session_id AS s, MAX(timestamp) AS t FROM messages WHERE session_id IS NOT NULL GROUP BY session_id",
    )
    .all() as { s: string; t: string }[]) {
    lastMessage.set(r.s, r.t);
  }
  return { sessions, lastMessage, opencode };
}

function loadProductionSession(db: Database, sessionId: string): ProdSession {
  const out: ProdSession = { files: new Map(), jira: new Map() };
  for (const r of db.query(PROD_FILES_ONE_SQL).all(sessionId) as {
    path: string; op: string; n: number; f: string; l: string;
  }[]) {
    out.files.set(`${r.path}\u0000${r.op}`, { n: r.n, firstTs: r.f, lastTs: r.l });
  }
  for (const r of db.query(PROD_JIRA_ONE_SQL).all(sessionId) as { key: string; refs: number }[]) {
    out.jira.set(r.key, r.refs);
  }
  return out;
}

// ------------------------------------------------------------------------ diff

export interface SessionDiff {
  fileRemove: { path: string; op: string }[];
  fileUpdate: { path: string; op: string; next: ProdFileRow; prev: ProdFileRow }[];
  fileInsert: SessionFileRow[];
  jiraRemove: string[];
  jiraUpdate: { key: string; refs: number; prev: number }[];
  jiraInsert: { key: string; refs: number }[];
}

function splitKey(k: string): { path: string; op: string } {
  const cut = k.lastIndexOf("\u0000");
  return { path: k.slice(0, cut), op: k.slice(cut + 1) };
}

/**
 * The partial-replay sentinel: production read/write rows the replay lacks, has
 * a smaller `n` for, or spans more narrowly. Under the upsert's MAX rule the
 * replay can only be smaller than production when a file it rests on was lost.
 */
function sentinelRows(prod: ProdSession, rs: ReplaySession): string[] {
  const out: string[] = [];
  for (const [k, p] of prod.files) {
    const { path, op } = splitKey(k);
    if (!SENTINEL_OPS.has(op)) continue;
    const r = rs.files.get(k);
    if (!r) out.push(`${op} ${path}`);
    else if (r.n < p.n) out.push(`${op} ${path} (n ${p.n} -> ${r.n})`);
    else if (r.firstTs > p.firstTs || r.lastTs < p.lastTs) out.push(`${op} ${path} (span narrows)`);
  }
  return out;
}

function diffSession(prod: ProdSession, rs: ReplaySession): SessionDiff {
  const d: SessionDiff = {
    fileRemove: [], fileUpdate: [], fileInsert: [], jiraRemove: [], jiraUpdate: [], jiraInsert: [],
  };
  for (const [k, p] of prod.files) {
    const r = rs.files.get(k);
    if (!r) {
      d.fileRemove.push(splitKey(k));
      continue;
    }
    if (r.n !== p.n || r.firstTs !== p.firstTs || r.lastTs !== p.lastTs) {
      d.fileUpdate.push({ ...splitKey(k), prev: p, next: { n: r.n, firstTs: r.firstTs, lastTs: r.lastTs } });
    }
  }
  for (const [k, r] of rs.files) if (!prod.files.has(k)) d.fileInsert.push(r);
  for (const [key, refs] of prod.jira) {
    const r = rs.jira.get(key);
    if (r === undefined) d.jiraRemove.push(key);
    else if (r !== refs) d.jiraUpdate.push({ key, refs: r, prev: refs });
  }
  for (const [key, refs] of rs.jira) if (!prod.jira.has(key)) d.jiraInsert.push({ key, refs });
  return d;
}

function diffRows(d: SessionDiff): number {
  return (
    d.fileRemove.length + d.fileUpdate.length + d.fileInsert.length +
    d.jiraRemove.length + d.jiraUpdate.length + d.jiraInsert.length
  );
}

/**
 * Whether the session's `subagents/` dirs, listed now, hold other files than
 * the walk saw. Under the lock `moved` detects a file that APPEARED by the same
 * per-dir list, so a tree it already lists differently is skipped here. The
 * common cause is a symlink resolving outside the dir: the root walk accepts it
 * and per-dir `walkJsonl` refuses it. Without this check such a session would
 * APPLY, because `moved` re-stats the symlink through its walked path. A symlink
 * added after the plan is refused by that list too, so the lock misses it.
 */
function relistDiffers(replay: Replay, rs: ReplaySession): boolean {
  for (const dir of rs.watchDirs) {
    const then = replay.walkedUnder.get(dir) ?? new Map<string, FileStamp | null>();
    const now = new Set(walkJsonl(dir));
    if (now.size !== then.size) return true;
    for (const f of now) if (!then.has(f)) return true;
  }
  return false;
}

// ------------------------------------------------------------------------ plan

export type SkipReason = "absent" | "unreadable" | "opencode" | "active" | "relist" | "sentinel";

export interface PlannedSession {
  sessionId: string;
  diff: SessionDiff;
  /** Newest `messages` timestamp at plan time, re-read under the lock. */
  lastMessage: string | null;
}

export interface ReplaceStats {
  files: {
    removed: Record<string, number>;
    changed: number;
    nUp: number;
    nDown: number;
    spanNarrowed: number;
    spanWidened: number;
    inserted: Record<string, number>;
  };
  jira: { removed: number; changed: number; refsUp: number; refsDown: number; inserted: number };
  rows: number;
}

export interface ReplacePlan {
  replay: Replay;
  /** Sessions that are eligible, whether or not they differ. */
  eligible: number;
  /** Eligible sessions with at least one row to change. */
  sessions: PlannedSession[];
  skipped: Record<SkipReason, number>;
  /** Refused sessions and the production rows that refused them. */
  sentinel: { sessionId: string; rows: string[] }[];
  /** Sessions skipped because their `subagents/` tree re-lists differently. */
  relist: string[];
  stats: ReplaceStats;
}

export function emptyStats(): ReplaceStats {
  return {
    files: { removed: {}, changed: 0, nUp: 0, nDown: 0, spanNarrowed: 0, spanWidened: 0, inserted: {} },
    jira: { removed: 0, changed: 0, refsUp: 0, refsDown: 0, inserted: 0 },
    rows: 0,
  };
}

function addStats(s: ReplaceStats, d: SessionDiff): void {
  for (const r of d.fileRemove) s.files.removed[r.op] = (s.files.removed[r.op] ?? 0) + 1;
  for (const u of d.fileUpdate) {
    s.files.changed++;
    if (u.next.n > u.prev.n) s.files.nUp++;
    if (u.next.n < u.prev.n) s.files.nDown++;
    const narrower = u.next.firstTs > u.prev.firstTs || u.next.lastTs < u.prev.lastTs;
    const wider = u.next.firstTs < u.prev.firstTs || u.next.lastTs > u.prev.lastTs;
    if (narrower) s.files.spanNarrowed++;
    if (wider) s.files.spanWidened++;
  }
  for (const r of d.fileInsert) s.files.inserted[r.op] = (s.files.inserted[r.op] ?? 0) + 1;
  s.jira.removed += d.jiraRemove.length;
  for (const u of d.jiraUpdate) {
    s.jira.changed++;
    if (u.refs > u.prev) s.jira.refsUp++;
    else s.jira.refsDown++;
  }
  s.jira.inserted += d.jiraInsert.length;
  s.rows += diffRows(d);
}

/**
 * Compare a whole replay against production and decide, per session, what
 * `--replace` would do. Reads only — safe on a read-only handle.
 */
export function planReplace(
  db: Database,
  replay: Replay,
  opts: { now?: number } = {},
): ReplacePlan {
  const now = opts.now ?? Date.now();
  const activeSince = now - ACTIVE_WINDOW_MS;
  const activeSinceIso = new Date(activeSince).toISOString();
  const prod = loadProduction(db);
  const plan: ReplacePlan = {
    replay,
    eligible: 0,
    sessions: [],
    skipped: { absent: 0, unreadable: 0, opencode: 0, active: 0, relist: 0, sentinel: 0 },
    sentinel: [],
    relist: [],
    stats: emptyStats(),
  };

  const ids = new Set(prod.sessions.keys());
  for (const [id, rs] of replay.sessions) {
    if (rs.files.size || rs.jira.size || rs.unreadable) ids.add(id);
  }
  const empty: ProdSession = { files: new Map(), jira: new Map() };
  for (const id of [...ids].sort()) {
    const rs = replay.sessions.get(id);
    // Entry-based: a session whose file names it but yields no rows still
    // appears, so its stale production rows are removable.
    if (!rs || (rs.sources.size === 0 && !rs.unreadable)) {
      plan.skipped.absent++;
      continue;
    }
    if (rs.unreadable) {
      plan.skipped.unreadable++;
      continue;
    }
    if (prod.opencode.has(id)) {
      plan.skipped.opencode++;
      continue;
    }
    const last = prod.lastMessage.get(id) ?? null;
    const recentFile = [...rs.sources.values()].some((s) => s.mtimeMs >= activeSince);
    if ((last !== null && last >= activeSinceIso) || recentFile) {
      plan.skipped.active++;
      continue;
    }
    if (relistDiffers(replay, rs)) {
      plan.skipped.relist++;
      plan.relist.push(id);
      continue;
    }
    const p = prod.sessions.get(id) ?? empty;
    const refused = sentinelRows(p, rs);
    if (refused.length) {
      plan.skipped.sentinel++;
      plan.sentinel.push({ sessionId: id, rows: refused });
      continue;
    }
    plan.eligible++;
    const diff = diffSession(p, rs);
    if (!diffRows(diff)) continue;
    plan.sessions.push({ sessionId: id, diff, lastMessage: last });
    addStats(plan.stats, diff);
  }
  return plan;
}

// ----------------------------------------------------------------------- apply

/** What `applyReplace` needs of the store: its handle and its two upserts. */
export type ReplaceStore = Pick<SqliteStore, "db" | "upsertSessionFile" | "upsertSessionJira">;

export interface ApplyResult {
  applied: number;
  /** Sessions skipped under the lock because a file or `messages` moved. */
  moved: number;
  /** Sessions skipped under the lock because an opencode row appeared. */
  opencode: number;
  /** Sessions the sentinel refused under the lock. */
  sentinel: number;
  /** Planned rows of the sessions skipped under the lock. */
  skippedRows: number;
  /** Rows actually written, by SQLite's `changes()`. */
  appliedRows: number;
  stats: ReplaceStats;
}

/** Whether anything a session's replay rests on changed since the walk. */
function moved(db: Database, replay: Replay, s: PlannedSession, rs: ReplaySession): boolean {
  const stamps = new Map<string, FileStamp | null>(rs.sources);
  for (const dir of rs.watchDirs) {
    const then = replay.walkedUnder.get(dir) ?? new Map<string, FileStamp | null>();
    for (const [f, st] of then) stamps.set(f, st);
    // A file that appeared; one that vanished fails its re-stat below.
    for (const f of walkJsonl(dir)) if (!then.has(f)) return true;
  }
  for (const [file, stamp] of stamps) {
    const st = stampOf(file);
    if (!stamp || !st || st.mtimeMs !== stamp.mtimeMs || st.size !== stamp.size) return true;
  }
  const last = (db.query(LAST_MESSAGE_SQL).get(s.sessionId) as { t: string | null } | null)?.t ?? null;
  return last !== s.lastMessage;
}

/**
 * Apply a plan, one `BEGIN IMMEDIATE` transaction per session. The diff is
 * recomputed from the session's CURRENT rows under the lock, so what is written
 * is exact even if a row changed after planning. Inserts go through the store's
 * own upserts, so a row with no host gets the store's, as a live one would.
 * `onLocked` runs inside the transaction before any write, for the lock test.
 */
export function applyReplace(
  store: ReplaceStore,
  plan: ReplacePlan,
  hooks: { onLocked?: (sessionId: string) => void } = {},
): ApplyResult {
  const db = store.db;
  const changes = db.query("SELECT changes() AS n");
  const delFile = db.query("DELETE FROM session_files WHERE session_id = ? AND path = ? AND op = ?");
  const updFile = db.query(
    "UPDATE session_files SET n = ?, first_ts = ?, last_ts = ? WHERE session_id = ? AND path = ? AND op = ?",
  );
  const delJira = db.query("DELETE FROM session_jira WHERE session_id = ? AND key = ?");
  const updJira = db.query("UPDATE session_jira SET refs = ? WHERE session_id = ? AND key = ?");
  const opencodeOne = db.query(OPENCODE_ONE_SQL);

  const result: ApplyResult = {
    applied: 0, moved: 0, opencode: 0, sentinel: 0, skippedRows: 0, appliedRows: 0, stats: emptyStats(),
  };
  const n = () => (changes.get() as { n: number }).n;

  type Skip = "moved" | "opencode" | "sentinel";
  const one = db.transaction((s: PlannedSession): Skip | SessionDiff => {
    const rs = plan.replay.sessions.get(s.sessionId)!;
    if (moved(db, plan.replay, s, rs)) return "moved";
    if (opencodeOne.get(s.sessionId)) return "opencode";
    const prod = loadProductionSession(db, s.sessionId);
    if (sentinelRows(prod, rs).length) return "sentinel";
    hooks.onLocked?.(s.sessionId);
    const d = diffSession(prod, rs);
    const id = s.sessionId;
    for (const r of d.fileRemove) {
      delFile.run(id, r.path, r.op);
      result.appliedRows += n();
    }
    for (const u of d.fileUpdate) {
      updFile.run(u.next.n, u.next.firstTs, u.next.lastTs, id, u.path, u.op);
      result.appliedRows += n();
    }
    for (const r of d.fileInsert) {
      store.upsertSessionFile({ ...r, sessionId: id });
      result.appliedRows += n();
    }
    for (const key of d.jiraRemove) {
      delJira.run(id, key);
      result.appliedRows += n();
    }
    for (const u of d.jiraUpdate) {
      updJira.run(u.refs, id, u.key);
      result.appliedRows += n();
    }
    for (const r of d.jiraInsert) {
      store.upsertSessionJira({ sessionId: id, key: r.key, refs: r.refs });
      result.appliedRows += n();
    }
    return d;
  });

  for (const s of plan.sessions) {
    const outcome = one.immediate(s);
    if (typeof outcome === "string") {
      result[outcome]++;
      result.skippedRows += diffRows(s.diff);
      continue;
    }
    result.applied++;
    addStats(result.stats, outcome);
  }
  return result;
}

// ---------------------------------------------------------------------- report

function byOp(r: Record<string, number>): string {
  const total = Object.values(r).reduce((a, b) => a + b, 0);
  const parts = Object.keys(r).sort().map((op) => `${op} ${r[op]}`);
  return parts.length ? `${total} (${parts.join(", ")})` : "0";
}

/** The per-table, per-op lines both `--dry-run` and the real run print. */
export function statsLines(s: ReplaceStats): string[] {
  const f = s.files;
  return [
    `  session_files: removed ${byOp(f.removed)}; changed ${f.changed} ` +
      `(n up ${f.nUp}, n down ${f.nDown}, span narrowed ${f.spanNarrowed}, span widened ${f.spanWidened}); ` +
      `inserted ${byOp(f.inserted)}`,
    `  session_jira: removed ${s.jira.removed}; changed ${s.jira.changed} ` +
      `(refs up ${s.jira.refsUp}, refs down ${s.jira.refsDown}); inserted ${s.jira.inserted}`,
  ];
}

export function planLines(plan: ReplacePlan): string[] {
  const k = plan.skipped;
  const lines = [
    `Replayed ${plan.replay.files} files (${plan.replay.filesUnreadable} unreadable) into ` +
      `${plan.replay.sessions.size} sessions`,
    `Eligible sessions: ${plan.eligible}, of which ${plan.sessions.length} differ ` +
      `(${plan.stats.rows} rows planned)`,
    ...statsLines(plan.stats),
    `Skipped sessions: absent ${k.absent}, unreadable ${k.unreadable}, opencode ${k.opencode}, ` +
      `active ${k.active}, relist ${k.relist}, sentinel ${k.sentinel}`,
  ];
  for (const id of plan.relist.slice(0, 20)) {
    lines.push(`  RELIST ${id}: its subagents/ tree lists differently from the walk ` +
      "(a symlink the per-session list refuses, or a file that appeared or vanished)");
  }
  for (const s of plan.sentinel.slice(0, 20)) {
    lines.push(`  SENTINEL ${s.sessionId}: ${s.rows.length} read/write row(s) the replay lacks ` +
      `or shrinks, e.g. ${s.rows.slice(0, 3).join("; ")}`);
  }
  return lines;
}

/**
 * The read-only handle `--dry-run` plans through. No read-write fallback: a
 * database this cannot read fails the dry run instead of being opened writable
 * here (the cursor read before it may have, see `openForReading`).
 */
export function openDryRun(dbPath: string): Database {
  return new Database(dbPath, { readonly: true });
}
