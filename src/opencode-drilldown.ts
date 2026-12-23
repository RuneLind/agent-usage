// The drill-down's transcript reader for opencode sessions — the half of the
// session page that, until this module existed, answered `no-transcript` for
// every opencode row the dashboard held.
//
// WHY A SECOND READER AND NOT A PARAMETER ON `transcripts.ts`. Every collector
// in that file streams a Claude JSONL transcript: one entry per line, a
// `message.content[]` of typed blocks, `tool_use` paired with a later
// `tool_result` by id. opencode stores the same story as ROWS — `part`, one row
// per block, already ordered and already paired (a tool call and its result are
// one row, `state.input` and `state.output`). There is no line format to share,
// so what the two halves share is the ENVELOPE, not the parse: everything here
// produces the exact shapes `transcripts.ts` produces (`SessionPrompt`,
// `AgentStep`, `MainLoopFeed`), so the client renders an opencode session
// through the renderer it already has, unchanged.
//
// READ-ONLY, THROUGH `openOpencodeDb`. This is opencode's live database and the
// dashboard is a guest in it; the ingest module owns the single read-only opener
// and the reasons it is built the way it is, and this module reuses it rather
// than opening a second way.
//
// SCOPE IS THE ROOT SESSION'S OWN PARTS. An opencode subagent is a SEPARATE
// `session` row (where a Claude subagent shares its parent's session id and is
// told apart by `agent_id`), and the ingest attributes a child's usage rows to
// the root. So `part.session_id = <root>` is exactly the Claude side's
// `agent_id IS NULL` main-loop discriminator, spelled in opencode's schema: the
// main loop's prose and tools, with the subagents' left to the per-agent panel
// — which this PR does not serve for opencode (see `docs/session-drilldown.md`).
// A fork's copies of another session's turns are left out (`copiedByFork`).

import { Database, type Statement } from "bun:sqlite";
import { basename } from "node:path";
import { isForkCopy, openOpencodeDb, timestampMs } from "./opencode-ingest";
import {
  type AgentFileOps,
  type AgentStep,
  capField,
  capPromptText,
  capStepText,
  commonDirPrefix,
  extractHandoffFence,
  HANDOFF_FENCE_PREFILTER,
  type MainLoopFeed,
  normalizeRawPath,
  PROMPT_LIST_MAX,
  PROMPT_TEXT_MAX,
  REPLY_TEXT_MAX,
  type SessionPrompt,
  STEP_PREVIEW_MAX,
  STEP_SAY_MAX,
  STEP_TEXT_BUDGET,
} from "./transcripts";
import { SKILL_FOOTER_RE } from "./session-files";
import { opencodeSchema, opencodeSession, readV2OnlyParts, type V2Part } from "./opencode-v2";

/** A v2-only message's part (`opencode-v2.ts`) in the v1 SQL's row shape. */
function v2PartRow(p: V2Part): PartRow {
  return {
    id: p.id,
    message_id: p.messageId,
    time_created: p.timeCreated,
    msg_time_created: p.msgTimeCreated,
    msg_clock: p.message?.time?.created,
    role: p.role,
    data: JSON.stringify(p.data),
    n: p.bytes,
  };
}

/**
 * Bytes of `part.data` one drill-down request will read for one session.
 *
 * BYTES, and it BOUNDS the read: the query is stepped and the walk breaks at the
 * cap, so what is past it is never fetched — a budget checked after `.all()`
 * had already materialised what it declined. Bytes are `length(CAST(data AS
 * BLOB))`; bare `length()` on a TEXT column counts characters, 0.61% under the
 * true size on this corpus.
 *
 * A GUARD, NOT A ROUTINE CUT, and the measurement is what makes that claim
 * rather than the number: on the live database 2026-09-01 the whole `part` table
 * is 65.8 MB across 26,172 rows, and the LARGEST single session is 6.1 MB
 * (1,298 parts) — so this leaves 2.6x headroom over the worst session that
 * exists. It is the same 16 MiB `MAIN_LOOP_BYTE_BUDGET` gives a Claude main-loop
 * feed, deliberately: the two feeds render in the same sheet and a reader should
 * not find one of them silently richer than the other.
 *
 * Spent OLDEST-FIRST, so what a BYTE squeeze drops is the NEWEST history and
 * what comes back is a PREFIX of the session. That is the main-loop feed's rule
 * (a feed that opens mid-session is unreadable), and the Claude reader cannot
 * share it: its budget is spent across FILES, newest first.
 *
 * THE COUNT CAP IS A DIFFERENT RULE, and saying so is the point — an earlier
 * version of this note claimed one prefix rule for every consumer, which the
 * code never implemented. `PROMPT_LIST_MAX` keeps the NEWEST prompts, exactly as
 * `collectSessionPrompts` sheds, and the reason is cost rather than symmetry:
 * shed history whose rows land BEFORE the first kept prompt is reported as
 * `preFirstPrompt`, which the client renders; shed history AFTER the last kept
 * one would silently inflate that prompt's bucket with work it did not cause.
 * So the byte budget yields a prefix and the count cap yields a suffix, and the
 * two are documented apart because they are apart.
 */
export const OPENCODE_PART_BYTE_BUDGET = 16 * 1024 * 1024;

/** One `part` row, parsed, with the role of the message it hangs off. */
export interface OpencodePart {
  /** `prt_<sortable-ULID>` — the within-message order. */
  id: string;
  messageId: string;
  role: "user" | "assistant";
  /** `json_extract(data,'$.type')`: `text`, `tool`, `reasoning`, `step-start`, … */
  type: string;
  /** ISO instant, from the blob's own clock where it has one. */
  ts: string;
  /** The parsed blob. */
  data: any;
}

/** What one session's part read could and could not get. */
export interface OpencodeSessionRead {
  /**
   * The session is in opencode's database. False means the row the dashboard
   * holds outlived its source (opencode deleted the session), and every caller
   * degrades to the same `available: false` envelope it served before this
   * module existed.
   */
  found: boolean;
  /** Ascending: message time, then message id, then part id. */
  parts: OpencodePart[];
  /** The byte budget ran out — the NEWEST parts were never read. */
  byBytes: boolean;
}

interface PartRow {
  id: string;
  message_id: string;
  /** `part.time_created` — the LAST resort, see the fallback chain below. */
  time_created: number;
  /** `message.time_created` — the trustworthy clock, and the read's own order. */
  msg_time_created: number;
  /** `message.data.time.created` — the clock the ingest dates a usage row by. */
  msg_clock: unknown;
  role: string;
  data: string;
  /** `length(CAST(data AS BLOB))` — BYTES, see the budget's own note. */
  n: number;
}

/**
 * Read one session's parts out of opencode's database.
 *
 * `db` is injectable ONLY so tests can hand in an already-open fixture handle;
 * every caller in `routes.ts` passes a path and gets the read-only open.
 *
 * ORDERING IS `(m.time_created, m.id, p.id)`. Within a message the part id is
 * the order (a sortable ULID; verified on the live database against
 * `time_created` with 0 violations), and between messages opencode's own
 * `message_session_time_created_id_idx` is the order. Deliberately NOT
 * `p.time_created`: a tool part is written when the call is ISSUED and updated
 * when it returns, so two parts of one message can carry timestamps that
 * disagree with the sequence the model actually produced.
 *
 * SKIP-DON'T-THROW, the ingest reader's policy, for the same reason: this is a
 * database we do not own. The `CASE WHEN json_valid` guard is the ingester's
 * exactly — SQLite's `json_extract` RAISES on a malformed blob rather than
 * returning NULL, so one truncated row would abort the whole read in SQL, where
 * the `JSON.parse` guard below could never see it.
 *
 * `.iterate()`, NOT `.all()`, and that is the difference between the budget
 * bounding the read and merely describing it: `.all()` materialises every part
 * of the session — 6.1 MB for the largest live one — and only then walks it, so
 * a cap applied afterwards has already paid for what it refuses. Stepping the
 * statement and breaking means the rows past the cap are never read at all,
 * which is what the docstring on `OPENCODE_PART_BYTE_BUDGET` claims. A fork's
 * copied parts (`copiedByFork`) are stepped over and charged nothing, so they
 * cannot squeeze out the fork's own turns.
 *
 * ...and that break is exactly what `db.query()` cannot survive, which is why
 * the walk is `prepare()`d and FINALIZED in the `finally` below. Measured on bun
 * 1.3.10: `query()` caches by SQL text and hands every caller the SAME statement
 * object, so one left mid-step by a break is handed on as it stands — a second
 * squeezed read of one session on ONE handle throws `bad parameter or other API
 * misuse`, and so does a full read after it. Closing the iterator does not undo
 * it (`iterate()`'s `return()` leaves the statement in the same state); only
 * finalizing does. And finalizing what `query()` returned would be finalizing
 * the CACHE'S object — anything else already holding it gets `Statement has
 * finalized` — so the statement this one throws away has to be its own.
 *
 * No caller met the throw yet: `routes.ts` opens a handle per request, and its
 * `catch` would have turned it into a silent "no transcript" on the page rather
 * than an error anyone could see.
 */
export function readOpencodeSessionParts(
  dbPath: string,
  sessionId: string,
  opts: { byteBudget?: number; db?: Database } = {},
): OpencodeSessionRead {
  const budget = opts.byteBudget ?? OPENCODE_PART_BYTE_BUDGET;
  const db = opts.db ?? openOpencodeDb(dbPath);
  const parts: OpencodePart[] = [];
  let spent = 0;
  let byBytes = false;
  /** The walk's own statement, finalized below however the walk ends. */
  let walk: Statement | null = null;
  try {
    const schema = opencodeSchema(db);
    const session = opencodeSession(db, schema, sessionId);
    if (!session) return { found: false, parts: [], byBytes: false };
    walk = !schema.v1 ? null : db
      .prepare(
        // `length(CAST(p.data AS BLOB))` is BYTES; bare `length()` on a TEXT
        // column is CHARACTERS, which is what this used to spend and is not what
        // anything here promises. The gap is 0.61% on the live corpus (65.78 M
        // characters against 66.19 M bytes) — small, and still the difference
        // between a bound that holds and one that drifts with the content.
        `SELECT p.id, p.message_id, p.time_created, p.data,
                length(CAST(p.data AS BLOB)) AS n,
                m.time_created AS msg_time_created,
                json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                             '$.time.created') AS msg_clock,
                json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                             '$.role') AS role
           FROM part p JOIN message m ON m.id = p.message_id
          WHERE p.session_id = ?
          ORDER BY m.time_created, m.id, p.id`,
      );
    // v1 parts first, then the v2-only messages' (a session migrated mid-way
    // continues in v2 after its v1 history).
    function* rows(): Generator<PartRow> {
      if (walk) yield* walk.iterate(sessionId) as Iterable<PartRow>;
      for (const p of readV2OnlyParts(db, schema, { sessionId })) yield v2PartRow(p);
    }
    for (const r of rows()) {
      if (copiedByFork(r, session.time_created)) continue;
      if (spent + r.n > budget) {
        byBytes = true;
        break;
      }
      spent += r.n;
      const part = partFromRow(r);
      if (part) parts.push(part);
    }
  } finally {
    // Before the close, and before any rethrow: an injected handle outlives this
    // call and must not keep a half-stepped statement.
    walk?.finalize();
    if (!opts.db) db.close();
  }
  return { found: true, parts, byBytes };
}

/**
 * Whether the row hangs off a message a fork copied from another session. Such
 * a turn belongs to the session it ran in, as a Claude fork's replayed lines do
 * (`entry.sessionId === sessionId`), and the ingest does not store its usage row,
 * so its prompt would read $0.00. Dated exactly as `readOpencodeUsage` dates it.
 */
function copiedByFork(r: PartRow, sessionCreated: unknown): boolean {
  const created = timestampMs(r.msg_clock) ?? timestampMs(r.msg_time_created);
  return created !== null && isForkCopy(created, sessionCreated);
}

/** One `part` row as an `OpencodePart`, or null for a row no reader serves. */
function partFromRow(r: PartRow): OpencodePart | null {
  if (r.role !== "user" && r.role !== "assistant") return null;
  let data: any;
  try {
    data = JSON.parse(r.data);
  } catch {
    // One corrupt blob is one missing step, not a failed drill-down.
    return null;
  }
  const type = typeof data?.type === "string" ? data.type : "";
  if (!type) return null;
  // The blob's own clock where it has one — a `text`/`reasoning` part's
  // `time.start`, a tool's `state.time.start` — then the MESSAGE's column,
  // and only then the part's. Every step goes through the ingest reader's
  // range check, so an out-of-range value falls back instead of throwing out
  // of `toISOString()`.
  //
  // THE MESSAGE COLUMN OUTRANKS THE PART COLUMN, and it is the fix for a
  // measured defect rather than a preference. `part.time_created` is not a
  // conversation clock: 731 rows on the live database (2026-09-01) share the
  // single value 1772440973445 (2026-03-02T08:42:53Z) left by a bulk
  // migration, and a user `text` part almost never carries a blob clock (431
  // of 455), so that column was what stamped 46 of 310 served prompts. Three
  // sessions showed every per-prompt cost as $0.00 with all of the spend in
  // `preFirstPrompt`, because a prompt dated after its own session's usage
  // rows opens no window (worst: 25 prompts and $1.14 misfiled).
  // `m.time_created` is the key this read already ORDERS by and the one
  // opencode itself renders, so preferring it costs nothing and is the same
  // clock the ingest prices a row at (`opencode-ingest.ts`).
  //
  // The two BLOB clocks stay ahead of it because they are finer and correct
  // where they exist: an assistant turn is one `message` whose parts really
  // are seconds apart, and the fixture pins that a `time.start` still wins.
  const ms =
    timestampMs(data?.time?.start) ??
    timestampMs(data?.state?.time?.start) ??
    timestampMs(r.msg_time_created) ??
    timestampMs(r.time_created);
  return {
    id: r.id,
    messageId: r.message_id,
    role: r.role,
    type,
    // A part with no usable clock at all still renders; it inherits nothing
    // and sorts where the query put it, which is the sequence that matters.
    ts: ms === null ? "" : new Date(ms).toISOString(),
    data,
  };
}

/** Text of a `text` part, or `""` for anything else. */
function partText(p: OpencodePart): string {
  return p.type === "text" && typeof p.data?.text === "string" ? p.data.text : "";
}

/**
 * One user `text` part as a TYPED turn, or null when nothing was typed in it.
 *
 * The opencode analogue of `parse.ts`'s `userPromptFromEntry`, and it exists for
 * the same reason: a harness files plenty under `role: user` that no person
 * wrote, and serving those as prompts makes the drill-down's most prominent
 * field — the session's opening prompt — a lie. Measured before this filtered:
 * 32 of 310 served prompts (10.3%) were machine text.
 *
 * Two markers, both structural, both measured; deliberately NOT a similarity or
 * length heuristic, because the corpus is full of long PASTED briefs that a
 * heuristic mangles:
 *
 *  1. **A bracket-prefixed block is injected.** `[BACKGROUND TASK COMPLETED]`,
 *     `[search-mode]`, `[SYSTEM REMINDER - TODO CONTINUATION]`,
 *     `[hivemind message from …]`. 44 of 455 live user text parts start with
 *     `[`, and all 44 are machine text — the same bet the Claude reader takes on
 *     a collapsed `<`, one alphabet over. A typed turn that opens with a bracket
 *     is the accepted cost, and it is why the marker is the FIRST character
 *     rather than a bracket anywhere.
 *  2. **A skill expansion is the skill body plus opencode's footer.** What
 *     follows the footer is what the user typed, so the turn comes back as
 *     `/<skill>` — plus that tail when there is one — which is exactly the rule
 *     the Claude side's command envelope follows and the rule the `subtask`
 *     branch below already follows: a command turn renders as TYPED.
 *
 * WHAT IS DELIBERATELY NOT RECOVERED, stated rather than half-done: opencode
 * also expands COMMANDS that carry no footer (`# /graphify`, `# Squash PR
 * Message`), and those are indistinguishable from a pasted document — the only
 * candidate signal, a leading markdown heading, also fires on real pasted
 * prose. 6 live prompts still show their expanded body for that reason. Guessing
 * at them would cost the pasted briefs, which are the ones a reader most needs
 * verbatim.
 */
export function opencodeTypedTurn(text: string): { kind: "prompt" | "command"; text: string } | null {
  if (!text) return null;
  if (text.trimStart().startsWith("[")) return null;
  // THE LAST FOOTER, not the first. A prompt that quotes a skill file carries a
  // footer inside the paste as well, and the first match then made the "typed
  // tail" the rest of that pasted document under the quoted skill's name. No
  // live part has that shape: 24 of the database's 2,344 text parts carry the
  // footer and every one carries it exactly once. So the last match is the SAFE
  // rule rather than a measured miss — what opencode appends is always last, and
  // what the user typed always follows it.
  const matches = [...text.matchAll(SKILL_FOOTER_RE)];
  const m = matches[matches.length - 1];
  if (m) {
    const name = basename(m[1]!);
    // A footer whose base directory names no skill says nothing about what was
    // typed, so the part falls through and is served as it stands. `..` belongs
    // in that list for the same reason `.` does: `basename` yields it verbatim,
    // and `/..` is not a command anyone ran.
    if (name && name !== "/" && name !== "." && name !== "..") {
      const typed = text.slice(m.index + m[0]!.length).trim();
      return { kind: "command", text: typed ? `/${name} ${typed}` : `/${name}` };
    }
  }
  return { kind: "prompt", text };
}

/** What `/api/session-prompts` needs from an opencode session. */
export interface OpencodePrompts {
  prompts: SessionPrompt[];
  /** The part budget ran out — the NEWEST history was never read. */
  byBytes: boolean;
  /** Prompts were dropped to stay under `PROMPT_LIST_MAX`. */
  byCount: boolean;
}

/**
 * The session's typed prompts, each with the model's closing prose.
 *
 * ONE PROMPT PER USER MESSAGE, not per text part: opencode files an attached
 * file or a pasted block as its own part of the same message, and two rows in
 * the drill-down for one thing the user pressed enter on would be wrong. The
 * message's text parts are joined with a blank line, which is how they were
 * composed.
 *
 * `kind: "command"` has two sources, both rendering as TYPED rather than as the
 * template they expanded to (the Claude side's rule): opencode's `subtask` part,
 * an agent invocation carrying the command's name and its expanded prompt, and a
 * text part carrying a SKILL EXPANSION — see `opencodeTypedTurn`, which also
 * drops the machine-injected blocks opencode files under `role: user`. A user
 * message left with nothing typed after that is skipped outright: there was
 * nothing typed.
 *
 * `reply` is the LAST assistant text part before the NEXT USER MESSAGE — the
 * same "usually how it signed off, but on an interrupted turn whatever
 * narration it reached" contract `SessionPrompt.reply` documents, and null when
 * the turn produced no prose at all.
 *
 * "Before the next user MESSAGE" is the whole of it, including a message that
 * produced no prompt: an attachment-only or compaction-only turn ends the
 * window just as a typed one does. Measured before that was true here: 15 such
 * messages across 11 live sessions, each one hanging the model's answer to an
 * invisible message under the prompt above it.
 */
export function opencodePrompts(read: OpencodeSessionRead): OpencodePrompts {
  const collected: SessionPrompt[] = [];
  // The message currently being accumulated, and the prompt its turn feeds.
  let msgId = "";
  let texts: string[] = [];
  let command: string | null = null;
  /** A text part of this message came back as a command (a skill expansion). */
  let typedCommand = false;
  let ts = "";
  /**
   * The prompt an assistant text part is currently the reply TO — null between
   * a message that typed nothing and the next one that did.
   *
   * Explicit, rather than "the last prompt in `collected`": those two differ by
   * exactly the case above, and the list's tail is the answer that renders
   * plausibly and is wrong.
   */
  let replyTo: SessionPrompt | null = null;
  /**
   * The message id that produced the last prompt in `collected`.
   *
   * Kept because a message and a prompt are not the same thing: a user message
   * can produce none (an attachment, a machine-injected block), so "the message
   * the read stopped in" and "the message the last prompt came from" are
   * different questions. The byte-squeeze flag at the bottom needs the second.
   */
  let lastPromptMsgId = "";

  /**
   * Close the open user message.
   *
   * Three outcomes, and they are three because the reply window depends on
   * which: `undefined` — nothing was open, leave the window alone; `null` — a
   * user message that typed nothing, which CLOSES the window; a prompt — the
   * new window. Returned rather than assigned in here so the caller does the
   * assigning, which is also what lets the compiler see it.
   */
  const flush = (): SessionPrompt | null | undefined => {
    if (!msgId) return undefined;
    const raw = texts.length ? texts.join("\n\n") : command ? `/${command}` : "";
    const closing = msgId;
    msgId = "";
    texts = [];
    const cmd = command !== null || typedCommand;
    command = null;
    typedCommand = false;
    if (!raw) return null;
    const prompt: SessionPrompt = {
      timestamp: ts,
      text: capPromptText(raw),
      kind: cmd ? "command" : "prompt",
      truncated: raw.length > PROMPT_TEXT_MAX,
      reply: null,
      replyTruncated: false,
    };
    collected.push(prompt);
    lastPromptMsgId = closing;
    return prompt;
  };
  for (const p of read.parts) {
    if (p.role === "user") {
      if (p.messageId !== msgId) {
        // Assigned HERE rather than inside a helper: the compiler follows a
        // closure's writes to an outer `let` no better than a reader does.
        const closed = flush();
        if (closed !== undefined) replyTo = closed;
        msgId = p.messageId;
        ts = p.ts;
      }
      const turn = opencodeTypedTurn(partText(p));
      if (turn) {
        texts.push(turn.text);
        if (turn.kind === "command") typedCommand = true;
      }
      if (p.type === "subtask" && typeof p.data?.command === "string" && p.data.command)
        command = p.data.command;
      continue;
    }
    // An assistant part closes whatever user message was open, then the LAST
    // prose of the turn overwrites the previous one — which is what makes the
    // final assignment the closing message rather than the first narration.
    const closedByTurn = flush();
    if (closedByTurn !== undefined) replyTo = closedByTurn;
    const t = partText(p);
    if (!t) continue;
    const target = replyTo;
    if (!target) continue;
    target.reply = capPromptText(t, REPLY_TEXT_MAX);
    target.replyTruncated = t.length > REPLY_TEXT_MAX;
  }
  flush();

  // A BYTE squeeze takes or leaves WHOLE parts, so the cut lands between two of
  // them — but a message is several parts, so the message the LAST part belongs
  // to may still have been read in half, and only that one. When it is the
  // message that produced the last prompt, that prompt's text is partial and
  // must say so; anywhere else the prompt above was read whole and flagging it
  // would be a second wrong claim.
  //
  // MESSAGE IDS, not the last part's role. Those two look alike and are not: a
  // squeeze ending on a user part that typed nothing — a bracket-prefixed
  // injection, a file attachment — produces no prompt of its own, so the role
  // test flagged the prompt BEFORE it, which had been read whole. Comparing ids
  // subsumes the role check, since a part's role comes from its message.
  const lastPart = read.parts[read.parts.length - 1];
  const lastPrompt = collected[collected.length - 1];
  if (read.byBytes && lastPart && lastPrompt && lastPart.messageId === lastPromptMsgId)
    lastPrompt.truncated = true;

  const byCount = collected.length > PROMPT_LIST_MAX;
  // The most RECENT prompts win, exactly as `collectSessionPrompts` sheds — see
  // `OPENCODE_PART_BYTE_BUDGET` for why this cap and the byte budget shed from
  // opposite ends on purpose.
  return { prompts: collected.slice(-PROMPT_LIST_MAX), byBytes: read.byBytes, byCount };
}

/**
 * The main loop's tool histogram — `/api/session-tools`.
 *
 * Prototype-less like every tool histogram here: a tool named `__proto__` must
 * land as an own key rather than mutate a prototype.
 */
export function opencodeToolCounts(read: OpencodeSessionRead): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const p of read.parts) {
    // ASSISTANT parts only, the same rule `opencodeMainFeed` applies to build
    // its own `toolCounts`. One rule rather than two, because the two histograms
    // are served to the same page — `/api/session-tools` and the agent sheet —
    // and a session where they disagreed would be a bug nobody could see: 0 live
    // rows carry a tool part under `role: user` today.
    if (p.role !== "assistant") continue;
    if (p.type !== "tool") continue;
    const name = typeof p.data?.tool === "string" && p.data.tool ? p.data.tool : "unknown";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/**
 * The one line a tool call gets in the collapsed feed, for opencode's tool
 * names and input keys.
 *
 * NOT `toolSummary` from `transcripts.ts`, and this is a fact about the data
 * rather than a preference: that table is keyed on Claude's names (`Bash`,
 * `Read`, `Edit`) and Claude's input keys (`file_path`, `description`), and
 * opencode spells every one of them differently (`bash`, `read`, `edit`,
 * `filePath`). Routed through that table, EVERY opencode step would fall to its
 * default branch and render 90 characters of JSON — the unreadable answer that
 * table exists to avoid.
 *
 * The cases below are EXACTLY the tools called more than 30 times across the 78
 * served sessions (2026-09-01): bash 1,953, edit 454, read 338, task 114,
 * todowrite 67, question 56, write 54, grep 51, glob 42, skill 35, webfetch 31.
 * Everything past that is a long tail under 20 — MCP tools, `background_output`
 * — and takes the JSON default, which is the right answer for a tool nobody can
 * write a case for. `question` was over the bar and missing, which is what
 * turned the comment's claim into a re-derivable one rather than a slogan.
 */
export function opencodeToolSummary(name: string, input: any): string {
  const i = input ?? {};
  const f = (p: unknown) => (typeof p === "string" ? basename(p) : "");
  switch (name) {
    case "bash":
      return String(i.description || i.command || "").split("\n")[0]!;
    case "read":
      return f(i.filePath) + (i.offset ? ` @${i.offset}` : "");
    case "edit":
    case "write":
      return f(i.filePath);
    case "grep": {
      // Guarded rather than interpolated: an errored call can carry `state` with
      // no `input`, and `/${undefined}/` printed the literal line `/undefined/`
      // into the sheet.
      const pattern = typeof i.pattern === "string" ? `/${i.pattern}/` : "";
      return `${pattern} ${f(i.path)}`.trim();
    }
    case "glob":
      return String(i.pattern ?? "");
    case "skill":
      return String(i.skill ?? i.name ?? "");
    case "task":
      return String(i.description ?? "");
    case "webfetch":
      return String(i.url ?? i.query ?? "");
    case "todowrite":
      return Array.isArray(i.todos) ? `${i.todos.length} items` : "";
    case "question": {
      // opencode's interactive prompt: a list of question objects, each with a
      // short `header` and the question itself. The header is the label the tool
      // renders, so it is the line; a second question is counted rather than
      // spelled, because two headers do not fit either.
      const qs = Array.isArray(i.questions) ? i.questions : [];
      const first = qs[0] ?? {};
      const head =
        typeof first.header === "string" && first.header
          ? first.header
          : typeof first.question === "string"
            ? first.question
            : "";
      return qs.length > 1 ? `${head} (+${qs.length - 1} more)` : head;
    }
    default: {
      // No `undefined` guard, and that is an enumeration rather than an
      // omission: `i` is `input ?? {}` where `input` came out of `JSON.parse`,
      // so it is an object, array, string, number or boolean — every one of
      // which `JSON.stringify` returns a string for.
      const s = JSON.stringify(i);
      return s.length > 90 ? s.slice(0, 90) + "…" : s;
    }
  }
}

/** Which of the three file operations a tool name is, if any. */
const FILE_OP: Record<string, keyof Omit<AgentFileOps, "path">> = {
  read: "reads",
  edit: "edits",
  write: "writes",
};

/**
 * The main-loop feed — `/api/session-agent?agent=main` and its `-step` sibling.
 *
 * WHAT BECOMES A STEP, and what deliberately does not:
 *
 *   - `text` on an assistant message -> a `say` step. The narration.
 *   - `tool` -> a `tool` step, with the call and its result in one row (opencode
 *     stores them together, so there is no pairing pass and no unpaired call).
 *   - `reasoning` -> counted into `thinkTurns` and NOT rendered, matching the
 *     Claude feed, which serves the count and never the thinking prose.
 *   - `step-start` / `step-finish` -> nothing. They are the API turn's
 *     boundaries; the per-step token and cost fields `AgentStep` can carry
 *     (`outTok`, `costUSD`) are left unset because no client renders them —
 *     the sheet's cost comes from the timeline span, off the usage rows.
 *   - `patch` / `compaction` / `file` -> nothing to render as a step.
 *
 * The response text budget latches exactly as the Claude feed's does: once
 * spent, later steps keep their skeleton (kind, timestamp, tool, summary,
 * duration, sizes, error flag) and lose only their previews, and the envelope
 * says so with `textOmitted`.
 */
export function opencodeMainFeed(
  read: OpencodeSessionRead,
  opts: { fullStep?: number; textBudget?: number; skipPreviews?: boolean } = {},
): MainLoopFeed {
  const textBudget = opts.textBudget ?? STEP_TEXT_BUDGET;
  const singleStep = opts.fullStep !== undefined;
  const previews = !opts.skipPreviews;
  const steps: AgentStep[] = [];
  const toolCounts: Record<string, number> = Object.create(null);
  const fileOps = new Map<string, AgentFileOps>();
  // Every step that carries a path, so the common-prefix cut can be applied to
  // the steps and the `files[]` keys together — one prefix over everything the
  // response ships, as `collectAgentSteps` computes it.
  const pathSteps: { step: AgentStep; path: string }[] = [];
  // The uncapped text each step is holding back, indexed alongside `steps`.
  // Deferred rather than attached in the walk for the two reasons
  // `collectAgentSteps` defers its own: in single-step mode every step but one
  // is dropped without ever being capped or serialized, and the response text
  // budget must latch in the order a READER meets the steps.
  const deferred: { text?: string; input?: unknown; out?: string }[] = [];
  let errors = 0;
  let thinkTurns = 0;
  let lastSaid: string | null = null;
  let spent = 0;
  let textOmitted = false;

  for (const p of read.parts) {
    if (p.role !== "assistant") continue;
    if (p.type === "reasoning") {
      thinkTurns++;
      continue;
    }
    if (p.type === "text") {
      const text = partText(p);
      if (!text) continue;
      lastSaid = text;
      steps.push({ kind: "say", ts: p.ts, textChars: text.length });
      deferred.push({ text });
      continue;
    }
    if (p.type !== "tool") continue;
    const name = typeof p.data?.tool === "string" && p.data.tool ? p.data.tool : "unknown";
    toolCounts[name] = (toolCounts[name] ?? 0) + 1;
    const state = p.data?.state ?? {};
    const isErr = state?.status === "error";
    if (isErr) errors++;
    const step: AgentStep = { kind: "tool", ts: p.ts, tool: name };
    step.summary = opencodeToolSummary(name, state?.input);
    // An error's text is `state.error`; a completed call's is `state.output`.
    // Both are the result the reader wants to see, so both land in `out`.
    const outRaw = isErr
      ? typeof state?.error === "string"
        ? state.error
        : ""
      : typeof state?.output === "string"
        ? state.output
        : "";
    if (outRaw) step.outChars = outRaw.length;
    if (isErr) step.err = true;
    const start = timestampMs(state?.time?.start);
    const end = timestampMs(state?.time?.end);
    if (start !== null && end !== null && end >= start) step.durMs = end - start;
    const filePath =
      typeof state?.input?.filePath === "string" && state.input.filePath
        ? normalizeRawPath(state.input.filePath)
        : null;
    if (filePath) {
      step.path = filePath;
      pathSteps.push({ step, path: filePath });
      const op = FILE_OP[name];
      if (op) {
        let ops = fileOps.get(filePath);
        if (!ops) fileOps.set(filePath, (ops = { path: filePath, reads: 0, edits: 0, writes: 0 }));
        ops[op]++;
      }
    }
    steps.push(step);
    // `JSON.stringify` is deliberately NOT paid here: `skipPreviews` (the
    // `agent=main` detail call, which keeps `result` + `toolCounts` and discards
    // the feed) would otherwise serialize an input nothing will read.
    deferred.push({ input: state?.input, out: outRaw });
  }

  const narrow: Record<"text" | "input" | "out", number> = {
    text: STEP_SAY_MAX,
    input: STEP_PREVIEW_MAX,
    out: STEP_PREVIEW_MAX,
  };
  for (let i = 0; i < steps.length && previews; i++) {
    // In single-step mode the other steps are still BUILT — the index a client
    // read off the list has to be the index it can ask for — but skip their
    // previews entirely.
    const isFull = singleStep && i === opts.fullStep;
    if (singleStep && !isFull) continue;
    const step = steps[i]!;
    const rec = deferred[i]!;
    for (const field of ["text", "input", "out"] as const) {
      const held = rec[field];
      if (held === undefined) continue;
      const value: string | undefined =
        field === "input" ? JSON.stringify(held, null, 2) : (held as string);
      if (!value) continue;
      // The one step a `-step` request asked for is exempt from the budget and
      // capped at `PROMPT_TEXT_MAX` instead: it IS the response, so a latch
      // carried over from the list read must not empty it.
      const cap = isFull ? PROMPT_TEXT_MAX : narrow[field];
      if (!isFull && (textOmitted || spent + Math.min(value.length, cap) > textBudget)) {
        textOmitted = true;
        continue;
      }
      const cut = capStepText(value, cap);
      spent += cut.length;
      step[field] = cut;
    }
  }

  // The worktree strip the Claude feed applies first has no opencode analogue —
  // opencode has no `.claude/worktrees` convention — so the common-directory cut
  // is the whole shortening, computed over every path the response ships.
  const shipped = [...new Set([...fileOps.keys(), ...pathSteps.map((p) => p.path)])];
  const prefix = commonDirPrefix(shipped);
  const short = (s: string) => (prefix && s.startsWith(prefix) ? s.slice(prefix.length) : s);
  for (const { step, path } of pathSteps) step.path = short(path);
  const files = [...fileOps.values()]
    .map((v) => ({ ...v, path: short(v.path) }))
    // Most-changed first, reads breaking the tie — `collectAgentSteps`' order.
    .sort((a, b) => b.edits + b.writes - (a.edits + a.writes) || b.reads - a.reads);

  const result = capField(lastSaid);
  return {
    // A session that is IN opencode's database was read successfully, whatever
    // it happens to contain — the same rule the Claude feed follows, where an
    // empty read is `available: true` with a reason rather than a failure.
    available: true,
    // No steps has TWO causes and they are different facts about the session.
    // `result.text === null` used to ride along here and could not change the
    // answer — `result` is the last `say` step's text, so no steps implies no
    // result — which made the condition read as if it guarded something.
    //
    // `file-too-large` is the Claude feed's key for "the read ran out before it
    // got anywhere", and the client already renders it ("this session's history
    // is too large to read on demand" — worded for both corpora precisely
    // because this key reaches it from a database with no transcript file).
    // Saying `no-main-loop-lines-in-transcript` for a squeeze tells
    // the reader the session recorded nothing, which is the opposite of true.
    ...(steps.length === 0
      ? { reason: read.byBytes ? "file-too-large" : "no-main-loop-lines-in-transcript" }
      : {}),
    steps,
    files,
    ...(prefix ? { filesPrefix: prefix } : {}),
    toolCounts,
    errors,
    thinkTurns,
    ...(textOmitted ? { textOmitted: true as const } : {}),
    result: result.text,
    resultTruncated: result.truncated,
    truncation: { byBytes: read.byBytes },
    filesMissing: 0,
    // One source, read: opencode's database. `filesRead: 0` is what the client
    // reads as "the transcript is gone", which is the one thing that did NOT
    // happen here.
    filesRead: 1,
  };
}

/**
 * The parts `/api/session-handoff` needs, and only those: every assistant-side
 * `text` part of each message in which SOME part carries the fence prefilter
 * (`HANDOFF_FENCE_PREFILTER`, the Claude arm's raw-line gate), in
 * `readOpencodeSessionParts`' row order and shape.
 *
 * COMPACTION SUMMARIES ARE EXCLUDED (`summary: true` / `mode: "compaction"`):
 * opencode's auto-compaction restates the session, and one written after a
 * checkpoint would reproduce the fence and outrank the real one.
 *
 * WHY NOT THE FULL READ: its byte budget is spent oldest-first and cuts the
 * NEWEST parts, which is where a checkpoint lives. The `instr` filter runs inside
 * SQLite over one session's rows (`part_session_idx`), so what reaches JS is the
 * few candidate messages, never the session. No budget, so `byBytes` is false.
 */
export function readOpencodeHandoffParts(
  dbPath: string,
  sessionId: string,
  opts: { db?: Database } = {},
): OpencodeSessionRead {
  const db = opts.db ?? openOpencodeDb(dbPath);
  try {
    const schema = opencodeSchema(db);
    const session = opencodeSession(db, schema, sessionId);
    if (!session) return { found: false, parts: [], byBytes: false };
    const v1Rows = !schema.v1 ? [] : db
      .query(
        // `json_valid` guards both blobs, as in the full read: `json_extract`
        // raises on a malformed one. Always through CASE — SQLite does not
        // short-circuit `json_valid(x) AND json_type(x, …)`.
        `SELECT p.id, p.message_id, p.time_created, p.data, 0 AS n,
                m.time_created AS msg_time_created,
                json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                             '$.time.created') AS msg_clock,
                json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                             '$.role') AS role
           FROM part p JOIN message m ON m.id = p.message_id
          WHERE p.session_id = $sid
            AND NOT COALESCE(
                  CASE WHEN json_valid(m.data)
                       THEN (json_type(m.data, '$.summary') = 'true'
                             OR json_extract(m.data, '$.mode') = 'compaction') END, 0)
            AND p.message_id IN (SELECT message_id FROM part
                                  WHERE session_id = $sid AND instr(data, $pre) > 0)
            AND json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END,
                             '$.type') = 'text'
          ORDER BY m.time_created, m.id, p.id`,
      )
      .all({ $sid: sessionId, $pre: HANDOFF_FENCE_PREFILTER }) as PartRow[];
    // The v2-only messages, by the same rule: text parts of a non-compaction
    // message in which some part carries the prefilter.
    const v2ByMessage = new Map<string, V2Part[]>();
    for (const p of readV2OnlyParts(db, schema, { sessionId })) {
      const list = v2ByMessage.get(p.messageId);
      if (list) list.push(p);
      else v2ByMessage.set(p.messageId, [p]);
    }
    const v2Rows: PartRow[] = [];
    for (const list of v2ByMessage.values()) {
      if (list[0]!.message?.compaction === true) continue;
      if (!list.some((p) => JSON.stringify(p.data).includes(HANDOFF_FENCE_PREFILTER))) continue;
      for (const p of list) if (p.data?.type === "text") v2Rows.push({ ...v2PartRow(p), n: 0 });
    }
    const rows = [...v1Rows, ...v2Rows];
    const parts: OpencodePart[] = [];
    for (const r of rows) {
      if (copiedByFork(r, session.time_created)) continue;
      const part = partFromRow(r);
      if (part) parts.push(part);
    }
    return { found: true, parts, byBytes: false };
  } finally {
    if (!opts.db) db.close();
  }
}

/** The session's handoff: `CollectedHandoff` minus the shortfall fields, which
 * an unbudgeted read never has. */
export interface OpencodeHandoff {
  text: string | null;
  timestamp: string | null;
}

/**
 * The newest `handoff` fence the session's assistant prose printed.
 *
 * Per MESSAGE, the unit `collectSessionHandoff` reads per transcript entry: a
 * message's `text` parts are joined with `\n` in order (as
 * `assistantTextFromEntry` joins an entry's text blocks) and handed to
 * `extractHandoffFence`, so the quotation rules are the Claude arm's. Messages
 * are tried newest first; the first hit wins. `timestamp` is the message's LAST
 * text part — in practice the one with the fence (0 of 2,581 live assistant
 * messages have more than one, 2026-09-30), but not by rule.
 */
export function opencodeHandoff(read: OpencodeSessionRead): OpencodeHandoff {
  const byMessage = new Map<string, OpencodePart[]>();
  for (const p of read.parts) {
    if (p.role !== "assistant" || p.type !== "text") continue;
    const list = byMessage.get(p.messageId);
    if (list) list.push(p);
    else byMessage.set(p.messageId, [p]);
  }
  const messages = [...byMessage.values()];
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i]!;
    const text = extractHandoffFence(parts.map(partText).join("\n"));
    if (text === null) continue;
    const ts = parts[parts.length - 1]!.ts;
    return { text, timestamp: ts || null };
  }
  return { text: null, timestamp: null };
}
