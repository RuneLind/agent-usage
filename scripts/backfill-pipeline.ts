// One-shot backfill of the two shipping-pipeline tables — `pipeline_event` and
// `review_run` — from the transcript trees on disk.
//
//   make backfill-pipeline ARGS=--force     # the deployed invocation, see below
//   make rebuild-pipeline     # ...after a marker rule changed (stops serve; D5)
//   bun run scripts/backfill-pipeline.ts --config claude-usage.json --force
//
// CONFIG-FIRST, and the example above is the whole invocation on purpose. There
// is one production form and it is `--config`: it is the only one that walks
// EVERY root (the local tree and the rsync'd `data/remote/macpro`) and labels
// each the way the ingest pipeline labels it. `--root` walks the one tree it is
// given — on this machine the local root alone is 807 of the 2,915 events, 28%
// of the corpus — and it is here for scratch databases and fixtures, not
// for a production run. It REQUIRES `--host` (plus `--remote` for a rsync'd
// tree); argument parsing, the prologue, the cursor guard and the walk are all
// imported from scripts/backfill-search.ts, so the two backfills cannot drift
// apart on any of it:
//
//   bun run scripts/backfill-pipeline.ts --db /tmp/scratch.db \
//     --root ~/.claude/projects --host mini
//
// ON A DEPLOYED MACHINE `--force` IS PART OF THE HAPPY PATH. The serve job has
// been writing both tables since the extractors shipped, so they are never empty
// when this is first run and the no-`--force` refusal below always fires. What
// `--force` means is "re-walk every transcript against the live database", not
// "re-extract": writes are insert-if-absent, so rows already there are left
// exactly as the extractor that wrote them left them, markers_version included.
//
// ...WHICH IS WHY `--rebuild` EXISTS. When a marker RULE changes — a bumped
// `PIPELINE_MARKERS_VERSION` — re-walking is not enough: the stored row keeps
// the column the old rule gave it, forever. `--rebuild` deletes this walk's
// hosts' rows first and lets the walk re-derive them. It is the invocation to
// use after any marker change, and `make backup` first is not optional. See
// `clearPipelineMarkers`.
//
// `--rebuild` IS CONFIG-MODE ONLY, and refuses a positional `--root`: the delete
// is scoped by HOST and a `--root` walk is scoped by one tree, so the two
// disagree by the whole rest of that host's ledger. See `assertRebuildScope` for
// what that cost when it was measured.
//
// RUN `make backup` FIRST when pointing this at the live DB. It writes the two
// tables, and with `formerRepos` in the config it ends by rekeying old rows in
// `pipeline_event` and `merge_confirm` (scripts/rekey-former-repos.ts), so it
// cannot lose usage history — but it is a long write against the database the dashboard is
// serving, and a snapshot from before it is the difference between "undo" and
// "restore from a week ago".
//
// WHY A STANDALONE SCRIPT AND NOT `ingest --backfill`. Cursors are PER FILE and
// shared by every sink, and on an already-ingested machine every file sits at
// EOF: wired normally, these two sinks read zero historical bytes and the tables
// stay empty forever. Clearing the cursors — the obvious fix — would replay all
// of history through EVERY sink, host relabelling included, which is the shape of
// the 2026-07-07 incident. So this walks the trees itself and TOUCHES NO CURSOR,
// which is CHECKED rather than merely intended (`snapshotCursors` /
// `checkCursors`, imported from the search backfill), on top of a version
// pre-check that refuses a database whose pending migrations would delete them
// (`assertSchemaCurrent`).
//
// THE ONE INVERSION FROM THAT PRECEDENT. The search backfill drops subagent
// transcripts at file level, because subagent chatter must never enter the search
// corpus. Copied as-is that would backfill ZERO `review_run` rows: a reviewer's
// verdict exists only inside the reviewer's OWN transcript. So this walk asks for
// them (`includeSubagents`) and then routes each file exactly the way src/scan.ts
// does — the same predicate, negated for one of the two extractors: a subagent
// file yields review runs and no events, a main file yields events and no runs.
//
// EXTRACTION IS THE LIVE SCANNER'S OWN, `pipelineEventsFromEntry` and
// `reviewRunFromEntry`, with a fresh `PipelineScanState` per file — that state is
// per-READ in the scanner too, and a whole-file read is the case it never loses a
// merge/result pairing on. The writes go through the same `SqliteStore` methods
// the scanner's sinks call, so the conflict policies (insert-if-absent on
// `(uuid, kind, tool_use_id, seq)`, latest-timestamp-wins per `agent_id`) are
// identical by construction rather than by a second implementation agreeing.
//
// WALK ORDER IS NOT LOAD-BEARING HERE, unlike in the search backfill, where ids
// had to come out roughly chronological for the rowid-window sampling. Nothing
// reads these tables by rowid. The shared mtime-ascending order is kept because
// it is deterministic (ties broken by path), and it still decides ONE thing: for
// a uuid that several transcripts REPLAY (resume/fork), insert-if-absent keeps
// whichever file the walk reached first, and this walk reaches them in a
// different order than the scanner's readdir order does. What that costs is
// measured, once, on `BACKFILL_PARITY_MEASURED` below.
//
// The tables carry EVENTS only. Confirming that a squash actually merged is a
// separate step that needs the audited repos fetched on the dashboard host; it is
// not this script's job.

import { existsSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadConfig } from "../src/config";
import {
  acquireRebuildLock,
  canonicalDbPath,
  releaseRebuildLock,
  serveRegistrations,
  type ServeRegistration,
  type StaleRegistration,
} from "../src/serve-registry";
import { isSubagentTranscript } from "../src/parse";
import { opencodeKnownRepoTest, readOpencodePipeline, type OpencodePipeline } from "../src/opencode-pipeline";
import type { IsProjectRoot } from "../src/project";
import { storeOpencodePipeline } from "../src/opencode-scan";
import {
  PIPELINE_MARKERS_VERSION,
  isReviewerTranscriptHead,
  newPipelineScanState,
  pipelineEventsFromEntry,
  reviewRunFromTranscript,
  subagentMeta,
  NO_SUBAGENT_META,
  type PipelineEvent,
  type ReviewRun,
} from "../src/pipeline-markers";
import { type RootConfig } from "../src/scan";
import { openStore, opencodeRepoKeys, opencodeSource, resolveDb } from "../src/main";
import { SqliteStore } from "../src/store";
import {
  checkCursors,
  collectFiles,
  DEFAULT_DB,
  prepareBackfill,
  readEntries,
  type PendingFile,
} from "./backfill-search";
import { humanBytes } from "./backup-db";
import { readFormerLogs, rekeyAll } from "./rekey-former-repos";

/**
 * THE PARITY MEASUREMENT, taken 2026-08-07 over the FULL corpus — both config
 * roots, 27,790 files, both walks into scratch databases, never `data/usage.db`.
 * Stated once here and cited by symbol from docs/ingest.md, the way
 * `PIPELINE_CORPUS_MEASURED` in src/pipeline-markers.ts holds the extractor's
 * numbers: a re-measurement should have one copy to replace, not three.
 *
 * WHAT THE BACKFILL PRODUCES: 2,915 `pipeline_event` rows (807 mini, 2,108
 * macpro) from 2,950 offers and 204 `review_run` rows, in ~65 s. The 35 offers
 * that did not become rows are replayed uuids met twice WITHIN the walk, not
 * rows that were already in the table — the run above started on an empty
 * database, which is why the two are counted apart now.
 *
 * WHAT THE TWO WALKS DISAGREE ABOUT: `session_id`, on 30 rows — 1.03% —
 * concentrated on macpro (mini 4 of 807 = 0.5%, macpro 26 of 2,108 = 1.23%),
 * where an rsync'd tree carries more resumed/forked transcripts. Those are uuids
 * that several transcripts replay: insert-if-absent keeps the first file to
 * arrive, and mtime order and readdir order disagree about which that is. Every
 * other column (`project`, `repo`, `quote`, `timestamp`, `pr_number`,
 * `markers_version`, `host`) agrees on every shared row, the key sets are
 * identical, and the `review_run` rows are byte-identical.
 *
 * SO: `session_id` is the ledger's association key — a gate and the merge it
 * covers are joined by being in one session — and a per-PR classification that
 * cannot absorb 1% of rows pointing at the resumed session must resolve the
 * session from `messages` by uuid instead of trusting the row's own column.
 *
 * AND WHY A `--force` RE-RUN ON AN ALREADY-INGESTED MACHINE STILL INSERTS ROWS,
 * rather than the ~0 an idempotent walk suggests: the live ingest is INCREMENTAL,
 * a few minutes of appended bytes per tick, and `PipelineScanState` is per read.
 * A `gh pr merge` whose tool_result lands in the NEXT tick loses the pairing, so
 * no `merge-ok` row is ever written for it; a whole-file backfill read sees both
 * halves and writes it. New rows for days that were "already ingested" are the
 * expected outcome of this script, not a sign it double-counted.
 */
export const BACKFILL_PARITY_MEASURED = "2026-08-07";

/**
 * Entries buffered before a commit, counted in EVENTS (review runs ride along in
 * the same batch and are rare beside them: one row per reviewer subagent).
 *
 * Batched for both of the reasons the search backfill spells out — an
 * exclusive transaction spanning the whole run would outlast the DB's 60 s
 * `busy_timeout` and fail the serve job's own ingest tick, while an autocommit
 * per row turns the run into a fsync per marker.
 */
const BATCH_ROWS = 2_000;

/**
 * Files walked between progress lines.
 *
 * Progress cannot ride on the commit batches here the way it does in the search
 * backfill: these tables are SPARSE — 2,950 events over 27,790 files
 * (`BACKFILL_PARITY_MEASURED`) — so a row-counted batch is reached once in a
 * 65 s run, which is a progress report that arrives at 90% and then at the end.
 * Files are the thing there are a lot of, so they are what the line counts.
 */
const PROGRESS_FILES = 4_000;

/** Everything one transcript file contributes to the two pipeline tables. */
export interface FileMarkers {
  events: PipelineEvent[];
  runs: ReviewRun[];
  /**
   * The file could not be READ (permissions, or it vanished mid-walk) — as
   * opposed to having been read and yielded nothing. Counted and reported,
   * because a whole tree this process cannot open otherwise produces a green
   * "Backfilled 0 events … as required" and exit 0 (measured on a chmod-000
   * copy of the fixture tree).
   */
  unreadable?: boolean;
}

/**
 * The markers one file yields, routed by the same file-level predicate
 * src/scan.ts routes on.
 *
 * The read and the `ParseContext` are the search backfill's `readEntries` — one
 * construction of that context for both backfills, because `project` and `repo`
 * on an event are derived from it and a context that differed in any field would
 * file a backfilled row under a different project than the live one.
 */
export function markersFromFile(f: PendingFile): FileMarkers {
  const read = readEntries(f);
  if (!read) return { events: [], runs: [], unreadable: true };
  const subagent = isSubagentTranscript(f.file);
  // The reviewer gate's second half, from this transcript's own launch prompt —
  // read off the RAW first line, which is the same rule src/scan.ts applies. It
  // used to read `entries[0]`, and those are two different facts: unparseable
  // lines are skipped, so on a file whose head is truncated mid-write
  // `entries[0]` is the SECOND entry and the two sinks would disagree about
  // whether the transcript belongs to a reviewer.
  // Under the agent type its meta file names (v35), read once with the rest.
  const agentMeta = subagent ? subagentMeta(f.file) : NO_SUBAGENT_META;
  const launchedAsReviewer = subagent && isReviewerTranscriptHead(read.firstLine, agentMeta.agentType ?? null);
  // Per FILE, matching the scanner's per-READ state: it is what lets a
  // `merge-ok` be recognised at all (a tool_result carries no reference to the
  // command that produced it), and a whole-file read never splits a pair.
  const state = newPipelineScanState();
  const out: FileMarkers = { events: [], runs: [] };
  // The review row is a fact about the whole file (`reviewRunFromTranscript`),
  // which the scanner re-reads after every increment.
  if (subagent) {
    const run = reviewRunFromTranscript(read.entries, read.ctx, f.file, launchedAsReviewer, agentMeta);
    if (run) out.runs.push(run);
  } else {
    for (const entry of read.entries) out.events.push(...pipelineEventsFromEntry(entry, read.ctx, state));
  }
  return out;
}

export interface BackfillResult {
  files: number;
  /** Files that could not be read at all — see `FileMarkers.unreadable`. */
  filesUnreadable: number;
  /** Events extracted, before the sink's insert-if-absent had its say. */
  eventsOffered: number;
  /** Events the sink actually wrote (`changes()` per statement). */
  eventsInserted: number;
  /**
   * Offers dropped because THIS RUN had already offered the same key — a uuid
   * two transcripts replay. Counted apart from `eventsPresent` because lumping
   * them together reported "4 already present" on a freshly created database,
   * which reads as "the table had rows" and is the opposite of true.
   */
  eventsRepeated: number;
  /** Offers dropped because the row was in the table before this run started. */
  eventsPresent: number;
  /** Review rows offered: at most one per transcript (`reviewRunFromTranscript`). */
  runsOffered: number;
  /** Review-run writes that stood, i.e. an insert or a later verdict winning. */
  runsWritten: number;
  seconds: number;
}

/**
 * Walk `roots` and write every pipeline marker into `store`.
 *
 * `onProgress` is called per `PROGRESS_FILES` so a multi-minute run says
 * something; the function itself is silent, which is what lets the tests call it.
 *
 * Counted with SQLite's `changes()` per statement rather than by differencing
 * `COUNT(*)`, for the second of the two reasons the search backfill gives: the
 * serve job keeps ingesting throughout, and a difference of counts would credit
 * this run with rows the LIVE ingest wrote. Neither table has triggers, so
 * `changes()` here is exactly the statement's own effect.
 */
export function backfill(
  store: SqliteStore,
  roots: RootConfig[],
  onProgress?: (done: number, total: number, events: number) => void,
): BackfillResult {
  const started = Date.now();
  const files = collectFiles(roots, { includeSubagents: true, knownRepoKeys: store.knownRepoKeys() });
  const changes = store.db.query("SELECT changes() AS n");

  let batch: FileMarkers[] = [];
  let batchRows = 0;
  const result: BackfillResult = {
    files: files.length,
    filesUnreadable: 0,
    eventsOffered: 0,
    eventsInserted: 0,
    eventsRepeated: 0,
    eventsPresent: 0,
    runsOffered: 0,
    runsWritten: 0,
    seconds: 0,
  };
  // The event keys this run has offered, so a no-op write can be attributed to
  // the right cause. Affordable only because these tables are sparse — 2,950
  // keys on the full corpus (`BACKFILL_PARITY_MEASURED`), not the ~1M rows the
  // search backfill moves, where this set would be the memory footprint.
  const offered = new Set<string>();
  const commit = store.db.transaction((chunk: FileMarkers[]) => {
    for (const m of chunk) {
      for (const e of m.events) {
        // The row's own conflict key, NUL-joined so an opaque tool_use id cannot
        // run into the next field.
        const key = `${e.uuid}\u0000${e.kind}\u0000${e.toolUseId}\u0000${e.seq}`;
        const repeat = offered.has(key);
        offered.add(key);
        store.upsertPipelineEvent(e);
        const n = (changes.get() as { n: number }).n;
        result.eventsInserted += n;
        if (n === 0) {
          if (repeat) result.eventsRepeated++;
          else result.eventsPresent++;
        }
      }
      for (const r of m.runs) {
        store.replaceReviewRun(r.agentId, r);
        result.runsWritten += (changes.get() as { n: number }).n;
      }
    }
  });
  const flush = () => {
    if (!batch.length) return;
    commit(batch);
    batch = [];
    batchRows = 0;
  };

  for (const [i, f] of files.entries()) {
    const markers = markersFromFile(f);
    if (markers.unreadable) result.filesUnreadable++;
    result.eventsOffered += markers.events.length;
    result.runsOffered += markers.runs.length;
    batch.push(markers);
    batchRows += markers.events.length + markers.runs.length;
    if (batchRows >= BATCH_ROWS) flush();
    if ((i + 1) % PROGRESS_FILES === 0) {
      flush();
      onProgress?.(i + 1, files.length, result.eventsInserted);
    }
  }
  flush();
  // The last flush is usually a partial batch, so without this the final line
  // reads N-of-M with the run already over.
  onProgress?.(files.length, files.length, result.eventsInserted);

  result.seconds = (Date.now() - started) / 1000;
  return result;
}

/** The configured opencode database, read whole — or why it could not be. */
export type OpencodeBackfillRead =
  | null
  | { source: { path: string; host: string }; read: OpencodePipeline }
  | { source: { path: string; host: string }; skipped: string };

/**
 * The opencode half of the walk (markers v23), READ: every `gh pr merge` and
 * reviewer dispatch in the configured opencode database, read WHOLE — no
 * watermark, so a `--rebuild` re-derives what it deleted. Null when no database
 * is configured. A missing file or a failed read is a `skipped` reason rather
 * than a throw, so `run()` can decide BEFORE any delete: a plain backfill
 * warns and goes on, a `--rebuild` refuses (`rebuildHosts`).
 */
export function readOpencodeBackfill(
  source: { path: string; host: string } | null,
  isProjectRoot?: IsProjectRoot,
  repoKeyOf?: (repo: string) => string,
  isKnownRepo?: (path: string) => boolean,
): OpencodeBackfillRead {
  if (!source) return null;
  if (!existsSync(source.path)) return { source, skipped: `no opencode database at ${source.path}` };
  try {
    return {
      source,
      read: readOpencodePipeline(source.path, {
        host: source.host,
        ...(isProjectRoot ? { isProjectRoot } : {}),
        ...(repoKeyOf ? { repoKeyOf } : {}),
        ...(isKnownRepo ? { isKnownRepo } : {}),
      }),
    };
  } catch (err) {
    return { source, skipped: (err instanceof Error ? err.message : String(err)) || "unknown error" };
  }
}

/** The opencode half of the walk, WRITTEN. Null when there was nothing read. */
export function backfillOpencode(
  store: SqliteStore,
  oc: OpencodeBackfillRead,
): { events: number; inserted: number; runs: number } | null {
  if (!oc || !("read" in oc)) return null;
  const before = (store.db.query("SELECT COUNT(*) AS n FROM pipeline_event").get() as { n: number }).n;
  storeOpencodePipeline(store, oc.read);
  const after = (store.db.query("SELECT COUNT(*) AS n FROM pipeline_event").get() as { n: number }).n;
  return { events: oc.read.events.length, inserted: after - before, runs: oc.read.runs.length };
}

/**
 * The hosts a `--rebuild` deletes: every root's label, plus the opencode
 * database's — the opencode pass re-derives its rows too, and a label no root
 * carries would otherwise keep its stale rows through the rebuild.
 *
 * REFUSES when an opencode database is configured and could not be read: the
 * delete would take that host's opencode rows, and nothing would put them back.
 * Called before `clearPipelineMarkers`, so the refusal deletes nothing.
 */
export function rebuildHosts(rootHosts: string[], oc: OpencodeBackfillRead): string[] {
  if (oc && "skipped" in oc) {
    throw new Error(
      `--rebuild refused: config.opencodeDb is set, but ${oc.skipped}. The rebuild ` +
        `would delete host ${oc.source.host}'s opencode pipeline rows and could not ` +
        `re-derive them. Make the database readable (a \`.backup\` copy with ` +
        `journal_mode=DELETE opens without sidecars) and re-run; nothing was deleted.`,
    );
  }
  return [...new Set([...rootHosts, ...(oc ? [oc.source.host] : [])])];
}

/**
 * `--rebuild`: DELETE the two tables' rows for the hosts this walk covers, so
 * the walk that follows RE-EXTRACTS them instead of stepping over them.
 *
 * WHY IT HAS TO EXIST. Both sinks are insert-if-absent on a key that does not
 * include the extractor version, so `--force` re-walks but never re-extracts: a
 * row written by an older `PIPELINE_MARKERS_VERSION` keeps its columns forever.
 * That is the honest record right up until a marker RULE is fixed, and then it
 * is a permanently wrong ledger — measured on the production corpus at v4:
 * 3,033 of the 4,859 offers were already present, among them the `merge-cmd`
 * whose `cd /Users/rune/source/private/mimir && gh pr merge 2` had been recorded
 * under the session's own project by the v2 extractor. No amount of re-walking
 * moves it.
 *
 * WHAT IT COSTS, stated because it is a DELETE against a live database: these
 * two tables are DERIVED, and everything in them is re-derivable from the
 * transcripts on disk — but only from the transcripts still ON disk. A marker
 * extracted from a transcript that has since been deleted (or dropped from the
 * rsync'd remote tree) is gone for good. Take `make backup` first; the Makefile
 * target says so and this refuses without `--force` for the same reason.
 *
 * SCOPED BY HOST, and the host is the FINEST scope these rows carry: a row is
 * labelled with the host of the root it came from and with nothing that says
 * which root, or which subtree of one, produced it. So the delete's scope is a
 * whole host's ledger, and the only walk that re-derives a whole host's ledger
 * is one over that host's whole configured tree — which is why `run()` refuses
 * `--rebuild` with a positional `--root`. Measured before that refusal existed:
 * `--root <one project dir> --host mini --force --rebuild` deleted all 1,103 of
 * mini's events and 291 review runs, re-derived 11 files' worth, printed
 * "Cursors … unchanged, as required" and exited 0.
 */
export function clearPipelineMarkers(
  store: SqliteStore,
  hosts: string[],
): { events: number; runs: number } {
  // An empty list would render as `WHERE host IN ()` — a syntax error in SQLite
  // on a good day and a table-wide delete in any engine that accepts it. No
  // caller can produce one today (a walk has at least one root, and every root
  // resolves to a label), which is exactly why this is checked here rather than
  // trusted: the refusal is one refactor away from being the only thing between
  // a mid-transaction throw and an unscoped DELETE.
  if (!hosts.length) {
    throw new Error("clearPipelineMarkers: no hosts to clear (refusing an unscoped delete)");
  }
  const holes = hosts.map(() => "?").join(", ");
  const del = (table: string): number => {
    store.db.query(`DELETE FROM ${table} WHERE host IN (${holes})`).run(...(hosts as never[]));
    return (store.db.query("SELECT changes() AS n").get() as { n: number }).n;
  };
  // In one transaction: a half-cleared pair of tables is a ledger that reads as
  // "nothing was ever reviewed" until the walk finishes.
  return store.db.transaction(() => ({
    events: del("pipeline_event"),
    runs: del("review_run"),
  }))();
}

/**
 * The two refusals `--rebuild` has to pass before anything is deleted.
 *
 * CONFIG MODE ONLY. The delete is scoped by HOST — the finest scope these rows
 * carry (see `clearPipelineMarkers`) — while the walk is scoped by the roots it
 * was given, and a positional `--root` is routinely ONE project directory. The
 * two scopes then disagree by the whole rest of that host's tree: measured,
 * `--root <one project dir> --host mini --force --rebuild` deleted all 1,103 of
 * mini's events and 291 review runs, re-derived 11 files' worth, printed
 * "Cursors: … unchanged, as required" and exited 0. Refusing is the fix rather
 * than narrowing the delete, because there is no column to narrow it BY.
 *
 * Exported so the refusal is a unit and not a branch inside `main()`: it is the
 * only thing standing between a typo and a host's whole ledger.
 */
export function assertRebuildScope(args: { roots: string[]; force: boolean }): void {
  if (args.roots.length) {
    throw new Error(
      `--rebuild deletes every pipeline_event and review_run row for the ` +
        `host(s) this walk covers, and a positional --root walks only the ` +
        `${args.roots.length} tree(s) named on the command line — so the delete ` +
        `would be wider than the walk that re-derives it, permanently. Use ` +
        `--config <path>, which walks every configured root under its own host ` +
        `label (take \`make backup\` first). To rebuild from ONE tree, point ` +
        `--db at a fresh scratch file instead of clearing an existing one.`,
    );
  }
  // Reachable only on a database whose two tables are both EMPTY: any row in
  // either trips the `--force` gate in `run()` first, with a message that says
  // the same thing at more length. Kept because "empty" is the state a fresh
  // scratch database is in, and a `--rebuild` there should still have to say
  // what it is asking for rather than silently clearing nothing.
  if (!args.force) {
    throw new Error(
      "--rebuild deletes this walk's hosts' rows from pipeline_event and " +
        "review_run before re-extracting them, so it also needs --force. " +
        "Run `make backup` first.",
    );
  }
}

/** serve's default `--port` (`DEFAULT_PORT`, src/main.ts); the guard takes the same flag. */
export const SERVE_DEFAULT_PORT = 8787;
const SERVE_LAUNCHD_LABEL = "com.rune.agent-usage-serve";
const SERVE_SYSTEMD_UNIT = "agent-usage-serve";

export type PortProbe = "bound" | "closed" | "timeout" | `error:${string}`;

/** What the installed service job is doing, and which DB its own arguments open. */
export interface ServeJobProbe {
  loaded: boolean;
  name: string;
  /** The job's database, from its `--db`/`--config` arguments; null when unknown. */
  db: string | null;
}

export interface ServeGuardProbes {
  registrations: (db: string) => { live: ServeRegistration[]; stale: StaleRegistration[] };
  port: (port: number) => Promise<PortProbe>;
  job: () => ServeJobProbe;
}

/**
 * Connect to 127.0.0.1:`port`. A refused connection is the only answer that
 * clears it: a booting serve is bound before its boot tick, and anything
 * that neither connects nor refuses within the budget counts as a serve.
 */
export function probeServePort(port: number, timeoutMs = 2_000): Promise<PortProbe> {
  return new Promise((done) => {
    const sock = connect({ host: "127.0.0.1", port });
    const finish = (v: PortProbe) => {
      clearTimeout(timer);
      sock.destroy();
      done(v);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    sock.once("connect", () => finish("bound"));
    sock.once("error", (e: NodeJS.ErrnoException) =>
      finish(e.code === "ECONNREFUSED" ? "closed" : `error:${e.code ?? e.message}`),
    );
  });
}

/**
 * The DB a serve started with `args` opens: its `--db`, else its config's
 * `db`, else `data/usage.db` under the checkout `main.ts` sits in (both units
 * run with that checkout as their working directory). Null when unreadable.
 */
export function serveDbFromArgs(args: string[]): string | null {
  const main = args.find((a) => /(?:^|\/)src\/main\.ts$/.test(a));
  const repo = main ? dirname(dirname(resolve(main))) : null;
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : null;
  };
  const db = flag("--db");
  if (db) return repo ? resolve(repo, db) : isAbsolute(db) ? db : null;
  if (!repo) return null;
  if (!args.includes("--no-config")) {
    try {
      const cfg = loadConfig(resolve(repo, flag("--config") ?? "claude-usage.json"));
      if (cfg?.db) return cfg.db;
    } catch {
      return null;
    }
  }
  return join(repo, "data", "usage.db");
}

/** Runs one read-only command; `ok` is a zero exit. Injectable for tests. */
export type CommandRunner = (cmd: string[]) => { ok: boolean; out: string };

const spawnRunner: CommandRunner = (cmd) => {
  try {
    const p = Bun.spawnSync(cmd);
    return { ok: p.success, out: p.stdout.toString() };
  } catch {
    return { ok: false, out: "" };
  }
};

/**
 * The systemd states in which the unit neither runs nor will run on its own.
 * `failed` qualifies only outside `auto-restart`: even under `Restart=always` a
 * unit left `failed` (stopped with a failing status, or past its start limit)
 * stays down until someone starts it, while one waiting out `RestartSec` sits
 * in `activating`/`auto-restart` (`failed`/`auto-restart` on some systemd
 * versions) and restarts by itself.
 */
const SYSTEMD_STOPPED = new Set(["inactive", "failed"]);

/**
 * Whether the installed job runs or may start on its own, read-only. launchd:
 * `launchctl print` succeeds (bootstrapped; KeepAlive restarts it). systemd:
 * any `ActiveState` but `inactive`/`failed`, or a `SubState` of
 * `auto-restart*`, whatever `LoadState` says (a unit masked while it runs is
 * still running; an absent one reads `inactive`). No answer, or no
 * `ActiveState` in it, is no job. `make stop` clears both.
 */
export function probeServeJob(
  run: CommandRunner = spawnRunner,
  platform: NodeJS.Platform = process.platform,
): ServeJobProbe {
  if (platform === "darwin") {
    const name = `gui/${process.getuid?.() ?? 0}/${SERVE_LAUNCHD_LABEL}`;
    const p = run(["launchctl", "print", name]);
    if (!p.ok) return { loaded: false, name, db: null };
    const block = /\barguments = \{\n([\s\S]*?)\n\s*\}/.exec(p.out)?.[1];
    return { loaded: true, name, db: block ? serveDbFromArgs(block.split("\n").map((l) => l.trim())) : null };
  }
  const name = `${SERVE_SYSTEMD_UNIT} (systemd --user)`;
  const p = run([
    "systemctl", "--user", "show",
    "-p", "ActiveState", "-p", "SubState", "-p", "ExecStart",
    SERVE_SYSTEMD_UNIT,
  ]);
  const prop = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(p.out)?.[1]?.trim() ?? "";
  const active = prop("ActiveState");
  const stopped = SYSTEMD_STOPPED.has(active) && !prop("SubState").startsWith("auto-restart");
  if (!p.ok || active === "" || stopped) return { loaded: false, name, db: null };
  const argv = /argv\[\]=([^;]*)/.exec(prop("ExecStart"))?.[1];
  // Quoted arguments are split naively; only --db/--config and main.ts are read.
  return { loaded: true, name, db: argv ? serveDbFromArgs(argv.trim().split(/\s+/)) : null };
}

export const SERVE_GUARD_PROBES: ServeGuardProbes = {
  registrations: (db) => serveRegistrations(db),
  port: (port) => probeServePort(port),
  job: () => probeServeJob(),
};

/**
 * D5: `--rebuild` refuses while a serve may be writing its target. The delete
 * empties the live ledger for the length of the walk (131.7-219.6 s on copies
 * of the production DB, P7 acceptance runs), and a serve
 * writing `pipeline_event` meanwhile has its rows behind its own cursor.
 *
 * Refuses when a live serve has REGISTERED on `target` (any target), or when
 * `target` is the DB a serve under this config opens (`servedDb`) and the
 * port answers or times out, or when the installed job is loaded and opens
 * `target` (or its arguments cannot be read and `target` is `servedDb`). A
 * `VACUUM INTO` copy no serve registered on passes. Returns lines about stale
 * pidfiles it ignored.
 */
export async function assertRebuildNotServed(
  target: string,
  servedDb: string,
  port: number,
  probes: ServeGuardProbes = SERVE_GUARD_PROBES,
): Promise<string[]> {
  const t = canonicalDbPath(target);
  const served = t === canonicalDbPath(servedDb);
  const why: string[] = [];
  const reg = probes.registrations(t);
  for (const r of reg.live) {
    why.push(`pidfile: serve pid ${r.pid}${r.port === null ? "" : ` (port ${r.port})`} is registered on it (${r.file})`);
  }
  if (served) {
    const p = await probes.port(port);
    if (p === "bound") why.push(`port: 127.0.0.1:${port} accepts connections`);
    else if (p !== "closed") why.push(`port: the probe of 127.0.0.1:${port} did not refuse (${p})`);
  }
  const job = probes.job();
  if (job.loaded && (job.db === null ? served : canonicalDbPath(job.db) === t)) {
    why.push(`job loaded: ${job.name}${job.db === null ? "" : ` serves ${job.db}`}`);
  }
  if (why.length) {
    throw new Error(
      `--rebuild refused: a serve may be writing ${t}, and the rebuild would delete ` +
        `rows it keeps writing. Nothing was deleted.\n  ${why.join("\n  ")}\n` +
        `Use \`make rebuild-pipeline\` (stops serve, backs up, rebuilds, starts serve), ` +
        `or aim --db at a VACUUM INTO copy.`,
    );
  }
  return reg.stale.map((s) => `  ignored a stale serve pidfile ${s.file}: ${s.reason}`);
}

/**
 * Take the rebuild lock, THEN run the guard (fix round 1). A serve that
 * registered after the guard read the registry used to write through the whole
 * delete-and-walk; now either it registered before the lock was written, and
 * the guard sees its pidfile, or after, and `registerServe` sees the lock.
 * Held until exit when allowed; released at once when refused.
 */
export async function lockAndGuardRebuild(
  target: string,
  servedDb: string,
  port: number,
  probes: ServeGuardProbes = SERVE_GUARD_PROBES,
): Promise<string[]> {
  acquireRebuildLock(target);
  try {
    return await assertRebuildNotServed(target, servedDb, port, probes);
  } catch (e) {
    releaseRebuildLock();
    throw e;
  }
}

/** Row key → repo of the `pipeline_event` rows a rebuild covers. */
export type RepoKeySnapshot = Map<string, string | null>;

export function snapshotRepoKeys(store: SqliteStore, hosts: string[]): RepoKeySnapshot {
  const holes = hosts.map(() => "?").join(", ");
  const rows = store.db
    .query(`SELECT uuid, kind, tool_use_id AS t, seq, repo FROM pipeline_event WHERE host IN (${holes})`)
    .all(...(hosts as never[])) as { uuid: string; kind: string; t: string; seq: number; repo: string | null }[];
  return new Map(rows.map((r) => [`${r.uuid}\u0000${r.kind}\u0000${r.t}\u0000${r.seq}`, r.repo]));
}

/**
 * Review 5 B2, REPORT ONLY: which rows came back under a different repo key.
 * Rebuild output depends on which checkouts exist: in P7's acceptance rebuild
 * 4 `squash-composed` rows moved from `meadow-e2e-tests-claude` to
 * `example-org/meadow-e2e-tests`. D6: this report re-keys and pins
 * nothing.
 */
export function repoKeyDriftLines(before: RepoKeySnapshot, after: RepoKeySnapshot, samples = 10): string[] {
  const moved: string[] = [];
  let lost = 0;
  for (const [key, repo] of before) {
    if (!after.has(key)) lost++;
    else if (after.get(key) !== repo) moved.push(`${key.split("\u0000").slice(0, 2).join(" ")}: ${repo ?? "∅"} → ${after.get(key) ?? "∅"}`);
  }
  const gained = [...after.keys()].filter((k) => !before.has(k)).length;
  return [
    `Repo-key drift (report only): ${moved.length} of ${before.size} rows changed repo, ` +
      `${lost} not re-derived, ${gained} new.`,
    ...moved.slice(0, samples).map((m) => `  ${m}`),
    ...(moved.length > samples ? [`  … and ${moved.length - samples} more`] : []),
  ];
}

/** Rows already in the two target tables — the `--force` gate's input. */
export function countTargets(store: SqliteStore): { events: number; runs: number } {
  const one = (sql: string) => (store.db.query(sql).get() as { n: number }).n;
  return {
    events: one("SELECT COUNT(*) AS n FROM pipeline_event"),
    runs: one("SELECT COUNT(*) AS n FROM review_run"),
  };
}

/**
 * The share of unreadable files that turns a warning into a failure.
 *
 * Any skip is worth a line. A tenth of the corpus unreadable is not a corpus
 * with holes, it is a permissions or mount problem — the case that produced a
 * green "Backfilled 0 pipeline events … Cursors … as required" and exit 0
 * against a chmod-000 tree, which is the one failure mode an operator would act
 * on and never see.
 */
const UNREADABLE_FATAL_SHARE = 0.1;

/**
 * This script's own flags, taken out before the SHARED parser sees the rest:
 * `parseArgs` lives in the search backfill, rejects unknown arguments, and
 * accepting one there that only this script honours is how a flag comes to be
 * silently ignored by the other. `--port` is serve's, with serve's default:
 * the port the rebuild guard probes.
 */
export function ownFlags(argv: string[]): { rebuild: boolean; port: number; rest: string[] } {
  const rest: string[] = [];
  let rebuild = false;
  let port = SERVE_DEFAULT_PORT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--rebuild") rebuild = true;
    else if (argv[i] === "--port") {
      const v = argv[++i];
      port = Number(v);
      if (!v || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error(`--port needs a TCP port (got ${v ?? "nothing"})`);
      }
    } else rest.push(argv[i]!);
  }
  return { rebuild, port, rest };
}

async function run(): Promise<void> {
  const { rebuild, port, rest } = ownFlags(process.argv.slice(2));
  const { args, cfg, dbPath, roots, cursorsBefore } = prepareBackfill(rest);

  // Before the store opens: D5's guard, behind the rebuild lock that keeps a
  // serve from starting until this process exits. The served DB is the one a
  // serve under this same config opens — `resolveDb` with no `--db`.
  if (rebuild) {
    const notes = await lockAndGuardRebuild(dbPath, resolveDb(DEFAULT_DB, cfg, false), port);
    for (const n of notes) console.log(n);
  }

  // NULL ROOTS: the containment half of the path guard stays off for the two
  // one-shot backfill scripts. They re-read the same trees an ingest already
  // stored keys from, are run by hand with a human watching, and
  // `warnForeignCheckoutKeys` still reports a foreign spelling after the fact.
  // Spelled out rather than omitted — `openStore`'s third argument is required
  // exactly so this is a decision somebody made.
  const store = openStore(dbPath, cfg, null);
  try {
    const already = countTargets(store);
    if ((already.events || already.runs) && !args.force) {
      // Deliberately NOT the search backfill's ordering argument, which does not
      // apply here: nothing reads these tables by rowid, events are
      // insert-if-absent on their own key and a review run can only be moved
      // forward in time, so a second run is a no-op or an improvement rather
      // than a corruption. What it would be is UNINTENDED — the tables are
      // populated, so either this already ran or the serve job has been writing
      // them, and a re-walk of the whole corpus is a minute of work against the
      // live DB. `--force` is how that becomes a typed decision.
      throw new Error(
        `pipeline_event already has ${already.events} rows and review_run ` +
          `${already.runs}. A re-run is safe — events insert only if absent and ` +
          `a review run only moves forward in time — but it re-walks every ` +
          `transcript against the live database, so pass --force to say you ` +
          `meant it. On a deployed machine that is the NORMAL invocation, ` +
          `because the serve job populates both tables (make backfill-pipeline ` +
          `ARGS=--force). Note --force re-walks, it does not RE-EXTRACT: rows ` +
          `already present are left as the extractor that wrote them left them, ` +
          `markers_version included. After a marker rule changes, run ` +
          `\`make rebuild-pipeline\` (it stops serve, backs up, rebuilds and ` +
          `starts serve again): a hand-run rebuild is refused while serve may ` +
          `write this database.`,
      );
    }

    console.log(`Backfilling pipeline markers into ${dbPath} from:`);
    for (const r of roots) {
      console.log(`  ${r.dir} [${r.host ?? "local"}]${r.remote ? " (remote tree)" : ""}`);
    }
    if (args.roots.length) {
      // The one-root form is a quarter of the corpus on this machine, and its
      // output looks exactly like a full run's — see the header.
      console.log(
        `  NOTE: --config was not used, so this walks the ${args.roots.length} root(s) ` +
          `named above and no others. A production run is ` +
          `--config claude-usage.json, which walks every root under its own host label.`,
      );
    }

    // The opencode database is read BEFORE any delete, so a `--rebuild` can
    // refuse when it cannot re-derive what it would delete.
    // `isKnownRepo` as the serve tick builds it (`ingestOpencode`, v35).
    const ocKeys = opencodeRepoKeys(cfg);
    const opencodeRead = readOpencodeBackfill(
      cfg ? opencodeSource(cfg) : null,
      undefined,
      ocKeys.opencodeRepoKeyOf,
      opencodeKnownRepoTest(ocKeys.opencodeKnownRepos, store.knownRepoKeys()),
    );

    // Likewise read before any write: the rekey at the end needs it.
    const formerLogs = await readFormerLogs(cfg ?? {});

    let drift: { hosts: string[]; before: RepoKeySnapshot } | null = null;
    if (rebuild) {
      assertRebuildScope(args);
      // The label each root's rows carry, which is the scope of the delete — see
      // `clearPipelineMarkers`. A root with no label of its own is stamped with
      // the store's default host, exactly as the walk will stamp its rows.
      // `rebuildHosts` adds the opencode label, or refuses before the delete.
      const hosts = rebuildHosts(roots.map((r) => r.host ?? store.host), opencodeRead);
      drift = { hosts, before: snapshotRepoKeys(store, hosts) };
      const cleared = clearPipelineMarkers(store, hosts);
      console.log(
        `  --rebuild: deleted ${cleared.events} pipeline events and ${cleared.runs} ` +
          `review runs for host(s) ${hosts.join(", ")}; the walk below re-extracts ` +
          `them with markers_version ${PIPELINE_MARKERS_VERSION}.`,
      );
    }

    let result: BackfillResult;
    try {
      result = backfill(store, roots, (done, total, events) => {
        const pct = ((done / total) * 100).toFixed(0);
        console.log(`  ${done}/${total} files (${pct}%), ${events} events`);
      });
    } catch (e) {
      // The cursor claim is most worth making when the walk DIED — a crash
      // halfway through is exactly the run whose damage nobody would otherwise
      // look for, and the check below is only reached on the success path.
      console.error(checkCursors(cursorsBefore, store.db).line);
      throw e;
    }

    const opencode = backfillOpencode(store, opencodeRead);

    const cursors = checkCursors(cursorsBefore, store.db);
    const bytes =
      (store.db.query("PRAGMA page_count").get() as { page_count: number }).page_count *
      (store.db.query("PRAGMA page_size").get() as { page_size: number }).page_size;

    console.log(
      `Backfilled ${result.eventsInserted} pipeline events (${result.eventsOffered} ` +
        `offered, ${result.eventsPresent} already in the table, ${result.eventsRepeated} ` +
        `re-offered by a replayed uuid within this walk) and ` +
        `${result.runsWritten} review-run writes that stood (${result.runsOffered} ` +
        `offered, one per reviewer transcript) from ` +
        `${result.files} files in ${result.seconds.toFixed(1)}s`,
    );
    if (opencode) {
      console.log(
        `Backfilled ${opencode.inserted} opencode pipeline events (${opencode.events} offered) ` +
          `and ${opencode.runs} opencode review-run offers from ${opencodeRead!.source.path}`,
      );
    } else if (opencodeRead && "skipped" in opencodeRead) {
      console.log(`WARNING: opencode pipeline rows not backfilled: ${opencodeRead.skipped}`);
    }
    console.log(`Database now ${humanBytes(bytes)}`);
    // The walk stored a moved checkout's old rows under its path. Before the
    // drift report, which would count them as moved.
    if (cfg?.formerRepos) {
      try {
        rekeyAll(dbPath, cfg, formerLogs, true, console.log);
      } catch (e) {
        console.error(cursors.line);
        throw new Error(`the rows are written but not rekeyed, run \`make rekey-former-repos ARGS=--write\`: ${(e as Error).message}`);
      }
    }
    if (drift) {
      for (const line of repoKeyDriftLines(drift.before, snapshotRepoKeys(store, drift.hosts))) console.log(line);
    }
    if (result.filesUnreadable) {
      const share = result.filesUnreadable / (result.files || 1);
      const line =
        `${result.filesUnreadable} of ${result.files} files could not be READ ` +
        `(${(share * 100).toFixed(1)}%) — their markers are simply missing from ` +
        `the counts above.`;
      if (share > UNREADABLE_FATAL_SHARE) {
        throw new Error(
          `${line} That is beyond a stray file mid-rotation: check permissions ` +
            `and whether the remote tree is mounted, then re-run.`,
        );
      }
      console.log(`WARNING: ${line}`);
    }
    if (!cursors.ok) throw new Error(cursors.line);
    console.log(cursors.line);
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  try {
    await run();
  } catch (e) {
    // One directed line, no stack: every failure here is operational (a wrong
    // path, a missing --host, tables that already have rows) and a stack trace
    // hides which. Same convention as its two sibling scripts.
    console.error(`pipeline backfill failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
