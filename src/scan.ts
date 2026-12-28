// Recursive incremental scanner over `~/.claude/projects/**/*.jsonl`.
//
// Holds the de-duplicated per-message rows (latest occurrence per
// (message.id, requestId) wins — see scanFile) plus a per-file
// offset/size/mtime cursor so re-scans only read appended bytes. If a file
// shrank below its stored offset or its mtime regressed (rsync writes via
// temp+rename), the file is re-read from 0 — the dedup makes that idempotent.

import {
  readFileSync,
  statSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
  type Dirent,
  type Stats,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  agentCompletionFromEntry,
  agentLinksFromEntry,
  agentTypeFromEntry,
  agentIdFromPath,
  API_REQUEST_LINE_PREFIX,
  customTitleFromEntry,
  firstUserTextFromEntry,
  isApiRequestLine,
  isSubagentTranscript,
  isUserTurnBoundary,
  mcpServersFromEntry,
  messageTextsFromEntry,
  parseEntry,
  rowFromEntry,
  skillInvocationsFromEntry,
  type AgentLink,
  type AgentTypeRecord,
  type MessageTag,
  type MessageTextRecord,
  type SessionMeta,
  type UsageRow,
} from "./parse";
import {
  isReviewerTranscriptHead,
  newPipelineScanState,
  pipelineEventsFromEntry,
  mayChangeReviewRow,
  reviewRunFromTranscript,
  type PendingMergeCommand,
  type PendingRenameRow,
  reviewRunSupersedes,
  subagentMeta,
  NO_SUBAGENT_META,
  type PipelineEvent,
  type ReviewRun,
  type SubagentMeta,
} from "./pipeline-markers";
import { remoteProjectRoot, stripWorktree, stripWorktreeSource, type IsProjectRoot } from "./project";
import {
  jiraKeysFromEntry,
  SessionFileAggregate,
  sessionFilesFromEntry,
  type SessionFileRow,
  type SessionJiraRow,
} from "./session-files";
// The filesystem half of the same vocabulary, split off so `project.ts` can stay
// a browser-safe leaf — see `projectroot.ts`.
import { writeJsonAtomic } from "./jsonfile";
import { gitProjectRoot } from "./projectroot";
import type { ClaudeAccount } from "./providers";
import { jsonlEntryTest } from "./walk";

/**
 * A transcript root to scan, with the machine it belongs to. Plain strings are
 * still accepted by `scan` (the older single-host path): they get the store's
 * default host and the default `.git` project-root detection.
 */
export interface RootConfig {
  /** Directory to scan recursively for `*.jsonl`. */
  dir: string;
  /** Host label to attribute every row under this root to. */
  host?: string;
  /**
   * When true this is a rsync'd copy of ANOTHER machine's tree: its `cwd`s
   * reference the remote filesystem, so the `.git` project-root check can't
   * resolve them. Project roots are instead derived from the data itself — see
   * `remoteProjectRoot` — via a pre-pass that collects each transcript file's
   * session start cwd. That pre-pass is ~10 s cold and ~0.07 s warm; see
   * `collectStartCwds`.
   */
  remote?: boolean;
  /**
   * Directories known to be repositories on any host — the `repoPaths`
   * checkouts, configured or derived (`rootsFromConfig` after
   * `withDerivedRepoPaths`). See `knownRepoTest`.
   */
  knownRepos?: ReadonlySet<string>;
  /** `ParseContext.repoKeyOf` for this root — `repoKeyResolver` of the derived `repoPaths`. */
  repoKeyOf?: (repo: string) => string;
  /** Subscription every row under this root is billed to; absent means personal. */
  account?: ClaudeAccount;
}

/**
 * `ParseContext.isKnownRepo` for one root: its `knownRepos`, the keys a
 * confirmation is filed under (`PipelineEventStore.knownRepoKeys`), and — on a
 * LOCAL root only — every project root, since there the predicate is the
 * `.git` check. A remote root's start-cwd predicate also answers yes for
 * `~/source/private`, so it is not knowledge.
 */
export function knownRepoTest(
  root: RootConfig,
  isProjectRoot: IsProjectRoot,
  ledgerKeys: Iterable<string> = [],
): (path: string) => boolean {
  const known = new Set([...(root.knownRepos ?? []), ...ledgerKeys]);
  return (path) => known.has(path) || (!root.remote && isProjectRoot(path));
}

export interface FileCursor {
  /** Byte offset up to which complete lines have been persisted. */
  offset: number;
  size: number;
  mtimeMs: number;
  /**
   * Skill spans still open at `offset`. A skill turn routinely spans several
   * incremental scans (the serve ingest ticks every minute), so the open-span
   * set must survive with the cursor or every span would silently end at the
   * first scan boundary. Empty/absent when no span is open.
   */
  openSkills?: string[];
}

/**
 * Pluggable per-file cursor storage. The default is in-memory (a Map); the
 * SQLite store (src/store.ts) implements this so incremental ingest survives a
 * process restart.
 */
export interface CursorStore {
  get(file: string): FileCursor | undefined;
  set(file: string, cursor: FileCursor): void;
}

/**
 * Pluggable per-message row sink. `upsert` MUST apply latest-occurrence-by-
 * timestamp-wins dedup keyed on `row.dedupKey`; `count` returns the number of
 * distinct rows persisted. The default is in-memory; the SQLite store persists.
 */
export interface RowStore {
  upsert(row: UsageRow): void;
  count(): number;
}

/**
 * Pluggable sink for agent-link halves (see `AgentLink`). `upsertLink` MUST
 * merge the launch (agentType) and result (agentId) halves per `toolUseId`,
 * never letting one half erase the other — the two arrive on different lines,
 * possibly in different scan increments. The default is in-memory; the SQLite
 * store persists.
 */
export interface AgentLinkStore {
  upsertLink(link: AgentLink): void;
}

/**
 * Pluggable sink for what an agent says about ITSELF (`AgentTypeRecord`): its
 * type, from its own transcript, and the instant it returned, from its parent's.
 *
 * First observation of each FIELD wins and never erases the other — the two
 * arrive from different files, in either order — so `upsertAgentType` is a
 * per-field insert-if-absent merge, like `upsertLink` is for the link halves.
 * The default is in-memory; the SQLite store persists.
 */
export interface AgentTypeStore {
  upsertAgentType(rec: AgentTypeRecord): void;
}

/**
 * Pluggable sink for message tags (skill spans / MCP calls). Tags are
 * immutable facts, so `upsertTag` only needs insert-if-absent semantics.
 * The default is in-memory; the SQLite store persists.
 */
export interface TagStore {
  upsertTag(tag: MessageTag): void;
}

/**
 * Pluggable sink for per-session titles harvested from transcript prose. The
 * first prompt per session wins, so `upsertSessionMeta` only needs fill-if-
 * absent semantics. The default is in-memory; the SQLite store persists.
 */
export interface SessionMetaStore {
  upsertSessionMeta(meta: SessionMeta): void;
  /**
   * A session's `/rename` name, LATEST wins; `""` clears it and creates no
   * row. Optional: the in-memory default does not keep it.
   */
  upsertCustomTitle?(sessionId: string, customTitle: string): void;
}

/**
 * Pluggable sink for searchable text (`MessageTextRecord`). Keyed on
 * (uuid, kind), and FIRST-SEEN WINS — `upsertText` must be insert-if-absent,
 * never an overwrite. Two independent reasons, both routine rather than
 * theoretical:
 *
 * 1. The scanner re-reads a file from byte 0 whenever it shrank or its mtime
 *    regressed (the rsync temp+rename case, see the header note), so every entry
 *    in it is re-offered. Like every other sink here, this one has to be
 *    idempotent under that.
 * 2. Resumed and forked sessions REPLAY earlier uuids into a new file. Measured
 *    2026-08-04: 38,877 of 849,950 entries with a uuid (4.6%) repeat one already
 *    seen, and 34,326 of those repeats carry a DIFFERENT session id. The first
 *    file to carry a uuid is the one that owns it; a later replay must not move
 *    the row to the resumed session, which would make the row's session_id
 *    disagree with the transcript a reader is sent to.
 */
export interface TextStore {
  upsertText(rec: MessageTextRecord): void;
}

/**
 * Pluggable sink for the structured file-touch and Jira-key rows
 * (`src/session-files.ts`).
 *
 * TWO METHODS ON ONE SINK because they are produced by one pass over one entry
 * and written under one transaction; splitting them would let a scanner be
 * built with a store for one and the in-memory default for the other, which is
 * exactly the half-wired shape `makeScanner`'s `Required<...>` annotation exists
 * to prevent.
 *
 * THE ROWS ARE AGGREGATES OVER ONE READ, not one entry — the scanner folds a
 * whole read through `SessionFileAggregate` and flushes at the end. See
 * `SqliteStore.upsertSessionFile` for the conflict rules that makes replay safe.
 */
export interface SessionFileStore {
  upsertSessionFile(row: SessionFileRow): void;
  upsertSessionJira(row: SessionJiraRow): void;
}

/**
 * Pluggable sink for shipping-pipeline marker events (`PipelineEvent`). Keyed on
 * (uuid, kind, toolUseId, seq) and INSERT-IF-ABSENT, for the reason every sink
 * here is idempotent — a file that shrank or whose mtime regressed is re-read
 * from byte 0 and re-offers every marker in it. All four key parts are load
 * bearing: one entry routinely carries several tool_use blocks (two merges in
 * one turn) AND several same-kind prose markers (a closing summary restating the
 * gate lines for two PRs), and neither may collapse to one row.
 */
export interface PipelineEventStore {
  upsertPipelineEvent(event: PipelineEvent): void;
  /**
   * One session's stored `merge-cmd` rows that have no `merge-ok` row yet —
   * what an append-resume read seeds its pairing state with (v15; see
   * `PipelineScanState`). Optional so a sink that stores nothing can say so;
   * without it the pairing is per read, as it was through v14.
   */
  pendingMergeCommands?(sessionId: string): PendingMergeCommand[];
  /**
   * One session's stored `branch-rename` tool_use ids with no
   * `branch-rename-ok` yet (v41 fix round 1 F1), with the repo and quote that
   * carry their names and command context (fix round 2): an append-resume read
   * seeds `PipelineScanState.pendingRenames` with them, so a result in a later
   * increment still says its rename ran.
   */
  pendingBranchRenames?(sessionId: string): PendingRenameRow[];
  /**
   * The repo PATHS a `merge_confirm` row is filed under — keys the confirm
   * refresher resolved, so repositories (`knownRepoTest`). Optional; without
   * it only the configured checkouts are known.
   */
  knownRepoKeys?(): string[];
}

/**
 * Pluggable sink for reviewer verdicts (`ReviewRun`), keyed on the AGENT id.
 * The scanner writes through `replaceReviewRun` (the whole file's row, v29 fix
 * round 1); `upsertReviewRun` keeps `reviewRunSupersedes` for opencode's
 * per-task writes. The default is in-memory; the SQLite store persists.
 */
export interface ReviewRunStore {
  upsertReviewRun(run: ReviewRun): void;
  /**
   * Make the agent's row exactly `run` — or delete it, for null (v29 fix
   * round 1). The scanner's write: `run` is `reviewRunFromTranscript` over
   * the whole file, so an increment that shows an earlier report was interim
   * prose removes it, and a backfill of the same bytes holds the same row.
   */
  replaceReviewRun(agentId: string, run: ReviewRun | null): void;
  /**
   * The runs whose `isFork` is still unknown (v26): a fork's meta file can be
   * born after its last verdict, and nothing in the transcript changes then.
   * Optional, so a sink that predates it refills only on a verdict, as before.
   */
  agentsAwaitingMeta?(): Set<string>;
  /** Fill a stored run's missing launch facts from its meta file (v26). */
  fillReviewRunMeta?(agentId: string, meta: SubagentMeta): void;
}

export interface ScannerOptions {
  /** Predicate for project-root detection; defaults to a `.git` check. */
  isProjectRoot?: IsProjectRoot;
  /**
   * Where a soft sink failure is reported. Defaults to `console.warn`.
   *
   * ONE SINK HAS A SOFT FAILURE and it is the provenance one — see the write in
   * `readFile`. Every other sink here holds numbers the dashboard is made of;
   * this one holds a derived, re-buildable index with a backfill script behind
   * it, so the honest cost of a failed write is a hole somebody refills, and
   * taking the cursor advance down with it would re-read the same file forever.
   */
  warn?: (line: string) => void;
  /**
   * Run a `remote: true` root's cwd pre-pass even when the cursor gate is shut,
   * once per root per PROCESS, because the memo behind it is cold — see the
   * gate in `scan`. Defaults to FALSE, and only the serve tick turns it on.
   *
   * A LONG-LIVED-PROCESS option. The point of paying the ~10 s cold read on a
   * tick nothing needs it for is that every LATER tick of the same process then
   * finds the memo warm; a one-shot `ingest`/`sync` has no later tick, so
   * priming there is pure cost. Measured end to end on `usage ingest` with
   * every cursor current, against a copy of the production database
   * (2026-09-05): 0.86–0.87 s with the flag off (3 runs), 10.43–10.76 s with
   * priming unconditional as it briefly was (2 runs) — ~10 s bought for a memo
   * that dies with the process.
   */
  primeStartCwds?: boolean;
  /** Cursor backend; defaults to in-memory (does not survive restarts). */
  cursors?: CursorStore;
  /** Row backend; defaults to in-memory. */
  rows?: RowStore;
  /** Agent-link backend; defaults to in-memory. */
  links?: AgentLinkStore;
  /** Self-declared agent-type backend; defaults to in-memory. */
  agentTypes?: AgentTypeStore;
  /** Message-tag backend; defaults to in-memory. */
  tags?: TagStore;
  /** Session-title backend; defaults to in-memory. */
  sessionMeta?: SessionMetaStore;
  /** Searchable-text backend; defaults to in-memory. */
  text?: TextStore;
  /** Structured file-touch + Jira-key backend; defaults to in-memory. */
  sessionFiles?: SessionFileStore;
  /** Pipeline marker-event backend; defaults to in-memory. */
  pipelineEvents?: PipelineEventStore;
  /** Reviewer-verdict backend; defaults to in-memory. */
  reviewRuns?: ReviewRunStore;
}

const NEWLINE = 0x0a;

/**
 * The first line of an already-read transcript, WHOLE.
 *
 * It used to be cut at 256 KB, and the cut was the bug: the line is JSON, and a
 * JSON object cut anywhere does not parse — so a first line past the cap made
 * `isReviewerTranscriptHead` return false and silently dropped the reviewer,
 * which is the direction this ledger must never be wrong in. The headroom was
 * 9%, not the "far past every one" the comment claimed: the largest real first
 * line in the corpus is 239,790 bytes, and a launch prompt that pastes a diff
 * is exactly the brief a reviewer gets.
 *
 * The bound belongs on the decoded STRING instead, and it is already there:
 * `isReviewLaunch` reads at most `MAX_MARKER_TEXT_LEN` characters of the prompt.
 * The whole file is in `buf` regardless, so this costs one parse of one line per
 * changed subagent transcript.
 */
function headLineOf(buf: Buffer): string {
  const end = buf.indexOf(NEWLINE);
  return buf.subarray(0, end < 0 ? buf.length : end).toString("utf8");
}

/** In-memory cursor backend (default) — the behavior before cursor persistence. */
class MapCursorStore implements CursorStore {
  constructor(private readonly map: Map<string, FileCursor>) {}
  get(file: string) {
    return this.map.get(file);
  }
  set(file: string, cursor: FileCursor) {
    this.map.set(file, cursor);
  }
}

/** In-memory row backend (default), with latest-occurrence-wins dedup. */
class MapRowStore implements RowStore {
  constructor(private readonly map: Map<string, UsageRow>) {}
  upsert(row: UsageRow) {
    // Keep the LATEST occurrence per (message.id, requestId). Streaming writes
    // the same pair several times with growing usage; the final (latest-
    // timestamp) write carries the complete usage, and that is what ccusage
    // counts. Comparing by timestamp (not scan order) keeps this deterministic
    // and idempotent across incremental rescans-from-0.
    const existing = this.map.get(row.dedupKey);
    if (!existing || row.timestamp >= existing.timestamp) {
      this.map.set(row.dedupKey, row);
    }
  }
  count() {
    return this.map.size;
  }
}

/**
 * In-memory link backend (default): merge halves per toolUseId.
 *
 * FIELD FOR FIELD with `SqliteStore.upsertLink`'s COALESCE merge, and the list
 * has to be kept complete: this rebuilds the record rather than spreading it,
 * so a column added to the row but not to this literal is silently DROPPED on
 * the in-memory path — the direction matters as much as the presence. `link.x
 * ?? existing?.x` keeps a value the LAUNCH half wrote when the RESULT half
 * arrives later carrying nothing (the two halves land in either order, and half
 * of them carry only an agentId); the inverse would let the second write null
 * the first one's label.
 */
class MapLinkStore implements AgentLinkStore {
  constructor(private readonly map: Map<string, AgentLink>) {}
  upsertLink(link: AgentLink) {
    const existing = this.map.get(link.toolUseId);
    this.map.set(link.toolUseId, {
      toolUseId: link.toolUseId,
      agentType: link.agentType ?? existing?.agentType,
      agentId: link.agentId ?? existing?.agentId,
      skill: link.skill ?? existing?.skill,
      description: link.description ?? existing?.description,
    });
  }
}

/**
 * In-memory agent-type backend (default), matching the SQLite upsert field for
 * field: the TYPE is first-write-wins (an agent is one type for its whole
 * life), the FINISH is greatest-wins (a notified agent can be resumed, so the
 * latest terminal instant is the one worth comparing against its last row —
 * see `upsertAgentTypeStmt` in store.ts).
 */
class MapAgentTypeStore implements AgentTypeStore {
  constructor(private readonly map: Map<string, AgentTypeRecord>) {}
  upsertAgentType(rec: AgentTypeRecord) {
    const existing = this.map.get(rec.agentId);
    const prevFinish = existing?.finishedAt;
    const nextFinish =
      prevFinish && rec.finishedAt
        ? prevFinish > rec.finishedAt
          ? prevFinish
          : rec.finishedAt
        : (rec.finishedAt ?? prevFinish);
    this.map.set(rec.agentId, {
      agentId: rec.agentId,
      agentType: existing?.agentType ?? rec.agentType,
      finishedAt: nextFinish,
    });
  }
}

/** In-memory tag backend (default): insert-if-absent per composite key. */
class MapTagStore implements TagStore {
  constructor(private readonly map: Map<string, MessageTag>) {}
  upsertTag(tag: MessageTag) {
    const key = `${tag.messageId} ${tag.requestId ?? ""} ${tag.kind} ${tag.name}`;
    if (!this.map.has(key)) this.map.set(key, tag);
  }
}

/** In-memory session-title backend (default): first write per session wins. */
class MapSessionMetaStore implements SessionMetaStore {
  constructor(private readonly map: Map<string, SessionMeta>) {}
  upsertSessionMeta(meta: SessionMeta) {
    if (!this.map.has(meta.sessionId)) this.map.set(meta.sessionId, meta);
  }
}

/** In-memory text backend (default): insert-if-absent per (uuid, kind). */
class MapTextStore implements TextStore {
  constructor(private readonly map: Map<string, MessageTextRecord>) {}
  upsertText(rec: MessageTextRecord) {
    const key = `${rec.uuid} ${rec.kind}`;
    if (!this.map.has(key)) this.map.set(key, rec);
  }
}

/**
 * In-memory session-file backend (default).
 *
 * FIELD FOR FIELD with `SqliteStore.upsertSessionFile`'s conflict rules —
 * widen the span, take the LARGER count, keep the first non-null agent — because
 * the differential test compares the two sinks' output directly and a sum here
 * against a MAX there would show up as a corpus-wide `n` disagreement.
 */
class MapSessionFileStore implements SessionFileStore {
  constructor(
    private readonly files: Map<string, SessionFileRow>,
    private readonly jira: Map<string, SessionJiraRow>,
  ) {}
  upsertSessionFile(row: SessionFileRow) {
    const key = `${row.sessionId}\u0000${row.path}\u0000${row.op}`;
    const prev = this.files.get(key);
    if (!prev) {
      this.files.set(key, { ...row });
      return;
    }
    this.files.set(key, {
      ...prev,
      provider: row.provider,
      host: row.host,
      agentId: prev.agentId ?? row.agentId,
      firstTs: row.firstTs < prev.firstTs ? row.firstTs : prev.firstTs,
      lastTs: row.lastTs > prev.lastTs ? row.lastTs : prev.lastTs,
      n: Math.max(prev.n, row.n),
    });
  }
  upsertSessionJira(row: SessionJiraRow) {
    const key = `${row.sessionId}\u0000${row.key}`;
    const prev = this.jira.get(key);
    this.jira.set(key, prev ? { ...prev, refs: Math.max(prev.refs, row.refs) } : { ...row });
  }
}

/**
 * In-memory pipeline-event backend (default): insert-if-absent per
 * (uuid, kind, toolUseId, seq), matching the SQLite side's
 * ON CONFLICT ... DO NOTHING field for field.
 */
class MapPipelineEventStore implements PipelineEventStore {
  constructor(private readonly map: Map<string, PipelineEvent>) {}
  upsertPipelineEvent(event: PipelineEvent) {
    const key = `${event.uuid} ${event.kind} ${event.toolUseId} ${event.seq}`;
    if (!this.map.has(key)) this.map.set(key, event);
  }
  pendingMergeCommands(sessionId: string): PendingMergeCommand[] {
    // The SQLite statement's rule: a background merge stays pending for good.
    const ok = new Set<string>();
    const bg = new Map<string, string>();
    const flags = new Map<string, string>();
    for (const e of this.map.values()) {
      if (e.kind === "merge-ok" || e.kind === "merge-queued") ok.add(e.toolUseId);
      if (e.kind === "merge-bg" && !bg.has(e.toolUseId)) bg.set(e.toolUseId, e.quote);
      if (e.kind === "verb-flags" && !flags.has(e.toolUseId)) flags.set(e.toolUseId, e.quote);
    }
    const out: PendingMergeCommand[] = [];
    for (const e of this.map.values()) {
      if (e.kind !== "merge-cmd" || e.sessionId !== sessionId || !e.toolUseId) continue;
      const bgQuote = bg.get(e.toolUseId) ?? null;
      if (bgQuote === null && ok.has(e.toolUseId)) continue;
      out.push({
        toolUseId: e.toolUseId,
        prNumber: e.prNumber,
        repo: e.repo,
        quote: e.quote,
        bgQuote,
        flags: flags.get(e.toolUseId) ?? null,
        markersVersion: e.markersVersion,
      });
    }
    return out;
  }
  pendingBranchRenames(sessionId: string): PendingRenameRow[] {
    const ok = new Set<string>();
    for (const e of this.map.values()) if (e.kind === "branch-rename-ok") ok.add(e.toolUseId);
    const out: PendingRenameRow[] = [];
    for (const e of this.map.values()) {
      if (e.kind === "branch-rename" && e.sessionId === sessionId && e.toolUseId && !ok.has(e.toolUseId)) {
        out.push({ toolUseId: e.toolUseId, repo: e.repo, quote: e.quote });
      }
    }
    return out;
  }
}

/**
 * In-memory review-run backend (default): handback-over-text, then
 * latest-timestamp-wins per agent id (`reviewRunSupersedes`, v16).
 *
 * FIELD FOR FIELD with `SqliteStore.upsertReviewRun`, including the comparison:
 * `>` and not `>=`, so re-offering the same entry (every rescan from 0 does) is
 * a no-op rather than a rewrite, and a tie resolves to the first observation on
 * both sides. The launch facts (`parentAgentId`, `isFork`) fill a missing value
 * from either record, as the SQLite sink's fill statement does. The record is
 * otherwise replaced WHOLE — unlike the link and agent-type
 * stores' per-field merges — because every field comes from the same prose
 * entry and a later verdict supersedes an earlier one as a unit.
 */
class MapReviewRunStore implements ReviewRunStore {
  constructor(private readonly map: Map<string, ReviewRun>) {}
  agentsAwaitingMeta(): Set<string> {
    return new Set([...this.map.values()].filter((r) => r.isFork == null).map((r) => r.agentId));
  }
  fillReviewRunMeta(agentId: string, meta: SubagentMeta) {
    const run = this.map.get(agentId);
    if (!run) return;
    this.map.set(agentId, {
      ...run,
      parentAgentId: run.parentAgentId ?? meta.parentAgentId,
      ...(run.isFork != null || meta.isFork !== null ? { isFork: run.isFork ?? meta.isFork ?? undefined } : {}),
    });
  }
  upsertReviewRun(run: ReviewRun) {
    const existing = this.map.get(run.agentId);
    // The launch facts fill a gap either way, as the SQLite sink's do.
    const meta = (base: ReviewRun, other: ReviewRun | undefined): ReviewRun => ({
      ...base,
      parentAgentId: base.parentAgentId ?? other?.parentAgentId ?? null,
      ...(base.isFork !== undefined || other?.isFork !== undefined ? { isFork: base.isFork ?? other?.isFork } : {}),
    });
    if (!existing || reviewRunSupersedes(existing, run)) this.map.set(run.agentId, meta(run, existing));
    else this.map.set(run.agentId, meta(existing, run));
  }
  replaceReviewRun(agentId: string, run: ReviewRun | null) {
    const existing = this.map.get(agentId);
    if (!run) this.map.delete(agentId);
    else
      this.map.set(agentId, {
        ...run,
        parentAgentId: run.parentAgentId ?? existing?.parentAgentId ?? null,
        ...(run.isFork !== undefined || existing?.isFork !== undefined ? { isFork: run.isFork ?? existing?.isFork } : {}),
      });
  }
}

export class UsageScanner {
  /**
   * dedupKey -> row for the default in-memory backend. When a `rows` store is
   * injected (e.g. SQLite), rows go there and this Map stays empty.
   */
  readonly rows = new Map<string, UsageRow>();
  /** toolUseId -> merged agent link for the default in-memory backend. */
  readonly agentLinks = new Map<string, AgentLink>();
  /** agentId -> self-declared type + finish instant, for the in-memory backend. */
  readonly agentTypes = new Map<string, AgentTypeRecord>();
  /** Composite-keyed message tags for the default in-memory backend. */
  readonly messageTags = new Map<string, MessageTag>();
  /** sessionId -> harvested title for the default in-memory backend. */
  readonly sessionMeta = new Map<string, SessionMeta>();
  /** `<uuid> <kind>` -> searchable text for the default in-memory backend. */
  readonly messageText = new Map<string, MessageTextRecord>();
  /** In-memory `session_files`, keyed (sessionId, path, op) — see `MapSessionFileStore`. */
  readonly sessionFiles = new Map<string, SessionFileRow>();
  /** In-memory `session_jira`, keyed (sessionId, key). */
  readonly sessionJira = new Map<string, SessionJiraRow>();
  /** `<uuid> <kind> <toolUseId> <seq>` -> pipeline marker event, in-memory. */
  readonly pipelineEvents = new Map<string, PipelineEvent>();
  /** agentId -> reviewer verdict for the default in-memory backend. */
  readonly reviewRuns = new Map<string, ReviewRun>();
  /**
   * file -> cursor for the default in-memory backend. Public like its eight
   * siblings so the differential test can compare this sink too: a scan's
   * cursors are the one output that message-id dedup MASKS — drop the `cursors`
   * sink from `makeScanner` and every row/link/tag still lands, because the
   * re-read is idempotent. Only reading the cursors back catches it.
   */
  readonly cursors = new Map<string, FileCursor>();
  /**
   * Wall-clock ms this scanner spent in the remote cwd PRE-PASS, summed over
   * every root — `collectStartCwds` in `scan` below AND the `remoteProjectRoot`
   * that consumes its result, which the timer wraps together because the two are
   * one step: the set is built to be turned straight into the predicate.
   *
   * Public because the serve tick exports it (`claudeusage_tick_stage_seconds`,
   * `stage="prepass"`): a scanner is rebuilt every tick (`makeScanner(store)`),
   * so the only way this number leaves the object is for someone to read it
   * before dropping it. `runIngest` does, and hands it to its caller through
   * `IngestSources.onPrepassMs` — NOT on `IngestCounts`, which is the rows a
   * pass wrote.
   *
   * FRACTIONAL MILLISECONDS, from `performance.now()` rather than `Date.now()`,
   * so that "0 means the pre-pass was not reached" is true rather than nearly
   * true: at whole-ms resolution a root of about twenty directories that DID run
   * reads 0 as often as not (a 40-directory root reads 1), and a reading that
   * can be either of two things is not a reading. It stays 0 on a tick where no
   * remote root moved, which is the common case — the pre-pass sits behind the
   * `needsRead` gate below.
   */
  prepassMs = 0;
  private readonly cursorStore: CursorStore;
  private readonly rowStore: RowStore;
  private readonly linkStore: AgentLinkStore;
  private readonly agentTypeStore: AgentTypeStore;
  private readonly tagStore: TagStore;
  private readonly sessionMetaStore: SessionMetaStore;
  private readonly textStore: TextStore;
  private readonly sessionFileStore: SessionFileStore;
  private readonly pipelineEventStore: PipelineEventStore;
  private readonly reviewRunStore: ReviewRunStore;
  private readonly isProjectRoot: IsProjectRoot;
  private readonly primeStartCwds: boolean;
  private readonly warn: (line: string) => void;

  constructor(opts: ScannerOptions = {}) {
    this.isProjectRoot = opts.isProjectRoot ?? gitProjectRoot;
    this.primeStartCwds = opts.primeStartCwds ?? false;
    this.cursorStore = opts.cursors ?? new MapCursorStore(this.cursors);
    this.rowStore = opts.rows ?? new MapRowStore(this.rows);
    this.linkStore = opts.links ?? new MapLinkStore(this.agentLinks);
    this.agentTypeStore =
      opts.agentTypes ?? new MapAgentTypeStore(this.agentTypes);
    this.tagStore = opts.tags ?? new MapTagStore(this.messageTags);
    this.sessionMetaStore =
      opts.sessionMeta ?? new MapSessionMetaStore(this.sessionMeta);
    this.textStore = opts.text ?? new MapTextStore(this.messageText);
    this.sessionFileStore =
      opts.sessionFiles ?? new MapSessionFileStore(this.sessionFiles, this.sessionJira);
    this.pipelineEventStore =
      opts.pipelineEvents ?? new MapPipelineEventStore(this.pipelineEvents);
    this.reviewRunStore = opts.reviewRuns ?? new MapReviewRunStore(this.reviewRuns);
    this.warn = opts.warn ?? ((line: string) => console.warn(line));
  }

  /**
   * Recursively scan every `*.jsonl` under each root. Roots may be bare
   * directory strings (default host + `.git` detection, the single-host path)
   * or `RootConfig`s that pin a per-root host label and, for rsync'd remote
   * trees, switch project-root detection to the data-derived heuristic.
   */
  scan(roots: Array<string | RootConfig>): void {
    const ledgerKeys = this.pipelineEventStore.knownRepoKeys?.() ?? [];
    // Runs still waiting for their meta file (v26) — see `refillReviewRunMeta`.
    const awaitingMeta = this.reviewRunStore.agentsAwaitingMeta?.() ?? new Set<string>();
    const cwdsOf = memoizedStartCwds();
    for (const r of roots) {
      const cfg: RootConfig = typeof r === "string" ? { dir: r } : r;
      const files = [...walkJsonl(cfg.dir)];
      this.refillReviewRunMeta(files, awaitingMeta);
      let isProjectRoot = this.isProjectRoot;
      if (cfg.remote) {
        // COLD the cwd pre-pass reads every file in the tree (~10 s on the
        // macpro mirror); WARM it only walks and stats them (~0.1 s) and
        // re-reads the handful rsync touched. So the cursor gate skips it —
        // and the root entirely, since no file can yield rows — when every
        // cursor is current.
        //
        // OPT-IN priming lifts the gate for the cold read, and only the serve
        // tick asks for it (`IngestSources.primeStartCwds`). The cold read has
        // to land on SOME tick of a long-lived process, and `phase="boot"` is
        // the one already understood to be slow; leaving it behind the gate
        // would defer it onto whichever later tick the mirror first moves on,
        // which is a `phase="steady"` tick and censors that scrape (the very
        // thing this PR claims to have stopped). A one-shot `ingest`/`sync` has
        // no later tick to spend the primed memo on, so it keeps the pre-fix
        // behaviour and stays gated — see `ScannerOptions.primeStartCwds`.
        //
        // Per ROOT, not per process: two remote roots are two mirrors, and the
        // second one's first pass is as cold as the first one's.
        const cold = this.primeStartCwds && !primedRoots.has(cfg.dir);
        if (!cold && !files.some((f) => this.needsRead(f))) continue;
        const prepassStart = performance.now();
        // The walk is ~90-120 ms of the warm pre-pass, more than its stat pass:
        // hand it the list `scan` already materialised instead of walking twice.
        isProjectRoot = remoteProjectRoot(hostStartCwds(cfg, roots, (dir) => cwdsOf(dir, dir === cfg.dir ? files : undefined)));
        this.prepassMs += performance.now() - prepassStart;
      }
      const isKnownRepo = knownRepoTest(cfg, isProjectRoot, ledgerKeys);
      for (const file of files) {
        this.scanFile(file, cfg.dir, isProjectRoot, cfg.host, isKnownRepo, cfg.repoKeyOf, cfg.account);
      }
    }
  }

  /**
   * `is_fork` REFILLS WHEN THE META FILE ARRIVES, whatever the verdict order
   * (v26, ruling C1 on #245). A fork's `agent-<id>.meta.json` can be born after
   * the transcript's last verdict — measured, one 192.3 s late — and then the
   * transcript never changes again, so the read that would fill the row never
   * comes. Before the cursor gate, then: every stored run whose `isFork` is
   * unknown re-reads its meta file on each scan until one is there. The set is
   * the NULL rows only (0 in the corpus at rest), not every subagent file.
   */
  private refillReviewRunMeta(files: string[], awaiting: Set<string>): void {
    if (!awaiting.size || !this.reviewRunStore.fillReviewRunMeta) return;
    for (const file of files) {
      const id = agentIdFromPath(file);
      if (!id || !awaiting.has(id)) continue;
      const meta = subagentMeta(file);
      if (meta.isFork === null) continue;
      this.reviewRunStore.fillReviewRunMeta(id, meta);
      awaiting.delete(id);
    }
  }

  /** Whether a file has bytes the cursor hasn't persisted yet. */
  private needsRead(file: string): boolean {
    let st;
    try {
      st = statSync(file);
    } catch {
      return false;
    }
    const prev = this.cursorStore.get(file);
    return !prev || st.size !== prev.size || st.mtimeMs !== prev.mtimeMs;
  }

  /** Number of billable rows collected so far (post-dedup). */
  get rowCount(): number {
    return this.rowStore.count();
  }

  private scanFile(
    file: string,
    root: string,
    isProjectRoot: IsProjectRoot,
    host: string | undefined,
    isKnownRepo?: (path: string) => boolean,
    repoKeyOf?: (repo: string) => string,
    account?: ClaudeAccount,
  ): void {
    let st;
    try {
      st = statSync(file);
    } catch {
      return; // vanished between walk and stat
    }
    const size = st.size;
    const mtimeMs = st.mtimeMs;

    const prev = this.cursorStore.get(file);
    let start = 0;
    if (prev) {
      if (size < prev.offset || mtimeMs < prev.mtimeMs) {
        start = 0; // shrank or replaced -> full rescan
      } else if (size === prev.size && mtimeMs === prev.mtimeMs) {
        return; // unchanged -> nothing to do
      } else {
        start = prev.offset; // appended -> read the new tail
      }
    }

    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      return;
    }

    const fallbackProject = projectDirName(file, root);
    const ctx = {
      sourceFile: file,
      isProjectRoot,
      isKnownRepo,
      ...(repoKeyOf ? { repoKeyOf } : {}),
      fallbackProject,
      host,
    };

    // Persist the offset only up to the last complete line (last newline), but
    // still process a trailing newline-less final line for counting now.
    let lastNewline = -1;
    for (let i = buf.length - 1; i >= start; i--) {
      if (buf[i] === NEWLINE) {
        lastNewline = i;
        break;
      }
    }
    const persistOffset = lastNewline >= start ? lastNewline + 1 : start;

    // Whether this file's prose may enter the SEARCH corpus at all. Subagent
    // transcripts are excluded WHOLESALE here, at file level, before a single
    // line is looked at — see `isSubagentTranscript` for the two rules and the
    // corpus counts that make both necessary. Every other sink still reads the
    // file: a subagent's usage rows, links and types are exactly as billable and
    // as interesting as anyone's, it is only its CHATTER that must not surface
    // when the user searches their own prompts.
    const subagentFile = isSubagentTranscript(file);
    const searchable = !subagentFile;

    // Was this subagent LAUNCHED as a reviewer? Read from the transcript's own
    // first line — the launch prompt verbatim — and not from the increment being
    // scanned, because a resumed read never sees it again. See
    // `isReviewerTranscriptHead`; the whole file is already in `buf`, so this
    // costs one JSON.parse of one line per changed subagent transcript.
    // The meta file is read once, first (v35): who launched the subagent,
    // when that was another subagent (v22) — the forked `/code-review` its
    // finders belong to; whether it is a fork (fix round 1); and its agent
    // type, which the head is read under. See `ReviewRun.parentAgentId`,
    // `ReviewRun.isFork` and `SubagentMeta.agentType`.
    const agentMeta = subagentFile ? subagentMeta(file) : NO_SUBAGENT_META;
    const head = subagentFile ? headLineOf(buf) : "";
    const launchedAsReviewer = subagentFile && isReviewerTranscriptHead(head, agentMeta.agentType ?? null);
    // ...and what the subagent DID (v16, fix round 1): its tool calls, and how
    // many ran code — the `empirical` bit. Over the WHOLE file for the same
    // reason, and only once a verdict needs it: a resumed read that lands on the
    // report never sees the Bash calls that came before it.
    //
    // Its review row is a fact about the WHOLE file (v29 fix round 1): which
    // entries end a turn, and which report carries the closing line. So an
    // increment with an entry that may change it (`mayChangeReviewRow`, fix
    // round 2) re-reads the file after the loop and replaces the
    // row with `reviewRunFromTranscript`'s — the backfill's answer for the
    // same bytes, including none.
    let reviewAgent: string | null = null;

    // The pipeline extractors split on the SAME file-level line, in opposite
    // directions. Marker events are a MAIN-transcript fact — the session that
    // merged, stated a gate, launched a reviewer — while a reviewer's verdict
    // exists only inside the subagent's own transcript, which no other sink here
    // reads for its prose. So one predicate feeds both, negated for one of them.
    //
    // `pipeline` is per-READ state, not per-file-forever: see `PipelineScanState`
    // for what it holds (the ids of merge commands seen earlier in this read,
    // which is the only way their tool_result half can be recognised) and for
    // the bound that carries — a whole-file read never loses a pairing, an
    // increment that lands between the command and its result does.
    //
    // ...EXCEPT ACROSS INCREMENTS, since v15: an append-resume read of a main
    // transcript starts from the session's stored merge commands that are
    // still waiting for a result, so the result half pairs in whichever
    // increment it lands. A main transcript is named after its session.
    //
    // ...AND THE REPO HINTS (v19): a composition in this increment may name its
    // repo only through a Skill call or a `gh pr view` an EARLIER increment
    // carried, so the head of the file is handed over lazily — read at most
    // once, by the first composition or merge that weighs a hint (a merge
    // since v38: the repo gh named for its PR).
    const pipeline = newPipelineScanState(
      start > 0 && !subagentFile
        ? (this.pipelineEventStore.pendingMergeCommands?.(basename(file, ".jsonl")) ?? [])
        : [],
      start > 0 && !subagentFile ? () => buf.subarray(0, start).toString("utf8") : undefined,
      start > 0 && !subagentFile
        ? (this.pipelineEventStore.pendingBranchRenames?.(basename(file, ".jsonl")) ?? [])
        : [],
    );

    // The structured file-touch and Jira-key rows for THIS read, folded here and
    // flushed once below. Per-read rather than per-entry because that is the
    // unit the sink's `n`/`refs` columns are defined in — see
    // `SessionFileAggregate` and `SqliteStore.upsertSessionFile`.
    //
    // NOT gated on `searchable`, unlike the text sink one block down, and that
    // inversion is the whole point of the table: a subagent transcript is
    // exactly where an implementer's file writes live, and the search corpus
    // excludes those files wholesale. See `src/session-files.ts`.
    const touched = new SessionFileAggregate();

    // Skill spans open at the resume point. A rescan-from-0 starts empty; an
    // append-resume restores the set saved with the cursor, so a turn that
    // spans several incremental scans keeps tagging. Insertion order is kept
    // (a JS Set) so "the innermost open skill" is simply the last one.
    const openSkills = new Set<string>(start > 0 ? (prev?.openSkills ?? []) : []);

    // Sessions whose title we've already harvested this file — first prose line
    // per session wins, so once seen we stop probing every subsequent line.
    const seenSessions = new Set<string>();
    // The last `/rename` name per session in this read, written once after the
    // loop: the CLI repeats the line every turn.
    const customTitles = new Map<string, string>();

    // Agents whose self-declared type we've already forwarded from this read.
    // `attributionAgent` repeats on EVERY assistant line, so without this a
    // 200-line agent transcript means 200 identical writes to the sink; one per
    // agent per read is the whole cost. (Across reads the sink's own
    // insert-if-absent is what keeps it idempotent.)
    const seenAgentTypes = new Set<string>();

    const text = buf.subarray(start).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line) continue;
      // Parse the JSON once and feed every extractor: the usage row, the
      // agent-link halves, skill-span boundaries, and MCP calls.
      const entry = parseEntry(line);
      if (!entry) continue;

      // A real user turn closes all open spans; the same entry may then open
      // new ones (a typed slash command is both boundary and invocation).
      if (isUserTurnBoundary(entry)) openSkills.clear();
      for (const skill of skillInvocationsFromEntry(entry)) openSkills.add(skill);

      const custom = customTitleFromEntry(entry);
      if (custom) customTitles.set(custom.sessionId, custom.customTitle);

      // Harvest the session title from the first prompt (typed or peer) we see
      // for a session in this file. The store only fills a NULL title, keeping
      // the earliest across scans, so an append-resume that never re-reads the
      // head is fine.
      const title = firstUserTextFromEntry(entry);
      if (title) {
        const e = entry as { sessionId?: unknown; timestamp?: unknown };
        const sid = typeof e.sessionId === "string" ? e.sessionId : null;
        if (sid && !seenSessions.has(sid)) {
          this.sessionMetaStore.upsertSessionMeta({
            sessionId: sid,
            title,
            createdAt: typeof e.timestamp === "string" ? e.timestamp : "",
          });
          seenSessions.add(sid);
        }
      }

      // The searchable text this entry carries (typed prompt, model prose, the
      // paths and commands its tool calls named). Independent of `row` like the
      // extractors above: most searchable entries carry no usage at all, and a
      // billable one routinely carries no prose.
      if (searchable) {
        for (const rec of messageTextsFromEntry(entry, ctx)) {
          this.textStore.upsertText(rec);
        }
      }

      // ...and the STRUCTURED half of the same facts, from every file.
      for (const touch of sessionFilesFromEntry(entry, ctx)) touched.addFile(touch);
      for (const ref of jiraKeysFromEntry(entry)) touched.addJira(ref);

      // The two pipeline sinks. Both are cheap to reach and expensive to enter:
      // the extractors gate on entry type and block type before any phrase regex
      // touches content that can be megabytes (see `MAX_MARKER_TEXT_LEN`).
      if (subagentFile) {
        if (!reviewAgent && mayChangeReviewRow(entry, launchedAsReviewer)) {
          const id = (entry as { agentId?: unknown }).agentId;
          reviewAgent = typeof id === "string" && id ? id : agentIdFromPath(file);
        }
      } else {
        for (const event of pipelineEventsFromEntry(entry, ctx, pipeline)) {
          this.pipelineEventStore.upsertPipelineEvent(event);
        }
      }

      // The subagent's own claim about its type — available from its FIRST
      // assistant line, long before the parent writes the result half that
      // `agentLinksFromEntry` needs. Extracted independently of `row` because
      // the two answer different questions and a type is worth having even for
      // a line the usage parser rejects.
      const declared = agentTypeFromEntry(entry, file);
      if (declared && !seenAgentTypes.has(declared.agentId)) {
        this.agentTypeStore.upsertAgentType(declared);
        seenAgentTypes.add(declared.agentId);
      }
      // ...and, from the PARENT side, the instant an agent returned. Not
      // deduped: at most a handful per file, each a no-op write after the first.
      const done = agentCompletionFromEntry(entry);
      if (done) this.agentTypeStore.upsertAgentType(done);

      const row = rowFromEntry(entry, ctx);
      // Dedup policy (latest-occurrence-by-timestamp wins) lives in the row
      // store's upsert so it is applied uniformly by both the in-memory and
      // SQLite backends — see RowStore.
      if (row) {
        if (account) row.account = account;
        this.rowStore.upsert(row);
        const tag = (kind: MessageTag["kind"], name: string) =>
          this.tagStore.upsertTag({
            messageId: row.messageId,
            requestId: row.requestId,
            kind,
            name,
          });
        for (const skill of openSkills) tag("skill", skill);
        for (const server of mcpServersFromEntry(entry)) tag("mcp", server);
      }

      const innermostSkill = [...openSkills].at(-1);
      for (const link of agentLinksFromEntry(entry)) {
        // Launch halves inherit the innermost open skill, so a skill's
        // subagents count toward it (result halves carry no skill).
        this.linkStore.upsertLink(
          link.agentType && innermostSkill ? { ...link, skill: innermostSkill } : link,
        );
      }
    }

    for (const [sid, name] of customTitles) this.sessionMetaStore.upsertCustomTitle?.(sid, name);

    // The review row, over the whole file (see `reviewAgent` above).
    if (reviewAgent) {
      const entries: unknown[] = [];
      for (const line of buf.toString("utf8").split("\n")) {
        const entry = line ? parseEntry(line) : null;
        if (entry) entries.push(entry);
      }
      const run = reviewRunFromTranscript(entries, ctx, file, launchedAsReviewer, agentMeta);
      this.reviewRunStore.replaceReviewRun(run?.agentId ?? reviewAgent, run);
    }

    // BEFORE the cursor, like every other sink's write in this loop: a crash
    // between the two must leave the cursor behind the data, never ahead of it.
    //
    // ...AND CAUGHT, which the other sinks' writes are not, and which is the
    // identical policy `ingestOpencode` states for the identical rows: the usage
    // half is what the dashboard's numbers are made of and it has succeeded by
    // here, while these two tables are a derived index with a backfill script
    // behind them. Letting a throw here skip the cursor write would re-read the
    // same file on every tick for the rest of the process's life, which turns
    // one file's missing provenance into an ingest that never catches up.
    try {
      for (const row of touched.fileRows()) this.sessionFileStore.upsertSessionFile(row);
      for (const row of touched.jiraRows()) this.sessionFileStore.upsertSessionJira(row);
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)) || "unknown error";
      this.warn(`[scan] session provenance not written for ${file}: ${reason}`);
    }

    this.cursorStore.set(file, {
      offset: persistOffset,
      size,
      mtimeMs,
      openSkills: openSkills.size ? [...openSkills] : undefined,
    });
  }
}

/**
 * A backend that can absorb EVERY kind of thing an ingest produces — what
 * `SqliteStore` is. Spelled as an intersection of the individual sink
 * interfaces rather than as one nominal type so ANY object satisfying all nine
 * methods qualifies structurally — no `implements IngestStore` declaration, and
 * no coupling of the store to this module.
 *
 * The intersection itself demands all nine: what lets a test double back a
 * SINGLE sink is `ScannerOptions`' optional fields, which take the sinks one by
 * one and default the rest to the `Map*Store`s.
 */
export type IngestStore = CursorStore &
  RowStore &
  AgentLinkStore &
  AgentTypeStore &
  TagStore &
  SessionMetaStore &
  TextStore &
  SessionFileStore &
  PipelineEventStore &
  ReviewRunStore;

/**
 * The one way production code builds a scanner: every sink wired to `store`.
 *
 * Before this existed the four production call sites each hand-wrote the option
 * object, and two of them — the `ingest` and `sync` CLI paths in main.ts —
 * omitted `sessionMeta`. Omitting a sink does not fail, it FALLS BACK to the
 * in-memory default: whichever path reached a transcript first harvested its
 * title into a Map that was discarded at process exit, while persisting the
 * cursor that stops the next scan from ever re-reading those bytes. The title
 * was lost for good.
 *
 * The `Required<…>` annotation on the literal below is the guard against a
 * repeat: add a sink to `ScannerOptions` and this stops compiling until it is
 * wired here too. The two BEHAVIOUR options are omitted from it by name —
 * `isProjectRoot` and `primeStartCwds` are not sinks, and their defaults are
 * the whole point of them being optional.
 *
 * `UsageScanner`'s own optional-opts constructor is deliberately left alone —
 * its `Map*Store` defaults are the reference implementation that
 * test/ingest-differential.test.ts checks the SQLite sinks against.
 *
 * @param primeStartCwds see `ScannerOptions.primeStartCwds` — serve passes
 *   true, the one-shot CLI verbs leave it off.
 */
export function makeScanner(
  store: IngestStore,
  isProjectRoot?: IsProjectRoot,
  primeStartCwds?: boolean,
  /** Sink or channel overrides, for a test that needs ONE of them to misbehave. */
  overrides?: Partial<ScannerOptions>,
): UsageScanner {
  const sinks: Required<
    Omit<ScannerOptions, "isProjectRoot" | "primeStartCwds" | "warn">
  > = {
    cursors: store,
    rows: store,
    links: store,
    agentTypes: store,
    tags: store,
    sessionMeta: store,
    text: store,
    sessionFiles: store,
    pipelineEvents: store,
    reviewRuns: store,
  };
  // `isProjectRoot: undefined` is what the constructor's `?? gitProjectRoot`
  // already expects, so the default needs no branch here; `primeStartCwds:
  // undefined` reads the same way against its `?? false`.
  return new UsageScanner({ ...sinks, isProjectRoot, primeStartCwds, ...overrides });
}

/**
 * Yield every `*.jsonl` path under `dir`, recursively.
 *
 * The entry predicate is built ONCE, here, and threaded down the recursion
 * rather than rebuilt per level: it refuses a symlink that resolves OUTSIDE the
 * tree the walk started at — an rsync'd mirror carries the other machine's
 * links verbatim, and one resolving here would file that machine's rows under
 * this root's host — and building it is what resolves the root's realpath, so
 * one build per walk is also one `realpath` per walk. See `walk.ts`.
 */
export function* walkJsonl(dir: string): Generator<string> {
  yield* walkFrom(dir, jsonlEntryTest(dir));
}

function* walkFrom(
  dir: string,
  isEntry: (entry: Dirent, fullPath: string) => boolean,
): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      yield* walkFrom(full, isEntry);
    } else if (isEntry(entry, full)) {
      yield full;
    }
  }
}

/**
 * `firstCwd` results, keyed on the file's identity AND version:
 * path -> (size, mtimeMs, cwd), the cwd already worktree-STRIPPED so a hit is
 * the same value a miss produces (and so a warm pass skips 30k `stripWorktree`
 * calls as well as 30k reads). Module level, NOT a scanner field, because
 * `runIngest` builds a fresh `makeScanner(store)` every tick — a scanner-held
 * memo would start empty on every tick and never hit.
 *
 * Small, and unbounded: one entry per distinct path the PROCESS has ever seen,
 * ~359 B of it — 10.4 MB at the mirror's 30,286 files (2026-09-05). Method:
 * walk the real tree, `Bun.gc(true)`, take the baseline RSS with the path list
 * still alive, build the map from those paths, drop the list, gc again — so the
 * walk's own residue sits in the BASELINE rather than in the reading. 10.36,
 * 10.38 and 10.41 MB over three runs, against a control that built no map and
 * moved 0.00-0.02 MB. An earlier reading of 12.7 MB / ~420 B took its baseline
 * before the walk and so charged the memo for walk residue its control was
 * separately holding.
 *
 * Most of that is the key string, which the memo is the only holder of once a
 * tick's `files` list goes out of scope — which is why the control arm matters:
 * measure only the map arm and the strings are already in the baseline, giving
 * ~230 B. A whole-pass RSS differential measures neither: that one is allocator
 * noise of ±200 MB.
 *
 * It is NOT bounded by the transcript count, because the mirror is
 * `rsync --delete`d: a file deleted upstream is simply never walked again and
 * its entry survives until the process restarts. Only a file that vanishes
 * BETWEEN the walk and the stat is evicted.
 *
 * STALENESS, accepted: a rewrite that preserves byte length within one
 * `mtimeMs` reads as unchanged and keeps the memoised cwd — across restarts
 * too, since the sidecar carries the entry until the file changes or the
 * derivation key does. The cursor path
 * already accepts exactly this (`needsRead`/`scanFile` compare the same pair).
 * On the only tree this actually runs over the window is a whole SECOND, not a
 * millisecond: rsync stamps whole-second mtimes on the mirror. `size` still
 * discriminates, and transcripts grow rather than being rewritten in place.
 */
const startCwdMemo = new Map<
  string,
  { size: number; mtimeMs: number; cwd: string | undefined }
>();

/**
 * Remote roots `collectStartCwds` has completed a pass over in this process.
 * `scan` reads it to tell a COLD pre-pass (which lifts the cursor gate when the
 * scanner was built with `primeStartCwds` — see the comment there) from a warm
 * one. Keyed on the ROOT, not a process-wide flag: two `remote: true` roots are
 * two mirrors, and priming one says nothing about the other.
 */
const primedRoots = new Set<string>();

/**
 * Forget every memoised `firstCwd`, and that any root was primed. For tests,
 * which need a cold memo to observe the read that a warm one skips; the serve
 * process never calls it.
 */
export function resetStartCwdMemo(): void {
  startCwdMemo.clear();
  primedRoots.clear();
  lastPassByRoot.clear();
  memoChangedSinceSave = false;
  savedPaths = null;
}

/**
 * Per remote root, the files its LATEST `collectStartCwds` pass walked and kept
 * in the memo — or, for a root with no pass in this process yet, the files the
 * sidecar listed for it. This is what the sidecar persists, so an entry for a
 * file `rsync --delete` removed drops out at the next write, where the memo
 * itself keeps it until the process restarts.
 *
 * Every pass walks the WHOLE root (`scan` hands in `walkJsonl(cfg.dir)`, the
 * backfill walks it itself), so "the latest pass" is the root's complete file
 * set. Per ROOT, not process-wide: a pass over one mirror says nothing about
 * another's files, and pruning to the union of the latest pass would drop them.
 */
const lastPassByRoot = new Map<string, string[]>();
/** A pass stored a new or changed entry WITH a cwd, or the load dropped a root, since the last load/save. */
let memoChangedSinceSave = false;
/** The paths the sidecar held when last loaded or written; null = never. */
let savedPaths: Set<string> | null = null;

/** On-disk shape of the prepass memo sidecar. Paths are relative to their root. */
interface StartCwdMemoFile {
  v: 1;
  /** `startCwdDerivationKey()` of the code that derived these cwds. */
  derivation: string;
  roots: Record<string, Array<[string, number, number, string]>>;
}

/**
 * The code the persisted cwds came from, as text: everything between a
 * transcript's bytes and the memoised value — `firstCwd` (and the
 * `isApiRequestLine` skip it applies), `stripWorktree`, and `collectStartCwds`,
 * which composes them. A sidecar entry is a hit on (size, mtimeMs) alone, so
 * without this a change to any of them would never reach an unchanged mirror
 * file; before the sidecar, every restart re-derived it.
 *
 * Bun's `Function.prototype.toString` returns the TRANSPILED body, so a
 * comment-only edit keeps the key and a Bun upgrade that reformats output costs
 * one cold pass.
 */
export function startCwdDerivationSource(): string {
  return [
    String(firstCwd),
    API_REQUEST_LINE_PREFIX,
    String(isApiRequestLine),
    stripWorktreeSource(),
    String(collectStartCwds),
  ].join("\n");
}

let derivationKey: string | null = null;
/** sha256 (first 16 hex) of `startCwdDerivationSource()`; a mismatch retires the sidecar. */
export function startCwdDerivationKey(): string {
  derivationKey ??= createHash("sha256").update(startCwdDerivationSource()).digest("hex").slice(0, 16);
  return derivationKey;
}

/**
 * Seed the in-memory `firstCwd` memo from the sidecar at `path` (the BOOT
 * MEMO): the cold pre-pass is ~23 s over 47k mirror files, the warm one a stat
 * per file. Entries are trusted only as far as the in-memory ones are — the
 * pass still compares exact size and `mtimeMs` and re-reads on any mismatch.
 *
 * A missing, truncated or malformed file seeds nothing and the boot pass is
 * the full cold read it always was; a malformed ENTRY in an otherwise valid file
 * is skipped alone. Never throws. Does NOT mark any root primed: the boot tick
 * still runs the (now warm) pass, which is what re-validates every entry.
 */
export function loadStartCwdMemo(
  path: string,
  opts: { roots?: Iterable<string> } = {},
): { ok: true; entries: number } | { ok: false; reason: string } {
  const configured = opts.roots === undefined ? null : new Set(opts.roots);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "no sidecar" : (e as Error).message };
  }
  const file = parsed as Partial<StartCwdMemoFile> | null;
  if (
    !file || file.v !== 1 ||
    typeof file.roots !== "object" || file.roots === null || Array.isArray(file.roots) ||
    !Object.values(file.roots).every(Array.isArray)
  ) {
    return { ok: false, reason: "unrecognised sidecar shape" };
  }
  if (file.derivation !== startCwdDerivationKey()) {
    return { ok: false, reason: "derived by different code" };
  }
  const seen = new Set<string>();
  // A root no longer configured is not loaded, and the next write drops it.
  let dropped = false;
  for (const [root, rows] of Object.entries(file.roots)) {
    if (configured && !configured.has(root)) {
      dropped = true;
      continue;
    }
    const paths: string[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 4) continue;
      const [rel, size, mtimeMs, cwd] = row as unknown[];
      if (
        typeof rel !== "string" || !rel ||
        typeof size !== "number" || !Number.isFinite(size) ||
        typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) ||
        typeof cwd !== "string" || !cwd
      ) continue;
      const full = rel.startsWith("/") ? rel : `${root}/${rel}`;
      // The process's own entry, if any, is fresher than the file's.
      if (!startCwdMemo.has(full)) startCwdMemo.set(full, { size, mtimeMs, cwd });
      paths.push(full);
      seen.add(full);
    }
    if (!lastPassByRoot.has(root)) lastPassByRoot.set(root, paths);
  }
  savedPaths = seen;
  memoChangedSinceSave = dropped;
  return { ok: true, entries: seen.size };
}

/**
 * Write the memo's persistable entries to `path` by tmp-and-rename: for each
 * root, the files its latest pass walked (see `lastPassByRoot`), and of those
 * only the ones with a cwd — a cwd-less entry is a cheap miss and 325 of 47,448
 * mirror files would otherwise be dead weight. With `roots`, only those roots
 * are written (serve passes its configured remotes, so a removed or re-spelled
 * root does not ride along forever). Returns null, writing nothing, when no
 * pass has run or nothing changed since the last load or write. Throws on an
 * I/O failure; the caller decides how loud that is.
 */
export function saveStartCwdMemo(
  path: string,
  opts: { roots?: Iterable<string> } = {},
): { entries: number; bytes: number } | null {
  if (lastPassByRoot.size === 0) return null;
  const configured = opts.roots === undefined ? null : new Set(opts.roots);
  const roots: StartCwdMemoFile["roots"] = {};
  const paths = new Set<string>();
  for (const [root, files] of lastPassByRoot) {
    if (configured && !configured.has(root)) continue;
    const rows: Array<[string, number, number, string]> = [];
    const prefix = `${root}/`;
    for (const f of files) {
      const m = startCwdMemo.get(f);
      if (!m || !m.cwd || paths.has(f)) continue; // load refuses "" too
      paths.add(f);
      rows.push([f.startsWith(prefix) ? f.slice(prefix.length) : f, m.size, m.mtimeMs, m.cwd]);
    }
    roots[root] = rows;
  }
  if (!memoChangedSinceSave && savedPaths && sameSet(paths, savedPaths)) return null;
  const body: StartCwdMemoFile = { v: 1, derivation: startCwdDerivationKey(), roots };
  writeJsonAtomic(path, body, 0);
  savedPaths = paths;
  memoChangedSinceSave = false;
  return { entries: paths.size, bytes: statSync(path).size };
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** Ten minutes between sidecar writes — a write is ~7.7 MB of JSON. */
export const START_CWD_MEMO_WRITE_INTERVAL_MS = 10 * 60_000;

/**
 * The serve process's handle on the sidecar: `afterTick` writes at most once per
 * `intervalMs` (the first pass's result at once, so a cold boot leaves a
 * sidecar behind even if the process is later killed), `atShutdown` writes
 * whatever changed. Neither throws; both report through `log`. A FAILED write
 * also starts the interval — an unwritable target would otherwise re-serialise
 * and fsync the whole memo on every tick. `roots` is the configured remote set:
 * only those are loaded and written.
 */
export function startCwdMemoSidecar(
  path: string,
  opts: { roots: Iterable<string>; intervalMs?: number; log?: (line: string) => void },
): { load(): void; afterTick(nowMs: number): void; atShutdown(): void } {
  const roots = [...opts.roots];
  const intervalMs = opts.intervalMs ?? START_CWD_MEMO_WRITE_INTERVAL_MS;
  const log = opts.log ?? ((line: string) => console.log(line));
  let lastWriteMs = -Infinity;
  const write = (why: string): void => {
    const started = performance.now();
    try {
      const r = saveStartCwdMemo(path, { roots });
      if (r) {
        log(
          `[prepass] memo sidecar written (${why}): ${r.entries} entries, ` +
            `${(r.bytes / 1e6).toFixed(1)} MB in ${Math.round(performance.now() - started)} ms`,
        );
      }
    } catch (e) {
      log(`[prepass] memo sidecar write failed (${why}): ${(e as Error).message}`);
    }
  };
  return {
    load() {
      const started = performance.now();
      const r = loadStartCwdMemo(path, { roots });
      const ms = Math.round(performance.now() - started);
      log(
        r.ok
          ? `[prepass] memo sidecar loaded: ${r.entries} entries in ${ms} ms`
          : `[prepass] memo sidecar not used (${r.reason}); boot pass reads cold`,
      );
    },
    afterTick(nowMs) {
      if (nowMs - lastWriteMs < intervalMs) return;
      lastWriteMs = nowMs;
      write("tick");
    },
    atShutdown() {
      write("shutdown");
    },
  };
}

/**
 * Pre-pass over a REMOTE tree: collect each transcript file's session START
 * `cwd` — the first entry that carries one, worktree-stripped — so
 * `remoteProjectRoot` can treat exactly those as project roots. Runs once per
 * remote root per scan, before the row-collecting pass.
 *
 * NOT cheap COLD: only the head of each file is read, but the cost is per FILE,
 * not per byte — about 0.3 ms of open/read/close each, which over the macpro
 * mirror's 30,286 files (walked 2026-09-05) is 9.6–13.5 s in-process under
 * quiet load (48–90 s when something else is hammering the disk) and was
 * 11.5–14.9 s (p95 12.9) on the live serve job, long enough to time out every
 * Prometheus scrape it overlapped. Hence the memo above.
 *
 * WARM, in the TWO-ARG form `scan` uses, it is 60–70 ms over that same mirror
 * (5 runs, 2026-09-05), and 0.068 s as `stage="prepass"` on a scratch serve
 * whose gate was re-opened by removing one mirror cursor. That is a stat per
 * file plus a real read for the handful rsync touched. Walking the tree costs
 * more than stat'ing it (~90-120 ms over six runs, 2026-09-06), which is why `scan` hands its
 * already-materialised `files` list in and the walk disappears from the warm
 * pre-pass entirely.
 *
 * WARM in the ONE-ARG form, which walks, it is 0.17–0.18 s — the shape only
 * `scripts/backfill-search.ts` uses, and the shape the 0.12–0.29 s range quoted
 * elsewhere in this PR was measured in.
 *
 * The stat pass is NEW work: the pre-pass never stat'd before, and `scanFile`'s
 * own stat later in the tick is a separate call, not one this reuses. Tens of
 * ms against the ~10 s it replaces.
 *
 * Exported for the standalone search backfill (scripts/backfill-search.ts),
 * which walks the same trees outside the scanner and must resolve remote
 * projects the SAME way or its rows would disagree with live ingest's about
 * which project a macpro session belongs to. That process is one-shot, so it
 * sees a cold memo and the same cost it always had, and it passes no `files`.
 *
 * @param files transcript paths to read, when the caller has already walked the
 *   tree. Defaults to walking `root`.
 */
export function collectStartCwds(
  root: string,
  files?: Iterable<string>,
): Set<string> {
  const cwds = new Set<string>();
  const walked: string[] = [];
  for (const file of files ?? walkJsonl(root)) {
    let st: Stats;
    try {
      st = statSync(file);
    } catch {
      startCwdMemo.delete(file); // vanished between walk and stat
      continue;
    }
    const memo = startCwdMemo.get(file);
    let cwd: string | undefined;
    if (memo && memo.size === st.size && memo.mtimeMs === st.mtimeMs) {
      cwd = memo.cwd;
    } else {
      const read = firstCwd(file);
      // Could not OPEN it — EACCES, EMFILE, EIO. That is a property of the
      // moment, not of (size, mtimeMs), and `chmod` moves neither of them, so
      // memoising the miss would pin "no cwd" for the life of the process and
      // no later tick would ever retry. Evict instead and re-read next tick.
      // "Opened it and found no cwd" IS memoised: that one is a property of
      // the bytes, and the bytes are what the key tracks.
      if (!read.ok) {
        startCwdMemo.delete(file);
        continue;
      }
      cwd = read.cwd === undefined ? undefined : stripWorktree(read.cwd);
      startCwdMemo.set(file, { size: st.size, mtimeMs: st.mtimeMs, cwd });
      // Only an entry with a cwd changes what the sidecar holds: a cwd-less
      // one (or an all-slash `""`) is never written, and a persisted path
      // turning cwd-less shows up as a changed path set at save.
      if (cwd) memoChangedSinceSave = true;
    }
    walked.push(file);
    // Tested on the STRIPPED value, where the pre-memo code tested the raw one
    // (`if (cwd) cwds.add(stripWorktree(cwd))`). Only all-slash cwds move (`//`,
    // `///`, …): truthy, but they strip to `""`. It used to add `""` as a
    // project root — matching nothing, since `normalizeProject` never asks
    // about the empty path, but sitting in the set regardless. It is now
    // dropped. Unreachable in practice: a `"cwd":"//` sweep over both live
    // trees (the 6.5 GB macpro mirror and the 1.9 GB local root, 2026-09-05)
    // matched no file. The change is a consequence of stripping before the
    // memo, kept because dropping is the right answer.
    if (cwd) cwds.add(cwd);
  }
  primedRoots.add(root);
  lastPassByRoot.set(root, walked);
  return cwds;
}

/** `collectStartCwds`, once per tree for the life of the returned function. */
export function memoizedStartCwds(): typeof collectStartCwds {
  const seen = new Map<string, Set<string>>();
  return (dir, files) => {
    const cwds = seen.get(dir) ?? collectStartCwds(dir, files);
    seen.set(dir, cwds);
    return cwds;
  };
}

/**
 * The start cwds of every remote tree from `root`'s machine. One machine has one
 * filesystem, so a directory must get the same project name in its personal and
 * its work tree, whichever of them holds the session that started there.
 */
export function hostStartCwds(
  root: RootConfig,
  roots: Iterable<string | RootConfig>,
  cwdsOf: (dir: string) => Set<string>,
): Set<string> {
  const out = new Set(cwdsOf(root.dir));
  for (const r of roots) {
    if (typeof r === "string" || !r.remote || r.host !== root.host || r.dir === root.dir) continue;
    for (const cwd of cwdsOf(r.dir)) out.add(cwd);
  }
  return out;
}

/**
 * `firstCwd`'s outcome. `ok: false` means the file could not be opened at all,
 * which `collectStartCwds` must NOT memoise; `ok: true` with `cwd: undefined`
 * means it was read and carries no cwd, which it must.
 */
type FirstCwdRead = { ok: true; cwd: string | undefined } | { ok: false };

/**
 * The first `cwd` recorded in a transcript file, reading the file in chunks
 * and stopping as soon as one complete line yields a cwd. `{ ok: true, cwd:
 * undefined }` for a file with no cwd at all (e.g. pure summary files);
 * `{ ok: false }` when it could not be opened, which the caller must not
 * memoise.
 */
function firstCwd(file: string): FirstCwdRead {
  const CHUNK = 64 * 1024;
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { ok: false };
  }
  try {
    const buf = Buffer.alloc(CHUNK);
    // A multi-byte character can straddle a chunk boundary, and decoding each
    // chunk on its own turns it into two U+FFFD — silently corrupting any cwd
    // with a non-ASCII character in it. The decoder holds the split bytes back
    // until the next chunk completes them.
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let pos = 0;
    while (true) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      pending += decoder.write(buf.subarray(0, n));
      const lines = pending.split("\n");
      pending = lines.pop()!; // last piece may be incomplete
      for (const line of lines) {
        if (!line || isApiRequestLine(line)) continue;
        let cwd: unknown;
        try {
          cwd = JSON.parse(line)?.cwd;
        } catch {
          continue;
        }
        if (typeof cwd === "string" && cwd) return { ok: true, cwd };
      }
    }
    // Trailing newline-less final line, plus whatever bytes the decoder is
    // still holding (a truncated character at EOF becomes U+FFFD here).
    pending += decoder.end();
    if (pending && !isApiRequestLine(pending)) {
      try {
        const cwd = JSON.parse(pending)?.cwd;
        if (typeof cwd === "string" && cwd) return { ok: true, cwd };
      } catch {
        // fall through
      }
    }
    return { ok: true, cwd: undefined };
  } finally {
    closeSync(fd);
  }
}

/**
 * The dash-encoded top-level project directory name for a file, used only as
 * the project fallback when an entry has no `cwd`.
 *
 * Exported for the standalone search backfill (scripts/backfill-search.ts) for
 * the same reason `collectStartCwds` is: it walks the trees outside the scanner
 * and must build the SAME `ParseContext`, and a copy of this that drifted would
 * put a backfilled row and a live row for one entry under different projects.
 */
export function projectDirName(file: string, root: string): string {
  let rel = file.startsWith(root) ? file.slice(root.length) : file;
  rel = rel.replace(/^\/+/, "");
  const seg = rel.split("/")[0];
  return seg || root;
}
