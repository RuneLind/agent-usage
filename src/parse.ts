// Per-line JSONL parsing: turn a raw transcript line into a normalized usage
// row, or null when the line carries no billable usage.

import { normalizeProject, type IsProjectRoot } from "./project";
import type { ClaudeAccount } from "./providers";

/** A single de-duplicated usage record — one row per de-duplicated message. */
export interface UsageRow {
  /** Dedup key: `${messageId} ${requestId ?? ""}`. Latest occurrence wins. */
  dedupKey: string;
  messageId: string;
  requestId: string | null;
  timestamp: string;
  model: string;
  /** Normalized project root (from `cwd`), or the fallback below when absent. */
  project: string;
  /**
   * Host label this row is attributed to (which machine's transcript tree it
   * came from). Undefined when the scanner didn't set a per-root host — the
   * SQLite store then falls back to its own default host. See docs/cross-machine.md.
   */
  host?: string;
  sessionId: string | null;
  sourceFile: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /**
   * Subagent id this row belongs to (the `agent-<id>.jsonl` file / the line's
   * own `agentId` field), or null for main-session rows. Joined against
   * `AgentLink`s at query time to resolve the subagent type — late-arriving
   * links start resolving without any row rewrite.
   */
  agentId: string | null;
  /**
   * Which tool produced this row (`messages.provider`). OPTIONAL, defaulting to
   * `"claude"`: the Claude transcript parser is the producer that never sets it,
   * and every one of its rows is Claude's.
   *
   * IT REACHES THE STORED COLUMN. `upsertStmt` binds this value rather than
   * writing a literal, so a row tagged `"opencode"` is stored as opencode — and
   * the store's write mark (`takeMessagesWriteMark`, a write-side surface no
   * read audit can find) reads the same field, so the column and the mark cannot
   * disagree about what a row is. That is what lets `oldestWriteMs` stay
   * Claude-scoped: it invalidates cached hours of Claude spend, which a foreign
   * row cannot be in.
   *
   * The value is not validated here. `messages.provider` is a free-text column
   * whose meaning is the producer's; what IS guarded on the way in is `host`
   * (see `SqliteStoreOptions.knownHosts`).
   */
  provider?: string;
  /** Subscription the root is billed to; absent means personal. See `corpusOf`. */
  account?: ClaudeAccount;
}

/**
 * One half of an `agentId -> subagent type` mapping, keyed by the Agent/Task
 * tool_use id. The launch side (the assistant's tool_use) carries the type;
 * the result side (the tool_result's `toolUseResult.agentId`) carries the
 * agent id. The two lines are merged on `toolUseId` by the link store.
 */
export interface AgentLink {
  toolUseId: string;
  /** From the tool_use `input.subagent_type` (launch side). */
  agentType?: string;
  /** From `toolUseResult.agentId` (result side). */
  agentId?: string;
  /**
   * Skill turn the launch happened inside (launch side; the innermost open
   * span). Lets subagent rows inherit the skill that spawned them — most of a
   * skill like /code-review's cost is in its subagents, not the main turn.
   */
  skill?: string;
  /**
   * What the launching call said this agent was FOR, verbatim off the tool_use
   * block's `input.description` ("review:correctness", "verify:src/store.ts").
   * Launch side, like the type — so it reaches a live row only once the two
   * halves join, which for an async dispatch is immediately and for a
   * synchronous one is when the agent returns.
   *
   * Raw here, and capped where it is stored (`SqliteStore.upsertLink`): the
   * sanitizer lives in `heartbeat.ts`, and importing it into this module —
   * which today depends on `./project` and nothing else — would close a
   * `parse -> heartbeat -> livestate -> parse` cycle for a field this module
   * never renders.
   */
  description?: string;
}

/**
 * A direct tag on one message row: the skill turn it was part of, or the MCP
 * server it called. Unlike agent types these are OVERLAPPING slices (a row
 * can carry several tags), so tag totals do not sum to the grand total.
 */
export interface MessageTag {
  messageId: string;
  requestId: string | null;
  kind: "skill" | "mcp";
  name: string;
}

/**
 * A human-readable session title harvested from a transcript's first prompt
 * (typed, or sent by a peer session). `createdAt` is that line's timestamp.
 * First prompt wins: the session_meta store's upsert only fills a NULL title.
 */
export interface SessionMeta {
  sessionId: string;
  title: string;
  createdAt: string;
}

/** Agent/Task launches with no explicit subagent_type run this agent type. */
export const DEFAULT_AGENT_TYPE = "general-purpose";

/** Longest session title we keep (chars); longer prose is truncated. */
export const SESSION_TITLE_MAX = 120;

/**
 * Cap an already-collapsed title at `max`, ellipsis included in the budget.
 *
 * THE ONE SPELLING OF THE RULE, and it is shared rather than duplicated because
 * the two producers write into ONE column that ONE session list renders: a
 * Claude title from a first typed prompt (`firstUserTextFromEntry`) and an
 * opencode title from its model (`opencodeSessionTitle`). Two copies of
 * `slice(0, max - 1) + "…"` cannot be seen to diverge — they are byte-identical
 * today, and a test that checks each against its own literal would stay green
 * through an edit to either.
 *
 * Takes text that is ALREADY whitespace-collapsed: the collapse differs between
 * the two (one has a typed turn's text, the other arbitrary model prose), the
 * cap does not.
 */
export function capSessionTitle(collapsed: string, max: number = SESSION_TITLE_MAX): string {
  return collapsed.length > max ? collapsed.slice(0, max - 1) + "…" : collapsed;
}

// The synthetic model marks entries with no real inference (e.g. injected
// errors); they are skipped.
const SYNTHETIC_MODEL = "<synthetic>";

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export interface ParseContext {
  sourceFile: string;
  isProjectRoot: IsProjectRoot;
  /**
   * Whether a directory is KNOWN to be a repository — a configured
   * `repoPaths` checkout, a key a `merge_confirm` row is filed under, or, on a
   * local root, any project root (`knownRepoTest`). The pipeline extractor's
   * parent-dir rule reads it before its depth rule (markers v19 fix round 2).
   * Absent, nothing is known.
   */
  isKnownRepo?: (path: string) => boolean;
  /**
   * A path or `owner/repo` slug to its canonical checkout under the derived
   * `repoPaths` (`repoKeyResolver`) — how the extractor tells a renamed
   * clone (`~/.claude/skills` for `RuneLind/claude-skills`) from another
   * repo. Absent, only directory names are compared.
   */
  repoKeyOf?: (repo: string) => string;
  /**
   * The entries are opencode parts shaped as transcript lines
   * (`readOpencodePipeline`): a `task` launch is read under rulings D6 and D8
   * (`isReviewLaunch`), never under the frozen v34 Claude classifier.
   */
  opencode?: boolean;
  /**
   * Project to attribute to when an entry has no `cwd` (subagent files inherit
   * from their parent session, and a missing cwd falls back to the dir name).
   */
  fallbackProject: string;
  /** Host label to stamp on every row from this root (docs/cross-machine.md). */
  host?: string;
}

/**
 * How every `api-request*` line begins. Claude Code 2.1.300+ writes three such
 * types (`api-request`, `api-request-blob`, `api-request-shape`) — the raw API
 * payloads, and nothing a reader here uses. Measured 2026-10-18 over the 232
 * main transcripts that carry them: 57.5% of their bytes (byte-weighted), 34.7%
 * in the median file. The writer serialises `type` first, so a `startsWith`
 * drops them unparsed.
 *
 * Not only dead weight: an `api-request-blob` replays whole request messages
 * (`{type, sessionId, hash, message: {role, content}}`), and an extractor that
 * reads `message.content` without checking `type` takes a replayed message for
 * a new one — the Jira-key and skill-span extractors did. `parseEntry` drops
 * them, which covers ingest and every backfill; readers that `JSON.parse`
 * lines themselves call `isApiRequestLine`.
 */
export const API_REQUEST_LINE_PREFIX = '{"type":"api-request';

/** A line every reader skips before `JSON.parse` — see `API_REQUEST_LINE_PREFIX`. */
export function isApiRequestLine(line: string): boolean {
  return line.startsWith(API_REQUEST_LINE_PREFIX);
}

/**
 * Parse one raw JSONL line to its entry object, or null when unparseable or an
 * `isApiRequestLine` line.
 */
export function parseEntry(line: string): unknown | null {
  const trimmed = line.trim();
  if (!trimmed || isApiRequestLine(trimmed)) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Parse one JSONL line into a UsageRow, or null if it is not a billable usage
 * entry (no `message.usage`, or a `<synthetic>` model, or unparseable).
 */
export function parseLine(line: string, ctx: ParseContext): UsageRow | null {
  const obj = parseEntry(line);
  return obj ? rowFromEntry(obj, ctx) : null;
}

/**
 * The subagent id encoded in a `…/subagents/agent-<id>.jsonl` path, if any.
 *
 * One of FOUR deliberately different rules for "this file is a subagent's" —
 * each is stricter or looser for its own reason, so they must not be unified:
 *
 * 1. this one (`/subagents/` + basename) — scan-time ATTRIBUTION, the strictest.
 *    Deriving an agent id from a path is a claim about ownership, so it demands
 *    the directory too. That is why the flat project-level layout (`…/<project>/
 *    agent-<id>.jsonl`, ~8% of agents) gets no id from here and survives only
 *    when its lines carry an inline `agentId` — which they do.
 * 2. `AGENT_FILE_RE` (store.ts) — read-time CLASSIFICATION by basename only, so
 *    it covers the flat layout as well; it answers "is every line in this file
 *    the same agent's", never "whose".
 * 3. `agentFileCase()` (store.ts) — the SQL form, `LIKE '%/agent-%.jsonl'`. SQL
 *    has no regex, so it is the loosest of the three spelt in terms of
 *    ownership; the leading `/` is what keeps it from matching main transcripts
 *    under agent-named project dirs.
 * 4. `isSubagentTranscript` (below) — the SEARCH corpus's file-level exclusion,
 *    and the only one that is a UNION of two rules (basename `agent-*.jsonl`
 *    OR any `/subagents/` component). It is allowed to be the loosest of all
 *    four because it only ever excludes: it never derives an id, an owner or a
 *    row, so a false positive costs one unsearchable transcript.
 */
export function agentIdFromPath(file: string): string | null {
  const m = /\/subagents\/agent-([^/]+)\.jsonl$/.exec(file);
  return m ? m[1]! : null;
}

/**
 * `parseLine` on an already-parsed entry — the scanner parses each line's JSON
 * once and feeds the object to both this and `agentLinksFromEntry`.
 */
export function rowFromEntry(entry: unknown, ctx: ParseContext): UsageRow | null {
  const obj = entry as any;
  const message = obj?.message;
  const usage = message?.usage;
  if (!message || !usage || typeof usage !== "object") return null;

  const model: string = message.model ?? "";
  if (!model || model === SYNTHETIC_MODEL) return null;

  const messageId: string = message.id ?? "";
  // Without a message id there is nothing to dedup on; skip rather than
  // risk double counting. (Real usage entries always carry message.id.)
  if (!messageId) return null;

  const requestId: string | null =
    typeof obj.requestId === "string" && obj.requestId ? obj.requestId : null;

  // Split cache-creation tokens into 5m / 1h buckets (priced differently). Fall
  // back to treating all cache-creation as 5m when the sub-object is absent.
  const cacheCreation = usage.cache_creation;
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  if (cacheCreation && typeof cacheCreation === "object") {
    cacheWrite5m = num(cacheCreation.ephemeral_5m_input_tokens);
    cacheWrite1h = num(cacheCreation.ephemeral_1h_input_tokens);
  } else {
    cacheWrite5m = num(usage.cache_creation_input_tokens);
  }

  const project = projectOf(obj, ctx);

  // Prefer the line's own agentId (also present in older inline-sidechain
  // transcripts); fall back to the subagents/agent-<id>.jsonl path.
  const agentId: string | null =
    typeof obj.agentId === "string" && obj.agentId
      ? obj.agentId
      : agentIdFromPath(ctx.sourceFile);

  return {
    dedupKey: `${messageId} ${requestId ?? ""}`,
    messageId,
    requestId,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : "",
    model,
    project,
    host: ctx.host,
    sessionId: typeof obj.sessionId === "string" ? obj.sessionId : null,
    sourceFile: ctx.sourceFile,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m,
    cacheWrite1h,
    agentId,
  };
}

/**
 * Extract the agent-link halves carried by one transcript entry:
 *
 * - An assistant message's Agent/Task `tool_use` blocks yield
 *   `{ toolUseId, agentType }` (from `input.subagent_type`, defaulting to
 *   general-purpose like the tool itself), plus `description` when the call
 *   wrote one — the same block, one field over, and the only thing that tells
 *   three simultaneous `opus-finder`s apart.
 * - A user tool-result line whose `toolUseResult.agentId` names the launched
 *   agent yields `{ toolUseId, agentId }` — Claude Code writes one tool_result
 *   per line, so the line's single tool_result block provides the join key.
 *
 * Merging the halves on `toolUseId` produces the `agentId -> agentType`
 * mapping that attributes subagent transcript files to their type.
 */
export function agentLinksFromEntry(entry: unknown): AgentLink[] {
  const obj = entry as any;
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return [];

  const links: AgentLink[] = [];
  for (const block of content) {
    if (
      block?.type === "tool_use" &&
      (block.name === "Agent" || block.name === "Task") &&
      typeof block.id === "string" &&
      block.id
    ) {
      const st = block.input?.subagent_type;
      const link: AgentLink = {
        toolUseId: block.id,
        agentType: typeof st === "string" && st ? st : DEFAULT_AGENT_TYPE,
      };
      // The caller's own words for the job, when it wrote any. Omitted rather
      // than set to a blank string: `upsertLink` COALESCEs, so an empty value
      // would still count as an observation and could overwrite nothing useful
      // while dirtying the row.
      const desc = block.input?.description;
      if (typeof desc === "string" && desc.trim()) link.description = desc;
      links.push(link);
    }
  }

  const agentId = obj?.toolUseResult?.agentId;
  if (typeof agentId === "string" && agentId) {
    const result = content.find(
      (b: any) => b?.type === "tool_result" && typeof b.tool_use_id === "string",
    );
    if (result) links.push({ toolUseId: result.tool_use_id, agentId });
  }
  return links;
}

/**
 * A subagent's type as its OWN transcript states it — the live-panel half of
 * agent attribution.
 *
 * `AgentLink` can only resolve a type once the subagent FINISHES: the launch
 * half (`subagent_type`) and the result half (`toolUseResult.agentId`) live on
 * two different lines of the PARENT transcript, and the second one is written
 * when the agent returns. That is fine for the retrospective panels, which only
 * ever look at finished work, and useless for a panel about what is running now
 * — every in-flight agent would render as "(unknown agent)".
 *
 * Current Claude Code transcripts carry the answer directly: every assistant
 * line of a subagent's transcript has `attributionAgent` set to the agent type
 * verbatim (verified 2026-07-28 over the local corpus — `general-purpose`,
 * `Explore`, …), and the first such line lands seconds after the agent starts.
 * So this is a strictly EARLIER, independent source for the same fact, not a
 * replacement: queries COALESCE it over the link join, which stays the fallback
 * for finished and legacy agents.
 */
export interface AgentTypeRecord {
  agentId: string;
  /** Null when the observation only proves the agent FINISHED, not its type. */
  agentType: string | null;
  /**
   * When the agent RETURNED, from the parent transcript. Absent while it runs —
   * which is exactly what makes it the running/finished discriminator; see
   * `agentCompletionFromEntry` for why the agent_links half is not.
   */
  finishedAt?: string;
}

/**
 * The `agentId -> agentType` fact this entry states about ITSELF, or null.
 *
 * Both halves must be present and non-empty:
 *
 * - `attributionAgent` — a NON-EMPTY STRING. Main-session transcripts do carry
 *   the key, explicitly `null`, on some lines (and prose quoting the name is a
 *   string that never reaches here, since it isn't the field). The type check is
 *   what keeps a main transcript from ever contributing a record.
 * - an agent id, resolved exactly like `rowFromEntry` does it — the line's own
 *   `agentId` first, then the `subagents/agent-<id>.jsonl` path — so the two can
 *   never disagree about whose row this is.
 *
 * The field repeats on EVERY assistant line of the file, so callers are expected
 * to dedupe per agent id before hitting a persistent sink.
 */
export function agentTypeFromEntry(
  entry: unknown,
  sourceFile: string,
): AgentTypeRecord | null {
  const obj = entry as any;
  const agentType = obj?.attributionAgent;
  if (typeof agentType !== "string" || !agentType) return null;
  const agentId =
    typeof obj.agentId === "string" && obj.agentId
      ? obj.agentId
      : agentIdFromPath(sourceFile);
  return agentId ? { agentId, agentType } : null;
}

/** `<task-id>…</task-id>` / `<status>…</status>` inside a task-notification. */
const TASK_ID_RE = /<task-id>([^<\s]+)<\/task-id>/;
const TASK_STATUS_RE = /<status>([^<\s]+)<\/status>/;

/**
 * Task ids the notification stream carries that are NOT subagents.
 *
 * A backgrounded `Bash` is also a "task" to the CLI and gets its own
 * `<task-notification>` with a short base-36-ish id (`b3fpu18dh`). Those must
 * not enter `agent_types`: they would create rows for agent ids no transcript
 * will ever type, and a `finished_at` for something that was never an agent.
 * A real subagent id is `a` + 16 hex — 662 of 662 in the local corpus, and the
 * same shape `agentIdFromPath` pulls out of `subagents/agent-<id>.jsonl` (its
 * own pattern stays looser on purpose; see the three-rules note above). 409 of
 * 409 agent-shaped notification ids matched, and every non-matching one was a
 * `b…` background shell.
 */
export const AGENT_ID_RE = /^a[0-9a-f]{16}$/;

/**
 * Entry types that ever CARRY a task-notification, from the corpus: the queue
 * enqueue/remove op, the `attachment` that mirrors it, and the injected user
 * turn. Anything else mentioning the marker is prose ABOUT a notification —
 * an assistant message quoting one, which is a real occurrence in the corpus
 * and a false completion if believed.
 */
const NOTIFICATION_ENTRY_TYPES = new Set(["queue-operation", "attachment", "user"]);

/**
 * Above this, a string is not worth scanning on the ingest hot path.
 * Notifications are small (corpus max ~23 KB, and that is the injected user
 * turn with the agent's whole result quoted in it); a `message.content` string
 * on the ingest hot path can be megabytes of pasted file. 64 KB clears the
 * observed maximum by ~3x and keeps `.includes` off the big ones.
 *
 * EXPORTED because it is now the one budget two hot-path scanners share:
 * `pipeline-markers.ts` walks its phrase regexes over the same prose and wants
 * the same bound, and two constants with the same value and the same
 * justification are one constant with two names.
 */
export const MAX_NOTIFICATION_LEN = 64 * 1024;

/**
 * Whatever prose this entry carries, for the task-notification scan below. The
 * SAME notification is written three ways by the CLI — as a `queue-operation`'s
 * `content`, as an `attachment.prompt`, and as the injected user turn's message
 * content — and any one of them is a complete statement of the fact.
 *
 * Gated on the entry TYPE before any string is touched: this runs for every
 * line of every transcript, and the substring scan is otherwise paid on
 * multi-megabyte assistant content that can never be a notification anyway.
 */
function notificationText(obj: any): string | null {
  if (!NOTIFICATION_ENTRY_TYPES.has(obj?.type)) return null;
  const candidates = [obj?.content, obj?.attachment?.prompt, obj?.message?.content];
  for (const c of candidates) {
    if (typeof c !== "string" || c.length > MAX_NOTIFICATION_LEN) continue;
    if (c.includes("<task-notification>")) return c;
  }
  return null;
}

/**
 * The task statuses that mean the agent is DONE.
 *
 * Not just `completed`, which is what this was. Over the local corpus the
 * notification stream also carries `failed` (80), `killed` (6) and `stopped`
 * (2), and some samples only ever emit `failed` — 8-22% of them. Reading only
 * `completed` as terminal leaves a dead agent `running`: a pulsing chip, an
 * inflated `runningAgentCount`, and its session held `working` for a full
 * window after it died, never once rendering as just-finished.
 */
const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "killed", "stopped"]);

/**
 * The `this agent has RETURNED` fact carried by one PARENT-transcript line, or
 * null.
 *
 * This exists because the obvious discriminator is wrong. It is tempting to
 * read the presence of an `agent_links` result half (`toolUseResult.agentId`) as
 * "the agent finished", since for a synchronous Agent call that line IS the
 * return. But an ASYNC launch writes that same line at LAUNCH time with
 * `status: "async_launched"`, minutes before the agent stops, and never writes
 * another one — so for those, treating it as a finish marks the subagent
 * finished the instant it starts, no agent ever reads `running`, and the
 * running-agent signal this whole layer exists for is silently dead.
 *
 * Both shapes are current, and neither is rare: measured over the local corpus
 * (2026-07-28) async launches are roughly half of all result lines, and the two
 * appear in the same day's transcripts. So the status is what is read, never the
 * mere presence of the line. Two real finish shapes, both handled here:
 *
 * 1. SYNCHRONOUS — a terminal `toolUseResult.status`, on the tool_result line.
 *    It also carries `agentType`, so it types the agent for free.
 * 2. ASYNC — a `<task-notification>` blob naming the agent as `<task-id>` with
 *    a terminal `<status>`. The CLI writes it up to three times (queue enqueue,
 *    queue remove, the injected user turn); they agree, and the sink keeps the
 *    latest instant.
 *
 * "Terminal" is the whole set (`TERMINAL_TASK_STATUSES`), not just `completed`:
 * an agent that failed or was killed has stopped just as thoroughly as one that
 * returned a result, and treating only success as a finish is what left dead
 * agents pulsing on the panel.
 *
 * `finishedAt` is the LINE's timestamp — the writing machine's clock, like every
 * other timestamp in this pipeline. An entry without one yields nothing rather
 * than a completion with no instant.
 */
export function agentCompletionFromEntry(entry: unknown): AgentTypeRecord | null {
  const obj = entry as any;
  const finishedAt = typeof obj?.timestamp === "string" ? obj.timestamp : "";
  if (!finishedAt) return null;

  const result = obj?.toolUseResult;
  if (
    result &&
    typeof result === "object" &&
    typeof result.status === "string" &&
    TERMINAL_TASK_STATUSES.has(result.status) &&
    typeof result.agentId === "string" &&
    result.agentId
  ) {
    const t = result.agentType;
    return {
      agentId: result.agentId,
      agentType: typeof t === "string" && t ? t : null,
      finishedAt,
    };
  }

  const text = notificationText(obj);
  if (!text) return null;
  const id = TASK_ID_RE.exec(text)?.[1];
  const status = TASK_STATUS_RE.exec(text)?.[1];
  if (!id || !AGENT_ID_RE.test(id)) return null;
  if (!status || !TERMINAL_TASK_STATUSES.has(status)) return null;
  return { agentId: id, agentType: null, finishedAt };
}

/** `<command-name>/foo</command-name>` markers in typed slash-command prompts. */
const COMMAND_NAME_RE = /<command-name>\/?([^<\s]+)<\/command-name>/g;

/**
 * Skill turns this entry OPENS: a `Skill` tool_use's `input.skill`, or the
 * `<command-name>` marker a typed slash command leaves in the user prompt.
 * A span stays open until the next real user turn (see `isUserTurnBoundary`);
 * the scanner tags every usage row inside it.
 */
export function skillInvocationsFromEntry(entry: unknown): string[] {
  const obj = entry as any;
  const content = obj?.message?.content;
  const names: string[] = [];

  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block?.type === "tool_use" &&
        block.name === "Skill" &&
        typeof block.input?.skill === "string" &&
        block.input.skill
      ) {
        names.push(block.input.skill);
      }
    }
  } else if (typeof content === "string" && content.includes("<command-name>")) {
    for (const m of content.matchAll(COMMAND_NAME_RE)) names.push(m[1]!);
  }
  return names;
}

/**
 * MCP servers this entry's own tool_use blocks call (`mcp__<server>__<tool>`).
 * Tags the calling message only — the request that carried the tool schemas
 * and produced the call.
 */
export function mcpServersFromEntry(entry: unknown): string[] {
  const content = (entry as any)?.message?.content;
  if (!Array.isArray(content)) return [];
  const servers = new Set<string>();
  for (const block of content) {
    if (block?.type === "tool_use" && typeof block.name === "string") {
      const m = /^mcp__(.+?)__/.exec(block.name);
      if (m) servers.add(m[1]!);
    }
  }
  return [...servers];
}

/**
 * `<pasted_content id="…">…</pasted_content id="…">` — the envelope the CLI
 * wraps around text the user PASTED rather than typed. It is the user's own words,
 * which makes it the exact inverse of the injected tags the `<`-rule below
 * exists to drop (`<task-notification>`, `<local-command-stdout>`), and the
 * rule could not tell them apart: a handoff brief pasted with nothing typed in
 * front of it collapsed to a leading `<`, so the session lost BOTH its title
 * and its opening prompt (measured 2026-09-22 on a 1,884-message campaign
 * session: 0 prompts, no `session_meta` row, the project list falling back to
 * the session id). Typing one word before the paste was the whole difference.
 *
 * LEADING ENVELOPES ONLY, and unbalanced ones are left alone. A wrapper in the
 * MIDDLE of a turn is already harmless — the turn starts with prose, so it
 * keeps its title and its prompt — and stripping those too would change titles
 * that are correct today AND would rewrite prose that merely QUOTES the tag.
 * That second hazard is not hypothetical: `COMMAND_OPEN_RE` below is anchored
 * for exactly the same reason, after a 7.2k-char prompt that discussed
 * `<command-name>` was read as the command `/review 811`.
 *
 * The loop handles a turn that opens with several pastes in a row; the text
 * that followed the close tag is kept, so a paste with a typed question after
 * it reads as both.
 */
const PASTED_OPEN_RE = /^<pasted_content\b([^>]*)>/;
const PASTED_CLOSE_OPEN = "</pasted_content";

/**
 * The bounds of the close tag that ends the envelope opened with `attrs`, or
 * null when there is none.
 *
 * The CLI's close tag REPEATS the open tag's attributes —
 * `</pasted_content id="1a7d">`, not `</pasted_content>` — which is not
 * well-formed XML and is why the first cut of this unwrap silently did nothing:
 * it searched for the well-formed spelling, found no close, and left every
 * envelope in place. Matching on the attributes rather than on the first close
 * tag also keeps two consecutive pastes from being read as one.
 */
function pastedCloseAt(text: string, from: number, attrs: string): [number, number] | null {
  let i = from;
  for (;;) {
    const at = text.indexOf(PASTED_CLOSE_OPEN, i);
    if (at === -1) return null;
    const end = text.indexOf(">", at);
    if (end === -1) return null;
    if (text.slice(at + PASTED_CLOSE_OPEN.length, end).trim() === attrs.trim()) {
      return [at, end + 1];
    }
    i = end + 1;
  }
}

function unwrapLeadingPastedContent(text: string): string {
  let rest = text.replace(/^\s+/, "");
  const bodies: string[] = [];
  for (;;) {
    const open = PASTED_OPEN_RE.exec(rest);
    if (!open) break;
    const close = pastedCloseAt(rest, open[0].length, open[1] ?? "");
    if (!close) break;
    bodies.push(rest.slice(open[0].length, close[0]));
    rest = rest.slice(close[1]).replace(/^\s+/, "");
  }
  // Nothing unwrapped: hand back the ORIGINAL, whitespace and all. Inert today
  // — the fall-through returns the same string minus leading whitespace, which
  // both callers trim anyway — and kept as the statement of intent a caller
  // that stops trimming would need. Not a claim any test can hold.
  if (!bodies.length) return text;
  bodies.push(rest);
  return bodies.join("\n");
}

/**
 * The text of a REAL user turn (typed, or a peer message), in both forms:
 * `raw` keeps the author's newlines (trimmed at the ends only), `collapsed` is the whitespace-collapsed
 * form every predicate below is evaluated against. Null when the entry is not
 * such a turn — non-user entries, sidechain/meta lines (subagent + injected
 * system turns), tool-result turns (the model's own loop, not a typed prompt),
 * empty text, and the "[Request interrupted…]" pseudo-user lines the CLI
 * injects when a turn is cancelled.
 *
 * One `isMeta` shape IS a turn: a PEER message, which another Claude session
 * wrote into this one (see `peerMessage`). A session launched that way has no
 * typed turn at all. `peer` is set on those, and names the sender.
 *
 * The single real-turn predicate shared by the title path
 * (`firstUserTextFromEntry`) and the prompt path (`userPromptFromEntry`); the
 * two differ only in how they treat XML-ish content afterwards, and in whether
 * they keep every `text` block (`allTextBlocks`) or only the first. The title
 * path deliberately keeps first-block semantics — it is differential-tested
 * against the scanner's historical output and must stay byte-identical.
 */
function userTurnText(
  entry: unknown,
  opts: { allTextBlocks?: boolean } = {},
): { raw: string; collapsed: string; peer?: { from: string | null } } | null {
  const obj = entry as any;
  if (obj?.type !== "user" || obj?.message?.role !== "user") return null;
  if (obj.isSidechain) return null;
  if (obj.isMeta) {
    const msg = peerMessage(obj);
    if (!msg) return null;
    const collapsed = msg.text.replace(/\s+/g, " ").trim();
    if (!collapsed) return null;
    return { raw: msg.text.trim(), collapsed, peer: { from: msg.from } };
  }

  const content = obj.message.content;
  let text: string | null = null;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // A tool-result turn is the model's tool loop, not a typed prompt.
    if (content.some((b: any) => b?.type === "tool_result")) return null;
    const blocks = content.filter(
      (b: any) => b?.type === "text" && typeof b.text === "string",
    );
    if (opts.allTextBlocks) {
      // A pasted-image / multi-part turn splits one typed message across
      // several text blocks; the prompt path keeps them all, in order.
      text = blocks.length ? blocks.map((b: any) => b.text as string).join("\n") : null;
    } else {
      text = blocks.length ? (blocks[0]!.text as string) : null;
    }
  }
  if (text === null) return null;
  text = unwrapLeadingPastedContent(text);

  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  // System pseudo-user lines injected when a turn is cancelled — "[Request
  // interrupted by user]" / "[... for tool use]". Bracket-wrapped, not a typed
  // prompt, so skip them and let the scan fall through to the next prose line.
  if (/^\[Request interrupted/.test(collapsed)) return null;
  return { raw: text.trim(), collapsed };
}

/**
 * The tag that wraps a message another Claude session sent. A line holding it
 * is a peer prompt; `scripts/backfill-peer-prompts.ts` prefilters files on it.
 */
export const PEER_MESSAGE_MARKER = "<cross-session-message";
/** The wrapper of a subagent hand-back, which shares the peer line's shape. */
const AGENT_MESSAGE_MARKER = "<agent-message";
const PEER_MESSAGE_RE = /<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?<\/cross-session-message>/;
const FROM_NAME_RE = /\bfrom-name="([^"]*)"/;

/**
 * A peer message's text and sender, or null when `obj` is not one: an `isMeta`
 * user line with `origin.kind: "peer"` whose content is wrapped in
 * `<cross-session-message>`. The text is `origin.body`, else the tag's inner
 * text; the sender is `origin.name`, else the tag's `from-name`.
 *
 * Excluded: a subagent hand-back (same `origin.kind`, wrapped in
 * `<agent-message>`), and the older peer format with no wrapper tag at all. On
 * the 2026-10-18 corpus that is 38 peer prompts against 1,992 hand-backs and 1
 * untagged line, with no line carrying both tags. The wrapper is whichever tag
 * opens FIRST, so a hand-back that quotes a peer tag stays a hand-back.
 */
function peerMessage(obj: any): { text: string; from: string | null } | null {
  if (obj?.origin?.kind !== "peer") return null;
  const content = messageContentText(obj.message?.content, true);
  if (content === null) return null;
  const at = content.indexOf(PEER_MESSAGE_MARKER);
  if (at === -1) return null;
  const agentAt = content.indexOf(AGENT_MESSAGE_MARKER);
  if (agentAt !== -1 && agentAt < at) return null;
  const tag = PEER_MESSAGE_RE.exec(content.slice(at));
  const body = obj.origin.body;
  const text = typeof body === "string" && body.trim() ? body : (tag?.[2] ?? "");
  const name = obj.origin.name;
  const from =
    typeof name === "string" && name.trim()
      ? name.trim()
      : FROM_NAME_RE.exec(tag?.[1] ?? "")?.[1]?.trim() || null;
  return { text, from };
}

/** The substring every `custom-title` line carries — the backfill's prefilter. */
export const CUSTOM_TITLE_MARKER = '"type":"custom-title"';

/**
 * A session's `/rename` name from a `{"type":"custom-title"}` line, or null.
 * The lines carry no timestamp and the CLI rewrites them every turn, so the
 * caller keeps the LAST one per session, in file then line order. A blank name
 * comes back as `""`: a clear, not a name.
 */
export function customTitleFromEntry(
  entry: unknown,
): { sessionId: string; customTitle: string } | null {
  const obj = entry as any;
  if (obj?.type !== "custom-title") return null;
  if (typeof obj.sessionId !== "string" || !obj.sessionId) return null;
  if (typeof obj.customTitle !== "string") return null;
  return { sessionId: obj.sessionId, customTitle: obj.customTitle.trim() };
}

/**
 * The text of a REAL user line (typed, or a peer message), whitespace-
 * collapsed and length-capped for use as a session title — or null when the entry is not such a line. The
 * scanner keeps the FIRST such line per session (the session_meta store fills a
 * NULL title only), so a later prose line never wins.
 *
 * A PEER message (see `peerMessage`) is a title source like a typed prompt: its
 * text is plain, so it skips the `<` rule below, and a body that is only an
 * argless slash command falls through like the typed one (`commandLine`).
 *
 * Two shapes reach it, and they are the two the user actually typed:
 *
 * - **Prose**, collapsed. Remaining XML-ish noise (`<local-command-stdout>…`,
 *   caveats, `<task-notification>…`) is dropped — a title is conservative, so
 *   anything still starting with `<` after the envelopes below is out. Note
 *   this is stricter than the prompt path, which admits `<!`-leading text.
 * - **A typed COMMAND that carries arguments**, rendered by `envelopeCommand`
 *   exactly as the prompt path renders it: `/fable-orchestrate <args>`,
 *   `! ls -la`. This used to be dropped with the noise, which left a campaign
 *   session launched as one slash command with no title at all — and cost the
 *   plan join its stronger signal, since `planSlugFromTitle` is written for the
 *   `/fable-orchestrate <slug>` spelling it was therefore never shown
 *   (`src/plans.ts`). An ARGLESS command (`/clear`, `/review`) is not a title
 *   and falls through to the next line — see `envelopeCommand`.
 *
 * `max` overrides the stored-title cap for callers that render the line
 * somewhere wider than the session list's stored `title` column.
 *
 * CHANGING THIS RULE CHANGES TITLES ALREADY ON SCREEN, which is not obvious
 * from the first-wins upsert that stores them: `/api/session-titles` re-derives
 * the line from the transcript on every project-page paint and the client takes
 * it whenever it is longer (`webclient.ts`), so a stored title only survives
 * while this function keeps deriving something no longer. Admitting commands
 * here moved 116 sessions' displayed titles from a later prose line to the
 * command they opened with — 80 `/review`, 16 `/fable-orchestrate` (measured
 * 2026-09-22). That is the rule being applied, not a bug, but a backfill's
 * insert-only discipline does NOT bound it. Admitting peers is the one change
 * that route refuses to apply over a typed title (`firstUserTitleFromEntry`).
 */
export function firstUserTextFromEntry(
  entry: unknown,
  max: number = SESSION_TITLE_MAX,
): string | null {
  return firstUserTitleFromEntry(entry, max)?.text ?? null;
}

/**
 * `firstUserTextFromEntry`'s line, and whether a PEER message produced it —
 * what `/api/session-titles` needs to keep a peer line from replacing a title
 * the user typed.
 */
export function firstUserTitleFromEntry(
  entry: unknown,
  max: number = SESSION_TITLE_MAX,
): { text: string; peer: boolean } | null {
  const turn = userTurnText(entry);
  if (!turn) return null;
  if (turn.peer) {
    const slash = PEER_SLASH_RE.exec(turn.collapsed);
    if (slash && !commandLine(slash[1]!, slash[2] ?? "", { requireArgs: true })) return null;
    return { text: capSessionTitle(turn.collapsed, max), peer: true };
  }
  // Args carry the author's newlines; a title is one line like every other.
  const command = envelopeCommand(turn.raw, turn.collapsed, { requireArgs: true });
  if (command) return { text: capSessionTitle(command.replace(/\s+/g, " ").trim(), max), peer: false };
  if (turn.collapsed.startsWith("<")) return null;
  return { text: capSessionTitle(turn.collapsed, max), peer: false };
}

/** One user turn (typed, or a peer message) as `/api/session-prompts` renders it. */
export interface UserPrompt {
  /** Raw text — newlines preserved, ends trimmed. Never length-capped here. */
  text: string;
  /**
   * `"command"` for typed slash commands, `"prompt"` for prose, `"peer"` for a
   * message another Claude session sent (`peerMessage`).
   */
  kind: "prompt" | "command" | "peer";
  /** The sending session's name, on `kind: "peer"` only; null when it gave none. */
  from?: string | null;
}

/** A peer body that is one slash command: name, then the rest as arguments. */
const PEER_SLASH_RE = /^\/(\S+)(?:\s+(.*))?$/;

// Non-global twins of COMMAND_NAME_RE for the prompt path: that constant is a
// /g regex (stateful `lastIndex`), only safe via `matchAll`. `<command-args>`
// content can span lines, hence the [\s\S] class and the lazy match.
const COMMAND_NAME_ONE = /<command-name>([^<\s]*)<\/command-name>/;
const COMMAND_ARGS_ONE = /<command-args>([\s\S]*?)<\/command-args>/;
/**
 * A command ENVELOPE is recognised by its opening tag only. Matching these tags
 * anywhere (the first cut) misfired on prose that merely quotes them: a real
 * 7.2k-char prompt discussing `<command-name>` came back as `/review 811`, and
 * one quoting only `<command-message>` was dropped entirely.
 */
const COMMAND_OPEN_RE = /^<command-(message|name|args)>/;
/** `!`-mode shell turns the CLI records as `<bash-input>ls -la</bash-input>`. */
const BASH_INPUT_ONE = /<bash-input>([\s\S]*?)<\/bash-input>/;

/**
 * The command a turn's envelope spells, as the user typed it — `/name args` for
 * a slash command, `! cmd` for a `!`-mode shell turn — or null when the turn is
 * not an envelope at all, or is a malformed one (no name, empty command).
 *
 * Shared by BOTH readers of a typed turn, which is the point: the title path
 * and the prompt path used to disagree about whether a slash command was a
 * typed turn, so a session launched as one `/fable-orchestrate …` was listed by
 * its session id while its own drill-down showed the command. One spelling, two
 * callers; the envelope rules below are documented on `userPromptFromEntry`.
 *
 * `requireArgs` is the TITLE path's one narrowing, and it is the difference
 * between a fix and a regression: a bare `/clear` or `/model` names the session
 * after the key the user pressed to start it. Unnarrowed, this change moves 543
 * title derivations — 536 distinct sessions, 7 of which have two transcripts —
 * and **383 of them land on an argless command**: 238 `/clear`, 45 `/model`, 15
 * `/review` (measured 2026-09-22 over 24,480 transcripts against the pre-change
 * database; both figures count derivations, so the "of them" is one basis). Dropping an argless command lets the harvest fall
 * through to the next line, which is what it does today. An argument list, by
 * contrast, IS the prompt: `/fable-orchestrate plans/<slug>.mdx …`.
 *
 * It governs the `<bash-input>` arm wholesale rather than by argument count —
 * see there.
 */
function envelopeCommand(
  raw: string,
  collapsed: string,
  opts: { requireArgs?: boolean } = {},
): string | null {
  if (COMMAND_OPEN_RE.test(collapsed)) {
    const name = (COMMAND_NAME_ONE.exec(raw)?.[1] ?? "").trim().replace(/^\//, "");
    // A command envelope with no name is malformed noise, not a typed turn.
    if (!name) return null;
    return commandLine(name, COMMAND_ARGS_ONE.exec(raw)?.[1] ?? "", opts);
  }

  if (collapsed.startsWith("<bash-input>")) {
    // A shell turn is never a TITLE, with or without arguments: `! ls` names
    // the key the user pressed exactly as `/clear` does, and ten of the fifteen
    // stored titles it displaced were that literal line (2026-09-22).
    if (opts.requireArgs) return null;
    const cmd = (BASH_INPUT_ONE.exec(raw)?.[1] ?? "").trim();
    return cmd ? `! ${cmd}` : null;
  }

  return null;
}

/**
 * `/name args` as the user typed it, or null when `requireArgs` drops an
 * argless one — `envelopeCommand`'s rule, shared with a peer body that is a
 * plain-text slash command (`firstUserTextFromEntry`).
 */
function commandLine(
  name: string,
  rawArgs: string,
  opts: { requireArgs?: boolean } = {},
): string | null {
  const args = rawArgs.trim();
  if (!args) return opts.requireArgs ? null : `/${name}`;
  return `/${name} ${args}`;
}

/**
 * One user turn (typed, or a peer message) in FULL (unlike
 * `firstUserTextFromEntry`, which collapses and truncates for a title), or null
 * when the entry is not a real turn.
 * Shares the real-turn predicate above; the differences are deliberate:
 *
 * - **Slash commands** — recognised only when the turn STARTS with one of
 *   `<command-message>` / `<command-name>` / `<command-args>` (tag order varies
 *   across CLI versions, so any of the three opens an envelope; matching them
 *   mid-text fabricated commands out of prose that merely quoted the tags).
 *   They come back as `kind: "command"` with the text the user actually typed:
 *   `/` + the `<command-name>` (leading slash stripped) + the `<command-args>`
 *   content when non-empty. `<command-message>` merely repeats the command word
 *   and is ignored, so `/commit and push` — never `/commit commit`.
 * - **`!`-mode shell turns** (`<bash-input>…</bash-input>`) are typed input too,
 *   returned as `kind: "command"` with the `! `-prefixed command line.
 * - **XML-ish noise** (a collapsed text starting with `<`) is dropped like on
 *   the title path, EXCEPT for the two cases above and `<!`-leading text: real
 *   prompts start with HTML comments (`<!-- research:jira -->…`) and with pasted
 *   markup (`<!DOCTYPE html>…`). Not enumerating tags keeps
 *   `<task-notification>`, `<local-command-stdout>`, `<conversation_history>`
 *   and future injected tags excluded for free.
 * - **Compaction boundaries** (`isCompactSummary`) are dropped. The CLI writes
 *   one as an ordinary prose user turn ("This session is being continued from a
 *   previous conversation…"), so nothing in the shared predicate catches it, and
 *   it listed as a prompt nobody typed — which also stranded the interrupted
 *   turn's closing prose on that phantom row instead of on the real prompt.
 *   Filtered HERE and not in `userTurnText`: the title path is differential-
 *   tested against the scanner's historical output, and a resumed session whose
 *   first user line is the summary has that text as its stored title.
 * - **Peer messages** come back as `kind: "peer"` with the body as sent and
 *   the sender in `from`, ahead of every rule above.
 */
export function userPromptFromEntry(entry: unknown): UserPrompt | null {
  if ((entry as any)?.isCompactSummary) return null;
  const turn = userTurnText(entry, { allTextBlocks: true });
  if (!turn) return null;
  const { raw, collapsed } = turn;
  // Another session's message is a prompt whatever it starts with: none of the
  // envelope or `<`-noise rules below describe text a peer wrote.
  if (turn.peer) return { kind: "peer", text: raw, from: turn.peer.from };

  const command = envelopeCommand(raw, collapsed);
  if (command) return { kind: "command", text: command };

  // An envelope we RECOGNISED but could not render (no `<command-name>`, an
  // empty `<bash-input>`) falls to the rule below and is dropped there: both
  // open with `<` and neither can open with `<!`. A guard here for the same
  // inputs was inert, and survived its own deletion with every test green.
  if (collapsed.startsWith("<") && !collapsed.startsWith("<!")) return null;
  return { kind: "prompt", text: raw };
}

/**
 * The MAIN LOOP's prose reply in one assistant entry — its `text` blocks joined
 * — or null when the entry carries none. A turn is many assistant entries and
 * most of them are pure tool calls; only the ones with prose come back here, so
 * a caller that keeps the LAST non-null per user turn ends up with what the
 * model said when it finished, which is the summary a reader wants.
 *
 * Sidechain entries are excluded: a subagent's prose is its own report to the
 * main loop, not an answer to the user's prompt. (In practice subagents write
 * separate `subagents/agent-*.jsonl` files, but the flag is the contract.)
 *
 * So are `isApiErrorMessage` entries — "API Error: 529 Overloaded…", "Not
 * logged in · Please run /login". The CLI synthesises those as assistant text,
 * and they land LAST in an aborted turn, so a caller keeping the last prose
 * would show the harness's failure notice as the model's answer.
 */
export function assistantTextFromEntry(
  entry: unknown,
  opts: { allowSidechain?: boolean } = {},
): string | null {
  if (!isAssistantProseEntry(entry, opts)) return null;
  const content = (entry as any).message.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string)
    .join("\n")
    .trim();
  return text || null;
}

/**
 * Is this entry an assistant turn whose prose may be read as the MODEL's own —
 * never the harness's, never (by default) a delegated subagent's?
 *
 * The flag list is exported as a predicate because it had three copies: this
 * one, `assistantTextFromEntry`'s, and `pipeline-markers.ts`'s gate on which
 * entries may state a pipeline marker. They must agree — a flag added to one
 * and not the others silently changes which turns a sink believes in.
 *
 * `allowSidechain` is the ONE axis on which callers legitimately differ. The
 * search corpus drops sidechain entries by contract (a subagent's report is not
 * an answer to the user's prompt); the reviewer-verdict extractor reads nothing
 * else, because every line of every real subagent transcript carries the flag.
 */
export function isAssistantProseEntry(
  entry: unknown,
  opts: { allowSidechain?: boolean } = {},
): boolean {
  const obj = entry as any;
  if (obj?.type !== "assistant" || obj?.message?.role !== "assistant") return false;
  if (!opts.allowSidechain && obj.isSidechain) return false;
  return !obj.isMeta && !obj.isApiErrorMessage;
}

/**
 * The prose of a message's `content`, or null when there is none.
 *
 * `skipToolResult` is the user-line rule: a turn carrying a `tool_result` block
 * is the model's own tool loop, never a delegation prompt. Both shapes occur —
 * a subagent's opening prompt line is very often a plain STRING content, which
 * is why `userPromptFromEntry` (block-array oriented AND sidechain-rejecting)
 * cannot be reused there: every line of an agent transcript is `isSidechain`.
 *
 * Lifted here from `transcripts.ts` when a fourth caller arrived: the pipeline
 * extractor flattens a `tool_result`'s content exactly this way, and a
 * hand-rolled fourth copy of "join the text blocks" is how the four drift.
 */
export function messageContentText(
  content: unknown,
  skipToolResult: boolean,
): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  if (skipToolResult && content.some((b: any) => b?.type === "tool_result")) return null;
  const parts = content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text as string);
  return parts.length ? parts.join("\n") : null;
}

/**
 * The project an entry belongs to: its own `cwd`, normalized to a project root,
 * falling back to the scan's per-file default when the entry has no `cwd`.
 *
 * One spelling, because it was three (`rowFromEntry`, `messageTextsFromEntry`,
 * `pipelineEventsFromEntry`) and `normalizeProject` STATS THE FILESYSTEM
 * walking up for a `.git` — a per-entry cost that a caller with no events to
 * write should not pay at all, which it now can avoid by calling this lazily.
 */
export function projectOf(entry: unknown, ctx: ParseContext): string {
  const cwd = (entry as any)?.cwd;
  return typeof cwd === "string" && cwd
    ? normalizeProject(cwd, ctx.isProjectRoot)
    : ctx.fallbackProject;
}

// --- Searchable text (message_text / FTS) ----------------------------------

/**
 * One searchable entry — a row of `message_text`, one per (uuid, kind).
 *
 * `kind` says which extractor produced the text, and each is a DIFFERENT slice
 * of a transcript entry, not three views of one:
 *
 * - `user` — a real user turn, typed or a peer message (`userPromptFromEntry`).
 * - `assistant` — the main loop's prose reply (`assistantTextFromEntry`).
 * - `paths` — the file paths and shell commands the entry's own tool_use blocks
 *   ask for (`toolPathsFromEntry`), normalized for snippets.
 *
 * An assistant entry can therefore yield BOTH an `assistant` and a `paths` row
 * — prose and tool calls live in the same message — which is why the key is
 * (uuid, kind) and not uuid alone.
 */
export interface MessageTextRecord {
  sessionId: string | null;
  /** The entry's own `uuid`. Half of the row's identity, with `kind`. */
  uuid: string;
  kind: "user" | "assistant" | "paths";
  project: string;
  /** Host label from the scan root; the store falls back to its own default. */
  host?: string;
  timestamp: string;
  /** Already truncated to `MESSAGE_TEXT_MAX_BYTES` — see `truncateMessageText`. */
  text: string;
}

/**
 * Longest text kept per searchable entry, in UTF-8 BYTES.
 *
 * A cap is not optional: the corpus contains pasted files and multi-hundred-KB
 * prompts, and an uncapped copy of every prose entry would put a second copy of
 * much of the transcript tree in the DB. 8 KB keeps 91.4% of typed prompts
 * whole — 2,612 of 30,428 are cut (measured over the full corpus, 2026-08-04).
 *
 * Applied at EXTRACTION, not at the write, so both sink families store byte-
 * identical text and the differential test compares the stored form directly.
 * (`agent_links.description` is capped at the write instead, and pays for it
 * with a normalization step in the differential dump.)
 */
export const MESSAGE_TEXT_MAX_BYTES = 8 * 1024;

/**
 * `s` cut to `max` UTF-8 bytes (default `MESSAGE_TEXT_MAX_BYTES`), never
 * mid-codepoint, and stripped of the two control characters the search snippet
 * format reserves.
 *
 * Bytes rather than chars because the budget being defended is index size, and
 * one emoji is four bytes of it. The backwards walk drops a trailing partial
 * sequence (continuation bytes are `10xxxxxx`) so the result is always valid
 * UTF-8 — a lone cut in the middle of a multi-byte character would otherwise
 * store a U+FFFD that no query can ever match.
 *
 * STX/ETX (U+0002/U+0003) go because `snippet()` uses them to mark matched runs
 * and `snippetSegments` in the palette splits on exactly those (see
 * `searchshared.ts`). A transcript line containing a literal STX — this session
 * is one, since the constants are written out in its own source — would forge a
 * highlight running to the end of the snippet. Cosmetic, not an injection: the
 * marks become `<mark>` around TEXT NODES either way, and the whole reason the
 * format uses control characters is that nothing downstream parses HTML. So the
 * containment is one `replace` at the point the text is captured, and applies to
 * NEW ROWS ONLY — existing rows keep whatever they stored, which is why the
 * renderer stays tolerant of an unterminated run rather than trusting this.
 *
 * `max` is a PARAMETER because a second consumer arrived with its own budget:
 * `pipeline-markers.ts` keeps 512-byte quotes of the lines it matched, and that
 * cut has to be this one (never mid-codepoint, control characters stripped)
 * rather than a second hand-rolled slice. Defaulted, so the text sink's call
 * site and every byte it has already stored are untouched.
 */
export function truncateMessageText(
  s: string,
  max: number = MESSAGE_TEXT_MAX_BYTES,
): string {
  s = s.replace(/[\u0002\u0003]/g, "");
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return s;
  let end = max;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Whether a transcript file is a SUBAGENT's, for the text sink's file-level
 * exclusion. Two independent rules, both required — measured over the corpus on
 * 2026-08-04:
 *
 * 1. basename `agent-*.jsonl` — 696 files in the rsync'd macpro tree sit FLAT
 *    under their project dir with no `subagents/` component at all (the old
 *    layout), and the path rule alone misses every one.
 * 2. any `/subagents/` path component — 42 files under a `subagents/` dir are
 *    NOT named `agent-*` (`chain-*.jsonl` and friends), and the basename rule
 *    alone misses those.
 *
 * Deliberately LOOSER than `agentIdFromPath` (which demands both, because it
 * derives an ownership claim) and looser than `AGENT_FILE_RE` (basename only).
 * This one only ever excludes: the cost of a false positive is one unsearchable
 * main transcript, the cost of a false negative is a subagent's chatter in the
 * user's search results, and the corpus says the two rules together are what it
 * takes to have neither.
 *
 * The FLAG-level exclusion (`isSidechain`, and `isMeta` but for peer messages)
 * is belt to this braces — it runs inside `userTurnText` and
 * `assistantTextFromEntry` regardless.
 */
export function isSubagentTranscript(file: string): boolean {
  const base = file.slice(file.lastIndexOf("/") + 1);
  if (/^agent-.+\.jsonl$/.test(base)) return true;
  return `/${file}/`.includes("/subagents/");
}

/** Separators pre-split in `paths` text — see `toolPathsFromEntry`. */
const PATH_SEPARATORS = /[/._-]+/g;

/**
 * The file paths and shell commands one entry's own `tool_use` blocks ask for,
 * as one normalized line — or null when it has none.
 *
 * WHICH TOOLS, exhaustively: `Read`, `Edit` and `Write` contribute their
 * `input.file_path`; `Bash` contributes its `input.command`. Nothing else, and
 * specifically NOT `Glob`/`Grep` (their `pattern` is the model's guess, not a
 * path the session touched) nor `NotebookEdit`/`MultiEdit` (absent from this
 * corpus). Tool RESULTS stay out entirely — that is file content, not what the
 * session was about, and it is the bulk of the bytes.
 *
 * NORMALIZATION: `/`, `.`, `-` and `_` become spaces, and runs of whitespace
 * collapse. This is a SNIPPET concern, not a matching one — unicode61 already
 * splits on all four when it tokenizes, so `store.ts` matches `store` either
 * way; storing the pre-split form is what keeps a rendered snippet from being a
 * 200-char absolute path with one word highlighted in the middle of it.
 *
 * WHOSE tool calls: `assistantTextFromEntry`'s entry gate is repeated here
 * verbatim (`type === 'assistant'` AND `message.role === 'assistant'`), so this
 * only ever reads the MODEL's own blocks. Measured over the full corpus
 * (27,291 files, 2026-08-04): every one of the 322,907 entries carrying a
 * Read/Edit/Write/Bash `tool_use` is already assistant/assistant, so the gate
 * costs nothing today — it is here so a future `type: 'system'` or harness-
 * authored line that happens to embed tool_use blocks cannot quietly enter the
 * corpus, the way the two prose extractors already cannot be entered that way.
 *
 * Sidechain/meta entries are dropped here explicitly. The two prose extractors
 * do it inside their own shared predicate; this one has no such predicate to
 * inherit, and a subagent's Read calls are exactly as unwanted as its prose.
 */
export function toolPathsFromEntry(entry: unknown): string | null {
  const obj = entry as any;
  if (obj?.type !== "assistant" || obj?.message?.role !== "assistant") return null;
  if (obj.isSidechain || obj.isMeta) return null;
  const content = obj.message.content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (block?.type !== "tool_use") continue;
    const input = block.input;
    if (!input || typeof input !== "object") continue;
    const raw =
      block.name === "Read" || block.name === "Edit" || block.name === "Write"
        ? input.file_path
        : block.name === "Bash"
          ? input.command
          : undefined;
    if (typeof raw === "string" && raw.trim()) parts.push(raw);
  }
  if (!parts.length) return null;
  const text = parts
    .join(" ")
    .replace(PATH_SEPARATORS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

/**
 * Every searchable row one transcript entry yields (0–2 in practice: prose and
 * paths never come from the same entry TYPE, but an assistant entry can carry
 * both prose and tool calls).
 *
 * THE single extraction point, shared by the live scanner and the standalone
 * backfill so the two cannot drift: a backfill that re-implemented "which turns
 * are searchable" would be a second, unreviewed definition of the corpus.
 *
 * What it does NOT include, and why:
 * - tool RESULTS — file contents, command output, search hits. The bulk of the
 *   bytes and almost none of the recall value.
 * - machine-injected user turns (`isMeta`) and cancelled-turn pseudo-lines,
 *   dropped by `userPromptFromEntry`'s shared predicate. A peer message is the
 *   one `isMeta` line kept: it lands as a `user` row like a typed prompt.
 * - `isApiErrorMessage` assistant turns, dropped by `assistantTextFromEntry`.
 *   NOTE what that narrows: "assistant text" here means what the MODEL said,
 *   never what the harness said on its behalf ("API Error: 529 Overloaded"), so
 *   searching for an error notice will not find it. That is the same rule the
 *   session drill-down already renders under, deliberately kept identical.
 * - anything from a subagent transcript — see `isSubagentTranscript`, applied
 *   by the CALLER at file level, plus the per-entry `isSidechain` drop above.
 *
 * Entries with no `uuid` (the CLI's `mode` / `permission-mode` / snapshot
 * bookkeeping lines) yield nothing: the row's identity is (uuid, kind), and a
 * row that cannot be identified cannot be de-duplicated on re-read.
 */
export function messageTextsFromEntry(
  entry: unknown,
  ctx: ParseContext,
): MessageTextRecord[] {
  const obj = entry as any;
  const uuid = typeof obj?.uuid === "string" ? obj.uuid : "";
  if (!uuid) return [];

  const base = {
    sessionId: typeof obj.sessionId === "string" ? obj.sessionId : null,
    uuid,
    project: projectOf(obj, ctx),
    host: ctx.host,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : "",
  };

  const out: MessageTextRecord[] = [];
  const add = (kind: MessageTextRecord["kind"], text: string | null) => {
    if (text) out.push({ ...base, kind, text: truncateMessageText(text) });
  };
  add("user", userPromptFromEntry(entry)?.text ?? null);
  add("assistant", assistantTextFromEntry(entry));
  add("paths", toolPathsFromEntry(entry));
  return out;
}

/**
 * Whether this entry is a REAL user turn (typed prompt / queued message), the
 * boundary that closes open skill spans. Tool-result user lines are the
 * model's own tool loop, not a new turn, and never close a span.
 */
export function isUserTurnBoundary(entry: unknown): boolean {
  const obj = entry as any;
  if (obj?.type !== "user" || obj?.message?.role !== "user") return false;
  const content = obj.message.content;
  if (typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  return !content.some((b: any) => b?.type === "tool_result");
}
