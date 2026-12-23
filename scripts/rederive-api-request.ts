// One-shot re-derive of the rows api-request-blob lines put into the database.
//
//   make stop                                    # the serve job, and anything else that ingests
//   make backup
//   make rederive-api-request ARGS=--dry-run     # print the plan
//   make rederive-api-request                    # apply it
//   make start
//
// Claude Code 2.1.300+ (2026-10-14) writes `api-request-blob` lines that replay
// whole request messages. Until the ingest skipped them (`parseEntry`), three
// extractors read them as real turns: `jiraKeysFromEntry` added `session_jira`
// keys that exist only inside a blob, `skillInvocationsFromEntry` reopened a
// skill span the previous user turn had closed and tagged the following turns
// in `message_tags`, and those turns' agent launches got that skill in
// `agent_links.skill`. The live ingest never re-reads those bytes, so this
// script corrects them.
//
// WHAT IT COMPARES. Each file is replayed through the live scanner twice, in
// memory: OLD, a copy whose api-request lines are renamed so `parseEntry` parses
// them again (the extractors involved ignore `type`, so this is the pre-fix
// read), and NEW, the file as the fixed scanner reads it. OLD runs over the
// files that hold blob lines; NEW over every file of every session with a file
// modified since `--since`, so a row another file still yields is never deleted.
// A row is changed only when OLD yields it, NEW does not, and production holds
// exactly what OLD produced, checked again under the write lock:
//   - session_jira: delete a (session, key) NEW lacks, and lower `refs` to NEW's
//     where the blob raised it, both only where production's refs equal OLD's;
//   - message_tags: delete a skill tag NEW lacks;
//   - agent_links: set `skill` to NEW's where production holds OLD's;
//   - cursors.open_skills: set to NEW's end-of-file set on a blob file whose
//     cursor offset is the offset NEW read to, where it differs from OLD's — the
//     fixed scanner seeds appended reads from it, so a blob-reopened span would
//     keep tagging new turns.
// NO CONCURRENT INGEST. The serve job's scan writes a session's rows and its
// cursor in separate autocommits, so a run that took the write lock between
// them saw a merged real mention with the cursor not yet moved and deleted it,
// and a long read writes back the `open_skills` it read before this run reset
// it. No guard on this side closes that, so the run refuses while the serve
// job is up: before the replay, and again inside the apply transaction before
// the first write and after the last (`serveRunning`: another process holding
// the database open, or a listener on the serve port, `CLAUDE_USAGE_PORT` or
// 8787). The repeat is for scripts/ensure-serve.sh, the SessionStart hook that
// starts serve whenever a Claude session starts. The moved-cursor skip
// (`movedSessions`) stays as a cheap second line, not the guarantee.
// Nothing else is touched: no `messages` row, no other cursor column, no session
// without a blob line. A second run finds production already at NEW.
//
// `make backup` FIRST: the repo has no backup marker to check, and the deletes
// can only be undone from a snapshot. Run it after the fixed code is deployed —
// an old serve job would keep tagging appended turns the old way.

import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { openStore } from "../src/main";
import { API_REQUEST_LINE_PREFIX } from "../src/parse";
import { UsageScanner, type FileCursor } from "../src/scan";
import { checkCursors, collectFiles, prepareBackfill, type CursorSnapshot, type PendingFile } from "./backfill-search";

/** Files last modified before this cannot hold a 2.1.300+ line (first seen 2026-10-14). */
export const DEFAULT_SINCE = "2026-10-13T00:00:00.000Z";

const BLOB_LINE = '{"type":"api-request-blob"';

/** What one replay of a set of files yields, in the units the three tables use. */
export interface Derived {
  /** `messageId \0 requestId \0 name` of every skill tag. */
  tags: Set<string>;
  /** `sessionId \0 key` → refs, combined across files by MAX like the store. */
  jira: Map<string, number>;
  /** toolUseId → skill after every observation, by the store's COALESCE (null = none). */
  links: Map<string, string | null>;
  /** `j|t|l \0 <key>` → the sessions (`sessionDirOf`) whose files yielded it. */
  from: Map<string, Set<string>>;
}

export const emptyDerived = (): Derived => ({ tags: new Set(), jira: new Map(), links: new Map(), from: new Map() });

function noteFrom(into: Derived, kind: "j" | "t" | "l", key: string, session: string): void {
  const k = `${kind}\0${key}`;
  const set = into.from.get(k);
  if (set) set.add(session);
  else into.from.set(k, new Set([session]));
}

/** Whether a file holds an `api-request-blob` line. */
export function hasBlobLine(text: string): boolean {
  return text.startsWith(BLOB_LINE) || text.includes("\n" + BLOB_LINE);
}

/** The file's text with every api-request line renamed, so `parseEntry` parses it as the old ingest did. */
export function asPreFix(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.startsWith(API_REQUEST_LINE_PREFIX) ? '{"type":"pre-fix-' + l.slice('{"type":"'.length) : l))
    .join("\n");
}

/**
 * Replay one file through the live scanner from byte 0, fold its rows into
 * `into` under `session`, and return the cursor the read ended at.
 */
export function deriveFile(file: string, f: PendingFile, into: Derived, session: string): FileCursor | undefined {
  const s = new UsageScanner({ isProjectRoot: () => false, warn: () => {} });
  // `scanFile` is the scanner's per-file read; the public `scan` walks a whole
  // directory. Bracket access is TypeScript's sanctioned way past `private`.
  s["scanFile"](file, f.root, () => false, f.host);
  for (const t of s.messageTags.values()) {
    if (t.kind !== "skill") continue;
    const k = `${t.messageId}\0${t.requestId}\0${t.name}`;
    into.tags.add(k);
    noteFrom(into, "t", k, session);
  }
  for (const j of s.sessionJira.values()) {
    const k = `${j.sessionId}\0${j.key}`;
    if (j.refs > (into.jira.get(k) ?? 0)) into.jira.set(k, j.refs);
    noteFrom(into, "j", k, session);
  }
  for (const l of s.agentLinks.values()) {
    if (l.skill) into.links.set(l.toolUseId, l.skill);
    else if (!into.links.has(l.toolUseId)) into.links.set(l.toolUseId, null);
    noteFrom(into, "l", l.toolUseId, session);
  }
  return s.cursors.get(file);
}

/** What the replay saw of one blob file, for the `open_skills` reset. */
export interface BlobFile {
  file: string;
  /** Bytes the replay read; NEW's cursor is only usable when its `size` matches. */
  bytes: number;
  next: FileCursor | undefined;
  /** OLD's end-of-file open skills, serialized as `cursors.open_skills` stores them. */
  oldOpen: string | null;
}

const openSkillsColumn = (c: FileCursor | undefined): string | null =>
  c?.openSkills?.length ? JSON.stringify(c.openSkills) : null;

export interface Replay {
  /** Files holding a blob line — the OLD side. */
  blobFiles: BlobFile[];
  /** Files replayed on the NEW side. */
  files: number;
  old: Derived;
  next: Derived;
}

/** The session a transcript belongs to by path: `<dir>/<sid>` for its main file and its `subagents/`. */
export function sessionDirOf(file: string): string {
  const i = file.indexOf("/subagents/");
  return i >= 0 ? file.slice(0, i) : file.replace(/\.jsonl$/, "");
}

/**
 * The NEW side's files: every file modified since `sinceMs`, plus every older
 * file of the same sessions — a session that ran before 2.1.300 and resumed
 * after it has subagent files a key may really come from.
 */
export function selectFiles(all: PendingFile[], sinceMs: number): PendingFile[] {
  const recent = new Set(all.filter((f) => f.mtimeMs >= sinceMs).map((f) => sessionDirOf(f.file)));
  return all.filter((f) => recent.has(sessionDirOf(f.file)));
}

/**
 * Replay `files` (mtime-ascending, as `collectFiles` returns them): NEW over all
 * of them, OLD over the ones with a blob line. A file with no api-request line
 * reads the same both ways, so OLD skips it. Pre-fix copies are written one at
 * a time under a temp dir that mirrors the root's layout (subagent detection
 * reads the path) and removed at the end.
 */
export function replay(files: PendingFile[]): Replay {
  const out: Replay = { blobFiles: [], files: files.length, old: emptyDerived(), next: emptyDerived() };
  const tmp = mkdtempSync(join(tmpdir(), "rederive-api-request-"));
  try {
    for (const f of files) {
      let buf: Buffer;
      try {
        buf = readFileSync(f.file);
      } catch {
        continue;
      }
      const session = sessionDirOf(f.file);
      const next = deriveFile(f.file, f, out.next, session);
      const text = buf.toString("utf8");
      if (!hasBlobLine(text)) continue;
      const copy = join(tmp, relative(f.root, f.file));
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, asPreFix(text));
      const old = deriveFile(copy, { ...f, root: tmp }, out.old, session);
      rmSync(copy);
      out.blobFiles.push({ file: f.file, bytes: buf.length, next, oldOpen: openSkillsColumn(old) });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

export interface Plan {
  /** `refs` is OLD's, which production held when planned. */
  jiraDelete: { sessionId: string; key: string; refs: number; sessions: string[] }[];
  jiraRefs: { sessionId: string; key: string; from: number; to: number; sessions: string[] }[];
  tagDelete: { messageId: string; requestId: string; name: string; sessions: string[] }[];
  linkSkill: { toolUseId: string; from: string; to: string | null; sessions: string[] }[];
  /** Cursors whose `open_skills` NEW ends with a different set; `from` is production's. */
  openSkills: { file: string; offset: number; from: string | null; to: string | null; sessions: string[] }[];
  /** session_jira rows OLD would change but production's refs differ from OLD's: left alone. */
  jiraHeld: number;
}

const split = (k: string) => k.split("\0");

/** The sessions whose files yielded `key` on either side. */
function sessionsOf(r: Replay, kind: "j" | "t" | "l", key: string): string[] {
  const k = `${kind}\0${key}`;
  return [...new Set([...(r.old.from.get(k) ?? []), ...(r.next.from.get(k) ?? [])])].sort();
}

/** Compare a replay with production. Reads only. */
export function plan(db: Database, r: Replay): Plan {
  const p: Plan = { jiraDelete: [], jiraRefs: [], tagDelete: [], linkSkill: [], openSkills: [], jiraHeld: 0 };
  const jiraRow = db.query("SELECT refs FROM session_jira WHERE session_id = ? AND key = ?");
  for (const [k, oldRefs] of r.old.jira) {
    const [sessionId, key] = split(k) as [string, string];
    const prod = jiraRow.get(sessionId, key) as { refs: number } | null;
    if (!prod) continue;
    const newRefs = r.next.jira.get(k);
    if (newRefs !== undefined && (newRefs >= oldRefs || prod.refs <= newRefs)) continue;
    if (prod.refs !== oldRefs) {
      p.jiraHeld++;
      continue;
    }
    const sessions = sessionsOf(r, "j", k);
    if (newRefs === undefined) p.jiraDelete.push({ sessionId, key, refs: oldRefs, sessions });
    else p.jiraRefs.push({ sessionId, key, from: oldRefs, to: newRefs, sessions });
  }
  const tagRow = db.query(
    "SELECT 1 AS hit FROM message_tags WHERE message_id = ? AND request_id = ? AND kind = 'skill' AND name = ?",
  );
  for (const k of r.old.tags) {
    if (r.next.tags.has(k)) continue;
    const [messageId, requestId, name] = split(k) as [string, string, string];
    if (tagRow.get(messageId, requestId, name)) {
      p.tagDelete.push({ messageId, requestId, name, sessions: sessionsOf(r, "t", k) });
    }
  }
  const linkRow = db.query("SELECT skill FROM agent_links WHERE tool_use_id = ?");
  for (const [toolUseId, oldSkill] of r.old.links) {
    const to = r.next.links.get(toolUseId) ?? null;
    if (oldSkill === null || oldSkill === to) continue;
    const prod = linkRow.get(toolUseId) as { skill: string | null } | null;
    if (prod?.skill === oldSkill) p.linkSkill.push({ toolUseId, from: oldSkill, to, sessions: sessionsOf(r, "l", toolUseId) });
  }
  const cursorRow = db.query("SELECT offset, open_skills FROM cursors WHERE file = ?");
  for (const b of r.blobFiles) {
    // NEW's cursor describes the bytes the OLD copy was made from only when the
    // file did not grow between the two reads.
    if (!b.next || b.next.size !== b.bytes) continue;
    const to = openSkillsColumn(b.next);
    if (to === b.oldOpen) continue;
    const prod = cursorRow.get(b.file) as { offset: number; open_skills: string | null } | null;
    if (!prod || prod.offset !== b.next.offset || prod.open_skills === to) continue;
    p.openSkills.push({ file: b.file, offset: prod.offset, from: prod.open_skills, to, sessions: [sessionDirOf(b.file)] });
  }
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  p.jiraDelete.sort((a, b) => order(a.sessionId, b.sessionId) || order(a.key, b.key));
  p.tagDelete.sort((a, b) => order(a.messageId, b.messageId) || order(a.name, b.name));
  p.openSkills.sort((a, b) => order(a.file, b.file));
  return p;
}

/**
 * Sessions with a cursor that moved since `before` (offset changed, row added
 * or removed): ingest has read bytes the replay's comparison does not account
 * for, so nothing in them may be changed.
 */
export function movedSessions(db: Database, before: CursorSnapshot): Set<string> {
  const offsetAt = before.columns.indexOf("offset");
  const was = new Map<string, unknown>();
  for (const [file, row] of before.rows) was.set(file, (JSON.parse(row) as unknown[])[offsetAt]);
  const moved = new Set<string>();
  const seen = new Set<string>();
  for (const r of db.query("SELECT file, offset FROM cursors").all() as { file: string; offset: number }[]) {
    seen.add(r.file);
    if (was.get(r.file) !== r.offset) moved.add(sessionDirOf(r.file));
  }
  for (const file of was.keys()) if (!seen.has(file)) moved.add(sessionDirOf(file));
  return moved;
}

/** The serve job's port: `CLAUDE_USAGE_PORT` as scripts/ensure-serve.sh reads it, else the units' 8787. */
export function servePort(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CLAUDE_USAGE_PORT;
  if (raw === undefined || raw === "") return 8787;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`CLAUDE_USAGE_PORT is not a port: ${JSON.stringify(raw)}`);
  return n;
}

/** `lsof -t` pids, or null when lsof cannot run. Exit 1 is lsof's "nothing matched". */
function lsofPids(args: string[]): number[] | null {
  for (const bin of ["lsof", "/usr/sbin/lsof", "/usr/bin/lsof"]) {
    let r: ReturnType<typeof Bun.spawnSync>;
    try {
      r = Bun.spawnSync([bin, "-t", ...args], { stdout: "pipe", stderr: "pipe" });
    } catch {
      continue;
    }
    if (r.exitCode !== 0 && r.exitCode !== 1) return null;
    return [...new Set((r.stdout?.toString() ?? "").split("\n").filter(Boolean).map(Number))];
  }
  return null;
}

/**
 * Why the serve job (or any other ingesting process) looks up, or `[]`: another
 * process with `dbPath` open, or a TCP listener on `port`. Both through lsof,
 * which sees this user's processes; without lsof it reports that it cannot tell.
 */
export function serveRunning(dbPath: string, port: number): string[] {
  const holders = lsofPids(["--", dbPath]);
  const listeners = lsofPids(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
  if (!holders || !listeners) return ["lsof could not run, so nothing can tell whether the serve job is up"];
  const why: string[] = [];
  const others = holders.filter((p) => p !== process.pid);
  if (others.length) why.push(`pid ${others.join(", ")} has ${dbPath} open`);
  if (listeners.length) why.push(`pid ${listeners.join(", ")} listens on port ${port}`);
  return why;
}

export type ServeCheck = (dbPath: string, port: number) => string[];

export function refuseIfServeUp(check: ServeCheck, dbPath: string, port: number, when: string): void {
  const why = check(dbPath, port);
  if (!why.length) return;
  throw new Error(
    `refusing ${when}: ${why.join("; ")}. Stop the serve job first (\`make stop\`) and run again. ` +
      `A Claude session that starts meanwhile can restart it through scripts/ensure-serve.sh.`,
  );
}

export interface Applied {
  jiraDeleted: number;
  jiraRefs: number;
  tagsDeleted: number;
  linksSet: number;
  openSkillsReset: number;
  /** Planned sessions skipped because ingest moved one of their cursors. */
  sessionsSkipped: number;
}

/**
 * Apply a plan in one `BEGIN IMMEDIATE` transaction. `assertIdle` runs under
 * that lock before the first write and after the last, and its throw rolls
 * everything back. Every session with a cursor that moved since `before` is
 * skipped, and every statement repeats the OLD value it was planned against.
 * Returns the counts and, per file, the `open_skills` value written, for
 * `checkCursors`.
 */
export function apply(
  db: Database,
  p: Plan,
  before: CursorSnapshot,
  assertIdle: () => void = () => {},
): Applied & { reset: Map<string, string | null> } {
  const changes = db.query("SELECT changes() AS n");
  const n = () => (changes.get() as { n: number }).n;
  const delJira = db.query("DELETE FROM session_jira WHERE session_id = ? AND key = ? AND refs = ?");
  const updJira = db.query("UPDATE session_jira SET refs = ? WHERE session_id = ? AND key = ? AND refs = ?");
  const delTag = db.query(
    "DELETE FROM message_tags WHERE message_id = ? AND request_id = ? AND kind = 'skill' AND name = ?",
  );
  const setLink = db.query("UPDATE agent_links SET skill = ? WHERE tool_use_id = ? AND skill = ?");
  const setOpen = db.query("UPDATE cursors SET open_skills = ? WHERE file = ? AND offset = ? AND open_skills IS ?");
  const out = { jiraDeleted: 0, jiraRefs: 0, tagsDeleted: 0, linksSet: 0, openSkillsReset: 0, sessionsSkipped: 0,
    reset: new Map<string, string | null>() };
  db.transaction(() => {
    const moved = movedSessions(db, before);
    const skipped = new Set<string>();
    const ok = (sessions: string[]) => {
      const hit = sessions.filter((s) => moved.has(s));
      for (const s of hit) skipped.add(s);
      return !hit.length;
    };
    assertIdle();
    for (const r of p.jiraDelete) {
      if (!ok(r.sessions)) continue;
      delJira.run(r.sessionId, r.key, r.refs);
      out.jiraDeleted += n();
    }
    for (const r of p.jiraRefs) {
      if (!ok(r.sessions)) continue;
      updJira.run(r.to, r.sessionId, r.key, r.from);
      out.jiraRefs += n();
    }
    for (const r of p.tagDelete) {
      if (!ok(r.sessions)) continue;
      delTag.run(r.messageId, r.requestId, r.name);
      out.tagsDeleted += n();
    }
    for (const r of p.linkSkill) {
      if (!ok(r.sessions)) continue;
      setLink.run(r.to, r.toolUseId, r.from);
      out.linksSet += n();
    }
    for (const r of p.openSkills) {
      if (!ok(r.sessions)) continue;
      setOpen.run(r.to, r.file, r.offset, r.from);
      if (n()) out.reset.set(r.file, r.to);
    }
    out.openSkillsReset = out.reset.size;
    out.sessionsSkipped = skipped.size;
    assertIdle();
  }).immediate();
  return out;
}

/** The counts the before/after lines print. */
export function counts(db: Database): Record<string, number | string> {
  const one = (sql: string) => (db.query(sql).get() as { n: number }).n;
  const hosts = db.query("SELECT host, COUNT(*) AS n FROM messages GROUP BY host ORDER BY host").all() as {
    host: string;
    n: number;
  }[];
  return {
    session_jira: one("SELECT COUNT(*) AS n FROM session_jira"),
    message_tags_skill: one("SELECT COUNT(*) AS n FROM message_tags WHERE kind = 'skill'"),
    agent_links_with_skill: one("SELECT COUNT(*) AS n FROM agent_links WHERE skill IS NOT NULL"),
    messages_by_host: hosts.map((h) => `${h.host}=${h.n}`).join(" "),
  };
}

export function planLines(p: Plan): string[] {
  const lines = [
    `Plan: session_jira delete ${p.jiraDelete.length}, refs lowered ${p.jiraRefs.length}; ` +
      `message_tags delete ${p.tagDelete.length}; agent_links skill reset ${p.linkSkill.length}; ` +
      `cursors open_skills reset ${p.openSkills.length}`,
  ];
  if (p.jiraHeld) lines.push(`  (${p.jiraHeld} session_jira rows left alone: production's refs differ from OLD's)`);
  const bySession = new Map<string, string[]>();
  for (const r of p.jiraDelete) bySession.set(r.sessionId, [...(bySession.get(r.sessionId) ?? []), r.key]);
  for (const [sid, keys] of bySession) lines.push(`  DELETE session_jira ${sid}: ${keys.join(", ")}`);
  for (const r of p.jiraRefs) lines.push(`  UPDATE session_jira ${r.sessionId} ${r.key}: refs ${r.from} -> ${r.to}`);
  for (const r of p.tagDelete) lines.push(`  DELETE message_tags ${r.messageId} ${r.requestId || "''"} skill ${r.name}`);
  for (const r of p.linkSkill) lines.push(`  UPDATE agent_links ${r.toolUseId}: skill ${r.from} -> ${r.to ?? "NULL"}`);
  for (const r of p.openSkills) lines.push(`  UPDATE cursors ${r.file}: open_skills ${r.from ?? "NULL"} -> ${r.to ?? "NULL"}`);
  return lines;
}

/** This script's own flags, removed before the shared parser (which rejects unknown ones). */
export function parseOwn(argv: string[]): { dryRun: boolean; since: string; rest: string[] } {
  const rest: string[] = [];
  let dryRun = false;
  let since = DEFAULT_SINCE;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") dryRun = true;
    else if (a === "--since") {
      since = argv[++i] ?? "";
      if (!Number.isFinite(Date.parse(since))) throw new Error(`--since takes an ISO date (got ${JSON.stringify(since)})`);
    } else rest.push(a);
  }
  return { dryRun, since, rest };
}

export function run(argv: string[], log: (line: string) => void = console.log, serveCheck: ServeCheck = serveRunning): void {
  const { dryRun, since, rest } = parseOwn(argv);
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(rest);
  if (!args.config && !args.roots.length) {
    throw new Error("needs --config (or --root with --host), so each root carries its host label");
  }
  const port = servePort();
  refuseIfServeUp(serveCheck, dbPath, port, "before the replay");
  const started = Date.now();
  const sinceMs = Date.parse(since);
  const files = selectFiles(collectFiles(roots, { includeSubagents: true }), sinceMs);
  log(`${dryRun ? "Dry run: " : ""}re-deriving api-request-blob rows in ${dbPath} from ${files.length} files of sessions active since ${since}`);
  const r = replay(files);
  log(`Replayed ${r.files} files, ${r.blobFiles.length} with blob lines (${((Date.now() - started) / 1000).toFixed(1)}s)`);

  if (dryRun) {
    const db = new Database(dbPath, { readonly: true });
    try {
      log(`Counts: ${JSON.stringify(counts(db))}`);
      const p = plan(db, r);
      for (const line of planLines(p)) log(line);
      const moved = movedSessions(db, cursorsBefore);
      const planned = new Set(
        [...p.jiraDelete, ...p.jiraRefs, ...p.tagDelete, ...p.linkSkill, ...p.openSkills].flatMap((x) => x.sessions),
      );
      log(`Sessions with ingest since the replay began (a real run skips them): ${[...planned].filter((s) => moved.has(s)).length}`);
      log("Dry run: nothing written");
    } finally {
      db.close();
    }
    return;
  }
  const store = openStore(dbPath, cfg, null);
  try {
    log(`Before: ${JSON.stringify(counts(store.db))}`);
    const p = plan(store.db, r);
    for (const line of planLines(p)) log(line);
    const { reset, ...done } = apply(store.db, p, cursorsBefore, () =>
      refuseIfServeUp(serveCheck, dbPath, port, "inside the apply transaction; nothing was written"),
    );
    log(`Applied: ${JSON.stringify(done)}`);
    if (done.sessionsSkipped) log(`Skipped ${done.sessionsSkipped} sessions ingest moved since the replay; run again to pick them up`);
    log(`After: ${JSON.stringify(counts(store.db))}`);
    const cursors = checkCursors(cursorsBefore, store.db, reset);
    if (!cursors.ok) throw new Error(cursors.line);
    log(cursors.line);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  try {
    run(process.argv.slice(2));
  } catch (e) {
    console.error(`rederive-api-request: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
