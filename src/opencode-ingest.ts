// Read-only reader for opencode's own SQLite store (`~/.local/share/opencode/
// opencode.db`), producing the same `UsageRow`s the Claude JSONL parser
// produces — one row per assistant message, tagged `provider: "opencode"`.
//
// UNLIKE `codex-ingest.ts`, which owns its own tables, this module owns NO
// storage. It reads and returns rows; deciding what to do with them (and
// persisting the watermark) is `opencode-scan.ts`'s job. The split is what lets
// this half be exercised against a real 336 MB opencode database with no
// dashboard database anywhere near it.
//
// WHY A READER AND NOT A COPY OF THE FILE WALK. opencode's transcripts are not
// files; they are rows in a live, WAL-mode SQLite database that opencode may be
// writing to right now. So there is no mtime/size cursor to keep and no
// directory to walk. The incremental unit is `message.time_updated`, a
// millisecond clock, and the whole cursor is one integer.
//
// `time_updated` IS NOT A COMMIT CLOCK, which is the whole reason
// `OPENCODE_WATERMARK_OVERLAP_MS` exists below. Measured on the live database
// 2026-08-31: for 5532 of 5723 assistant rows it equals the blob's own
// `time.completed` exactly or within 1 ms — a timestamp the writer captures when
// the model finishes, not when SQLite commits — and 189 of the remaining 191
// carry a single bulk stamp (1772440973445, shared by 257 rows of both roles) up
// to 38.8 days away from their own `time.completed`. The last two are not on that
// stamp or on any other shared one; they simply sit 2 ms past their own
// `time.completed`. A value stamped before the write,
// and a bulk rewrite that puts hundreds of rows on ONE millisecond, are both
// ways a row can become visible already at or behind the watermark a previous
// pass took.
//
// WHOSE DATABASE THIS IS. It belongs to the machine that ran opencode, so `host`
// is a parameter rather than something derived from a remote root, and
// `isProjectRoot` is the real filesystem predicate.
//
// It used to be LOCAL-ONLY BY RULING — never synced to the dashboard host.
// RULING RETRACTED (PR: session provenance, 2026-09-15): a `.backup` snapshot
// of the opencode database IS now pushed to the dashboard host by
// `deploy/com.rune.agent-usage-push-opencode.plist`, and
// `config.opencodeDb`'s object form `{ path, host }` is what files its rows
// under the machine that RAN opencode rather than the one ingesting them. The
// consequence for this module is narrow and worth stating: on a host
// ingesting somebody else's snapshot, `host` names a machine this process is
// not running on, and `isProjectRoot` is answering about repositories that
// may not be on this disk at all (a path that is not a project root there
// keys as itself, which is the same answer the Claude side's remote-tree
// heuristic gives).

import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { UsageRow } from "./parse";
import { normalizeProject, type IsProjectRoot } from "./project";
import {
  bashWriteTargets,
  jiraKeysInText,
  textAfterSkillFooter,
  type SessionFileOp,
  type SessionFileTouch,
  type SessionJiraTouch,
} from "./session-files";
import { gitProjectRoot } from "./projectroot";
import {
  opencodeMaxUpdated,
  opencodeSchema,
  readOpencodeSessions,
  readV2OnlyAssistantMessages,
  readV2OnlyParts,
  type OpencodeSessionRow,
} from "./opencode-v2";

/** `messages.provider` value every row this reader emits carries. */
export const OPENCODE_PROVIDER = "opencode";

/**
 * How far BEHIND the caller's watermark the incremental read actually starts.
 *
 * The naive cursor (`time_updated > since`, with `since` the previous pass's
 * whole-table `MAX`) drops two classes of row permanently, both because
 * `time_updated` is a content timestamp rather than a commit clock (see the
 * header):
 *
 *   a. TIES. A row written after the snapshot that lands on exactly the
 *      watermark millisecond is `> since`-excluded forever. Not hypothetical:
 *      the live database has five shared `time_updated` values, one of them
 *      shared by 257 rows — an opencode schema migration stamped every row it
 *      touched with a single millisecond. A migration running between two ingest
 *      passes would put hundreds of rows on the boundary at once.
 *   b. LATE COMMITS WITH AN EARLIER STAMP. `time_updated` is captured when the
 *      model finishes; the row reaches the database afterwards, and the
 *      whole-table `MAX` may already have been moved past it by another
 *      session's row. That row is then behind the watermark before it is ever
 *      visible.
 *
 * Re-emission is free — the downstream upsert dedups on
 * `(message_id, request_id)` — so the fix is to re-read a fixed window rather
 * than to make the cursor cleverer. An hour is the smallest window that covers
 * a whole assistant turn (the gap between `time.completed` and the commit) with
 * room to spare, and it is cheap: measured on the live database, a caught-up
 * read with this overlap re-emits 10 of 5723 assistant rows (6 h would re-emit
 * 213, 24 h would re-emit 583).
 *
 * It does NOT cover the 38-day migration stamp, and cannot: no finite overlap
 * does. A bulk rewrite of historical rows is a full-re-read event, which is the
 * wiring PR's problem, not the cursor's.
 */
export const OPENCODE_WATERMARK_OVERLAP_MS = 60 * 60 * 1000;

/**
 * Project key for an opencode row that cannot be attributed to a real
 * repository — deliberately NOT a path.
 *
 * ~1% of the assistant messages in the live database carry `path.root === "/"`
 * (opencode's "no project detected" spelling). Neither of the two honest-looking
 * fallbacks is acceptable:
 *
 *   - `"/"` itself would render as an empty label and sort next to nothing;
 *   - the session's own directory, when it is the user's home directory or any
 *     other non-repository, MANUFACTURES a project that the Claude side has
 *     never had a row under, and it would silently swallow every unattributed
 *     session into one plausible-looking bucket.
 *
 * The dollars still have to be visible, so they land here instead: a key that
 * cannot be mistaken for a directory (no leading slash, a colon in it), is
 * stable, and says what it means. `projectLabel` renders it verbatim because it
 * has no `/` to split on.
 */
export const OPENCODE_UNATTRIBUTED_PROJECT = "opencode:unattributed";

/**
 * `source_file` for every emitted row: the absolute path of the opencode
 * database itself.
 *
 * `SqliteStore.assertStorableKey` demands an ABSOLUTE key on any store that was
 * given a path base, so a relative marker makes the upsert throw. The
 * db path is both absolute and true — it is the file the row came from — which
 * is worth more than a prettier synthetic marker. It is not a JSONL file, so
 * nothing that tries to re-read it as a transcript will find lines; that is
 * correct, because there is no per-session transcript file to point at.
 */
export function opencodeSourceFile(dbPath: string): string {
  return dbPath;
}

/**
 * Open opencode's database READ-ONLY.
 *
 * The one place the read-only decision is spelled, so that it is a property of
 * the reader a test can hold rather than a string literal repeated at the call
 * site. This is somebody else's live database, opened while its owner may be
 * mid-write; a read-only handle is the only thing that makes a bug in here
 * incapable of damaging it.
 *
 * `pathToFileURL`, NOT string interpolation. A `file:` URI is a URI: in
 * `file:/some/db#1?mode=ro` the `#` starts a fragment, so SQLite would silently
 * open `/some/db` — a DIFFERENT, truncated path — with `mode=ro` never applied,
 * and `%` would be read as a percent-escape. Both characters are legal in a
 * macOS path. `pathToFileURL` percent-encodes them.
 *
 * WAL SIDECARS. A read-only open of a WAL database needs its `-wal`/`-shm`
 * companions to be present and readable; without them SQLite fails with a bare
 * "unable to open database file" that names nothing. Rethrowing with the path
 * and the reason is the whole handling this PR does — deciding when to retry, or
 * to fall back to `immutable=1`, belongs to the wiring PR that owns the cadence.
 */
export function openOpencodeDb(dbPath: string): Database {
  const uri = `${pathToFileURL(dbPath).href}?mode=ro`;
  let db: Database | null = null;
  try {
    db = new Database(uri);
    // `bun:sqlite` OPENS LAZILY (measured): the constructor returns a handle for
    // a database that has not been touched, and the failure arrives at the first
    // statement instead. Without forcing it here, every open error would escape
    // this catch and reach the caller as a bare "unable to open database file".
    db.exec("SELECT 1");
    return db;
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* nothing was open to close */
    }
    throw new Error(
      `cannot open the opencode database read-only at ${dbPath}: ` +
        `${err instanceof Error ? err.message : String(err)} — a read-only open of a WAL ` +
        `database requires its -wal/-shm sidecars; is opencode's database present and readable?`,
      { cause: err },
    );
  }
}

export interface OpencodeReadOptions {
  /** Host label for the emitted rows — the machine that ran opencode. */
  host: string;
  /**
   * Watermark from the previous read. Messages with
   * `time_updated > sinceTimeUpdated - OPENCODE_WATERMARK_OVERLAP_MS` are
   * emitted — the overlap is deliberate and its reasoning is on that constant.
   * Omit for a full read.
   */
  sinceTimeUpdated?: number;
  /**
   * The cursor for the v2 tables, when it differs from `sinceTimeUpdated`:
   * `ingestOpencode` passes 0 once for a watermark a v1-only reader stored,
   * which never read `session_message` (see `opencodeIngestState`). Defaults
   * to `sinceTimeUpdated`.
   */
  v2SinceTimeUpdated?: number;
  /**
   * Project-root predicate, injected for testability. Defaults to
   * `gitProjectRoot` (a directory containing a `.git` entry) — the same
   * predicate the local Claude scan uses, which is what makes an opencode row
   * and a Claude row in the same repository land on the same key. Note that
   * `existsSync` accepts a `.git` FILE, so a sibling git worktree
   * (`<repo>-claude`) keys as ITSELF, exactly as it does on the Claude side.
   */
  isProjectRoot?: IsProjectRoot;
}

/**
 * Title of a root session, as opencode's model wrote it.
 *
 * WRITTEN LATEST-WINS, through `SqliteStore.upsertOpencodeSessionMeta`'s
 * `ON CONFLICT DO UPDATE` — not the Claude path's `INSERT OR IGNORE`, under
 * which the FIRST title a session was seen with would win forever. opencode
 * rewrites a session's title as the conversation develops, so first-seen-wins
 * would freeze whatever the title happened to be minutes into a session that
 * then runs for hours.
 *
 * That rule needs THIS list to be independent of the message watermark, which
 * is why the read below is unconditional (see `OpencodeReadResult.titles`): a
 * caught-up pass emits no rows, and titles derived from the emitted rows would
 * have made "latest wins" mean "latest wins inside the overlap window" — the
 * freeze again, one hour later.
 */
export interface OpencodeSessionTitle {
  /** Root session id — the same value the emitted rows carry as `sessionId`. */
  sessionId: string;
  title: string;
}

export interface OpencodeReadResult {
  /** Assistant-message rows, ascending by `time_updated`. */
  rows: UsageRow[];
  /** The rows `isForkCopy` kept out of `rows`; `scripts/delete-fork-copies.ts` reads them. */
  forkCopies: UsageRow[];
  /**
   * `MAX(message.time_updated)` as of this read — the value to pass back as
   * `sinceTimeUpdated` next time. Never moves backwards past the watermark it
   * was given, so an empty read is a no-op rather than a rewind.
   *
   * OVER THE WHOLE TABLE, user rows included, and therefore often AHEAD of the
   * newest row this read emitted. (Measured on the live database: the newest
   * message was a `user` row at 1788183742914 while the newest assistant row was
   * 1788183742814.) Every row present in the snapshot has `time_updated <= MAX`,
   * so advancing to the MAX can only skip rows this read already returned —
   * rows written LATER are what `OPENCODE_WATERMARK_OVERLAP_MS` covers, and it
   * is the reason a whole-table MAX is safe to keep rather than something to
   * work around here. Taking the max over the EMITTED rows instead would re-read
   * the tail of the table on every pass forever.
   */
  watermark: number;
  /**
   * Titles of EVERY root session in the source database, read unconditionally
   * — deliberately NOT scoped to the rows this pass emitted.
   *
   * A title edit does not bump `message.time_updated`, so it is invisible to the
   * watermark: on a caught-up pass the emitted set is empty (or is the overlap
   * window's tail), and titles derived from it would leave a retitled older
   * session frozen forever. Reading them all decouples the two clocks, and it is
   * free — `session` holds 200 rows on the live database, 78 of them roots
   * (re-measured 2026-08-31), and the whole table is already loaded for the
   * parent walk.
   *
   * Every root, not only the ones with stored rows: which of them is worth a
   * `session_meta` row is the WRITER's decision (`ingestOpencode` skips a
   * session this dashboard holds no message for, because it has nothing to date
   * it by), and the reader owns no storage.
   */
  titles: OpencodeSessionTitle[];
}

type SessionRow = OpencodeSessionRow;

interface MessageRow {
  id: string;
  session_id: string;
  time_created: number;
  time_updated: number;
  data: string;
}

/**
 * Normalize a model id for the price table: `claude-opus-4.8` -> `claude-opus-4-8`.
 *
 * THE REASON THIS MODULE EXISTS AT ALL. `PRICING` is keyed dash-only, and
 * `priceForModel` resolves by exact match then longest PREFIX — so a dotted id
 * matches no key at all and its tokens fall into the `<unknown>` bucket. The
 * live database has 835 messages on `claude-opus-4.8` and 4 on
 * `claude-opus-4.8-fast`; unnormalized, that is real Opus spend rendered as
 * "unknown model".
 *
 * Applied UNIFORMLY, never conditionally on the id looking like a Claude model:
 * `gpt-5.2-codex` becoming `gpt-5-2-codex` and `qwen3.6:35b-a3b-mlx-bf16`
 * becoming `qwen3-6:35b-a3b-mlx-bf16` changes nothing that matters — neither is
 * in the price table under either spelling, both legitimately price at $0, and
 * a special case keyed on "starts with claude-" would be a second, silently
 * diverging notion of which ids are Claude's.
 */
export function normalizeOpencodeModel(modelId: string): string {
  return modelId.replaceAll(".", "-");
}

/**
 * The project root `dir` belongs to, or null when no ancestor is one.
 *
 * Used ONLY for class B above. `normalizeProject` cannot answer this on its own:
 * when it finds no root it falls back to the (worktree-stripped) input, which is
 * the right answer for a Claude `cwd` and for class A — a session started in a
 * scratch directory should group under that directory — but the wrong one for a
 * class-B candidate, where the same fallback is how the home directory would
 * become a project key for a session opencode itself could not attribute.
 * Re-testing the result with the same predicate separates "found a root" from
 * "gave up", and keeps the ROOT-FINDING logic itself in exactly one place.
 */
function projectRootOrNull(dir: string, isProjectRoot: IsProjectRoot): string | null {
  if (!dir || !isAbsolute(dir) || dir === "/") return null;
  const p = normalizeProject(dir, isProjectRoot);
  return isProjectRoot(p) ? p : null;
}

/**
 * Project key for one message. Exported so the precedence is testable without
 * routing every case through a fixture row.
 *
 * TWO CLASSES, and the split is `path.root === "/"` — opencode's "no project
 * detected" spelling — not a judgement about whether the directory looks like a
 * repository:
 *
 *   A. `path.root` absolute and not `/`: `normalizeProject` WITH ITS NATURAL
 *      FALLBACK, exactly as the Claude ingest keys a `cwd`. So a session run in
 *      a genuine non-repository directory keys as that directory, and the two
 *      providers land on the same key for the same directory — with ONE traded
 *      exception: `attributableProject` sentinels a key equal to `$HOME`, where
 *      the Claude ingest keys it as `$HOME` (12 production rows do). That is
 *      acceptance 11 deliberately outranking exact parity; a user whose home
 *      directory is itself a git repository loses that attribution too. Re-testing the
 *      result and sentinelling a miss — which is what this function used to do —
 *      is stricter than the Claude side and therefore DIVERGES from it: measured
 *      2026-08-31, production's Claude rows carry 61 project keys that are not
 *      git roots, covering 6095 rows (a skills directory at 29 rows, agent
 *      scratch directories, `/private/tmp` at 145). Those are real projects on
 *      the dashboard today; an opencode session in one of them must not sentinel.
 *
 *   B. `path.root === "/"` (or absent): there is no root to key by, so the
 *      session's own `directory` is consulted — but only when a real project
 *      root is found at or above it, since the fallback here would be the home
 *      directory or another non-repository that MANUFACTURES a project. 3 of the
 *      69 such rows in the live database were started inside a real repository
 *      and are attributed properly; the other 66 reach the sentinel.
 *
 * BOTH CLASSES END IN `attributableProject`, which is where the promise
 * acceptance 11 makes is actually kept. Class A's natural fallback is exactly
 * what makes that guard load-bearing rather than decorative: `path.root = $HOME`
 * is absolute and is not `/`, so without it a session opencode DID attribute —
 * to the home directory — keys as `$HOME`, which is the same
 * one-plausible-looking-bucket outcome class B withholds its fallback to avoid.
 */
export function opencodeProjectKey(
  pathRoot: string | null,
  sessionDirectory: string | null,
  isProjectRoot: IsProjectRoot,
): string {
  if (pathRoot && isAbsolute(pathRoot) && pathRoot !== "/") {
    return attributableProject(normalizeProject(pathRoot, isProjectRoot));
  }
  const found = sessionDirectory ? projectRootOrNull(sessionDirectory, isProjectRoot) : null;
  return attributableProject(found ?? OPENCODE_UNATTRIBUTED_PROJECT);
}

/**
 * Read once: the ingesting process's home directory cannot change under it, and
 * this runs per row.
 */
const HOME_DIR = homedir();

/**
 * The three keys no row may carry, whatever produced them.
 *
 *   - `""` — `normalizeProject("//")` and `normalizeProject("/.claude/worktrees/x")`
 *     both reduce to it (a trailing slash stripped, a worktree prefix stripped,
 *     nothing left); it would render as a blank row.
 *   - `HOME_DIR` — reachable through BOTH classes: a class-A `path.root` of
 *     `$HOME`, and a class-B session directory under a `$HOME` the predicate
 *     accepts as a root. Compared against `os.homedir()` rather than a shape
 *     like `/Users/<segment>`, which is wrong on Linux and wrong for any
 *     non-standard home. NOT a "looks like a home directory" rule: a
 *     SUBdirectory of `$HOME` keys as itself, exactly as production's Claude
 *     ingest keys such a `cwd`.
 *   - `"/"` — REACHABLE, and therefore load-bearing. The call-site guards
 *     exclude `/` as an input, not as a result: `stripWorktree` strips a
 *     worktree suffix with a greedy prefix capture, so an input like
 *     `//.claude/worktrees/x` normalizes to `/` itself (measured; the round-2
 *     verify pass proved dropping this member is test-distinguishable through
 *     both classes). The pin test for this member is a named follow-up in the
 *     PR body.
 */
function attributableProject(key: string): string {
  if (!key || key === "/" || key === HOME_DIR) return OPENCODE_UNATTRIBUTED_PROJECT;
  return key;
}

/**
 * Walk `parent_id` to the top-most session, defensively.
 *
 * WHY THE ROOT AND NOT `message.session_id`. An opencode subagent is a separate
 * row in `session`, where a Claude subagent shares its parent's session id and
 * is distinguished only by a non-null `agent_id`. Carrying the child's own id
 * through as `sessionId` therefore leaves the dashboard's delegation views
 * unable to join a subagent's spend to the session that launched it — measured
 * in the prototype as $94 landing in `delegationByModel`'s UNATTRIBUTED_PARENT
 * bucket. The visible consequence, which is correct and must not be "fixed", is
 * that the session list shows one row per ROOT, not one per opencode session.
 *
 * Measured depth in the live database is exactly 1 (2026-08-31: 78 roots, 122
 * children, 0 grandchildren, 0 cycles). The visited set and the loop are for the
 * schema, not for the data: `session.parent_id` is a self-referencing column with
 * nothing stopping a cycle, and an ingest that hangs is worse than one that
 * attributes a cyclic chain arbitrarily.
 *
 * WHAT THE VISITED SET ACTUALLY DOES, stated exactly because "attributes the
 * chain to wherever it entered" would be wrong: the walk stops on the LAST
 * session before the repeat, so a two-session cycle A<->B resolves A to B and B
 * to A — two mutual "roots", not one. That is termination, not attribution: a
 * cyclic chain has no root to find, and any answer is arbitrary. Since no cycle
 * exists in the data, making the answer canonical would be untestable ceremony;
 * the guarantee worth having is only that the loop ends.
 */
function rootSessionId(sessionId: string, byId: Map<string, SessionRow>): string {
  const seen = new Set<string>([sessionId]);
  let cur = sessionId;
  for (;;) {
    const parent = byId.get(cur)?.parent_id;
    if (!parent || seen.has(parent) || !byId.has(parent)) return cur;
    seen.add(parent);
    cur = parent;
  }
}

/**
 * A non-empty string, TRIMMED — the same treatment `sessionFilesFromEntry`
 * gives a Claude `file_path`, so one padded path is not a second row beside its
 * own clean spelling.
 */
function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Bounds on an epoch-millisecond value this reader will turn into a timestamp.
 *
 * `new Date(x).toISOString()` THROWS a RangeError for any |x| > 8.64e15, and
 * `typeof x === "number"` does not exclude `Infinity`, `NaN`, or `1e21`. One
 * such value in a blob we do not own would abort the entire read — the opposite
 * of the skip-don't-throw policy the `JSON.parse` guard already states.
 *
 * The window is deliberately much tighter than `Date`'s: an opencode message
 * dated outside 2000..2100 is not a timestamp this dashboard can use, whether it
 * throws or not. A year-5138 row would sort past every real row and stretch every
 * date axis it landed on.
 */
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const MAX_TIMESTAMP_MS = Date.UTC(2100, 0, 1);

export function timestampMs(v: unknown): number | null {
  return typeof v === "number" &&
    Number.isFinite(v) &&
    v >= MIN_TIMESTAMP_MS &&
    v <= MAX_TIMESTAMP_MS
    ? v
    : null;
}

/**
 * Whether a message is the copy a fork made of another session's message.
 *
 * opencode forks a session by copying its messages under new ids with their
 * `time.created` kept, so a copy is older than the session holding it, and its
 * tokens are the original's. Nobody looks the original up: if opencode deleted
 * its session before any ingest read it, that spend is counted nowhere. The same
 * rule as the pipeline's («ONE CALL, ONE SET OF ROWS, ACROSS FORKS»,
 * `opencode-pipeline.ts`). Strictly before: a message on the session's own
 * millisecond is its own. A session with no usable creation time says nothing,
 * so its messages are kept.
 */
export function isForkCopy(messageCreated: number, sessionCreated: unknown): boolean {
  const created = timestampMs(sessionCreated);
  return created !== null && messageCreated < created;
}

/**
 * Read opencode usage rows out of `dbPath`.
 *
 * OPENED READ-ONLY through `openOpencodeDb` — see there for why the URI is
 * built rather than interpolated, and what a missing WAL sidecar reports.
 * (Verified against the live WAL database with opencode running; a
 * `CREATE TABLE` on that handle fails with "attempt to write a readonly
 * database", which `test/opencode-ingest.test.ts` pins THROUGH THE HELPER.)
 *
 * The two queries run inside one deferred transaction so the watermark and the
 * rows come from the SAME snapshot. Without it a message written between the
 * row query and the `MAX` query would be skipped forever: the watermark would
 * already cover it.
 */
export function readOpencodeUsage(
  dbPath: string,
  opts: OpencodeReadOptions,
): OpencodeReadResult {
  const isProjectRoot = opts.isProjectRoot ?? gitProjectRoot;
  const since = opts.sinceTimeUpdated ?? 0;
  // NOT clamped at 0, and the clamp that used to be here was neither cosmetic
  // nor harmless. On a FULL read (`since = 0`) `Math.max(0, since - OVERLAP)`
  // makes the cursor `time_updated > 0`, which silently drops any row stamped 0
  // — a value the column's NOT NULL integer type permits and a writer can
  // produce, and one whose row still carries a usable `time.created`. Unclamped,
  // the same read asks `> -3600000` and returns it. Nothing else changes: SQLite
  // compares a negative cursor exactly as it compares a positive one.
  const effectiveSince = since - OPENCODE_WATERMARK_OVERLAP_MS;
  const v2EffectiveSince = (opts.v2SinceTimeUpdated ?? since) - OPENCODE_WATERMARK_OVERLAP_MS;
  const sourceFile = opencodeSourceFile(dbPath);

  const db = openOpencodeDb(dbPath);
  let sessions: SessionRow[];
  let messages: MessageRow[];
  let maxUpdated: number;
  try {
    db.exec("BEGIN DEFERRED");
    try {
      const schema = opencodeSchema(db);
      sessions = readOpencodeSessions(db, schema);
      // ROLE LIVES IN THE BLOB, not in a column: `message` has no `role`, and
      // ~8% of its rows are `role: "user"` entries that carry no top-level
      // `modelID`, no `path` and no `tokens`. `messages.model` and
      // `messages.project` are NOT NULL, so those rows have nothing to become —
      // they are prompts, not billable events. Filtering in SQL rather than in
      // the loop also keeps the blobs of 467 user messages out of memory.
      //
      // THE `CASE` IS THE MALFORMED-BLOB GUARD, and it is not interchangeable
      // with `json_valid(data) AND json_extract(...)`. SQLite's `json_extract`
      // RAISES "malformed JSON" rather than returning NULL (measured), so one
      // truncated blob in a database we do not own would abort every future
      // read — and the `JSON.parse` guard below could never see it, because the
      // read dies in SQL. A leading `json_valid` term only helps if the planner
      // keeps the AND terms in written order, which it does not promise;
      // substituting `'{}'` inside a `CASE` is short-circuiting by construction,
      // and `json_extract('{}', '$.role')` is NULL, so the row is filtered out.
      const v1Messages = !schema.v1 ? [] : db
        .query(
          `SELECT id, session_id, time_created, time_updated, data
             FROM message
            WHERE json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END,
                               '$.role') = 'assistant'
              AND time_updated > ?
            ORDER BY time_updated, id`,
        )
        .all(effectiveSince) as MessageRow[];
      // v2 adds only the ids `message` lacks (see `opencode-v2.ts`), so the
      // frozen v1 rows stay what they were before the upgrade.
      messages = [...v1Messages, ...readV2OnlyAssistantMessages(db, schema, v2EffectiveSince)];
      maxUpdated = opencodeMaxUpdated(db, schema);
    } finally {
      // ROLLBACK, not COMMIT: nothing in here writes, so the two leave the same
      // state behind and no test can distinguish the substitution. That is the
      // only part that was enumerated. The `catch` is a SEPARATE claim and is
      // not: it is here because this runs in a `finally`, where an exception
      // raised now would REPLACE the body's, and observing it would need a
      // ROLLBACK that throws — untested rather than proven untestable, and the
      // same goes for dropping the statement entirely.
      try {
        db.exec("ROLLBACK");
      } catch {
        /* the transaction is already gone; the body's error, if any, wins */
      }
    }
  } finally {
    db.close();
  }

  const byId = new Map<string, SessionRow>(sessions.map((s) => [s.id, s]));

  const rows: UsageRow[] = [];
  const forkCopies: UsageRow[] = [];
  for (const m of messages) {
    let data: any;
    try {
      data = JSON.parse(m.data);
    } catch {
      // A row whose blob does not parse carries no tokens we could attribute.
      // Skipping it loses nothing; throwing would stop the whole read over one
      // corrupt row in a database we do not own.
      continue;
    }
    const modelId = str(data?.modelID);
    if (!modelId) continue;

    const session = byId.get(m.session_id);
    const root = rootSessionId(m.session_id, byId);
    // agent_id mirrors the Claude side's meaning — "this row belongs to a
    // subagent of the session it is filed under" — which for opencode is
    // exactly "the message's own session is not the root".
    const agentId = root === m.session_id ? null : m.session_id;

    const tokens = data?.tokens ?? {};
    const cache = tokens?.cache ?? {};
    // The blob's own `time.created` wins over the column: it is what opencode
    // renders, and the column is a copy the writer sets independently. Both go
    // through `timestampMs`, so an out-of-range blob value falls back to the
    // column instead of aborting the read, and a row whose BOTH stamps are
    // unusable is skipped — the same skip-don't-throw policy as `JSON.parse`.
    const created = timestampMs(data?.time?.created) ?? timestampMs(m.time_created);
    if (created === null) continue;

    // opencode has no per-request identifier; the store writes '' for null.
    const requestId: string | null = null;

    // The message's OWN session, not `root`: a child is younger than its root.
    (isForkCopy(created, session?.time_created) ? forkCopies : rows).push({
      // Same spelling as `parseLine`'s, so the two producers cannot drift into
      // two dedup namespaces. opencode ASSISTANT ids — the only ones this reader
      // emits — are all 30 chars (`msg_` + 26), where production Claude ids are
      // all 28 (`msg_` + 24), so no key can collide today. Stated for assistant
      // ids only, and measured: opencode's USER rows are not uniformly 30 (458
      // are, 9 are 26, 1 is 25), so "all opencode ids are 30" would be false. A
      // length invariant nothing enforces either way, which is why putting the
      // provider in the primary key is a follow-up.
      dedupKey: `${m.id} ${requestId ?? ""}`,
      messageId: m.id,
      requestId,
      timestamp: new Date(created).toISOString(),
      model: normalizeOpencodeModel(modelId),
      project: opencodeProjectKey(
        str(data?.path?.root),
        session ? str(session.directory) : null,
        isProjectRoot,
      ),
      host: opts.host,
      sessionId: root,
      sourceFile,
      input: num(tokens?.input),
      // A blob with `total` splits reasoning out of output (total = input +
      // output + reasoning + cache); the vendor bills it as output. Older blobs
      // without `total` already count reasoning inside output.
      output:
        num(tokens?.output) + (typeof tokens?.total === "number" ? num(tokens?.reasoning) : 0),
      cacheRead: num(cache?.read),
      // opencode reports ONE cache-write number with no TTL attached, and
      // everything it talks to writes 5-minute caches; 1h stays 0 rather than
      // guessing a multiplier that would silently inflate cost by 1.6x.
      cacheWrite5m: num(cache?.write),
      cacheWrite1h: 0,
      agentId,
      provider: OPENCODE_PROVIDER,
    });
  }

  // UNCONDITIONAL, and over the SESSION table rather than over the emitted rows
  // — see `OpencodeReadResult.titles` for why the two clocks have to be
  // separate. `rootSessionId(s.id) === s.id` is the same root test the rows use,
  // spelled once, so a child session can never contribute a title that would
  // rename its parent.
  const titles: OpencodeSessionTitle[] = [];
  for (const s of sessions) {
    if (!s.title) continue;
    if (rootSessionId(s.id, byId) !== s.id) continue;
    titles.push({ sessionId: s.id, title: s.title });
  }

  return { rows, forkCopies, watermark: Math.max(since, maxUpdated), titles };
}

// ------------------------------------------------- the structured file touches

/**
 * The opencode half of `session_files` / `session_jira` — the same facts
 * `src/session-files.ts` extracts from a Claude transcript, read out of the
 * `part` blobs instead.
 *
 * A SECOND READ RATHER THAN A WIDER `readOpencodeUsage`, deliberately. That
 * function's two queries share one deferred transaction because the watermark
 * and the rows it stamps must come from one snapshot; this read stamps nothing
 * and its rows are idempotent under replay (see
 * `SqliteStore.upsertSessionFile`), so it needs no share of that snapshot — and
 * folding it in would have changed the result type of the one function every
 * existing opencode test drives.
 *
 * WHAT THE BLOBS ACTUALLY CARRY, counted read-only on the live database
 * (2026-09-15, `OPENCODE_PART_SHAPES_MEASURED`): `bash` 5,376 parts, of which
 * 5,374 carry `state.input.command`; `read` 3,223 and `edit` 525 and `write`
 * 150, all carrying `state.input.filePath`; and `apply_patch` 51, which carries
 * NO `state.input.filePath` at all — 50 of them carry
 * `state.metadata.files[]`, whose entries hold an absolute `filePath` beside a
 * repo-relative `relativePath`. The patch text's own header is the relative
 * spelling (`*** Add File: scripts/anonymize.py`), so the metadata array is the
 * only place an absolute path exists and it is what this pins; a row keyed on
 * the relative spelling would never match a `?path=` query.
 *
 * `state.status === 'error'` parts are SKIPPED (8 edit, 4 bash, 1 apply_patch
 * on the same read): a tool call that failed did not touch the file, and a
 * provenance join that counts attempts answers "this session wrote the page"
 * for a session whose write was refused.
 */
export const OPENCODE_PART_SHAPES_MEASURED = "2026-09-15";

/** opencode tool name -> the op it means, for the tools that name a file. */
export const OPENCODE_TOOL_OPS: Record<string, SessionFileOp> = {
  read: "read",
  edit: "write",
  write: "write",
  apply_patch: "write",
};

/**
 * The windowed part read, spelled once so a test can EXPLAIN it.
 *
 * The same malformed-blob guard `readOpencodeUsage` uses, and for the same
 * measured reason: SQLite's json_extract RAISES on a truncated blob rather than
 * returning NULL, so one of them in a database we do not own would abort every
 * future read.
 *
 * `message` LEADS, and `CROSS JOIN` is what makes it lead. Written the obvious
 * way round — `FROM part p JOIN message m` — SQLite plans `SCAN p` and applies
 * the `time_updated` window AFTER the join, so every serve tick puts all 30,652
 * parts (98 MB of blobs) through `json_extract` even when the window is empty.
 * Measured on the live database, 7 runs: **62.3 ms** for an empty window
 * against **0.3 ms** for this plan, and an unchanged 82 ms for a full read,
 * which is the one case that genuinely has to touch every part. `CROSS JOIN`
 * is SQLite's documented way to pin a join order; a plain `JOIN` with the
 * tables swapped is re-ordered straight back (measured — a MATERIALIZED CTE was
 * flattened too). `test/session-files.test.ts` pins the PLAN, because the cost
 * is invisible in every result.
 */
export const OPENCODE_TOUCHES_SQL = `SELECT p.session_id, p.data, m.time_created,
              json_extract(CASE WHEN json_valid(m.data) THEN m.data ELSE '{}' END,
                           '$.role') AS role
         FROM message m CROSS JOIN part p ON p.message_id = m.id
        WHERE m.time_updated > ?
          AND json_extract(CASE WHEN json_valid(p.data) THEN p.data ELSE '{}' END,
                           '$.type') IN ('tool', 'text')`;

/** What one `readOpencodeTouches` pass found. */
export interface OpencodeTouches {
  files: SessionFileTouch[];
  jira: SessionJiraTouch[];
}

/**
 * Read the tool and text parts opencode wrote past `sinceTimeUpdated` and turn
 * them into file touches and Jira references.
 *
 * SCOPED BY THE MESSAGE WATERMARK, the same clock and the same overlap
 * `readOpencodeUsage` uses, so a caught-up pass reads almost nothing and a
 * first pass reads everything. Streamed with `iterate()` rather than `all()`:
 * on a full read this walks every tool part in the database (66 MB of blobs on
 * the live one) and materializing them all would be the whole file in memory.
 *
 * SESSIONS ARE FILED UNDER THEIR ROOT, and `agentId` is the child session id
 * when the part's own session is not that root — the identical rule
 * `readOpencodeUsage` applies to a usage row, so a touch and the tokens it cost
 * land under one session id.
 */
export function readOpencodeTouches(
  dbPath: string,
  opts: { host: string; sinceTimeUpdated?: number; v2SinceTimeUpdated?: number },
): OpencodeTouches {
  const since = opts.sinceTimeUpdated ?? 0;
  const effectiveSince = since - OPENCODE_WATERMARK_OVERLAP_MS;
  const v2EffectiveSince = (opts.v2SinceTimeUpdated ?? since) - OPENCODE_WATERMARK_OVERLAP_MS;
  const db = openOpencodeDb(dbPath);
  const files: SessionFileTouch[] = [];
  const jira: SessionJiraTouch[] = [];
  try {
    const schema = opencodeSchema(db);
    const sessions = readOpencodeSessions(db, schema);
    const byId = new Map<string, SessionRow>(sessions.map((s) => [s.id, s]));
    const walk = schema.v1 ? db.prepare(OPENCODE_TOUCHES_SQL) : null;
    // The v1 parts, then the v2-only messages' parts translated to v1 blobs.
    function* touchRows(): Generator<{ session_id: string; data: any; time_created: number; role: string | null }> {
      if (walk) {
        for (const r of walk.iterate(effectiveSince) as Iterable<{
          session_id: string;
          data: string;
          time_created: number;
          role: string | null;
        }>) {
          let data: any;
          try {
            data = JSON.parse(r.data);
          } catch {
            // One corrupt blob is one missing touch, not a failed pass — the same
            // skip-do-not-throw policy the usage reader applies.
            continue;
          }
          yield { ...r, data };
        }
      }
      for (const p of readV2OnlyParts(db, schema, { since: v2EffectiveSince })) {
        if (p.data?.type !== "tool" && p.data?.type !== "text") continue;
        yield { session_id: p.sessionId, data: p.data, time_created: p.msgTimeCreated, role: p.role };
      }
    }
    // The keys an `execute` part's input named: its nested calls (yielded
    // right after it) repeat its code, and count as the same part.
    let executeKeys: Set<string> | null = null;
    try {
      for (const r of touchRows()) {
        const data = r.data;
        const root = rootSessionId(r.session_id, byId);
        // ONE REFERENCE PER KEY PER PART, which is the unit the Claude half
        // counts in (`jiraKeysFromEntry` folds an entry through a Set). `refs`
        // is compared across providers on `/api/jira`, so the two sides have to
        // be counting the same thing: a bash call naming its ticket in
        // `command` and again in `description` is one part mentioning one
        // ticket, not two references.
        const partKeys = new Set<string>();
        if (data?.type === "text") {
          // A `/skill args` USER part carries the skill's template before its
          // arguments; only the arguments are the user's.
          const raw = typeof data.text === "string" ? data.text : "";
          const text = r.role === "user" ? textAfterSkillFooter(raw) : raw;
          for (const key of jiraKeysInText(text)) {
            partKeys.add(key);
          }
          for (const key of partKeys) jira.push({ sessionId: root, key });
          executeKeys = null;
          continue;
        }
        const state = data?.state ?? {};
        // Jira keys from the tool's own input — a branch name in a bash command
        // is often a session's only mention of its ticket. Read BEFORE the error
        // skip below: a failed `git checkout -b MEADOW-8045` still says which
        // ticket the session was working on.
        if (state?.input && typeof state.input === "object") {
          for (const v of Object.values(state.input)) {
            if (typeof v !== "string") continue;
            for (const key of jiraKeysInText(v)) partKeys.add(key);
          }
        }
        if (data?.nested === true && executeKeys) {
          for (const key of partKeys) {
            if (executeKeys.has(key)) continue;
            executeKeys.add(key);
            jira.push({ sessionId: root, key });
          }
        } else {
          for (const key of partKeys) jira.push({ sessionId: root, key });
          if (data?.nested !== true) executeKeys = data?.tool === "execute" ? partKeys : null;
        }
        if (state?.status === "error") continue;
        const ms = timestampMs(state?.time?.start) ?? timestampMs(r.time_created);
        if (ms === null) continue;
        const base = {
          sessionId: root,
          provider: OPENCODE_PROVIDER,
          host: opts.host,
          agentId: root === r.session_id ? null : r.session_id,
          timestamp: new Date(ms).toISOString(),
        };
        const tool = typeof data?.tool === "string" ? data.tool : "";
        const op = OPENCODE_TOOL_OPS[tool];
        if (op) {
          const direct = str(state?.input?.filePath);
          if (direct) {
            files.push({ ...base, path: direct, op });
          } else {
            // apply_patch's shape — see `OPENCODE_PART_SHAPES_MEASURED`. Each
            // entry carries a `type`, and two of them are not "this file was
            // written at this path": a `delete` did the opposite, and a `move`
            // names the OLD path in `filePath` and the new one in `movePath`.
            // Counted on the live database (51 apply_patch parts): `update`,
            // `add` and `delete` occur, `move` does not — that branch is
            // written from the tool's shape rather than from a row, and is
            // declared as such in the PR body.
            const meta = state?.metadata?.files;
            if (Array.isArray(meta)) {
              for (const f of meta) {
                const type = str(f?.type);
                if (type === "delete") continue;
                const p = type === "move" ? (str(f?.movePath) ?? str(f?.filePath)) : str(f?.filePath);
                if (p) files.push({ ...base, path: p, op });
              }
            }
          }
          continue;
        }
        if (tool === "bash") {
          const command = str(state?.input?.command);
          if (!command) continue;
          // The session's own directory is the cwd a relative redirection is
          // written against; opencode carries no per-call cwd.
          const cwd = str(byId.get(r.session_id)?.directory ?? null);
          for (const path of bashWriteTargets(command, cwd)) {
            files.push({ ...base, path, op: "bash" });
          }
        }
      }
    } finally {
      walk?.finalize();
    }
  } finally {
    db.close();
  }
  return { files, jira };
}
