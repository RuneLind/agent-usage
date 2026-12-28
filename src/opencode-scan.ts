// Wiring: opencode's SQLite database -> this dashboard's `messages` table.
//
// THE SPLIT WITH `opencode-ingest.ts` IS DELIBERATE. That module reads; this one
// writes. The reader imports nothing from the store, which is what lets it be
// exercised against a real 336 MB opencode database in a test without a
// dashboard DB anywhere near it. Everything that needs a `SqliteStore` — the
// cursor, the row upsert, the titles, the failure policy — lives here.
//
// WHOSE DATABASE THIS IS. It used to be LOCAL-ONLY BY RULING: nothing rsynced
// it and the dashboard host never saw a row with `provider <> 'claude'`.
// RULING RETRACTED (PR: session provenance, 2026-09-15): a `.backup` snapshot
// of the opencode database IS now pushed to the dashboard host by
// `deploy/com.rune.agent-usage-push-opencode.plist`, and
// `config.opencodeDb`'s object form `{ path, host }` is what files its rows
// under the machine that RAN opencode rather than the one ingesting them. So
// the label comes from `opencodeSource(cfg)` in `main.ts` — which still
// answers `opencodeHostLabel` for the bare-string spelling, and the config's
// own `host` for the object one. What has not changed is the failure policy:
// a configured-but-unreadable database is a warning rather than a fault,
// because it must not be able to take the Claude ingest down with it.


import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { capSessionTitle, SESSION_TITLE_MAX } from "./parse";
import {
  OPENCODE_PROVIDER,
  readOpencodeTouches,
  readOpencodeUsage,
  type OpencodeReadOptions,
} from "./opencode-ingest";
import { opencodeKnownRepoTest, readOpencodePipeline } from "./opencode-pipeline";
import { SessionFileAggregate } from "./session-files";
import type { SqliteStore } from "./store";

/** What one opencode pass did. */
export interface OpencodeIngestResult {
  /**
   * NEW rows in `messages` — an after-minus-before difference over
   * `provider = 'opencode'`, the same shape the Claude counters use. Re-offered
   * rows dedup, so a caught-up pass reports 0 however many rows it read.
   */
  added: number;
  /** Rows the reader emitted this pass (>= `added`; see the overlap window). */
  read: number;
  /**
   * `session_files` + `session_jira` rows this pass offered — 0 both when there
   * were none and when the read failed (a warn says which). Not "written": the
   * sink is replay-safe, so an offer is routinely a no-op.
   */
  touches: number;
  /**
   * Pipeline-ledger rows this pass offered — `pipeline_event`s, reviewer
   * `agent_links` and `review_run`s (markers v23). An offer, not a write: all
   * three sinks are replay-safe.
   */
  pipeline: number;
  /**
   * Root-session titles this pass MOVED. Zero on a pass where opencode has not
   * retitled anything, however many titles were read: both writes carry a
   * `WHERE title IS NOT` guard, so an unchanged title costs no row.
   */
  titles: number;
  /**
   * The cursor stored for the next pass, or null when the pass did not run (no
   * database configured, or it could not be read).
   */
  watermark: number | null;
  /**
   * Why the pass did not run, or null when it did. A STRING RATHER THAN A
   * THROW — see `ingestOpencode`.
   */
  skipped: string | null;
  /**
   * The database is the one the last complete pass read, so this pass did not
   * open it. Not a `skipped`: nothing is wrong and nothing is missing.
   */
  unchanged: boolean;
}

/** What the last complete pass over one database read, and with which inputs. */
interface PassMemory {
  files: string;
  host: string;
  isProjectRoot: OpencodeIngestOptions["isProjectRoot"];
  repoKeyOf: OpencodeIngestOptions["repoKeyOf"];
  known: string;
  watermark: number;
}

/**
 * Per STORE, then per database path: a second store has none of the rows. In
 * memory only, so a restart (the one way new code or a new config arrives)
 * always reads.
 */
const lastPass = new WeakMap<SqliteStore, Map<string, PassMemory>>();

/**
 * The `-shm` header (both 48-byte copies), or "absent". SQLite writes a commit's
 * frames, may fsync, and only then shows them to readers by rewriting this; a
 * `stat` of the `-wal` alone can therefore be newer than what a read returns.
 * KNOWN LIMIT: a writer killed between the two leaves a commit that only the next
 * open of the database shows, so it waits for opencode's next start or ours.
 * Closing the descriptor drops this process's POSIX locks on the file, which is
 * safe because every opencode handle here is opened and closed synchronously.
 */
function shmHeader(path: string): string {
  if (!statSync(path, { throwIfNoEntry: false })) return "absent";
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(96);
    return header.toString("hex", 0, readSync(fd, header, 0, header.length, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * Identity of the database, its `-wal` (where a live opencode's commits land
 * first) and the commit readers see, or null when it cannot be told, which never
 * matches. SQLite puts the sidecars beside the symlink's TARGET, hence
 * `realpathSync`.
 */
function filesSignature(dbPath: string): string | null {
  try {
    const real = realpathSync(dbPath);
    const stats = [real, `${real}-wal`].map((p) => {
      const st = statSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : "absent";
    });
    return [...stats, shmHeader(`${real}-shm`)].join("|");
  } catch {
    return null;
  }
}

/** A pass that did nothing, and why. */
function skip(reason: string): OpencodeIngestResult {
  return { added: 0, read: 0, titles: 0, touches: 0, pipeline: 0, watermark: null, skipped: reason, unchanged: false };
}

/**
 * opencode's model writes a session title and REWRITES it as the conversation
 * develops, so the text can be anything — including several lines of it.
 *
 * Collapsed here, then capped through `capSessionTitle` — the SAME function the
 * Claude side caps a first prompt with (`firstUserTextFromEntry`), not a copy of
 * its two lines. One column, one session list, one cap; the collapse is what
 * legitimately differs, because only this side starts from arbitrary model
 * prose.
 */
export function opencodeSessionTitle(raw: string, max = SESSION_TITLE_MAX): string {
  return capSessionTitle(raw.replace(/\s+/g, " ").trim(), max);
}

export interface OpencodeIngestOptions {
  /**
   * Host label for the emitted rows: the label that names THE MACHINE THIS
   * PROCESS RUNS ON, which `main.ts`'s `opencodeHostLabel` resolves. Not the
   * config's `localHost` — on a producer host that is the label of a DIFFERENT
   * machine (the one that serves the dashboard).
   */
  host: string;
  /** Injected for testability; see `OpencodeReadOptions.isProjectRoot`. */
  isProjectRoot?: OpencodeReadOptions["isProjectRoot"];
  /** `ParseContext.repoKeyOf` for the pipeline read — `repoKeyResolver` of the derived `repoPaths`. */
  repoKeyOf?: (repo: string) => string;
  /**
   * The configured checkouts (`configKnownRepos`): with the store's
   * confirmation keys, the pipeline read's `isKnownRepo` (`opencodeKnownRepoTest`).
   */
  knownRepos?: ReadonlySet<string>;
  /** Where a soft failure is reported. Defaults to `console.warn`. */
  warn?: (line: string) => void;
}

/**
 * Read `dbPath` from the stored watermark and upsert what it returns.
 *
 * NEVER THROWS FOR A SOURCE-SIDE PROBLEM, and that is this function's one real
 * policy decision — the reader deliberately left it open (see `openOpencodeDb`,
 * which says the cadence's owner decides what to do about a failed open). Two
 * source states are ordinary rather than exceptional:
 *
 *   - the file is absent (a config carried between machines; opencode not
 *     installed here);
 *   - the file is present but cannot be opened READ-ONLY, which on macOS is the
 *     state a cleanly-closed WAL database is in: SQLite needs to create the `-shm` to
 *     recover the header, and a read-only handle may not. Measured in PR 2's
 *     tests, and it is not a corruption — the next open while opencode is
 *     running succeeds.
 *
 * Either one taking down the whole `ingest` verb would mean the Claude ingest
 * fails because a secondary, local, best-effort source is closed. So both are
 * reported on the caller's warn channel and the pass returns `skipped`; the
 * watermark is left where it was, so the next pass retries the same window.
 *
 * AN UNCHANGED DATABASE IS NOT OPENED (`unchanged`). Every pass scans whole
 * tables, 5.9 s of a 9 s tick on a cold 2.6 GB snapshot. The stored watermark is
 * part of the test, so a reset (a migration, another process) forces a read. The
 * default `.git` check is not: a checkout that appears re-keys only the overlap
 * window, and waits for the next push.
 *
 * NO `immutable=1` FALLBACK. It would open a cleanly-closed database — and would
 * also silently return torn reads from one that opencode is actively writing,
 * because it asserts to SQLite that the file cannot change. Trading a skipped
 * pass for occasionally-wrong dollars is the wrong side of that trade.
 *
 * A BUG IN THIS PROCESS STILL THROWS: the upserts below are not inside the
 * catch. A host label the store refuses, or a key it will not store, is a fault
 * in the dashboard's own configuration and must be loud.
 */
export function ingestOpencode(
  store: SqliteStore,
  dbPath: string,
  opts: OpencodeIngestOptions,
): OpencodeIngestResult {
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  if (!existsSync(dbPath)) {
    return skip(`no opencode database at ${dbPath}`);
  }

  const state = store.opencodeIngestState(dbPath);
  const since = state?.watermark ?? null;
  let knownRepoKeys: ReturnType<SqliteStore["knownRepoKeys"]> | null = null;
  try {
    knownRepoKeys = store.knownRepoKeys();
  } catch {
    // Only the pipeline read needs them: it asks again, and reports the failure.
  }
  // BEFORE the reads: a file replaced during them then differs next pass.
  const files = filesSignature(dbPath);
  const known = knownRepoKeys && JSON.stringify([...new Set([...(opts.knownRepos ?? []), ...knownRepoKeys])].sort());
  let passes = lastPass.get(store);
  if (!passes) lastPass.set(store, (passes = new Map()));
  const last = passes.get(dbPath);
  if (
    last &&
    state?.v2Aware &&
    last.watermark === state.watermark &&
    last.files === files &&
    last.host === opts.host &&
    last.isProjectRoot === opts.isProjectRoot &&
    last.repoKeyOf === opts.repoKeyOf &&
    last.known === known
  ) {
    return {
      added: 0, read: 0, titles: 0, touches: 0, pipeline: 0,
      watermark: state.watermark, skipped: null, unchanged: true,
    };
  }
  // Forgotten until this pass completes, however it ends.
  passes.delete(dbPath);
  // A watermark a v1-only reader stored never covered `session_message`
  // (`migrateOpencodeV2Aware`): the v2 side reads from 0 once. It yields only
  // ids `message` lacks, so the cost is the v2-native rows.
  const v2 = state && !state.v2Aware ? { v2SinceTimeUpdated: 0 } : {};
  let result;
  try {
    result = readOpencodeUsage(dbPath, {
      host: opts.host,
      ...(since === null ? {} : { sinceTimeUpdated: since }),
      ...v2,
      ...(opts.isProjectRoot ? { isProjectRoot: opts.isProjectRoot } : {}),
    });
  } catch (err) {
    // NEVER EMPTY. `skipped` is a `string | null` whose null means "the pass
    // ran", and an `Error("")` (or a thrown `""`) would make a failed pass
    // indistinguishable from a good one for any reader that tests it for
    // truthiness rather than for null. Coercing at the one throw site is
    // cheaper than trusting every reader to compare against null — and both
    // readers do compare against null now (`opencodeLine`, `makeIngestLogger`).
    const reason = (err instanceof Error ? err.message : String(err)) || "unknown error";
    warn(`[opencode] skipping this pass: ${reason}`);
    return skip(reason);
  }

  const before = store.countByProvider(OPENCODE_PROVIDER);
  for (const row of result.rows) store.upsert(row);
  const added = store.countByProvider(OPENCODE_PROVIDER) - before;

  // Titles AFTER the rows: `created_at` is only ever inserted (never updated),
  // and the honest value for it is the earliest message this store has seen for
  // the session — which is a fact about the rows, so they have to exist first.
  // Sessions whose rows all predate this pass keep whatever `created_at` they
  // were first inserted with, which is the same first-seen rule the Claude side
  // has.
  const earliest = new Map<string, string>();
  for (const row of result.rows) {
    if (!row.sessionId) continue;
    const prev = earliest.get(row.sessionId);
    if (prev === undefined || row.timestamp < prev) earliest.set(row.sessionId, row.timestamp);
  }
  // TWO WRITES, split on whether this pass has a `created_at` to offer — and the
  // second one is what makes "latest wins" true rather than "latest wins inside
  // the overlap window". The reader hands over EVERY root session's title on
  // every pass (a title edit does not bump `message.time_updated`, so the row
  // watermark cannot see one), and on a caught-up pass almost none of those
  // sessions emitted a row. Such a session already has its `session_meta` row,
  // so an UPDATE is the whole write; a session this dashboard holds no message
  // for updates zero rows, which is the correct no-op — inventing a `created_at`
  // for it would put an undated session on the list.
  let titles = 0;
  for (const t of result.titles) {
    const title = opencodeSessionTitle(t.title);
    // An all-whitespace title would render as a blank session row and is worse
    // than the id the list falls back to.
    if (!title) continue;
    const createdAt = earliest.get(t.sessionId);
    titles += createdAt
      ? store.upsertOpencodeSessionMeta({ sessionId: t.sessionId, title, createdAt })
      : store.updateOpencodeSessionTitle(t.sessionId, title);
  }

  // The structured file-touch and Jira rows, from the SAME window (`since`, not
  // `result.watermark` — the watermark has already moved past the rows this pass
  // read). See `readOpencodeTouches`.
  //
  // ITS OWN try/catch, and this is the one place in this function where a soft
  // failure is caught after the rows are already written. The usage half is what
  // the dashboard's numbers are made of and it has succeeded by here; a
  // provenance index that could not be read is a hole in a derived table the
  // backfill script refills, and taking the watermark advance down with it would
  // make the usage rows be re-read forever.
  let touches = 0;
  let touchesRead = false;
  try {
    const t = readOpencodeTouches(dbPath, {
      host: opts.host,
      ...(since === null ? {} : { sinceTimeUpdated: since }),
      ...v2,
    });
    const agg = new SessionFileAggregate();
    for (const f of t.files) agg.addFile(f);
    for (const j of t.jira) agg.addJira(j);
    for (const row of agg.fileRows()) store.upsertSessionFile(row);
    for (const row of agg.jiraRows()) store.upsertSessionJira(row);
    touches = agg.size;
    touchesRead = true;
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)) || "unknown error";
    warn(`[opencode] file-touch read failed (usage rows are unaffected): ${reason}`);
  }

  // The pipeline-ledger rows, on the same window. The READ is soft, under the
  // touches' rule: a derived table the backfill refills, so a failed read warns
  // and leaves the usage rows and the watermark alone. The WRITE is outside the
  // catch, by the policy in this function's header: a row the store refuses is
  // a fault in this process and throws.
  let pipelineRead: ReturnType<typeof readOpencodePipeline> | null = null;
  try {
    pipelineRead = readOpencodePipeline(dbPath, {
      host: opts.host,
      ...(since === null ? {} : { sinceTimeUpdated: since }),
      ...v2,
      ...(opts.isProjectRoot ? { isProjectRoot: opts.isProjectRoot } : {}),
      ...(opts.repoKeyOf ? { repoKeyOf: opts.repoKeyOf } : {}),
      isKnownRepo: opencodeKnownRepoTest(opts.knownRepos, knownRepoKeys ?? store.knownRepoKeys()),
    });
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)) || "unknown error";
    warn(`[opencode] pipeline read failed (usage rows are unaffected): ${reason}`);
  }
  const pipeline = pipelineRead ? storeOpencodePipeline(store, pipelineRead) : 0;

  // LAST, and only on a pass that got this far — see `setOpencodeWatermark`.
  store.setOpencodeWatermark(dbPath, result.watermark);
  // After a soft failure the next pass reads again, but only from the watermark
  // just stored minus the one-hour overlap: older missed rows need the backfill.
  if (files !== null && known !== null && touchesRead && pipelineRead) {
    passes.set(dbPath, {
      files,
      host: opts.host,
      isProjectRoot: opts.isProjectRoot,
      repoKeyOf: opts.repoKeyOf,
      known,
      watermark: result.watermark,
    });
  }
  return {
    added,
    read: result.rows.length,
    titles,
    touches,
    pipeline,
    watermark: result.watermark,
    skipped: null,
    unchanged: false,
  };
}

/**
 * Write one `readOpencodePipeline` result through the store methods the Claude
 * scanner's sinks call, in one transaction. Returns the rows offered.
 */
export function storeOpencodePipeline(
  store: SqliteStore,
  p: ReturnType<typeof readOpencodePipeline>,
): number {
  store.db.transaction(() => {
    for (const e of p.events) store.upsertPipelineEvent(e);
    for (const l of p.links) store.upsertLink(l);
    for (const r of p.runs) store.upsertReviewRun(r);
  })();
  return p.events.length + p.links.length + p.runs.length;
}
