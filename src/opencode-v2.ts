// opencode v2's tables, read as the v1 shapes every opencode reader here
// already parses.
//
// opencode 2.x migrates `opencode.db` IN PLACE on first start: it creates
// `session_v2`, `session_message` and `session_part`, imports the v1 history
// into them once (keeping the v1 message ids), and never writes `session`,
// `message` or `part` again. A database created by 2.x has no v1 tables at all.
//
// THE FROZEN V1 TABLES STAY THE SOURCE FOR EVERY ID THEY HOLD (plan D6), so a
// migrated database yields byte-for-byte the rows it yielded before the
// upgrade. The v2 tables contribute only what v1 lacks: sessions whose id is
// not in `session`, and messages whose id is not in `message`, with their
// parts (`session_part` rows and the message's inline `content[]`).
//
// Each v2 message and part is translated here into the blob v1 would have
// written, so the readers' parsing stays one code path:
//   - assistant: `model.id` -> `modelID`; `tokens` gains a `total`, which is
//     v1's marker that `reasoning` is NOT inside `output` (true of v2: a
//     session's `tokens_output` is the sum of its messages' `output` alone);
//     `path.cwd` <- the session's `directory`; `path.root` <- that directory
//     when the session's `project` is a git one (class A of
//     `opencodeProjectKey`), `/` when its `vcs` is NULL (class B, v1's "no
//     project" spelling), so one directory keys alike on both paths.
//   - user: `data.text` becomes one leading `text` part.
//   - compaction: a user message holding one `compaction` part, as v1 filed
//     one; its summary text is NOT emitted (it restates the session).
//   - system / synthetic / idle: no role, nothing read.
//   - tool parts: `name` -> `tool` (`shell`->`bash`, `subagent`->`task`,
//     `patch`->`apply_patch`); `input.path` and `metadata.files[].file`
//     (both relative to the session directory) -> an absolute `filePath`;
//     `metadata.files[].status` -> `type`; `metadata.sessionID` -> `sessionId`;
//     `state.content[]` text -> `state.output`; `time.{ran|created,completed}`
//     -> `state.time.{start,end}`.
//   - a code-mode `execute` part is followed by one part per call it made
//     (`v2ExecuteCalls`), so its nested shell, write and edit calls are read.

import type { Database } from "bun:sqlite";
import { isAbsolute, resolve } from "node:path";

/**
 * Which generations of opencode's tables this database holds. `v1` needs
 * `session` and `message` (a v1 database missing `part` fails the part reads as
 * it always did); `v2` needs all three v2 tables. A database with neither is not
 * an opencode database, or a half-written one, and reading it as empty would
 * turn a wrong `opencodeDb` path into a pass that reports `read 0` and advances
 * the watermark, so `opencodeSchema` throws for it, as `no such table: session`
 * did before the v2 tables existed. A half schema beside a complete one is read
 * as absent, never as rows.
 */
export interface OpencodeSchema {
  v1: boolean;
  /** `session.time_created` exists. */
  v1SessionCreated: boolean;
  v2: boolean;
}

export function opencodeSchema(db: Database): OpencodeSchema {
  const names = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (r) => r.name,
    ),
  );
  const v1 = names.has("session") && names.has("message");
  const v2 = names.has("session_v2") && names.has("session_message") && names.has("session_part");
  if (!v1 && !v2) {
    throw new Error(
      "not an opencode database: neither session + message nor session_v2 + session_message + session_part",
    );
  }
  return {
    v1,
    v1SessionCreated:
      v1 &&
      (db.query("SELECT name FROM pragma_table_info('session')").all() as { name: string }[]).some(
        (c) => c.name === "time_created",
      ),
    v2,
  };
}

export interface OpencodeSessionRow {
  id: string;
  parent_id: string | null;
  directory: string;
  title: string | null;
  time_created: number | null;
}

/** `session` ∪ `session_v2`, the v1 row winning on a shared id. */
export function readOpencodeSessions(db: Database, schema: OpencodeSchema): OpencodeSessionRow[] {
  const cols = "id, parent_id, directory, title";
  const created = schema.v1SessionCreated ? "time_created" : "NULL AS time_created";
  const v1 = schema.v1
    ? (db.query(`SELECT ${cols}, ${created} FROM session`).all() as OpencodeSessionRow[])
    : [];
  if (!schema.v2) return v1;
  const v2 = db
    .query(
      `SELECT ${cols}, time_created FROM session_v2` +
        (schema.v1 ? " WHERE NOT EXISTS (SELECT 1 FROM session s WHERE s.id = session_v2.id)" : ""),
    )
    .all() as OpencodeSessionRow[];
  return [...v1, ...v2];
}

/** `sessionId`'s row in either generation, the v1 one winning as in `readOpencodeSessions`; null when neither has it. */
export function opencodeSession(
  db: Database,
  schema: OpencodeSchema,
  sessionId: string,
): Pick<OpencodeSessionRow, "time_created"> | null {
  for (const [table, present, created] of [
    ["session", schema.v1, schema.v1SessionCreated ? "time_created" : "NULL AS time_created"],
    ["session_v2", schema.v2, "time_created"],
  ] as const) {
    if (!present) continue;
    const row = db.query(`SELECT ${created} FROM ${table} WHERE id = ? LIMIT 1`).get(sessionId);
    if (row !== null) return row as Pick<OpencodeSessionRow, "time_created">;
  }
  return null;
}

/** The SQL term that keeps a `session_message sm` row only when v1 lacks its id. */
function v2OnlyTerm(schema: OpencodeSchema): string {
  return schema.v1 ? " AND NOT EXISTS (SELECT 1 FROM message m WHERE m.id = sm.id)" : "";
}

/** `MAX(time_updated)` over both message tables — the watermark's source. */
export function opencodeMaxUpdated(db: Database, schema: OpencodeSchema): number {
  let max = 0;
  for (const [table, present] of [
    ["message", schema.v1],
    ["session_message", schema.v2],
  ] as const) {
    if (!present) continue;
    const m = (db.query(`SELECT MAX(time_updated) AS m FROM ${table}`).get() as { m: number | null }).m;
    if (typeof m === "number" && m > max) max = m;
  }
  return max;
}

const JSON_GUARD = (col: string) => `CASE WHEN json_valid(${col}) THEN ${col} ELSE '{}' END`;

function parse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

const finite = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * The SQL term for "the session's project is not a repository": 1 when its
 * `project.vcs` is NULL, 0 for a git project, NULL when the database or the
 * row has no project to ask. Needs `session_v2 s` in scope.
 *
 * opencode 2.x files a non-repository directory as a project of its own with
 * `vcs` NULL (9 probe directories: NULL exactly when not a git repo), where v1
 * filed it under `global` and wrote `path.root = "/"`.
 */
function noVcsTerm(db: Database): string {
  const cols = db.query("SELECT name FROM pragma_table_info('project')").all() as { name: string }[];
  return cols.some((c) => c.name === "vcs")
    ? "(SELECT p.vcs IS NULL FROM project p WHERE p.id = s.project_id)"
    : "NULL";
}

/**
 * A v2 message blob as the v1 `message.data` it stands in for, or null for a
 * type v1 has no role for. `noVcs` (the session's project has `vcs` NULL)
 * writes v1's "no project detected" `path.root = "/"`, so the key goes through
 * `opencodeProjectKey`'s class B as a v1 message in that directory does; a git
 * project, or none known, keeps the directory as the root (class A, walked up
 * to the repository root by `normalizeProject`). The project's `worktree` is
 * not used: for a sandbox checkout it names the main repository, where v1's
 * `path.root` names the sandbox.
 */
export function v2MessageAsV1(type: string, data: any, directory: string | null, noVcs = false): any | null {
  const time = data?.time ?? {};
  if (type === "assistant") {
    const tokens = data?.tokens && typeof data.tokens === "object" ? data.tokens : {};
    const cache = tokens.cache ?? {};
    return {
      role: "assistant",
      ...(typeof data?.model?.id === "string" ? { modelID: data.model.id } : {}),
      ...(typeof data?.model?.providerID === "string" ? { providerID: data.model.providerID } : {}),
      ...(directory ? { path: { root: noVcs ? "/" : directory, cwd: directory } } : {}),
      time,
      tokens: {
        ...tokens,
        total:
          finite(tokens.input) + finite(tokens.output) + finite(tokens.reasoning) +
          finite(cache.read) + finite(cache.write),
      },
      ...(typeof data?.cost === "number" ? { cost: data.cost } : {}),
    };
  }
  if (type === "user") return { role: "user", time };
  if (type === "compaction") return { role: "user", time, compaction: true };
  return null;
}

const V2_TOOL_NAMES: Record<string, string> = { shell: "bash", subagent: "task", patch: "apply_patch" };

/**
 * v2's `metadata.files[].status` as v1's `type`. 2.4.2's schema enumerates
 * `added | deleted | modified`; a moved file is `modified` under its NEW name
 * (probe: `*** Move to: pages/moved.md` -> `file: "pages/moved.md"`). `moved`
 * is the spelling 2.4.2 gives a v1 `move` it reads back, so it maps too.
 */
const V2_FILE_STATUS: Record<string, string> = { added: "add", modified: "update", deleted: "delete", moved: "move" };

function absoluteIn(file: string, directory: string | null): string | null {
  if (isAbsolute(file)) return file;
  return directory && isAbsolute(directory) ? resolve(directory, file) : null;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text);
  return texts.length ? texts.join("\n") : undefined;
}

/**
 * A v2 part blob as the v1 `part.data` it stands in for. `clock` supplies a
 * text part's `time` (v2 text parts carry none): v1 readers treat a text part
 * without `time.end` as still streaming.
 */
export function v2PartAsV1(
  p: any,
  directory: string | null,
  clock: { start: number | null; end: number | null },
): any {
  if (!p || typeof p !== "object") return p;
  if (p.type !== "tool") {
    if (p.time || (clock.start === null && clock.end === null)) return p;
    return {
      ...p,
      time: { ...(clock.start !== null ? { start: clock.start } : {}), ...(clock.end !== null ? { end: clock.end } : {}) },
    };
  }
  if (typeof p.tool === "string") return p; // already v1-shaped
  const name = typeof p.name === "string" ? p.name : "";
  const st = p.state && typeof p.state === "object" ? p.state : {};
  const input = st.input && typeof st.input === "object" ? { ...st.input } : st.input;
  if (input && typeof input === "object") {
    // `input.path` is relative to the session directory, like `metadata.files[]`.
    if (input.filePath === undefined && typeof input.path === "string") {
      const abs = absoluteIn(input.path, directory);
      if (abs) input.filePath = abs;
    }
    if (input.subagent_type === undefined && typeof input.agent === "string") input.subagent_type = input.agent;
  }
  const metadata = st.metadata && typeof st.metadata === "object" ? { ...st.metadata } : st.metadata;
  if (metadata && typeof metadata === "object") {
    if (metadata.sessionId === undefined && typeof metadata.sessionID === "string")
      metadata.sessionId = metadata.sessionID;
    if (Array.isArray(metadata.files)) {
      metadata.files = metadata.files.map((f: any) => {
        if (!f || typeof f !== "object" || typeof f.filePath === "string" || typeof f.file !== "string") return f;
        const abs = absoluteIn(f.file, directory);
        const type = f.type ?? V2_FILE_STATUS[f.status];
        return { ...f, ...(abs ? { filePath: abs } : {}), ...(type !== undefined ? { type } : {}) };
      });
    }
  }
  const t = p.time ?? {};
  const start = typeof t.ran === "number" ? t.ran : t.created;
  const output = typeof st.output === "string" ? st.output : contentText(st.content);
  const error =
    typeof st.error === "string" ? st.error : typeof st.error?.message === "string" ? st.error.message : st.error;
  return {
    type: "tool",
    ...(typeof p.id === "string" ? { callID: p.id } : {}),
    tool: V2_TOOL_NAMES[name] ?? name,
    v2: true,
    state: {
      ...st,
      input,
      ...(metadata !== undefined ? { metadata } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(error !== undefined ? { error } : {}),
      time: st.time ?? { ...(start !== undefined ? { start } : {}), ...(t.completed !== undefined ? { end: t.completed } : {}) },
    },
  };
}

/**
 * The calls a code-mode `execute` part made (`tools.shell(...)`, `tools.write(...)`),
 * each as the v1 tool part a top-level call would have been. 2.4.2 records them
 * in `state.metadata.toolCalls` as `{tool, status: running|completed|error,
 * input}` only: no output, time or id of their own. So each nested call takes
 * the `execute` part's time, a `callID` of `<execute id>#<index>`, and the
 * `execute`'s combined output as its result text, which is the only result v2
 * keeps. A nested call that threw is `status: "error"`, which v1 readers
 * already treat as failed.
 *
 * Each carries `nested: true`, because that shared text is not the one call's
 * result: 2.4.2's `tools.shell` returns a non-zero `exitCode` without
 * throwing, so a failed `gh pr merge` stays `completed`, and the text may name
 * every child the execute started. So the pipeline mints no merge result from
 * a nested call and reads no child id from its text, and the touches reader
 * counts an execute and its nested calls as one part.
 */
export function v2ExecuteCalls(
  p: any,
  directory: string | null,
  clock: { start: number | null; end: number | null },
): any[] {
  if (p?.type !== "tool" || p.name !== "execute" || typeof p.tool === "string") return [];
  const st = p.state && typeof p.state === "object" ? p.state : {};
  const calls = st.metadata?.toolCalls;
  if (!Array.isArray(calls)) return [];
  const output = typeof st.output === "string" ? st.output : contentText(st.content);
  const out: any[] = [];
  calls.forEach((c: any, i: number) => {
    if (!c || typeof c !== "object" || typeof c.tool !== "string" || !c.tool) return;
    const status = c.status === "completed" || c.status === "error" ? c.status : "running";
    const nested = {
      type: "tool",
      ...(typeof p.id === "string" ? { id: `${p.id}#${i}` } : {}),
      name: c.tool,
      state: {
        status,
        input: c.input && typeof c.input === "object" ? c.input : {},
        ...(status !== "running" && output !== undefined ? { output } : {}),
      },
      time: p.time,
    };
    out.push({ ...v2PartAsV1(nested, directory, clock), nested: true });
  });
  return out;
}

/** One part of a v2-only message, translated. */
export interface V2Part {
  /** `<message id>/p<ordinal>` for a `session_part` row, `/c<index>` for inline content, `/text` for a user's text. */
  id: string;
  messageId: string;
  sessionId: string;
  role: "user" | "assistant";
  msgTimeCreated: number;
  msgTimeUpdated: number;
  /** The part row's own `time_created`, else the message's. */
  timeCreated: number;
  /** v1-shaped message blob. */
  message: any;
  /** v1-shaped part blob. */
  data: any;
  /**
   * Bytes of the stored blob this part came from (inline parts: of the part's
   * JSON; an `execute`'s nested calls: of the translated part's JSON).
   */
  bytes: number;
}

/**
 * An `execute` part's nested calls, as parts after it (`/x<index>`). Each is
 * charged its own JSON's bytes: it carries the execute's whole output, so N
 * calls materialise ~N copies of it, which the drill-down's budget must count.
 */
function* nestedParts(
  base: Omit<V2Part, "id" | "timeCreated" | "data" | "bytes">,
  id: string,
  timeCreated: number,
  p: any,
  directory: string | null,
  clock: { start: number | null; end: number | null },
): Generator<V2Part> {
  const calls = v2ExecuteCalls(p, directory, clock);
  for (let i = 0; i < calls.length; i++) {
    yield { ...base, id: `${id}/x${String(i).padStart(3, "0")}`, timeCreated, data: calls[i], bytes: Buffer.byteLength(JSON.stringify(calls[i])) };
  }
}

/**
 * The parts of every v2-only message matching the filter, in
 * `(message time_created, seq, ordinal)` order. Streams messages; finalizes its
 * statements however the consumer stops.
 */
export function* readV2OnlyParts(
  db: Database,
  schema: OpencodeSchema,
  filter: { since?: number; upTo?: number; sessionId?: string },
): Generator<V2Part> {
  if (!schema.v2) return;
  const where: string[] = ["sm.type IN ('assistant', 'user', 'compaction')"];
  const params: Record<string, string | number> = {};
  if (filter.since !== undefined) {
    where.push("sm.time_updated > $since");
    params.$since = filter.since;
  }
  if (filter.upTo !== undefined) {
    where.push("sm.time_updated <= $upTo");
    params.$upTo = filter.upTo;
  }
  if (filter.sessionId !== undefined) {
    where.push("sm.session_id = $sid");
    params.$sid = filter.sessionId;
  }
  const messages = db.prepare(
    `SELECT sm.id, sm.session_id, sm.type, sm.time_created, sm.time_updated, sm.data, s.directory,
            ${noVcsTerm(db)} AS no_vcs
       FROM session_message sm LEFT JOIN session_v2 s ON s.id = sm.session_id
      WHERE ${where.join(" AND ")}${v2OnlyTerm(schema)}
      ORDER BY sm.time_created, sm.seq, sm.id`,
  );
  const partsOf = db.prepare(
    `SELECT ordinal, time_created, data, length(CAST(data AS BLOB)) AS n
       FROM session_part WHERE message_id = ? ORDER BY ordinal`,
  );
  try {
    for (const m of messages.iterate(params) as Iterable<{
      id: string;
      session_id: string;
      type: string;
      time_created: number;
      time_updated: number;
      data: string;
      directory: string | null;
      no_vcs: number | null;
    }>) {
      const raw = parse(m.data);
      const message = v2MessageAsV1(m.type, raw, m.directory, m.no_vcs === 1);
      if (!message) continue;
      const role = message.role as "user" | "assistant";
      const base = {
        messageId: m.id,
        sessionId: m.session_id,
        role,
        msgTimeCreated: m.time_created,
        msgTimeUpdated: m.time_updated,
        message,
      };
      // A part is finished only when its message is: v2 text parts carry no
      // `time` and are rewritten while the message streams, so an unfinished
      // message's text gets no `time.end` (the readers' streaming test).
      const done = typeof raw?.time?.completed === "number" ? raw.time.completed : null;
      if (m.type === "compaction") {
        yield { ...base, id: `${m.id}/compaction`, timeCreated: m.time_created, data: { type: "compaction" }, bytes: 0 };
        continue;
      }
      if (role === "user" && typeof raw?.text === "string" && raw.text) {
        yield {
          ...base,
          id: `${m.id}/text`,
          timeCreated: m.time_created,
          data: { type: "text", text: raw.text },
          bytes: Buffer.byteLength(raw.text),
        };
      }
      for (const r of partsOf.all(m.id) as { ordinal: number; time_created: number; data: string; n: number }[]) {
        const p = parse(r.data);
        if (!p) continue;
        const id = `${m.id}/p${String(r.ordinal).padStart(6, "0")}`;
        const clock = { start: r.time_created, end: done };
        yield { ...base, id, timeCreated: r.time_created, data: v2PartAsV1(p, m.directory, clock), bytes: r.n };
        yield* nestedParts(base, id, r.time_created, p, m.directory, clock);
      }
      const inline = Array.isArray(raw?.content) ? raw.content : [];
      for (let i = 0; i < inline.length; i++) {
        const p = inline[i];
        if (!p || typeof p !== "object") continue;
        const id = `${m.id}/c${String(i).padStart(6, "0")}`;
        const clock = { start: m.time_created, end: done };
        yield {
          ...base,
          id,
          timeCreated: m.time_created,
          data: v2PartAsV1(p, m.directory, clock),
          bytes: Buffer.byteLength(JSON.stringify(p)),
        };
        yield* nestedParts(base, id, m.time_created, p, m.directory, clock);
      }
    }
  } finally {
    messages.finalize();
    partsOf.finalize();
  }
}

/** v2-only assistant messages updated past `since`, as v1 `message` rows. */
export function readV2OnlyAssistantMessages(
  db: Database,
  schema: OpencodeSchema,
  since: number,
): { id: string; session_id: string; time_created: number; time_updated: number; data: string }[] {
  if (!schema.v2) return [];
  const rows = db
    .query(
      `SELECT sm.id, sm.session_id, sm.time_created, sm.time_updated, sm.data, s.directory,
              ${noVcsTerm(db)} AS no_vcs
         FROM session_message sm LEFT JOIN session_v2 s ON s.id = sm.session_id
        WHERE sm.type = 'assistant' AND sm.time_updated > ?${v2OnlyTerm(schema)}
        ORDER BY sm.time_updated, sm.id`,
    )
    .all(since) as {
    id: string;
    session_id: string;
    time_created: number;
    time_updated: number;
    data: string;
    directory: string | null;
    no_vcs: number | null;
  }[];
  const out = [];
  for (const r of rows) {
    const raw = parse(r.data);
    if (!raw) continue;
    out.push({
      id: r.id,
      session_id: r.session_id,
      time_created: r.time_created,
      time_updated: r.time_updated,
      data: JSON.stringify(v2MessageAsV1("assistant", raw, r.directory, r.no_vcs === 1)),
    });
  }
  return out;
}

/** A `<background-result>` the launching session received, and when it arrived. */
export interface V2SubagentReport {
  text: string;
  /**
   * The report row's `session_message.time_created`: the column is NOT NULL and
   * is set once at insert, where `time_updated` can move and `data.time.created`
   * is only a copy of it (equal on every synthetic row read 2026-11-27).
   */
  timeCreated: number;
}

/**
 * A v2 subagent's report: a completed `<background-result>` the launching
 * session received for `childId` (a v2 `subagent` call returns "working in the
 * background" at once; the report arrives later as a `synthetic` message). A
 * child given a follow-up reports again, so the newest report for which
 * `hasVerdict` holds wins, else the newest: a verdict-less follow-up does not
 * erase the verdict before it, as the last closing line wins in a Claude
 * transcript. The run is stamped at the chosen report's `time_created`.
 */
export function v2SubagentReport(
  db: Database,
  schema: OpencodeSchema,
  sessionId: string,
  childId: string,
  hasVerdict: (text: string) => boolean = () => false,
): V2SubagentReport | null {
  if (!schema.v2) return null;
  const rows = db
    .query(
      `SELECT data, time_created FROM session_message
        WHERE session_id = ? AND type = 'synthetic'
          AND json_extract(${JSON_GUARD("data")}, '$.metadata.childID') = ?
          AND json_extract(${JSON_GUARD("data")}, '$.metadata.state') = 'completed'
        ORDER BY seq DESC`,
    )
    .all(sessionId, childId) as { data: string; time_created: number }[];
  let newest: V2SubagentReport | null = null;
  for (const row of rows) {
    const text = parse(row.data)?.text;
    if (typeof text !== "string" || !text) continue;
    const report = { text, timeCreated: row.time_created };
    if (hasVerdict(text)) return report;
    newest ??= report;
  }
  return newest;
}

/**
 * The completed subagent reports written past `since`, as (launching session,
 * child) pairs: the trigger that mints a run whose launch the window no longer
 * reaches (the launching part's message stops updating when its turn ends).
 */
export function v2SubagentReportsSince(
  db: Database,
  schema: OpencodeSchema,
  since: number,
): { sessionId: string; childId: string }[] {
  if (!schema.v2) return [];
  return db
    .query(
      `SELECT DISTINCT session_id AS sessionId,
              json_extract(${JSON_GUARD("data")}, '$.metadata.childID') AS childId
         FROM session_message
        WHERE type = 'synthetic' AND time_updated > ?
          AND json_extract(${JSON_GUARD("data")}, '$.metadata.state') = 'completed'
          AND typeof(json_extract(${JSON_GUARD("data")}, '$.metadata.childID')) = 'text'
        ORDER BY session_id, childId`,
    )
    .all(since) as { sessionId: string; childId: string }[];
}
