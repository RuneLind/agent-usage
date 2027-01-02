// SQLite storage for per-message usage rows, via `bun:sqlite`
// (built in, zero runtime deps).
//
// One row per de-duplicated message keyed on `(message_id, request_id)`.
// `request_id` is stored as "" (never NULL) when absent so the composite
// primary key actually dedups — SQLite treats NULLs as distinct in a UNIQUE
// index, which would defeat the key. This mirrors the parser's dedupKey
// (`${messageId} ${requestId ?? ""}`).
//
// The store doubles as the scanner's cursor + row backend (see scan.ts), so
// incremental ingest survives process restarts: cursors live in the DB, not
// just in memory.
//
// Aggregates are derived on read (SQL views + query helpers that fold per-model
// token sums through the pricing table), never stored — so a rescan-from-0 is
// idempotent and aged-out files (whose rows are simply no longer re-inserted)
// are never lost.

import { Database, type Statement } from "bun:sqlite";
import { hostname } from "node:os";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  agentIdFromPath,
  type AgentLink,
  type AgentTypeRecord,
  type MessageTag,
  type MessageTextRecord,
  type SessionMeta,
  type UsageRow,
} from "./parse";
import {
  PIPELINE_MARKERS_VERSION,
  type PendingMergeCommand,
  type PendingRenameRow,
  type PipelineEvent,
  type ReviewRun,
  type SubagentMeta,
} from "./pipeline-markers";
import { corpusOf, DEFAULT_PROVIDER, PROVIDERS } from "./providers";
import {
  CAMPAIGN_SKILL,
  type LedgerConfirm,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  type LedgerExportedMerge,
  type LedgerPrNodeId,
  type LedgerFixLoopEvent,
  type LedgerRecheckEvent,
  type LedgerVerifyEvent,
  type PrHeadRef,
  PIPELINE_ASSOC_WINDOW_SEC,
  NUMBERLESS_MERGE_REACH_BEFORE_MS,
  e11Bases,
  e11Refuses,
  PIPELINE_REVIEW_CROSS_SESSION_DAYS,
  BRANCH_RENAME_MAX_HOPS,
  buildConfirmIndex,
  canonRepoKey,
  confirmFor,
  exportConfirmLookup,
  mergeSubjectArg,
  prTitleAgrees,
  launchRepoResolver,
  ledgerRepoCanon,
  parseLaunchRepoToken,
  repoAliasMap,
  targetRenameChain,
  repoFoldRoots,
  resolveNodeIdMerges,
  slugRepoKey,
  solePrKey,
  soleRepoPrs,
} from "./pipeline-ledger";
import { formerRepoKeyer, type FormerRepos } from "./former-repos";
import { PLAN_IMPLEMENTER_AGENT_TYPES, type PlanPathRow } from "./plans";
import type {
  SessionFileOp,
  SessionFileRow,
  SessionJiraRow,
} from "./session-files";
import type {
  AgentLinkStore,
  AgentTypeStore,
  CursorStore,
  FileCursor,
  PipelineEventStore,
  ReviewRunStore,
  RowStore,
  SessionFileStore,
  SessionMetaStore,
  TagStore,
  TextStore,
} from "./scan";
import {
  emptyTotals,
  localDate,
  type DayTotals,
  type ProjectTotals,
  type Totals,
} from "./aggregate";
import { costForTokens, priceForModel, type TokenCounts } from "./pricing";
// From the LEAF that defines it, not from `heartbeat.ts`, which only re-exports
// it: this file is the store, and taking a string helper from the module that
// owns the live layer's disk mirror is an edge nothing here needs.
import { sanitizeOneLine } from "./hbshared";
import type { CodexRolloutRecord } from "./codex-types";

/** This machine's short hostname (domain stripped) — the default `host`. */
export function shortHostname(): string {
  return hostname().split(".")[0] || "unknown";
}

/**
 * Is `p` a relative path whose only meaning is "this many segments below the
 * base" — no `..`, no `./`, no leading `/`, no empty segment?
 *
 * THE rule for a stored path key, and it is shared by the three places that have
 * to agree about one: the absolutization migration (a prefix swap only equals
 * `join()` for these), the write-time guard on `messages.source_file` and
 * `cursors.file`, and `resolveSourceFile` on the read side. A key that fails it
 * either escapes the base (`../`) or is not the key it looks like (`a/./b`), and
 * every one of those three treats that as a refusal rather than a best guess.
 */
export function isPlainRelativePath(p: string): boolean {
  return (
    !isAbsolute(p) &&
    p.length > 0 &&
    !p.split("/").some((seg) => seg === ".." || seg === "." || seg === "")
  );
}

/**
 * The raw `hostname -s` of the mini, and the canonical label its rows must
 * carry. Migration 11 (`migrateMiniHostLabel`) rewrites the first to the
 * second — the literal pair, never `hostAliases`, which is editable
 * configuration and would make the migration's effect a function of the day it
 * first ran.
 */
export const STALE_MINI_HOST = "example-mini";
export const CANONICAL_MINI_HOST = "mini";

/**
 * How many stale-label rows migration 11 will rewrite before it declines
 * instead.
 *
 * The population it was written for is 10 `messages` rows and 9 `message_text`
 * rows (measured 2026-09-05 on the deployed DB) — two sessions from bare
 * `usage ingest` runs. 50 is a few times that: high enough that another stray
 * run or two does not need a code change, low enough that a bulk relabelling of
 * history — which is the 2026-07-07 incident, not a stray CLI run — trips it
 * and stops the migration list rather than quietly erasing the evidence.
 */
export const MINI_HOST_RELABEL_CEILING = 50;

/**
 * The COSMETIC spelling differences between two paths, removed — `.` and `..`
 * segments resolved lexically, repeated separators collapsed, trailing
 * separators stripped. Nothing else: no symlink following, no cwd.
 *
 * This exists so the root-containment half of the path guard can compare a
 * configured root against a stored key without either spelling deciding the
 * answer, and the two sides are built by DIFFERENT code: Codex's `walkJsonl`
 * assembles keys with `join()`, which already resolves `..`, while Claude's
 * concatenates, which does not. A root spelled `/a/b/../c` therefore matches its
 * own keys under one scanner and not the other unless both sides are normalized
 * the same way, which is what `path.normalize` does here.
 *
 * `normalize`, deliberately NOT `resolve`: resolving would consult the process
 * cwd, which is the very dependency the absolutization migration exists to
 * remove, and would also turn a relative root (the `--no-config` case) into an
 * absolute one behind the operator's back. Lexical `..` resolution is safe on
 * keys because this is only ever used for COMPARISON — nothing normalized here
 * is ever stored.
 *
 * Trailing separators are stripped afterwards because `normalize` keeps them
 * (`/root/` stays `/root/`), and the containment test appends its own. `/`
 * normalizes to itself rather than to the empty string; `""` stays `""` rather
 * than becoming `normalize`'s `"."`, so an empty root stays recognisable as the
 * absence of one (see `SqliteStoreOptions.roots`).
 */
export function normalizePathSpelling(p: string): string {
  if (p === "") return "";
  const resolved = normalize(p);
  const trimmed = resolved.replace(/\/+$/, "");
  return trimmed === "" ? (resolved.startsWith("/") ? "/" : "") : trimmed;
}

/**
 * `SqliteStoreOptions.roots` as the guard holds it: normalized, de-duplicated,
 * and null when there are none to hold.
 *
 * `""` AND `"/"` ARE REFUSED, LOUDLY. Both are roots that contain everything —
 * the containment test asks whether a key starts with `<root>/`, which is `/`
 * for either — so one of them anywhere in the set silently turns the whole
 * guard into a rubber stamp while every other root goes on looking meaningful.
 * `""` is how that arrives by accident (`dirname` of a bare filename, a config
 * field left empty, an empty positional argument); `/` is how it arrives on
 * purpose, and scanning the entire filesystem is not a thing this tool does.
 * Refusing at construction rather than filtering them out is deliberate: a
 * filter that emptied the set would turn the guard OFF, which is the same
 * failure wearing a different hat.
 */
function normalizeStorableRoots(
  roots: readonly string[] | undefined,
): readonly string[] | null {
  if (!roots?.length) return null;
  const normalized = [...new Set(roots.map(normalizePathSpelling))];
  for (const r of normalized) {
    if (r === "" || r === "/") {
      throw new Error(
        `refusing to open a store with ${JSON.stringify(r)} as a storable ` +
          `root: it contains every absolute path, so the containment half of ` +
          `the path guard would accept anything while still looking enabled. ` +
          `Roots are ${JSON.stringify(roots)}.`,
      );
    }
  }
  return normalized;
}

/**
 * Cap on the stored launch `description` of a subagent.
 *
 * The field is the caller's 3-5 words ("review:correctness"), so this is a
 * backstop rather than a working limit — but it is prompt-authored text that
 * ends up in a JSON payload and on a row, so it goes through the same
 * `sanitizeOneLine` every other such field on this panel does. Shorter than the
 * tool tail's 120: it shares a row with the type, the model and the age, and a
 * label that pushes those off the line is worse than one that ends in "…".
 */
export const AGENT_DESCRIPTION_MAX_CHARS = 80;

/**
 * THE PROVIDER EVERY READ IS SCOPED TO UNLESS A CALLER SAYS OTHERWISE.
 *
 * `messages.provider` exists (migration 7) and, until the opencode reader lands,
 * every row in it is `claude`. That is precisely why this file scopes its reads
 * NOW: on a single-provider corpus a predicate that scopes nothing and one that
 * scopes correctly are indistinguishable, so the audit is free today and
 * unmeasurable the day after the first foreign row arrives.
 *
 * Three rulings, and every read of `messages` in this file carries one of them
 * in a comment at the site:
 *
 *   * CLAUDE-ONLY — the literal predicate `provider = 'claude'`. The DEFAULT
 *     DENY: a read with no considered ruling gets this.
 *   * PROVIDER-PARAMETERISED — a trailing `provider = DEFAULT_PROVIDER`
 *     argument (or an options field), bound as a SQL parameter, never
 *     interpolated. The default is what keeps every existing caller correct by
 *     construction; the parameter is what the provider switch will re-point.
 *   * ALL-PROVIDERS — deliberately open, with the comment saying why.
 *
 * TWO COLUMNS SINCE MIGRATION 22. `corpus` is the provider split by Claude
 * subscription (`corpusOf`). The parameterised reads bind it, and so do the
 * fixed personal reads (`lastMessageByHost`, `metricsRows`). The other CLAUDE-ONLY
 * reads keep `provider = 'claude'`, which means BOTH subscriptions: plans, the
 * pipeline ledger, search and the drill-down follow the work, not who paid.
 *
 * `docs/architecture.md` carries the vocabulary and the whole-file ruling table.
 *
 * THIS CONSTANT IS NOT THE SOURCE OF THE CLAUDE-ONLY SITES, and that is
 * deliberate rather than an oversight. Twenty read predicates in this file spell
 * `provider = 'claude'` as a SQL literal, one more interpolates it through
 * `agentFileCase`, and the writer pins the column twice in `upsertStmt` (one of
 * those spelled as a bare `'claude'` in its VALUES row). A grep for the literal
 * also hits this prose block, so count query lines, not raw matches. They are independent of this value on purpose: each is a
 * RULING that a particular answer is about Claude Code — a freshness gauge, a
 * transcript path, a Prometheus counter — not a default anyone may re-point.
 * This constant is the default for the PARAMETERISED sites, the ones the
 * provider switch will re-point, and changing it must move those and only those.
 * Interpolating it into the fixed sites would silently convert twenty rulings
 * into twenty defaults the first time someone edited one line.
 *
 * RE-EXPORTED RATHER THAN DEFINED HERE since the switch landed, and the ruling
 * table above is why it is still documented here. The switch's vocabulary
 * (`src/providers.ts`) has to name this same value — it is the segment the
 * control starts on and the default every route falls back to — and
 * `webclient.ts` may not import `store.ts` for a VALUE (that import is what
 * drags `bun:sqlite` into the browser bundle). So the value lives in that leaf
 * module and this name stays where its callers and its ruling are. `PROVIDERS`
 * is a `const` tuple, so the type is still the literal `"claude"` and nothing
 * below it widened to `string`.
 */
export { DEFAULT_PROVIDER } from "./providers";

/**
 * The ad-hoc-SQL rollup views, in ONE place because they are now written twice:
 * `SCHEMA` creates them on a fresh database, and the `totals-views-provider`
 * migration DROPs and re-runs them on an existing one. `CREATE VIEW IF NOT
 * EXISTS` never updates a view that already exists (see the note in `migrate`),
 * so editing this text WITHOUT bumping that migration would ship a definition
 * that reaches no deployed database — which is the whole failure mode the
 * migration exists to close.
 *
 * FOUR views, not two, and that is the recorded ruling for this surface: the
 * two PUBLIC names keep their meaning for every ad-hoc query written against
 * them by scoping to Claude (identical output today, since no other provider
 * has a row yet), and the opened surface arrives beside them under new names
 * rather than by adding a `provider` column to the existing ones — a column
 * would silently change the row COUNT of every saved `SELECT * FROM day_totals`
 * the moment a second provider lands, which is a worse surprise than a name a
 * reader has to opt into.
 */
const TOTALS_VIEWS_SQL = `
-- Token-only day/project/model rollups. Cost is not expressible in plain SQL
-- (per-model rates + cache multipliers), so the query helpers below fold these
-- groupings through the pricing table; these views exist for ad-hoc SQL use.
--
-- CLAUDE-ONLY, by the default-deny rule, and BOTH subscriptions: day_totals
-- exceeds the dashboard's personal totals once a work root is ingested. The
-- _all pair below is the all-providers surface.
CREATE VIEW IF NOT EXISTS day_totals AS
  SELECT local_date AS date,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages WHERE provider = 'claude' GROUP BY local_date;

CREATE VIEW IF NOT EXISTS project_totals AS
  SELECT project,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages WHERE provider = 'claude' GROUP BY project;

-- ALL-PROVIDERS, deliberately: the cross-provider ad-hoc surface. Same
-- projection as the pair above plus the discriminator, so a reader can group by
-- it rather than guess which provider a row came from.
CREATE VIEW IF NOT EXISTS day_totals_all AS
  SELECT local_date AS date, provider,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages GROUP BY local_date, provider;

CREATE VIEW IF NOT EXISTS project_totals_all AS
  SELECT project, provider,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read,
         SUM(cache_write_5m) AS cache_write_5m,
         SUM(cache_write_1h) AS cache_write_1h,
         SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
           AS total_tokens,
         COUNT(*) AS messages
  FROM messages GROUP BY project, provider;
`;

/**
 * The two indexes whose job is to COVER a query — and the only indexes in this
 * file that `SCHEMA` does NOT create.
 *
 * They name `provider`, and `provider` is added by migration 7, which is
 * POST-schema. SCHEMA runs on every open BEFORE any post-schema step, so on a
 * database that predates 7 these statements would execute against a table
 * without the column. SQLite resolves an index's columns at CREATE time and
 * errors — unlike a VIEW body, which it stores unresolved, which is why
 * `TOTALS_VIEWS_SQL` CAN sit inside SCHEMA and this cannot. (Measured: with
 * these in SCHEMA, `test/codex-ingest.test.ts`'s migration-6 fixture failed with
 * "no such column: provider".)
 *
 * (Migration 22 has since replaced both; see `CORPUS_INDEXES_SQL`.)
 *
 * So the `provider-covering-indexes` migration was their only writer, and that is
 * also what makes a column-list edit reach a deployed database: `CREATE INDEX IF
 * NOT EXISTS` is a no-op against an index that already carries the name whatever
 * its COLUMNS are, so re-running SCHEMA could never have updated them anyway.
 */
const HOT_INDEXES_SQL = `
-- Range index for the rolling-window queries (usageSince / usageBetween /
-- recentByProjectModel and the limit-pacing burn slices), which all filter on
-- a timestamp lower bound (some also an upper bound). Without it every such
-- call is a full table scan; the dashboard /api/limits hot path issues several
-- per request. Written ONLY by the provider-covering-indexes migration (v9):
-- a dropped index does NOT self-heal on reopen -- see the JSDoc above this
-- constant. On origin/main SCHEMA re-ran these on every open; that stopped
-- when the definitions gained the provider column SCHEMA-time DBs lack.
--
-- provider is the THIRD column and it is not there to filter on: it is there so
-- messageCountBetween's COUNT, whose WHERE names both timestamp and provider,
-- can be answered without fetching a row. Measured on the 332k-row corpus, a
-- one-month range (54k rows): 9-10 ms as (timestamp) alone, 1-2 ms as
-- (timestamp, provider). /api/limits asks it up to 4x per request.
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp, provider);
-- (host, timestamp, provider) for the /metrics end-to-end freshness gauge
-- (lastMessageByHost, a GROUP BY host taking MAX(timestamp) with a provider
-- predicate). host FIRST and timestamp second is what lets SQLite walk one group
-- at a time instead of scanning the table into a temp B-tree; provider third is
-- what keeps that walk COVERING now that the predicate exists. Measured warm on
-- the same corpus: 82-96 ms as (host, timestamp), where EXPLAIN QUERY PLAN says
-- "SCAN messages USING INDEX", against 25 ms as (host, timestamp, provider),
-- where it says "SCAN messages USING COVERING INDEX". The covering form is what
-- retires the 60 s TTL the /metrics route had to wrap the query in (server.ts),
-- and /metrics calls it fresh on every scrape.
CREATE INDEX IF NOT EXISTS idx_messages_host_timestamp ON messages(host, timestamp, provider);
`;

/**
 * The same two indexes since migration 22, which replaces the pair above:
 * their covering reads scope on `corpus` now. `provider` stays as a last column
 * on the first so `countByProvider` and `providersPresent` stay covered too.
 */
const CORPUS_INDEXES_SQL = `
CREATE INDEX idx_messages_timestamp ON messages(timestamp, corpus, provider);
CREATE INDEX idx_messages_host_timestamp ON messages(host, timestamp, corpus);
`;

/**
 * The two tables PR 1 of the wiki-provenance slate adds, spelled ONCE so
 * `SCHEMA` (a fresh database) and migration 12 (an existing one) cannot create
 * two different shapes. Same idiom as `TOTALS_VIEWS_SQL` / `HOT_INDEXES_SQL`.
 *
 * `session_files` — which files a session touched, structured. The tokenized
 * `paths` row in `message_text` remains exactly as it was (`src/plans.ts` reads
 * it); this is written BESIDE it, from the same entries, and differs on the two
 * points that make a JOIN possible: the path is kept verbatim rather than
 * normalized for snippets, and sidechains are KEPT with the agent that made
 * them. See `src/session-files.ts` for the extractor and for what the `bash` op
 * is for.
 *
 * THE KEY IS (session_id, path, op) AND `agent_id` IS NOT IN IT. One session
 * can touch one path under one op from both the main loop and a subagent; those
 * collapse into one row whose `agent_id` is the FIRST NON-NULL one seen, which
 * is the subagent when there is one. So the column answers "was a subagent
 * involved in this touch", not "this was the only actor" — and that is the
 * question the join exists for (an implementer subagent writing a wiki page
 * leaves no trace at all today). A wider key would answer both, at the cost of
 * a row shape the backfill and the routes would each have to fold back down.
 *
 * `n` IS NOT A SUM. See `upsertSessionFile` for the whole rule; the short form
 * is that a whole-file replay must not double it.
 *
 * INDEXES. `path` is the join column for GET /api/files (a point lookup for
 * ?path=, a range scan for ?root=, which is why it leads); `session_id` is the
 * PK's own leading column and needs none. `session_jira` mirrors it on `key`.
 *
 * BOTH ARE `WITHOUT ROWID`, which is a size decision and a measured one. On a
 * rowid table the PRIMARY KEY buys a second b-tree — `sqlite_autoindex_session_
 * files_1` — holding the whole key again beside the table.
 *
 * THE SAVING IS ~14.5 MB AND THE METHOD IS PART OF THE NUMBER, because this
 * measurement has no meaning without one. The figure that stood here (12.9 MB)
 * paired an as-BUILT `WITHOUT ROWID` pair — filled in upsert order by a real
 * backfill, so its pages are half-full — against a rowid REPLAY, which is two
 * different experiments. Re-measured 2026-09-15 as a LIKE-FOR-LIKE rebuild:
 * both schemas created empty at `page_size` 4096, filled from the SAME 90,834 +
 * 18,596 rows of a completed backfill in PK order, secondary indexes built
 * after, `VACUUM`, `dbstat` summed per b-tree:
 *
 *     rowid           session_files 20.9 MiB + autoindex 13.3 MiB + path index 12.8 MiB
 *                     session_jira   1.0 MiB + autoindex  1.0 MiB + key  index  1.0 MiB  = 50.10 MiB
 *     WITHOUT ROWID   session_files 20.7 MiB +                     path index 13.0 MiB
 *                     session_jira   1.0 MiB +                     key  index  1.0 MiB  = 35.56 MiB
 *
 * — 14.54 MiB, 29% of the footprint, for no change in any query, and it is the
 * two PK autoindexes almost exactly. Insertion order and `VACUUM` move the
 * absolute figures and not the gap: the same rebuild with the indexes created
 * FIRST and no `VACUUM` measures 38.99 against 53.29 MiB, a 14.30 MiB saving. The
 * deployed tables are the as-built shape (42.69 MiB after the backfill measured
 * below), and `docs/ingest.md` quotes the as-built b-tree total of the run it
 * describes; this comment quotes the like-for-like comparison. All figures
 * are MiB (`dbstat` bytes / 2^20).
 *
 * The secondary indexes barely move because their row locator becomes the PK
 * and the PK's columns are already in them: `idx_session_files_path` is
 * `(path, session_id)` against a `(session_id, path, op)` key, so only `op` is
 * new. Both tables' rows are ~240 bytes, well inside a 4 KiB page, which is the
 * shape `WITHOUT ROWID` is for. This is decided HERE rather than left as a
 * follow-up because migration 12 is new in the same PR: there is no deployed
 * table to rewrite, so the choice costs one line today and a table rebuild ever
 * after.
 */
const SESSION_FILES_SQL = `
CREATE TABLE IF NOT EXISTS session_files (
  session_id TEXT    NOT NULL,
  provider   TEXT    NOT NULL,
  host       TEXT    NOT NULL,
  agent_id   TEXT,
  path       TEXT    NOT NULL,
  op         TEXT    NOT NULL,
  first_ts   TEXT    NOT NULL,
  last_ts    TEXT    NOT NULL,
  n          INTEGER NOT NULL,
  PRIMARY KEY (session_id, path, op)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(path, session_id);

CREATE TABLE IF NOT EXISTS session_jira (
  session_id TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  refs       INTEGER NOT NULL,
  PRIMARY KEY (session_id, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_session_jira_key ON session_jira(key, session_id);
`;

/**
 * A merged PR's head branch as GitHub records it (`headRefName`), asked once
 * per PR by the merge-confirm `gh` path for an owner in `ghConfirmOwners`
 * (migration 18, round-14 R14-3). Keyed by the GitHub slug, as the confirm
 * export's heads are; a branch-target review is credited through it
 * (`prHeadRefs`). Not a derived table: `backfill-pipeline --rebuild` keeps it.
 *
 * `state` is GitHub's answer (fix round 1): `MERGED` with its head, or a
 * definitive no — `CLOSED`, `NOT_FOUND` — with both columns NULL, so a PR
 * GitHub says did not merge is asked once, not once an hour. `OPEN` carries
 * its head and a NULL `merged_at` (round 15), so a branch target on an open
 * PR credits by head; it is not an answer (`answeredHeadAsks`), so the PR is
 * asked again until a `MERGED` or a definitive no replaces it.
 */
const PR_HEAD_REF_SQL = `
CREATE TABLE IF NOT EXISTS pr_head_ref (
  slug        TEXT    NOT NULL,
  pr_number   INTEGER NOT NULL,
  head_ref    TEXT,
  merged_at   TEXT,
  state       TEXT    NOT NULL DEFAULT 'MERGED',
  recorded_at TEXT    NOT NULL,
  PRIMARY KEY (slug, pr_number)
);
`;

// NO BACKTICKS ANYWHERE IN `SCHEMA`, comments included: it is a template
// literal and one closes it. The failure is a wall of TS1005s pointing at the
// next statement rather than at the offending comment.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  message_id     TEXT    NOT NULL,
  request_id     TEXT    NOT NULL DEFAULT '',
  timestamp      TEXT    NOT NULL,
  local_date     TEXT    NOT NULL,
  model          TEXT    NOT NULL,
  provider       TEXT    NOT NULL DEFAULT 'claude',
  host           TEXT    NOT NULL,
  project        TEXT    NOT NULL,
  session_id     TEXT,
  source_file    TEXT    NOT NULL,
  input          INTEGER NOT NULL,
  output         INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  cache_write_5m INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  agent_id       TEXT,
  -- What the overview and the quota cards scope on: the provider, or
  -- claude-work for the work subscription (corpusOf in providers.ts).
  corpus         TEXT    NOT NULL DEFAULT 'claude',
  PRIMARY KEY (message_id, request_id)
);
-- The two COVERING indexes (idx_messages_timestamp, idx_messages_host_timestamp)
-- are deliberately NOT here: they name provider, which migration 7 adds AFTER
-- this text runs. See HOT_INDEXES_SQL.
-- Session index for the drill-down queries (sessionDetail / sessionTimeline /
-- sessionTranscriptFiles / sessionAgentSourceFile) and for the LIVE panel's
-- per-heartbeat host/project lookups (sessionOrigin), all of which filter on a
-- single session_id. IF NOT EXISTS + running on each open backfills existing DBs,
-- so an existing DB gains it without a cursor reset.
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
-- Local-date index for the day rollups (dayTotals, the calendar strip, and every
-- local_date = ? slice). local_date is a stored column, not derived, so it
-- indexes cleanly; without it the day views are a full scan + temp B-tree.
CREATE INDEX IF NOT EXISTS idx_messages_local_date ON messages(local_date);

CREATE TABLE IF NOT EXISTS cursors (
  file        TEXT PRIMARY KEY,
  offset      INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  mtime_ms    REAL    NOT NULL,
  open_skills TEXT
);

-- Codex-native metadata and accounting. Migration 7 prepares messages as the
-- future cross-provider seam, but PR1 writes Codex only here. These tables also
-- retain facts that do not map one-to-one onto Claude's token vocabulary
-- (cached input and reasoning output are subsets, not additions).
CREATE TABLE IF NOT EXISTS codex_sessions (
  session_id       TEXT PRIMARY KEY,
  source_file      TEXT NOT NULL UNIQUE,
  timestamp        TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  git_branch       TEXT,
  git_commit       TEXT,
  git_repository   TEXT,
  model_provider   TEXT NOT NULL,
  context_window   INTEGER,
  parent_thread_id TEXT,
  depth            INTEGER,
  agent_path       TEXT,
  agent_nickname   TEXT
);
CREATE INDEX IF NOT EXISTS idx_codex_sessions_parent
  ON codex_sessions(parent_thread_id);

CREATE TABLE IF NOT EXISTS codex_turns (
  session_id               TEXT NOT NULL,
  turn_id                  TEXT NOT NULL,
  epoch                    INTEGER NOT NULL,
  timestamp                TEXT NOT NULL,
  started_at               TEXT,
  completed_at             TEXT,
  status                   TEXT NOT NULL,
  cwd                      TEXT NOT NULL,
  model                    TEXT NOT NULL,
  model_provider           TEXT NOT NULL,
  context_window           INTEGER,
  reasoning_effort         TEXT,
  input_tokens             INTEGER NOT NULL,
  cached_input_tokens      INTEGER NOT NULL,
  cache_write_input_tokens INTEGER NOT NULL,
  output_tokens            INTEGER NOT NULL,
  reasoning_output_tokens  INTEGER NOT NULL,
  total_tokens             INTEGER NOT NULL,
  cost_usd                 REAL,
  pricing_version          TEXT,
  PRIMARY KEY (session_id, turn_id, epoch),
  FOREIGN KEY (session_id) REFERENCES codex_sessions(session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_codex_turns_timestamp ON codex_turns(timestamp);

-- agentId -> subagent-type links, keyed by the Agent/Task tool_use id. The
-- launch line contributes agent_type (and the skill span it happened inside,
-- so subagent rows inherit the skill, and the caller's own description of
-- the job), the result line agent_id; upsertLink merges the halves. Joined
-- against messages.agent_id at query time (derive on read), so a link that
-- arrives after its subagent rows still attributes them — no row rewrite
-- needed.
--
-- description is what the LAUNCHING call wrote to tell one fan-out agent from
-- another ("review:correctness", "verify:src/store.ts"). Three identical
-- "opus-finder · Opus 5" rows on the live panel say nothing about which finder
-- is stuck; this does. Forward-only by design: it is filled from the launch
-- lines the ingest reads from here on, and NOT backfilled — the live panel only
-- ever shows agents from the last few minutes, and the session page still reads
-- full history off the transcripts (collectAgentDescriptions).
CREATE TABLE IF NOT EXISTS agent_links (
  tool_use_id TEXT PRIMARY KEY,
  agent_id    TEXT,
  agent_type  TEXT,
  skill       TEXT,
  description TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_links_agent_id ON agent_links(agent_id);

-- What an agent says about ITSELF, keyed by agent id: the type its own
-- transcript declares (attributionAgent, on every assistant line) and the
-- instant its parent recorded it returning. Strictly ADDITIVE to agent_links,
-- never a replacement — the two answer the same question at different times.
--
-- agent_links can only type an agent once BOTH halves exist, and it cannot say
-- whether one is still running at all: an ASYNC launch — about half of all
-- launches in the corpus, coexisting with synchronous ones day to day — writes
-- its toolUseResult.agentId half at LAUNCH, with status "async_launched". So a
-- live panel built on links alone would call every in-flight agent "(unknown
-- agent)" AND declare every async one finished the moment it started. Both
-- facts here land in real time instead.
--
-- Populated GOING FORWARD only, on purpose: no ALTER TABLE, no cursor reset,
-- no touching an existing table. Only agents that are running (or just ran)
-- matter to the live panel, and every historical agent is already resolvable
-- through agent_links. A fresh DB and an existing one therefore take exactly
-- the same path — the CREATE ... IF NOT EXISTS below, re-run on every open.
CREATE TABLE IF NOT EXISTS agent_types (
  agent_id    TEXT PRIMARY KEY,
  agent_type  TEXT,
  finished_at TEXT
);

-- Direct per-message tags: the skill turn(s) a row was part of, the MCP
-- server(s) it called. Overlapping slices, not a partition — a row can carry
-- several tags, so tag totals do NOT sum to the grand total.
CREATE TABLE IF NOT EXISTS message_tags (
  message_id TEXT NOT NULL,
  request_id TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  PRIMARY KEY (message_id, request_id, kind, name)
);
CREATE INDEX IF NOT EXISTS idx_message_tags_kind_name ON message_tags(kind, name);

-- Human-readable session titles harvested from transcript prose (the first
-- prompt of a session, typed or sent by a peer session), for the session
-- drill-down page. First prompt per session wins: the upsert only fills a NULL
-- title, as an incremental scan only sees a session's opening line once.
-- custom_title is the session's /rename name, latest wins; it can arrive before
-- any prompt, which is why title is nullable (migration 19). What a reader sees
-- is pickDisplayName() in store.ts, never either column alone.
CREATE TABLE IF NOT EXISTS session_meta (
  session_id   TEXT PRIMARY KEY,
  title        TEXT,
  created_at   TEXT NOT NULL,
  custom_title TEXT
);

-- Searchable transcript text: one row per (entry uuid, kind), where kind is
-- 'user' (a prompt, typed or sent by a peer session), 'assistant' (the main
-- loop's prose) or 'paths' (the
-- files and commands the entry's tool calls named). Text is capped at 8 KB per
-- entry by the extractor (parse.ts MESSAGE_TEXT_MAX_BYTES).
--
-- FIRST-SEEN WINS, enforced by UNIQUE(uuid, kind) + an ON CONFLICT (uuid, kind)
-- DO NOTHING insert, for the same reason every other sink here is idempotent
-- and then one more:
--   * a file that shrank or whose mtime regressed is re-read from byte 0
--     (scan.ts, the rsync temp+rename case), re-offering every entry in it;
--   * resumed and forked sessions REPLAY earlier uuids into a new file under a
--     new session_id. First file to carry a uuid owns it, so a row's session_id
--     always names the transcript the text was first written to.
-- The consequence to know when reading these rows: a resumed session has NO row
-- for the turn it inherited, by design.
--
-- id is an explicit INTEGER PRIMARY KEY (the rowid) because the FTS index below
-- is EXTERNAL-CONTENT and joins back on it, and because ascending id is a
-- chronological-ish ordering the search UI samples by — which is why the
-- backfill walks files in ascending mtime.
CREATE TABLE IF NOT EXISTS message_text (
  id         INTEGER PRIMARY KEY,
  session_id TEXT,
  uuid       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  project    TEXT NOT NULL,
  host       TEXT NOT NULL,
  timestamp  TEXT NOT NULL,
  text       TEXT NOT NULL,
  UNIQUE (uuid, kind)
);
-- WHERE session_id = ? -- the per-session text queries the drill-down wants.
-- NOT what /api/search uses: that groups in JS over a bounded candidate set
-- (search.ts) and probes idx_messages_session for the usage half. Created with
-- the table rather than added later because building it afterwards means a
-- second full scan of a 265k-row table on the live DB, and it costs 13.3 MB
-- either way.
CREATE INDEX IF NOT EXISTS idx_message_text_session ON message_text(session_id);

-- The full-text index over message_text.text.
--
-- EXTERNAL CONTENT (content=message_text, content_rowid=id): FTS5 stores only
-- the inverted index and reads the text itself back from the table, instead of
-- keeping a second full copy of the corpus. Measured over a 44k-row sample of
-- the real corpus (2026-08-04): 41.2 MB total this way against 66.4 MB with the
-- index holding its own copy — a 38% saving, paid for with the triggers below,
-- since the index has no way to notice a write to the content table on its own.
--
-- TOKENIZER, deliberately unicode61 and NOT porter. Porter stems at INDEX time,
-- so a prefix query cannot match a stem it has not finished spelling:
-- 'hardeni*' returns nothing until the word completes as 'hardening', which is
-- precisely the type-ahead this index exists to serve.
--
-- prefix='3' ONLY. Queries of 1-2 characters are rejected before they reach
-- SQLite, so a 2-character prefix index would buy nothing: measured on the same
-- 44k-row sample, prefix='2 3' is 21.8 MB against prefix='3' at 15.9 MB (+37%)
-- to accelerate searches that cannot be issued. (The 3-char index is itself
-- +66% over no prefix index at all, at 9.6 MB — that is the price of
-- type-ahead, and it is the one we are buying.)
CREATE VIRTUAL TABLE IF NOT EXISTS message_text_fts USING fts5(
  text,
  content=message_text,
  content_rowid=id,
  tokenize='unicode61',
  prefix='3'
);

-- The external-content contract: FTS5 is only correct if every change to
-- message_text is mirrored here. A DO NOTHING conflict means a re-read's
-- duplicate fires no trigger and writes nothing, so these three close the loop
-- by themselves — there is no reconciliation pass and none is needed.
--
-- The 'delete' command form is how an external-content table is told to retract
-- a row; it needs the OLD text because the index has no copy of its own to look
-- the tokens up from. An UPDATE is a delete followed by an insert for the same
-- reason. (message_text is append-only in practice; the update/delete triggers
-- exist so that stays a property of the callers and not a load-bearing
-- assumption of the index.)
CREATE TRIGGER IF NOT EXISTS message_text_ai AFTER INSERT ON message_text BEGIN
  INSERT INTO message_text_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS message_text_ad AFTER DELETE ON message_text BEGIN
  INSERT INTO message_text_fts(message_text_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS message_text_au AFTER UPDATE ON message_text BEGIN
  INSERT INTO message_text_fts(message_text_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
  INSERT INTO message_text_fts(rowid, text) VALUES (new.id, new.text);
END;

-- Shipping-pipeline marker EVENTS: one row per marker observed in a main
-- transcript -- a gh pr merge command and its result, a composed squash
-- message, a stated gate line, a reviewer launch. Atomic, order-independent
-- facts only: which gate belongs to which merge, whether one is ABSENT, and
-- campaign-vs-ad-hoc are QUERIES over these rows, because the scanner reads the
-- appended tail of a file every few minutes and a gate and its merge routinely
-- land in different increments. See src/pipeline-markers.ts for the phrases,
-- the noise defenses and every measured number behind them.
--
-- INSERT-IF-ABSENT on (uuid, kind, tool_use_id, seq), like every other sink
-- here: a file that shrank or whose mtime regressed is re-read from byte 0 and
-- re-offers every marker in it. All four parts are load bearing -- one entry can
-- carry two merges (two tool_use blocks) and a closing summary can restate the
-- same gate for two PRs (two lines), and neither may collapse to one row.
-- tool_use_id is the empty string for prose kinds, seq the index of the matched
-- line or block within the entry, so a replay is deterministic. Two DIFFERENT
-- kinds may share a seq on purpose: the mandated compressed campaign line states
-- three gates on one line, and kind is what keeps them apart.
--
-- pr_number is parsed AT INGEST into its own column and never re-parsed out of
-- quote in SQL; it is NULL for a bare gh pr merge (current branch), which is an
-- honest state for the view to resolve rather than a guess. LOUD WARNING for the
-- ledger views: on a gate-campaign row pr_number is the CAMPAIGN INDEX from
-- "PR 3/6", not a GitHub number -- never join it against a merge's pr_number.
-- repo is either a GitHub owner/repo coordinate (when the command names one) or
-- a normalized project path, because a bare merge command names no repo at all.
--
-- markers_version is PIPELINE_MARKERS_VERSION as of extraction. Insert-if-absent
-- means a rescan after a phrase change does NOT rewrite old rows, which is the
-- honest record: a row says which extractor produced it.
CREATE TABLE IF NOT EXISTS pipeline_event (
  host            TEXT    NOT NULL,
  session_id      TEXT,
  uuid            TEXT    NOT NULL,
  tool_use_id     TEXT    NOT NULL DEFAULT '',
  seq             INTEGER NOT NULL DEFAULT 0,
  timestamp       TEXT    NOT NULL,
  project         TEXT    NOT NULL,
  kind            TEXT    NOT NULL,
  pr_number       INTEGER,
  repo            TEXT,
  quote           TEXT    NOT NULL,
  markers_version INTEGER NOT NULL DEFAULT 1,
  provider        TEXT    NOT NULL DEFAULT 'claude',
  UNIQUE (uuid, kind, tool_use_id, seq)
);
-- The two joins the ledger views are built from: gates and merges of one
-- SESSION (the association rule never crosses sessions), and the two halves of
-- a merge, matched on tool_use_id like the agent_links halves are.
CREATE INDEX IF NOT EXISTS idx_pipeline_event_session ON pipeline_event(session_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_pipeline_event_tool_use ON pipeline_event(tool_use_id);

-- What a reviewer subagent said about its OWN review, keyed on the agent id and
-- written by exactly one half: the pass over the subagent's transcript. A
-- subagent file identifies itself only by its agent id and never carries the
-- parent's launching tool_use_id, so the launch side (a review-launch
-- pipeline_event) and this table can only meet at query time, through
-- agent_links.
--
-- LATEST-TIMESTAMP-WINS, not the per-field merge agent_types uses: since v29
-- only the report writes -- a SubagentHandback entry, or the transcript's last
-- assistant entry -- and a later one supersedes it as a unit. The guard makes
-- a re-offered entry a no-op rather than a dirtied row.
--
-- findings_count is the count on the report's closing "Verdict: N findings"
-- line, so 0 is a review that stated a CLEAN verdict. NULL (v29, ruling E3) is
-- a report with no closing line: still a review, counted verdict-missing, its
-- findings unknown. The two must not be read as the same thing.
--
-- markers_version is PIPELINE_MARKERS_VERSION as of extraction, exactly as on
-- pipeline_event. It is on BOTH tables because the verdict rules move with the
-- launch rules -- the v4 round changed who counts as a reviewer on both sides at
-- once -- so a stamp on one table alone can only ever answer half of "were these
-- rows produced by the current extractor". NULL on a row written before the
-- column existed, which the readers count as 0 (i.e. stale).
--
-- source (v16) is 'handback' or 'text': which text the verdict was read from.
-- A handback row is never replaced by a later text row of the same agent -- the
-- "Report delivered: ..." closer that follows every handback -- so the rule is
-- source first, then timestamp. NULL (a row older than the column) ranks as text.
--
-- parent_agent_id (markers v22) is the subagent that launched this one, read off
-- the transcript's agent-<id>.meta.json: a forked /code-review's finders carry
-- the run's agent id, which is how they inherit its placement. NULL for an agent
-- the main loop launched, and on rows older than the column. is_fork (same
-- migration) is 1 for a fork agent, whose orphan verdict the ledger folds away,
-- 0 for a known non-fork, and NULL until a meta file is read (a later read fills it).
CREATE TABLE IF NOT EXISTS review_run (
  agent_id        TEXT PRIMARY KEY,
  host            TEXT NOT NULL,
  session_id      TEXT,
  timestamp       TEXT NOT NULL,
  findings_count  INTEGER,
  empirical       INTEGER NOT NULL DEFAULT 0,
  verdict_quote   TEXT NOT NULL,
  markers_version INTEGER,
  source          TEXT,
  parent_agent_id TEXT,
  is_fork         INTEGER
);

-- A git-log CONFIRMATION that a composed squash message actually landed: the
-- commit whose subject the composition matches, scraped from the audited repo's
-- own history. The ONE materialized piece of the shipping-pipeline ledger, and
-- only because a SQLite view cannot shell out to git log.
--
-- WHY IT MUST EXIST AT ALL. squash-composed says a message was written onto
-- the clipboard, which is the step BEFORE the merge in the pbcopy flow; the
-- merge itself then happens in the GitHub UI and leaves no transcript trace.
-- Without this table those merges are indistinguishable from a composition that
-- was abandoned, so the ledger would either invent merges or lose real ones.
-- A row here means "a commit with this subject is in that repo's history"; its
-- ABSENCE means "composed, unconfirmed" and never "merged".
--
-- project is the merge's own repo key -- the repo column of the pipeline
-- event, which is a GitHub owner/repo coordinate when the command named one and
-- a normalized checkout path otherwise. Same spelling on both sides, so the
-- ledger's join is a string equality and not a second normalization.
--
-- ON CONFLICT DO UPDATE, not DO NOTHING: a refresh re-reads a repo that has
-- moved on, and the newest scrape is the truth (a subject can be amended, and a
-- rewritten sha for the same PR number must not keep the old one).
--
-- source: where the confirmation came from -- NULL or 'git' (the checkout's
-- history) or 'gh' (GitHub's record of the PR, for a repo with no checkout on
-- this host; migration 15, round-12 R12-2) or 'remote-gh' (the same record,
-- read from another machine's pushed export -- src/confirm-export.ts).
--
-- merged_at: when the PR MERGED, where confirmed_at is when the scrape ran
-- (migration 21, round-20 P4 E10): GitHub's mergedAt wherever it was had (a
-- gh or remote-gh row, the refresh's dating half, the backfill), else the
-- confirming commit's committer date with merged_at_approx = 1 -- -67 to +61
-- min off in a merge-queue repo, measured. NULL until a refresh or
-- scripts/backfill-merged-at.ts fills it; the ledger windows a confirmed row
-- by it.
CREATE TABLE IF NOT EXISTS merge_confirm (
  project      TEXT    NOT NULL,
  pr_number    INTEGER NOT NULL,
  sha          TEXT    NOT NULL,
  subject      TEXT    NOT NULL,
  confirmed_at TEXT    NOT NULL,
  source       TEXT,
  merged_at    TEXT,
  merged_at_approx INTEGER,
  PRIMARY KEY (project, pr_number)
);

${SESSION_FILES_SQL}

${PR_HEAD_REF_SQL}

-- The two shipping-pipeline ledger views. They are THIN on purpose: everything
-- relational that SQL can express lives here, and the one rule it cannot --
-- associating a gate with a merge, which is a global nearest-first assignment
-- with a direction-weighted cost and per-event consumption -- lives in
-- src/pipeline-ledger.ts. See that module for the calibrated window and the
-- measurements behind it.
--
-- pipeline_merge_event: every merge-shaped event with the facts that are a
-- join rather than an association -- what the merge command's own
-- tool_use_id recorded as its outcome, ORDER-FREE (markers v27: a background
-- merge's evidence may arrive in any increment, in any order):
--   merge_queued  a merge-queued row and no merge-failed row;
--   merge_ok      a merge-ok row and neither a merge-queued nor a merge-failed
--                 row (a failure outranks a queue, a queue outranks an ok).
-- Deduplication across the two kinds
-- (a normal flow fires BOTH squash-composed and merge-cmd for one PR)
-- is per (repo, pr_number) per session and is done by the module, because its
-- precedence rule has to survive a NULL pr_number without collapsing two bare
-- gh pr merges into one row.
CREATE VIEW IF NOT EXISTS pipeline_merge_event AS
  SELECT p.host, p.session_id, p.uuid, p.tool_use_id, p.seq, p.timestamp,
         p.project, p.kind, p.pr_number, p.repo, p.quote, p.provider,
         EXISTS (SELECT 1 FROM pipeline_event ok
                  WHERE ok.kind = 'merge-ok'
                    AND ok.tool_use_id = p.tool_use_id
                    AND p.tool_use_id <> '')
         AND NOT EXISTS (SELECT 1 FROM pipeline_event x
                          WHERE x.kind IN ('merge-queued', 'merge-failed')
                            AND x.tool_use_id = p.tool_use_id
                            AND p.tool_use_id <> '') AS merge_ok,
         EXISTS (SELECT 1 FROM pipeline_event q
                  WHERE q.kind = 'merge-queued'
                    AND q.tool_use_id = p.tool_use_id
                    AND p.tool_use_id <> '')
         AND NOT EXISTS (SELECT 1 FROM pipeline_event f
                          WHERE f.kind = 'merge-failed'
                            AND f.tool_use_id = p.tool_use_id
                            AND p.tool_use_id <> '') AS merge_queued
    FROM pipeline_event p
   WHERE p.kind IN ('merge-cmd', 'squash-composed');

-- pipeline_gate_event: NOISE DEFENSE 1, as a view. A gate phrase only counts in
-- a session that also merged something -- a free-floating "review floor" line in
-- a session that shipped nothing is a sentence, not a compliance signal, and
-- must never reach a number. Sessions with a NULL session_id drop out here by
-- construction (SQL's IN never matches NULL), which is correct: an event that
-- cannot be attributed to a session cannot be associated with a merge either.
--
-- gate-campaign rows carry a CAMPAIGN INDEX in pr_number ("PR 3/6"), NOT a
-- GitHub PR number. Nothing may join that column against a merge's pr_number;
-- the ledger reads it as an index and says so.
CREATE VIEW IF NOT EXISTS pipeline_gate_event AS
  SELECT p.host, p.session_id, p.uuid, p.tool_use_id, p.seq, p.timestamp,
         p.project, p.kind, p.pr_number, p.repo, p.quote, p.provider
    FROM pipeline_event p
   WHERE p.kind IN ('gate-review-floor', 'gate-split-check', 'gate-campaign',
                    'gate-closing', 'triviality', 'ceremony-check', 'ci-paused')
     AND p.session_id IN (SELECT session_id FROM pipeline_event
                           WHERE kind IN ('merge-cmd', 'squash-composed'));

${TOTALS_VIEWS_SQL}`;

/**
 * The two reads whose whole cost argument is "the index covers this", held as
 * text out here so a test can hand SQLite the EXACT string the method runs.
 *
 * Both were covering before `provider` joined their WHERE clause and neither is
 * afterwards unless the index carries `provider` too — that is what migration 9
 * restores (see the index definitions in SCHEMA for the measurements). The guard
 * has to be an `EXPLAIN QUERY PLAN` assertion because falling off a covering
 * index changes NO output: the answers stay correct and get 10-100x slower, so
 * every result-comparing test in this repo passes either way.
 */
export const LAST_MESSAGE_BY_HOST_SQL = `SELECT host, MAX(timestamp) AS iso FROM messages
          WHERE corpus = 'claude' GROUP BY host`;

/** @see LAST_MESSAGE_BY_HOST_SQL — same guard, the `/api/limits` comparator. */
export const MESSAGE_COUNT_BETWEEN_SQL = `SELECT COUNT(*) AS n FROM messages
          WHERE corpus = ? AND timestamp >= ? AND timestamp < ?`;

/**
 * The five token columns plus the row count, SUMmed and aliased to the camelCase
 * names `GroupRow` (and therefore `costForTokens`) expects — the projection
 * every grouped aggregate in this file selects.
 *
 * ONE spelling, because it was seventeen. The columns, their aliases and the
 * `COUNT(*) AS messages` that rides with them are a contract with `addGroupRow`,
 * and a hand-copied projection that drops or misnames one of them does not fail:
 * `SUM(...)` lands as `undefined`, arithmetic on it yields NaN, and a panel shows
 * a blank cost instead of an error. Adding a sixth token type meant editing
 * seventeen literals in lockstep.
 *
 * `prefix` is the table alias for the queries that join (`"m."`); the
 * unqualified form is `TOKEN_SUM_SQL` below.
 */
function tokenSums(prefix = ""): string {
  const p = prefix;
  return (
    `SUM(${p}input) AS input, SUM(${p}output) AS output, ` +
    `SUM(${p}cache_read) AS cacheRead, SUM(${p}cache_write_5m) AS cacheWrite5m, ` +
    `SUM(${p}cache_write_1h) AS cacheWrite1h, COUNT(*) AS messages`
  );
}

/** `tokenSums()` for a single-table query. */
const TOKEN_SUM_SQL = tokenSums();
/** `tokenSums("m.")` for the queries that join `messages m` against something. */
const TOKEN_SUM_SQL_M = tokenSums("m.");
/**
 * The same five token columns RAW (no SUM, no count) — the one place rows cross
 * into JS un-aggregated (`sessionMessageRows`). Aliased identically, so a raw row
 * and a grouped row are the same shape to `costForTokens`.
 */
const TOKEN_COLS_SQL =
  "input, output, cache_read AS cacheRead, " +
  "cache_write_5m AS cacheWrite5m, cache_write_1h AS cacheWrite1h";

/** A per-(bucket, model) token-sum row as returned by the grouped queries. */
interface GroupRow {
  k: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  messages: number;
}

/**
 * Fold one grouped per-model token-sum row into a running Totals, applying the
 * pricing table. The single definition of the token-total/cost fold — every
 * grouped aggregate accumulates through here so a pricing or token-field
 * change reaches them all.
 */
function addGroupRow(t: Totals, r: Omit<GroupRow, "k">): void {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite5m += r.cacheWrite5m;
  t.cacheWrite1h += r.cacheWrite1h;
  t.totalTokens +=
    r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
  t.costUSD += costForTokens(r.model, r);
  t.messages += r.messages;
}

/**
 * The largest `limit` `sessions()` will accept, and the ceiling `/api/sessions`
 * clamps its `?limit=` to (`clampInt`, in `routes.ts`).
 *
 * A thousand is an order of magnitude above the largest page anything asks for:
 * the dashboard sends 200 (`PROJECT_SESSION_LIMIT`, `webclient.ts`), 50 is the
 * route's default for a bare `curl`, and the provider differential passes 40.
 *
 * IT IS A LIMIT, NOT A FALLBACK. Past it the store throws rather than quietly
 * folding every session, because the caller is HTTP query input and an
 * unclamped page size is two hazards at once: a bind list this build cannot
 * hold, and — behind the fold cache — a megabyte-scale cache entry per distinct
 * spelling of the number. Clamping once at the ingress and refusing anything
 * else is one defence instead of two.
 *
 * The bind bound, measured 2026-09-06 on bun 1.3.14 / SQLite 3.51.0: SQLite is
 * built here with `MAX_VARIABLE_NUMBER=500000`, but BUN's binding arity is
 * 16-bit — 65,535 holes bind, 65,536 fails with "expected 0 values, received
 * 65536" and 100,000 with "expected 34464" (i.e. mod 65,536). So the ceiling is
 * the driver's, not the engine's, and it is nowhere near 1,000 either way.
 */
export const SESSIONS_LIMIT_MAX = 1000;

/**
 * Tokens per model the price table does not know, over per-model group rows.
 *
 * Reads the five token columns rather than a `SUM(input + output + ...)` of its
 * own, which is what let this fold share `modelTotalRows` with `grandTotals`
 * instead of scanning the corpus a second time for the same numbers. Integers,
 * so the two spellings agree exactly and not merely to a tolerance.
 */
function unpricedTokens(rows: GroupRow[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const r of rows) {
    if (priceForModel(r.model)) continue;
    map.set(
      r.model,
      r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
    );
  }
  return map;
}

/** Per-project overview row (the dashboard's projects view). */
export interface ProjectSummary extends ProjectTotals {
  /** ISO timestamp of the most recent message in the project. */
  lastActivity: string;
  /** Distinct `session_id` count. */
  sessionCount: number;
  /** Hosts that contributed rows to this project (usually one). */
  hosts: string[];
  /** Cost since the start of the current local week. */
  costThisWeek: number;
}

/** A recent session with folded totals (the dashboard's detail view). */
export interface SessionSummary extends Totals {
  sessionId: string;
  project: string;
  lastActivity: string;
  firstActivity: string;
  hosts: string[];
  /** The session's DISPLAY name (`pickDisplayName`), if it has one. */
  title?: string;
}

/** One hour bucket of a session's usage (message-time UTC hour). */
export interface SessionHour {
  hour: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
}

/**
 * Everything the session drill-down page needs: the harvested title/creation
 * time, scope (project/hosts/activity span), folded totals, and the per-model,
 * per-hour, per-tag and per-agent-type slices — all scoped to one session.
 * `null` (server → 404) when the session has no messages.
 */
export interface SessionDetail {
  /**
   * `title` is the DISPLAY name (`pickDisplayName`); `renamed` says it is the
   * session's `/rename` name rather than its prompt title (true also when the
   * two are equal), which the page ranks above its ai-title and opening-prompt
   * headline. `createdAt` is the first prompt's time, null on a session the
   * store knows only by name.
   */
  meta: { title: string; renamed: boolean; createdAt: string | null } | null;
  project: string;
  hosts: string[];
  firstActivity: string;
  lastActivity: string;
  totals: Totals;
  models: ModelSplit[];
  hours: SessionHour[];
  skills: TagTotals[];
  mcp: TagTotals[];
  agents: AgentTypeTotals[];
}

/**
 * Where one session's MAIN-LOOP transcript lives on disk, for the on-demand
 * prompt reader (`/api/session-prompts`). `exists` answers "does this session
 * have any messages at all" (server → 404 when false) separately from `files`
 * being empty (a session made of subagent rows only, or one whose rows predate
 * `source_file`), which is a 200 with `reason: "no-transcript"`.
 */
/** One session that opened with a handoff prompt (typed or peer) — see `handoffRuns`. */
/** Where `planPathRowsSince` stopped, and what the table looked like there. */
export interface PlanPathWatermark {
  /** The highest `message_text` id read. */
  id: number;
  /** `COUNT(*)` of rows with `id <= this.id` — drops when a row below is deleted. */
  rowsUpTo: number;
  /** `uuid kind` of the row at `id`, `null` when there is none — changes when the id is reused. */
  rowAt: string | null;
}

function sameWatermark(a: PlanPathWatermark, b: PlanPathWatermark): boolean {
  return a.id === b.id && a.rowsUpTo === b.rowsUpTo && a.rowAt === b.rowAt;
}

export interface HandoffRun {
  sessionId: string;
  at: string;
  host: string;
}
/** How much of a handoff's opening `handoffRuns` compares. */
export const HANDOFF_RUN_PREFIX_CHARS = 200;

export interface SessionTranscriptFiles {
  exists: boolean;
  /** Distinct `source_file` paths, newest-activity first. May be relative. */
  files: string[];
  /**
   * ANY `source_file` of the session, main-loop or subagent, as a location
   * anchor: 123 real sessions have zero main-loop rows yet still have their
   * `<sessionId>.jsonl` on disk (the scanner read it but produced no
   * `agent_id IS NULL` usage rows). The server walks up from this path looking
   * for that file before it concludes `no-transcript`. Null only when the
   * session's rows predate `source_file`.
   */
  anySourceFile: string | null;
}

/** The `session_files` column list, spelled once for the three reads of it. */
const SESSION_FILE_COLS =
  "session_id, provider, host, agent_id, path, op, first_ts, last_ts, n";

/**
 * The two spellings a `session_files` timestamp is allowed to have, as SQLite
 * GLOB patterns — `YYYY-MM-DDTHH:MM:SSZ` and the same with milliseconds.
 *
 * GLOB, not LIKE: GLOB is case-sensitive and has character classes, and `.` is
 * an ordinary character in it. Both are module constants interpolated into one
 * query (`sessionPagesUnderRoot`), never a caller's value.
 */
const CANONICAL_TS_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z";
const CANONICAL_TS_MILLIS_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";

/**
 * The sessions that TOUCHED `bulk` or more distinct pages (`.md`/`.mdx`) through
 * a write or a bash command, over a CTE of `session_files` rows named `from` —
 * the fan-out discount's one definition, shared by the summary and sessions
 * forms of `/api/files`. Takes one `?` parameter: the threshold.
 *
 * DISTINCT is load-bearing: the primary key is (session_id, path, op), so one
 * session writing AND bashing one page is two rows and would otherwise count as
 * two pages. The extension filter is `substr`, not `LIKE`, which folds ASCII
 * case (see `sessionPagesUnderRoot`).
 */
const BULKY_SESSIONS_SQL = (from: string): string =>
  `SELECT session_id
     FROM ${from}
    WHERE op IN ('write', 'bash')
      AND (substr(path, -3) = '.md' OR substr(path, -4) = '.mdx')
    GROUP BY session_id
   HAVING COUNT(DISTINCT path) >= ?`;

/**
 * One PAGE of `sessionPagesUnderRoot` — a path with the newest touch of each op
 * that survived the fan-out discount, and how many sessions wrote it.
 *
 * The timestamps stay ISO here, as the column stores them; the route turns them
 * into epoch ms through the same zoned-instant guard every other instant on the
 * API goes through.
 */
export interface SessionPageRow {
  path: string;
  /** Newest qualifying `op = write` touch. Never null — a page without one is not a row. */
  writeTs: string;
  /** Newest qualifying `op = bash` touch, or null when the page has none. */
  bashTs: string | null;
  /** Distinct qualifying sessions that WROTE the page (reads and bash do not count). */
  sessions: number;
}

/** One file a session edited, for `sessionsUnderRoot` (ISO timestamps, as stored). */
export interface SessionWorkFile {
  path: string;
  /** Summed `n` of the session's `write` and `bash` rows on this path. */
  edits: number;
  firstTs: string;
  lastTs: string;
}

/** One session of `sessionsUnderRoot`. */
export interface SessionWorkRow {
  sessionId: string;
  provider: string;
  /** Span over ALL the session's write/bash rows under the prefix, before the `until` cut. */
  firstTs: string;
  lastTs: string;
  /** The session crossed the fan-out threshold (`BULKY_SESSIONS_SQL`). */
  bulk: boolean;
  files: SessionWorkFile[];
}

/** One `session_files` row as SQLite hands it back (snake_case columns). */
interface SessionFileSqlRow {
  session_id: string;
  provider: string;
  host: string;
  agent_id: string | null;
  path: string;
  op: string;
  first_ts: string;
  last_ts: string;
  n: number;
}

/**
 * The enrichment every session-provenance route attaches to a session id, so a
 * reader makes ONE call per page rather than one per session.
 *
 * `costUSD` is `sessionDetail`'s own arithmetic — see `sessionFacts`.
 */
export interface SessionFacts {
  sessionId: string;
  /** The DISPLAY name (`pickDisplayName`). */
  title: string | null;
  provider: string;
  hosts: string[];
  first: string;
  last: string;
  costUSD: number;
  messages: number;
  /**
   * The session's TOP PRICED model — the one carrying the most of `costUSD`.
   *
   * Cost, not message count: the question a provenance surface asks is "what
   * wrote this", and one opus turn outweighs fifty haiku ones. TIES ARE BROKEN
   * BY NAME, ascending, so the answer is a function of the rows rather than of
   * the order SQLite happened to return them — an all-unpriced session is $0
   * across every model and would otherwise report whichever row arrived first.
   * BY CODEPOINT, not `localeCompare`: that comparison is ICU collation, so its
   * answer depends on the server's locale — it orders `a` before `B` where a
   * codepoint compare orders `B` first — and a fact route must not report a
   * different model because the process was started with a different `LANG`.
   * Null only for a session with no `messages` rows at all, which every caller
   * already reports as `missing`.
   */
  model: string | null;
  /**
   * What this session spent BELOW the main loop — every message carrying an
   * `agent_id`, summed with the same per-model arithmetic as `costUSD`.
   *
   * "Delegated", not "review": every dispatch counts, implementers included. A
   * PART of `costUSD` and never a second total — EXCEPT where the part is the
   * whole, which is a real shape and not a hypothetical: a session none of whose
   * ingested rows is a main-loop row reports `delegatedCostUSD === costUSD`.
   * Measured on the production corpus (2026-09-16): 123 sessions, all of them
   * `claude`, whose only ingested source files are `subagents/agent-*.jsonl` —
   * the main-loop transcript of such a session was never ingested here. So a
   * client may render this as a share of `cost` but must not ASSERT it is a
   * strict one.
   *
   * A session that dispatched nothing reports 0, which is the true answer and
   * not a missing one.
   */
  delegatedCostUSD: number;
}

/** One merge a session performed, folded per (session, repo, pr_number). */
/**
 * A numberless `merge-cmd`'s `verb-flags` quote — the PR node ids its whole
 * command named (v31) — selected beside a `pipeline_merge_event e` row for
 * `resolveNodeIdMerges`. NULL on every other row, so the subquery runs only
 * where it can matter.
 */
const NUMBERLESS_FLAGS_COL = `CASE WHEN e.pr_number IS NULL AND e.kind = 'merge-cmd' AND e.tool_use_id <> ''
              THEN (SELECT f.quote FROM pipeline_event f
                     WHERE f.kind = 'verb-flags' AND f.tool_use_id = e.tool_use_id LIMIT 1) END AS flags`;

export interface SessionMergeRow {
  sessionId: string;
  repo: string;
  prNumber: number | null;
  /** The merge EVENT's timestamp — see `mergesForSessions` for why not confirmed_at. */
  mergedAt: string;
  /** From `merge_confirm`; null means UNCONFIRMED, never "no subject". */
  subject: string | null;
  /** The merge command's own tool_result said it merged. */
  mergeOk: boolean;
  /**
   * The merge command's own result said it was ENQUEUED (markers v27), and no
   * attempt of the group merged outright. Not a landing: `subject` (a
   * confirmation) is what says it landed.
   */
  queued: boolean;
  /**
   * WHICH MARKER KIND this folded row was built from, `PipelineMerge.via`'s
   * precedence: `merge-cmd` when any event of the group is one, and
   * `squash-composed` only when none is.
   *
   * Not in any response — it is how `?prs=` picks ONE row per (session, PR)
   * when a merge was recorded under two repo spellings: the command that RAN is
   * a better answer to "who merged this PR" than the message that was composed.
   */
  via: "merge-cmd" | "squash-composed";
}

/** Per-model token/cost split for the project detail view. */
export interface ModelSplit {
  model: string;
  totalTokens: number;
  costUSD: number;
  messages: number;
  /** False when the model has no pricing (its cost is $0 and unpriced). */
  priced: boolean;
}

/** Token+cost usage for one model (a leaf of the project×model breakdown). */
export interface ModelUsage {
  model: string;
  tokens: number;
  costUSD: number;
}

/**
 * One `(project, model, host)` rollup row for the Prometheus exporter: per-type
 * token sums plus the pricing-folded cost for that model.
 * Cumulative-from-SQLite; the sum of these equals `grandTotals`.
 */
export interface MetricsRow {
  project: string;
  model: string;
  host: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Pricing-folded USD cost for this group (0 for unpriced models). */
  costUSD: number;
}

/** Bucket label for rows not attributed to any subagent (the main loop). */
export const MAIN_SESSION_AGENT = "(main session)";
/** Bucket label for subagent rows whose type link was never found. */
export const UNLINKED_AGENT = "(unknown agent)";
/**
 * Sentinel "parent model" for delegation rows that cannot be attributed to a
 * real parent: rows whose session has no main-loop
 * row to derive a parent model from (orphaned agent transcripts, older data),
 * and rows with a NULL `session_id`. Kept as an explicit bucket so unattributed
 * spend is always visible, never silently folded into a real parent.
 */
export const UNATTRIBUTED_PARENT = "(unattributed)";

/**
 * Separator for in-memory composite map keys (e.g. `hour + SEP + project`).
 * NUL is the one byte that cannot occur in a project path, so the key stays
 * unambiguous for paths containing any other character.
 *
 * MUST stay a `\u0000` escape: a literal NUL byte in the source makes git
 * classify this file as binary, which silently breaks `git diff` on it and
 * makes `grep`/`rg` return nothing for the whole file.
 */
const KEY_SEP = "\u0000";

/**
 * Token/cost totals for one subagent type (or the main-session / unlinked
 * buckets). Like the built-in /usage insights this is a slice of overall
 * usage, but with real pricing-folded dollars.
 */
export interface AgentTypeTotals extends Totals {
  agentType: string;
}

/**
 * One line of a campaign's DISPATCH CENSUS: an agent type, how many subagents
 * of it the session dispatched, and what they cost. See `campaignUsage` for why
 * there is no effort column and never will be one.
 */
export interface CampaignCensusRow {
  agentType: string;
  /** Distinct `agent_id`s of this type in the session. */
  dispatches: number;
  /** The models these dispatches ran on, most tokens first. Usually one. */
  models: string[];
  /**
   * The WEIGHTS `models` is sorted by: tokens per model.
   *
   * Carried rather than derived-and-discarded because this row gets FOLDED —
   * `src/planrollup.ts` merges one plan's census across several sessions — and a
   * fold that has only the two orderings can concatenate them but cannot sort
   * the result. It did concatenate, in leg order, which put a 200-token model
   * ahead of a 2M-token one on a field documented "most tokens first".
   */
  modelTokens: Record<string, number>;
  totalTokens: number;
  costUSD: number;
}

/** One campaign session's whole-session spend and its dispatch census. */
export interface CampaignUsage {
  /** The WHOLE session — main loop included, which the census excludes. */
  totals: Totals;
  census: CampaignCensusRow[];
}

/**
 * One session's dispatch census AND its dispatch LABELS — the plan join's round
 * and step source. The census half is resolved exactly the way `campaignUsage`
 * and `agentTypeTotals` resolve it, so the plan page cannot invent a third
 * vocabulary for what a dispatch was called.
 */
export interface PlanDispatchRow {
  sessionId: string;
  /** `COALESCE(agent_types.agent_type, AGENT_LINK_LATEST.agent_type)`. */
  agentType: string | null;
  /** The Task `description` the orchestrator wrote, when there was one. */
  description: string | null;
  /** The dispatched agent's first message — when it was launched. */
  at: string;
}

/**
 * One dispatch, with its MONEY — `PlanDispatchRow` plus the `agent_id` it is
 * keyed on and what it cost. See `planDispatchSpend`.
 */
export interface PlanDispatchSpendRow extends PlanDispatchRow {
  /** The dispatched agent. Part of the row's identity, unlike in `planDispatches`. */
  agentId: string;
  /** Priced with `costForTokens`, summed across every model the dispatch ran on. */
  costUSD: number;
}

/**
 * `planDispatchSpend`'s order: launch time, then `agent_id`, then session — the
 * last only breaks the tie of one agent id in two sessions at one instant, which
 * left the order to SQLite. Exported so the per-session memo, which concatenates
 * cached sessions, sorts with the same rule.
 */
export function compareDispatchSpend(a: PlanDispatchSpendRow, b: PlanDispatchSpendRow): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.agentId !== b.agentId) return a.agentId < b.agentId ? -1 : 1;
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
  return 0;
}

/**
 * What one subscriber of `SqliteStore.subscribeSessionDirt` has been told since
 * it last drained: sessions whose `messages` rows changed (old AND new
 * `session_id` of a moved row) and agents whose `agent_links`/`agent_types`
 * rows changed. Mutated by the store, drained by the memo.
 */
export interface SessionDirtSink {
  sessions: Set<string>;
  agents: Set<string>;
}

/** One session's span and spend, for the plan join's leg rollups. */
export interface PlanSessionAggregate {
  sessionId: string;
  project: string;
  host: string;
  startedAt: string;
  endedAt: string;
  costUSD: number;
  totalTokens: number;
}

/**
 * Token/cost totals for one tag name (a skill or an MCP server). Overlapping
 * slices — a message can carry several tags — so these do NOT sum to the
 * grand total, unlike the agent-type partition.
 */
export interface TagTotals extends Totals {
  name: string;
}

/** One project's recent usage, split by model. */
export interface ProjectModelUsage {
  project: string;
  tokens: number;
  costUSD: number;
  /** Per-model split within this project, cost-desc. */
  byModel: ModelUsage[];
}

/**
 * Recent usage over a rolling window, broken down by project and — within each
 * project — by model. Answers "which project is burning too much, on which
 * model", the project dimension Grafana/OTel lacks.
 */
export interface RecentUsage {
  window: { sinceIso: string; nowIso: string; windowMinutes: number };
  /** Projects with activity in the window, cost-desc. */
  projects: ProjectModelUsage[];
  /** Window totals per model — backs the shared color legend, cost-desc. */
  models: ModelUsage[];
}

/** Per-model token/cost usage within one time bucket (keyed by model id). */
export interface BucketModelUsage {
  tokens: number;
  costUSD: number;
}

/** One dense time bucket of the by-model series (idle buckets carry `{}`). */
export interface ModelSeriesBucket {
  /** ISO of the bucket start (its floor origin). */
  start: string;
  /** Per-model token/cost sums for rows in `[start, start + bucketMinutes)`. */
  models: Record<string, BucketModelUsage>;
  /**
   * Bucket-level aggregates across all models, for the burn-rate stat row:
   * message count and the three token components the
   * cache-hit / output-share stats need. Per-bucket (not window-level) so the
   * client can drop the trailing still-filling buckets before rate-averaging.
   * `input`/`output`/`cacheRead` use the same names as `TokenCounts`; the full
   * token total and cost are still derivable by summing `models`. Idle buckets
   * carry zeroes.
   */
  messages: number;
  input: number;
  output: number;
  cacheRead: number;
}

/**
 * A dense, oldest→newest by-model time series over `[sinceIso, untilIso]`,
 * bucketed by `bucketMinutes`. Empty buckets are emitted (`models = {}`) so the
 * stacked-column chart draws uniform columns with visible idle gaps, not a
 * compressed axis.
 */
export interface RecentModelSeries {
  bucketMinutes: number;
  buckets: ModelSeriesBucket[];
  /**
   * Window totals per model, cost-desc — same convention as `RecentUsage.models`.
   * The server owns model ordering so the client's legend and column stacking
   * order stay identical without re-folding the buckets.
   */
  models: ModelUsage[];
}

/**
 * What `takeMessagesWriteMark` reports about writes to `messages` — see that
 * method for the contract. `oldestWriteMs` is `+Infinity` when this process has
 * written nothing since the previous mark.
 */
export interface MessagesWriteMark {
  seq: number;
  oldestWriteMs: number;
  dataVersion: number;
}

/**
 * One usage row as the concurrency span rule sees it (`activityRows`): who was
 * working (`actor`), whether that actor is a subagent (`isAgent`, 0/1 as SQLite
 * returns it — there is no BOOLEAN), and when. Nothing else — no tokens, no
 * cost, no ids beyond the composite actor key.
 */
export interface ActivityRowRecord {
  actor: string;
  isAgent: number;
  timestamp: string;
}

/**
 * One `parentModel → childModel` attribution of usage. Extends `Totals` so it
 * carries the full per-type token sums, the folded
 * cost, and the message count. `isSelf` (not `childModel === parentModel`) marks
 * the "kept for itself" slice — the parent's own main-loop spend. Everything
 * else is a delegation to `childModel`, INCLUDING a same-model subagent
 * (`childModel === parentModel` with `isSelf === false`): a session whose main
 * loop and its subagents all run the same model still delegated, and the two
 * `parent → parent` rows (`isSelf` true vs false) are kept distinct so that
 * spend is not silently folded into "own". `parentModel === UNATTRIBUTED_PARENT`
 * is the unattributable bucket (see that constant; always `isSelf === false`).
 * Not pre-sorted — the server groups these into per-parent stacks.
 */
export interface DelegationRow extends Totals {
  parentModel: string;
  childModel: string;
  /** True only for the main-loop "kept for itself" slice, never a subagent row. */
  isSelf: boolean;
}

/**
 * One horizontal bar of the per-session waterfall:
 * the main loop, or one subagent, folded across every model it used within the
 * session. `model` is the span's DOMINANT model (max cost, same convention as
 * `delegationByModel`) — enough color for v1 without a per-model sub-split.
 */
export interface TimelineSpan {
  /** null for the main-loop span; the subagent's `agent_id` otherwise. */
  agentId: string | null;
  /** Resolved subagent type via agent_links; null when unlinked (render as unknown). */
  agentType: string | null;
  /** Innermost open skill at launch (agent_links.skill); null when none. */
  skill: string | null;
  /** Dominant (max-cost) model across the span's rows. */
  model: string;
  /** First message time of the span (ISO8601 UTC). */
  startIso: string;
  /** Last message time of the span; equals startIso for a single-message span. */
  endIso: string;
  costUSD: number;
  totalTokens: number;
  messages: number;
  /**
   * The `wf_…` workflow this subagent was spawned inside, derived from its
   * transcript path (`…/subagents/workflows/wf_x/agent-y.jsonl`); null for a
   * plain subagent and for the main-loop span.
   *
   * Deliberately the ONLY thing published from the resolved source file — the
   * path itself stays store-internal (the API is unauthenticated,
   * and filesystem layout is not the client's business).
   */
  workflowId: string | null;
}

/** `…/subagents/workflows/wf_<id>/agent-<x>.jsonl` → the `wf_<id>` segment. */
const WORKFLOW_DIR_RE = /\/workflows\/(wf_[^/]+)\//;

/** The `wf_…` id a transcript path sits under, or null. Exported for tests. */
export function workflowIdFromPath(file: string | null): string | null {
  return (file && WORKFLOW_DIR_RE.exec(file)?.[1]) || null;
}

/**
 * A subagent's own transcript is `agent-<id>.jsonl` in THREE observed layouts:
 * session-nested (`…/<sessionId>/subagents/`), workflow-nested
 * (`…/subagents/workflows/wf_<id>/`) and flat project-level (`…/<project>/`,
 * ~8% of agents). Only the BASENAME is common to all three, so detection is by
 * basename — a `/subagents/` path test misses the flat layout entirely.
 *
 * Looser than `agentIdFromPath` (parse.ts) on purpose — see the rundown of the
 * four rules there. This one only classifies a file; it never names an owner,
 * so it does not need the directory the way scan-time attribution does.
 */
export const AGENT_FILE_RE = /(^|\/)agent-[^/]+\.jsonl$/;

/**
 * The SQL form of `AGENT_FILE_RE`: an aggregate that prefers a subagent's OWN
 * transcript over any other file its rows were seen in. SQLite's LIKE has no
 * regex, so this is the loosest of the ownership rules (see `agentIdFromPath`
 * in parse.ts) — but the leading `/` is load-bearing: the unanchored
 * `'%agent-%.jsonl'` also matches 37 real MAIN transcripts whose project
 * directory is named after an agent worktree.
 *
 * Takes the column so a joined query can qualify it (`m.source_file`) without
 * string-surgery on the fragment.
 */
function agentFileCase(col = "source_file", providerCol = "provider"): string {
  // THE PROVIDER GUARD LIVES IN THE HELPER, not only at the call sites, and
  // that is deliberate: every path this aggregate can return is a Claude JSONL
  // transcript, so "claude-only" is a property of the EXPRESSION rather than of
  // the four queries that use it. It is also the ONLY scoping available to
  // `sessionTimeline`, which is a SPLIT and must stay provider-blind in its row
  // set — a WHERE there would 404 the timeline of every foreign session.
  //
  // The other three callers (`sessionAgentSourceFile`, `sessionAgentFiles`,
  // `liveAgentFiles`) repeat the predicate in their WHERE, and for two of them
  // that copy is REDUNDANT rather than load-bearing — stated because a mutation
  // check proves it: their only provider-sensitive output is this column, and
  // `HAVING file IS NOT NULL` already drops any group whose file this guard
  // NULLed, so removing their WHERE alone changes nothing. (Removing BOTH does,
  // and is caught.) `sessionAgentSourceFile` is the exception: its `COUNT(*)`
  // doubles as a membership check, so its WHERE genuinely decides null-vs-path.
  return `MAX(CASE WHEN ${providerCol} = 'claude' AND ${col} LIKE '%/agent-%.jsonl' THEN ${col} END)`;
}

/**
 * How many `(session, agent)` pairs `liveAgentFiles` will put in one statement.
 *
 * A FAIL-SAFE, NOT A BUDGET: it is deliberately far above anything this corpus
 * has produced (the busiest whole day was 79 pairs across 8 sessions, and the
 * largest single session ever run here had 363 agents), and far below where
 * binding breaks (32,767 pairs / 65,534 binds is fine; 32,768 wraps the count
 * and throws `expected 0 values, received 65536`). 4,000 pairs is 8,000 binds —
 * an 8x margin under the wrap, and 11x over the biggest session — so in normal
 * operation there is exactly one statement and this constant is invisible.
 *
 * It sits at 4,000 rather than a tidy 200 for a cost reason specific to this
 * query: `liveAgentFiles` is bounded by the SESSIONS in the list, not the pair
 * count (each distinct session is walked whole), so a session split across two
 * chunks is walked TWICE. A chunk that cannot hold the largest session anyone
 * has run turns the fail-safe into a cost multiplier on exactly the pathological
 * fan-out it exists for.
 */
export const LIVE_AGENT_FILES_CHUNK = 4000;

/**
 * Split a pair list into statement-sized chunks WITHOUT splitting a session
 * across two of them where that can be avoided.
 *
 * Grouping first is the whole point — see `LIVE_AGENT_FILES_CHUNK`. A session
 * is walked once per chunk it appears in, so packing whole sessions keeps the
 * chunked query's cost identical to the single-statement one it replaces. The
 * only case that still splits is a single session with more than `max` live
 * agents, which needs 4,000 subagents alive at once inside one session.
 */
function chunkPairsBySession<T extends { sessionId: string }>(pairs: T[], max: number): T[][] {
  const size = Math.max(1, max);
  if (pairs.length <= size) return [pairs];
  const bySession = new Map<string, T[]>();
  for (const p of pairs) {
    const seen = bySession.get(p.sessionId);
    if (seen) seen.push(p);
    else bySession.set(p.sessionId, [p]);
  }
  const chunks: T[][] = [];
  let current: T[] = [];
  for (const group of bySession.values()) {
    // Start this session in a fresh chunk rather than straddling two.
    if (current.length && current.length + group.length > size) {
      chunks.push(current);
      current = [];
    }
    for (const p of group) {
      current.push(p);
      if (current.length >= size) {
        chunks.push(current);
        current = [];
      }
    }
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/**
 * The ONE way to reach `agent_links` from a per-`agent_id` query.
 *
 * THE RULE, stated exactly: the latest whole row per `agent_id` **among the rows
 * that say something** — `MAX(rowid)` over the rows with at least one non-null
 * payload column. Two properties, and the second is not free:
 *
 *   - WHOLE ROW, so `agent_type`, `skill` and `description` always come from the
 *     same launch. Three of the four call sites used to dedup with a per-COLUMN
 *     `MAX()`, which answers each column independently (it will happily pair one
 *     launch's `agent_type` with another's `description`) and, being `MAX()` over
 *     text, is LEXICOGRAPHIC — it picked whichever value sorted highest, never
 *     the newest. `liveSessionAgents` already had the whole-row form; the other
 *     three now share it rather than re-deriving it differently.
 *   - NULL-TOLERANT on the row level. `upsertLink` writes an all-null payload
 *     when a result half arrives before (or without) its launch half — 77 such
 *     rows on the 2026-08-03 snapshot. A plain `MAX(rowid)` would let one of
 *     those, landing after a real launch row for a resumed agent, blank the
 *     agent out: "(unknown agent)" on the bar and dropped from the skill totals.
 *     The payload predicate is what stops an empty row from erasing a full one.
 *
 * What it deliberately does NOT do is restore the per-column null-tolerance of
 * the old form. If the newest informative launch carries `agent_type` but no
 * `skill`, the answer is a null skill, not the previous launch's — a relaunch
 * outside a skill span is not still inside the old one, and carrying that value
 * forward is exactly the cross-launch mixing the whole-row rule exists to stop.
 *
 * rowid order is insertion order, and an upsert on an existing `tool_use_id`
 * keeps its rowid, so a re-written half does not jump the queue.
 *
 * SHAPE IS LOAD-BEARING, not stylistic. The equivalent-looking `WHERE rowid IN
 * (SELECT MAX(rowid) … GROUP BY agent_id)` does not materialize: SQLite plans it
 * as a `LIST SUBQUERY` re-evaluated per outer row, and `/api/agents` over the
 * 315k-row 2026-08-03 snapshot went from 0.3 s to **84 s** — on bun:sqlite's
 * synchronous handle, which means 84 s of stalled `/metrics` and a skipped
 * ingest tick. The JOIN form below plans as `MATERIALIZE` (asserted in
 * store.test.ts, which is why this constant is exported).
 *
 * Measured on the 2026-08-03 snapshot before switching: 1 of ~5.8k linked
 * agents had a second link row, and this rule and the old one disagreed on
 * nothing — the `/api/agents` and `/api/tags?kind=skill` answers came back
 * byte-identical.
 */
export const AGENT_LINK_LATEST = `(SELECT l.agent_id AS agent_id,
                           l.agent_type AS agent_type, l.skill AS skill,
                           l.description AS description
                    FROM agent_links l
                    JOIN (SELECT agent_id, MAX(rowid) AS mr
                          FROM agent_links
                          WHERE agent_id IS NOT NULL
                            AND (agent_type IS NOT NULL OR skill IS NOT NULL
                                 OR description IS NOT NULL)
                          GROUP BY agent_id) t ON l.rowid = t.mr)`;

/**
 * Cost difference below which two projects count as equally expensive. A
 * hundred-millionth of a cent: smaller than any real price difference, larger
 * than the float error of summing a few thousand per-model costs.
 */
const COST_EPSILON = 1e-9;

/**
 * The project ONE session is displayed under: the project its rows spent the
 * most MONEY in, folded per model through the pricing table.
 *
 * There is exactly one rule because there used to be two, and on the 2026-08-03
 * snapshot (~17.4k sessions, 109 of them carrying rows from more than one
 * project — a `cd` mid-session, a nested `.claude/skills` dir the scanner
 * attributes separately) they disagreed for 100 of them, because:
 *
 *   - the session LIST took the bare `m.project` of whichever `(session, model)`
 *     group row SQLite happened to emit first — arbitrary, and not even stable
 *     against a query-planner change;
 *   - the session DETAIL took `MAX(project)`, i.e. the alphabetically greatest
 *     path, which systematically prefers the deeper nested directory
 *     (`…/acme-console/frontend` over `…/acme-console`).
 *
 * Max cost is the rule a human would give: the project a session was ABOUT is
 * the one it burned its budget in. Tie-break on tokens, then on the project
 * string, so a session with two genuinely equal halves still renders the same
 * thing on every request.
 *
 * The tie is decided at `COST_EPSILON`, not at float equality, and that is what
 * makes the TOKEN tie-break reachable at all. `costForTokens` returns 0 for a
 * model with no pricing entry — every new model id is unpriced for the days
 * between its launch and a pricing update — so a session split across two
 * projects that both ran only that model has two zero costs, and exact `===` on
 * two independently-summed floats is not a comparison to bet the answer on.
 * Under epsilon they compare equal and the tokens (which are always real)
 * decide, instead of insertion order deciding.
 *
 * Blast radius, measured 2026-08-03: ~87 sessions change what the detail page
 * shows, 25 change what the list shows (re-measured post-epsilon). Those
 * numbers move with the corpus — a measurement of one day, not an invariant.
 */
function dominantProject(
  rows: ReadonlyArray<{ project: string; model: string } & TokenCounts>,
): string {
  const cost = new Map<string, { cost: number; tokens: number }>();
  for (const r of rows) {
    let acc = cost.get(r.project);
    if (!acc) cost.set(r.project, (acc = { cost: 0, tokens: 0 }));
    acc.cost += costForTokens(r.model, r);
    acc.tokens +=
      r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
  }
  let best = "";
  let bestAcc = { cost: -Infinity, tokens: -Infinity };
  for (const [project, acc] of cost) {
    const delta = acc.cost - bestAcc.cost;
    if (
      delta > COST_EPSILON ||
      (Math.abs(delta) <= COST_EPSILON &&
        (acc.tokens > bestAcc.tokens ||
          (acc.tokens === bestAcc.tokens && project < best)))
    ) {
      best = project;
      bestAcc = acc;
    }
  }
  return best;
}

/**
 * The waterfall for one session: the main-loop span plus one span per subagent.
 * `main` is null for a 100%-subagent session (orphaned agent transcripts); the
 * whole thing is null for an empty/missing session (server → 404).
 */
export interface SessionTimeline {
  main: TimelineSpan | null;
  /** One span per distinct subagent agent_id, sorted by startIso. */
  agents: TimelineSpan[];
}

/**
 * One raw usage row of a session, narrowed to what per-prompt cost bucketing
 * needs (`sessionMessageRows`). Deliberately NOT a general row shape: no ids,
 * no paths, no project/host — just a timestamp to bucket by, the model to price
 * with, the main-vs-agent discriminator and the five token counters.
 */
export interface SessionMessageRow extends TokenCounts {
  /** ISO8601 UTC, the bucket key. */
  timestamp: string;
  model: string;
  /** null = main loop; a subagent's `agent_id` otherwise. */
  agentId: string | null;
}

/**
 * One recently-active subagent of a live session (`liveSessionAgents`), as the
 * LIVE panel's chips render it.
 *
 * Deliberately raw: it carries the two TIMESTAMPS and the `finished` fact, and
 * makes no running/just-finished/dropped verdict. That verdict needs the
 * server's clock and the per-host signal-lag allowance (livestate.ts), neither
 * of which the store has any business knowing.
 */
export interface LiveAgent {
  sessionId: string;
  agentId: string;
  /** Resolved type, or null in the seconds before the agent's first row lands. */
  agentType: string | null;
  /** Skill span the launch happened inside (from the link half), if any. */
  skill: string | null;
  /**
   * What the launching call said this agent was for ("review:correctness"),
   * from the same link half. Null for every agent launched before the column
   * existed (it is forward-only, never backfilled) and for one whose launch
   * carried no description — and, until it returns, for a SYNCHRONOUS agent:
   * the description is on the launch line keyed by `tool_use_id`, and the
   * `agent_id` that joins it here only arrives on the result line. An async
   * fan-out writes both at launch, so it is labelled from the first second.
   */
  description: string | null;
  /** Dominant (max-cost) model across the agent's rows. */
  model: string;
  startedAt: string;
  /** MAX(timestamp) — how recently this agent wrote anything. */
  lastActivityIso: string;
  totalTokens: number;
  costUSD: number;
  /**
   * When the parent transcript recorded this agent RETURNING, or null while it
   * is (as far as anything here knows) still going. Compared against
   * `lastActivityIso` rather than trusted outright — an agent resumed after a
   * notification writes rows AFTER its recorded finish.
   */
  finishedAt: string | null;
}

/**
 * THE DISPLAY-NAME RULE (Rune, 2026-10-18): a session shows its `/rename` name
 * UNLESS that name is a folder name, in which case it shows its prompt title.
 *
 * A folder name is what the CLI names a session by default at launch
 * (`muninn`, `meadow-e2e-tests`), or a sibling checkout's name — d210dd35 in
 * meadow-e2e-tests is named `meadow-api`. Measured on the 2026-10-18 corpus:
 * 87 of 419 named sessions carry one, and 59 of those have a prompt title the
 * name would have replaced. A folder name never shows, not even on a session
 * with no prompt title: that session is untitled.
 *
 * `renamed` is true when the name is what shows — also when it happens to equal
 * the prompt title, so a reader can rank it above other headline sources.
 */
export function pickDisplayName(
  customTitle: string | null,
  title: string | null,
  isFolderName: FolderNameTest,
): { name: string | null; renamed: boolean } {
  const name = nonFolderName(customTitle, isFolderName);
  return name === null ? { name: title, renamed: false } : { name, renamed: true };
}

/** Is this name (trimmed, case-folded) the basename of a known folder? */
export type FolderNameTest = (name: string) => boolean;

/**
 * A live session's title, for the live panel and the notifier: the heartbeat's
 * `session_name`, then the hook's session title, then the stored display name.
 * The first two are live (a `/rename` shows before any ingest), but they carry
 * the RAW name, so a folder name in either falls through to the next source,
 * as `pickDisplayName` would rule.
 */
export function liveSessionTitle(
  live: { sessionName?: string | null; eventTitle?: string | null },
  isFolderName: FolderNameTest,
  stored?: string | null,
): string | null {
  return (
    nonFolderName(live.sessionName, isFolderName) ??
    nonFolderName(live.eventTitle, isFolderName) ??
    stored ??
    null
  );
}

/** One session's `pickDisplayName` verdict, with the raw prompt title beside it. */
export interface SessionNames {
  name: string | null;
  renamed: boolean;
  promptTitle: string | null;
}

/**
 * `name` trimmed, or null when it is blank or a folder name — the half of
 * `pickDisplayName` that the live panel applies to the heartbeat's
 * `session_name` and the hook's session title, which carry the raw name.
 */
export function nonFolderName(
  name: string | null | undefined,
  isFolderName: FolderNameTest,
): string | null {
  const s = name?.trim();
  return s && !isFolderName(s) ? s : null;
}

/** File each confirmation of a moved checkout under the repo it is of, by its merge time, in place. */
function splitFormerConfirms(confirms: LedgerConfirm[], former: ReturnType<typeof formerRepoKeyer>): void {
  for (const c of confirms) c.project = former(c.project, c.mergedAt ?? c.confirmedAt);
}

/** A folder name's comparison key: basename of a path or `owner/repo`, case-folded. */
export function folderKey(path: string): string {
  const s = path.trim().replace(/\/+$/, "");
  return s.slice(s.lastIndexOf("/") + 1).trim().toLowerCase();
}

export interface SqliteStoreOptions {
  /**
   * Repo keys and checkouts (`cfg.repoPaths`, derived entries included). Their
   * basenames join `messages.project`'s as folder names for the display-name
   * rule (`pickDisplayName`); nothing else reads them here.
   */
  repoPaths?: Readonly<Record<string, string>>;
  /** `cfg.formerRepos`: the ledger reads below split a moved checkout's merges by it. */
  formerRepos?: FormerRepos;
  /** Overrides the `host` column default (this machine's short hostname). */
  host?: string;
  /**
   * Every host label this DB may contain — `knownHostsFromConfig(cfg)`. When
   * set, `upsert` THROWS on a row carrying anything else instead of storing it.
   *
   * `messages.host` is the column whose corruption no total can see: re-ingest
   * is idempotent on `(message_id, request_id)`, so a row that comes back under
   * a different label keeps every number and merely moves between series — which
   * is why the 2026-07-07 relabelling was found in Grafana and not in a sum.
   * A wrong label can only enter through a wrongly-configured root, and that is
   * a thing worth failing an ingest over rather than half-applying.
   *
   * Omitted (tests, and any ingest with no config behind it) disables the check.
   */
  knownHosts?: readonly string[];
  /**
   * Absolute base for the one-time path-absolutization migration —
   * `cfg.baseDir`, the config file's own directory.
   *
   * REQUIRED for that migration to run: without it the migration declines,
   * leaves `user_version` below its own number and retries at the next open. It
   * must never guess, and specifically must never fall back to the process cwd:
   * rewriting 25.8k stored keys against a base that depends on somebody's shell
   * is how a cursor set gets invalidated and a full re-read rewrites history.
   */
  pathBase?: string;
  /**
   * The directories this run is entitled to store keys under — the scan roots
   * plus the Codex rollout root plus the opencode database's directory.
   *
   * The second half of the path guard. `pathBase` establishes that a key is
   * ABSOLUTE; this establishes that it is absolute *somewhere this process was
   * actually asked to read*.
   *
   * WHAT THE GAP IS, precisely — it is narrower than "a run from a second
   * checkout", which is what this comment used to claim. The roots come from the
   * run's own `resolveRoots`, and a scanner only emits keys built from the roots
   * it was handed, so for every CLI invocation containment holds by
   * construction; an `ingest` from `…/claude-usage-pr1` passes that tree as its
   * own root and is accepted (built and measured). What this refuses is a key
   * that reaches `upsert`/`set` from OUTSIDE the roots the run was given — a
   * scanner bug, a source wired in without its directory joining the union, a
   * caller storing keys it did not scan. The foreign-checkout spelling is still
   * caught the way it always was: after the fact, by `warnForeignCheckoutKeys`.
   *
   * OPT-IN, exactly like `knownHosts` and `pathBase`: omitted (`report`, the
   * backfill scripts, and every test store that is not specifically about this
   * guard) it is not checked at all.
   *
   * Both sides are normalized before comparison (`.`/`..` resolved lexically,
   * repeated separators collapsed, trailing ones stripped — see
   * `normalizePathSpelling`) and matched on a separator boundary, so a root
   * written `/root/` or `/a/b/../c` still matches its own keys under either
   * scanner's spelling, and `/a/bcd` is not accepted under `/a/b`. A root of
   * `""` or `/` is refused outright: it would accept everything.
   */
  roots?: readonly string[];
  /**
   * Sink for the one line the store emits at open — the per-host row histogram
   * (see `hostHistogram`). Injected rather than `console.log`ged so the CLI gets
   * it and the ~2,000 stores the test suite opens stay silent.
   *
   * That histogram is the pre-flight the `migrateSessionMeta` comment has
   * demanded since 2026-07-07 and nothing printed: the labels a migration is
   * about to re-read history under, said out loud BEFORE it does.
   */
  onOpenLog?: (line: string) => void;
  /**
   * SQLite page cache for this connection, in KiB — `PRAGMA cache_size` with a
   * negative (memory-sized, not page-counted) argument. Omitted keeps SQLite's
   * own default, which on THIS build is 2,000 PAGES at a 4,096-byte page —
   * about 8 MB, not the 2 MB the familiar `-2000` spelling would mean
   * (`DEFAULT_CACHE_SIZE=2000`, `DEFAULT_PAGE_SIZE=4096` in `compile_options`,
   * measured 2026-09-06).
   *
   * A POSITIVE INTEGER, or omitted. Anything else throws: the value is
   * interpolated into a PRAGMA (which takes no bind parameter), and a fraction
   * or a float too large for an int is a silent `cache_size = 0` — SQLite reads
   * that as "use the compiled default", so a typo would look exactly like
   * success.
   *
   * OPT-IN, AND ONLY THE DASHBOARD OPTS IN (`serve`, via `openStore`). The
   * dashboard is one long-lived process answering repeated whole-corpus folds
   * over a 725 MB database, so the pages it reads for one route are the pages
   * the next route wants; a CLI `ingest`, a one-shot script and the ~2,000
   * stores the test suite opens are none of those, and handing each of them a
   * three-figure-megabyte budget would be a cost with no reader.
   *
   * MEASURED, not guessed, and the SIZE is chosen against RSS as much as against
   * latency — the table is at `SERVE_PAGE_CACHE_KIB` in `main.ts`, which is the
   * one caller. It is a CEILING rather than an allocation: SQLite grows the
   * cache as pages are read, which is why the RSS column of that table is
   * "after the sequence" and not "at boot".
   */
  pageCacheKiB?: number;
}

/**
 * Where a migration runs relative to `SCHEMA`.
 *
 * `pre-schema` exists for the migrations whose TRIGGER is the absence of a table
 * or column that `SCHEMA`'s `CREATE ... IF NOT EXISTS` would silently
 * materialize — run them after it and they can never observe the old DB they
 * were written for. `post-schema` is for the ones that ALTER a table `SCHEMA`
 * may have had to create first. Both facts used to live only in prose at the top
 * of each method, and the call order in the constructor was the only thing
 * enforcing them.
 */
type MigrationPhase = "pre-schema" | "post-schema";

interface Migration {
  /** `PRAGMA user_version` this migration raises the DB to. Ascending, gapless. */
  version: number;
  /** Short name, for the decline message. */
  name: string;
  phase: MigrationPhase;
  /**
   * Apply it. Returns whether the DB is now AT this version — false means
   * "declined, ask me again next open", which pins the stamp below this
   * migration so it is retried rather than skipped forever. Two migrations
   * decline: `migratePathBase` without a base, and `migrateMiniHostLabel` when
   * more rows carry the stale label than a one-off drift can explain.
   *
   * Every step is independently idempotent on top of the version stamp: an
   * existing DB opens at `user_version = 0` however many of these it has already
   * had, so the first run after this lands re-executes all of them, and each one
   * has to no-op by inspecting the schema it owns.
   */
  run: (store: SqliteStore) => boolean;
}

/**
 * The row `PRAGMA wal_checkpoint(TRUNCATE)` answers with.
 *
 * `busy` is 1 when the checkpoint could not get the readers out of the way and
 * gave up, and it is the only field anything here reads. `log` and
 * `checkpointed` are frame counts whose value on a busy result is NOT
 * contractual: SQLite documents -1, and measured on bun 1.3.10 against a held
 * read transaction the answer was `{ busy: 1, log: 8, checkpointed: 8 }`. Do
 * not build a check on them without re-measuring first.
 */
export interface CheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * The upper window end `pipelineLedgerInput` binds when a caller gave none
 * (round-20 P4): sorts after every ISO timestamp, `MAX_SORTABLE_ISO` included.
 */
const NO_UNTIL_ISO = "9999-12-31T23:59:59.999Z~";
/** The first instant `toISOString` spells with an expanded year (`+010000-…`). */
const NO_UNTIL_MS = Date.parse("9999-12-31T23:59:59.999Z") + 1;

/**
 * SQL: the row aliased `alias` is not a call a gate hook refused (markers v39,
 * `hook-refused`): no refusal of its `tool_use_id` in its own session. A
 * refused launch never ran, so it is no review and no verify launch, and a
 * refused command's `# gate:` line is no gate. A row with no tool_use_id
 * (prose) is never refused. The `tool_use_id` index carries the lookup.
 */
/**
 * SQL: the `branch-rename` row aliased `alias` renamed something (v41 fix
 * round 1 F1): its result minted `branch-rename-ok` in its own session, and
 * no gate hook refused it. A denied or failed `git branch -m` is never
 * followed, by the store's reach or by the ledger.
 */
export const renameRan = (alias: string): string =>
  `EXISTS (SELECT 1 FROM pipeline_event k
            WHERE k.kind = 'branch-rename-ok' AND k.tool_use_id = ${alias}.tool_use_id
              AND ${alias}.tool_use_id <> '' AND k.session_id IS ${alias}.session_id)
   AND ${notHookRefused(alias)}`;

export const notHookRefused = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM pipeline_event h
                WHERE h.kind = 'hook-refused' AND h.tool_use_id = ${alias}.tool_use_id
                  AND ${alias}.tool_use_id <> '' AND h.session_id IS ${alias}.session_id)`;

/**
 * The review launches whose brief can be a verify pass: a superset of the two
 * openings `readVerifyLines` applies. The session read and the launch read both
 * use it, so a session with such a launch in the window is loaded with its merges.
 */
const maybeVerifyBrief = (alias: string): string =>
  `${alias}.kind = 'review-launch' AND (${alias}.quote LIKE '%verif%' OR ${alias}.quote LIKE '%fix%round%')`;

/**
 * How long that checkpoint waits for other readers, in ms.
 *
 * NAMED rather than inline because a test has to be able to say what the close
 * is supposed to cost: the property is a RANGE — long enough to wait out a
 * reader on its way out, short enough that a permanently-held one costs a
 * fraction of a second — and a test written against a literal pins one end of it
 * to a number nobody can find from the other end. The whole argument for the
 * value, and for the zero it replaced, is at the `PRAGMA` in `close()`.
 */
export const CLOSE_CHECKPOINT_BUSY_TIMEOUT_MS = 150;

export class SqliteStore
  implements
    RowStore,
    CursorStore,
    AgentLinkStore,
    AgentTypeStore,
    TagStore,
    SessionMetaStore,
    TextStore,
    PipelineEventStore,
    ReviewRunStore
{
  readonly db: Database;
  readonly host: string;
  /** See `SqliteStoreOptions.knownHosts`; null disables the write-time check. */
  private readonly knownHosts: ReadonlySet<string> | null;
  /** See `SqliteStoreOptions.pathBase`. */
  private readonly pathBase: string | undefined;
  /**
   * See `SqliteStoreOptions.roots`, normalized once at open; null disables the
   * containment half of the path guard.
   */
  private readonly storableRoots: readonly string[] | null;
  /**
   * The normalized root set the containment guard is actually running with, or
   * null when that half is off.
   *
   * Exposed READ-ONLY so a caller can pin what it wired in. `openStore` builds
   * this set out of three sources (`storableRoots` in main.ts) and the guard is
   * otherwise unobservable from outside: a scanner's keys are under the roots it
   * was handed by construction, so no CLI run ever trips containment and a
   * dropped root set would look exactly like a correct one.
   */
  get storableRootDirs(): readonly string[] | null {
    return this.storableRoots;
  }
  /**
   * See `SqliteStoreOptions.onOpenLog`. Held as a field, not passed down, so a
   * migration deep in the list can say why it declined WITHOUT a bare
   * `console.warn` — this is library code, and three of those were enough to
   * print a paragraph into the output of every test that opens a relative-key
   * store.
   */
  private readonly onOpenLog: ((line: string) => void) | undefined;

  /**
   * Every long-lived prepared statement this store owns, so `close()` can
   * finalize them. See `own` for why that is not bookkeeping bun already does.
   */
  private readonly owned: Array<{ finalize(): void }> = [];

  /**
   * What `close()`'s TRUNCATE checkpoint returned — null until it has run, and
   * null again if it threw (the read-only handle; see `close`).
   *
   * `busy: 1` is the outcome that has no other witness: another connection held
   * a read, the checkpoint yielded rather than waiting, and the `-wal` is still
   * beside the database. It is ACCEPTED, not an error — but it is the
   * difference between "this file is a self-contained copy" and "this file is
   * one of three", so it is observed rather than discarded.
   */
  lastCheckpoint: CheckpointResult | null = null;

  private readonly upsertStmt;
  private readonly upsertLinkStmt;
  private readonly upsertAgentTypeStmt;
  private readonly upsertTagStmt;
  private readonly upsertSessionMetaStmt;
  private readonly upsertCustomTitleStmt;
  private readonly clearCustomTitleStmt;
  private readonly upsertOpencodeSessionMetaStmt;
  private readonly updateOpencodeSessionTitleStmt;
  private readonly upsertTextStmt;
  private readonly upsertSessionFileStmt;
  private readonly upsertSessionJiraStmt;
  private readonly upsertPipelineEventStmt;
  private readonly pendingMergeCommandsStmt;
  private readonly upsertReviewRunStmt;
  private readonly replaceReviewRunStmt;
  private readonly deleteReviewRunStmt;
  private readonly fillReviewRunMetaStmt;
  private readonly upsertMergeConfirmStmt;
  private readonly setMergedAtStmt;
  private readonly getCursorStmt;
  private readonly setCursorStmt;
  private readonly getOpencodeWatermarkStmt;
  private readonly setOpencodeWatermarkStmt;
  private readonly countStmt;

  /**
   * The `messages` write log, as two numbers. Read (and armed) through
   * `takeMessagesWriteMark`, whose doc comment carries the full contract.
   *
   * EVERY write to `messages` must bump these. Today there is exactly one —
   * `upsert` — and no delete path at all; a future one (a purge, a re-key, a
   * host relabel) that forgets to bump would leave the `/api/limits` hourly
   * cache serving hours it no longer has the rows for. The migrations are the
   * one exemption, and only because they run inside this constructor, before
   * any cache can exist.
   */
  private msgWriteSeq = 0;
  private msgOldestWriteMs = Number.POSITIVE_INFINITY;

  /**
   * The per-session memo's dirty feed (`src/sessionmemo.ts`). Undefined until a
   * memo subscribes, and then the three upserts that can change what the
   * memoized reads return — `upsert`, `upsertLink`, `upsertAgentType` — mark
   * into every sink. No initializer: `openReadOnly` builds the object without
   * running it, and absent reads as "nobody is listening".
   */
  private sessionDirtSinks: SessionDirtSink[] | undefined;
  /**
   * The old-value reads the three upserts take while a sink listens. Their
   * presence IS the "listening" switch: set while at least one sink is
   * subscribed, unset when the last one leaves. The statements themselves are
   * prepared once (`dirtStmts`) and kept across re-subscriptions.
   */
  private dirtPreReads: { session: Statement; link: Statement } | undefined;
  private dirtStmts: { session: Statement; link: Statement } | undefined;

  /**
   * Folder names for `displayName`, filled lazily by `knownFolderNames`. No
   * initializers on either: `openReadOnly` builds the object without running
   * them, and both read as absent there.
   */
  private folderNameSeeds: readonly string[] | undefined;
  /** `cfg.formerRepos`, absent when no checkout moved, and its slugs. No initializers, as above. */
  private formerRepos: FormerRepos | undefined;
  private formerSlugs: readonly string[] | undefined;
  private folderNameCache: { names: Set<string>; maxRowid: number } | undefined;

  constructor(path: string, opts: SqliteStoreOptions = {}) {
    this.host = opts.host ?? shortHostname();
    this.knownHosts = opts.knownHosts ? new Set(opts.knownHosts) : null;
    this.pathBase = opts.pathBase;
    this.storableRoots = normalizeStorableRoots(opts.roots);
    this.onOpenLog = opts.onOpenLog;
    this.folderNameSeeds = opts.repoPaths ? Object.entries(opts.repoPaths).flat() : undefined;
    this.formerSlugs = Object.values(opts.formerRepos ?? {}).map((f) => f.slug);
    this.formerRepos = this.formerSlugs.length ? opts.formerRepos : undefined;
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    // Concurrent writers are routine: the serve process runs a periodic ingest
    // while the launchd sync job runs its own. Without a busy timeout the
    // second writer fails instantly with SQLITE_BUSY instead of queueing.
    this.db.exec("PRAGMA busy_timeout = 60000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    // Interpolated because a PRAGMA takes no bind parameter — which is exactly
    // why the value is CHECKED rather than coerced. The check is not tidiness:
    // measured 2026-09-06 on SQLite 3.51.0, `PRAGMA cache_size = -0.5`,
    // `= -1000000000000000` and `= -2147484000` all leave `cache_size` at 0,
    // i.e. the compiled default, WITHOUT an error. The old `Math.floor` guard
    // produced the first of those from `pageCacheKiB: 0.5`, so a typo read
    // exactly like success. The bound is SQLite's own: the value is a signed
    // 32-bit int, and anything past it wraps to 0.
    if (opts.pageCacheKiB !== undefined) {
      const kib = opts.pageCacheKiB;
      if (!Number.isSafeInteger(kib) || kib <= 0 || kib > 2_147_483_647) {
        throw new RangeError(
          `pageCacheKiB must be an integer in [1, 2147483647], got ${kib}`,
        );
      }
      this.db.exec(`PRAGMA cache_size = -${kib};`);
    }
    this.migrate();
    // Said at open, after the migrations that could themselves have written a
    // base into every key: whether the keys already in the DB agree with the
    // base this process was handed. See `warnForeignCheckoutKeys`.
    this.warnForeignCheckoutKeys();

    // Upsert with latest-occurrence-by-timestamp-wins dedup: on a key conflict
    // only overwrite when the incoming row is at least as new. Never lets an
    // older streaming write clobber the final complete usage; idempotent when
    // the same row is re-ingested (equal timestamp -> harmless self-update).
    //
    // Host precedence: `host` follows the same rule — the newer-timestamp
    // row's host wins, an older one never clobbers. Re-ingesting the same key
    // from the SAME host keeps that host (self-update to the identical value).
    // The same (message_id, request_id) can only appear under two DIFFERENT
    // hosts if transcript files were manually copied between machines — the
    // honest rsync case never collides, since each machine mints its own
    // message ids (documented in the README). In that dishonest case the
    // newest write wins and ties resolve to whoever ingested last; we do not
    // merge hosts.
    //
    // PROVIDER IS A BIND, not the literal 'claude' it was through PR 2. The
    // conflict-update follows the same newest-wins rule as `host`: a key can
    // only be offered by two providers if their id spaces collide, which they do
    // not today (`opencode-ingest.ts` measures 30-char opencode assistant ids
    // against 28-char Claude ones), so in practice this only ever rewrites a
    // provider to the value it already had. Keeping it in the SET rather than
    // freezing the stored value is what makes a re-ingest fully idempotent: a
    // row whose provider was wrong is correctable by re-reading it, and no
    // branch of this statement can leave `provider` disagreeing with the row
    // body it was written from.
    //
    // CORPUS IS FIRST-SEEN-WINS within a provider, unlike `host`: a transcript
    // copied into the other profile to be continued there re-offers messages
    // already stored under the subscription that paid. First SEEN, not first
    // billed: when one pass meets both copies, the personal root is read first.
    this.upsertStmt = this.own(this.db.query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id,
          corpus)
       VALUES
         ($message_id, $request_id, $timestamp, $local_date, $model, $provider, $host,
          $project, $session_id, $source_file,
          $input, $output, $cache_read, $cache_write_5m, $cache_write_1h,
          $agent_id, $corpus)
       ON CONFLICT(message_id, request_id) DO UPDATE SET
         timestamp = excluded.timestamp,
         local_date = excluded.local_date,
         model = excluded.model,
         provider = excluded.provider,
         host = excluded.host,
         project = excluded.project,
         session_id = excluded.session_id,
         source_file = excluded.source_file,
         input = excluded.input,
         output = excluded.output,
         cache_read = excluded.cache_read,
         cache_write_5m = excluded.cache_write_5m,
         cache_write_1h = excluded.cache_write_1h,
         agent_id = COALESCE(excluded.agent_id, messages.agent_id),
         corpus = CASE WHEN messages.provider = excluded.provider
                       THEN messages.corpus ELSE excluded.corpus END
       WHERE excluded.timestamp >= messages.timestamp`,
    ));
    // The WHERE guard skips the write when the merge changes nothing — every
    // re-read from 0 (migration catch-up, rsync temp+rename) re-emits all of a
    // file's launch/result lines, and without it each one dirties the row.
    this.upsertLinkStmt = this.own(this.db.query(
      `INSERT INTO agent_links (tool_use_id, agent_id, agent_type, skill, description)
       VALUES ($tool_use_id, $agent_id, $agent_type, $skill, $description)
       ON CONFLICT(tool_use_id) DO UPDATE SET
         agent_id = COALESCE(excluded.agent_id, agent_links.agent_id),
         agent_type = COALESCE(excluded.agent_type, agent_links.agent_type),
         skill = COALESCE(excluded.skill, agent_links.skill),
         description = COALESCE(excluded.description, agent_links.description)
       WHERE agent_links.agent_id IS NOT COALESCE(excluded.agent_id, agent_links.agent_id)
          OR agent_links.agent_type IS NOT COALESCE(excluded.agent_type, agent_links.agent_type)
          OR agent_links.skill IS NOT COALESCE(excluded.skill, agent_links.skill)
          OR agent_links.description IS NOT COALESCE(excluded.description, agent_links.description)`,
    ));
    // Per-FIELD merge, but the two fields have DIFFERENT rules on purpose.
    //
    // `agent_type` is first-write-wins, like upsertLink: an agent is one type
    // for its whole life, and the first observation of it is as good as the
    // last.
    //
    // `finished_at` is GREATEST-wins. It is not a constant: an agent can be
    // notified as done and then RESUMED, and 23 of 1043 real task ids carry two
    // terminal notifications more than 60s apart (max gap 2h). Keeping the
    // first one means that after a resume the recorded finish sits BEFORE the
    // agent's own last row, `agentLiveState` reads it as still running, and the
    // session stays `working` for a full window after the agent truly stopped.
    // Taking the greatest also makes the resume comment in livestate.ts true:
    // the flag can only be compared against the last row if it is the LATEST
    // finish, not the first one ever seen.
    //
    // The WHERE guard makes a repeat observation (every rescan from 0 re-emits
    // them all) a no-op instead of a dirtied row.
    this.upsertAgentTypeStmt = this.own(this.db.query(
      `INSERT INTO agent_types (agent_id, agent_type, finished_at)
       VALUES ($agent_id, $agent_type, $finished_at)
       ON CONFLICT(agent_id) DO UPDATE SET
         agent_type = COALESCE(agent_types.agent_type, excluded.agent_type),
         finished_at = MAX(
           COALESCE(agent_types.finished_at, excluded.finished_at),
           COALESCE(excluded.finished_at, agent_types.finished_at)
         )
       WHERE (agent_types.agent_type IS NULL AND excluded.agent_type IS NOT NULL)
          OR (excluded.finished_at IS NOT NULL
              AND (agent_types.finished_at IS NULL
                   OR excluded.finished_at > agent_types.finished_at))`,
    ));
    this.upsertTagStmt = this.own(this.db.query(
      `INSERT OR IGNORE INTO message_tags (message_id, request_id, kind, name)
       VALUES ($message_id, $request_id, $kind, $name)`,
    ));
    // First prompt per session wins: an earlier title is never overwritten, so
    // an incremental scan (which only sees a session's opening line once) is
    // safe to re-run. The UPDATE arm fills a row a `custom-title` line created
    // first with no title; INSERT OR IGNORE would leave that one NULL forever.
    this.upsertSessionMetaStmt = this.own(this.db.query(
      `INSERT INTO session_meta (session_id, title, created_at)
       VALUES ($session_id, $title, $created_at)
       ON CONFLICT(session_id) DO UPDATE
         SET title = excluded.title, created_at = excluded.created_at
         WHERE session_meta.title IS NULL`,
    ));
    // LATEST `/rename` WINS. A name creates a title-less row when the session
    // has none yet (`created_at` '' until the title upsert above fills both).
    this.upsertCustomTitleStmt = this.own(this.db.query(
      `INSERT INTO session_meta (session_id, title, created_at, custom_title)
       VALUES ($session_id, NULL, '', $custom_title)
       ON CONFLICT(session_id) DO UPDATE SET custom_title = excluded.custom_title
         WHERE session_meta.custom_title IS NOT excluded.custom_title`,
    ));
    // A blank name CLEARS, and creates no row: nothing to clear on a session
    // the store has never seen.
    this.clearCustomTitleStmt = this.own(this.db.query(
      `UPDATE session_meta SET custom_title = NULL
        WHERE session_id = $session_id AND custom_title IS NOT NULL`,
    ));
    // LATEST TITLE WINS — the opencode-only twin of the statement above, and a
    // SEPARATE statement rather than a parameterized merge of the two so that
    // no future edit can change both rules at once.
    //
    // Why the rules differ: a Claude session's title is derived from its FIRST
    // prompt (typed or peer), which never changes, so first-seen-wins is
    // simply cheaper.
    // An opencode title is written by the model and rewritten as the
    // conversation develops (see `OpencodeSessionTitle`), so first-seen-wins
    // would freeze whatever the title happened to be on the pass that first saw
    // the session. On this machine opencode ingest is ad-hoc — there is no 900 s
    // serve cadence here — so "first pass" can be minutes into a session that
    // then runs for hours, and the frozen title is the one the session list
    // shows forever.
    //
    // `created_at` is NOT updated: it is when the session was first seen, and a
    // later pass re-offering the same session has nothing newer to say about it.
    this.upsertOpencodeSessionMetaStmt = this.own(this.db.query(
      `INSERT INTO session_meta (session_id, title, created_at)
       VALUES ($session_id, $title, $created_at)
       ON CONFLICT(session_id) DO UPDATE SET title = excluded.title
        WHERE session_meta.title IS NOT excluded.title`,
    ));
    // The same rule for a session this store has no `created_at` for — see
    // `updateOpencodeSessionTitle`. `WHERE title IS NOT $title` for the same
    // reason the upsert carries one: an unchanged title must write nothing, so
    // the count the ingest reports is titles that MOVED.
    this.updateOpencodeSessionTitleStmt = this.own(this.db.query(
      `UPDATE session_meta SET title = $title
        WHERE session_id = $session_id AND title IS NOT $title`,
    ));
    // First-seen wins per (uuid, kind) — see the `message_text` schema comment
    // for the two things that re-offer the same uuid (rescans from 0, and
    // resumed/forked sessions replaying uuids under a new session id).
    //
    // DO NOTHING rather than an ON CONFLICT ... DO UPDATE with a guard, because
    // the FTS index hangs off triggers: an update that changed nothing would
    // still fire `message_text_au`, retract the row from the index and re-add
    // it. A DO NOTHING insert fires no trigger at all, which is what makes a
    // whole-file re-read cost nothing here.
    //
    // ...and TARGETED at (uuid, kind) rather than the blanket `INSERT OR
    // IGNORE` this started as. `OR IGNORE` suppresses EVERY constraint class,
    // not just the one being relied on: probed on this schema, a record with a
    // null `project` inserted zero rows and was silently counted as "already
    // present", so a bug in the extractor would show up as a smaller corpus and
    // nothing else. Naming the conflict target keeps the duplicate quiet and
    // lets a NOT NULL violation throw.
    this.upsertTextStmt = this.own(this.db.query(
      `INSERT INTO message_text
         (session_id, uuid, kind, project, host, timestamp, text)
       VALUES ($session_id, $uuid, $kind, $project, $host, $timestamp, $text)
       ON CONFLICT (uuid, kind) DO NOTHING`,
    ));
    // WIDEN-THE-SPAN, TAKE-THE-LARGER-COUNT. The three aggregate columns each
    // have their own conflict rule and `n`'s is the one worth reading twice:
    //
    //   first_ts / last_ts — MIN and MAX. A span only ever widens, so an
    //     increment that arrives out of order (a rescan-from-0 after a file was
    //     replaced) cannot narrow it.
    //
    //   n — MAX, NOT `n + excluded.n`. The offer is an aggregate over ONE READ
    //     (see `SessionFileAggregate`), and the same read happens more than
    //     once: the one-shot backfill replays whole files the live ingest has
    //     already walked incrementally, and a resumed or forked session replays
    //     earlier entries into a new transcript. Summing would double every
    //     count the first time the backfill runs and again on every --force
    //     re-run, which makes the column an artefact of how often somebody ran a
    //     script. MAX is idempotent under both replays, and what it costs is
    //     stated where the column is read: n is EXACT after a whole-file
    //     backfill and a LOWER BOUND on a purely incremental ingest, where each
    //     tick offers only its own increment's occurrences.
    //
    //   agent_id — COALESCE, first non-null wins. See `SESSION_FILES_SQL` for
    //     why the column is not in the key and what it therefore means.
    //
    // provider / host take the newest read's values, the same newest-wins rule
    // `upsert` applies to `messages.host`.
    //
    // ...AND THE `WHERE` GUARD SKIPS A WRITE THAT WOULD CHANGE NOTHING, which is
    // the same guard `upsertLinkStmt` carries and it is load-bearing twice here.
    // A whole-file re-read re-offers every row of that file: without it each one
    // dirties the page, so the one-shot backfill's second pass would rewrite the
    // whole table to the values already in it — and `changes()` would report
    // those rewrites, which is exactly how the script counts what it wrote. The
    // resumability claim is "a re-run writes NOTHING", and this is what makes it
    // measurable rather than merely true of the stored values.
    this.upsertSessionFileStmt = this.own(this.db.query(
      `INSERT INTO session_files
         (session_id, provider, host, agent_id, path, op, first_ts, last_ts, n)
       VALUES
         ($session_id, $provider, $host, $agent_id, $path, $op, $first_ts, $last_ts, $n)
       ON CONFLICT (session_id, path, op) DO UPDATE SET
         provider = excluded.provider,
         host = excluded.host,
         agent_id = COALESCE(session_files.agent_id, excluded.agent_id),
         first_ts = MIN(session_files.first_ts, excluded.first_ts),
         last_ts = MAX(session_files.last_ts, excluded.last_ts),
         n = MAX(session_files.n, excluded.n)
       WHERE excluded.first_ts < session_files.first_ts
          OR excluded.last_ts > session_files.last_ts
          OR excluded.n > session_files.n
          OR (session_files.agent_id IS NULL AND excluded.agent_id IS NOT NULL)
          OR excluded.provider <> session_files.provider
          OR excluded.host <> session_files.host`,
    ));
    // `refs` follows `n`'s rule and for the same reason — see above.
    this.upsertSessionJiraStmt = this.own(this.db.query(
      `INSERT INTO session_jira (session_id, key, refs)
       VALUES ($session_id, $key, $refs)
       ON CONFLICT (session_id, key) DO UPDATE SET
         refs = MAX(session_jira.refs, excluded.refs)
       WHERE excluded.refs > session_jira.refs`,
    ));
    // Insert-if-absent per marker occurrence — the same DO NOTHING shape as the
    // text sink, and targeted at the conflict rather than a blanket INSERT OR
    // IGNORE for the same reason: a NOT NULL violation from a broken extractor
    // must throw instead of counting as "already present".
    this.upsertPipelineEventStmt = this.own(this.db.query(
      `INSERT INTO pipeline_event
         (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind,
          pr_number, repo, quote, markers_version, provider)
       VALUES
         ($host, $session_id, $uuid, $tool_use_id, $seq, $timestamp, $project,
          $kind, $pr_number, $repo, $quote, $markers_version, $provider)
       ON CONFLICT (uuid, kind, tool_use_id, seq) DO NOTHING`,
    ));
    // The unpaired merge commands an append-resume read seeds its pairing with
    // (v15, `PipelineScanState`). Both halves are indexed: the session index
    // finds the commands and the tool_use_id index answers the NOT EXISTS.
    // A BACKGROUND merge (a `merge-bg` row, v27) stays pending for good: every
    // later read of its output records evidence, and the view resolves it.
    this.pendingMergeCommandsStmt = this.own(this.db.query(
      `SELECT * FROM (
       SELECT p.tool_use_id AS toolUseId, p.pr_number AS prNumber, p.repo AS repo,
              p.quote AS quote, p.markers_version AS markersVersion,
              (SELECT bg.quote FROM pipeline_event bg
                WHERE bg.kind = 'merge-bg' AND bg.tool_use_id = p.tool_use_id LIMIT 1) AS bgQuote,
              (SELECT f.quote FROM pipeline_event f
                WHERE f.kind = 'verb-flags' AND f.tool_use_id = p.tool_use_id LIMIT 1) AS flags
         FROM pipeline_event p
        WHERE p.session_id = ?1 AND p.kind = 'merge-cmd' AND p.tool_use_id <> '') c
        WHERE c.bgQuote IS NOT NULL
           OR NOT EXISTS (SELECT 1 FROM pipeline_event ok
                          WHERE ok.kind IN ('merge-ok', 'merge-queued')
                            AND ok.tool_use_id = c.toolUseId)`,
    ));
    // Handback-over-text, then latest-timestamp-wins for the whole record (see
    // the review_run schema comment and `reviewRunSupersedes`, which the Map
    // sink calls). Strictly greater, so a rescan-from-0 re-offering the same
    // verdict entry writes nothing and a tie keeps the first observation — the
    // differential test pins that both sinks agree.
    this.upsertReviewRunStmt = this.own(this.db.query(
      `INSERT INTO review_run
         (agent_id, host, session_id, timestamp, findings_count, empirical,
          verdict_quote, markers_version, source, parent_agent_id, is_fork)
       VALUES
         ($agent_id, $host, $session_id, $timestamp, $findings_count, $empirical,
          $verdict_quote, $markers_version, $source, $parent_agent_id, $is_fork)
       ON CONFLICT(agent_id) DO UPDATE SET
         host = excluded.host,
         session_id = excluded.session_id,
         timestamp = excluded.timestamp,
         findings_count = excluded.findings_count,
         empirical = excluded.empirical,
         verdict_quote = excluded.verdict_quote,
         markers_version = excluded.markers_version,
         source = excluded.source,
         parent_agent_id = COALESCE(excluded.parent_agent_id, review_run.parent_agent_id),
         is_fork = COALESCE(excluded.is_fork, review_run.is_fork)
       WHERE (excluded.findings_count IS NOT NULL) > (review_run.findings_count IS NOT NULL)
          OR ((excluded.findings_count IS NOT NULL) = (review_run.findings_count IS NOT NULL)
              AND excluded.timestamp > review_run.timestamp)`,
    ));
    // The scanner's and the backfill's write (v29 fix round 1): the row IS the
    // transcript's `reviewRunFromTranscript`, so it replaces whatever is held,
    // and writes nothing when nothing changed (the backfill counts changes()).
    this.replaceReviewRunStmt = this.own(this.db.query(
      `INSERT INTO review_run
         (agent_id, host, session_id, timestamp, findings_count, empirical,
          verdict_quote, markers_version, source, parent_agent_id, is_fork)
       VALUES
         ($agent_id, $host, $session_id, $timestamp, $findings_count, $empirical,
          $verdict_quote, $markers_version, $source, $parent_agent_id, $is_fork)
       ON CONFLICT(agent_id) DO UPDATE SET
         host = excluded.host,
         session_id = excluded.session_id,
         timestamp = excluded.timestamp,
         findings_count = excluded.findings_count,
         empirical = excluded.empirical,
         verdict_quote = excluded.verdict_quote,
         markers_version = excluded.markers_version,
         source = excluded.source,
         parent_agent_id = COALESCE(excluded.parent_agent_id, review_run.parent_agent_id),
         is_fork = COALESCE(excluded.is_fork, review_run.is_fork)
       WHERE review_run.host IS NOT excluded.host
          OR review_run.session_id IS NOT excluded.session_id
          OR review_run.timestamp IS NOT excluded.timestamp
          OR review_run.findings_count IS NOT excluded.findings_count
          OR review_run.empirical IS NOT excluded.empirical
          OR review_run.verdict_quote IS NOT excluded.verdict_quote
          OR review_run.markers_version IS NOT excluded.markers_version
          OR review_run.source IS NOT excluded.source`,
    ));
    this.deleteReviewRunStmt = this.own(this.db.query("DELETE FROM review_run WHERE agent_id = ?"));
    this.fillReviewRunMetaStmt = this.own(this.db.query(
      `UPDATE review_run
          SET parent_agent_id = COALESCE(parent_agent_id, $parent_agent_id),
              is_fork = COALESCE(is_fork, $is_fork)
        WHERE agent_id = $agent_id
          AND ((parent_agent_id IS NULL AND $parent_agent_id IS NOT NULL)
               OR (is_fork IS NULL AND $is_fork IS NOT NULL))`,
    ));
    // Newest scrape wins WHEN IT SAYS SOMETHING NEW: an amended subject or a
    // rewritten sha for the same PR number replaces the old answer, and an
    // identical re-read writes nothing (v15 fix round 1) — so `confirmed_at`
    // stays the first time this commit was seen, and `changes` tells the serve
    // log what was new.
    //
    // `merged_at` (migration 21) ranks GitHub's time (2) over a committer date
    // (`merged_at_approx`, 1) over none (0). A scrape replaces the stored time
    // with a better one, or with another GitHub time; a scrape of ANOTHER sha
    // also replaces a committer date or none (that commit's own date), but
    // NEVER a GitHub time (round-20 P4, review finding f): the merge time is
    // the PR's, whichever commit a re-read names, and a git re-read of
    // meadow-console's rewritten history, or of a repo that gained a
    // checkout, otherwise swapped GitHub's time for a committer date or NULL
    // and flip-flopped with the dating half. A better time alone does not
    // move `confirmed_at`, which the queued-row guard reads as "first seen".
    const rank = (t: string) =>
      `(CASE WHEN ${t}.merged_at IS NULL THEN 0 WHEN COALESCE(${t}.merged_at_approx, 0) = 1 THEN 1 ELSE 2 END)`;
    const takeTime =
      `((${rank("excluded")} = 2 AND excluded.merged_at IS NOT merge_confirm.merged_at)` +
      ` OR ${rank("excluded")} > ${rank("merge_confirm")}` +
      ` OR (excluded.sha IS NOT merge_confirm.sha AND ${rank("merge_confirm")} < 2))`;
    this.upsertMergeConfirmStmt = this.own(this.db.query(
      `INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source, merged_at, merged_at_approx)
       VALUES ($project, $pr_number, $sha, $subject, $confirmed_at, $source, $merged_at, $merged_at_approx)
       ON CONFLICT(project, pr_number) DO UPDATE SET
         confirmed_at = CASE
           WHEN excluded.sha IS NOT merge_confirm.sha
             OR excluded.subject IS NOT merge_confirm.subject
             OR excluded.source IS NOT merge_confirm.source
           THEN excluded.confirmed_at ELSE merge_confirm.confirmed_at END,
         merged_at = CASE WHEN ${takeTime} THEN excluded.merged_at ELSE merge_confirm.merged_at END,
         merged_at_approx = CASE WHEN ${takeTime} THEN excluded.merged_at_approx ELSE merge_confirm.merged_at_approx END,
         sha = excluded.sha,
         subject = excluded.subject,
         source = excluded.source
       WHERE excluded.sha IS NOT merge_confirm.sha
          OR excluded.subject IS NOT merge_confirm.subject
          OR excluded.source IS NOT merge_confirm.source
          OR ${takeTime}`,
    ));
    // ...and GitHub's time onto a stored commit (the dating half, round-20 P4).
    this.setMergedAtStmt = this.own(this.db.query(
      `UPDATE merge_confirm SET merged_at = $merged_at, merged_at_approx = 0
        WHERE project = $project AND pr_number = $pr_number AND sha = $sha
          AND (merged_at IS NOT $merged_at OR COALESCE(merged_at_approx, 0) = 1)`,
    ));
    this.getCursorStmt = this.own(this.db.query(
      "SELECT offset, size, mtime_ms, open_skills FROM cursors WHERE file = ?",
    ));
    this.setCursorStmt = this.own(this.db.query(
      `INSERT INTO cursors (file, offset, size, mtime_ms, open_skills)
       VALUES ($file, $offset, $size, $mtime_ms, $open_skills)
       ON CONFLICT(file) DO UPDATE SET
         offset = excluded.offset, size = excluded.size,
         mtime_ms = excluded.mtime_ms, open_skills = excluded.open_skills`,
    ));
    // The opencode read cursor. NOT a `cursors` row, and that is the whole
    // reason this table exists — see `migrateOpencodeIngestState`, which is
    // where the DDL and the reasoning both live. It is the ONLY table in this
    // file with no `CREATE TABLE` in the `SCHEMA` block, and it needs none: the
    // migration list runs from `user_version` 0 on a fresh database too, so
    // step 10 creates it on every path.
    this.getOpencodeWatermarkStmt = this.own(this.db.query(
      "SELECT watermark, v2_aware FROM opencode_ingest_state WHERE db_path = ?",
    ));
    this.setOpencodeWatermarkStmt = this.own(this.db.query(
      `INSERT INTO opencode_ingest_state (db_path, watermark, v2_aware)
       VALUES ($db_path, $watermark, 1)
       ON CONFLICT(db_path) DO UPDATE SET watermark = excluded.watermark, v2_aware = 1`,
    ));
    // ALL-PROVIDERS: `count()` is the INGEST row counter ("N new rows", see
    // `main.ts`/`scan.ts`/`server.ts`, which all take a before/after difference
    // around a scan). It answers "how big is this table", not "what did Claude
    // spend", and a scoped count would report 0 new rows for an ingest that
    // wrote thousands.
    this.countStmt = this.own(this.db.query("SELECT COUNT(*) AS n FROM messages"));
  }

  /**
   * THE migration order, as data.
   *
   * It used to be four method calls in the constructor with the ordering
   * argument written out in each method's doc comment — "runs BEFORE SCHEMA so
   * the table's absence is observable", "RUNS AFTER SCHEMA, and that placement
   * is the whole correctness argument". Prose cannot be checked, and a fifth
   * migration inserted in the wrong place would have been a silent no-op on
   * every existing DB (`hasColumn` returns false for a table that does not exist
   * yet; `IF NOT EXISTS` hides the signal the pre-SCHEMA steps read).
   *
   * Here the phase is a field and `version` is what `PRAGMA user_version`
   * records, so a DB that is current does none of this work at all. `SCHEMA`
   * itself still runs on EVERY open regardless of version — it is
   * `IF NOT EXISTS` throughout, and it is how a new index reaches an existing DB
   * without needing a migration entry. TWO indexes are exceptions and are
   * created by migration 9 instead: an index over `provider` cannot be in SCHEMA
   * at all, because SCHEMA runs before the post-schema step that adds the column
   * (see `HOT_INDEXES_SQL`).
   *
   * EXECUTION ORDER IS PHASE FIRST, ARRAY ORDER WITHIN A PHASE — not the array
   * order outright. `migrate` makes two passes over the pending list, one either
   * side of `SCHEMA`, so appending a `pre-schema` step after a `post-schema` one
   * would run the higher version FIRST while the stamp still claimed the lower
   * one had gone first. That is why `assertMigrationOrder` exists and why it runs
   * on every open rather than living in a test: the list is the thing a future
   * change edits, and the constraint it must satisfy is not visible from the
   * append site.
   */
  private static readonly MIGRATIONS: ReadonlyArray<Migration> = [
    {
      version: 1,
      name: "agent-attribution",
      phase: "pre-schema",
      run: (s) => s.migrateAgentAttribution(),
    },
    {
      version: 2,
      name: "session-meta",
      phase: "pre-schema",
      run: (s) => s.migrateSessionMeta(),
    },
    {
      version: 3,
      name: "tag-attribution",
      phase: "post-schema",
      run: (s) => s.migrateTagAttribution(),
    },
    {
      version: 4,
      name: "agent-description",
      phase: "post-schema",
      run: (s) => s.migrateAgentDescription(),
    },
    {
      version: 5,
      name: "absolutize-paths",
      phase: "post-schema",
      run: (s) => s.migratePathBase(),
    },
    {
      version: 6,
      name: "review-run-markers-version",
      phase: "post-schema",
      run: (s) => s.migrateReviewRunMarkersVersion(),
    },
    {
      version: 7,
      name: "message-provider",
      phase: "post-schema",
      run: (s) => s.migrateMessageProvider(),
    },
    {
      version: 8,
      name: "totals-views-provider",
      phase: "post-schema",
      run: (s) => s.migrateTotalsViewsProvider(),
    },
    {
      version: 9,
      name: "provider-covering-indexes",
      phase: "post-schema",
      run: (s) => s.migrateProviderCoveringIndexes(),
    },
    {
      version: 10,
      name: "opencode-ingest-state",
      phase: "post-schema",
      run: (s) => s.migrateOpencodeIngestState(),
    },
    {
      version: 11,
      name: "relabel-mini-host",
      phase: "post-schema",
      run: (s) => s.migrateMiniHostLabel(),
    },
    {
      version: 12,
      name: "session-files",
      phase: "post-schema",
      run: (s) => s.migrateSessionFiles(),
    },
    {
      version: 13,
      name: "review-run-source",
      phase: "post-schema",
      run: (s) => s.migrateReviewRunSource(),
    },
    {
      version: 14,
      name: "opencode-reread-reasoning",
      phase: "post-schema",
      run: (s) => s.migrateOpencodeReread(),
    },
    {
      version: 15,
      name: "merge-confirm-source",
      phase: "post-schema",
      run: (s) => s.migrateMergeConfirmSource(),
    },
    {
      version: 16,
      name: "review-run-parent-agent",
      phase: "post-schema",
      run: (s) => s.migrateReviewRunParentAgent(),
    },
    {
      version: 17,
      name: "pipeline-event-provider",
      phase: "post-schema",
      run: (s) => s.migratePipelineEventProvider(),
    },
    {
      version: 18,
      name: "pr-head-ref",
      phase: "post-schema",
      run: (s) => s.migratePrHeadRef(),
    },
    {
      version: 19,
      name: "session-custom-title",
      phase: "post-schema",
      run: (s) => s.migrateSessionCustomTitle(),
    },
    {
      version: 20,
      name: "opencode-v2-aware",
      phase: "post-schema",
      run: (s) => s.migrateOpencodeV2Aware(),
    },
    {
      version: 21,
      name: "merge-confirm-merged-at",
      phase: "post-schema",
      run: (s) => s.migrateMergeConfirmMergedAt(),
    },
    {
      version: 22,
      name: "message-corpus",
      phase: "post-schema",
      run: (s) => s.migrateMessageCorpus(),
    },
  ];

  /**
   * The `user_version` this code migrates a database up to — the last entry of
   * `MIGRATIONS`, never a hand-kept copy of it.
   *
   * Public because a caller may need to know that a database is BEHIND before
   * opening it: two of the migrations wipe `cursors` outright and a third
   * deletes rows from it, and the constructor is what runs
   * them. `scripts/backfill-search.ts` (`assertSchemaCurrent`)
   * refuses in that case rather than discovering it after the fact from the
   * cursor guard.
   */
  static latestVersion(): number {
    return SqliteStore.MIGRATIONS.at(-1)!.version;
  }

  /**
   * The migration names in version order — index `i` is the step that raises
   * `user_version` to `i + 1`.
   *
   * Public for ONE reason: a test that seeds a database at version N and asserts
   * what N MEANS. Without it such a test can only assert the final stamp, which
   * `latestVersion()` already gives and which says nothing about which step did
   * the work — `test/codex-ingest.test.ts` seeds at 6 precisely because
   * `provider` arrives at 7, and expressing that expectation as
   * `latestVersion()` turned it into a near-tautology that any future append
   * would keep green.
   */
  static migrationNames(): readonly string[] {
    return SqliteStore.MIGRATIONS.map((m) => m.name);
  }

  private userVersion(): number {
    return (this.db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
  }

  /**
   * The two invariants `migrate`'s two-pass dispatch depends on, checked on
   * every open because the only thing that can break them is an append to
   * `MIGRATIONS` — and an append is exactly what nobody runs the migration
   * tests for. Throwing here fails the open loudly; the alternative is a stamp
   * that says a step ran before one that actually ran after it.
   */
  private static assertMigrationOrder(): void {
    let lastVersion = 0;
    let sawPostSchema = false;
    for (const m of SqliteStore.MIGRATIONS) {
      if (m.version !== lastVersion + 1) {
        throw new Error(
          `migration "${m.name}" has version ${m.version}, which does not ` +
            `follow ${lastVersion}: MIGRATIONS must be strictly ascending and gapless, ` +
            `because the stamp advances through an unbroken prefix of it.`,
        );
      }
      lastVersion = m.version;
      if (m.phase === "post-schema") sawPostSchema = true;
      else if (sawPostSchema) {
        throw new Error(
          `migration "${m.name}" is pre-schema but follows a post-schema one. ` +
            `Every pre-schema migration runs before every post-schema one ` +
            `whatever the array says, so this would execute out of version ` +
            `order. Move it above them, or make it post-schema.`,
        );
      }
    }
  }

  /** Run every pending migration in phase order, then stamp `user_version`. */
  private migrate(): void {
    SqliteStore.assertMigrationOrder();
    const from = this.userVersion();
    const pending = SqliteStore.MIGRATIONS.filter((m) => m.version > from);
    // Said BEFORE anything runs: the labels history is about to be re-read
    // under. A cursor-reset migration re-runs `host = excluded.host` over every
    // historical row, so a stale label sitting in this list is the whole
    // 2026-07-07 incident, and it was previously discoverable only by an
    // operator remembering to run the query the comment asked for.
    //
    // AT EVERY OPEN, not only when a migration is pending. Ten rows drifted to
    // `example-mini` and nobody saw them for weeks, because the migration list
    // had been at head the whole time and this line — the only place the labels
    // are ever said out loud — had nothing to attach itself to. The cost is one
    // indexed GROUP BY, measured 12-16 ms on the 449k-row 2026-09-05 snapshot,
    // once per process start.
    //
    // "attempting" is literal: a migration may DECLINE (see `migratePathBase`
    // and `migrateMiniHostLabel`), so the target named there is the one being
    // tried, not one that has been reached. The achieved version is logged
    // below, after the fact.
    if (this.onOpenLog) {
      const hist = this.hostHistogram();
      const hosts = hist.length
        ? hist.map((h) => `${h.host}=${h.messages}`).join(" ")
        : "(empty)";
      this.onOpenLog(
        pending.length
          ? `[store] attempting migration ${from} -> ` +
              `${SqliteStore.MIGRATIONS.at(-1)!.version} ` +
              `(${pending.map((m) => m.name).join(", ")}); hosts: ${hosts}`
          : `[store] at user_version ${from}; hosts: ${hosts}`,
      );
    }

    const done = new Set<number>();
    for (const m of pending) {
      if (m.phase === "pre-schema" && m.run(this)) done.add(m.version);
    }
    // The two pipeline views are DROPPED first, so `SCHEMA` re-creates them.
    //
    // `CREATE VIEW IF NOT EXISTS` never updates an existing database: probed on
    // a DB whose `pipeline_merge_event` had been stubbed to a different SELECT,
    // the stub survived a close and re-open. Every other view here has held its
    // definition since it was written; these two are DERIVED (no rows of their
    // own, no cost to rebuild) and are still being calibrated against the
    // corpus, so a shipped change to their SQL has to reach deployed databases
    // without a migration number for each revision. `day_totals` and
    // `project_totals` deliberately do NOT do this: they are a stable, public,
    // ad-hoc-SQL surface, and silently redefining those under a reader would be
    // a different kind of surprise.
    this.db.exec(
      `DROP VIEW IF EXISTS pipeline_merge_event;
       DROP VIEW IF EXISTS pipeline_gate_event;`,
    );
    this.db.exec(SCHEMA);
    for (const m of pending) {
      if (m.phase === "post-schema" && m.run(this)) done.add(m.version);
    }

    // Advance only through an unbroken run of satisfied versions: a declined
    // step pins the stamp below itself so the next open retries it, instead of
    // a later success stamping over a migration that never happened.
    let reached = from;
    for (const m of SqliteStore.MIGRATIONS) {
      if (m.version <= from || done.has(m.version)) reached = m.version;
      else break;
    }
    // Interpolated, not bound: PRAGMA takes no bind parameters. `reached` is one
    // of the literal `version` numbers above, never anything from outside.
    if (reached > from) this.db.exec(`PRAGMA user_version = ${reached}`);
    if (this.onOpenLog && pending.length) {
      this.onOpenLog(
        `[store] migration finished at user_version ${reached}` +
          (reached === SqliteStore.MIGRATIONS.at(-1)!.version
            ? ""
            : ` (below ${SqliteStore.MIGRATIONS.at(-1)!.version} — a step ` +
              `declined and will be retried at the next open)`),
      );
    }
  }

  /** Whether `table` exists and carries `column`. */
  private hasColumn(table: string, column: string): boolean {
    return (
      this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]
    ).some((c) => c.name === column);
  }

  /**
   * One-time upgrade of a pre-agent-attribution DB (runs before SCHEMA so the
   * `IF NOT EXISTS` create leaves the altered table alone; fresh DBs get the
   * column from SCHEMA and skip this entirely):
   *
   * - add `messages.agent_id` and backfill it from the
   *   `subagents/agent-<id>.jsonl` source paths (the id is in the filename, so
   *   no re-read is needed for subagent rows);
   * - drop the cursors of every NON-subagent file: main transcripts were fully
   *   scanned before link extraction existed, so their Agent-launch links were
   *   never collected. Clearing the cursors makes the next ingest re-read them
   *   from 0 — row upserts are idempotent, and the re-read also stamps
   *   `agent_id` onto rows from old inline-sidechain transcripts.
   *
   * `agentIdFromPath` is the single definition of "subagent file" for both
   * steps (file lists are pulled into JS and decided per path), so the
   * migration can never disagree with what the parser attributes.
   *
   * Deploy ordering still matters: if an OLD-code ingest runs after this
   * migration, it re-reads the main transcripts without collecting links and
   * fast-forwards the cursors past them. `ingest --relink` (which calls
   * `resetNonSubagentCursors`) recovers from that with one more re-read.
   */
  private migrateAgentAttribution(): boolean {
    const tableExists =
      (this.db.query("PRAGMA table_info(messages)").all() as unknown[]).length > 0;
    // Fresh DB (no table yet) or already migrated — nothing to do.
    if (!tableExists || this.hasColumn("messages", "agent_id")) return true;

    // IMMEDIATE takes the write lock up front, so concurrent first opens
    // (serve + the launchd sync job) serialize here; the loser waits out the
    // busy timeout, re-checks under the lock, and no-ops instead of dying on
    // ALTER with "duplicate column name".
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.hasColumn("messages", "agent_id")) {
        this.db.exec("COMMIT");
        return true;
      }
      this.db.exec("ALTER TABLE messages ADD COLUMN agent_id TEXT");
      // Transient index: the backfill updates once per distinct subagent file,
      // and without it each UPDATE is a full table scan — O(files × rows),
      // ~10^9 row visits on a 4k-file / 240k-row DB.
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_migrate_source_file ON messages(source_file)",
      );
      // ALL-PROVIDERS, and MANDATORY rather than chosen: this runs PRE-SCHEMA
      // at user_version 0, so `provider` (migration 7) does not exist on the
      // table yet and a predicate naming it would throw "no such column". It is
      // also the right answer — a one-time backfill of `agent_id` from the path
      // has to see every row there is.
      const files = this.db
        .query("SELECT DISTINCT source_file AS f FROM messages")
        .all() as { f: string }[];
      const update = this.db.query(
        "UPDATE messages SET agent_id = ? WHERE source_file = ?",
      );
      for (const { f } of files) {
        const id = agentIdFromPath(f);
        if (id) update.run(id, f);
      }
      this.db.exec("DROP INDEX idx_migrate_source_file");
      this.resetNonSubagentCursors();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Second upgrade (skills/MCP tags; runs AFTER SCHEMA so a pre-agent-
   * attribution DB gets `agent_links`/`message_tags` created first): add
   * `cursors.open_skills` and `agent_links.skill`, then drop ALL cursors so
   * the next ingest re-reads every transcript and collects the historical
   * skill spans and MCP tags (subagents call MCP tools too, so main-only is
   * not enough here; the re-read is idempotent). Same BEGIN IMMEDIATE +
   * re-check locking as `migrateAgentAttribution` so concurrent first opens
   * serialize. Fresh DBs get both columns from SCHEMA and skip this.
   */
  private migrateTagAttribution(): boolean {
    if (this.hasColumn("cursors", "open_skills")) return true;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.hasColumn("cursors", "open_skills")) {
        this.db.exec("COMMIT");
        return true;
      }
      this.db.exec("ALTER TABLE cursors ADD COLUMN open_skills TEXT");
      if (!this.hasColumn("agent_links", "skill")) {
        this.db.exec("ALTER TABLE agent_links ADD COLUMN skill TEXT");
      }
      this.db.exec("DELETE FROM cursors");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Third upgrade (the live panel's subagent labels): add
   * `agent_links.description` — the launching call's own words for the job.
   *
   * RUNS AFTER SCHEMA, and that placement is the whole correctness argument.
   * `hasColumn` returns false for a table that does not EXIST, so an
   * `ALTER TABLE agent_links` among the pre-SCHEMA migrations would throw
   * `no such table` on a DB that predates agent attribution and take the whole
   * dashboard down on start. It is also NOT a line inside
   * `migrateTagAttribution`: that method early-returns on
   * `hasColumn("cursors", "open_skills")`, which is already true on every DB
   * that has been opened since tags shipped, so an ALTER hidden there would
   * never run on an existing DB at all. Same BEGIN IMMEDIATE + re-check locking
   * as its siblings, so concurrent first opens serialize.
   *
   * NO CURSOR RESET, deliberately — the one migration shape that has caused
   * real damage here (the 2026-07-07 incident: a full re-read rewrote
   * `messages.host` on historical rows and corrupted the per-host counters).
   * Nothing needs one: the column is forward-only, the live panel only ever
   * shows agents that wrote a row in the last few minutes, and the session
   * page's full history still comes from `collectAgentDescriptions` reading the
   * transcripts on demand. Existing rows keep a NULL description, which renders
   * as nothing at all.
   */
  private migrateAgentDescription(): boolean {
    if (this.hasColumn("agent_links", "description")) return true;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.hasColumn("agent_links", "description")) {
        this.db.exec("COMMIT");
        return true;
      }
      this.db.exec("ALTER TABLE agent_links ADD COLUMN description TEXT");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Sixth upgrade: add `review_run.markers_version`, the other half of the
   * extractor stamp.
   *
   * WHY IT IS WORTH A MIGRATION on a table that a `--rebuild` refills anyway:
   * the stamp exists so a reader can tell rows an old extractor wrote from rows
   * the current one did, and until now it could only answer that for
   * `pipeline_event`. The reviewer rules changed on BOTH sides in the same round
   * (v4 made a launch prompt's SHAPE part of who counts as a reviewer, on the
   * parent's `Agent` block and on the subagent's own first line), so a stale
   * `review_run` and a current `pipeline_event` is a real, reachable state and
   * the report has no way to say so.
   *
   * RUNS AFTER SCHEMA, like its two predecessors and for the same reason:
   * `hasColumn` is false for a table that does not exist, so an ALTER among the
   * pre-SCHEMA steps would throw `no such table` on any DB older than the
   * ledger. Existing rows keep NULL, which every reader counts as "older than
   * the stamp" — which is exactly what they are. NO CURSOR RESET: the column is
   * forward-only and `--rebuild` is how history gets it.
   */
  private migrateReviewRunMarkersVersion(): boolean {
    if (this.hasColumn("review_run", "markers_version")) return true;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.hasColumn("review_run", "markers_version")) {
        this.db.exec("COMMIT");
        return true;
      }
      this.db.exec("ALTER TABLE review_run ADD COLUMN markers_version INTEGER");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Fifteenth upgrade: `merge_confirm.source`, so a confirmation read from
   * GitHub (`gh pr view`, round-12 R12-2) is told apart from one read from a
   * checkout's history. NULL on every existing row, which is what `git` was.
   */
  private migrateMergeConfirmSource(): boolean {
    if (this.hasColumn("merge_confirm", "source")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("merge_confirm", "source")) {
        this.db.exec("ALTER TABLE merge_confirm ADD COLUMN source TEXT");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Twenty-first upgrade: `merge_confirm.merged_at` and `merged_at_approx`
   * (round-20 P4, E10) — when the PR merged, which `confirmed_at` (the
   * scrape's time) is not, and whether that is only a committer date.
   * Additive: NULL on every existing row until a refresh rewrites the row or
   * `scripts/backfill-merged-at.ts` fills it, and a NULL row is windowed by
   * its merge event's own timestamp, as before.
   */
  private migrateMergeConfirmMergedAt(): boolean {
    if (this.hasColumn("merge_confirm", "merged_at") && this.hasColumn("merge_confirm", "merged_at_approx")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("merge_confirm", "merged_at")) {
        this.db.exec("ALTER TABLE merge_confirm ADD COLUMN merged_at TEXT");
      }
      if (!this.hasColumn("merge_confirm", "merged_at_approx")) {
        this.db.exec("ALTER TABLE merge_confirm ADD COLUMN merged_at_approx INTEGER");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Sixteenth upgrade: add `review_run.parent_agent_id` (markers v22), the
   * launching subagent a forked `/code-review`'s finders inherit their
   * placement from, and `review_run.is_fork` (fix round 1), a fork agent the
   * ledger folds away. Same shape as `migrateReviewRunSource`; existing rows keep NULL until
   * `make rebuild-pipeline`.
   */
  private migrateReviewRunParentAgent(): boolean {
    if (this.hasColumn("review_run", "parent_agent_id") && this.hasColumn("review_run", "is_fork")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("review_run", "parent_agent_id")) {
        this.db.exec("ALTER TABLE review_run ADD COLUMN parent_agent_id TEXT");
      }
      if (!this.hasColumn("review_run", "is_fork")) {
        this.db.exec("ALTER TABLE review_run ADD COLUMN is_fork INTEGER");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Seventeenth upgrade: add `pipeline_event.provider` (markers v23), so an
   * opencode merge row says which agent CLI it came from. The DEFAULT is the
   * backfill, as in `migrateMessageProvider`: every existing row was read from
   * a Claude transcript. The two pipeline views name the column and are
   * re-created by `SCHEMA` in the same `migrate` pass, before this step runs;
   * SQLite resolves a view's columns when it is read, not when it is created
   * (measured on the bundled build), so the window between the two is safe.
   */
  private migratePipelineEventProvider(): boolean {
    if (this.hasColumn("pipeline_event", "provider")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("pipeline_event", "provider")) {
        this.db.exec(
          "ALTER TABLE pipeline_event ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'",
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Thirteenth upgrade: add `review_run.source` (markers v16), so a handback's
   * row survives the "Report delivered" closer. Post-SCHEMA and forward-only for
   * the reasons `migrateReviewRunMarkersVersion` gives; existing rows keep NULL
   * (ranked as text) until `make rebuild-pipeline`.
   */
  private migrateReviewRunSource(): boolean {
    if (this.hasColumn("review_run", "source")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("review_run", "source")) {
        this.db.exec("ALTER TABLE review_run ADD COLUMN source TEXT");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Seventh upgrade: add the smallest cross-provider discriminator to the
   * durable usage seam. The DEFAULT is load-bearing: every historical row is a
   * Claude transcript row, so SQLite backfills it as claude without re-reading
   * files, changing host labels, or changing any token/accounting field.
   */
  private migrateMessageProvider(): boolean {
    if (this.hasColumn("messages", "provider")) return true;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("messages", "provider")) {
        this.db.exec(
          "ALTER TABLE messages ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'",
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Eighth upgrade: re-point `day_totals`/`project_totals` at Claude and add the
   * `_all` pair beside them — the ad-hoc-SQL half of the read audit.
   *
   * A VIEW EDIT IS A MIGRATION, NOT A SCHEMA EDIT. `SCHEMA` spells these with
   * `CREATE VIEW IF NOT EXISTS`, which is a no-op against a view that already
   * exists (probed and recorded in `migrate`), and `migrate` DROPs only the two
   * PIPELINE views before re-running SCHEMA — deliberately not these, which are
   * a stable public surface. So a changed definition reaches a deployed database
   * only through a numbered step, and this is it.
   *
   * DROP-then-CREATE rather than a drop that leans on SCHEMA: this is a
   * POST-schema migration (it must be — `assertMigrationOrder` forbids a
   * pre-schema step after a post-schema one, and 7 is post-schema), so SCHEMA
   * has already run by the time this executes and would not re-create anything
   * this dropped until the NEXT open. The definitions come from
   * `TOTALS_VIEWS_SQL`, the same text SCHEMA interpolates, so the two spellings
   * cannot drift.
   *
   * Unconditional and idempotent: `DROP VIEW IF EXISTS` + `CREATE VIEW IF NOT
   * EXISTS` over four names is microseconds and holds no rows, so there is no
   * cheap "already done" probe worth writing and nothing to decline over. No
   * cursor reset, no row rewrite — nothing here touches `messages`.
   */
  private migrateTotalsViewsProvider(): boolean {
    this.db.exec(
      `DROP VIEW IF EXISTS day_totals;
       DROP VIEW IF EXISTS project_totals;
       DROP VIEW IF EXISTS day_totals_all;
       DROP VIEW IF EXISTS project_totals_all;`,
    );
    this.db.exec(TOTALS_VIEWS_SQL);
    return true;
  }

  /**
   * Ninth upgrade: re-cover the two hot indexes, now that the reads above them
   * name `provider` in their WHERE.
   *
   * Until migration 22 replaced them, THE ONLY WRITER of these two indexes: SCHEMA
   * cannot carry them (they name `provider`, which migration 7 adds after SCHEMA
   * runs — see `HOT_INDEXES_SQL`), and `CREATE INDEX IF NOT EXISTS` matches on
   * the NAME, so re-running SCHEMA would be a no-op against an existing index
   * with the wrong columns anyway. A fresh database reaches them through this
   * step exactly as a deployed one does, so the two cannot end up different.
   *
   * Scoping the reads (this PR) took `lastMessageByHost` off its covering index:
   * measured warm on the 332k-row corpus, 82-96 ms against 25 ms once `provider`
   * is the third column, and /metrics calls it fresh on every scrape.
   * `messageCountBetween` went 1-2 ms -> 9-10 ms over a one-month range the same
   * way, up to 4x per /api/limits request.
   *
   * POST-schema and it must be: `assertMigrationOrder` forbids a pre-schema step
   * after a post-schema one, and this needs SCHEMA to have run so the DROP has
   * something to drop on a database that was never at version 8.
   *
   * Rebuilding two indexes over 332k rows is seconds, not microseconds, so
   * unlike migration 8 there is a crash window here — and it self-heals without
   * a transaction: a crash between the DROP and the CREATE leaves the index
   * absent and `user_version` still below 9, so the next open re-runs this step,
   * whose DROPs are `IF EXISTS`. No cursor reset, no row rewrite — nothing here
   * touches a value in `messages`.
   */
  private migrateProviderCoveringIndexes(): boolean {
    this.db.exec(
      `DROP INDEX IF EXISTS idx_messages_timestamp;
       DROP INDEX IF EXISTS idx_messages_host_timestamp;`,
    );
    this.db.exec(HOT_INDEXES_SQL);
    return true;
  }

  /**
   * Twenty-second upgrade: `messages.corpus`, which splits Claude spend by
   * subscription. Every stored Claude row predates the work account, so the
   * column default is right for them; only other providers' rows are rewritten.
   *
   * An ordinary column, not a generated one: SQLite does not treat an index
   * over a generated column as covering, and the two indexes exist to cover.
   */
  private migrateMessageCorpus(): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("messages", "corpus")) {
        this.db.exec("ALTER TABLE messages ADD COLUMN corpus TEXT NOT NULL DEFAULT 'claude'");
      }
      this.db.exec(
        `UPDATE messages SET corpus = provider WHERE provider <> 'claude' AND corpus = 'claude';
         DROP INDEX IF EXISTS idx_messages_timestamp;
         DROP INDEX IF EXISTS idx_messages_host_timestamp;`,
      );
      this.db.exec(CORPUS_INDEXES_SQL);
      // Code from before this migration can still write to a migrated file (a
      // job started before a deploy, a rollback), and its INSERT takes the
      // column default. First-seen-wins would then keep that row in the Claude
      // totals for good.
      this.db.exec(
        `CREATE TRIGGER IF NOT EXISTS messages_corpus_default AFTER INSERT ON messages
         WHEN NEW.provider <> 'claude' AND NEW.corpus = 'claude'
         BEGIN
           UPDATE messages SET corpus = NEW.provider
            WHERE message_id = NEW.message_id AND request_id = NEW.request_id;
         END`,
      );
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Tenth upgrade: the table the opencode read cursor lives in.
   *
   * WHY A TABLE OF ITS OWN, and not a `cursors` row keyed by the db path. Two
   * existing code paths delete from `cursors` WHOLESALE and would take an
   * opencode watermark with them without ever mentioning it:
   * `migrateSessionMeta` and `migrateTagAttribution` both `DELETE FROM cursors`
   * to force a full re-read, and `resetNonSubagentCursors` — reachable on demand
   * through `ingest --relink` — deletes every non-agent cursor. Losing this row
   * is not fatal (see `opencodeWatermark`), but a cursor that silently resets on
   * an unrelated `--relink` is a full 5.7k-row re-read nobody asked for.
   *
   * ONE ROW PER SOURCE DATABASE, keyed by its absolute path: the same dashboard
   * DB can be handed a different opencode database (a second machine's copy, a
   * test fixture), and one shared watermark would make each read start from the
   * other's clock.
   *
   * POST-schema, because `assertMigrationOrder` forbids a pre-schema step after a
   * post-schema one and there is no reason for this to be an exception; nothing
   * here reads a table SCHEMA creates, so the phase is free.
   */
  private migrateOpencodeIngestState(): boolean {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS opencode_ingest_state (
        db_path   TEXT    PRIMARY KEY,
        watermark INTEGER NOT NULL
      );
    `);
    return true;
  }

  /**
   * Fourteenth upgrade: drop every opencode watermark so the next pass re-reads
   * from 0. The reader now counts `tokens.reasoning` into `output` when the blob
   * carries a numeric `tokens.total` (older blobs fold reasoning into output
   * already), and the messages upsert rewrites a same-timestamp row, so the
   * re-read corrects every stored opencode row. The same pass re-reads every
   * opencode touch, so `session_files` / `session_jira` also gain the rows only
   * `make backfill-session-files` wrote before. Run `make backup` before the
   * first open.
   */
  private migrateOpencodeReread(): boolean {
    this.db.exec("DELETE FROM opencode_ingest_state");
    return true;
  }

  /**
   * Twelfth upgrade — `session_files` and `session_jira` on an existing
   * database.
   *
   * THE SAME TEXT `SCHEMA` RUNS, not a copy of it: both execute
   * `SESSION_FILES_SQL`, so a fresh database and a migrated one cannot end up
   * with different column orders, a missing index, or a PK that differs by a
   * column. That is the shape every earlier table-creating migration here has
   * (see `migrateOpencodeIngestState`, which predates the constant and inlines
   * its two columns because it has no second spelling to agree with).
   *
   * BOTH TABLES ARE `WITHOUT ROWID` — see `SESSION_FILES_SQL` for the 14.5 MB
   * that buys, the method that number is only meaningful with, and why this
   * migration being new is what makes it free.
   *
   * CREATES NOTHING ELSE AND BACKFILLS NOTHING. Both tables come up EMPTY, and
   * they stay nearly empty until `scripts/backfill-session-files.ts` is run by
   * hand: the ingest is incremental, so a machine whose cursors are all at EOF
   * offers no historical entry to either sink. That is the same split
   * `pipeline_event` and `message_text` live under and it is why those two have
   * one-shot backfill scripts of their own — see the Makefile target
   * `backfill-session-files`, and run `make backup` before it.
   *
   * POST-schema, for `migrateOpencodeIngestState`'s reason: nothing here reads
   * a table `SCHEMA` creates, and `assertMigrationOrder` forbids a pre-schema
   * step after a post-schema one.
   */
  private migrateSessionFiles(): boolean {
    this.db.exec(SESSION_FILES_SQL);
    return true;
  }

  /** Eighteenth upgrade: the `pr_head_ref` table (`PR_HEAD_REF_SQL`). */
  private migratePrHeadRef(): boolean {
    this.db.exec(PR_HEAD_REF_SQL);
    return true;
  }

  /**
   * Nineteenth upgrade: `session_meta.custom_title`, and `title` loses NOT NULL
   * because a `/rename` line can create the row before any prompt. SQLite cannot
   * drop a constraint in place, so the table is rebuilt (~27k rows) in one
   * transaction.
   *
   * The check is repeated UNDER `BEGIN IMMEDIATE`, like the other migrations,
   * so concurrent first opens serialize: a loser that checked outside the lock
   * would rebuild a table the winner already rebuilt, and its
   * `INSERT … SELECT` names no `custom_title` — every name the winner's
   * ingest had written since would be dropped.
   */
  private migrateSessionCustomTitle(): boolean {
    if (this.hasColumn("session_meta", "custom_title")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("session_meta", "custom_title")) {
        this.db.exec(
          `CREATE TABLE session_meta_v19 (
             session_id   TEXT PRIMARY KEY,
             title        TEXT,
             created_at   TEXT NOT NULL,
             custom_title TEXT
           );
           INSERT INTO session_meta_v19 (session_id, title, created_at)
             SELECT session_id, title, created_at FROM session_meta;
           DROP TABLE session_meta;
           ALTER TABLE session_meta_v19 RENAME TO session_meta;`,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Twentieth upgrade: `opencode_ingest_state.v2_aware`, 0 on every existing
   * row. A watermark stored before the opencode reader knew the v2 tables
   * (`opencode-v2.ts`) was advanced by `message` writes while nothing read
   * `session_message`, so a v2-native message older than it by more than the
   * overlap would never be read. `ingestOpencode` reads the v2 tables from 0
   * once for a row with `v2_aware = 0`, and every watermark written since sets
   * it to 1.
   */
  private migrateOpencodeV2Aware(): boolean {
    if (this.hasColumn("opencode_ingest_state", "v2_aware")) return true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.hasColumn("opencode_ingest_state", "v2_aware")) {
        this.db.exec("ALTER TABLE opencode_ingest_state ADD COLUMN v2_aware INTEGER NOT NULL DEFAULT 0");
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Eleventh upgrade — relabel the ten rows that carry the raw hostname.
   *
   * `messages.host` is `mini` or `macpro` and nothing else; `example-mini` is
   * this machine's `hostname -s`, i.e. what `shortHostname()` returns when a
   * store is opened with no config behind it. Ten `messages` rows and nine
   * `message_text` rows arrived that way — two sessions' worth, from bare
   * `usage ingest` runs in the repo before the config floor in this same PR
   * closed that door. They are invisible in every total (the label moves rows
   * between Prometheus series without changing a single sum) and visible in
   * exactly one place: `/metrics`, as a third host that does not exist.
   *
   * BY THE LITERAL LABEL, not `hostAliases`. The alias map is configuration —
   * it can be edited, and a migration that reads it would relabel whatever it
   * happens to say on the day it first runs. This is a one-off correction of one
   * known string, and the string is the evidence.
   *
   * IT DECLINES RATHER THAN THROWS ON THE CONDITIONS IT CHECKS, and it declines
   * BEFORE it writes. Migrations run in the constructor of every store,
   * `serve`'s included, and a throw there is a KeepAlive crash loop with no
   * dashboard. Two conditions decline:
   *
   *   * A count over `MINI_HOST_RELABEL_CEILING`. That means the story above is
   *     wrong — something is relabelling history in bulk, which is the
   *     2026-07-07 incident and not a stray CLI run.
   *   * A `message_text` row carrying the stale label that the FTS index does
   *     not hold. `message_text_au` issues an FTS `'delete'` for `old.id`, and
   *     fts5 answers a delete for a rowid an external-content index never
   *     indexed with SQLITE_CORRUPT ("database disk image is malformed") — out
   *     of the constructor, which is the crash loop. The deployed database is
   *     fully indexed (318,717 = 318,717, measured 2026-09-05), but an install
   *     whose `make backfill-search` never ran is not, and that install is
   *     exactly the one that would meet this migration for the first time.
   *
   * Neither is a promise that nothing can throw: a failed UPDATE still rolls
   * back and rethrows, the same as every other migration here. What is bounded
   * is the set of conditions this migration can SEE coming.
   *
   * Declining pins `user_version` at 10, which blocks every later migration
   * until a human looks (see the advance loop in `migrate`); that stickiness is
   * the point, and it is why nothing is written before the checks: relabelling
   * and then declining would leave nothing for the retry at the next open to
   * find.
   *
   * COUNTED AND DECIDED UNDER THE WRITE LOCK, inside the same `BEGIN IMMEDIATE`
   * that does the writing. `scripts/ensure-serve.sh` rests its
   * concurrent-spawn safety on exactly that property of every migration in this
   * file, and the two things it buys here are a ceiling decision that cannot be
   * taken from a count another opener has already invalidated, and a log line
   * that reports `changes()` — what these UPDATEs actually wrote — rather than a
   * pre-count. A second opener claiming "relabelled 10 / 9" for rows the first
   * one moved is a false entry in the only record this migration leaves.
   *
   * `message_text` carries `AFTER UPDATE` FTS triggers, so those nine rows are
   * re-indexed as a delete+insert of the same text at the same rowid. Rowids are
   * untouched, so this is not the `backfill-search` ordering hazard.
   *
   * `pipeline_event` and `review_run` also carry a `host` column and held ZERO
   * such rows when this was written (measured 2026-09-05 against the deployed
   * DB) — they are named here so the next reader does not have to re-derive that
   * they were considered.
   */
  private migrateMiniHostLabel(): boolean {
    type Outcome =
      | { kind: "clean" }
      | { kind: "declined"; line: string }
      | { kind: "relabelled"; messages: number; texts: number };
    let outcome: Outcome;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const count = (table: string): number =>
        (
          this.db
            .query(`SELECT COUNT(*) AS n FROM ${table} WHERE host = ?`)
            .get(STALE_MINI_HOST) as { n: number }
        ).n;
      const messages = count("messages");
      const texts = count("message_text");
      const unindexed = this.staleTextRowsOutsideFtsIndex();
      if (messages === 0 && texts === 0) {
        outcome = { kind: "clean" };
      } else if (
        messages > MINI_HOST_RELABEL_CEILING ||
        texts > MINI_HOST_RELABEL_CEILING
      ) {
        outcome = {
          kind: "declined",
          line:
            `[store] declining to relabel host ${STALE_MINI_HOST} -> ${CANONICAL_MINI_HOST}: ` +
            `${messages} messages and ${texts} message_text rows carry it, over the ` +
            `ceiling of ${MINI_HOST_RELABEL_CEILING}. That is not the handful of ` +
            `configless CLI runs this migration was written for — something has ` +
            `relabelled history in bulk (the 2026-07-07 mechanism), and rewriting ` +
            `it here would destroy the evidence. This pins user_version below ` +
            `${SqliteStore.MIGRATIONS.at(-1)!.version} and blocks every later ` +
            `migration until a human clears it.`,
        };
      } else if (unindexed !== 0) {
        outcome = {
          kind: "declined",
          line:
            `[store] declining to relabel host ${STALE_MINI_HOST} -> ${CANONICAL_MINI_HOST}: ` +
            (unindexed === null
              ? `the search index (message_text_fts) could not be read`
              : `${unindexed} of the ${texts} message_text rows carrying it are ` +
                `not in the search index`) +
            `. Updating one of those fires the message_text_au trigger, which ` +
            `asks fts5 to delete a rowid it never indexed, and fts5 answers that ` +
            `with SQLITE_CORRUPT out of this constructor — a crash loop under ` +
            `the serve job, not a bad migration. Run \`make backup && make ` +
            `backfill-search\` and open again; this pins user_version below ` +
            `${SqliteStore.MIGRATIONS.at(-1)!.version} until then.`,
        };
      } else {
        // `changes()` per statement, not the counts above: see the doc comment.
        //
        // THE SQL FUNCTION, not bun's `run().changes`, and they are not the same
        // number: measured on this schema, one `UPDATE message_text` touching 10
        // rows reports `changes: 54` from `run()` and 10 from `SELECT changes()`
        // — the former includes the rows the FTS mirroring triggers wrote into
        // the index's shadow tables. `sqlite3_changes()` (which is what the SQL
        // function exposes) excludes trigger-written rows, which is the number
        // this line is claiming to report.
        const changed = (sql: string): number => {
          this.db.run(sql, [CANONICAL_MINI_HOST, STALE_MINI_HOST]);
          return (this.db.query("SELECT changes() AS n").get() as { n: number }).n;
        };
        outcome = {
          kind: "relabelled",
          messages: changed("UPDATE messages SET host = ? WHERE host = ?"),
          texts: changed("UPDATE message_text SET host = ? WHERE host = ?"),
        };
      }
      this.db.exec(outcome.kind === "relabelled" ? "COMMIT" : "ROLLBACK");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (outcome.kind === "declined") {
      this.onOpenLog?.(outcome.line);
      return false;
    }
    if (outcome.kind === "relabelled") {
      this.onOpenLog?.(
        `[store] relabelled host ${STALE_MINI_HOST} -> ${CANONICAL_MINI_HOST}: ` +
          `${outcome.messages} messages, ${outcome.texts} message_text rows`,
      );
    }
    return true;
  }

  /**
   * How many `message_text` rows carrying the stale mini label the FTS index
   * does not hold — `null` when the index cannot be read at all.
   *
   * Scoped to the rows migration 11 is about to UPDATE, not to the whole table:
   * the trigger only fires for those, and a database that is half-backfilled but
   * fully covers these ten rows can be relabelled safely. `_docsize` is the
   * index's own shadow table for the same reason `ftsIndexesEveryTextRow` uses
   * it — `COUNT(*)` on an external-content FTS table resolves through
   * `content=message_text` and reports the CONTENT table's count whatever the
   * index actually holds.
   *
   * A read that throws answers `null` rather than 0: "I could not check" must
   * not be indistinguishable from "there is nothing to worry about" on the one
   * path whose failure mode is a corrupt-index exception in a constructor.
   */
  private staleTextRowsOutsideFtsIndex(): number | null {
    try {
      return (
        this.db
          .query(
            `SELECT COUNT(*) AS n FROM message_text
              WHERE host = ? AND id NOT IN (SELECT id FROM message_text_fts_docsize)`,
          )
          .get(STALE_MINI_HOST) as { n: number }
      ).n;
    } catch {
      return null;
    }
  }

  /** Whether `table` exists at all. */
  private tableExists(table: string): boolean {
    return (
      (
        this.db
          .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
          )
          .all(table) as unknown[]
      ).length > 0
    );
  }

  /**
   * One-time upgrade for the session drill-down page (runs BEFORE SCHEMA so the
   * table's absence is observable — `CREATE TABLE IF NOT EXISTS session_meta`
   * would otherwise materialize it on every open and hide the "old DB" signal):
   * if an EXISTING populated DB has no `session_meta`, drop ALL cursors so the
   * next ingest re-reads every transcript and harvests the historical titles.
   * Row/tag re-ingest is idempotent (the (message_id, request_id) PK dedups), so
   * the re-read only adds the titles. A FRESH DB (no `messages` table yet) skips
   * this entirely and never touches cursors. Same BEGIN IMMEDIATE + re-check
   * locking as the other migrations so concurrent first opens serialize.
   *
   * DANGER — cursor reset rewrites messages.host on historical rows. The full
   * re-read this triggers re-runs the message upsert (`host = excluded.host`)
   * over every historical row, so any host label that shifts between ingests is
   * silently rewritten. That is the exact mechanism behind the 2026-07-07
   * incident where a cursor-reset migration relabelled hosts and corrupted the
   * Prometheus counters. Before shipping ANY cursor-reset migration,
   * run `SELECT host, COUNT(*) FROM messages GROUP BY host` against the live DB
   * and confirm there are no stale/non-canonical labels waiting to be rewritten.
   */
  private migrateSessionMeta(): boolean {
    // Fresh DB (no messages table) or already upgraded — nothing to do.
    if (!this.tableExists("messages") || this.tableExists("session_meta")) return true;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.tableExists("session_meta")) {
        this.db.exec("COMMIT");
        return true;
      }
      // Create it inside the txn so a concurrent loser re-checks and no-ops
      // instead of dropping cursors a second time. SCHEMA's IF NOT EXISTS then
      // finds it already present.
      this.db.exec(
        `CREATE TABLE session_meta (
           session_id TEXT PRIMARY KEY,
           title      TEXT NOT NULL,
           created_at TEXT NOT NULL
         )`,
      );
      // Only re-read when there's history to harvest from; an empty messages
      // table has no titles and no cursors worth clearing. (countStmt isn't
      // prepared yet at migration time, so query directly.)
      //
      // ALL-PROVIDERS, and MANDATORY: pre-SCHEMA at user_version <= 1, so
      // `provider` does not exist yet. "Is there history worth re-reading" is a
      // question about the table, not about one provider, so it is also right.
      const n = (this.db.query("SELECT COUNT(*) AS n FROM messages").get() as {
        n: number;
      }).n;
      if (n > 0) this.db.exec("DELETE FROM cursors");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Fifth upgrade — make every stored path key ABSOLUTE, once.
   *
   * `messages.source_file` and `cursors.file` are keys derived from the ingest
   * roots, and on the 2026-08-03 snapshot ~278k of the former plus ~26k of the
   * latter were stored relative (`data/remote/macpro/…`) — both tables grow, so
   * read those as the size of the job on the day, not as live counts. They are
   * not cwd accidents: they come from the supported config field
   * `"root": "data/remote/macpro"`. What was
   * missing is a DEFINED base — every reader resolved them against
   * `process.cwd()`, so their meaning was a property of the shell that last ran
   * an ingest. Launch one from the wrong directory and the whole cursor set
   * misses, every transcript is re-read from 0, and that re-read re-runs
   * `host = excluded.host` over all of history: the 2026-07-07 mechanism.
   *
   * With `absolutizeConfig` pinning the roots to the config file's directory,
   * new keys are absolute. This rewrites the old ones to match, so the cursors
   * keep hitting — a mechanical prefix swap with a known before and after.
   *
   * IT REFUSES TO GUESS. Without `pathBase` it declines (returns false), which
   * pins `user_version` at 4 and retries at the next open; a fallback to the cwd
   * here would BE the failure this is fixing, on 25.8k keys at once. Two further
   * guards, both cheap, both about the base being the RIGHT one:
   *
   *   1. every relative key must be "plain" — no `..`, no `./`, no leading `/`
   *      — so string concatenation is exactly `join()`;
   *   2. each distinct three-segment prefix, absolutized, must be a directory
   *      that EXISTS. Three stats on this corpus, and the one check that
   *      distinguishes the right base from a plausible wrong one.
   *
   * NO CURSOR RESET (see `migrateAgentDescription` for why that matters): the
   * cursors are rewritten, not cleared, so the next ingest reads zero new bytes.
   */
  private migratePathBase(): boolean {
    // ALL-PROVIDERS, and MANDATORY: this is migration 5 and `provider` arrives
    // in migration 7, so on the upgrade path that runs both this executes with
    // no such column (SCHEMA's `CREATE TABLE IF NOT EXISTS` does not add it to
    // an existing table). A path rewrite must also reach every stored key
    // whatever wrote it.
    const relFiles = (
      this.db
        .query("SELECT DISTINCT source_file AS f FROM messages WHERE source_file NOT LIKE '/%'")
        .all() as { f: string }[]
    ).map((r) => r.f);
    const relCursors = (
      this.db.query("SELECT file AS f FROM cursors WHERE file NOT LIKE '/%'").all() as {
        f: string;
      }[]
    ).map((r) => r.f);
    // Fresh DB, or one already absolutized: satisfied with no base at all, which
    // is what keeps every test store (and every no-config CLI run) at the head
    // version instead of re-running the whole list on each open.
    if (!relFiles.length && !relCursors.length) return true;

    const decline = (why: string) => {
      // NOT `console.warn`. This is library code, and the test suite opens
      // stores with relative keys on purpose; a bare warn printed a five-line
      // paragraph into the output of each one. The CLI passes `onOpenLog` and
      // sees every word of this; a test that does not ask stays silent.
      this.onOpenLog?.(`[store] ${why}`);
      return false;
    };

    const base = this.pathBase;
    if (!base || !isAbsolute(base)) {
      return decline(
        `${relFiles.length} source_file and ${relCursors.length} cursor ` +
          `keys are relative, and no absolute pathBase was supplied — declining ` +
          `to absolutize them. Open the store with the config's baseDir (\`serve\`/` +
          `\`ingest\`/\`sync\` --config) and it will run then. NOT falling back to ` +
          `the process cwd: that is what this migration exists to remove.`,
      );
    }

    const odd = [...relFiles, ...relCursors].find((p) => !isPlainRelativePath(p));
    if (odd !== undefined) {
      return decline(
        `declining to absolutize: ${JSON.stringify(odd)} is not a plain ` +
          `relative path, so a prefix swap would not equal join(). Fix it by hand.`,
      );
    }

    // Three-segment prefixes (`data/remote/macpro`) — the root each key hangs
    // off. If the base is right, these are directories on disk.
    const prefixes = new Set(
      [...relFiles, ...relCursors].map((p) => p.split("/").slice(0, 3).join("/")),
    );
    const missing = [...prefixes].filter((p) => !existsSync(join(base, p)));
    if (missing.length) {
      return decline(
        `declining to absolutize against ${base}: ` +
          `${missing.map((p) => join(base, p)).join(", ")} ` +
          `${missing.length === 1 ? "is not" : "are not"} on disk, so that base is ` +
          `not the one these keys were written under. A remote root whose ` +
          `directory has been retired while its rows remain pins this ` +
          `permanently declined — delete those rows or restore the directory.`,
      );
    }

    const prefix = base.endsWith("/") ? base : `${base}/`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A key that already exists in BOTH spellings would collide on the cursors
      // PK. None do on the deployed DB, but resolving it to the MORE ADVANCED
      // cursor is the only answer that cannot cause a re-read: drop the loser of
      // each pair first, then the swap is free of conflicts.
      this.db.run(
        `DELETE FROM cursors WHERE file IN (
           SELECT r.file FROM cursors r JOIN cursors a ON a.file = ? || r.file
           WHERE r.file NOT LIKE '/%' AND a.offset >= r.offset)`,
        [prefix],
      );
      this.db.run(
        `DELETE FROM cursors WHERE file IN (
           SELECT a.file FROM cursors r JOIN cursors a ON a.file = ? || r.file
           WHERE r.file NOT LIKE '/%' AND a.offset < r.offset)`,
        [prefix],
      );
      this.db.run(`UPDATE cursors SET file = ? || file WHERE file NOT LIKE '/%'`, [
        prefix,
      ]);
      this.db.run(
        `UPDATE messages SET source_file = ? || source_file WHERE source_file NOT LIKE '/%'`,
        [prefix],
      );
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /**
   * Warn, at open, when stored keys and this process's base disagree about WHICH
   * CHECKOUT of this repo is the deployed one — a git worktree, a clone, a `-pr2`
   * copy.
   *
   * The 2026-08-18 mechanism, and it is silent from both ends. An `ingest` run
   * from a worktree resolves its roots against THAT tree's config directory, and
   * the upsert does `source_file = excluded.source_file`, so one full re-read
   * rewrites every historical row to the worktree's spelling. Nothing complains:
   * the rows are all still there, every total is byte-identical, and the
   * transcripts never moved. It surfaces only once the worktree is deleted, when
   * 16,883 of 18,921 sessions answered `/api/session-prompts` with
   * `file-missing` — "transcript no longer on disk" about a file sitting on
   * disk. And it does not heal: the CANONICAL cursors are still at full offset,
   * so those files are never re-read and never re-labelled.
   *
   * BOTH DIRECTIONS, which is what makes it a guard rather than a post-mortem:
   * it fires when the keys sit in a sibling of the base (a canonical open,
   * afterwards) AND when the base sits in a sibling of the keys (the worktree's
   * own ingest — the mistake itself, at the moment it is made). The first cut
   * only did the former, and was measured silent on the real broken database
   * when opened with the worktree as its base.
   *
   * BOTH TABLES, for the same reason. `cursors` alone is the cheap probe, but
   * cursors are DELETED on purpose — by two migrations, by `ingest --relink`, and
   * by the remedy this very message recommends — and a half-applied repair would
   * then leave stranded `messages` rows with nothing left pointing at them. So
   * `messages` is consulted for DETECTION, not only for its count. It has no
   * index on `source_file`, so that is a full scan, and it is the standing price
   * of the guard: a healthy open of the 593 MB production database goes from
   * 8 ms to 321-367 ms (fresh copies; 234 ms with the file warm), once per
   * process — `serve` opens once, the sync job every 600 s, so ~0.06% of a core.
   * A PERMANENT INDEX on `source_file` would make this half a covering range
   * scan like the cursors half, and is deliberately NOT taken: 380k long paths
   * of index to save 0.3 s per 600 s is the wrong side of the trade on a DB
   * whose growth is already something this repo warns about. The cursors half is
   * a covering-index range scan and free. A store with no `pathBase` — every
   * test store, every configless CLI run — returns before either.
   *
   * WARNS, never refuses. Moving or renaming a checkout is legitimate and must
   * not brick every open — and this failure is slow, so noticing it the same day
   * is enough. Refusing is for `assertStorableKey`, the write-time twin, whose
   * rule (relative keys) is wrong under every base.
   *
   * WHAT COUNTS AS A CHECKOUT OF THIS ONE: a sibling directory whose name is a
   * prefix of the base's, or vice versa (`claude-usage-pr2`, `claude-usage2`,
   * `claude-usage.bak` against `claude-usage`) — what `git worktree add` and a
   * hand copy both produce. It relates every root to THE BASE and never two
   * roots to each other, so an open from `…-pr2` names the deployed checkout but
   * not the 26,676 keys `…-pr1` also holds — it fires, and under-enumerates. A
   * sibling with an unrelated name does not trip it, a worktree parked outside
   * the base's parent is missed, and so is one differing only in case. Recall is
   * deliberately favoured over precision INSIDE that relation and not outside
   * it: the cost of a false positive is one log line, the cost of the false
   * negative is this whole comment.
   */
  private warnForeignCheckoutKeys(): void {
    const raw = this.pathBase;
    if (!raw || !this.onOpenLog) return;
    // `pathBase` is a public option and a trailing slash on it is legal. The
    // DETECTION does not depend on this — `dirname`/`basename` strip it
    // themselves — but the base as PRINTED does, and the printed base is what an
    // operator pastes into the repair. Same spelling `migratePathBase`
    // normalizes to.
    const base = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    const parent = dirname(base);
    const name = basename(base);
    // A base at the filesystem root has no sibling to be confused with.
    if (!name || parent === base) return;

    // Every key under the base's PARENT, as the half-open range
    // [`parent/`, `parent/`+max-codepoint). `\u{10FFFF}` encodes to `F4 8F BF BF`,
    // above every valid UTF-8 lead byte, so the range is exactly "keys with that
    // prefix" — no wildcard semantics to escape, and `>`/`<` (unlike `LIKE`,
    // which is case-insensitive by default) can use the `cursors` primary key.
    // `${parent}/` would be `//` when the base sits directly in the filesystem
    // root, and no key starts with that — the whole guard would match nothing.
    const prefix = parent === "/" ? "/" : `${parent}/`;
    const params = { $lo: prefix, $hi: `${prefix}\u{10FFFF}`, $parent: prefix };
    // The checkout root a key hangs off: its path up to the first `/` past the
    // parent. A key that IS a file directly in the parent has no such `/`, and
    // `instr` returns 0 there — the CASE keeps the whole key rather than
    // silently naming the PARENT, which the message would then be inviting an
    // operator to prefix-rewrite.
    const rootOf = (col: string) =>
      `CASE WHEN instr(substr(${col}, length($parent) + 1), '/') = 0 THEN ${col} ` +
      `ELSE substr(${col}, 1, length($parent) + ` +
      `instr(substr(${col}, length($parent) + 1), '/') - 1) END`;
    const groups = (table: "cursors" | "messages", col: "file" | "source_file") =>
      this.db
        .query(
          `SELECT ${rootOf(col)} AS root, COUNT(*) AS n FROM ${table}
            WHERE ${col} > $lo AND ${col} < $hi
            GROUP BY root`,
        )
        .all(params) as { root: string; n: number }[];

    // Grouped in SQL and filtered here: a `LIMIT`ed sample would be ordered by
    // the primary key, and on the 2026-08-18 database — which had both a `-pr1`
    // and a `-pr2` — a 200-row sample named only `-pr1`.
    const related = (root: string) => {
      const seg = root.slice(prefix.length);
      return seg !== name && seg !== "" && (seg.startsWith(name) || name.startsWith(seg));
    };
    const found = new Map<string, { rows: number; cursors: number }>();
    const add = (rs: { root: string; n: number }[], key: "rows" | "cursors") => {
      for (const { root, n } of rs) {
        if (!related(root)) continue;
        const e = found.get(root) ?? { rows: 0, cursors: 0 };
        e[key] += n;
        found.set(root, e);
      }
    };
    add(groups("cursors", "file"), "cursors");
    add(groups("messages", "source_file"), "rows");
    if (!found.size) return;

    // Ordered by the whole weight of a root, not its rows alone: a checkout that
    // kept 26k cursors and no rows is not the least interesting one on the line.
    const weight = (v: { rows: number; cursors: number }) => v.rows + v.cursors;
    const roots = [...found].sort(
      (a, b) => weight(b[1]) - weight(a[1]) || a[0].localeCompare(b[0]),
    );
    const rows = roots.reduce((a, [, v]) => a + v.rows, 0);
    const cursorKeys = roots.reduce((a, [, v]) => a + v.cursors, 0);
    this.onOpenLog(
      `[store] ${rows} messages.source_file and ${cursorKeys} cursor keys are ` +
        `rooted in another checkout of this repo — ${roots.map(([r]) => r).join(", ")} ` +
        `— not the configured base (${base}). One of the two is not the deployed ` +
        `checkout: an ingest run from a worktree rewrites every row it re-reads ` +
        `to that tree's spelling, and once that tree is gone the drill-down ` +
        `reports "transcript no longer on disk" for sessions whose transcript ` +
        `never moved. Run ingest/serve from the deployed checkout, and re-point ` +
        `stray keys with a prefix rewrite of messages.source_file plus deleting ` +
        `the duplicate-spelling cursors — their canonical twins carry the same ` +
        `offsets, so nothing is re-read.`,
    );
  }

  /**
   * Rows per host label — the one query the `migrateSessionMeta` comment has
   * asked an operator to run by hand since 2026-07-07, now emitted at EVERY open
   * (see `SqliteStoreOptions.onOpenLog`), pending migration or not: the drift
   * this exists to catch happened on a database that was already at head.
   *
   * Ordered by label so two runs are diffable. NOT cheap at the call site that
   * matters: `migrate` runs it before `SCHEMA`, so on the first open after this
   * lands `idx_messages_host_timestamp` does not exist yet and this is a full
   * table scan — 0.65 s on the 314k-row snapshot, once. That ordering is the
   * point (the labels are said out loud BEFORE anything re-reads history under
   * them), and 0.65 s of one deployment open is the price of it. Every later
   * call answers off the index.
   *
   * ALL-PROVIDERS, and the ordering above makes it mandatory as well as right.
   * Right, because its one consumer is the migration-open host log and that log
   * is about HOST LABELS, not accounting: a provider whose rows carry a stale
   * label is exactly what it must not hide. Mandatory, because `migrate` calls
   * it BEFORE SCHEMA on a database that may still be at user_version 0, where
   * `provider` does not exist.
   */
  hostHistogram(): Array<{ host: string; messages: number }> {
    if (!this.tableExists("messages")) return [];
    return this.db
      .query(
        "SELECT host, COUNT(*) AS messages FROM messages GROUP BY host ORDER BY host",
      )
      .all() as Array<{ host: string; messages: number }>;
  }

  /**
   * Delete the cursor of every file that is NOT a subagent transcript (per
   * `agentIdFromPath`, the same predicate the parser attributes by), forcing
   * the next ingest to re-read those files from 0 and re-collect agent links.
   * Row/link upserts are idempotent, so this is always safe — just a full
   * re-read. Used by the migration and by `ingest --relink` (the recovery
   * path when an old-code ingest consumed the migration's cursor reset).
   * Returns the number of cursors cleared.
   */
  resetNonSubagentCursors(): number {
    const files = this.db.query("SELECT file FROM cursors").all() as {
      file: string;
    }[];
    const del = this.db.query("DELETE FROM cursors WHERE file = ?");
    let cleared = 0;
    for (const { file } of files) {
      if (agentIdFromPath(file) === null) {
        del.run(file);
        cleared++;
      }
    }
    return cleared;
  }

  /**
   * THE PATH GUARD, the write-time half of the absolutization migration.
   *
   * The migration is ONE-TIME; the writes it fixes are not. Once `user_version`
   * is stamped at 5 nothing revisits `messages.source_file` or `cursors.file`
   * again, so an `ingest --config … <relative-root>` afterwards stores relative
   * keys that stay relative forever — the migration will not come back for them,
   * `resolveSourceFile` joins them against a base they were never written under,
   * and the cursors miss the next time the same tree is scanned from a different
   * spelling. That is the 2026-07-07 mechanism re-entering through the door the
   * migration just closed behind itself.
   *
   * OPT-IN, exactly like `knownHosts`: a store opened without a `pathBase` has
   * no defined base, so it has no standing to call a key wrong — that is every
   * test store and every configless CLI run, all of which keep writing whatever
   * they like. A store that WAS given a base refuses, rather than normalizing:
   * a relative root is relative to somebody's cwd, and joining it onto the base
   * would mint a plausible absolute key pointing at a file that does not exist.
   * An unreadable transcript panel and a silently missed cursor are worse than
   * an ingest that stops with the offending path in the message.
   *
   * ABSOLUTENESS IS NOT ALL IT CHECKS, since PR 1 of the hardening-2 campaign.
   * A key must also sit under one of the directories this run was asked to read
   * (`SqliteStoreOptions.roots` — the resolved scan roots, the Codex rollout
   * root, the opencode database's directory), which is where the class of key
   * that is absolute and still wrong gets refused. See that option's comment for
   * what that class is and, just as importantly, what it is NOT: a CLI run's
   * keys are under its own roots by construction, foreign checkout included.
   * Roots are opt-in, so a store given none behaves exactly as before.
   *
   * It still does not demand a normalized SPELLING of the caller. Both sides go
   * through `normalizePathSpelling` before they are compared, and the side that
   * needs it is the ROOT: a root written `/a/b/../c` or `/root//sub` is a
   * perfectly good directory that no key concatenated under it would ever start
   * with, and failing an ingest over that would be a guard doing harm. The key
   * side matters less than it looks — `/root//p`.startsWith(`/root/`) is already
   * true, so a doubled separator INSIDE a key is not what the normalization
   * saves; what it saves is a key whose own spelling carries the root's `..` or
   * `//`, which is exactly the pair that must keep matching.
   */
  private assertStorableKey(column: string, key: string): void {
    const relative = !isAbsolute(key);
    if (this.pathBase && relative) throw new Error(this.relativeKeyMessage(column, key));
    const roots = this.storableRoots;
    if (!roots) return;
    const norm = normalizePathSpelling(key);
    for (const root of roots) {
      // THE CWD ROOT HAS NO PREFIX TO MATCH ON. `.` and `./` both normalize to
      // `.`, and `normalize` strips exactly that leading `./` off the key the
      // walker built (`./p/s.jsonl` -> `p/s.jsonl`), so neither `norm === "."`
      // nor `norm.startsWith("./")` can ever hold and a prefix test refuses the
      // walker's own keys. `ingest --no-config .` died here on every key it
      // scanned. What "under the cwd" actually means, once both sides are
      // lexically normalized, is: relative, and not climbing out of it.
      if (root === ".") {
        if (!isAbsolute(norm) && norm !== ".." && !norm.startsWith("../")) return;
        continue;
      }
      // Separator boundary, not `startsWith(root)`: `/a/bcd` is not under
      // `/a/b`. The equality arm is for a root that names a single FILE — the
      // opencode database is passed as its directory, but a root spelled as the
      // key itself must not be refused by the guard that was handed it.
      //
      // `/` cannot be a root (`normalizeStorableRoots` refuses it), so there is
      // no root whose own separator is its whole spelling to special-case.
      if (norm === root || norm.startsWith(`${root}/`)) return;
    }
    // RELATIVITY IS DIAGNOSED FIRST, even though it is checked second. A
    // relative key under absolute roots fails containment for a reason that has
    // nothing to do with which trees this run is reading, and a message naming
    // root membership sends the reader after the wrong thing entirely. (A
    // relative key under a relative root — `ingest --no-config ./tree` — is
    // CONTAINED and returned above, which is why this is not a check that
    // relative keys are refused.)
    if (relative) throw new Error(this.relativeKeyMessage(column, key, roots));
    throw new Error(
      `refusing to store ${column} ${JSON.stringify(key)}: it is not under any ` +
        `root this run is reading (${roots.join(", ")}). Every scanner builds ` +
        `its keys out of the roots it was given, so a key outside them is a ` +
        `source that was wired in without its directory joining that set, or a ` +
        `caller storing keys it never scanned — and storing it rewrites history ` +
        `to a spelling nothing here can resolve. Add the tree to the config, or ` +
        `pass it as a root.`,
    );
  }

  /**
   * The refusal a RELATIVE key gets, from either of the two places that reach
   * that conclusion — a store with a `pathBase`, and a store with roots the key
   * cannot be under because it is not absolute.
   *
   * TWO MESSAGES, because the two are not the same finding. Under a `pathBase`
   * a relative key is wrong FOR BEING RELATIVE, and "pass the root absolute" is
   * the fix. Without one it is not: a configless run stores relative keys by
   * design, has no base to resolve them against and nothing to say about
   * absoluteness — the key is merely outside every root this run was handed,
   * and telling that operator their keys must be absolute sends them after a
   * rule that does not apply to the command they ran.
   */
  private relativeKeyMessage(
    column: string,
    key: string,
    roots?: readonly string[],
  ): string {
    if (!this.pathBase) {
      return (
        `refusing to store ${column} ${JSON.stringify(key)}: it is relative, ` +
        `and none of the roots this run is reading ` +
        `(${(roots ?? []).join(", ")}) contains it. A configless run stores ` +
        `keys exactly as its walker built them, so a relative key is storable ` +
        `only under the relative root it was built from.`
      );
    }
    return (
      `refusing to store ${column} ${JSON.stringify(key)}: every stored key ` +
      `must be absolute on a store with a path base (${this.pathBase}). ` +
      `A relative root resolves against the process cwd, which is exactly ` +
      `what the absolutize-paths migration exists to remove, and nothing ` +
      `revisits these keys once that migration has stamped. Pass the root as ` +
      `an absolute path (or via the config, which absolutizes it for you).`
    );
  }

  // --- RowStore --------------------------------------------------------------

  upsert(row: UsageRow): void {
    // Per-root host (multi-host ingest) if the scanner stamped one; otherwise
    // this store's default host (the single-host path).
    const host = row.host ?? this.host;
    // THE HOST GUARD (see `SqliteStoreOptions.knownHosts`). A wrong label is the
    // one corruption every total is blind to — the upsert is idempotent on
    // `(message_id, request_id)`, so a re-ingest under a shifted label leaves
    // costs, token sums and row counts byte-identical and silently moves history
    // between Prometheus series. Throwing aborts the scan with the bad label in
    // the message, which is strictly better than a half-relabelled table: rows
    // already written keep their labels, and nothing is lost — the ingest is
    // resumable and the fix is a config line.
    if (this.knownHosts && !this.knownHosts.has(host)) {
      throw new Error(
        `refusing to store a row under host "${host}": not one of the configured ` +
          `labels (${[...this.knownHosts].sort().join(", ")}). A root is pointing ` +
          `somewhere it should not, or localHost/remotes[].host has changed — ` +
          `fix the config rather than letting a re-ingest relabel history.`,
      );
    }
    // THE PATH GUARD, the write-time twin of the host guard above — same opt-in
    // shape, same refuse-rather-than-half-apply reasoning. See
    // `assertStorableKey`.
    this.assertStorableKey("messages.source_file", row.sourceFile);
    // THE PROVIDER, threaded into the statement rather than refused. Through
    // PR 2 this was a guard that THREW on anything but 'claude', because
    // `upsertStmt` wrote the literal and a foreign row would have been stored —
    // and counted — as Claude. The statement now binds it, so the refusal has
    // nothing left to protect; what the guard's reasoning turns into is the
    // scoped write mark below, which is the half that does not follow from the
    // bind.
    const provider = row.provider ?? DEFAULT_PROVIDER;
    // THE WRITE MARK (see `takeMessagesWriteMark`), bumped before the statement
    // rather than after it: a throw from the write must not leave a reader
    // believing nothing was attempted, and over-reporting a write is free.
    // An unparseable timestamp counts as reaching back to the epoch — a row this
    // store cannot place in time must invalidate every cached span, not none.
    //
    // CLAUDE-ONLY, and this is the live condition PR 2's guard deferred. This is
    // the audit's one WRITE surface — no grep for `FROM messages` can find it.
    // `oldestWriteMs` exists to invalidate the `/api/limits` hourly
    // cache, whose spans hold CLAUDE spend (built from `usageBetween`, Claude by
    // default), so a foreign row reaching back into a frozen hour must not drop
    // that hour: it cannot be in it. An opencode backfill re-reading five years
    // of history would otherwise invalidate every cached hour on the dashboard
    // for spend that no cached hour contains.
    //
    // `seq` STAYS BLIND on purpose: it counts rows this process wrote, nothing
    // invalidates on it (`limits.ts` reads only `oldestWriteMs` and
    // `dataVersion`), and a scoped seq would lie about what the process did.
    this.msgWriteSeq++;
    //
    // A WORK row moves the mark too: under first-seen-wins it can rewrite the
    // tokens of a row stored as personal.
    if (provider === DEFAULT_PROVIDER) {
      const writtenMs = Date.parse(row.timestamp);
      const reachesTo = Number.isFinite(writtenMs) ? writtenMs : 0;
      if (reachesTo < this.msgOldestWriteMs) this.msgOldestWriteMs = reachesTo;
    }
    // THE SESSION DIRT (see `subscribeSessionDirt`). The upsert can rewrite
    // `session_id` along with tokens, model, project, host and agent_id, and
    // does not return the old row — so the OLD session is read first, by the
    // primary key, and only while a memo listens.
    const oldSession = this.dirtPreReads
      ? ((this.dirtPreReads.session.get(row.messageId, row.requestId ?? "") as {
          s: string | null;
        } | null) ?? undefined)
      : undefined;
    const written = this.upsertStmt.run({
      $message_id: row.messageId,
      $request_id: row.requestId ?? "",
      $timestamp: row.timestamp,
      $local_date: localDate(row.timestamp),
      $model: row.model,
      $provider: provider,
      $host: host,
      $project: row.project,
      $session_id: row.sessionId,
      $source_file: row.sourceFile,
      $input: row.input,
      $output: row.output,
      $cache_read: row.cacheRead,
      $cache_write_5m: row.cacheWrite5m,
      $cache_write_1h: row.cacheWrite1h,
      $agent_id: row.agentId,
      $corpus: corpusOf(provider, row.account),
    });
    // `changes` is 0 when the timestamp guard refused the write: nothing moved.
    if (this.dirtPreReads && written.changes > 0) {
      this.markDirtySession(row.sessionId);
      if (oldSession) this.markDirtySession(oldSession.s);
    }
  }

  count(): number {
    return (this.countStmt.get() as { n: number }).n;
  }

  /**
   * Rows in `messages` for one provider — the per-provider half of `count()`.
   *
   * `count()` is deliberately all-providers (see `countStmt`): it answers "how
   * big is this table", which is what a before/after difference around a scan
   * needs. This exists because that difference is now a SUM of two ingests, and
   * the line an operator reads to decide whether the ingest worked ("N new
   * Claude message rows") would otherwise be counting opencode rows as Claude
   * ones. Callers take one of these around the opencode pass and subtract.
   *
   * Answered off `idx_messages_timestamp`, whose last column is `provider`, so
   * it is a covering index SCAN rather than a table scan — still a scan of every
   * index entry, which is what the cost is: re-measured 2026-08-31 on the
   * 339k-row production database, ~9 ms warm (8.6-9.9 ms over 15 runs). Cheap
   * enough for the two calls an ingest pass makes and for a once-a-minute serve
   * tick; not cheap enough to put in a loop.
   */
  countByProvider(provider: string): number {
    return (
      this.db
        .query("SELECT COUNT(*) AS n FROM messages WHERE provider = ?")
        .get(provider) as { n: number }
    ).n;
  }

  // --- AgentLinkStore ---------------------------------------------------------

  upsertLink(link: AgentLink): void {
    // The row's agent before the write: a link can move from one agent to
    // another (`COALESCE(excluded.agent_id, …)`), and both agents' latest link
    // then changes. Read only while a memo listens — see `upsert`.
    const before = this.dirtPreReads
      ? ((this.dirtPreReads.link.get(link.toolUseId) as { a: string | null } | null) ?? null)
      : null;
    const written = this.upsertLinkStmt.run({
      $tool_use_id: link.toolUseId,
      $agent_id: link.agentId ?? null,
      $agent_type: link.agentType ?? null,
      $skill: link.skill ?? null,
      // CAPPED HERE, at the single write point into the DB, rather than in the
      // parser. That used to be a cycle argument — `sanitizeOneLine` lived in
      // `heartbeat.ts`, and `parse.ts` importing it would have closed
      // `parse -> heartbeat -> livestate -> parse` — and it is not one any
      // more: the helper is in the leaf `hbshared.ts`, which imports nothing.
      // What is left is the reason that outlived it: this is the one place
      // every ingest path funnels through, so the column's invariant — one
      // harmless, bounded line — cannot be bypassed by a future caller.
      $description: sanitizeOneLine(link.description, AGENT_DESCRIPTION_MAX_CHARS),
    });
    // `changes` is 0 when the no-op guard skipped the update.
    if (this.dirtPreReads && written.changes > 0) {
      this.markDirtyAgent(link.agentId ?? before?.a);
      this.markDirtyAgent(before?.a);
    }
  }

  // --- AgentTypeStore ---------------------------------------------------------

  upsertAgentType(rec: AgentTypeRecord): void {
    const written = this.upsertAgentTypeStmt.run({
      $agent_id: rec.agentId,
      $agent_type: rec.agentType ?? null,
      $finished_at: rec.finishedAt ?? null,
    });
    // Over-marks a `finished_at`-only change, which no memoized read uses: one
    // session recomputed, against a pre-read to tell the two apart.
    if (this.dirtPreReads && written.changes > 0) this.markDirtyAgent(rec.agentId);
  }

  // --- TagStore ---------------------------------------------------------------

  upsertTag(tag: MessageTag): void {
    this.upsertTagStmt.run({
      $message_id: tag.messageId,
      $request_id: tag.requestId ?? "",
      $kind: tag.kind,
      $name: tag.name,
    });
  }

  // --- SessionMetaStore -------------------------------------------------------

  upsertSessionMeta(meta: SessionMeta): void {
    this.upsertSessionMetaStmt.run({
      $session_id: meta.sessionId,
      $title: meta.title,
      $created_at: meta.createdAt,
    });
  }

  /** Store a session's `/rename` name, latest wins; a blank one clears it. */
  upsertCustomTitle(sessionId: string, customTitle: string): void {
    const name = customTitle.trim();
    if (name) this.upsertCustomTitleStmt.run({ $session_id: sessionId, $custom_title: name });
    else this.clearCustomTitleStmt.run({ $session_id: sessionId });
  }

  /**
   * Store an opencode root session's title, LATEST WINS. Returns the rows
   * written — 0 when the stored title already says this.
   *
   * A separate method rather than a flag on `upsertSessionMeta`, so that the
   * Claude call sites cannot reach this rule by passing an argument wrong — see
   * `upsertOpencodeSessionMetaStmt` for why the two rules differ.
   *
   * `session_meta` IS SHARED WITH THE CLAUDE SIDE and carries no provider
   * column, so latest-wins here would silently overwrite a Claude session's
   * title if the two id spaces could ever meet. The guard is the ID SPACES
   * THEMSELVES, enumerated rather than asserted (measured 2026-08-31, both
   * corpora on this machine):
   *
   *   - opencode: 200 of 200 session ids are `ses_` + 26 characters, 30 in all.
   *     The suffix is mixed-case alphanumeric — NOT hex, which is worth spelling
   *     out because it looks like it (`ses_0053c5c4effetMoBBED1Mb0FMc`).
   *   - Claude: 19,705 of 19,705 distinct `session_id`s are lower-case UUIDs,
   *     8-4-4-4-12 with dashes, 36 in all. None begins with `ses_`.
   *
   * The two are disjoint by LENGTH, by prefix and by alphabet — a UUID contains
   * no `_`, and `ses_` is not a hex group — and the measured intersection is
   * empty. So no machinery guards this: a `provider` column on `session_meta`
   * would be the fix if either producer ever changed its id shape, and that
   * change is what would have to be noticed, not this write.
   */
  upsertOpencodeSessionMeta(meta: SessionMeta): number {
    return this.upsertOpencodeSessionMetaStmt.run({
      $session_id: meta.sessionId,
      $title: meta.title,
      $created_at: meta.createdAt,
    }).changes;
  }

  /**
   * Retitle an opencode session THIS STORE ALREADY KNOWS. Returns the rows
   * written — 0 when there is no such session, or its title already says this.
   *
   * The half of the title rule that has no `created_at` to offer. The ingest
   * reads every root session's title on every pass (a title edit does not bump
   * `message.time_updated`, so it is invisible to the row watermark — see
   * `OpencodeReadResult.titles`), and most of those sessions emit no rows in the
   * pass that notices the new title. `created_at` is "when this dashboard first
   * saw the session", which only the ROWS can answer, so a pass with no row for
   * a session must not invent one: an `UPDATE` touching zero rows is exactly the
   * right no-op for a session this dashboard holds no message for, and it costs
   * no extra read to find that out.
   *
   * Reaches a Claude row exactly as far as `upsertOpencodeSessionMeta` does —
   * see the id-space enumeration there.
   */
  updateOpencodeSessionTitle(sessionId: string, title: string): number {
    return this.updateOpencodeSessionTitleStmt.run({
      $session_id: sessionId,
      $title: title,
    }).changes;
  }

  // --- TextStore --------------------------------------------------------------

  /**
   * Store one searchable entry (and, through the triggers, index it).
   *
   * The text arrives ALREADY truncated — the cap lives in the extractor
   * (`truncateMessageText`), not here, so the in-memory and SQLite sinks hold
   * byte-identical text and the differential test can compare the column
   * directly. That is the opposite of `upsertLink`'s description, which is
   * capped at this write; the difference is that a description has one producer
   * and this text has two (the scanner and the standalone backfill).
   *
   * NO host allow-list check, unlike `upsert`. That guard exists because
   * `messages.host` corruption is invisible in every total and rides into
   * Prometheus; this table is a derived, rebuildable index that no counter reads
   * — the honest cost of a wrong label here is a mis-filtered search.
   */
  upsertText(rec: MessageTextRecord): void {
    this.upsertTextStmt.run({
      $session_id: rec.sessionId,
      $uuid: rec.uuid,
      $kind: rec.kind,
      $project: rec.project,
      $host: rec.host ?? this.host,
      $timestamp: rec.timestamp,
      $text: rec.text,
    });
  }

  // --- the session-provenance reads (GET /api/files, /api/jira, ...) ----------

  /**
   * The (session, op) rows for ONE exact path, newest touch first.
   *
   * A POINT LOOKUP on `idx_session_files_path`, which is why the provenance
   * routes are not cached: the fold routes behind `FOLD_CACHE_MS` are
   * whole-corpus GROUP BYs with no time bound, and these are indexed seeks over
   * a handful of rows. Measured on the production corpus in the PR that added
   * them; a TTL over a caller-supplied path would also be an unbounded key
   * space, which is the thing `FOLD_CACHE_MAX` exists to bound. The one read
   * that is NOT a seek is `sessionPagesUnderRoot` below, and it is not cached
   * either — for the key-space reason, and at a cost stated there.
   */
  sessionFilesForPath(path: string, limit: number, offset = 0): SessionFileRow[] {
    return this.readSessionFileRows(
      `SELECT ${SESSION_FILE_COLS} FROM session_files
        WHERE path = ?
        ORDER BY last_ts DESC LIMIT ? OFFSET ?`,
      [path, limit, offset],
    );
  }

  /**
   * `[prefix, upperBound)` — the half-open range that contains every path under
   * a directory prefix, SPELLED ONCE for the three readers of it.
   *
   * THE BOUND IS A RANGE, NOT A `LIKE`. `path >= prefix AND path < upper` is a
   * range scan on `idx_session_files_path`; `LIKE prefix || '%'` is not, because
   * the index's collation is BINARY and LIKE's default is not. The upper bound
   * increments the prefix's last UTF-16 CODE UNIT (SQLite compares TEXT byte by
   * byte over UTF-8, and JavaScript indexes UTF-16 — the two agree on ordering,
   * which is all this needs) rather than appending a high character, so a path
   * whose next character is a supplementary one — a leading surrogate, 0xD800
   * and up — is still inside the range.
   *
   * AN EMPTY PREFIX THROWS. `"".charCodeAt(-1)` is `NaN` and
   * `String.fromCharCode(NaN)` is U+0000, so the range became
   * `path >= "" AND path < "\u0000"` — which matches NOTHING and reads to the
   * caller as "no session has touched anything under this root". A caller that
   * gets here has a bug; a silent empty answer is the one thing this must not
   * hand it.
   */
  private static prefixRange(prefix: string): [string, string] {
    if (!prefix) {
      throw new Error("sessionFiles: an empty path prefix has no range (see prefixRange)");
    }
    const upper =
      prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return [prefix, upper];
  }

  /**
   * Every (session, path, op) row under a directory PREFIX — the bulk form the
   * backfill of a whole wiki reads. See `prefixRange` for the bound.
   */
  sessionFilesUnderRoot(prefix: string, limit: number, offset: number): SessionFileRow[] {
    const [lo, hi] = SqliteStore.prefixRange(prefix);
    return this.readSessionFileRows(
      `SELECT ${SESSION_FILE_COLS} FROM session_files
        WHERE path >= ? AND path < ?
        ORDER BY path, session_id, op LIMIT ? OFFSET ?`,
      [lo, hi, limit, offset],
    );
  }

  /** Total rows under a prefix, so a paginated read can say how much it capped. */
  sessionFilesUnderRootCount(prefix: string): number {
    const [lo, hi] = SqliteStore.prefixRange(prefix);
    return (
      this.db
        .query("SELECT COUNT(*) AS n FROM session_files WHERE path >= ? AND path < ?")
        .get(lo, hi) as { n: number }
    ).n;
  }

  /**
   * ONE ROW PER PAGE under a directory prefix, newest qualifying write first —
   * the aggregated form a wiki reads to date its pages by the sessions that
   * wrote them, with mass writes discounted.
   *
   * THE FAN-OUT DISCOUNT IS THE POINT, and it is computed HERE rather than by
   * folding `sessionFilesUnderRoot`'s rows in a handler. That form pages at
   * `FILES_ROOT_LIMIT`, and how many pages a session wrote under a root is a
   * whole-corpus fact a paged read cannot see — doubly so per SESSION, whose
   * touches span hours. A touch is DISCOUNTED when the session that made it
   * TOUCHED `bulk` or more distinct `.md`/`.mdx` paths under this prefix through
   * a write or a bash command, and a page whose every write is discounted is
   * ABSENT from the answer: that is the same fallback a page whose every commit
   * was a sweep already takes on the caller's side, and inventing a date for it
   * is the one thing that would make the axis useless.
   *
   * BASH COUNTS TOWARD THE THRESHOLD, writes alone do not decide it. The sweep
   * shape this exists to discount is as often a shell loop running `sed -i` over
   * every page it globbed as a run of Write calls, and that has hundreds of `bash` rows
   * and no `write` ones at all — counting writes alone left it undiscounted and
   * then stamped its `bash` touch on every page it swept. What each COLUMN
   * counts is unchanged: `w` and `s` see writes, `b` sees bash.
   *
   * RELATIVE TO THE QUERIED ROOT, which is a choice and not an oversight. A
   * 20-page sweep under `/wiki` read back at `root=/wiki/plans` touched 3 pages
   * there, so under that root it is authorship. Callers query wiki roots, where
   * that is the answer they want; a caller that queries a subdirectory of one is
   * asking a narrower question and gets its narrower answer.
   *
   * THE COUNT IS A FACT ABOUT THE LEDGER, never about the filesystem: this
   * service cannot see the wiki's working tree, so a rule that counted only
   * pages still on disk would be unimplementable where it runs. The extension
   * filter is the one page qualifier that survives into SQL, and it keeps a
   * session's `scripts/*.ts` and `flows/*.json` touches from inflating its page
   * count. It is `substr`, not `LIKE`: LIKE folds ASCII case by default, so
   * `path LIKE '%.md'` also matches `NOTES.MD` — "a page" here is the two
   * extensions the reader renders, spelled the way the reader spells them.
   *
   * PER SESSION, NOT PER MINUTE, and that was measured rather than assumed: the
   * passes that flatten the axis trickle. One session wrote 112 pages of
   * meadow-kode-wiki over 135 minutes at a median of 3 a minute, so a
   * per-minute rule of any threshold that does not also delete real work leaves
   * that pile essentially whole (102 → 92).
   *
   * A TIMESTAMP THE INGEST CANNOT HAVE WRITTEN IS IGNORED EVERYWHERE — not in
   * `bulky`, not in `w`/`b`/`s`. `MAX(last_ts)` runs over raw TEXT, so a
   * zone-less string sorted above every canonical one, won the max, and then
   * failed the handler's `parseZonedInstant` — which dropped the WHOLE page,
   * good zoned writes and all. Both ingest seams write
   * `YYYY-MM-DDTHH:MM:SS[.fff]Z` (`src/session-files.ts` copies the transcript's
   * own field, `src/opencode-ingest.ts` calls `toISOString`), and all 3,004
   * production rows match it, so the two GLOBs below are the shape and not a
   * guess. They pin the SHAPE, not validity: a conforming impossible date still
   * passes and is dropped by the handler's own parse (see `touchMs`).
   *
   * THE ORDERING ASSUMPTION IS LEXICOGRAPHIC ISO. `MAX(last_ts)` over TEXT is
   * the newest instant only because that shape sorts chronologically as bytes
   * WITHIN ONE WIDTH. The two GLOBs admit two widths, and across them the order
   * is not chronological: `Z` (0x5A) sorts above `.` (0x2E), so a seconds-only
   * row beats a millisecond row of the same second (measured: `…08:00:00Z`
   * wins over `…08:00:00.500Z`). Sub-second, and no ingest seam writes the
   * seconds form today. An offset spelling (`…+02:00`) would compare wrong by
   * hours, and the GLOBs are what keep one out rather than a comment asking
   * nobody to produce one.
   *
   * NOT A SEEK, unlike the three reads above it — the caveat `docs/api.md` now
   * carries. The range bound (`prefixRange`) is still a scan of
   * `idx_session_files_path`, but the per-session count and the per-page fold
   * are `GROUP BY`s over every row inside it. It costs ~90-145 ms for an 82k-row
   * root, synchronous on the request thread like every `bun:sqlite` read; the
   * measurement behind that range is in `docs/api.md`'s cached-folds section,
   * stated once.
   *
   * `limit + 1` rows are read so `truncated` is a fact rather than a guess: the
   * grouped read has no `offset` to page with, so a clipped answer is the one
   * thing the caller has to be told about.
   */
  sessionPagesUnderRoot(
    prefix: string,
    bulk: number,
    limit: number,
    /**
     * Optional upper bound on `last_ts` (inclusive), for replaying the answer
     * as of an instant. It drops whole (session, path, op) rows, so a session
     * that spans the bound loses that row and can fall under `bulk`.
     */
    untilIso: string | null = null,
  ): { pages: SessionPageRow[]; truncated: boolean } {
    const [lo, hi] = SqliteStore.prefixRange(prefix);
    const untilSql = untilIso === null ? "" : "AND last_ts <= ?";
    const untilArgs = untilIso === null ? [] : [untilIso];
    const rows = this.db
      .query(
        `WITH touches AS (
           SELECT session_id, path, op, last_ts
             FROM session_files
            WHERE path >= ? AND path < ?
              AND (substr(path, -3) = '.md' OR substr(path, -4) = '.mdx')
              -- The millisecond form FIRST: it is what both ingest seams write,
              -- so the OR short-circuits on nearly every row (measured 152 ms
              -- -> 141 ms on an 82k-row root).
              AND (last_ts GLOB '${CANONICAL_TS_MILLIS_GLOB}'
                OR last_ts GLOB '${CANONICAL_TS_GLOB}')
              ${untilSql}
         ), bulky AS (${BULKY_SESSIONS_SQL("touches")})
         SELECT path,
                MAX(CASE WHEN op = 'write' THEN last_ts END) AS w,
                MAX(CASE WHEN op = 'bash'  THEN last_ts END) AS b,
                -- Defensive: with (session_id, path, op) as the primary key a
                -- session appears at most once per page per op, so this DISTINCT
                -- is redundant today. It costs nothing and states the intent.
                COUNT(DISTINCT CASE WHEN op = 'write' THEN session_id END) AS s
           FROM touches
          WHERE session_id NOT IN (SELECT session_id FROM bulky)
          GROUP BY path
         HAVING w IS NOT NULL
          ORDER BY w DESC, path
          LIMIT ?`,
      )
      .all(lo, hi, ...untilArgs, bulk, limit + 1) as Array<{
      path: string;
      w: string;
      b: string | null;
      s: number;
    }>;
    return {
      pages: rows.slice(0, limit).map((r) => ({
        path: r.path,
        writeTs: r.w,
        bashTs: r.b,
        sessions: r.s,
      })),
      truncated: rows.length > limit,
    };
  }

  /**
   * The SESSIONS that edited anything under a directory prefix inside
   * `[sinceIso, untilIso]`, with the files each one edited — the `?sessions=1`
   * form of `/api/files`.
   *
   * ANY EXTENSION, unlike the summary form: a session's work includes the
   * `.csv`/`.sql`/`.yaml` beside a page. Only `write` and `bash` rows count; a
   * `read` is not work. Rows outside the canonical timestamp shape are ignored,
   * as on the summary form, because the bounds below are TEXT comparisons.
   *
   * A (session, path, op) row whose `last_ts` is after `untilIso` is DROPPED
   * before anything else is computed from it except the session span: `first`
   * and `last` are over all the session's rows under the prefix, so a caller can
   * see a session that runs past `until`. A session qualifies when a kept row
   * has `last_ts >= sinceIso`. `bulky` is `BULKY_SESSIONS_SQL` over the kept
   * rows — the summary form's rule under the same `until`, except that a row
   * with a non-canonical `first_ts` is ignored here (this form reports that
   * column) and counted there, which checks `last_ts` only.
   *
   * Up to `sessionLimit` sessions, newest `last` first (`limit + 1` read, so
   * `truncated` is a fact), and up to `fileLimit` files each, most edits first.
   */
  sessionsUnderRoot(
    prefix: string,
    sinceIso: string,
    untilIso: string,
    bulk: number,
    sessionLimit: number,
    fileLimit: number,
  ): { sessions: SessionWorkRow[]; truncated: boolean } {
    const [lo, hi] = SqliteStore.prefixRange(prefix);
    const canonical = (col: string) =>
      `(${col} GLOB '${CANONICAL_TS_MILLIS_GLOB}' OR ${col} GLOB '${CANONICAL_TS_GLOB}')`;
    const touches = `touches AS (
           SELECT session_id, provider, path, op, first_ts, last_ts, n
             FROM session_files
            WHERE path >= ? AND path < ?
              AND op IN ('write', 'bash')
              AND ${canonical("last_ts")} AND ${canonical("first_ts")}
         ), kept AS (
           SELECT * FROM touches WHERE last_ts <= ?
         )`;
    const picked = this.db
      .query(
        `WITH ${touches}, picked AS (
           SELECT session_id FROM kept GROUP BY session_id HAVING MAX(last_ts) >= ?
         ), bulky AS (${BULKY_SESSIONS_SQL("kept")})
         SELECT t.session_id AS id,
                MIN(t.provider) AS provider,
                MIN(t.first_ts) AS f,
                MAX(t.last_ts) AS l,
                t.session_id IN (SELECT session_id FROM bulky) AS bulk
           FROM touches t
          WHERE t.session_id IN (SELECT session_id FROM picked)
          GROUP BY t.session_id
          ORDER BY l DESC, t.session_id
          LIMIT ?`,
      )
      .all(lo, hi, untilIso, sinceIso, bulk, sessionLimit + 1) as Array<{
      id: string;
      provider: string;
      f: string;
      l: string;
      bulk: number;
    }>;
    const head = picked.slice(0, sessionLimit);
    const files = new Map<string, SessionWorkFile[]>();
    if (head.length) {
      const holes = head.map(() => "?").join(", ");
      const rows = this.db
        .query(
          `WITH ${touches}
           SELECT session_id AS s, path, SUM(n) AS edits,
                  MIN(first_ts) AS f, MAX(last_ts) AS l
             FROM kept
            WHERE session_id IN (${holes})
            GROUP BY session_id, path
            ORDER BY session_id, edits DESC, l DESC, path`,
        )
        .all(lo, hi, untilIso, ...(head.map((r) => r.id) as never[])) as Array<{
        s: string;
        path: string;
        edits: number;
        f: string;
        l: string;
      }>;
      for (const r of rows) {
        let list = files.get(r.s);
        if (!list) files.set(r.s, (list = []));
        if (list.length < fileLimit) {
          list.push({ path: r.path, edits: r.edits, firstTs: r.f, lastTs: r.l });
        }
      }
    }
    return {
      sessions: head.map((r) => ({
        sessionId: r.id,
        provider: r.provider,
        firstTs: r.f,
        lastTs: r.l,
        bulk: r.bulk === 1,
        files: files.get(r.id) ?? [],
      })),
      truncated: picked.length > sessionLimit,
    };
  }

  /**
   * The text of each session's FIRST prompt — typed, or a peer session's
   * message — (`kind = 'user'`, earliest
   * `timestamp`, then lowest id), as stored — already capped at 8 KB by the
   * extractor. Sessions with no prompt row are absent: every opencode session,
   * and Claude sessions ingested before `message_text` existed.
   */
  sessionsFirstPrompt(sessionIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT m.session_id AS s, m.text AS text
           FROM message_text m
           JOIN (
             SELECT CAST(substr(MIN(printf('%s!%019d', timestamp, id)), -19) AS INTEGER) AS id
               FROM message_text
              WHERE session_id IN (${holes}) AND kind = 'user'
              GROUP BY session_id
           ) w ON w.id = m.id`,
      )
      .all(...(sessionIds as never[])) as { s: string; text: string }[];
    for (const r of rows) out.set(r.s, r.text);
    return out;
  }

  private readSessionFileRows(sql: string, params: unknown[]): SessionFileRow[] {
    return (this.db.query(sql).all(...(params as never[])) as SessionFileSqlRow[]).map((r) => ({
      sessionId: r.session_id,
      provider: r.provider,
      host: r.host,
      agentId: r.agent_id,
      path: r.path,
      op: r.op as SessionFileOp,
      firstTs: r.first_ts,
      lastTs: r.last_ts,
      n: r.n,
    }));
  }

  /** The sessions that referenced one Jira key, with their reference counts. */
  sessionsForJira(key: string, limit: number): Array<{ sessionId: string; refs: number }> {
    return (
      this.db
        .query(
          `SELECT session_id AS sessionId, refs FROM session_jira
            WHERE key = ? ORDER BY refs DESC, session_id LIMIT ?`,
        )
        .all(key, limit) as Array<{ sessionId: string; refs: number }>
    );
  }

  /**
   * `sessionsForJira` for many keys in ONE query: key -> its session ids, at
   * most `limitPerKey` each.
   *
   * THE SAME ROWS IN THE SAME ORDER as one `sessionsForJira(key, limit)` per
   * key — the window's `ORDER BY` is that query's — so the cap keeps the same
   * sessions and `/api/jira/keys` sums their cost in the same order as
   * `/api/jira`. A key with no rows is absent from the map.
   */
  sessionsForJiraKeys(keys: readonly string[], limitPerKey: number): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!keys.length) return out;
    const rows = this.db
      .query(
        `SELECT key, session_id AS sessionId FROM (
           SELECT key, session_id,
                  ROW_NUMBER() OVER (PARTITION BY key ORDER BY refs DESC, session_id) AS rn
             FROM session_jira WHERE key IN (${keys.map(() => "?").join(", ")})
         ) WHERE rn <= ? ORDER BY key, rn`,
      )
      .all(...(keys as never[]), limitPerKey) as Array<{ key: string; sessionId: string }>;
    for (const r of rows) {
      let ids = out.get(r.key);
      if (!ids) out.set(r.key, (ids = []));
      ids.push(r.sessionId);
    }
    return out;
  }

  /**
   * Session id -> how many distinct Jira keys it names, over ALL its keys (not
   * only the ones a caller asked about). A seek on `session_jira`'s PK. The
   * divisor of `/api/jira`'s `splitCost`; an id with no rows is absent.
   */
  jiraKeysNamed(ids: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (!ids.length) return out;
    const rows = this.db
      .query(
        `SELECT session_id AS k, COUNT(*) AS n FROM session_jira
          WHERE session_id IN (${ids.map(() => "?").join(", ")}) GROUP BY session_id`,
      )
      .all(...(ids as never[])) as Array<{ k: string; n: number }>;
    for (const r of rows) out.set(r.k, r.n);
    return out;
  }

  /**
   * Title / provider / host / span / cost for a set of session ids, in ONE
   * query per fact.
   *
   * COST IS `costForTokens` PER MODEL, folded — the identical arithmetic
   * `sessionDetail` does for the drill-down, which is what makes the alignment
   * contract checkable: `/api/files` and `/api/session?id=` must agree to the
   * cent for the same session. Any shortcut here (a single SUM priced at one
   * model) would break that silently, because both numbers would still look
   * like dollars.
   *
   * PROVIDER-BLIND, `sessionDetail`'s ruling: these routes answer about whatever
   * session was asked for.
   *
   * `agent_id` IS IN THE GROUP BY, and that is what `delegatedCostUSD` costs:
   * the row count per session is multiplied by its number of distinct agents
   * plus one (the main loop's NULL), so a heavily-delegating campaign session
   * fans one row per model into a dozen. It stays an INDEXED SEEK either way —
   * the `IN (...)` on `messages.session_id` is unchanged and the extra grouping
   * key is applied to the rows that seek already returned — which is the
   * argument the provenance-route header makes. MEASURED on the production
   * corpus (2026-09-16, 390,642 message rows): 200 random sessions went 205 rows
   * / 1.3 ms to 258 rows / 1.6 ms, and the three sessions of a real wiki page
   * 4 rows / 0.5 ms to 21 rows / 0.6 ms. The worst case is the 200 HEAVIEST
   * sessions of the corpus asked for at once — 346 rows / 111 ms to 4,923 rows
   * / 141 ms. `/api/jira/keys` reaches past it: its 200 heaviest keys union
   * 3,767 sessions (2 chunks), and that whole request measured 134-153 ms warm
   * over HTTP (2026-09-29), synchronous on the request thread.
   *
   * Every derived number is a SUM over those rows, and `costForTokens` is linear
   * in the token counts, so splitting a group cannot move the total: the
   * alignment contract with `sessionDetail` holds unchanged, and a test pins it.
   */
  sessionFacts(ids: readonly string[]): Map<string, SessionFacts> {
    const out = new Map<string, SessionFacts>();
    if (!ids.length) return out;
    const holes = ids.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT session_id AS k, model, provider, agent_id AS agentId,
                MIN(timestamp) AS first, MAX(timestamp) AS last,
                GROUP_CONCAT(DISTINCT host) AS hosts,
                ${TOKEN_SUM_SQL}
           FROM messages WHERE session_id IN (${holes})
          GROUP BY session_id, model, provider, agent_id`,
      )
      .all(...(ids as never[])) as Array<
      GroupRow & {
        provider: string;
        agentId: string | null;
        first: string;
        last: string;
        hosts: string | null;
      }
    >;
    /** session -> model -> that model's share of the session's cost. */
    const byModel = new Map<string, Map<string, number>>();
    for (const r of rows) {
      let f = out.get(r.k);
      if (!f) {
        out.set(
          r.k,
          (f = {
            sessionId: r.k,
            title: null,
            provider: r.provider,
            hosts: [],
            first: r.first,
            last: r.last,
            costUSD: 0,
            messages: 0,
            model: null,
            delegatedCostUSD: 0,
          }),
        );
      }
      const cost = costForTokens(r.model, r);
      f.costUSD += cost;
      // Below the main loop — `agent_id IS NULL` is the main loop's own rows.
      if (r.agentId !== null) f.delegatedCostUSD += cost;
      let models = byModel.get(r.k);
      if (!models) byModel.set(r.k, (models = new Map()));
      models.set(r.model, (models.get(r.model) ?? 0) + cost);
      f.messages += r.messages;
      if (r.first < f.first) f.first = r.first;
      if (r.last > f.last) f.last = r.last;
      for (const h of (r.hosts ?? "").split(",")) if (h && !f.hosts.includes(h)) f.hosts.push(h);
    }
    for (const [k, models] of byModel) {
      const f = out.get(k);
      // Most expensive first, then by CODEPOINT — see `SessionFacts.model` for
      // why the tie-break is neither row order nor `localeCompare`.
      if (f) {
        f.model =
          [...models].sort(
            (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
          )[0]?.[0] ?? null;
      }
    }
    for (const [k, name] of this.sessionDisplayNames(ids)) {
      const f = out.get(k);
      if (f) f.title = name;
    }
    return out;
  }

  /**
   * The merge-shaped events of a set of sessions, with the git confirmation
   * where one exists.
   *
   * TWO ROWS PER PR IS THE NORMAL SHAPE, not a defect: `pipeline_merge_event`
   * carries both the `squash-composed` that wrote the message and the
   * `merge-cmd` that ran, and the ledger's own `dedupeMerges` folds them in
   * code. This mirrors that fold's OUTER key — one row per (session, CANONICAL
   * repo, pr_number) — without its inner tool_use_id stage.
   *
   * THAT STAGE CANNOT CHANGE `mergeOk` AND IT CAN CHANGE BOTH `repo` AND THE
   * ROW COUNT. Three claims; an earlier version of this comment asserted all
   * three could not change. Two can.
   * `dedupeMerges` does not canonicalize the column: it DERIVES a repo —
   * `blockRepo(cmd, comp, anchored)`, explicit-over-fallback across the two
   * events of ONE block, then `reconcileRepos`, which folds two BLOCKS of one
   * merge that named two repos — where this canonicalizes `e.repo` per event
   * and keys on the result. So a merge whose halves named different repos is
   * ONE ledger row spelled with the explicit repo and TWO rows here.
   *
   * MEASURED, not derived: session `05c4a046-…`, PR 2 — the `squash-composed`
   * block stood in `…/muninn`, the `merge-cmd` block `cd`-ed to `…/mimir`, and
   * they carry different `tool_use_id`s. `/api/pipeline` reports 2 merges for
   * that session (mimir#2, mimir#3); this route reports 3 — muninn#2
   * with `mergeOk: false`, mimir#2 with `mergeOk: true`, mimir#3. Both answers
   * are honest about what they are: the ledger's is a judgement about which
   * repo a merge was AIMED at, and this is one row per (session, canonical
   * repo, PR) as recorded. A caller joining the two must join on PR and
   * session, never on `repo`. `docs/api.md` says so at `/api/merges`.
   *
   * `mergeOk` is the one field the block stage provably cannot move: it ORs
   * within a block and across blocks, and this ORs over the group.
   *
   * THE REPO KEY IS CANONICALIZED FIRST, through `canonRepoKey` and the same
   * `repoAliasMap` the ledger builds from `config.repoPaths` — and, since fix
   * round 1, through the same `repoFoldRoots` too, so a `<checkout>-wt-<name>`
   * sibling folds here as it folds there. The comment below has claimed parity
   * with `buildPipelineLedger`'s confirmation lookup since the alias map arrived; the
   * sibling fold shipped on one side only, and `/api/merges` showed one merge
   * of claude-usage #207 as two rows for it. The raw column is
   * not a repo identity: one real merge is recorded under a checkout PATH in the
   * composition's Bash block and under the GitHub COORDINATE in the command's,
   * and keying on it split PR 313 of `meadow-e2e-tests` into two rows — one
   * confirmed with no url, one unconfirmed with one (measured on the corpus,
   * session `0773d604-8a88-4504-92e2-e91a9efd9aa6`). `merge_confirm.project`
   * is canonicalized on the same rule, which is why the confirmation is joined
   * in code rather than in SQL.
   *
   * `mergedAt` IS THE EVENT'S OWN `timestamp`, not `merge_confirm.confirmed_at`:
   * the latter is when the refresher last SCRAPED the repo, which for a merge
   * from last month is today. The view exposes no merged-at of its own.
   *
   * `subject` comes from `merge_confirm` and is NULL for an unconfirmed merge —
   * a composition whose `gh pr merge` left no confirmation in git yet. Null
   * means "not confirmed", never "no subject". UNDER THE ROW'S OWN KEY it is
   * the confirmation of that PR NUMBER, subject unchecked — unlike the ledger,
   * which compares the row's own subject too, so the two surfaces can still
   * disagree on an own-key subject (an edited squash title, a `--subject` that
   * was a shell substitution); the state the ledger reports is unaffected. A row
   * with NOTHING under its own key takes the ledger's subject fallback, through
   * the same `confirmFor` (review-4 PR 6): keyed on a directory that is not a
   * repository, it may be confirmed by its subject in another repo. `repo` is
   * never rewritten by that.
   */
  mergesForSessions(
    ids: readonly string[],
    aliases?: ReadonlyMap<string, string>,
    prNodeIds?: readonly LedgerPrNodeId[],
    /** The export's merges, confirming a node-id-resolved row as the ledger does (`exportConfirmLookup`). */
    exported?: { merges: readonly LedgerExportedMerge[]; repoUrls?: Record<string, string> },
  ): SessionMergeRow[] {
    if (!ids.length) return [];
    const holes = ids.map(() => "?").join(", ");
    // A numberless enqueue that names its PR by node id takes that PR here as
    // in the ledger (`resolveNodeIdMerges`), so the row joins its ledger twin.
    const raw = this.db
      .query(
        `SELECT e.session_id AS sessionId, e.repo AS repo, e.project AS project,
                e.pr_number AS prNumber,
                e.timestamp AS mergedAt, e.uuid AS uuid, e.seq AS seq,
                e.tool_use_id AS toolUseId, e.merge_ok AS mergeOk,
                e.merge_queued AS mergeQueued, e.kind AS kind, e.quote AS quote,
                CASE WHEN ${notHookRefused("e")} THEN 0 ELSE 1 END AS hookRefused,
                ${NUMBERLESS_FLAGS_COL}
           FROM pipeline_merge_event e
          WHERE e.session_id IN (${holes})
          ORDER BY e.timestamp`,
      )
      .all(...(ids as never[])) as Array<{
      sessionId: string;
      repo: string;
      project: string;
      prNumber: number | null;
      mergedAt: string;
      uuid: string;
      seq: number;
      toolUseId: string | null;
      mergeOk: number;
      mergeQueued: number;
      kind: string;
      quote: string;
      hookRefused: number;
      flags: string | null;
    }>;
    if (!raw.length) return [];
    const former = this.formerKeyer(aliases);
    if (former) for (const r of raw) r.repo = former(r.repo, r.mergedAt);
    const rows = resolveNodeIdMerges(raw, prNodeIds);
    // Every project the merge table ever named, as the ledger's `repoProjects`
    // (fix round 2 batch 2): the asked sessions' own projects alone left a
    // `<known>-<suffix>` row unfolded when no asked session ran in `<known>`.
    const allProjects = this.mergeProjects();
    const foldRoots = repoFoldRoots(aliases, [...rows.map((r) => r.project), ...allProjects]);
    const canon = (repo: string) =>
      canonRepoKey(repo, aliases as Map<string, string> | undefined, foldRoots);

    // The confirmations, keyed on `canon(project)` by `buildConfirmIndex`. A SQL
    // join cannot do this: the canonicalization is a JavaScript function, and
    // joining on the raw column is what made a confirm written under `org/repo`
    // invisible to an event written under the checkout path. Every confirmation
    // of the PRs asked is read, whatever its repo — the subject fallback needs
    // all of them to tell one candidate from two.
    const prs = [...new Set(rows.map((r) => r.prNumber).filter((n): n is number => n !== null))];
    const confirms = prs.length
      ? (this.db
          .query(
            `SELECT project, pr_number AS prNumber, sha, subject,
                    confirmed_at AS confirmedAt, source, merged_at AS mergedAt,
                    merged_at_approx AS mergedAtApproxInt FROM merge_confirm
              WHERE pr_number IN (${prs.map(() => "?").join(", ")})`,
          )
          .all(...(prs as never[])) as any[]).map(({ mergedAtApproxInt, ...c }) => ({
          ...c,
          ...(mergedAtApproxInt ? { mergedAtApprox: true } : {}),
        })) as LedgerConfirm[]
      : [];
    if (former) splitFormerConfirms(confirms, former);
    const index = buildConfirmIndex(confirms, canon, [], aliases);
    // The repository keys `confirmFor`'s rule 2 reads, WHOLE as the ledger's
    // input reads them — and only when a row reaches the fallback, which most
    // requests never do.
    let wholeRepos = false;
    const fallbackIndex = () => {
      if (!wholeRepos) {
        wholeRepos = true;
        const confirmed = this.db
          .query(`SELECT DISTINCT project AS p FROM merge_confirm`)
          .all() as { p: string }[];
        for (const p of [...allProjects, ...confirmed.map((r) => r.p)]) {
          index.repos.add(canon(p));
        }
      }
      return index;
    };
    const soleRepo = soleRepoPrs(rows, canon);

    // Each group's own SUBJECT, as `dedupeMerges` derives a row's: per Bash
    // block the composition's quote, else the command's `--subject`; across
    // blocks, the first block that has one.
    const blockSubjects = new Map<string, Map<string, { comp: string | null; arg: string | null }>>();
    const byKey = new Map<string, SessionMergeRow>();
    // The earliest QUEUED attempt per group: the ledger's `queuedMs` (fix round 1).
    const queuedMs = new Map<string, number>();
    // The earliest node-id-resolved command per group: the ledger's `resolvedMsOf`.
    const resolvedMs = new Map<string, number>();
    for (const [i, r] of rows.entries()) {
      const repo = canon(r.repo);
      // The BLOCK key `dedupeMerges` falls back to when a merge carries no PR
      // number, so two unrelated bare merges in one session cannot collapse into
      // one row claiming to be both.
      const blockKey = r.toolUseId
        ? `id\u0000${r.toolUseId}`
        : `uuid\u0000${r.uuid}\u0000${r.seq}`;
      const key = `${r.sessionId}\u0000${repo}\u0000${r.prNumber ?? blockKey}`;
      let blocks = blockSubjects.get(key);
      if (!blocks) blockSubjects.set(key, (blocks = new Map()));
      let block = blocks.get(blockKey);
      if (!block) blocks.set(blockKey, (block = { comp: null, arg: null }));
      if (r.kind === "squash-composed") block.comp ??= r.quote;
      else if (r.kind === "merge-cmd" && block.arg === null) block.arg = mergeSubjectArg(r.quote);
      if (r.mergeQueued) {
        const ms = Date.parse(r.mergedAt);
        const was = queuedMs.get(key);
        if (!Number.isNaN(ms) && (was === undefined || ms < was)) queuedMs.set(key, ms);
      }
      if (r !== raw[i] && r.toolUseId) {
        const ms = Date.parse(r.mergedAt);
        const was = resolvedMs.get(key);
        if (!Number.isNaN(ms) && (was === undefined || ms < was)) resolvedMs.set(key, ms);
      }
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          sessionId: r.sessionId,
          repo,
          prNumber: r.prNumber,
          mergedAt: r.mergedAt,
          // Set below, once every block of the group is in.
          subject: null,
          mergeOk: !!r.mergeOk,
          queued: !!r.mergeQueued,
          via: r.kind === "merge-cmd" ? "merge-cmd" : "squash-composed",
        });
        continue;
      }
      // `mergeOk` UNIONS, which is what the ledger computes for the same key:
      // `dedupeMerges` ORs within a tool_use block (`list.some`) and ORs again
      // across blocks (`prev.mergeOk || row.mergeOk`), so its per-block
      // precedence stage cannot change the answer for this field. The EARLIEST
      // timestamp is kept (the rows arrive ordered), so a PR's `mergedAt` is
      // when the session started merging it.
      prev.mergeOk = prev.mergeOk || !!r.mergeOk;
      prev.queued = prev.queued || !!r.mergeQueued;
      // `via` takes `dedupeMerges`' precedence, for the same reason: the command
      // that RAN outranks the message that was composed, whichever arrived
      // first — see `SessionMergeRow.via`.
      if (r.kind === "merge-cmd") prev.via = "merge-cmd";
    }
    // E11: the ledger's `e11Refuses` on the same (session, PR number) basis
    // (`e11Bases`), never this group's own events: `reconcileRepos` joins repo
    // keys `canon` keeps apart (round-20 P4, fix round 3, the class check).
    const e11 = e11Bases(rows.map((r) => ({ ...r, timestamp: r.mergedAt })));
    const olderThanRow = (row: SessionMergeRow, c: LedgerConfirm) => e11Refuses(e11(row.sessionId, row.prNumber), c);
    for (const [key, row] of byKey) {
      // An outright merge of the same PR outranks a queue (the ledger's rule).
      if (row.mergeOk) row.queued = false;
      if (row.prNumber === null) continue;
      let subject: string | null = null;
      for (const b of blockSubjects.get(key)!.values()) {
        subject = b.comp ?? b.arg;
        if (subject) break;
      }
      // A QUEUED row is `confirmFor`'s own queued branch (fix round 1): the
      // ledger's guards, the earliest queued attempt, every subject of the
      // group, and no fallback.
      if (row.queued) {
        const subjects = [...blockSubjects.get(key)!.values()].flatMap((b) => [b.comp, b.arg]).filter((s): s is string => !!s);
        row.subject =
          confirmFor(
            index,
            { repo: row.repo, prNumber: row.prNumber, subject, mergeQueued: true, queuedMs: queuedMs.get(key) ?? null, subjects },
            false,
          )?.subject ?? null;
        continue;
      }
      // The own-key answer: by PR number, a `gh` title held to the ledger's
      // one loose subject check (`prTitleAgrees`, #247 fix round 1). A title
      // that disagrees confirms nothing, as `confirmFor` returns for it.
      const own = index.byKey.get(`${row.repo}\x1f${row.prNumber}`);
      if (own) {
        if (prTitleAgrees(own, subject) && !olderThanRow(row, own)) row.subject = own.subject;
        continue;
      }
      if (!subject) continue;
      const sole = soleRepo.has(solePrKey(row.sessionId, row.prNumber));
      if (!sole) continue;
      const c = confirmFor(fallbackIndex(), { repo: row.repo, prNumber: row.prNumber, subject }, sole);
      row.subject = c && !olderThanRow(row, c) ? c.subject : null;
    }
    // ...and a resolved row nothing above confirmed takes the export's merge.
    if (resolvedMs.size && exported?.merges.length) {
      const lookup = exportConfirmLookup(exported.merges, canon, exported.repoUrls);
      for (const [key, row] of byKey) {
        const at = resolvedMs.get(key);
        if (row.subject === null && row.prNumber !== null && at !== undefined) {
          const c = lookup(row.repo, row.prNumber, at);
          row.subject = c && !olderThanRow(row, c) ? c.subject : null;
        }
      }
    }
    return [...byKey.values()];
  }

  /**
   * `formerRepoKeyer` under the ledger's canonicalization of these aliases, or
   * undefined when no checkout moved. Every read that splits builds it here.
   */
  private formerKeyer(aliases: ReadonlyMap<string, string> | undefined): ReturnType<typeof formerRepoKeyer> | undefined {
    if (!this.formerRepos) return undefined;
    const roots = repoFoldRoots(aliases, this.mergeProjects());
    return formerRepoKeyer(this.formerRepos, (repo) => canonRepoKey(repo, aliases as Map<string, string> | undefined, roots));
  }

  /**
   * Every `project` a merge event was recorded in — `LedgerInput.repoProjects`,
   * the keys `confirmFor` treats as repositories. One definition for the
   * ledger's input and `mergesForSessions`, which must agree on it. The ledger
   * input's `knownRepos` is this set plus the `repo` column, so it reads this
   * once rather than scanning twice.
   */
  private mergeProjects(): string[] {
    return (
      this.db
        .query(
          `SELECT DISTINCT project AS p FROM pipeline_merge_event WHERE project IS NOT NULL`,
        )
        .all() as { p: string }[]
    ).map((r) => r.p);
  }

  /**
   * THE CANDIDATE SESSIONS for `GET /api/merges?prs=`: every session that
   * recorded a merge event carrying one of these PR NUMBERS, in ANY repo.
   *
   * THE REPO IS NOT A FILTER HERE, deliberately, and fix round 1 is why. The
   * first cut matched `(canonical repo, pr_number)` against the stored column
   * and answered with the rows that matched — which reported `RuneLind/muninn#2`
   * for a session that composed a squash message standing in `muninn` and ran
   * `gh pr merge` in `mimir`, a PR that never existed. Only the LEDGER knows
   * which repo a merge was AIMED at (`blockRepo` + `reconcileRepos`), so the
   * repo half of the question is answered there, over these sessions; this
   * query's only job is to bound which sessions the ledger is built over.
   *
   * THE VIEW, never the base table: `pipeline_event` also holds `gate-campaign`
   * rows whose `pr_number` is a campaign INDEX ("PR 3/6") and not a PR at all,
   * and matching those would make a session that merged nothing of the sort a
   * candidate for "who merged PR 3".
   *
   * `session_id IS NOT NULL` for the reason `pipeline_gate_event` drops the same
   * rows: an event that cannot be attributed to a session answers nothing a
   * provenance caller asked, and `SessionMergeRow.sessionId` has no spelling for
   * it.
   */
  sessionsMergingPrs(prNumbers: readonly number[]): string[] {
    if (!prNumbers.length) return [];
    const prs = [...new Set(prNumbers)];
    const holes = prs.map(() => "?").join(", ");
    return (
      this.db
        .query(
          `SELECT DISTINCT e.session_id AS s FROM pipeline_merge_event e
            WHERE e.pr_number IN (${holes}) AND e.session_id IS NOT NULL
            ORDER BY s`,
        )
        .all(...(prs as never[])) as Array<{ s: string }>
    ).map((r) => r.s);
  }

  // --- SessionFileStore -------------------------------------------------------

  /**
   * Store one folded (session, path, op) touch.
   *
   * THE ROW IS AN AGGREGATE OVER ONE READ, never over one entry — the caller
   * folds first (`SessionFileAggregate`) and offers the fold. The conflict
   * rules, and `n`'s in particular, are spelled on the prepared statement in
   * the constructor; do not read this method without reading them.
   *
   * NO host allow-list check, for `upsertText`'s reason: the guard on `upsert`
   * exists because `messages.host` corruption is invisible in every total and
   * rides into Prometheus, while this table is a derived, re-buildable index
   * whose honest cost for a wrong label is a mis-filtered join. So a label this
   * store would refuse on a `messages` row is WRITTEN here — which is safe only
   * because the two always travel together: every caller that writes a
   * `session_files` row writes `messages` rows from the same source in the same
   * pass, and the guard on those is what refuses the label. `OpencodeDbConfig`
   * says this the other way round.
   */
  upsertSessionFile(row: SessionFileRow): void {
    this.upsertSessionFileStmt.run({
      $session_id: row.sessionId,
      $provider: row.provider,
      $host: row.host || this.host,
      $agent_id: row.agentId,
      $path: row.path,
      $op: row.op,
      $first_ts: row.firstTs,
      $last_ts: row.lastTs,
      $n: row.n,
    });
  }

  /** Store one folded (session, Jira key) reference. See `upsertSessionFile`. */
  upsertSessionJira(row: SessionJiraRow): void {
    this.upsertSessionJiraStmt.run({
      $session_id: row.sessionId,
      $key: row.key,
      $refs: row.refs,
    });
  }

  // --- PipelineEventStore -----------------------------------------------------

  /**
   * Store one shipping-pipeline marker event.
   *
   * NO host allow-list check, for the same reason `upsertText` has none: the
   * guard on `upsert` exists because `messages.host` corruption is invisible in
   * every total and rides into Prometheus, while this table is a derived,
   * re-buildable extraction whose honest cost for a wrong label is a
   * mis-filtered audit row. The column is still `host` and still carries the
   * scanner's per-root stamp — never `machine`, and never re-derived here.
   */
  upsertPipelineEvent(event: PipelineEvent): void {
    this.upsertPipelineEventStmt.run({
      $host: event.host ?? this.host,
      $session_id: event.sessionId,
      $uuid: event.uuid,
      $tool_use_id: event.toolUseId,
      $seq: event.seq,
      $timestamp: event.timestamp,
      $project: event.project,
      $kind: event.kind,
      $pr_number: event.prNumber,
      $repo: event.repo,
      $quote: event.quote,
      $markers_version: event.markersVersion,
      $provider: event.provider ?? DEFAULT_PROVIDER,
    });
  }

  /** See `PipelineEventStore.pendingMergeCommands`. */
  pendingMergeCommands(sessionId: string): PendingMergeCommand[] {
    return this.pendingMergeCommandsStmt.all(sessionId) as PendingMergeCommand[];
  }

  pendingBranchRenames(sessionId: string): PendingRenameRow[] {
    return this.db
      .query(
        `SELECT p.tool_use_id AS toolUseId, p.repo AS repo, p.quote AS quote FROM pipeline_event p
          WHERE p.session_id = ? AND p.kind = 'branch-rename' AND p.tool_use_id <> ''
            AND NOT EXISTS (SELECT 1 FROM pipeline_event ok
                             WHERE ok.kind = 'branch-rename-ok' AND ok.tool_use_id = p.tool_use_id)
          ORDER BY p.seq`,
      )
      .all(sessionId) as PendingRenameRow[];
  }

  /** See `PipelineEventStore.knownRepoKeys`. */
  knownRepoKeys(): string[] {
    return (
      this.db
        .query("SELECT DISTINCT project FROM merge_confirm WHERE project LIKE '/%'")
        .all() as { project: string }[]
    ).map((r) => r.project);
  }

  // --- ReviewRunStore ---------------------------------------------------------

  /** See `ReviewRunStore.agentsAwaitingMeta`. */
  agentsAwaitingMeta(): Set<string> {
    return new Set(
      (this.db.query("SELECT agent_id AS a FROM review_run WHERE is_fork IS NULL").all() as { a: string }[]).map(
        (r) => r.a,
      ),
    );
  }

  /** See `ReviewRunStore.fillReviewRunMeta`: the same fill a verdict runs. */
  fillReviewRunMeta(agentId: string, meta: SubagentMeta): void {
    this.fillMeta(agentId, meta.parentAgentId, meta.isFork == null ? null : meta.isFork ? 1 : 0);
  }

  /**
   * The launch facts are not part of the "which verdict wins" race: a row first
   * written without them (no meta file yet, or a pre-v22 row) gets them on the
   * next read that has them, whichever text row won (fix round 1) — a verdict
   * read, or the meta file arriving on its own (v26). Either fact alone fills:
   * a main-loop fork's meta has `isFork` and no `parentAgentId`.
   */
  private fillMeta(agentId: string, parentAgentId: string | null | undefined, isFork: number | null): void {
    if (parentAgentId || isFork !== null) {
      this.fillReviewRunMetaStmt.run({
        $agent_id: agentId,
        $parent_agent_id: parentAgentId ?? null,
        $is_fork: isFork,
      });
    }
  }

  upsertReviewRun(run: ReviewRun): void {
    this.writeReviewRun(this.upsertReviewRunStmt, run);
  }

  /** Set the agent's row to `run`, or delete it for null (`ReviewRunStore.replaceReviewRun`). */
  replaceReviewRun(agentId: string, run: ReviewRun | null): void {
    if (run) this.writeReviewRun(this.replaceReviewRunStmt, run);
    else this.deleteReviewRunStmt.run(agentId);
  }

  private writeReviewRun(stmt: typeof this.upsertReviewRunStmt, run: ReviewRun): void {
    const isFork = run.isFork == null ? null : run.isFork ? 1 : 0;
    // Run FIRST, so `changes()` after this method is still the verdict
    // write's own, which the backfill counts.
    this.fillMeta(run.agentId, run.parentAgentId, isFork);
    stmt.run({
      $agent_id: run.agentId,
      $host: run.host ?? this.host,
      $session_id: run.sessionId,
      $timestamp: run.timestamp,
      $findings_count: run.findingsCount,
      // SQLite has no boolean; stored as 0/1 and read back through the same
      // convention by every consumer of this table.
      $empirical: run.empirical ? 1 : 0,
      $verdict_quote: run.verdictQuote,
      $markers_version: run.markersVersion,
      $source: run.source,
      $parent_agent_id: run.parentAgentId ?? null,
      $is_fork: isFork,
    });
  }

  // --- Codex rollout store --------------------------------------------------

  /**
   * The rollout file currently recorded as owning `sessionId`, or null.
   *
   * `syncCodexRollout` prunes a session's stale turns by `session_id`, which is
   * correct ONLY under the invariant that one session belongs to one file —
   * the schema states it (`session_id` primary key, `source_file` unique) but
   * cannot enforce it against the filesystem. Two rollouts claiming one id
   * would take turns deleting each other's rows, permanently, since each one's
   * cursor is written immediately afterwards. The scanner uses this to tell a
   * RELOCATION (the old file is gone; the takeover is legitimate and the prune
   * should run) from a genuine CONFLICT (both files are still there), and
   * refuses the latter instead of silently resolving it.
   */
  codexSessionSourceFile(sessionId: string): string | null {
    const row = this.db
      .query("SELECT source_file FROM codex_sessions WHERE session_id = ?")
      .get(sessionId) as { source_file: string } | null;
    return row?.source_file ?? null;
  }

  /**
   * Atomically synchronize the prompt-free facts derived from one Codex
   * rollout. The file is authoritative for its own rows: replacement/shrink
   * removes stale epochs, while guarded UPSERTs make an identical full rescan
   * produce zero SQLite row changes. PR1 intentionally does not project these
   * facts into the Claude-only messages/aggregate seam.
   *
   * The stale-turn prune below is scoped by `session_id`, so a caller reaching
   * this directly must first establish that no OTHER live rollout owns that id
   * — see `codexSessionSourceFile`. `CodexRolloutScanner` is the only caller
   * today and does exactly that.
   */
  syncCodexRollout(rollout: CodexRolloutRecord): void {
    const { session, turns } = rollout;
    this.assertStorableKey("codex_sessions.source_file", session.sourceFile);

    const sessionUpsert = this.db.query(
      `INSERT INTO codex_sessions
         (session_id, source_file, timestamp, cwd, git_branch, git_commit,
          git_repository, model_provider, context_window, parent_thread_id,
          depth, agent_path, agent_nickname)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         source_file = excluded.source_file,
         timestamp = excluded.timestamp,
         cwd = excluded.cwd,
         git_branch = excluded.git_branch,
         git_commit = excluded.git_commit,
         git_repository = excluded.git_repository,
         model_provider = excluded.model_provider,
         context_window = excluded.context_window,
         parent_thread_id = excluded.parent_thread_id,
         depth = excluded.depth,
         agent_path = excluded.agent_path,
         agent_nickname = excluded.agent_nickname
       WHERE codex_sessions.source_file IS NOT excluded.source_file
          OR codex_sessions.timestamp IS NOT excluded.timestamp
          OR codex_sessions.cwd IS NOT excluded.cwd
          OR codex_sessions.git_branch IS NOT excluded.git_branch
          OR codex_sessions.git_commit IS NOT excluded.git_commit
          OR codex_sessions.git_repository IS NOT excluded.git_repository
          OR codex_sessions.model_provider IS NOT excluded.model_provider
          OR codex_sessions.context_window IS NOT excluded.context_window
          OR codex_sessions.parent_thread_id IS NOT excluded.parent_thread_id
          OR codex_sessions.depth IS NOT excluded.depth
          OR codex_sessions.agent_path IS NOT excluded.agent_path
          OR codex_sessions.agent_nickname IS NOT excluded.agent_nickname`,
    );
    const turnUpsert = this.db.query(
      `INSERT INTO codex_turns
         (session_id, turn_id, epoch, timestamp, started_at, completed_at,
          status, cwd, model, model_provider, context_window, reasoning_effort,
          input_tokens, cached_input_tokens, cache_write_input_tokens,
          output_tokens, reasoning_output_tokens, total_tokens, cost_usd,
          pricing_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(session_id, turn_id, epoch) DO UPDATE SET
         timestamp = excluded.timestamp,
         started_at = excluded.started_at,
         completed_at = excluded.completed_at,
         status = excluded.status,
         cwd = excluded.cwd,
         model = excluded.model,
         model_provider = excluded.model_provider,
         context_window = excluded.context_window,
         reasoning_effort = excluded.reasoning_effort,
         input_tokens = excluded.input_tokens,
         cached_input_tokens = excluded.cached_input_tokens,
         cache_write_input_tokens = excluded.cache_write_input_tokens,
         output_tokens = excluded.output_tokens,
         reasoning_output_tokens = excluded.reasoning_output_tokens,
         total_tokens = excluded.total_tokens,
         cost_usd = NULL,
         pricing_version = NULL
       WHERE codex_turns.timestamp IS NOT excluded.timestamp
          OR codex_turns.started_at IS NOT excluded.started_at
          OR codex_turns.completed_at IS NOT excluded.completed_at
          OR codex_turns.status IS NOT excluded.status
          OR codex_turns.cwd IS NOT excluded.cwd
          OR codex_turns.model IS NOT excluded.model
          OR codex_turns.model_provider IS NOT excluded.model_provider
          OR codex_turns.context_window IS NOT excluded.context_window
          OR codex_turns.reasoning_effort IS NOT excluded.reasoning_effort
          OR codex_turns.input_tokens IS NOT excluded.input_tokens
          OR codex_turns.cached_input_tokens IS NOT excluded.cached_input_tokens
          OR codex_turns.cache_write_input_tokens IS NOT excluded.cache_write_input_tokens
          OR codex_turns.output_tokens IS NOT excluded.output_tokens
          OR codex_turns.reasoning_output_tokens IS NOT excluded.reasoning_output_tokens
          OR codex_turns.total_tokens IS NOT excluded.total_tokens
          OR codex_turns.cost_usd IS NOT NULL
          OR codex_turns.pricing_version IS NOT NULL`,
    );
    const expectedTurnKeys = new Set(turns.map((t) => `${t.turnId}\u0000${t.epoch}`));

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // A replaced file may now name a different session. Native child rows
      // cascade. Conversely, a session relocated from file A to file B is
      // updated in place, so the old source loses ownership without leaving
      // stale turn facts behind.
      this.db.run(
        "DELETE FROM codex_sessions WHERE source_file = ? AND session_id <> ?",
        [session.sourceFile, session.sessionId],
      );
      sessionUpsert.run(
        session.sessionId,
        session.sourceFile,
        session.timestamp,
        session.cwd,
        session.gitBranch,
        session.gitCommit,
        session.gitRepository,
        session.modelProvider,
        session.contextWindow,
        session.parentThreadId,
        session.depth,
        session.agentPath,
        session.agentNickname,
      );

      const existingTurns = this.db
        .query("SELECT turn_id, epoch FROM codex_turns WHERE session_id = ?")
        .all(session.sessionId) as Array<{ turn_id: string; epoch: number }>;
      const deleteTurn = this.db.query(
        "DELETE FROM codex_turns WHERE session_id = ? AND turn_id = ? AND epoch = ?",
      );
      for (const old of existingTurns) {
        if (!expectedTurnKeys.has(`${old.turn_id}\u0000${old.epoch}`)) {
          deleteTurn.run(session.sessionId, old.turn_id, old.epoch);
        }
      }

      for (const t of turns) {
        turnUpsert.run(
          t.sessionId,
          t.turnId,
          t.epoch,
          t.timestamp,
          t.startedAt,
          t.completedAt,
          t.status,
          t.cwd,
          t.model,
          t.modelProvider,
          t.contextWindow,
          t.reasoningEffort,
          t.inputTokens,
          t.cachedInputTokens,
          t.cacheWriteInputTokens,
          t.outputTokens,
          t.reasoningOutputTokens,
          t.totalTokens,
        );
      }

      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  codexCounts(): { sessions: number; turns: number } {
    const sessions = this.db.query("SELECT COUNT(*) AS n FROM codex_sessions").get() as {
      n: number;
    };
    const turns = this.db.query("SELECT COUNT(*) AS n FROM codex_turns").get() as {
      n: number;
    };
    return { sessions: sessions.n, turns: turns.n };
  }

  // --- CursorStore -----------------------------------------------------------

  get(file: string): FileCursor | undefined {
    const r = this.getCursorStmt.get(file) as
      | { offset: number; size: number; mtime_ms: number; open_skills: string | null }
      | null;
    if (!r) return undefined;
    const cursor: FileCursor = { offset: r.offset, size: r.size, mtimeMs: r.mtime_ms };
    if (r.open_skills) {
      try {
        const skills = JSON.parse(r.open_skills);
        if (Array.isArray(skills) && skills.length) cursor.openSkills = skills;
      } catch {
        // Malformed state: treat as no open spans (worst case a turn's tail
        // goes untagged), never fail the scan.
      }
    }
    return cursor;
  }

  set(file: string, cursor: FileCursor): void {
    // The cursor half of the path guard: a relative cursor key is the one that
    // costs a full re-read (and therefore a full re-label) rather than a blank
    // panel. See `assertStorableKey`.
    this.assertStorableKey("cursors.file", file);
    this.setCursorStmt.run({
      $file: file,
      $offset: cursor.offset,
      $size: cursor.size,
      $mtime_ms: cursor.mtimeMs,
      $open_skills: cursor.openSkills?.length
        ? JSON.stringify(cursor.openSkills)
        : null,
    });
  }

  // --- opencode ingest state --------------------------------------------------

  /**
   * The stored read cursor for one opencode database, or null if it has never
   * been read into this store.
   *
   * NULL IS SAFE, and that is the property that lets this table stay this
   * simple: a missing row means a full re-read, and the row upsert dedups on
   * `(message_id, request_id)`, so re-offering all of history rewrites the same
   * values into the same rows. The cost of losing this row is time, not
   * correctness — which is why it needs no backup, no fsck and no repair path,
   * only a home that unrelated cursor resets cannot reach (see
   * `migrateOpencodeIngestState`).
   */
  opencodeWatermark(dbPath: string): number | null {
    return this.opencodeIngestState(dbPath)?.watermark ?? null;
  }

  /**
   * The stored cursor and whether the reader that stored it read the v2
   * tables (`migrateOpencodeV2Aware`). `v2Aware: false` means the v2 side
   * has to be read from 0 once; re-reading ids already stored is harmless for
   * the reason above.
   */
  opencodeIngestState(dbPath: string): { watermark: number; v2Aware: boolean } | null {
    const r = this.getOpencodeWatermarkStmt.get(dbPath) as
      | { watermark: number; v2_aware: number }
      | null;
    return r ? { watermark: r.watermark, v2Aware: r.v2_aware === 1 } : null;
  }

  /**
   * Record the read cursor for one opencode database.
   *
   * Written AFTER the rows land, never before: a crash between the read and the
   * write leaves the old watermark, and the next pass re-reads a window it has
   * already stored. The reverse order would skip whatever the crash interrupted,
   * permanently. Marks the row `v2_aware`: every reader in this code reads
   * both table generations.
   */
  setOpencodeWatermark(dbPath: string, watermark: number): void {
    this.setOpencodeWatermarkStmt.run({
      $db_path: dbPath,
      $watermark: watermark,
    });
  }

  // --- Aggregate query helpers ----------------------------------------------

  /** Fold per-(bucket, model) token sums through the pricing table. */
  private groupedTotals(
    groupCol: "local_date" | "project",
    where = "",
    params: unknown[] = [],
    provider: string = DEFAULT_PROVIDER,
  ): Map<string, Totals> {
    // PROVIDER-PARAMETERISED (default Claude) — the base primitive behind
    // `grandTotals`, `dayTotals`, `projectTotals`, `dayTotalsFor` and
    // `projectSummaries`, i.e. most of what the provider switch re-points. The
    // predicate is prepended so it survives whatever the caller's `where` is,
    // and its bind rides in FRONT of the caller's params for the same reason.
    const rows = this.db
      .query(
        `SELECT ${groupCol} AS k, model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE corpus = ?${where ? ` AND (${where})` : ""}
         GROUP BY ${groupCol}, model`,
      )
      .all(...([provider, ...params] as never[])) as GroupRow[];
    const map = new Map<string, Totals>();
    for (const r of rows) {
      let t = map.get(r.k);
      if (!t) map.set(r.k, (t = emptyTotals()));
      addGroupRow(t, r);
    }
    return map;
  }

  /**
   * The all-time per-model token sums for one provider — ONE whole-corpus scan,
   * and the only one behind `grandTotals`, `unknownModelTokens` and the pair of
   * them `/api/summary` returns together.
   *
   * `k` is the model, so the rows are already the `GroupRow` shape both folds
   * take. `grandTotals` used to read `groupedTotals("local_date")` instead, whose
   * extra grouping column it summed away immediately: measured 2026-09-06 on the
   * deployed copy (454,189 Claude rows), 905 groups instead of 12, for an answer
   * that does not mention a date.
   */
  private modelTotalRows(provider: string): GroupRow[] {
    return this.db
      .query(
        `SELECT model AS k, model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE corpus = ?
         GROUP BY model`,
      )
      .all(provider) as GroupRow[];
  }

  /**
   * PROVIDER-PARAMETERISED (default Claude), and it CANNOT share `metricsRows`'
   * fixed ruling even though the two are pinned equal to each other: this is
   * what `/api/summary` returns as `allTime` (`routes.ts`), so the provider
   * switch has to be able to re-point it. The Claude DEFAULT is what keeps the
   * `metricsRows` <=> `grandTotals()` invariant true for every existing caller
   * (`test/provider-scope.test.ts` pins it over a two-provider fixture, which is
   * the only shape in which the two rulings can disagree).
   *
   * THE SUMMATION ORDER MOVED with the grouping (see `modelTotalRows`), and for
   * a float sum that is a real question rather than a formality: the same costs
   * added per model instead of per (date, model) can land on a different double.
   *
   * THE ACCEPTANCE IS "EQUAL TO THE CENT", not "the same double". Measured
   * 2026-09-06 on the deployed copy the two orders happen to land on the
   * identical double ($53,350.9689068, `JSON.stringify` equal) — but that is
   * this corpus, not a property: over four prefixes of the same corpus (25/50/
   * 75/90% by timestamp) two of the four differ, by +1.8e-12 and −1.5e-11. The
   * bound is the float epsilon of a few hundred additions, i.e. ~1e-11 on a
   * five-figure dollar total: nine orders of magnitude below the cent that
   * `toFixed(2)` renders, and unchanged by this PR either way. `costUSD` is
   * therefore compared with a tolerance wherever the two spellings could meet
   * (`test/server.test.ts` against the series); exact `costUSD` assertions exist
   * elsewhere in the suite but only over synthetic fixtures small enough that
   * both orders are exact.
   */
  grandTotals(provider: string = DEFAULT_PROVIDER): Totals {
    const total = emptyTotals();
    for (const r of this.modelTotalRows(provider)) addGroupRow(total, r);
    return total;
  }

  /**
   * `/api/summary`'s two all-time reads, from ONE scan.
   *
   * `grandTotals` and `unknownModelTokens` are the same query folded two ways —
   * per-model token sums, one priced and summed, one filtered to the models the
   * price table does not know. Called separately they scanned the whole corpus
   * twice for it. Measured 2026-09-06 on a frozen copy of the deployed database
   * (454,189 Claude rows, five runs, median, SQLite's default page cache): the
   * two scans 383 ms, this one 171 ms.
   *
   * They keep their own single-read entry points, because the CLI report and the
   * provider differential each want exactly one of them.
   */
  allTimeSummary(provider: string = DEFAULT_PROVIDER): {
    totals: Totals;
    unknownTokens: Map<string, number>;
  } {
    const rows = this.modelTotalRows(provider);
    const totals = emptyTotals();
    for (const r of rows) addGroupRow(totals, r);
    return { totals, unknownTokens: unpricedTokens(rows) };
  }

  /** PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. */
  dayTotals(provider: string = DEFAULT_PROVIDER): DayTotals[] {
    return [...this.groupedTotals("local_date", "", [], provider).entries()]
      .map(([date, t]) => ({ date, ...t }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /** PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. */
  projectTotals(provider: string = DEFAULT_PROVIDER): ProjectTotals[] {
    return [...this.groupedTotals("project", "", [], provider).entries()]
      .map(([project, t]) => ({ project, ...t }))
      .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
  }

  /**
   * Totals per resolved subagent type, optionally from `sinceIso` onward.
   * Main-session rows (no agent_id) and subagent rows whose link never arrived
   * get explicit buckets, so the slices always sum to the grand total. The SQL
   * groups on raw columns (is-main, resolved type); the display labels are
   * attached in JS so they never ride as positional bind params.
   *
   * The link join is deduped per agent_id first (`AGENT_LINK_LATEST`, whose
   * header carries the rule): a raw join would double-count the rows of an agent
   * that carries two link rows.
   *
   * Type resolution is `agent_types` (the subagent's own `attributionAgent`,
   * present from its first assistant line) COALESCEd over that link join. The
   * link stays the fallback for finished and legacy agents; the two never
   * disagree, so which one answers only changes how EARLY an answer exists.
   */
  agentTypeTotals(
    sinceIso?: string,
    sessionId?: string,
    // PROVIDER-PARAMETERISED (default Claude) — an overview aggregate the
    // provider switch re-points. Subagent attribution is a Claude-shaped fact
    // (there are no `agent_links` rows for another provider), so the opencode
    // arm is expected to be one big unlinked bucket rather than empty; that is
    // a true answer, not a broken one.
    provider: string = DEFAULT_PROVIDER,
  ): AgentTypeTotals[] {
    // One session is one session whoever paid for it, so a session-scoped read
    // takes the provider and the overview takes the corpus.
    const clauses: string[] = [sessionId === undefined ? "m.corpus = ?" : "m.provider = ?"];
    const params: unknown[] = [provider];
    if (sinceIso) {
      clauses.push("m.timestamp >= ?");
      params.push(sinceIso);
    }
    if (sessionId !== undefined) {
      clauses.push("m.session_id = ?");
      params.push(sessionId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT (m.agent_id IS NULL) AS isMain,
                COALESCE(t.agent_type, l.agent_type) AS linkedType, m.model,
                ${TOKEN_SUM_SQL_M}
         FROM messages m
         LEFT JOIN agent_types t ON t.agent_id = m.agent_id
         LEFT JOIN ${AGENT_LINK_LATEST} l
           ON l.agent_id = m.agent_id
         ${where}
         GROUP BY isMain, linkedType, m.model`,
      )
      .all(...(params as never[])) as (Omit<GroupRow, "k"> & {
      isMain: number;
      linkedType: string | null;
    })[];

    const map = new Map<string, Totals>();
    for (const r of rows) {
      const label = r.isMain
        ? MAIN_SESSION_AGENT
        : (r.linkedType ?? UNLINKED_AGENT);
      let t = map.get(label);
      if (!t) map.set(label, (t = emptyTotals()));
      addGroupRow(t, r);
    }
    return [...map.entries()]
      .map(([agentType, t]) => ({ agentType, ...t }))
      .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
  }

  /**
   * Totals per tag name for one kind ("skill" or "mcp"), optionally from
   * `sinceIso` onward. OVERLAPPING slices: a message can carry several tags
   * (nested skill spans, several MCP servers in one turn), so these do not sum
   * to the grand total — unlike `agentTypeTotals`, there are no remainder
   * buckets.
   *
   * For skills, rows of subagents launched inside a span are folded in via
   * `agent_links.skill` (the launch half records the innermost open skill),
   * read through the shared `AGENT_LINK_LATEST` join so a re-linked agent
   * inherits the skill of its LATEST launch rather than its lexicographically
   * greatest one. The UNION dedups, so a row that is both directly tagged and
   * inherited counts once.
   *
   * TWO SHAPES, and which one runs is decided by `sessionId` alone.
   *
   * The overview shape (no session) is the original: the `tagged` CTE is built
   * over the whole corpus and the outer join cuts it back. It has to be — the
   * overview asks for every tag there is.
   *
   * The SESSION shape hoists the session into a `scoped` CTE that both `tagged`
   * arms read from, so nothing whole-corpus is built to be thrown away. The
   * overview shape's inheritance arm joins all 454k `messages` rows against
   * `agent_links` and SQLite builds an automatic covering index over them for
   * it, on every call — which is what made one drill-down's two tag reads
   * (skill and MCP) most of `/api/session`'s latency on a session holding a
   * single message.
   *
   * THE SCOPED SHAPE IS NOT SESSION-SIZED EITHER, and that is worth stating
   * because "costs the size of the session" is the obvious reading and it is
   * wrong. Measured 2026-09-06 on the deployed copy against a session holding
   * ONE message (medians of 7, store level, SQLite's default page cache):
   * `kind=skill` 328.6 ms before this shape and 4.2 ms after, `kind=mcp` 7.9 ms
   * before and 1.0 ms after. Four milliseconds for one row is a FLOOR, not a
   * per-row cost — the direct arm is driven from
   * `message_tags` (an index seek on `kind`, whose bucket is the whole corpus's
   * tags) and the inheritance arm materialises `AGENT_LINK_LATEST`, 7,619 rows
   * out of 7,791 `agent_links`, before it can join anything. What the rewrite
   * removes is the transient index over all 454k `messages` rows, which is the
   * part that scaled; a floor of a few milliseconds remains.
   *
   * The two are the same query. Every predicate the outer WHERE applied is a
   * predicate on `messages`, and `scoped` IS `messages` filtered by exactly
   * those; the arms then emit only rows already inside it, which the outer join
   * would have kept anyway. `scripts/tagtotals-differential.ts` re-derives that
   * over real sessions rather than asserting it.
   */
  tagTotals(
    kind: "skill" | "mcp",
    sinceIso?: string,
    sessionId?: string,
    // PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. Like
    // `agentTypeTotals`, skill/MCP spans are a Claude-shaped fact, so the
    // opencode arm is expected to be empty until something writes tags for it.
    provider: string = DEFAULT_PROVIDER,
  ): TagTotals[] {
    const params: unknown[] = [kind, kind, provider]; // ?1, ?2, ?3
    // NUMBERED holes throughout this query, so the provider gets a number too
    // rather than a positional `?` — a bare `?` inserted into a numbered
    // statement is not an error in SQLite, it silently takes the next unused
    // index and shifts everything after it.
    const pHole = `?${params.length}`;
    let sinceHole: string | null = null;
    if (sinceIso) {
      params.push(sinceIso);
      sinceHole = `?${params.length}`;
    }
    let sql: string;
    if (sessionId === undefined) {
      // BOTH HALVES, and the CTE's copy is REDUNDANT — said out loud because a
      // mutation check proves it and a future reader would otherwise assume it
      // is load-bearing. The CTE's UNION arm selects `messages` in its own right
      // (the skill-inheritance join), but everything it emits is re-joined to
      // `messages m` on `(message_id, request_id)` — the table's PRIMARY KEY —
      // under the outer predicate below. A CTE row sourced from a foreign
      // message can therefore only ever match that same foreign message, which
      // the outer WHERE rejects. So this predicate cannot change a result; it is
      // kept as the statement of intent for the arm, and dropping it would leave
      // the query correct by a coincidence of the join key rather than by design.
      const clauses: string[] = [`m.corpus = ${pHole}`];
      if (sinceHole) clauses.push(`m.timestamp >= ${sinceHole}`);
      sql = `WITH tagged (message_id, request_id, name) AS (
           SELECT message_id, request_id, name FROM message_tags WHERE kind = ?1
           UNION
           SELECT m.message_id, m.request_id, l.skill
           FROM messages m
           JOIN ${AGENT_LINK_LATEST} l
             ON l.agent_id = m.agent_id AND l.skill IS NOT NULL
           WHERE ?2 = 'skill' AND m.corpus = ${pHole}
         )
         SELECT t.name AS k, m.model,
                ${TOKEN_SUM_SQL_M}
         FROM messages m
         JOIN tagged t
           ON t.message_id = m.message_id AND t.request_id = m.request_id
         WHERE ${clauses.join(" AND ")}
         GROUP BY t.name, m.model`;
    } else {
      params.push(sessionId);
      const sHole = `?${params.length}`;
      // MATERIALIZED, not left to the planner: `scoped` is read three times
      // (each arm and the fold), and an inlined copy is the session's index
      // lookup run three times instead of once.
      //
      // The alias is `sc` rather than `m` so an `EXPLAIN QUERY PLAN` of this
      // query cannot print `SCAN m` — the fold does scan its own CTE, and a
      // reader (or a grep in a review) reading that as a scan of `messages` is
      // exactly the confusion this shape exists to end.
      sql = `WITH scoped AS MATERIALIZED (
           SELECT message_id, request_id, model, agent_id,
                  input, output, cache_read, cache_write_5m, cache_write_1h
           FROM messages
           WHERE session_id = ${sHole} AND provider = ${pHole}${
             sinceHole ? ` AND timestamp >= ${sinceHole}` : ""
           }
         ),
         tagged (message_id, request_id, name) AS (
           SELECT s.message_id, s.request_id, mt.name
           FROM scoped s
           JOIN message_tags mt
             ON mt.message_id = s.message_id AND mt.request_id = s.request_id
            AND mt.kind = ?1
           UNION
           SELECT s.message_id, s.request_id, l.skill
           FROM scoped s
           JOIN ${AGENT_LINK_LATEST} l
             ON l.agent_id = s.agent_id AND l.skill IS NOT NULL
           WHERE ?2 = 'skill'
         )
         SELECT t.name AS k, sc.model,
                ${tokenSums("sc.")}
         FROM scoped sc
         JOIN tagged t
           ON t.message_id = sc.message_id AND t.request_id = sc.request_id
         GROUP BY t.name, sc.model`;
    }
    const rows = this.db.query(sql).all(...(params as never[])) as GroupRow[];

    const map = new Map<string, Totals>();
    for (const r of rows) {
      let t = map.get(r.k);
      if (!t) map.set(r.k, (t = emptyTotals()));
      addGroupRow(t, r);
    }
    return [...map.entries()]
      .map(([name, t]) => ({ name, ...t }))
      .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
  }

  /**
   * The calls a gate hook refused (markers v39), by `tool_use_id` — for one
   * call, or every refusal in the given sessions. A refused call's own rows
   * (`review-launch`, `merge-cmd`, a `# gate:` line) are minted before its
   * result and kept; this is how a reader tells they never ran.
   */
  hookRefusals(q: { toolUseId?: string; sessionIds?: readonly string[] }): {
    sessionId: string | null;
    toolUseId: string;
    timestamp: string;
    quote: string;
    provider: string | null;
  }[] {
    const where: string[] = ["kind = 'hook-refused'"];
    const args: string[] = [];
    if (q.toolUseId !== undefined) {
      where.push("tool_use_id = ?");
      args.push(q.toolUseId);
    }
    if (q.sessionIds !== undefined) {
      if (!q.sessionIds.length) return [];
      where.push(`session_id IN (${q.sessionIds.map(() => "?").join(", ")})`);
      args.push(...q.sessionIds);
    }
    return this.db
      .query(
        `SELECT session_id AS sessionId, tool_use_id AS toolUseId, timestamp, quote, provider
           FROM pipeline_event WHERE ${where.join(" AND ")} ORDER BY timestamp, seq, rowid`,
      )
      .all(...(args as never[])) as ReturnType<SqliteStore["hookRefusals"]>;
  }

  /**
   * The `(repo, PR) → head branch` source the ledger credits branch targets
   * through (`PrHeadRef`), for the named branches: GitHub's own `headRefName`
   * from the pushed confirm export (`indexHeadRefs`, R13-3), its slug re-keyed
   * onto the canonical repo (`slugRepoKey`). Transcripts name no head for
   * certain, and `merge-head` rows an earlier v26 build stored are never read.
   * The caller adds the heads `gh` recorded (`storedHeadRefs`). Open PRs'
   * heads come through both, `mergedAt` null (round 15).
   */
  prHeadRefs(
    branches: string[],
    source: readonly PrHeadRef[] = [],
    keys: { repoAliases?: Map<string, string>; repoUrls?: Record<string, string> } = {},
  ): PrHeadRef[] {
    if (!branches.length || !source.length) return [];
    const want = new Set(branches);
    return source
      .filter((h) => want.has(h.headRef))
      .map((h) => ({ ...h, repo: slugRepoKey(h.repo, keys.repoAliases, keys.repoUrls) }));
  }

  /**
   * Everything `buildPipelineLedger` needs for one time window, in one place.
   *
   * The SQL here is the half of the ledger that IS expressible: the two views
   * (`pipeline_merge_event`, `pipeline_gate_event`), the `agent_links` join that
   * pairs a reviewer launch with its verdict, and the two session sets. The
   * association rule is not, and is the module's job.
   *
   * ONE SCOPE, and it is SESSION MEMBERSHIP — the window only picks the
   * sessions. The window selects every session that merged something inside it,
   * and then every merge, gate, typed review, reviewer launch and title of those
   * sessions is read WHOLE, with no time bound; the module cuts the REPORTED
   * rows back to `sinceIso`. Three things need that, and a windowed read broke
   * all three:
   *
   *   * A merge at 00:02 whose review floor was stated at 23:58 the previous
   *     evening is a compliant merge, and a context cut at midnight called it
   *     silently unreviewed — the direction this ledger must not be wrong in.
   *   * "The session's 2nd PR" is a fact about the SESSION. Counted inside the
   *     window, the same merge was its 6th under one `--since` and its 4th under
   *     another, and the split check was scored against both.
   *   * A reviewer fan-out routinely runs hours before the merge it belongs to
   *     (measured: 10 to 337 minutes in one real campaign session), so
   *     time-bounding reviews dropped every review of the merges nearest the
   *     start of the window — the first run of this query scored a fully
   *     reviewed 5-PR session as 0 reviewed.
   *
   * A session is bounded by construction (one transcript, hours long), so
   * "whole session" is a handful of rows, not an unbounded read.
   *
   * `merge_confirm` is read WHOLE for a different reason: it is one row per PR
   * ever confirmed (hundreds at most), and a row's `confirmed_at` is when the
   * scrape ran, not when the PR merged, so it cannot be filtered by the window
   * without dropping confirmations of in-window merges.
   */
  pipelineLedgerInput(
    sinceIso: string,
    opts: {
      repoPaths?: Record<string, string>;
      repoUrls?: Record<string, string>;
      /** The pushed export's merges by its user (`exportedMergesByUser`, R13-3). */
      exportedMerges?: LedgerExportedMerge[];
      /** The pushed export's head refs (`indexHeadRefs`), slugs as exported. */
      headRefs?: PrHeadRef[];
      /** The pushed export's PR node ids (`indexPrNodeIds`, v31). */
      prNodeIds?: LedgerPrNodeId[];
      /**
       * The window's other end (round-20 P4), exclusive. Absent, the window
       * runs to the newest row, as before.
       */
      untilIso?: string;
    } = {},
  ): LedgerInput {
    const windowMs = PIPELINE_ASSOC_WINDOW_SEC * 1000;
    const sinceMs = Date.parse(sinceIso);
    const untilMs = opts.untilIso !== undefined ? Date.parse(opts.untilIso) : NaN;
    const iso = (ms: number) => new Date(ms).toISOString();
    const contextFrom = iso(sinceMs - windowMs);
    // The SQL bounds below are CANDIDATE bounds, padded by a day where the
    // ledger cuts again on parsed times (round-20 P4, review finding 6): a
    // stored time spelled without milliseconds misorders as a string at a
    // sub-second bound. `NO_UNTIL_ISO` sorts after every timestamp.
    const DAY = 86_400_000;
    // ...and a padded upper bound past year 9999 (an `until` that
    // `parsePipelineSince` clamped to `MAX_SORTABLE_ISO`, or one within a day
    // of it) is no bound at all: `toISOString` spells it `+010000-…`, which
    // sorts below every stored timestamp, and silently emptied the window
    // (round-20 P4, review finding h).
    const untilSql = (afterMs: number) => {
      const ms = untilMs + afterMs;
      if (Number.isNaN(ms) || ms >= NO_UNTIL_MS) return NO_UNTIL_ISO;
      return iso(ms);
    };

    // THE SESSIONS, five sources, and a session added needlessly is harmless:
    // its rows are windowed like any other's (by `windowAt`), and the more of
    // the corpus a window loads the closer it is to the open-ended run it must
    // equal on the rows it reports (round-20 P4).
    //
    // Everything the session half reads is read by membership of THIS list —
    // see the note above. Bound as literal `?` holes rather than interpolated,
    // because the list comes out of the DB but the SQL is still SQL. The bound
    // worth knowing: one hole per session, against the 65,535 holes this build
    // binds (Bun's 16-bit arity, not SQLite's `MAX_VARIABLE_NUMBER`, which is
    // 500,000 here — measured 2026-09-06, see `SESSIONS_LIMIT_MAX`); the whole
    // corpus is under 1,000 sessions with a merge.
    //
    // 1. A merge event in the window, with the association window's margin on
    //    BOTH ends (round-20 P4, review finding 4): a merge command up to
    //    `NUMBERLESS_MERGE_REACH_AFTER_MS` after an in-window `mergedAt` is
    //    that merge.
    const sessionsOf = (sql: string, ...args: unknown[]) =>
      (this.db.query(sql).all(...(args as never[])) as { s: string }[]).map((r) => r.s);
    const byEvent = sessionsOf(
      `SELECT DISTINCT session_id AS s FROM pipeline_merge_event
        WHERE timestamp >= ?1 AND timestamp < ?2 AND session_id IS NOT NULL`,
      contextFrom,
      untilSql(windowMs),
    );
    // 2. A merge event of a PR NUMBER whose confirmed merge — `merge_confirm.
    //    merged_at`, or the pushed export's `mergedAt` — is in the window, in
    //    ANY repo key (review finding 3): the ledger confirms a row under
    //    another key than its own (E5's cwd move, the subject fallback, the
    //    export by node id), so no repo join here can be its join.
    const inWin = (t: string | null | undefined) => {
      const ms = t ? Date.parse(t) : NaN;
      return !Number.isNaN(ms) && ms >= sinceMs && !(ms >= untilMs);
    };
    const confirmedPrs = new Set<number>();
    for (const c of this.db
      .query(
        `SELECT pr_number AS n, merged_at AS t FROM merge_confirm
          WHERE merged_at >= ?1 AND merged_at < ?2`,
      )
      .all(iso(sinceMs - DAY), untilSql(DAY)) as { n: number; t: string }[]) {
      if (inWin(c.t)) confirmedPrs.add(c.n);
    }
    for (const x of opts.exportedMerges ?? []) if (inWin(x.mergedAt)) confirmedPrs.add(x.prNumber);
    const byPr = (prs: Iterable<number>) => {
      const list = [...prs];
      return list.length
        ? sessionsOf(
            `SELECT DISTINCT session_id AS s FROM pipeline_merge_event
              WHERE session_id IS NOT NULL AND pr_number IN (${list.map(() => "?").join(", ")})`,
            ...list,
          )
        : [];
    };
    const byConfirm = byPr(confirmedPrs);
    // 3. A NUMBERLESS merge command (stored `pr_number` NULL) that may be an
    //    in-window merge: the export holds one up to
    //    `NUMBERLESS_MERGE_REACH_BEFORE_MS` before it, and a node-id-resolved
    //    one is confirmed by a merge up to `ABSORB`'s 14 days after it.
    const numberless = sessionsOf(
      `SELECT DISTINCT session_id AS s FROM pipeline_merge_event
        WHERE pr_number IS NULL AND session_id IS NOT NULL AND timestamp >= ?1 AND timestamp < ?2`,
      iso(sinceMs - 14 * DAY),
      untilSql(NUMBERLESS_MERGE_REACH_BEFORE_MS + windowMs),
    );
    // 4. A verify line or a verify launch in the window: whether a line opens
    //    a round depends on its session's passes, lines and merges before it,
    //    however old. A day of margin on both ends, since these bounds compare
    //    strings (see `DAY` above).
    const winFrom = iso(sinceMs - DAY);
    const winTo = untilSql(DAY);
    const byVerify = sessionsOf(
      `SELECT DISTINCT session_id AS s FROM pipeline_event p
        WHERE (p.kind = 'gate-verify' OR (${maybeVerifyBrief("p")}))
          AND session_id IS NOT NULL AND timestamp >= ?1 AND timestamp < ?2`,
      winFrom,
      winTo,
    );
    // 5. ...and every other session holding a merge event of a PR number those
    //    sessions (1 to 4) name: the cross-session absorb reads one PR across
    //    sessions, so without them a compose here can stand as a merge the
    //    open-ended run gives to another session, and a merge decides which
    //    verify skips are one. One step only: the PRs that the sessions this
    //    adds name are not followed further.
    const first = [...new Set([...byEvent, ...byConfirm, ...numberless, ...byVerify])];
    const firstPrs = first.length
      ? (this.db
          .query(
            `SELECT DISTINCT pr_number AS n FROM pipeline_merge_event
              WHERE pr_number IS NOT NULL AND session_id IN (${first.map(() => "?").join(", ")})`,
          )
          .all(...(first as never[])) as { n: number }[]).map((r) => r.n)
      : [];
    const sessionIds = [...new Set([...first, ...byPr(firstPrs)])].sort();

    const base = this.ledgerInputForSessions(sessionIds, {
      ...opts,
      ...(opts.exportedMerges?.length
        ? { landedSince: { exportedMerges: opts.exportedMerges, sinceIso, ...(opts.untilIso ? { untilIso: opts.untilIso } : {}) } }
        : {}),
    });

    // THE EVIDENCE — verify statements, fix-loop checks, verify launches — is
    // read WHOLE for every EVIDENCE SESSION, plus every row inside the window
    // for the counts (round-20 P4, review findings 2 and 4). The ledger
    // computes the silences over all of it and only then keeps the window's:
    // a row moved to its merge's window keeps a verify line stated before its
    // compose, and a launch just before `until` sees a statement just after
    // it. A silence is a fact about one session's launches, statements and
    // merges (`silenceFlags`), and the merges' states can also depend on another
    // session holding the same PR, which source 5 loads for every session of
    // sources 1 to 4. The evidence sessions are the loaded ones and
    // the sessions of every review launch loaded. The counts (`verifyRounds`,
    // the class and rebuild checks) stay the window's own statements: the
    // ledger cuts them.
    //
    // `gate-verify` is not in `pipeline_gate_event` (it is never associated
    // with a merge), and the fix round of a PR-per-session campaign lands in
    // the NEXT session, which is why these were never read by merge-session
    // membership alone. A scan: `pipeline_event` grows by a handful of rows a
    // day. THE ORDER IS A TOTAL ORDER and load-bearing (round-10 R10-5, fix
    // round 1): the dedup takes the LAST statement of a key, and a recap
    // restates several rounds inside one turn, so `seq` and `rowid` break the
    // ties `timestamp` leaves.
    const evidence = [
      ...new Set([...sessionIds, ...base.reviews.map((r) => r.sessionId).filter((x): x is string => !!x)]),
    ];
    const evHoles = evidence.map(() => "?").join(", ");
    const scoped = (alias: string) =>
      evidence.length
        ? `((${alias}.timestamp >= ?1 AND ${alias}.timestamp < ?2) OR ${alias}.session_id IN (${evHoles}))`
        : `(${alias}.timestamp >= ?1 AND ${alias}.timestamp < ?2)`;
    const evArgs = [winFrom, winTo, ...evidence] as never[];
    const verifyEvents = this.db
      .query(
        `SELECT session_id AS sessionId, quote, timestamp FROM pipeline_event e
          WHERE kind = 'gate-verify' AND ${scoped("e")}
          ORDER BY timestamp, seq, rowid`,
      )
      .all(...evArgs) as LedgerVerifyEvent[];
    // The fix loop's class and rebuild checks (v21), on the verify read's scope.
    const fixLoopEvents = this.db
      .query(
        `SELECT session_id AS sessionId, kind, quote, timestamp FROM pipeline_event e
          WHERE kind IN ('class-check', 'rebuild-check') AND ${scoped("e")}
          ORDER BY timestamp, seq, rowid`,
      )
      .all(...evArgs) as LedgerFixLoopEvent[];
    // ...and the window's re-check lines (v33), counted only (the ledger cuts
    // them to the window): the `recheck-unstated` flag they answered is
    // retired since v39 (round-20 D1).
    const recheckEvents = this.db
      .query(
        `SELECT session_id AS sessionId, quote, timestamp FROM pipeline_event
          WHERE kind = 'fix-recheck' AND timestamp >= ?1 AND timestamp < ?2
          ORDER BY timestamp, seq, rowid`,
      )
      .all(winFrom, winTo) as LedgerRecheckEvent[];
    // ...and the verify-brief launches (v31) — see `LedgerInput.verifyLaunches`.
    const verifyLaunches = this.db
      .query(
        `SELECT p.tool_use_id AS toolUseId, p.session_id AS sessionId, p.timestamp, p.quote,
                r.timestamp AS handedBackAt
           FROM pipeline_event p
           LEFT JOIN agent_links l ON l.tool_use_id = p.tool_use_id
           LEFT JOIN review_run r ON r.agent_id = l.agent_id
          WHERE ${maybeVerifyBrief("p")} AND ${scoped("p")}
            AND ${notHookRefused("p")}
          ORDER BY p.timestamp, p.seq, p.rowid`,
      )
      .all(...evArgs) as NonNullable<LedgerInput["verifyLaunches"]>;

    // The age of the rows this report is about to be built from — see
    // `MarkersVersionSpread`: each loaded session's floor over ALL its rows,
    // and the ledger takes the lowest over the sessions holding a REPORTED
    // row (round-20 P4, review finding a). Not every session loaded: a session
    // loaded only as context (the same-PR closure, a review's or a verify
    // launch's session) built no row the report shows, and its October rows
    // dropped round 20's caveat to v26 against main's v37. Not the whole
    // table: a 2026-06 row extracted by v1 says nothing about whether the
    // audited week needs a rebuild. COALESCE, because a row written before the
    // column existed is stale by definition and MIN would otherwise skip it.
    const markersVersionBySession = new Map<string, { events: number | null; runs: number | null }>();
    if (sessionIds.length) {
      const holes = sessionIds.map(() => "?").join(", ");
      for (const [table, key] of [["pipeline_event", "events"], ["review_run", "runs"]] as const) {
        for (const r of this.db
          .query(
            `SELECT session_id AS s, MIN(COALESCE(markers_version, 0)) AS v FROM ${table}
              WHERE session_id IN (${holes}) GROUP BY session_id`,
          )
          .all(...(sessionIds as never[])) as { s: string; v: number }[]) {
          const f = markersVersionBySession.get(r.s) ?? { events: null, runs: null };
          f[key] = r.v;
          markersVersionBySession.set(r.s, f);
        }
      }
    }

    // Every (repo, PR) a merge event names, for the `landed-unledgered` check
    // (R13-3) — read only when there is an export to check, and whole, so a
    // merge composed in a session outside the window's set still counts as
    // ledgered. Keyed by `repo`, the `project` only when `repo` is null (fix
    // round 1). Numberless merge commands are not read here: one near an
    // in-window export merge is in a loaded session (source 3 above), so the
    // ledger's own rows carry it.
    const former = this.formerKeyer(repoAliasMap(opts.repoPaths));
    const ledgeredPrs = opts.exportedMerges?.length
      ? (this.db
          .query(
            `SELECT COALESCE(repo, project) AS repo, pr_number AS prNumber,
                    MIN(timestamp) AS first, MAX(timestamp) AS last
               FROM pipeline_merge_event
              WHERE pr_number IS NOT NULL AND COALESCE(repo, project) IS NOT NULL
              GROUP BY COALESCE(repo, project), pr_number`,
          )
          .all() as { repo: string; prNumber: number; first: string; last: string }[]).flatMap(
          ({ repo, prNumber, first, last }) =>
            // A moved checkout's number can be both repos' PR.
            [...new Set([first, last].map((at) => former?.(repo, at) ?? repo))].map((r) => ({ repo: r, prNumber })),
        )
      : [];
    return {
      ...base,
      ...(opts.exportedMerges?.length ? { exportedMerges: opts.exportedMerges, ledgeredPrs } : {}),
      verifyEvents,
      fixLoopEvents,
      recheckEvents,
      verifyLaunches,
      markersVersion: { events: null, runs: null, current: PIPELINE_MARKERS_VERSION },
      markersVersionBySession,
      sinceIso,
      ...(opts.untilIso ? { untilIso: opts.untilIso } : {}),
    };
  }

  /**
   * The same input over an EXPLICIT set of sessions, with no window at all —
   * what `GET /api/merges` builds its gate verdicts from.
   *
   * The session half of `pipelineLedgerInput`, lifted out unchanged: that method
   * picks its sessions with a time query and this one is handed them, and from
   * there both read every merge, gate, typed review, reviewer launch and title
   * of those sessions WHOLE. That is the same scope, reached two ways, which is
   * the point — a merge's gate verdict must not depend on which route asked.
   *
   * WHAT IT DELIBERATELY LEAVES OUT is everything a WINDOW defines: `sinceIso`
   * (so `buildPipelineLedger` reports every merge of these sessions rather than
   * a slice), `verifyEvents` (a fix-round statement is not a fact about a merge,
   * and its scope is the reported window) and `markersVersion` (the age of the
   * rows a REPORT covers). A caller wanting a compliance report wants
   * `pipelineLedgerInput`; a caller wanting one merge's gate wants this.
   */
  ledgerInputForSessions(
    sessionIds: readonly string[],
    opts: {
      repoPaths?: Record<string, string>;
      /**
       * `repoAliasMap(repoPaths)`, already built — what a caller that holds the
       * map passes so a per-request rebuild is not a third copy of the same
       * two-pass fold. Must be built from the SAME `repoPaths`; a caller with
       * only one of the two passes the one it has.
       */
      repoAliases?: Map<string, string>;
      /** `config.repoUrls`, read in reverse — see `LedgerInput.repoUrls`. */
      repoUrls?: Record<string, string>;
      /** GitHub head refs, slugs as exported — see `prHeadRefs`. */
      headRefs?: PrHeadRef[];
      /** The pushed export's PR node ids (`indexPrNodeIds`, v31). */
      prNodeIds?: LedgerPrNodeId[];
      /**
       * The export's merges landed since this time, whose review launches are
       * loaded from any session (round-16 R16-2) — `pipelineLedgerInput`'s
       * window. Absent, none are.
       */
      landedSince?: { exportedMerges: readonly LedgerExportedMerge[]; sinceIso: string; untilIso?: string };
    } = {},
  ): LedgerInput {
    const evCols =
      `host, session_id AS sessionId, uuid, tool_use_id AS toolUseId, seq, ` +
      `timestamp, project, kind, pr_number AS prNumber, repo, quote, provider`;
    const holes = sessionIds.map(() => "?").join(", ");
    const bySession = <T>(sql: string, extra: unknown[] = []): T[] =>
      sessionIds.length
        ? (this.db.query(sql).all(...([...extra, ...sessionIds] as never[])) as T[])
        : [];

    const merges = bySession<LedgerEvent>(
      `SELECT ${evCols}, merge_ok AS mergeOk, merge_queued AS mergeQueued,
              CASE WHEN ${notHookRefused("e")} THEN 0 ELSE 1 END AS hookRefused, ${NUMBERLESS_FLAGS_COL}
         FROM pipeline_merge_event e
        WHERE session_id IN (${holes}) ORDER BY timestamp`,
    );
    // A `# gate:` line on a command a hook refused is no gate (v39): the
    // command never ran. Prose gates carry no tool_use_id and are never dropped.
    const gates = bySession<LedgerEvent>(
      `SELECT ${evCols} FROM pipeline_gate_event g
        WHERE session_id IN (${holes}) AND ${notHookRefused("g")} ORDER BY timestamp`,
    );
    // The typed `/code-review`, read straight from `pipeline_event` rather than
    // through `pipeline_gate_event`: it is not a gate, it has its own window,
    // and the view's "only in a session that merged something" defense is
    // already satisfied by the session list above.
    const reviewTyped = bySession<LedgerEvent>(
      `SELECT ${evCols} FROM pipeline_event
        WHERE kind = 'review-typed' AND session_id IN (${holes}) ORDER BY timestamp`,
    );
    // ...and the model-started one (markers v18), read the same way, with the
    // agent its call launched (v22): a forked run's finders name it as their
    // parent and inherit the run's placement through it.
    const skillCols = `p.host, p.session_id AS sessionId, p.uuid, p.tool_use_id AS toolUseId, p.seq,
              p.timestamp, p.project, p.kind, p.pr_number AS prNumber, p.repo, p.quote, p.provider,
              (SELECT l.agent_id FROM agent_links l WHERE l.tool_use_id = p.tool_use_id
                 AND p.tool_use_id <> '') AS agentId`;
    const reviewSkill = bySession<LedgerEvent>(
      `SELECT ${skillCols} FROM pipeline_event p
        WHERE p.kind = 'review-skill' AND p.session_id IN (${holes}) ORDER BY p.timestamp`,
    );
    // ...and what those runs' calls were told to review (v22), joined by id.
    const reviewSkillTargets = bySession<LedgerEvent>(
      `SELECT ${evCols} FROM pipeline_event
        WHERE kind = 'review-skill-target' AND session_id IN (${holes}) ORDER BY timestamp`,
    );
    // ...and the forks typed runs launched (fix round 1), `toolUseId` = agent.
    const reviewForks = bySession<LedgerEvent>(
      `SELECT ${evCols} FROM pipeline_event
        WHERE kind = 'review-fork' AND session_id IN (${holes}) ORDER BY timestamp`,
    );

    // Reviewer launches, LEFT-joined to their verdicts: a launch with no
    // `review_run` is the "launched, no verdict" state and must survive the join
    // (an INNER join here would delete exactly the reviews that crashed, which
    // is the population the silent-unreviewed count exists to catch).
    const launchCols = `p.tool_use_id AS toolUseId, p.session_id AS sessionId, p.timestamp,
              p.seq AS seq, p.pr_number AS prNumber, p.repo AS repo, p.project AS project,
              l.agent_id AS agentId,
              r.findings_count AS findingsCount, r.empirical AS empiricalInt,
              COALESCE(r.verdict_quote, '') AS verdictQuote,
              r.agent_id IS NOT NULL AS hasVerdictInt, r.timestamp AS handedBackAt, p.quote AS quote
         FROM pipeline_event p
         LEFT JOIN agent_links l ON l.tool_use_id = p.tool_use_id
         LEFT JOIN review_run r ON r.agent_id = l.agent_id`;
    type LaunchRow = Omit<LedgerReview, "empirical" | "hasVerdict"> & {
      empiricalInt: number;
      hasVerdictInt: number;
    };
    const launches = bySession<LaunchRow>(
      `SELECT ${launchCols}
        WHERE p.kind = 'review-launch' AND p.session_id IN (${holes}) AND ${notHookRefused("p")}`,
    );
    // ...plus launches from OTHER sessions that name a PR these sessions merged
    // (markers v16, R11-2): the review-before-handoff shape. Bounded by
    // `PIPELINE_REVIEW_CROSS_SESSION_DAYS` before the earliest such merge. A
    // launch is read WHOLE — every event of its `tool_use_id`, since one naming
    // several PRs is several events and which of them count is decided across
    // all of them (fix round 1) — see `associateReviews`.
    const earliest = (
      bySession<{ t: string | null }>(
        `SELECT MIN(timestamp) AS t FROM pipeline_merge_event
          WHERE pr_number IS NOT NULL AND session_id IN (${holes})`,
      )[0]?.t ?? null
    );
    const reachMs = PIPELINE_REVIEW_CROSS_SESSION_DAYS * 86_400_000;
    if (earliest) {
      const reachFrom = new Date(Date.parse(earliest) - reachMs).toISOString();
      launches.push(
        ...(this.db
          .query(
            `SELECT ${launchCols}
              WHERE p.kind = 'review-launch' AND p.session_id IS NOT NULL AND ${notHookRefused("p")}
                AND p.tool_use_id IN (
                  SELECT q.tool_use_id FROM pipeline_event q
                   WHERE q.kind = 'review-launch' AND q.timestamp >= ? AND q.tool_use_id <> ''
                     AND q.pr_number IN (SELECT pr_number FROM pipeline_merge_event
                                          WHERE session_id IN (${holes})))
                AND p.session_id NOT IN (${holes})`,
          )
          .all(...([reachFrom, ...sessionIds, ...sessionIds] as never[])) as LaunchRow[]),
      );
    }
    // ...and launches from OTHER sessions whose BRANCH target was the head of
    // a PR these sessions merged (C3), the same reach. Matched on the PR number
    // and the branch only; `branchTargetPr` checks the repo and the uniqueness.
    // The export's heads (example-org) and the stored ones `gh` recorded (RuneLind,
    // migration 18), one source to the ledger.
    const headRefs = [...(opts.headRefs ?? []), ...this.storedHeadRefs()];
    if (earliest && headRefs.length) {
      const mergedPrs = new Set(
        bySession<{ n: number }>(
          `SELECT DISTINCT pr_number AS n FROM pipeline_merge_event
            WHERE pr_number IS NOT NULL AND session_id IN (${holes})`,
        ).map((r) => r.n),
      );
      // ...and any name a rename turned into one of those heads (v41).
      const branches = this.renamedInto([...new Set(headRefs.filter((h) => mergedPrs.has(h.prNumber)).map((h) => h.headRef))]);
      if (branches.length) {
        const reachFrom = new Date(Date.parse(earliest) - reachMs).toISOString();
        launches.push(
          ...(this.db
            .query(
              `SELECT ${launchCols}
                WHERE p.kind = 'review-launch' AND p.session_id IS NOT NULL AND ${notHookRefused("p")}
                  AND p.tool_use_id IN (
                    SELECT q.tool_use_id FROM pipeline_event q
                     WHERE q.kind = 'review-launch' AND q.timestamp >= ? AND q.tool_use_id <> ''
                       AND q.pr_number IS NULL AND q.repo LIKE '=%@%'
                       AND substr(q.repo, instr(q.repo, '@') + 1) IN (${branches.map(() => "?").join(", ")}))
                  AND p.session_id NOT IN (${holes})`,
            )
            .all(...([reachFrom, ...branches, ...sessionIds] as never[])) as LaunchRow[]),
        );
      }
    }
    // ...and launches naming a PR the confirm export says landed in the window,
    // by number or by its head branch (round-16 R16-2): a UI merge no session
    // recorded has no session above, so its reviews were never loaded
    // (example-org/meadow-api #3556, #3584). `placeOnUnledgered` places them on
    // its `landed-unledgered` row. Same reach, and a launch loaded above is
    // not loaded twice.
    const since = opts.landedSince;
    // Parsed, never string-compared (round-20 P4, review finding 6): an
    // export's `…T10:00:00Z` sorts after a window end's `…T10:00:00.000Z`.
    const sinceMs = since ? Date.parse(since.sinceIso) : NaN;
    const untilMs = since?.untilIso ? Date.parse(since.untilIso) : NaN;
    const exported = since
      ? since.exportedMerges.filter((x) => {
          const ms = Date.parse(x.mergedAt);
          return ms >= sinceMs && !(ms >= untilMs);
        })
      : [];
    if (exported.length) {
      const prs = [...new Set(exported.map((x) => x.prNumber))];
      const landedPrs = new Set(prs);
      const heads = this.renamedInto([...new Set(headRefs.filter((h) => h.mergedAt && landedPrs.has(h.prNumber)).map((h) => h.headRef))]);
      const firstMerged = Math.min(...exported.map((x) => Date.parse(x.mergedAt)));
      const reachFrom = new Date(firstMerged - reachMs).toISOString();
      const loaded = new Set(launches.map((l) => l.toolUseId));
      const headClause = heads.length
        ? `OR (q.pr_number IS NULL AND q.repo LIKE '=%@%'
               AND substr(q.repo, instr(q.repo, '@') + 1) IN (${heads.map(() => "?").join(", ")}))`
        : "";
      launches.push(
        ...(
          this.db
            .query(
              `SELECT ${launchCols}
                WHERE p.kind = 'review-launch' AND p.session_id IS NOT NULL AND ${notHookRefused("p")}
                  AND p.tool_use_id IN (
                    SELECT q.tool_use_id FROM pipeline_event q
                     WHERE q.kind = 'review-launch' AND q.timestamp >= ? AND q.tool_use_id <> ''
                       AND (q.pr_number IN (${prs.map(() => "?").join(", ")}) ${headClause}))
                  AND p.session_id NOT IN (${holes})`,
            )
            .all(...([reachFrom, ...prs, ...heads, ...sessionIds] as never[])) as LaunchRow[]
        ).filter((l) => !loaded.has(l.toolUseId)),
      );
    }
    // ...and the branch renames of every session a loaded branch target was
    // launched in (v41): the ledger follows a target through its own session's
    // renames made at or after the launch (`renamedBranches`).
    const branchLaunches = launches.filter((l) => l.prNumber === null && !!l.repo?.startsWith("=") && l.repo.includes("@"));
    const renameSessions = [...new Set(branchLaunches.map((l) => l.sessionId).filter((x): x is string => !!x))];
    const branchRenames = renameSessions.length
      ? (this.db
          .query(
            `SELECT ${evCols} FROM pipeline_event p
              WHERE p.kind = 'branch-rename' AND p.session_id IN (${renameSessions.map(() => "?").join(", ")})
                AND ${renameRan("p")}
              ORDER BY p.timestamp`,
          )
          .all(...(renameSessions as never[])) as LedgerEvent[])
      : [];
    // ...and every repo the merge table has ever named, for resolving the repo
    // word a launch writes (`huginn #5`) the same way on every route.
    // `repoProjects` is the project half, read once and reused.
    const repoProjects = this.mergeProjects();
    const knownRepos = [
      ...new Set([
        ...(
          this.db
            .query(`SELECT DISTINCT repo AS r FROM pipeline_merge_event WHERE repo IS NOT NULL`)
            .all() as { r: string }[]
        ).map((r) => r.r),
        ...repoProjects,
      ]),
    ];
    // The ledger's repo resolution, built from the same inputs (fix round 2
    // batch 2 F3): the rename walk below is the ledger's `targetRenameChain`,
    // so a rename in another repo derails neither. Every project the ledger
    // folds by is in `repoProjects`, a subset of `knownRepos`.
    const renameAliases = opts.repoAliases ?? repoAliasMap(opts.repoPaths);
    const renameCanon = ledgerRepoCanon(renameAliases, merges.map((e) => e.project), knownRepos, repoProjects);
    const resolveRenameRepo = launchRepoResolver(
      new Set([...knownRepos, ...merges.flatMap((e) => (e.repo ? [e.repo] : []))].map(renameCanon)),
      renameCanon,
      renameAliases,
      opts.repoUrls,
    );
    /** A branch launch's branch, then the names its session's renames gave it. */
    const launchBranches = (l: (typeof launches)[number]): string[] => {
      const word = parseLaunchRepoToken(l.repo!).word ?? "";
      const branch = l.repo!.slice(l.repo!.indexOf("@") + 1);
      const chain = targetRenameChain(word, l.sessionId, Date.parse(l.timestamp), branchRenames, resolveRenameRepo, renameCanon);
      return [branch, ...chain.map((r) => r.name)];
    };
    // ...and the PR heads every loaded branch target names, or was renamed to:
    // the ledger credits a branch only when ONE merged PR had it.
    const branchTargets = [...new Set(branchLaunches.flatMap(launchBranches))];
    const prHeads = this.prHeadRefs(branchTargets, headRefs, {
      repoAliases: opts.repoAliases ?? repoAliasMap(opts.repoPaths),
      repoUrls: opts.repoUrls,
    });
    // ...and the `/code-review` runs of OTHER sessions whose arguments named a
    // PR these sessions merged (v22): the same reach, for a run placed by its
    // arguments. A model-started run is its `review-skill` event plus its
    // targets, read whole by tool_use_id.
    if (earliest) {
      const reachFrom = new Date(Date.parse(earliest) - reachMs).toISOString();
      const others = (kind: string) =>
        this.db
          .query(
            `SELECT ${evCols} FROM pipeline_event
              WHERE kind = ? AND timestamp >= ? AND session_id IS NOT NULL
                AND pr_number IS NOT NULL AND repo LIKE '=%'
                AND session_id NOT IN (${holes})
                AND pr_number IN (SELECT pr_number FROM pipeline_merge_event
                                   WHERE session_id IN (${holes}))
              ORDER BY timestamp`,
          )
          .all(...([kind, reachFrom, ...sessionIds, ...sessionIds] as never[])) as LedgerEvent[];
      const otherTyped = others("review-typed");
      reviewTyped.push(...otherTyped);
      // ...with the forks those typed runs launched, whose verdicts inherit the
      // run's placement (fix round 1): read from the run's own session. Only a
      // fork whose latest typed run (the ledger's pairing rule) is one loaded
      // here: the session's clock-placed runs are not loaded, and their forks
      // would pair with a loaded run before them (fix round 2).
      const typedSessions = [...new Set(otherTyped.map((e) => e.sessionId).filter((x): x is string => !!x))];
      if (typedSessions.length) {
        const sessionHoles = typedSessions.map(() => "?").join(", ");
        const allTyped = this.db
          .query(
            `SELECT session_id AS sessionId, uuid, timestamp FROM pipeline_event
              WHERE kind = 'review-typed' AND session_id IN (${sessionHoles})`,
          )
          .all(...(typedSessions as never[])) as { sessionId: string; uuid: string; timestamp: string }[];
        const loaded = new Set(otherTyped.map((e) => `${e.sessionId}\x1f${e.uuid}`));
        const forks = this.db
          .query(
            `SELECT ${evCols} FROM pipeline_event
              WHERE kind = 'review-fork' AND session_id IN (${sessionHoles})
              ORDER BY timestamp`,
          )
          .all(...(typedSessions as never[])) as LedgerEvent[];
        reviewForks.push(
          ...forks.filter((f) => {
            let latest: { uuid: string; timestamp: string } | null = null;
            for (const t of allTyped) {
              if (t.sessionId !== f.sessionId || t.timestamp > f.timestamp) continue;
              if (!latest || t.timestamp > latest.timestamp || (t.timestamp === latest.timestamp && t.uuid > latest.uuid))
                latest = t;
            }
            return !!latest && loaded.has(`${f.sessionId}\x1f${latest.uuid}`);
          }),
        );
      }
      const targets = others("review-skill-target");
      const ids = [...new Set(targets.map((t) => t.toolUseId).filter(Boolean))];
      if (ids.length) {
        // Every target of each such call, not only the matching one: the
        // ledger reads a run's targets whole.
        const idHoles = ids.map(() => "?").join(", ");
        reviewSkillTargets.push(
          ...(this.db
            .query(
              `SELECT ${evCols} FROM pipeline_event
                WHERE kind = 'review-skill-target' AND tool_use_id IN (${idHoles})
                  AND session_id NOT IN (${holes}) ORDER BY timestamp`,
            )
            .all(...([...ids, ...sessionIds] as never[])) as LedgerEvent[]),
        );
        reviewSkill.push(
          ...(this.db
            .query(
              `SELECT ${skillCols} FROM pipeline_event p
                WHERE p.kind = 'review-skill' AND p.tool_use_id IN (${idHoles})
                  AND p.session_id NOT IN (${holes}) ORDER BY p.timestamp`,
            )
            .all(...([...ids, ...sessionIds] as never[])) as LedgerEvent[]),
        );
      }
    }
    // ...and the REACH merges (fix round 1): every merge event of a PR any
    // loaded launch or declared `/code-review` run names, from any session,
    // inside the forward reach of the earliest such launch. The ledger chooses
    // THE row of a (repo, PR) among them, so it has to see them all whichever
    // sessions this caller loaded.
    const named: { prNumber: number | null; timestamp: string }[] = [
      ...launches,
      ...reviewTyped.filter((e) => e.repo?.startsWith("=")),
      ...reviewSkillTargets,
      // A branch target's candidate PRs, from the launch's time (v26).
      ...prHeads.flatMap((h) => {
        const at = branchLaunches
          .filter((l) => launchBranches(l).includes(h.headRef))
          .reduce<string | null>((t, l) => (t === null || l.timestamp < t ? l.timestamp : t), null);
        return at ? [{ prNumber: h.prNumber, timestamp: at }] : [];
      }),
    ].filter((l) => l.prNumber !== null);
    const namedPrs = [...new Set(named.map((l) => l.prNumber!))];
    let reachMerges: LedgerEvent[] = [];
    if (namedPrs.length) {
      const firstLaunch = named.reduce((t, l) => (l.timestamp < t ? l.timestamp : t), named[0]!.timestamp);
      reachMerges = this.db
        .query(
          `SELECT ${evCols}, merge_ok AS mergeOk, merge_queued AS mergeQueued FROM pipeline_merge_event
            WHERE timestamp >= ? AND session_id IS NOT NULL
              AND pr_number IN (${namedPrs.map(() => "?").join(", ")})
            ORDER BY timestamp`,
        )
        .all(...([firstLaunch, ...namedPrs] as never[])) as LedgerEvent[];
    }
    // ...and the verdicts with NO linkable launch ("orphan reviews"), which
    // still count as reviews. Measured 0 in the current corpus; kept because
    // losing one understates the alarm rather than overstating it.
    const orphanCols = `SELECT '' AS toolUseId, r.session_id AS sessionId, r.timestamp,
              0 AS seq, NULL AS prNumber, NULL AS repo, NULL AS project, r.agent_id AS agentId,
              r.findings_count AS findingsCount, r.empirical AS empiricalInt,
              r.verdict_quote AS verdictQuote, 1 AS hasVerdictInt,
              r.parent_agent_id AS parentAgentId, NULL AS quote, r.is_fork AS isForkInt
         FROM review_run r`;
    const unlinked = `NOT EXISTS (SELECT 1 FROM agent_links l
                           WHERE l.agent_id = r.agent_id
                             AND EXISTS (SELECT 1 FROM pipeline_event p
                                          WHERE p.kind = 'review-launch'
                                            AND p.tool_use_id = l.tool_use_id))`;
    type OrphanRow = (typeof launches)[number] & { isForkInt?: number | null };
    const orphans = bySession<OrphanRow>(
      `${orphanCols}
        WHERE r.session_id IN (${holes})
          AND ${unlinked}`,
    );
    // ...and the orphans of forked runs loaded from OTHER sessions (fix round
    // 1): a run whose arguments name a PR these sessions merged brings its own
    // verdict and its finders', so the merge's verdict count does not depend on
    // whether the run's session was loaded too.
    const runAgents = [
      ...new Set([
        ...reviewSkill.map((e) => e.agentId).filter((x): x is string => !!x),
        ...reviewForks.map((e) => e.toolUseId).filter((x): x is string => !!x),
      ]),
    ];
    if (runAgents.length && sessionIds.length) {
      const agentHoles = runAgents.map(() => "?").join(", ");
      orphans.push(
        ...(this.db
          .query(
            `${orphanCols}
              WHERE (r.parent_agent_id IN (${agentHoles}) OR r.agent_id IN (${agentHoles}))
                AND r.session_id NOT IN (${holes})
                AND ${unlinked}`,
          )
          .all(...([...runAgents, ...runAgents, ...sessionIds] as never[])) as OrphanRow[]),
      );
    }
    const reviews: LedgerReview[] = [...launches, ...orphans].map((r: OrphanRow) => ({
      toolUseId: r.toolUseId,
      sessionId: r.sessionId,
      timestamp: r.timestamp,
      seq: r.seq ?? 0,
      prNumber: r.prNumber,
      repo: r.repo ?? null,
      project: r.project ?? null,
      agentId: r.agentId,
      findingsCount: r.findingsCount,
      empirical: !!r.empiricalInt,
      verdictQuote: r.verdictQuote,
      hasVerdict: !!r.hasVerdictInt,
      parentAgentId: r.parentAgentId ?? null,
      handedBackAt: r.handedBackAt ?? null,
      quote: r.quote ?? null,
      ...(r.isForkInt ? { isFork: true } : {}),
    }));

    const confirms = this.db
      .query(
        `SELECT project, pr_number AS prNumber, sha, subject,
                confirmed_at AS confirmedAt, source, merged_at AS mergedAt,
                merged_at_approx AS mergedAtApproxInt FROM merge_confirm`,
      )
      .all()
      .map(({ mergedAtApproxInt, ...c }: any) => ({ ...c, ...(mergedAtApproxInt ? { mergedAtApprox: true } : {}) })) as LedgerConfirm[];

    // A moved checkout's rows, each filed under the repo it was at its time. The
    // `project` goes with it, because the ledger falls back to it as the repo.
    // Not where a merge's command named the repo: `blockRepo` reads that off the
    // two being different.
    const former = this.formerKeyer(opts.repoAliases ?? repoAliasMap(opts.repoPaths));
    if (former) {
      splitFormerConfirms(confirms, former);
      knownRepos.push(...this.formerSlugs!);
      for (const e of [...merges, ...reachMerges]) {
        if (!e.repo || e.repo === e.project) e.project = former(e.project, e.timestamp);
        if (e.repo) e.repo = former(e.repo, e.timestamp);
      }
      for (const e of [...gates, ...reviewTyped, ...reviewSkill, ...reviewSkillTargets, ...reviewForks, ...branchRenames, ...reviews]) {
        if (e.repo) e.repo = former(e.repo, e.timestamp);
        if (e.project) e.project = former(e.project, e.timestamp);
      }
    }

    // The campaign FALLBACK, from BOTH sources, unioned. A `fable-orchestrate`
    // skill span closes at the next real user turn while a campaign runs for
    // hours, so either source proves a campaign STARTED and says nothing about
    // how far it reached; the module uses the campaign-gate marker first and
    // this only for a session with no marker.
    //
    // TWO sources because the skill TAGS see only half the invocations: a tag is
    // written for a message that carries a usage row, inside a span that the
    // CLI's injected skill preamble closes one line after it opens, so a `Skill`
    // tool_use tags exactly one message and a TYPED `/fable-orchestrate` tags
    // nothing at all. 6 of the 21 campaign sessions in the audit window are
    // typed — including 55a78b33, which ran a three-PR muninn campaign and
    // reported as ad-hoc. The `campaign-skill` marker event records both shapes;
    // the tag query stays as the fallback for sessions ingested before it
    // existed and not yet re-scanned.
    const sessionsTagged = (name: string): Set<string> =>
      new Set(
        bySession<{ s: string }>(
          // CLAUDE-ONLY, fixed: the pipeline ledger audits Claude Code
          // sessions' compliance markers specifically. Nothing else writes a
          // skill tag or a gate line, and a provider parameter here would only
          // offer a way to ask for the empty set.
          `SELECT DISTINCT m.session_id AS s FROM message_tags t
             JOIN messages m
               ON m.message_id = t.message_id AND m.request_id = t.request_id
            WHERE t.kind = 'skill' AND t.name = ?
              AND m.provider = 'claude'
              AND m.session_id IN (${holes})`,
          [name],
        ).map((r) => r.s),
      );
    const sessionsWithCampaignMarker = new Set(
      bySession<{ s: string }>(
        `SELECT DISTINCT session_id AS s FROM pipeline_event
          WHERE kind = 'campaign-skill' AND session_id IN (${holes})`,
      ).map((r) => r.s),
    );

    // DISPLAY names: the ledger only shows these (campaign cards, merge rows),
    // and never joins on them.
    const sessionTitles = this.sessionDisplayNames([...sessionIds]);

    return {
      merges,
      gates,
      reviewTyped,
      reviewSkill,
      reviewSkillTargets,
      reviewForks,
      prHeads,
      branchRenames,
      reviews,
      confirms,
      campaignSessions: new Set([
        ...sessionsTagged(CAMPAIGN_SKILL),
        ...sessionsWithCampaignMarker,
      ]),
      reachMerges,
      knownRepos,
      repoProjects,
      // A former slug is a repo this config names, so it is its own alias: a slug
      // with none reads `repoKeyUnresolved`.
      repoAliases: new Map([
        ...(opts.repoAliases ?? repoAliasMap(opts.repoPaths)),
        ...(this.formerSlugs ?? []).map((slug) => [slug, slug] as const),
      ]),
      // Read in REVERSE by the enumeration's name index — see
      // `LedgerInput.repoUrls`.
      repoUrls: opts.repoUrls,
      ...(this.formerRepos ? { formerRepos: this.formerRepos } : {}),
      sessionTitles,
      ...(opts.prNodeIds?.length ? { prNodeIds: opts.prNodeIds } : {}),
    };
  }

  /**
   * The merges in the window that nothing has confirmed yet — no `merge-ok` on
   * any of their events and no `merge_confirm` row — keyed exactly as
   * `pipelineRepoKeys` keys their repo, newest first. What the refresher's
   * `gh` path may ask about for a repo with no checkout here (v19, round-12
   * R12-2).
   */
  pipelineUnconfirmedPrs(
    sinceIso: string,
    aliases?: ReadonlyMap<string, string>,
  ): { repo: string; prNumber: number }[] {
    return this.pipelinePrsByConfirmation(sinceIso, aliases, false);
  }

  /**
   * The merges in the window that LANDED — a `merge-ok` or a `merge_confirm`
   * row — keyed as `pipelineRepoKeys` keys them, newest first: the PRs whose
   * head the refresher's `gh` path records (`pr_head_ref`, migration 18).
   */
  pipelineMergedPrs(
    sinceIso: string,
    aliases?: ReadonlyMap<string, string>,
  ): { repo: string; prNumber: number }[] {
    return this.pipelinePrsByConfirmation(sinceIso, aliases, true);
  }

  private pipelinePrsByConfirmation(
    sinceIso: string,
    aliases: ReadonlyMap<string, string> | undefined,
    landed: boolean,
  ): { repo: string; prNumber: number }[] {
    const rows = this.db
      .query(
        `SELECT COALESCE(repo, project) AS r, project, pr_number AS pr,
                merge_ok AS ok, timestamp AS ts
           FROM pipeline_merge_event
          WHERE timestamp >= ?1 AND pr_number IS NOT NULL ORDER BY r, project, pr_number`,
      )
      .all(sinceIso) as { r: string; project: string; pr: number; ok: number; ts: string }[];
    const foldRoots = repoFoldRoots(aliases, rows.map((row) => row.project));
    const canon = (repo: string) =>
      canonRepoKey(repo, aliases as Map<string, string> | undefined, foldRoots);
    const former = this.formerKeyer(aliases) ?? ((repo: string) => repo);
    const confirmed = new Set(
      (this.db.query(`SELECT project, pr_number AS pr, COALESCE(merged_at, confirmed_at) AS at FROM merge_confirm`).all() as {
        project: string;
        pr: number;
        at: string;
      }[]).map((c) => `${canon(former(c.project, c.at))}\x1f${c.pr}`),
    );
    const groups = new Map<string, { repo: string; prNumber: number; ok: boolean; ts: string }>();
    for (const row of rows) {
      const repo = canon(former(row.r, row.ts));
      const k = `${repo}\x1f${row.pr}`;
      const g = groups.get(k);
      if (g) {
        g.ok ||= !!row.ok;
        if (row.ts > g.ts) g.ts = row.ts;
      } else groups.set(k, { repo, prNumber: row.pr, ok: !!row.ok, ts: row.ts });
    }
    return [...groups.entries()]
      .filter(([k, g]) => (g.ok || confirmed.has(k)) === landed)
      .map(([, g]) => g)
      .sort((a, b) => b.ts.localeCompare(a.ts))
      .map(({ repo, prNumber }) => ({ repo, prNumber }));
  }

  /**
   * Every repo key the ledger's merges name — what a confirm refresh scrapes.
   *
   * CANONICALIZED LIKE THE LEDGER'S OWN KEYS (fix round 1), through the same
   * `canonRepoKey` and the same `repoFoldRoots`. Uncanonicalized it handed the
   * refresher a `<checkout>-wt-<name>` worktree path beside the checkout — two
   * scrapes of one repository, and the confirmations filed under a key no
   * ledger row carries, because the ledger folds what this did not.
   */
  pipelineRepoKeys(sinceIso: string, aliases?: ReadonlyMap<string, string>): string[] {
    const rows = this.db
      .query(
        `SELECT COALESCE(repo, project) AS r, project AS project,
                MIN(timestamp) AS first, MAX(timestamp) AS last
           FROM pipeline_merge_event
          WHERE timestamp >= ?1 AND pr_number IS NOT NULL GROUP BY r, project ORDER BY r`,
      )
      .all(sinceIso) as { r: string; project: string; first: string; last: string }[];
    const former = this.formerKeyer(aliases) ?? ((repo: string) => repo);
    const foldRoots = repoFoldRoots(
      aliases,
      rows.map((row) => row.project),
    );
    return [
      ...new Set(
        rows
          .flatMap((row) => [former(row.r, row.first), former(row.r, row.last)])
          .map((r) => canonRepoKey(r, aliases as Map<string, string> | undefined, foldRoots)),
      ),
    ].sort();
  }

  /**
   * What each of a set of sessions SPENT and DISPATCHED — the campaign cards'
   * half of the Pipeline page, which the ledger itself cannot answer: the ledger
   * is built from marker events and knows nothing about tokens or subagents.
   *
   * Two queries for the whole set rather than a pair per card. The census is by
   * AGENT TYPE, resolved exactly the way `agentTypeTotals` resolves it
   * (`agent_types` COALESCEd over the deduped link join), so the Pipeline page
   * and the Agents tab cannot disagree about what a dispatch was called.
   *
   * WHAT IS DELIBERATELY ABSENT: per-dispatch EFFORT. It is never persisted —
   * `store.ts` contains the word nowhere else — and it stays a drill-down fact
   * read from the transcript, so no census row and no tile can depend on it. A
   * column here would be a column nothing can fill.
   *
   * `dispatches` is a distinct `agent_id` count and is therefore its own query:
   * folding it into the per-model grouping below would count an agent that ran
   * on two models twice. The main loop is not in the census at all (it is not a
   * dispatch) but its tokens are in `totals`, which is the whole session.
   *
   * Session-scoped, NOT window-scoped: a campaign is a session, and a card
   * reading "3 dispatches" because the other nine happened twenty minutes before
   * the window opened would be a wrong number about the campaign it names.
   */
  /*
   * CLAUDE-ONLY, fixed, on both queries below. A campaign card describes a
   * Claude Code orchestration session — its dispatch census is `agent_links` /
   * `agent_types`, which only the Claude ingest writes — so there is no
   * cross-provider question for a parameter to ask.
   */
  campaignUsage(sessionIds: string[]): Map<string, CampaignUsage> {
    const out = new Map<string, CampaignUsage>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    const get = (sessionId: string): CampaignUsage => {
      let u = out.get(sessionId);
      if (!u) out.set(sessionId, (u = { totals: emptyTotals(), census: [] }));
      return u;
    };

    const rows = this.db
      .query(
        `SELECT m.session_id AS sessionId, (m.agent_id IS NULL) AS isMain,
                COALESCE(t.agent_type, l.agent_type) AS linkedType, m.model,
                ${TOKEN_SUM_SQL_M}
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
          WHERE m.provider = 'claude' AND m.session_id IN (${holes})
          GROUP BY sessionId, isMain, linkedType, m.model`,
      )
      .all(...(sessionIds as never[])) as (Omit<GroupRow, "k"> & {
      sessionId: string;
      isMain: number;
      linkedType: string | null;
    })[];

    // Per (session, type): the totals, plus the models that ran under it in
    // descending token order — "the model" of an agent type is a fact the
    // existing attribution already carries, and a type that ran on two is a card
    // that should say two rather than pick one.
    const byType = new Map<string, { totals: Totals; models: Map<string, number> }>();
    for (const r of rows) {
      const u = get(r.sessionId);
      addGroupRow(u.totals, r);
      if (r.isMain) continue;
      // `\x1f` (ASCII UNIT SEPARATOR) joins the two halves of the composite key
      // and is split back out below. A separator, not a delimiter of taste: a
      // session id is a UUID and an agent type is an identifier, so neither can
      // contain it, while `:` and `/` both occur in agent types. Written as an
      // ESCAPE rather than as the literal byte — a literal NUL-class control
      // character in a source file makes git treat it as binary and grep return
      // nothing for lines that are plainly there.
      const key = `${r.sessionId}\x1f${r.linkedType ?? UNLINKED_AGENT}`;
      let slot = byType.get(key);
      if (!slot) byType.set(key, (slot = { totals: emptyTotals(), models: new Map() }));
      addGroupRow(slot.totals, r);
      const tokens = r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      slot.models.set(r.model, (slot.models.get(r.model) ?? 0) + tokens);
    }

    const dispatchRows = this.db
      .query(
        `SELECT m.session_id AS sessionId,
                COALESCE(t.agent_type, l.agent_type) AS linkedType,
                COUNT(DISTINCT m.agent_id) AS dispatches
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
          WHERE m.provider = 'claude' AND m.agent_id IS NOT NULL
            AND m.session_id IN (${holes})
          GROUP BY sessionId, linkedType`,
      )
      .all(...(sessionIds as never[])) as {
      sessionId: string;
      linkedType: string | null;
      dispatches: number;
    }[];
    const dispatchCounts = new Map<string, number>();
    for (const r of dispatchRows) {
      dispatchCounts.set(`${r.sessionId}\x1f${r.linkedType ?? UNLINKED_AGENT}`, r.dispatches);
    }

    for (const [key, slot] of byType) {
      const [sessionId, agentType] = key.split("\x1f") as [string, string];
      get(sessionId).census.push({
        agentType,
        dispatches: dispatchCounts.get(key) ?? 0,
        // Ties broken by NAME, which is not decoration: `src/planrollup.ts`
        // re-sorts this same field from the summed weights when it folds a
        // plan's legs, and two equal-token models ordered by insertion here and
        // by name there made one row disagree with itself across a fold.
        models: [...slot.models.entries()]
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .map(([m]) => m),
        modelTokens: Object.fromEntries(slot.models),
        totalTokens: slot.totals.totalTokens,
        costUSD: slot.totals.costUSD,
      });
    }
    for (const u of out.values()) {
      u.census.sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
    }
    return out;
  }

  /**
   * The `paths` rows that can possibly name a plan file — the plan join's input.
   *
   * NARROWED THROUGH FTS, and that is a performance decision that had to be
   * bought with a semantics one. Measured on the real corpus: a per-slug `LIKE`
   * scan is 19.6 s (unusable in any request path), a full `message_text` scan is
   * ~150-800 ms, and `MATCH 'plans'` cuts 152k rows to ~6.7k and the join to
   * ~55-70 ms.
   *
   * The narrowing is only SAFE because `src/plans.ts` matches an anchored token
   * sequence (`" plans <slug> md"`): `MATCH 'plans'` returns every row containing
   * the token `plans`, which is a superset of the rows an anchored match can hit,
   * so narrowing cannot change an attribution. It is not safe for a bare-slug
   * match — measured, that lost 13 sessions and reattributed 6 — which is why the
   * `narrow: false` escape hatch exists at all: `test/plans.test.ts` and
   * `scripts/plan-join-acceptance.ts` run BOTH and assert the maps are identical.
   * Nothing on a request path should pass it.
   *
   * ...and "superset" is a claim about a FULLY BACKFILLED index. On a database
   * whose `make backfill-search` never ran, `message_text_fts` is a strict SUBSET
   * of `message_text` and the narrowed join silently loses attributions — the one
   * failure the equality property was bought to prevent, arriving through the
   * back door. So it is checked rather than assumed, on every call: the index's
   * own row count (`message_text_fts_docsize`, 4 ms — a `COUNT(*)` on the FTS
   * table itself reads THROUGH to the content table and always agrees, which is
   * why it cannot be the check) against `message_text`'s (35 ms). A mismatch falls
   * back to the full scan. Deliberately not memoized: the backfill is exactly the
   * event that would invalidate a memo, in a process that runs for weeks.
   *
   * `kind='paths'` rows are main-loop only (`toolPathsFromEntry` drops
   * isSidechain/isMeta) and already punctuation-normalized at ingest, so a
   * SUBAGENT reading the plan file leaves no trace here. That is fine for
   * `/fable-orchestrate`, where the main loop reads the plan, and it is
   * load-bearing rather than incidental.
   */
  planPathRows(opts: { narrow?: boolean; upToId?: number } = {}): PlanPathRow[] {
    const narrow = opts.narrow !== false && this.ftsIndexesEveryTextRow();
    const upTo = opts.upToId ?? Number.MAX_SAFE_INTEGER;
    return this.db
      .query(
        narrow
          ? `SELECT mt.session_id AS sessionId, mt.text AS text, mt.timestamp AS timestamp
               FROM message_text_fts f
               JOIN message_text mt ON mt.id = f.rowid
              WHERE message_text_fts MATCH 'plans'
                AND mt.kind = 'paths' AND mt.session_id IS NOT NULL AND mt.id <= ?`
          : `SELECT session_id AS sessionId, text, timestamp
               FROM message_text
              WHERE kind = 'paths' AND session_id IS NOT NULL AND id <= ?`,
      )
      .all(upTo) as PlanPathRow[];
  }

  /**
   * The plan join's input for an INCREMENTAL index (`LivePlanIndex`): the rows
   * above `after.id` up to the current MAX(id), and a watermark for that MAX to
   * pass back next time. `null`, or a watermark that no longer describes the
   * table, reads everything up to MAX(id) through the FTS-narrowed `planPathRows`
   * and says so in `full`.
   *
   * NO CODE DELETES FROM `message_text` (rows are only inserted, `ON CONFLICT DO
   * NOTHING`; the one UPDATE is migration 11's host relabel) — BUT HANDS DO:
   * production has 146 missing ids in 5 gaps from data fixes (2026-10-19,
   * 2026-10-27/28). A delete below the watermark would leave its refs counted,
   * and because `id` has no AUTOINCREMENT, deleting the newest rows lets ingest
   * reuse ids at or under the watermark, which a range read above it never sees.
   * So the watermark carries two checks, re-read on every incremental call and
   * a full read when either moved: how many rows have `id <= watermark` (a band
   * deleted anywhere below it lowers that — inserts cannot raise it, since new
   * ids land above MAX(id)), and which row (`uuid`, `kind`) holds the watermark
   * id (a reused id names a different row). It misses one shape: the newest rows
   * deleted INCLUDING the watermark row, then a refill that puts the same
   * (`uuid`, `kind`) back on that id with other messages below it — data fixes
   * run with serve stopped, and a restart rescans.
   *
   * The check, MAX(id), the new watermark and the read share ONE read
   * transaction, so a delete landing mid-call is outside this call's snapshot and
   * the next call's check sees the count drop. `BEGIN DEFERRED` under WAL takes
   * no write lock: another connection inserting with `busy_timeout = 0` during
   * back-to-back full reads saw 0 SQLITE_BUSY (`BEGIN IMMEDIATE`: 99). Cost on
   * the production copy (2026-11-24, 443k rows): ~3.0-3.3 ms median per
   * watermark (total minus the rows above, off the covering session index — a
   * rowid-range `COUNT(*)` walks the table and took 53 ms), read twice per
   * incremental call, so a call with no new rows is ~6.5-6.9 ms.
   *
   * The upper bound ties the rows to the watermark returned with them; inside
   * the snapshot no row past MAX(id) exists anyway. The range read is
   * unnarrowed — a rowid range is cheap, and the anchored match gives the same
   * answer narrowed or not (see `planPathRows`).
   */
  planPathRowsSince(
    after: PlanPathWatermark | null,
  ): { rows: PlanPathRow[]; watermark: PlanPathWatermark; full: boolean } {
    // One read snapshot: DEFERRED takes no lock until the first SELECT, and a
    // WAL reader never blocks another connection's writer.
    const own = !this.db.inTransaction;
    if (own) this.db.exec("BEGIN DEFERRED");
    try {
      const full = after === null || !sameWatermark(after, this.textWatermark(after.id));
      const maxId = (this.db.query("SELECT COALESCE(MAX(id), 0) AS m FROM message_text").get() as {
        m: number;
      }).m;
      const watermark = this.textWatermark(maxId);
      const rows = full
        ? this.planPathRows({ upToId: maxId })
        : (this.db
            .query(
              `SELECT session_id AS sessionId, text, timestamp
                 FROM message_text
                WHERE id > ? AND id <= ? AND kind = 'paths' AND session_id IS NOT NULL`,
            )
            .all(after!.id, maxId) as PlanPathRow[]);
      return { rows, watermark, full };
    } finally {
      if (own) this.db.exec("COMMIT");
    }
  }

  /** `planPathRowsSince`'s watermark at `id`: the row count up to it and the
   * row holding it. The count is one statement, so its two halves share a snapshot. */
  private textWatermark(id: number): PlanPathWatermark {
    const { n } = this.db
      .query(
        `SELECT (SELECT COUNT(*) FROM message_text)
              - (SELECT COUNT(*) FROM message_text WHERE id > ?) AS n`,
      )
      .get(id) as { n: number };
    const at = this.db.query("SELECT uuid, kind FROM message_text WHERE id = ?").get(id) as
      | { uuid: string; kind: string }
      | null;
    return { id, rowsUpTo: n, rowAt: at ? `${at.uuid} ${at.kind}` : null };
  }

  /**
   * Rows in `message_text` — the corpus the plan join reads its path evidence
   * from, and the acceptance script's vacuous-pass guard: zero of them makes every
   * corpus assertion true and none of them a measurement.
   */
  messageTextRows(): number {
    const r = this.db.query("SELECT COUNT(*) AS c FROM message_text").get() as { c: number } | null;
    return r?.c ?? 0;
  }

  /**
   * The sessions that RAN a handoff prompt: every other session whose prompt —
   * typed, or a peer launch that pasted it — opens with the same text, oldest
   * first.
   *
   * A handoff is pasted into a fresh session as its first prompt, so the join
   * is the prompt text itself — no id ever crosses the clipboard. Matched on
   * the first `HANDOFF_RUN_PREFIX_CHARS` characters after trimming both sides:
   * the tail of a prompt gets edited before pasting, the opening sentence does
   * not — MOSTLY: over all 52 handoffs on the live DB (2026-09-03) the prefix
   * found 36 runs with no false attribution, and missed one whose opening
   * sentence was reworded at character 155. A shorter prefix does not buy that
   * one back: at 150 characters two DISTINCT handoffs already share a prefix
   * (successive checkpoints of one plan open identically), and attributing a
   * run to the wrong handoff is the worse error. A handoff run TWICE lists
   * both runs, which is the case the panel exists for.
   *
   * `printedAt` (when the route knows it) bounds the join in time: a run
   * cannot predate the fence it pastes, so an earlier same-opening prompt is
   * an earlier handoff's run, not this one's.
   *
   * Full scan of `message_text` (no kind index): 56 ms warm over 315k rows on
   * the live DB (2026-09-03), in parallel with `/api/session-prompts`' 21-169 ms
   * on the same page load, so it does not move first paint. An FTS-narrowed
   * variant measured 0.6 ms but adds a tokenizer contract to keep in step with
   * unicode61; not worth it until this is the slowest fetch on the page.
   */
  handoffRuns(sessionId: string, handoff: string, printedAt: string | null): HandoffRun[] {
    const prefix = handoff.trim().slice(0, HANDOFF_RUN_PREFIX_CHARS);
    if (!prefix) return [];
    return this.db
      .query(
        `SELECT session_id AS sessionId, timestamp AS at, host
           FROM message_text
          WHERE kind = 'user' AND session_id IS NOT NULL AND session_id != $self
            AND substr(ltrim(text), 1, length($prefix)) = $prefix
            AND ($after IS NULL OR timestamp > $after)
          ORDER BY timestamp ASC`,
      )
      .all({ $self: sessionId, $prefix: prefix, $after: printedAt }) as HandoffRun[];
  }

  /**
   * Does `message_text_fts` hold a row for every `message_text` row?
   *
   * The precondition of every FTS narrowing in here. Counted off the index's own
   * `_docsize` shadow table, because `SELECT COUNT(*) FROM message_text_fts` on an
   * external-content table resolves through `content=message_text` and therefore
   * reports the content table's count whatever the index actually holds. Any
   * failure to read it answers "no" and the caller takes the slower, correct path.
   *
   * STILL NOT MEMOIZED, and PR 2 re-measured rather than assumed it. The plan
   * called for a memo once this landed on the ingest tick (once a minute, for
   * the life of the process) — but the pair costs 85 ms COLD and ~8 ms WARM on
   * the production database, because `COUNT(*) FROM message_text` runs off a
   * covering index and a tick that fires every minute never lets those pages go
   * cold. A latch would buy 8 ms a minute and cost the one property this check
   * exists for: the test that drops the mirroring trigger and writes an
   * unindexed row is exactly the pre-backfill state a latched YES would keep
   * answering through. The backfill is the event that invalidates the memo, in a
   * process that runs for weeks.
   */
  private ftsIndexesEveryTextRow(): boolean {
    try {
      const indexed = this.db.query("SELECT COUNT(*) AS c FROM message_text_fts_docsize").get() as {
        c: number;
      };
      const stored = this.db.query("SELECT COUNT(*) AS c FROM message_text").get() as { c: number };
      return indexed.c >= stored.c;
    } catch {
      return false;
    }
  }

  /**
   * Which of these sessions ever dispatched an IMPLEMENTATION-CLASS subagent —
   * the live strip's rule-2 gate (`PLAN_IMPLEMENTER_AGENT_TYPES`).
   *
   * SESSION-LIFETIME, deliberately: it asks whether the session has EVER launched
   * one, with no time window at all. The alternative on the table was
   * `/api/live`'s own `agents` array, which is the same join with a 90-second
   * recency filter on it — and that would make the strip appear and vanish
   * through one campaign, since a fan-out that has returned leaves no live agent
   * behind while the orchestrator writes the PR body. The caller latches the
   * answer per session on top of this (see `LivePlanIndex`), so a campaign's
   * strip is stable for as long as the session is.
   *
   * Same type resolution as `planDispatches` and `campaignUsage` —
   * `COALESCE(agent_types.agent_type, AGENT_LINK_LATEST.agent_type)` — because
   * 1,629 `agent_types` rows have no typed link row and a bare link join reads
   * those dispatches as untyped.
   */
  /* CLAUDE-ONLY, fixed: "did this session dispatch an implementer" is a
   * question about Claude Code subagent types. */
  sessionsWithImplementerDispatch(sessionIds: string[]): Set<string> {
    const out = new Set<string>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    const types = PLAN_IMPLEMENTER_AGENT_TYPES.map(() => "?").join(", ");
    for (const r of this.db
      .query(
        `SELECT DISTINCT m.session_id AS s
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
          WHERE m.provider = 'claude' AND m.agent_id IS NOT NULL
            AND m.session_id IN (${holes})
            AND COALESCE(t.agent_type, l.agent_type) IN (${types})`,
      )
      .all(...([...sessionIds, ...PLAN_IMPLEMENTER_AGENT_TYPES] as never[])) as { s: string }[]) {
      out.add(r.s);
    }
    return out;
  }

  /**
   * Per-session span and spend for the plan join's legs.
   *
   * Grouped by `(session, host, project, model)` and folded in JS because cost is
   * per-model: the same fold `campaignUsage` does, minus the census. The project
   * a session is displayed under is `dominantProject`'s rule (most money spent),
   * so a `cd` mid-session cannot make a leg claim a different project than the
   * session drill-down shows.
   */
  /* CLAUDE-ONLY, fixed: a plan leg is a Claude Code session's span and spend,
   * attributed from transcript path evidence this store only has for Claude. */
  planSessionAggregates(sessionIds: string[]): Map<string, PlanSessionAggregate> {
    const out = new Map<string, PlanSessionAggregate>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT session_id AS sessionId, host, project, model,
                MIN(timestamp) AS startedAt, MAX(timestamp) AS endedAt,
                ${TOKEN_SUM_SQL}
           FROM messages
          WHERE provider = 'claude' AND session_id IN (${holes})
          GROUP BY sessionId, host, project, model`,
      )
      .all(...(sessionIds as never[])) as (Omit<GroupRow, "k"> & {
      sessionId: string;
      host: string;
      project: string;
      startedAt: string;
      endedAt: string;
    })[];

    // Span and spend fold row by row; project and host are DOMINANCE questions
    // over the whole session and are answered once, below, from the grouped rows —
    // so they are not seeded here. (They were, from whichever row arrived first,
    // and the second loop then overwrote both unconditionally: two values that
    // could never be read, which is one place for a future edit to disagree with
    // itself.)
    const spans = new Map<
      string,
      { startedAt: string; endedAt: string; costUSD: number; totalTokens: number }
    >();
    const byProject = new Map<string, typeof rows>();
    for (const r of rows) {
      const acc = spans.get(r.sessionId);
      const cost = costForTokens(r.model, r);
      const tokens = r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      if (!acc) {
        spans.set(r.sessionId, {
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          costUSD: cost,
          totalTokens: tokens,
        });
      } else {
        acc.costUSD += cost;
        acc.totalTokens += tokens;
        if (r.startedAt < acc.startedAt) acc.startedAt = r.startedAt;
        if (r.endedAt > acc.endedAt) acc.endedAt = r.endedAt;
      }
      const list = byProject.get(r.sessionId) ?? [];
      list.push(r);
      byProject.set(r.sessionId, list);
    }
    for (const [sessionId, list] of byProject) {
      // The host a session is attributed to is where it spent the most, by the
      // same argument `dominantProject` makes — a session whose rows arrived from
      // two machines (an rsync of a copied tree) still belongs to one row on the
      // page. Sorted first, so an exact cost tie resolves by name and not by
      // insertion order.
      const byHost = new Map<string, number>();
      for (const r of list) byHost.set(r.host, (byHost.get(r.host) ?? 0) + costForTokens(r.model, r));
      let bestHost = list[0]!.host;
      let bestCost = -Infinity;
      for (const [host, cost] of [...byHost].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (cost > bestCost) {
          bestHost = host;
          bestCost = cost;
        }
      }
      out.set(sessionId, {
        sessionId,
        project: dominantProject(list),
        host: bestHost,
        ...spans.get(sessionId)!,
      });
    }
    return out;
  }

  /**
   * The RAW prompt titles of a set of sessions — the plan join's title signal.
   * Never a `/rename` name: a reader-facing name goes through
   * `sessionDisplayNames`. A session with no title is absent.
   */
  sessionPromptTitles(sessionIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    for (const r of this.db
      .query(
        `SELECT session_id AS s, title FROM session_meta
          WHERE session_id IN (${holes}) AND title IS NOT NULL`,
      )
      .all(...(sessionIds as never[])) as { s: string; title: string }[]) {
      out.set(r.s, r.title);
    }
    return out;
  }

  /**
   * What a reader sees each session called — `pickDisplayName` over the row. A
   * session with neither a title nor a name is absent.
   */
  sessionDisplayNames(
    sessionIds: readonly string[],
    isFolderName?: FolderNameTest,
  ): Map<string, string> {
    const out = new Map<string, string>();
    for (const [s, n] of this.sessionNames(sessionIds, isFolderName)) {
      if (n.name !== null) out.set(s, n.name);
    }
    return out;
  }

  /**
   * Each session's display name, whether that is its `/rename` name
   * (`renamed`), and its raw prompt title. A session with no `session_meta` row
   * is absent. The RULE is single (`pickDisplayName`); the reads are three —
   * this one, `sessionDetail`'s and `sessions()`'s, which apply it over their
   * own SQL.
   *
   * The folder set is read once per call, not per row (`folderNameTest`).
   */
  sessionNames(
    sessionIds: readonly string[],
    isFolderName: FolderNameTest = this.folderNameTest(),
  ): Map<string, SessionNames> {
    const out = new Map<string, SessionNames>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    for (const r of this.db
      .query(
        `SELECT session_id AS s, title, custom_title AS c FROM session_meta
          WHERE session_id IN (${holes})`,
      )
      .all(...(sessionIds as never[])) as { s: string; title: string | null; c: string | null }[]) {
      out.set(r.s, { ...pickDisplayName(r.c, r.title, isFolderName), promptTitle: r.title });
    }
    return out;
  }

  /**
   * The folder-name predicate over what this store knows NOW: one read of the
   * folder set (`knownFolderNames`), then pure. Take it once per batch.
   */
  folderNameTest(): FolderNameTest {
    const names = this.knownFolderNames();
    return (name) => names.has(name.trim().toLowerCase());
  }

  /**
   * Build the folder set now and say what it cost. `serve` calls this before
   * its first tick, so neither that tick nor the first request pays the cold
   * scan (`knownFolderNames`).
   */
  warmFolderNames(): { names: number; ms: number } {
    const t0 = performance.now();
    const names = this.knownFolderNames().size;
    return { names, ms: performance.now() - t0 };
  }

  /**
   * Folder-name keys (`folderKey`) of every `messages.project` and every
   * configured repo.
   *
   * The FIRST call scans `messages` whole, as no index leads with `project`:
   * 0.8-1.1 s on the 641k-row 2026-10-18 snapshot (laptop), 0.35-1.9 s on the
   * mini. An index cuts it to ~25 ms but costs a migration of the production
   * table and an index write per ingested row, so `serve` warms the set once at
   * boot instead (`warmFolderNames`). Later calls read `MAX(rowid)` and only the
   * rows past the last one seen.
   *
   * THE GAP: an `UPDATE` of `messages.project` keeps the rowid, so a project
   * re-keyed in place is missed until the process restarts. The set only grows,
   * so a name it holds is never lost.
   */
  private knownFolderNames(): Set<string> {
    let cache = this.folderNameCache;
    if (!cache) {
      cache = this.folderNameCache = { names: new Set(), maxRowid: 0 };
      for (const p of this.folderNameSeeds ?? []) cache.names.add(folderKey(p));
    }
    const top =
      (this.db.query("SELECT MAX(rowid) AS r FROM messages").get() as { r: number | null } | null)
        ?.r ?? 0;
    if (top > cache.maxRowid) {
      for (const r of this.db
        .query("SELECT DISTINCT project FROM messages WHERE rowid > ? AND rowid <= ?")
        .all(cache.maxRowid, top) as { project: string }[]) {
        cache.names.add(folderKey(r.project));
      }
      cache.maxRowid = top;
    }
    return cache.names;
  }

  /**
   * The dispatch census AND its description labels for a set of sessions — where
   * the plan join reads `round` and `step` from.
   *
   * NOT a bare `messages ⋈ agent_links`. The type is
   * `COALESCE(agent_types.agent_type, l.agent_type)` over the per-`agent_id`
   * deduped `AGENT_LINK_LATEST` view, because 1,629 `agent_types` rows have no
   * typed link row and a bare link join would report those dispatches as
   * untyped. Same resolution as `campaignUsage`/`agentTypeTotals`, deliberately.
   *
   * One row per `(session, agent_id)`: the description is a property of the
   * DISPATCH, and `at` is the dispatched agent's first message, which is the only
   * launch time the schema carries.
   *
   * The type is spelled `COALESCE(t.agent_type, l.agent_type)` — the same three
   * tokens `campaignUsage` (`:3104`) and the dispatch census (`:3145`) use. Both
   * sides are functionally dependent on the group key (one `agent_types` row and
   * one `AGENT_LINK_LATEST` row per `agent_id`), so wrapping each in `MAX()` was
   * only noise that made a shared vocabulary look like a fourth one.
   *
   * The DESCRIPTION falls back over ALL of an agent's link rows, not just the
   * latest. `AGENT_LINK_LATEST` is the newest row carrying any of type/skill/
   * description, so a later type-only row hides an earlier row's label — and the
   * label is the entire reason this query exists. No corpus row is in that state
   * today; the fallback makes it structural instead of lucky.
   *
   * That fallback is the GREATEST ROWID with a description, not `MAX(description)`.
   * SQLite's `MAX` over TEXT is lexicographic, so it answered "Round 2 fix wave"
   * over a later "Implement PR 2 uniform row" on `R` > `I` — a label is a property
   * of a dispatch in time, and the newest one carrying it is the answer.
   *
   * `ORDER BY at, m.agent_id` — `at` alone leaves a fan-out launched inside one
   * millisecond in whatever order SQLite chose.
   */
  /* CLAUDE-ONLY, fixed — same reason as `campaignUsage`: a dispatch census is
   * `agent_links`/`agent_types`, which only the Claude ingest writes. */
  planDispatches(sessionIds: string[]): PlanDispatchRow[] {
    if (!sessionIds.length) return [];
    const holes = sessionIds.map(() => "?").join(", ");
    return this.db
      .query(
        `SELECT m.session_id AS sessionId,
                COALESCE(t.agent_type, l.agent_type) AS agentType,
                COALESCE(MAX(l.description),
                         (SELECT al.description FROM agent_links al
                           WHERE al.agent_id = m.agent_id AND al.description IS NOT NULL
                           ORDER BY al.rowid DESC LIMIT 1)) AS description,
                MIN(m.timestamp) AS at
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
          WHERE m.provider = 'claude' AND m.agent_id IS NOT NULL
            AND m.session_id IN (${holes})
          GROUP BY m.session_id, m.agent_id
          ORDER BY at, m.agent_id`,
      )
      .all(...(sessionIds as never[])) as PlanDispatchRow[];
  }

  /**
   * `planDispatches` PLUS THE MONEY — the plan ROLLUP's single dispatch read.
   *
   * ONE QUERY SERVING TWO CONSUMERS. The rollup asks the same question twice: it
   * needs the label, the type and the launch time for the round reading, and it
   * needs what each dispatch cost for the build-vs-rework split (`src/rework.ts`).
   * Those are the same rows with one more aggregate on them, and asking for them
   * separately means a SECOND full scan of `messages ⋈ agent_links` over the
   * whole attributed session set. MEASURED 2026-08-17 — one process, one
   * database, 297 attributed sessions, both queries returning 2,908 rows, 11
   * alternating pairs so neither arm keeps a page cache the other warmed:
   * `planDispatches` median **92.2 ms** (91-95), this query median **110.9 ms**
   * (110-115), median of the paired differences **+18.5 ms**. So the money costs
   * ~18 ms on top of a scan that has to happen anyway, where a second query of
   * the same shape would have cost another ~92. `src/planrollup.ts` carries the
   * whole-rollup half of the same measurement.
   *
   * WHY IT IS NOT `planDispatches` ITSELF. That method keeps its shape and its
   * name because the LIVE path calls it per session per request
   * (`src/planlive.ts`, counted in `test/planlive.test.ts`), where the money is
   * dead weight: the strip reads labels only. "One query serving both consumers"
   * is a statement about the rollup, not about every caller.
   *
   * COLLAPSED TO ONE ROW PER `(session, agent_id)` BEFORE IT RETURNS, and that
   * is the whole reason there is JS below a SQL string. Pricing is per MODEL, so
   * the money forces `m.model` into the `GROUP BY`, and a dispatch that ran on
   * two models then comes back twice — which the round reading would count twice
   * (`PlanLeg.dispatches`, and through it `legRole`'s thresholds). MEASURED
   * 2026-08-17: 2,919 rows out of SQL against 2,908 distinct pairs — 11
   * dispatches, EACH on exactly two models (the models-per-dispatch histogram is
   * `{2: 11}`, which is what makes the row count and the pair count differ by the
   * dispatch count rather than by some multiple of it). The key is the PAIR and
   * not the agent alone: an `agent_id` is unique per dispatch in practice but not
   * by schema, and folding two sessions' rows together on a collision would move
   * a dispatch between legs. No ATTRIBUTED `agent_id` spans two sessions today
   * (0 of 2,908; corpus-wide it is 4 of 9,179), so the pair key is a correctness
   * choice with no measured effect on this page — which is the point at which to
   * make it, not after one appears.
   *
   * `at` IS THE MIN ACROSS THE COLLAPSED ROWS, and both halves of that are load-
   * bearing: `MIN(m.timestamp)` inside each per-model group, and a second `MIN`
   * in the JS below across the groups — the per-model rows arrive in
   * `(session, agent, model)` order, so the group holding the earliest message is
   * not in general the first one seen. The sort then follows `planDispatches`'s
   * `ORDER BY at, m.agent_id`, including its `agent_id` tiebreak
   * (`test/store.test.ts` pins the equality over a fixture where dropping either
   * rule reorders the array), plus a `session_id` tiebreak the per-session memo
   * needs for a total order. That last key makes the order inexact against
   * `planDispatches` where one `agent_id` sits in two sessions at the same `at`,
   * which SQLite decides there (0 such ties in production, 2026-11-24).
   *
   * The type and description resolutions are `planDispatches`'s, token for
   * token — that method's header carries the reasoning for both, and this one
   * must not grow a second answer to the same question. Priced with
   * `costForTokens` per (dispatch, model) row, exactly as `campaignUsage` prices
   * its census.
   */
  /* CLAUDE-ONLY, fixed — `planDispatches`'s ruling, for the same rows. */
  planDispatchSpend(sessionIds: string[]): PlanDispatchSpendRow[] {
    if (!sessionIds.length) return [];
    const holes = sessionIds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT m.session_id AS sessionId, m.agent_id AS agentId, m.model AS model,
                COALESCE(t.agent_type, l.agent_type) AS agentType,
                COALESCE(MAX(l.description),
                         (SELECT al.description FROM agent_links al
                           WHERE al.agent_id = m.agent_id AND al.description IS NOT NULL
                           ORDER BY al.rowid DESC LIMIT 1)) AS description,
                MIN(m.timestamp) AS at,
                ${TOKEN_SUM_SQL_M}
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
          WHERE m.provider = 'claude' AND m.agent_id IS NOT NULL
            AND m.session_id IN (${holes})
          GROUP BY m.session_id, m.agent_id, m.model`,
      )
      .all(...(sessionIds as never[])) as (Omit<GroupRow, "k"> & {
      sessionId: string;
      agentId: string;
      agentType: string | null;
      description: string | null;
      at: string;
    })[];
    const byDispatch = new Map<string, PlanDispatchSpendRow>();
    for (const r of rows) {
      const key = `${r.sessionId}${KEY_SEP}${r.agentId}`;
      const costUSD = costForTokens(r.model, r);
      const prev = byDispatch.get(key);
      if (!prev) {
        byDispatch.set(key, {
          sessionId: r.sessionId,
          agentId: r.agentId,
          agentType: r.agentType,
          description: r.description,
          at: r.at,
          costUSD,
        });
        continue;
      }
      prev.costUSD += costUSD;
      if (r.at < prev.at) prev.at = r.at;
      // Both are functionally dependent on `agent_id` — one `agent_types` row
      // and one `AGENT_LINK_LATEST` row per agent — so these only ever fill a
      // null with a null. Kept so the collapse cannot depend on which model's
      // row SQLite happened to return first.
      prev.agentType ??= r.agentType;
      prev.description ??= r.description;
    }
    return [...byDispatch.values()].sort(compareDispatchSpend);
  }

  /**
   * `(session, agent_id)` pairs for the Claude rows of a set of sessions — the
   * per-session memo's reverse index, so a changed `agent_links`/`agent_types`
   * row can be traced to the sessions whose joins read it. An agent's rows live
   * under its PARENT's `session_id`, and `agent_id` has no index (a corpus-wide
   * lookup by it measured 175-200 ms), so the memo asks by session instead,
   * once per session it fills.
   */
  sessionAgentIds(sessionIds: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    for (const r of this.db
      .query(
        `SELECT DISTINCT session_id AS s, agent_id AS a FROM messages
          WHERE provider = 'claude' AND agent_id IS NOT NULL
            AND session_id IN (${holes})`,
      )
      .all(...(sessionIds as never[])) as { s: string; a: string }[]) {
      const list = out.get(r.s) ?? [];
      list.push(r.a);
      out.set(r.s, list);
    }
    return out;
  }

  /**
   * Subscribe a dirty sink (see `SessionDirtSink`). From now on every changing
   * `upsert`/`upsertLink`/`upsertAgentType` on THIS connection marks it; writes
   * by other connections are invisible here and are what `dataVersion()` is for.
   * `unsubscribe` removes the sink; nothing drains a sink but its subscriber,
   * so a memo that is replaced or dropped must call it.
   */
  subscribeSessionDirt(): { sink: SessionDirtSink; unsubscribe: () => void } {
    const sink: SessionDirtSink = { sessions: new Set(), agents: new Set() };
    (this.sessionDirtSinks ??= []).push(sink);
    this.dirtPreReads = this.dirtStmts ??= {
      session: this.own(
        this.db.prepare("SELECT session_id AS s FROM messages WHERE message_id = ? AND request_id = ?"),
      ),
      link: this.own(this.db.prepare("SELECT agent_id AS a FROM agent_links WHERE tool_use_id = ?")),
    };
    const unsubscribe = () => {
      const sinks = this.sessionDirtSinks;
      const at = sinks ? sinks.indexOf(sink) : -1;
      if (at < 0) return;
      sinks!.splice(at, 1);
      if (!sinks!.length) this.dirtPreReads = undefined;
    };
    return { sink, unsubscribe };
  }

  /**
   * `PRAGMA data_version`: moves when ANOTHER connection commits, never for this
   * one's writes (see `takeMessagesWriteMark`).
   */
  dataVersion(): number {
    const dv = this.db.query("PRAGMA data_version").get() as { data_version: number } | null;
    return dv?.data_version ?? 0;
  }

  private markDirtySession(sessionId: string | null | undefined): void {
    if (!sessionId || !this.sessionDirtSinks) return;
    for (const s of this.sessionDirtSinks) s.sessions.add(sessionId);
  }

  private markDirtyAgent(agentId: string | null | undefined): void {
    if (!agentId || !this.sessionDirtSinks) return;
    for (const s of this.sessionDirtSinks) s.agents.add(agentId);
  }

  /**
   * Reviewer VERDICT times per session — the plan join's round-clustering source.
   *
   * The fallback, not the rule: an explicit `round n` label always wins, and this
   * only speaks for merges whose reviewers were dispatched unlabelled. Read from
   * `review_run` (a verdict landed), never from the launches, so a reviewer that
   * crashed does not manufacture a round.
   */
  planVerdictTimes(sessionIds: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(", ");
    for (const r of this.db
      .query(
        `SELECT session_id AS s, timestamp FROM review_run
          WHERE session_id IN (${holes}) ORDER BY timestamp`,
      )
      .all(...(sessionIds as never[])) as { s: string; timestamp: string }[]) {
      const list = out.get(r.s) ?? [];
      list.push(r.timestamp);
      out.set(r.s, list);
    }
    return out;
  }

  /**
   * Record one merged PR's head branch (migration 18). A stored head is never
   * replaced — a PR's head never changes once it merged — but a stored no
   * is: a closed PR can be reopened and merged. True when the row is new or
   * replaced.
   */
  upsertPrHeadRef(h: PrHeadRef, recordedAt: string = new Date().toISOString()): boolean {
    return (
      this.db
        .query(
          `INSERT INTO pr_head_ref (slug, pr_number, head_ref, merged_at, state, recorded_at)
           VALUES (?, ?, ?, ?, 'MERGED', ?)
           ON CONFLICT (slug, pr_number) DO UPDATE SET
             head_ref = excluded.head_ref, merged_at = excluded.merged_at,
             state = 'MERGED', recorded_at = excluded.recorded_at
           WHERE pr_head_ref.state <> 'MERGED'`,
        )
        .run(h.repo, h.prNumber, h.headRef, h.mergedAt, recordedAt).changes > 0
    );
  }

  /**
   * Record GitHub's definitive no for a landed PR's head ask (`CLOSED`,
   * `NOT_FOUND`): the row that stops the `gh` path asking again.
   * Insert-if-absent, except over an `OPEN` row (round 15): a PR closed
   * unmerged loses the open head it had. True when the row is new or replaced.
   */
  upsertPrHeadMiss(
    m: { repo: string; prNumber: number; state: string },
    recordedAt: string = new Date().toISOString(),
  ): boolean {
    return (
      this.db
        .query(
          `INSERT INTO pr_head_ref (slug, pr_number, state, recorded_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (slug, pr_number) DO UPDATE SET
             head_ref = NULL, merged_at = NULL, state = excluded.state, recorded_at = excluded.recorded_at
           WHERE pr_head_ref.state = 'OPEN' AND excluded.state <> 'OPEN'`,
        )
        .run(m.repo, m.prNumber, m.state, recordedAt).changes > 0
    );
  }

  /**
   * Record an OPEN PR's head (round 15): `merged_at` NULL, never over a
   * `MERGED` row. True when the row is new or changed. An unchanged OPEN
   * answer moves `recorded_at` only (fix round 1): the ledger reads it as
   * when the head was last seen open (`PIPELINE_OPEN_HEAD_MAX_AGE_DAYS`).
   */
  upsertPrHeadOpen(
    h: { repo: string; prNumber: number; headRef: string },
    recordedAt: string = new Date().toISOString(),
  ): boolean {
    const changed =
      this.db
        .query(
          `INSERT INTO pr_head_ref (slug, pr_number, head_ref, merged_at, state, recorded_at)
           VALUES (?, ?, ?, NULL, 'OPEN', ?)
           ON CONFLICT (slug, pr_number) DO UPDATE SET
             head_ref = excluded.head_ref, merged_at = NULL, state = 'OPEN', recorded_at = excluded.recorded_at
           WHERE pr_head_ref.state <> 'MERGED'
             AND (pr_head_ref.state <> 'OPEN' OR pr_head_ref.head_ref IS NOT excluded.head_ref)`,
        )
        .run(h.repo, h.prNumber, h.headRef, recordedAt).changes > 0;
    if (!changed) {
      this.db
        .query(
          `UPDATE pr_head_ref SET recorded_at = ?
            WHERE slug = ? AND pr_number = ? AND state = 'OPEN' AND head_ref = ?`,
        )
        .run(recordedAt, h.repo, h.prNumber, h.headRef);
    }
    return changed;
  }

  /**
   * Whether `pr_head_ref` exists, asked once per store. A read-only open runs
   * no migrations, so a pre-18 backup has no table: it reads as no heads.
   */
  private prHeadRefTable?: boolean;
  private hasPrHeadRefTable(): boolean {
    this.prHeadRefTable ??= !!this.db
      .query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pr_head_ref'`)
      .get();
    return this.prHeadRefTable;
  }

  /**
   * `heads` plus every name a stored `branch-rename` (`<old>:<new>`, v41)
   * turned into one of them, through a chain of at most
   * `BRANCH_RENAME_MAX_HOPS`: the branch reaches load a launch reviewed under
   * an old name. Only renames that ran (`renameRan`, fix round 1 F1), any
   * session's and any repo's: which one counts (the launch's own, in the
   * target's repo, at or after it) is the ledger's call (`renamedBranches`).
   */
  private renamedInto(heads: string[]): string[] {
    const out = new Set(heads);
    let frontier = heads;
    for (let hop = 0; hop < BRANCH_RENAME_MAX_HOPS && frontier.length; hop++) {
      // `<old>:<new>` or `<old>:<new> <repo key>` (fix round 1 F2): `<new>`
      // ends at the first space, since a ref name holds no space or `:`.
      const rows = this.db
        .query(
          `SELECT DISTINCT substr(p.repo, 1, instr(p.repo, ':') - 1) AS old FROM pipeline_event p
            WHERE p.kind = 'branch-rename' AND instr(p.repo, ':') > 1 AND ${renameRan("p")}
              AND (CASE WHEN instr(p.repo, ' ') > 0
                        THEN substr(p.repo, instr(p.repo, ':') + 1, instr(p.repo, ' ') - instr(p.repo, ':') - 1)
                        ELSE substr(p.repo, instr(p.repo, ':') + 1) END)
                  IN (${frontier.map(() => "?").join(", ")})`,
        )
        .all(...(frontier as never[])) as { old: string }[];
      frontier = rows.map((r) => r.old).filter((o) => !out.has(o));
      for (const o of frontier) out.add(o);
    }
    return [...out];
  }

  /**
   * Every stored head (`pr_head_ref`: `MERGED` rows, and `OPEN` rows with a
   * head, `mergedAt` null), slugs as GitHub spells them.
   */
  storedHeadRefs(): PrHeadRef[] {
    if (!this.hasPrHeadRefTable()) return [];
    const rows = this.db
      .query(
        `SELECT slug AS repo, pr_number AS prNumber, head_ref AS headRef,
                CASE WHEN state = 'OPEN' THEN NULL ELSE merged_at END AS mergedAt,
                CASE WHEN state = 'OPEN' THEN recorded_at END AS seenAt
           FROM pr_head_ref
          WHERE state = 'MERGED' OR (state = 'OPEN' AND head_ref IS NOT NULL)
          ORDER BY slug, pr_number`,
      )
      .all() as (Omit<PrHeadRef, "seenAt"> & { seenAt: string | null })[];
    // An open head carries when it was last seen open (fix round 1).
    return rows.map(({ seenAt, ...h }) => (seenAt === null ? h : { ...h, seenAt }));
  }

  /**
   * Every stored `OPEN` row, least recently seen first (fix round 1): the
   * head half re-asks these whether or not the PR is still in its 90-day
   * lists, so a PR closed or gone since leaves no live open head behind.
   */
  openHeadAsks(): { repo: string; prNumber: number }[] {
    if (!this.hasPrHeadRefTable()) return [];
    return this.db
      .query(
        `SELECT slug AS repo, pr_number AS prNumber FROM pr_head_ref
          WHERE state = 'OPEN' ORDER BY recorded_at, slug, pr_number`,
      )
      .all() as { repo: string; prNumber: number }[];
  }

  /**
   * Every PR GitHub answered a head ask for, head or definitive no: never
   * asked again. An `OPEN` row an earlier build wrote is not an answer.
   */
  answeredHeadAsks(): { repo: string; prNumber: number }[] {
    if (!this.hasPrHeadRefTable()) return [];
    return this.db
      .query(`SELECT slug AS repo, pr_number AS prNumber FROM pr_head_ref WHERE state <> 'OPEN' ORDER BY slug, pr_number`)
      .all() as { repo: string; prNumber: number }[];
  }

  /**
   * Record a git-log confirmation; true when the row is new or changed. ON
   * CONFLICT DO UPDATE only on a changed sha or subject — see the statement.
   */
  upsertMergeConfirm(c: LedgerConfirm): boolean {
    return this.upsertMergeConfirmStmt.run({
      $project: this.confirmProject(c),
      $pr_number: c.prNumber,
      $sha: c.sha,
      $subject: c.subject,
      $confirmed_at: c.confirmedAt,
      $source: c.source ?? null,
      $merged_at: c.mergedAt ?? null,
      $merged_at_approx: c.mergedAt ? (c.mergedAtApprox ? 1 : 0) : null,
    }).changes > 0;
  }

  /**
   * The key a confirmation is stored under. In a checkout that moved
   * (`formerRepos`) one `git log` holds both repos' commits, and one row per
   * (checkout, number) let the new repo's #13 overwrite the old one's: a commit
   * from before the move is filed under the former slug. A row stored there
   * before the move was configured goes with it, first. One that holds THIS new
   * commit under an old time is the overwritten kind and is dropped.
   */
  private confirmProject(c: LedgerConfirm): string {
    const former = this.formerRepos?.[c.project];
    if (!former || !c.mergedAt) return c.project;
    const old = Date.parse(c.mergedAt) < Date.parse(former.until);
    const args = [c.project, c.prNumber, former.until] as const;
    const stored = "project = ?1 AND pr_number = ?2 AND julianday(merged_at) < julianday(?3)";
    this.db.query(`UPDATE OR IGNORE merge_confirm SET project = ?4 WHERE ${stored} AND sha IS NOT ?5`)
      .run(...args, former.slug, old ? null : c.sha);
    this.db.query(`DELETE FROM merge_confirm WHERE ${stored}`).run(...args);
    return old ? former.slug : c.project;
  }

  /** GitHub's `mergedAt` onto a stored confirmation of that sha (round-20 P4). */
  setMergedAt(d: { project: string; prNumber: number; sha: string; mergedAt: string }): boolean {
    return this.setMergedAtStmt.run({
      $project: d.project,
      $pr_number: d.prNumber,
      $sha: d.sha,
      $merged_at: d.mergedAt,
    }).changes > 0;
  }

  /**
   * The confirmations confirmed since `sinceIso` whose `merged_at` is missing
   * or a committer date, of a PR number some session merged (round-20 P4):
   * what the refresh's dating half asks `gh` about, newest first, one page of
   * `limit`. `after` is the last row of the previous page (keyset, so a row
   * dated in between never shifts the next page): the dating half's holds
   * and skips live in memory, so it pages past them rather than let 200
   * newer held rows starve an older one (fix round 1 batch 3). `IN`, not a
   * correlated `EXISTS` over the view: same rows, one view scan per page
   * instead of one per row (3.2 s to 13 ms on 2,058 undated rows). The
   * stored history is the backfill's.
   */
  /**
   * Every `merge_confirm` project, the dating half's sibling-fold set
   * (`RefreshOptions.confirmProjects`, fix round 2 batch 1) — the set
   * `backfill-merged-at.ts` reads.
   */
  mergeConfirmProjects(): string[] {
    return (this.db.query("SELECT DISTINCT project AS p FROM merge_confirm").all() as { p: string }[]).map((r) => r.p);
  }

  undatedMergeConfirms(
    sinceIso: string,
    limit = 200,
    after?: { confirmedAt?: string; project: string; prNumber: number },
  ): { project: string; prNumber: number; sha: string; approxAt: string | null; confirmedAt: string }[] {
    return this.db
      .query(
        `SELECT c.project, c.pr_number AS prNumber, c.sha,
                CASE WHEN c.merged_at_approx = 1 THEN c.merged_at END AS approxAt,
                c.confirmed_at AS confirmedAt FROM merge_confirm c
          WHERE (c.merged_at IS NULL OR c.merged_at_approx = 1) AND c.confirmed_at >= ?1
            AND c.pr_number IN (SELECT e.pr_number FROM pipeline_merge_event e)
            AND (?3 IS NULL OR c.confirmed_at < ?3
                 OR (c.confirmed_at = ?3 AND (c.project > ?4 OR (c.project = ?4 AND c.pr_number > ?5))))
          ORDER BY c.confirmed_at DESC, c.project, c.pr_number LIMIT ?2`,
      )
      .all(sinceIso, limit, after?.confirmedAt ?? null, after?.project ?? null, after?.prNumber ?? null) as {
      project: string;
      prNumber: number;
      sha: string;
      approxAt: string | null;
      confirmedAt: string;
    }[];
  }


  /**
   * Per-`(project, model, host)` cumulative rollup for the Prometheus exporter.
   * Grouping by model is required so cost can be folded
   * (per-model rates + cache multipliers aren't expressible in SQL); `host` is
   * carried so a single exporter on the mini covers every synced machine. The
   * summed token/cost series equal `grandTotals()` — the invariant Grafana and
   * `:8787` share (tokens exactly; cost within float tolerance).
   *
   * Cost is folded from the live pricing table on each call, so — like the row
   * reattribution in the upsert (see the class header) — a cost series
   * is "monotonic in practice", not strictly: a pricing correction re-prices
   * history. The exporter's `price_rev` label (`PRICE_REV`, src/metrics.ts)
   * starts a new series when PRICE_REV is bumped by hand for that change;
   * nothing bumps it automatically.
   */
  metricsRows(): MetricsRow[] {
    // CLAUDE-ONLY, FIXED — no provider parameter, and that asymmetry with
    // `grandTotals` is the point. These rows become Prometheus CUMULATIVE
    // counters, which a database restore cannot roll back: a scrape that once
    // published a foreign provider's tokens has moved the counter forever, and
    // the correction reads as a counter reset in every panel and alert built on
    // it. A parameter would put that one-way door behind a caller's argument.
    const rows = this.db
      .query(
        `SELECT project, model, host,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE corpus = 'claude' GROUP BY project, model, host`,
      )
      .all() as (Omit<GroupRow, "k"> & { project: string; host: string })[];
    return rows.map((r) => ({
      project: r.project,
      model: r.model,
      host: r.host,
      input: r.input,
      output: r.output,
      cacheRead: r.cacheRead,
      cacheWrite5m: r.cacheWrite5m,
      cacheWrite1h: r.cacheWrite1h,
      costUSD: costForTokens(r.model, r),
    }));
  }

  /**
   * Newest ingested message timestamp per host — the end-to-end freshness
   * number behind `claudeusage_last_message_timestamp_seconds` (see
   * `OpsMetricsInput`). ISO strings straight out of the column, as stored;
   * converting to epoch seconds (and dropping anything unparseable, which would
   * otherwise emit a NaN sample and break the whole scrape) is the exporter's
   * job in `/metrics`.
   */
  lastMessageByHost(): Array<{ host: string; iso: string }> {
    // Answered off `idx_messages_host_timestamp`, which carries `corpus` as a
    // third column PRECISELY so the predicate below keeps this a COVERING scan —
    // see `HOT_INDEXES_SQL` for the measurement (82-96 ms uncovered, 25 ms
    // covered) and the /metrics TTL it retired.
    //
    // CLAUDE-ONLY, FIXED. This is THE end-to-end freshness gauge alerts are
    // written against, and freshness means "the Claude transcript push is
    // working". opencode is ingested locally on one host from a SQLite file it
    // owns, so an opencode row proves nothing about that push — opening this
    // would let local opencode activity hold the gauge green through a
    // completely broken cross-machine sync, which is the single failure this
    // number exists to make loud. Its companion
    // `claudeusage_remote_transport_timestamp_seconds` is held apart for the
    // same reason.
    return this.db
      .query(LAST_MESSAGE_BY_HOST_SQL)
      .all() as Array<{ host: string; iso: string }>;
  }

  // --- Web dashboard query helpers ------------------------------------------

  /*
   * THE SESSION-ROUTE RULE, stated once for the whole family below rather than
   * re-argued at each of its fourteen members.
   *
   * A method that answers "DOES THIS SESSION EXIST / WHAT IS IT" is
   * PROVIDER-BLIND. Default-deny is wrong here and would be wrong LOUDLY: the
   * session drill-down resolves a session id to a page, and stamping these would
   * 404 it for every foreign session — a whole provider's history unreachable
   * from a UI that lists it. WHICH endpoint dies depends on WHICH method is
   * stamped, and the two are different sets (counted in `routes.ts`):
   * `sessionDetail` and `sessionTimeline` are what `/api/session` and
   * `/api/session-timeline` — the drill-down's two PRIMARY endpoints — return a
   * 404 on; `sessionTranscriptFiles`' membership probe is what six OTHER routes
   * 404 on (`/api/session-prompts`, `/api/session-handoff`, `/api/session-tools`,
   * `/api/session-extras`, `/api/session-agent`, `/api/session-agent-step` — see
   * that method).
   * Blind: `sessionTranscriptFiles`' probe, `sessionDetail`, `sessionTimeline`'s
   * spans, `sessionMessageRows`, `sessionActivitySpans`, `sessionOrigin`,
   * `sessionProject`, `sessions`, `sessionsWithUsage`, `liveSessionAgents`.
   * (the `session_meta` title readers and `sessionsLastProse` read `session_meta` and
   * `message_text`, not `messages`, so they are not sites of this audit at all —
   * they are already blind by construction.)
   *
   * A method that answers "WHERE ARE ITS BYTES ON DISK" is CLAUDE-ONLY. Every
   * `source_file` in this table is a Claude JSONL transcript path, and the
   * readers above them (`/api/session-prompts`, `/api/session-tools`, the agent
   * prose reader) parse Claude's line format. Handing them a foreign path is not
   * a coarser answer, it is a wrong one. Claude-only:
   * `sessionTranscriptFiles`' file list and `anySourceFile`,
   * `sessionTranscriptFilesByStart`, `sessionAgentSourceFile`,
   * `sessionAgentFiles`, `liveAgentFiles`, and `sessionTimeline`'s file columns.
   *
   * TWO METHODS ARE SPLITS, not stamps, because they answer both questions in
   * one call — see each for how the split is spelled.
   */

  /**
   * Fold per-model token sums matching a WHERE clause into one Totals. The base
   * primitive behind the summary/date-filtered figures — grouping by model is
   * required because cost is per-model (plus cache multipliers), not expressible
   * in plain SQL. `where`/`params` are trusted, internal-only fragments.
   */
  private totalsWhere(
    where = "",
    params: unknown[] = [],
    provider: string = DEFAULT_PROVIDER,
    scope: "corpus" | "provider" = "corpus",
  ): Totals {
    // PROVIDER-PARAMETERISED (default Claude) — the other base primitive, behind
    // `totalsForDate`, `totalsSince`, `usageSince`, `usageBetween` and
    // `sessionUsageBetween`. Prepended, and its bind prepended with it, exactly
    // as `groupedTotals` does.
    const rows = this.db
      .query(
        `SELECT model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE ${scope} = ?${where ? ` AND (${where})` : ""}
         GROUP BY model`,
      )
      .all(...([provider, ...params] as never[])) as GroupRow[];
    const t = emptyTotals();
    for (const r of rows) addGroupRow(t, r);
    return t;
  }

  /**
   * Totals for a single local day (YYYY-MM-DD).
   * PROVIDER-PARAMETERISED (default Claude) — `/api/summary`'s `today` tile.
   */
  totalsForDate(date: string, provider: string = DEFAULT_PROVIDER): Totals {
    return this.totalsWhere("local_date = ?", [date], provider);
  }

  /**
   * Totals from `date` (inclusive) onward, by local day.
   * PROVIDER-PARAMETERISED (default Claude) — `/api/summary`'s week/month tiles.
   */
  totalsSince(date: string, provider: string = DEFAULT_PROVIDER): Totals {
    return this.totalsWhere("local_date >= ?", [date], provider);
  }

  /**
   * Totals for messages with `timestamp >= iso`, optionally restricted to models
   * matching a SQL LIKE pattern (e.g. "claude-fable%"). Filters on the full ISO
   * `timestamp` (not the `local_date` day bucket) so the window can start at an
   * arbitrary time of day — needed to align with a rolling rate-limit window.
   * The `timestamp` column is ISO8601 UTC, which sorts lexicographically.
   *
   * CLAUDE-ONLY BY DEFAULT, expressed as a trailing provider parameter so every
   * existing caller is Claude BY CONSTRUCTION. This is one of the NINE
   * load-bearing sites (the nine reads whose answer feeds a gauge, a projection
   * or a counter rather than a panel; `test/provider-scope.test.ts` groups them
   * under that heading): `limits.ts` feeds it straight into the weekly gauge, the
   * burn projection and the calibration floor, and a foreign row inside the
   * window makes all three quietly wrong rather than visibly broken.
   */
  usageSince(
    iso: string,
    modelLike?: string,
    provider: string = DEFAULT_PROVIDER,
  ): Totals {
    return modelLike
      ? this.totalsWhere("timestamp >= ? AND model LIKE ?", [iso, modelLike], provider)
      : this.totalsWhere("timestamp >= ?", [iso], provider);
  }

  /**
   * Like `usageSince`, but bounded on both ends: `[fromIso, toIso)`. Used for
   * PAST weekly windows (calibration history), where an open-ended query would
   * fold later weeks' spend in.
   *
   * CLAUDE-ONLY BY DEFAULT via the same trailing parameter — a load-bearing site
   * for the same reason `usageSince` is.
   */
  usageBetween(
    fromIso: string,
    toIso: string,
    modelLike?: string,
    provider: string = DEFAULT_PROVIDER,
  ): Totals {
    return modelLike
      ? this.totalsWhere(
          "timestamp >= ? AND timestamp < ? AND model LIKE ?",
          [fromIso, toIso, modelLike],
          provider,
        )
      : this.totalsWhere(
          "timestamp >= ? AND timestamp < ?",
          [fromIso, toIso],
          provider,
        );
  }

  /**
   * How many rows fall in `[fromIso, toIso)`. No token columns, no cost fold —
   * `EXPLAIN QUERY PLAN` confirms a COVERING INDEX search on
   * `idx_messages_timestamp`, so the table is never touched: measured warm on
   * the 332k-row corpus, a week (19k rows) costs **1-2 ms** and a month (54k)
   * **1-2 ms** here, against **~29 ms** for the same month through
   * `usageBetween`, which has to fetch five token columns per row to sum them.
   * That covering plan is NOT free any more — it survives only because
   * `provider` is the index's second column (`HOT_INDEXES_SQL`); without it the
   * same month costs 9-10 ms.
   *
   * Its caller is the `/api/limits` hourly cache (`limits.ts`), which uses it to
   * decide whether an OUT-OF-PROCESS writer changed a span it has already built
   * — the `sync` launchd job ingests into this same file every 600 s, and its
   * whole reason for existing is delivering the sleeping Mac Pro's rows an hour
   * or more after the fact, INSIDE hours the cache thinks are settled. Cheap
   * only relative to a rebuild, NOT free: at the 1-2 ms per span measured above,
   * checking both of that cache's spans is still real money on a 16 ms endpoint,
   * which is why it is asked only once `PRAGMA data_version` reports that some
   * other connection committed.
   *
   * NO `modelLike` PARAMETER, unlike its neighbours: the series this keys is
   * all-models (the per-model split is a fold of the same rows), so a filtered
   * count would answer a question no caller asks and would MISS a late row in a
   * model outside the filter — the exact staleness it exists to catch.
   */
  messageCountBetween(
    fromIso: string,
    toIso: string,
    provider: string = DEFAULT_PROVIDER,
  ): number {
    // It must match the SPANS it invalidates: each hourly-cache entry holds one
    // subscription's spend and passes its own `provider` here. An unscoped count
    // would drop and rebuild every frozen span whenever the opencode ingest
    // wrote a row, for a number that cannot be in them.
    //
    // NOTE how this composes with `takeMessagesWriteMark`: an out-of-process
    // opencode ingest still moves `PRAGMA data_version`, which is what gates
    // this call — and this then correctly answers "same count, nothing to do".
    const r = this.db
      .query(MESSAGE_COUNT_BETWEEN_SQL)
      .get(provider, fromIso, toIso) as { n: number } | null;
    return r?.n ?? 0;
  }

  /**
   * Which of the known providers this database actually holds rows for, in
   * `PROVIDERS` order — the fact behind the dashboard's decision whether to OFFER
   * the provider switch at all.
   *
   * A CORPUS FACT, NOT A PROVIDER-SCOPED ONE: it takes no provider argument
   * because it is the question "which corpora exist here", and its one consumer
   * (`/api/summary`) answers it identically whichever provider the request asked
   * about. The route, not this method, removes a host's `hiddenProviders`. On a
   * host with no opencode rows a switch offered there would be one click to an all-zero dashboard that survives a reload with no
   * explanation.
   *
   * ONE PROBE PER KNOWN PROVIDER, NEWEST ROW FIRST, off `idx_messages_timestamp`.
   * Measured on a synthetic 450,000-row table (2026-12-28): a corpus with recent
   * rows answers in ~1 µs, one with none costs a covering scan of ~16 ms. The
   * order is what makes that true of the work subscription, whose rows all sit at
   * the new end: the same probe unordered took ~16 ms for it too.
   */
  providersPresent(): string[] {
    const probe = this.db.query(
      "SELECT 1 FROM messages WHERE corpus = ? ORDER BY timestamp DESC LIMIT 1",
    );
    return PROVIDERS.filter((p) => probe.get(p) !== null);
  }

  /**
   * The oldest row's timestamp, or null on an empty table — `MIN` straight off
   * `idx_messages_timestamp`. It walks up from the oldest row to this corpus's
   * first one: a few µs for the personal subscription, ~16 ms on a synthetic
   * 450,000-row table for the work one, which began at the new end (2026-12-28).
   * `/api/limits` asks once per request.
   *
   * It is the boundary before which this corpus has NOTHING TO SAY, which is a
   * different claim from "nothing happened" and is why `limits.ts` clamps
   * `HourlyCost.startMs` to it: a database three days old must not let the
   * projection's learners read four weeks of absent history as four weeks of
   * measured idleness.
   */
  firstMessageIso(provider: string = DEFAULT_PROVIDER): string | null {
    // CLAUDE-ONLY, FIXED. It is the CALIBRATION FLOOR: `limits.ts` clamps the
    // projection learners' history to it so absent history is not read as
    // measured idleness. An older opencode row would move the floor back and
    // manufacture exactly that false idleness across every hour between the two
    // corpora's starts. Each subscription's projection passes its own provider:
    // the work account began months after the personal one, and the personal
    // floor would read those months as idle work weeks.
    const r = this.db
      .query("SELECT MIN(timestamp) AS t FROM messages WHERE corpus = ?")
      .get(provider) as {
      t: string | null;
    } | null;
    return r?.t ?? null;
  }

  /**
   * THE WRITE MARK: everything a cache needs to know about whether `messages`
   * moved under it, in one call and without touching the table.
   *
   * Read-AND-ARM, not a pure getter — `oldestWriteMs` describes only the writes
   * since the previous call, and taking it resets the watermark. That is what
   * makes it usable at all: a watermark that were never reset would sit at the
   * oldest row ever written by this process and every subsequent live-tail row
   * would then look like a four-week-old arrival. It is therefore SINGLE
   * CONSUMER by contract, and its consumer is the `/api/limits` hourly cache
   * (`windowHourly` in limits.ts), which drains it once per call and spreads the
   * result over every window it is holding. A second consumer would silently
   * steal the first one's invalidations.
   *
   * The three fields answer three different writers:
   *
   *   * `seq` — how many rows this process has written. Cheap proof that nothing
   *     happened at all.
   *   * `oldestWriteMs` — the OLDEST row timestamp among them, which is what
   *     separates the routine case from the interesting one. Live ingest writes
   *     rows at `now` all day and must invalidate nothing; a re-ingest, a
   *     `--relink` pass or a late arrival writes something old, and only that
   *     needs to reach a frozen span. Exact for in-place upserts and for any
   *     future delete path too, which a `COUNT(*)` generation key is not: an
   *     upsert that rewrites an existing row's tokens leaves the count alone.
   *   * `dataVersion` — SQLite's own `PRAGMA data_version`, which changes when
   *     ANOTHER CONNECTION commits and never for our own writes (verified on the
   *     production file: own-connection commit 2 -> 2, other-connection commit
   *     1 -> 2). That is the `sync` launchd job and any `bun run … ingest` from
   *     a terminal — writers `seq` cannot see. It says only THAT something
   *     committed, never where, so a caller that cares about a range still has
   *     to check it (see `messageCountBetween`).
   *
   * The whole mark, pragma included, measures **10-25 µs** — cheap enough to
   * take on every request, which is the point: the expensive range checks then
   * run only when it says something actually happened.
   */
  takeMessagesWriteMark(): MessagesWriteMark {
    const oldestWriteMs = this.msgOldestWriteMs;
    this.msgOldestWriteMs = Number.POSITIVE_INFINITY;
    const dv = this.db.query("PRAGMA data_version").get() as {
      data_version: number;
    } | null;
    return {
      seq: this.msgWriteSeq,
      oldestWriteMs,
      dataVersion: dv?.data_version ?? 0,
    };
  }

  /**
   * Recent usage over `[sinceIso, nowIso]`, grouped by project and — within each
   * project — by model. `sinceIso`/`nowIso` are passed in
   * (never read via `Date.now()` here) so results are deterministic and testable
   * against fixed row timestamps, mirroring `usageSince`.
   *
   * An optional `project` restricts the fold to a single project (used by the
   * project detail page's windowed view); the response shape is unchanged, it
   * simply contains at most one project's entry.
   *
   * Cost can't be expressed in SQL (per-model rates + cache multipliers), so we
   * group `(project, model)` token sums in SQL and fold each group's cost in JS
   * via `costForTokens` — the same pattern as `groupedTotals`. The window is
   * bounded on both ends so a clock-skewed future row can't slip in.
   */
  recentByProjectModel(
    sinceIso: string,
    nowIso: string,
    project?: string,
    /** PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. */
    provider: string = DEFAULT_PROVIDER,
  ): RecentUsage {
    const rows = this.db
      .query(
        `SELECT project, model,
                ${TOKEN_SUM_SQL}
         FROM messages
         WHERE corpus = ? AND timestamp >= ? AND timestamp <= ?${project !== undefined ? " AND project = ?" : ""}
         GROUP BY project, model`,
      )
      .all(
        ...(project !== undefined
          ? [provider, sinceIso, nowIso, project]
          : [provider, sinceIso, nowIso]),
      ) as (GroupRow & { project: string })[];

    const projects = new Map<
      string,
      { tokens: number; costUSD: number; byModel: Map<string, ModelUsage> }
    >();
    const modelTotals = new Map<string, ModelUsage>();

    for (const r of rows) {
      const tokens =
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      const cost = costForTokens(r.model, r);

      let p = projects.get(r.project);
      if (!p) projects.set(r.project, (p = { tokens: 0, costUSD: 0, byModel: new Map() }));
      p.tokens += tokens;
      p.costUSD += cost;
      const pm = p.byModel.get(r.model) ?? { model: r.model, tokens: 0, costUSD: 0 };
      pm.tokens += tokens;
      pm.costUSD += cost;
      p.byModel.set(r.model, pm);

      const mt = modelTotals.get(r.model) ?? { model: r.model, tokens: 0, costUSD: 0 };
      mt.tokens += tokens;
      mt.costUSD += cost;
      modelTotals.set(r.model, mt);
    }

    const byCost = (a: ModelUsage, b: ModelUsage) =>
      b.costUSD - a.costUSD || b.tokens - a.tokens;

    return {
      window: {
        sinceIso,
        nowIso,
        windowMinutes: Math.round((Date.parse(nowIso) - Date.parse(sinceIso)) / 60_000),
      },
      projects: [...projects.entries()]
        .map(([project, p]) => ({
          project,
          tokens: p.tokens,
          costUSD: p.costUSD,
          byModel: [...p.byModel.values()].sort(byCost),
        }))
        .sort((a, b) => b.costUSD - a.costUSD || b.tokens - a.tokens),
      models: [...modelTotals.values()].sort(byCost),
    };
  }

  /**
   * By-model usage over `[sinceIso, untilIso]` bucketed into `bucketMinutes`
   * slots, for the right-rail stacked time-series chart. Like
   * `recentByProjectModel`, `sinceIso`/`untilIso` are passed in (no
   * `Date.now()` here) so buckets are deterministic against fixed row timestamps.
   *
   * One GROUP BY does the folding: the bucket key is
   * `floor(unixepoch(timestamp) / bucketSeconds)` — an integer slot index the
   * `idx_messages_timestamp` range scan feeds — grouped with `model`. Cost isn't
   * expressible in SQL (per-model rates + cache multipliers), so each group's
   * cost is folded in JS via `costForTokens`, the same pattern as the other
   * windowed helpers. The window is bounded on BOTH ends so a clock-skewed
   * future row can't land in a slot past the dense grid.
   *
   * The grid floors BOTH ends to the SAME origin the SQL uses (epoch-seconds
   * floored to `bucketSeconds`), then steps slot by slot through `lastIdx`
   * inclusive — the slot containing `untilIso` — so a live current bucket's rows
   * are never dropped and every returned column is uniform.
   *
   * `project` (optional) restricts the fold to one project, exactly as
   * `recentByProjectModel` does — the project drill-down draws the same chart
   * for one project that the overview draws for all of them.
   */
  recentByModelBuckets(
    sinceIso: string,
    untilIso: string,
    bucketMinutes: number,
    project?: string,
    /**
     * PROVIDER-PARAMETERISED (default Claude), and a load-bearing site: this
     * series is the BURN-CHAIN PROJECTION's input as well as the right-rail
     * chart's, so the default is what keeps the projection Claude-only while
     * leaving the chart re-pointable by the provider switch.
     */
    provider: string = DEFAULT_PROVIDER,
    /**
     * WHERE COLUMN ZERO SITS, as an instant. Omitted (or 0) means the UNIX
     * EPOCH, which is what this grid has always floored from and what every
     * caller but one still wants — see `ResolvedWindow.bucketOriginIso`, which
     * is the only place a non-epoch origin is decided.
     *
     * The arithmetic below reduces to the old expression exactly at origin 0
     * (`(t - 0) / b` is `t / b`), which is what keeps the Claude arm's columns
     * byte-identical rather than merely equivalent-looking. Both the SQL key and
     * the JS grid index take the subtraction, or a column would be filled from
     * one grid and labelled from another; rows outside `[sinceIso, untilIso]`
     * never reach it, so with an origin at the window start the difference is
     * never negative and `CAST(... AS INTEGER)`'s truncation is still a floor.
     */
    bucketOriginIso?: string,
  ): RecentModelSeries {
    const mins = Math.max(1, Math.round(bucketMinutes));
    const bucketSeconds = mins * 60;
    const originSec = bucketOriginIso
      ? Math.floor(Date.parse(bucketOriginIso) / 1000)
      : 0;
    const rows = this.db
      .query(
        `SELECT CAST((unixepoch(timestamp) - ?) / ? AS INTEGER) AS k, model,
                ${TOKEN_SUM_SQL}
         FROM messages
         WHERE corpus = ? AND timestamp >= ? AND timestamp <= ?${project ? " AND project = ?" : ""}
         GROUP BY k, model`,
      )
      .all(
        ...([
          originSec,
          bucketSeconds,
          provider,
          sinceIso,
          untilIso,
          ...(project ? [project] : []),
        ] as never[]),
      ) as (GroupRow & { k: number })[];

    // Each bucket accumulates its per-model split PLUS bucket-level component
    // sums (messages + input/output/cacheRead) for the stat row — one pass.
    type BucketAcc = {
      models: Record<string, BucketModelUsage>;
      messages: number;
      input: number;
      output: number;
      cacheRead: number;
    };
    const byBucket = new Map<number, BucketAcc>();
    const modelTotals = new Map<string, ModelUsage>();
    for (const r of rows) {
      const tokens =
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      const cost = costForTokens(r.model, r);
      let m = byBucket.get(r.k);
      if (!m) byBucket.set(r.k, (m = { models: {}, messages: 0, input: 0, output: 0, cacheRead: 0 }));
      const e = m.models[r.model] ?? { tokens: 0, costUSD: 0 };
      e.tokens += tokens;
      e.costUSD += cost;
      m.models[r.model] = e;
      m.messages += r.messages;
      m.input += r.input;
      m.output += r.output;
      m.cacheRead += r.cacheRead;

      const mt = modelTotals.get(r.model) ?? { model: r.model, tokens: 0, costUSD: 0 };
      mt.tokens += tokens;
      mt.costUSD += cost;
      modelTotals.set(r.model, mt);
    }

    // Floor to whole seconds first (matching unixepoch's truncation), then to
    // the slot MEASURED FROM THE ORIGIN — so a JS grid index always agrees with
    // a SQL bucket key, and a column's label is the instant its own rows were
    // keyed by.
    const slot = (iso: string) =>
      Math.floor((Math.floor(Date.parse(iso) / 1000) - originSec) / bucketSeconds);
    const startIdx = slot(sinceIso);
    const lastIdx = slot(untilIso);
    const buckets: ModelSeriesBucket[] = [];
    for (let i = startIdx; i <= lastIdx; i++) {
      const acc = byBucket.get(i);
      buckets.push({
        start: new Date((originSec + i * bucketSeconds) * 1000).toISOString(),
        models: acc?.models ?? {},
        messages: acc?.messages ?? 0,
        input: acc?.input ?? 0,
        output: acc?.output ?? 0,
        cacheRead: acc?.cacheRead ?? 0,
      });
    }
    const models = [...modelTotals.values()].sort(
      (a, b) => b.costUSD - a.costUSD || b.tokens - a.tokens,
    );
    return { bucketMinutes: mins, buckets, models };
  }

  /**
   * Every usage row in `[sinceIso, untilIso]` reduced to (actor, isAgent,
   * timestamp) — the raw input to the concurrency span rule (see
   * `activitySpans` in concurrency.ts), which needs the individual timestamps
   * and NOT a MIN/MAX fold: the whole point of that rule is to close a span
   * across a quiet gap that a MIN/MAX would swallow.
   *
   * The actor — the unit that can be "working at the same time as" another one —
   * is a session's main loop or ONE subagent. It is keyed `session_id|agent_id`
   * (`|` cannot occur in either id: both are validated `[A-Za-z0-9._-]`), NOT by
   * `agent_id` alone: 4 agent ids in the corpus recur across sessions, and
   * keying on the id alone would fuse two unrelated agents into one actor whose
   * spans overlap themselves. `session_id` is NOT NULL in every row of the
   * corpus, but is coalesced anyway so a null could never collapse several
   * agent-less rows into one shared actor.
   *
   * Deliberately the second raw-rows method on the store (`sessionMessageRows`
   * is the other), for the same kind of reason: the span rule is a stateful walk
   * over consecutive rows, which is not a GROUP BY. It stays affordable because
   * it is window-scoped and narrow — the `idx_messages_timestamp` range scan
   * returns three small columns and no ids, prose or paths beyond the actor key.
   * `ORDER BY timestamp` is that index's own order, so SQLite streams the rows
   * and never builds a temp B-tree; grouping per actor is the span rule's job
   * (`activitySpans` keeps one open span per actor while walking time order),
   * which is why this does NOT order by actor first.
   * Measured on the local 294k-row corpus: ~8 ms for a day, ~28 ms for a week,
   * ~355 ms for the whole table (the 1y toggle's worst case).
   */
  activityRows(
    sinceIso: string,
    untilIso: string,
    /**
     * PROVIDER-PARAMETERISED (default Claude) — an overview aggregate (the
     * concurrency strip). Two providers' actors overlapping in time is a real
     * question, but it is a DIFFERENT one from "how concurrent was my Claude
     * work", so it gets an argument rather than an unscoped read.
     */
    provider: string = DEFAULT_PROVIDER,
  ): ActivityRowRecord[] {
    return this.db
      .query(
        `SELECT COALESCE(session_id, '') || '|' || COALESCE(agent_id, '') AS actor,
                CASE WHEN agent_id IS NULL THEN 0 ELSE 1 END AS isAgent,
                timestamp
         FROM messages
         WHERE corpus = ? AND timestamp >= ? AND timestamp <= ?
           AND (session_id IS NOT NULL OR agent_id IS NOT NULL)
         ORDER BY timestamp`,
      )
      .all(provider, sinceIso, untilIso) as ActivityRowRecord[];
  }

  /**
   * Parent-model → child-model delegation attribution over `[sinceIso, untilIso]`.
   * Answers "when model X runs a session's main loop, where does that session's
   * spend actually go?".
   *
   * Semantics:
   * - A session's PARENT model is the max-cost model among its main-loop rows
   *   (`agent_id IS NULL`) inside the window. A mid-session model switch resolves
   *   to whichever model cost the most — cost, not row count, so this can't be
   *   done in SQL (per-model rates + cache multipliers), so the parent is picked
   *   in JS from a compact per-(session, model) main-row aggregate.
   * - Every subagent row (`agent_id NOT NULL`) attributes `parent → row.model`
   *   with `isSelf = false` — this IS delegation even when `row.model` equals the
   *   parent (the common case: subagents inherit the session model, so an opus
   *   main loop spawning opus subagents is opus→opus delegation, not "own"). Such
   *   a same-model subagent stays a SEPARATE row from the parent's own main-loop
   *   `parent → parent` slice; without the `isSelf` split they would collide on
   *   `(parentModel, childModel)` and the subagent spend would vanish into "own".
   * - Every main-loop row attributes `parent → parent` ("kept for itself",
   *   `isSelf = true`), regardless of that row's own model (the switched-away
   *   model still counts toward the max-cost parent).
   * - Rows whose session has NO main-loop row in the window (orphaned agent
   *   transcripts, older data) and rows with a NULL `session_id` go to the
   *   explicit `UNATTRIBUTED_PARENT` bucket, keyed `parent → row.model`
   *   (`isSelf = false`) — never silently misassigned to a real parent.
   *
   * One GROUP BY feeds it: per `(session_id, isMain, model)` token sums, folded
   * to cost in JS. `isMain` is `agent_id IS NULL`. The window is bounded on BOTH
   * ends so a clock-skewed future row can't slip in, matching the other windowed
   * helpers. `sinceIso`/`untilIso` are passed in (no `Date.now()` here) so the
   * result is deterministic against fixed row timestamps.
   */
  delegationByModel(
    sinceIso: string,
    untilIso: string,
    /**
     * PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. Scoped
     * rather than open for a reason beyond the switch: the parent-model rule
     * picks a session's max-cost MAIN-LOOP model, so mixing providers inside one
     * window would let a foreign row's model become the attributed parent of
     * Claude spend.
     */
    provider: string = DEFAULT_PROVIDER,
  ): DelegationRow[] {
    const rows = this.db
      .query(
        `SELECT session_id AS session, (agent_id IS NULL) AS isMain, model,
                ${TOKEN_SUM_SQL}
         FROM messages
         WHERE corpus = ? AND timestamp >= ? AND timestamp <= ?
         GROUP BY session_id, isMain, model`,
      )
      .all(provider, sinceIso, untilIso) as (Omit<GroupRow, "k"> & {
      session: string | null;
      isMain: number;
    })[];

    // Pass 1 — pick each session's parent model = its max-cost main-loop model.
    // NULL-session rows never contribute a parent (they are unattributable), so
    // they are skipped here; SQLite folds all NULL session_ids into one group,
    // which we treat as "no session".
    const mainCostBySession = new Map<string, Map<string, number>>();
    for (const r of rows) {
      if (!r.isMain || r.session === null) continue;
      const cost = costForTokens(r.model, r);
      let byModel = mainCostBySession.get(r.session);
      if (!byModel) mainCostBySession.set(r.session, (byModel = new Map()));
      byModel.set(r.model, (byModel.get(r.model) ?? 0) + cost);
    }
    const parentOf = new Map<string, string>();
    for (const [session, byModel] of mainCostBySession) {
      let best: string | undefined;
      let bestCost = -Infinity;
      for (const [model, cost] of byModel) {
        // Deterministic tie-break by model id so equal-cost switches are stable.
        if (cost > bestCost || (cost === bestCost && (best === undefined || model < best))) {
          best = model;
          bestCost = cost;
        }
      }
      if (best !== undefined) parentOf.set(session, best);
    }

    // Pass 2 — attribute every row to a (parentModel, childModel) pair.
    const out = new Map<string, DelegationRow>();
    for (const r of rows) {
      const parent =
        r.session !== null ? parentOf.get(r.session) : undefined;
      let parentModel: string;
      let childModel: string;
      let isSelf: boolean;
      if (parent === undefined) {
        // NULL session, or a session with no main-loop row in the window.
        parentModel = UNATTRIBUTED_PARENT;
        childModel = r.model;
        isSelf = false;
      } else if (r.isMain) {
        parentModel = parent;
        childModel = parent; // "kept for itself" — max-cost parent, not r.model
        isSelf = true;
      } else {
        parentModel = parent;
        childModel = r.model; // subagent = delegation, even if r.model === parent
        isSelf = false;
      }
      // `isSelf` is part of the key so a same-model subagent (parent → parent,
      // isSelf=false) stays distinct from the main-loop self slice (parent →
      // parent, isSelf=true) instead of merging into it.
      const key = `${parentModel}${KEY_SEP}${childModel}${KEY_SEP}${isSelf ? 1 : 0}`;
      let t = out.get(key);
      if (!t) {
        out.set(key, {
          parentModel,
          childModel,
          isSelf,
          ...emptyTotals(),
        } as DelegationRow);
        t = out.get(key)!;
      }
      addGroupRow(t, r);
    }
    return [...out.values()];
  }

  /**
   * Per-project rows for the overview: full totals plus last-activity
   * timestamp, distinct-session count, contributing hosts, and cost since
   * `weekStart` (local YYYY-MM-DD). Sorted most-recently-active first.
   */
  projectSummaries(
    weekStart: string,
    /**
     * PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. All
     * THREE reads behind one row (totals, meta, week cost) take the same
     * provider, so a row can never mix a provider's totals with another's
     * last-activity.
     */
    provider: string = DEFAULT_PROVIDER,
  ): ProjectSummary[] {
    const totals = this.groupedTotals("project", "", [], provider);
    const meta = this.db
      .query(
        `SELECT project,
                MAX(timestamp) AS lastActivity,
                COUNT(DISTINCT session_id) AS sessionCount,
                GROUP_CONCAT(DISTINCT host) AS hosts
         FROM messages WHERE corpus = ? GROUP BY project`,
      )
      .all(provider) as {
      project: string;
      lastActivity: string;
      sessionCount: number;
      hosts: string | null;
    }[];
    // "Cost this week", through the SAME primitive as `totals` above — it used
    // to be a private helper whose query text was character-for-character this
    // call's, reduced to just the `costUSD` field of what `groupedTotals`
    // already builds.
    const weekCost = this.groupedTotals(
      "project",
      "local_date >= ?",
      [weekStart],
      provider,
    );

    const out: ProjectSummary[] = [];
    for (const m of meta) {
      const t = totals.get(m.project) ?? emptyTotals();
      out.push({
        project: m.project,
        ...t,
        lastActivity: m.lastActivity ?? "",
        sessionCount: m.sessionCount,
        hosts: m.hosts ? m.hosts.split(",").filter(Boolean).sort() : [],
        costThisWeek: weekCost.get(m.project)?.costUSD ?? 0,
      });
    }
    return out.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }

  /**
   * Daily totals, optionally filtered by project and/or a local-date range
   * (`from`/`to` inclusive). Sorted ascending by date, like `dayTotals`.
   */
  dayTotalsFor(filter: {
    project?: string;
    from?: string;
    to?: string;
    /**
     * PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. An
     * options FIELD rather than a trailing argument, because this method
     * already takes an options object.
     */
    provider?: string;
  } = {}): DayTotals[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.project) {
      clauses.push("project = ?");
      params.push(filter.project);
    }
    if (filter.from) {
      clauses.push("local_date >= ?");
      params.push(filter.from);
    }
    if (filter.to) {
      clauses.push("local_date <= ?");
      params.push(filter.to);
    }
    const where = clauses.length ? clauses.join(" AND ") : "";
    return [
      ...this.groupedTotals(
        "local_date",
        where,
        params,
        filter.provider ?? DEFAULT_PROVIDER,
      ).entries(),
    ]
      .map(([date, t]) => ({ date, ...t }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Hourly totals split by project, bucketed by MESSAGE time (UTC hour of the
   * `timestamp` column, not ingest time). Feeds the Grafana Infinity panel,
   * which needs exact time placement that Prometheus ingest-time scrapes
   * cannot provide. `from`/`to` are ISO instants (inclusive); when absent the
   * window defaults to the trailing `hours` (168 = 7 days).
   *
   * Rows arrive grouped by (hour, project, model) and are re-folded to
   * (hour, project) in memory, keyed by `hour + KEY_SEP + project`.
   */
  hourTotalsByProject(filter: {
    from?: string;
    to?: string;
    hours?: number;
    /** SQL LIKE pattern on `model` (e.g. "claude-opus%"); omit for all models. */
    modelLike?: string;
    /**
     * PROVIDER-PARAMETERISED (default Claude) — an options field, as above.
     *
     * A PARAMETER and not `metricsRows`' fixed ruling even though both feed
     * Grafana: this one is read at QUERY time through the Infinity datasource
     * (an HTTP GET per panel refresh), so a wrong answer corrects itself on the
     * next scrape. `metricsRows` becomes a cumulative counter, which does not.
     */
    provider?: string;
  } = {}): Array<
    { hour: string; project: string } & Pick<
      Totals,
      "totalTokens" | "costUSD" | "messages"
    >
  > {
    const clauses: string[] = ["corpus = ?"];
    const params: unknown[] = [filter.provider ?? DEFAULT_PROVIDER];
    if (filter.from) {
      clauses.push("timestamp >= ?");
      params.push(filter.from);
    } else {
      // Stored timestamps are ISO UTC ("...T...Z"); render the cutoff in the
      // same shape so the lexical comparison is valid.
      clauses.push("timestamp >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)");
      params.push(`-${filter.hours ?? 168} hours`);
    }
    if (filter.to) {
      clauses.push("timestamp <= ?");
      params.push(filter.to);
    }
    if (filter.modelLike) {
      clauses.push("model LIKE ?");
      params.push(filter.modelLike);
    }
    const rows = this.db
      .query(
        `SELECT strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS hour, project, model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE ${clauses.join(" AND ")}
         GROUP BY hour, project, model`,
      )
      .all(...(params as never[])) as (GroupRow & {
        hour: string;
        project: string;
      })[];
    const map = new Map<
      string,
      { hour: string; project: string; totalTokens: number; costUSD: number; messages: number }
    >();
    for (const r of rows) {
      const key = `${r.hour}${KEY_SEP}${r.project}`;
      let t = map.get(key);
      if (!t) {
        map.set(
          key,
          (t = { hour: r.hour, project: r.project, totalTokens: 0, costUSD: 0, messages: 0 }),
        );
      }
      t.totalTokens +=
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      t.costUSD += costForTokens(r.model, r);
      t.messages += r.messages;
    }
    return [...map.values()].sort(
      (a, b) => a.hour.localeCompare(b.hour) || a.project.localeCompare(b.project),
    );
  }

  /**
   * Per-model token/cost split. Scoped to one project for the detail view, or
   * across all projects (pass no project) for the overview Models tab.
   */
  modelSplit(
    project?: string,
    /** PROVIDER-PARAMETERISED (default Claude) — an overview aggregate. */
    provider: string = DEFAULT_PROVIDER,
  ): ModelSplit[] {
    // `andProject`, not `where`: it is a CONJUNCT appended to the provider
    // predicate that now opens the clause, not the WHERE clause itself.
    const andProject = project ? " AND project = ?" : "";
    const params = project ? [provider, project] : [provider];
    const rows = this.db
      .query(
        `SELECT model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE corpus = ?${andProject} GROUP BY model`,
      )
      .all(...(params as never[])) as GroupRow[];
    return rows
      .map((r) => ({
        model: r.model,
        totalTokens:
          r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
        costUSD: costForTokens(r.model, r),
        messages: r.messages,
        priced: priceForModel(r.model) !== null,
      }))
      .sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);
  }

  /**
   * The host and project one session's rows were ingested under, or nulls when
   * the session has no rows yet.
   *
   * Both are single-row point lookups riding `idx_messages_session`, for the
   * LIVE panel (`/api/live`): a heartbeat arrives with a raw hostname and a cwd
   * and nothing else, so the DB is what turns those into the same host label and
   * the same NORMALIZED project string every other panel groups by.
   *
   * `LIMIT 1` WITHOUT AN ORDER BY RETURNS AN ARBITRARY ROW, and the premise that
   * used to justify it here — "a session is one project on one machine, so any
   * row answers" — is half false. The machine half holds: measured over the
   * production corpus on 2026-09-05, **0 of 20,851** sessions carry more than
   * one `host`, so the `.host` caller (`server.ts`'s live host-alias lookup) is
   * exact. The project half does not: **138 of 20,851** (0.66%) carry more than
   * one `project`, because `project` is derived from `cwd` and a `cd` mid-session
   * moves it — `…/muninn` and `…/muninn/mimir`, `…/meadow-api-claude` and its
   * `.claude/skills`. For those sessions the two `.project` callers
   * (`routes.ts`'s live payload, `server.ts`'s project resolution) get whichever
   * row SQLite hands back, which is not guaranteed stable between polls.
   *
   * Left unordered rather than fixed: the cost is a label on 0.66% of live rows
   * naming one of two directories a reader would recognise as the same work,
   * against a sort on a query that runs per live session per poll. Pinning it
   * needs a RULE (newest row? most rows?) and not just an `ORDER BY` — there is
   * no self-evidently correct project for a session that moved.
   *
   * A brand-new session legitimately has no rows (its transcript hasn't been
   * ingested yet), which is why this returns nulls rather than throwing; callers
   * fall back to display-only values derived from the heartbeat itself.
   */
  sessionOrigin(sessionId: string): { host: string | null; project: string | null } {
    // PROVIDER-BLIND by the session-route rule: "what is this session" — the
    // live panel turns a heartbeat's raw hostname and cwd into the labels every
    // panel groups by, and a foreign session must group under a real project
    // rather than fall back to display-only heartbeat values.
    const row = this.db
      .query("SELECT host, project FROM messages WHERE session_id = ? LIMIT 1")
      .get(sessionId) as { host: string; project: string } | null;
    return { host: row?.host ?? null, project: row?.project ?? null };
  }

  /**
   * First and last message timestamp for each of `sessionIds`, in ONE query.
   *
   * The LIVE panel needs two things per beating session: how recently its MAIN
   * loop's transcript grew (the signal that survives a turn boundary — see
   * livestate.ts) and when the session started (the anchor for its burn slice).
   * Both are `MIN`/`MAX(timestamp)` over the same session-scoped rows, so they
   * are one grouped scan on `idx_messages_session` rather than two queries per
   * session per 10s poll.
   *
   * The two are scoped DIFFERENTLY on purpose:
   *
   * - `lastIso` counts MAIN-LOOP rows only (`agent_id IS NULL`). A subagent
   *   writes its rows under its PARENT's `session_id`, so an unrestricted
   *   `MAX(timestamp)` made the "transcript grew" signal fire on subagent
   *   activity — which is signal 3's job, and measurably the same rows at the
   *   same lag. The two signals were therefore one signal wearing two hats, and
   *   the delegation case the running-agent signal exists for was already
   *   covered by accident. Restricted, each signal means what its name says:
   *   signal 2 is "the main transcript grew", signal 3 is "a subagent is
   *   running". `lastIso` is null for a session whose only rows are its
   *   subagents' — exactly the delegating session, which now reads `working`
   *   via signal 3 and nothing else.
   * - `firstIso` stays over ALL rows. It anchors the burn slice, and a session's
   *   spend starts when its FIRST row was written whoever wrote it; excluding
   *   delegated rows there would date a heavily-delegating session from the
   *   wrong instant.
   *
   * Sessions with no rows yet are simply absent from the map — the caller must
   * treat "no entry" as "no DB signal", never as "no activity" (a brand-new or
   * not-yet-ingested session is the common case, and remote hosts are minutes
   * behind by construction).
   */
  sessionActivitySpans(
    sessionIds: string[],
  ): Map<string, { firstIso: string; lastIso: string | null }> {
    const out = new Map<string, { firstIso: string; lastIso: string | null }>();
    if (!sessionIds.length) return out;
    // The id list is bounded by the heartbeat store's own global session cap,
    // well under SQLite's parameter limit; placeholders (not interpolation)
    // because these ids arrive from an unauthenticated ingress.
    const holes = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        // PROVIDER-BLIND by the session-route rule: "when did it start, is its
        // transcript still growing" is identity/liveness, not accounting.
        `SELECT session_id AS sessionId, MIN(timestamp) AS firstIso,
                MAX(CASE WHEN agent_id IS NULL THEN timestamp END) AS lastIso
         FROM messages WHERE session_id IN (${holes}) GROUP BY session_id`,
      )
      .all(...(sessionIds as never[])) as {
      sessionId: string;
      firstIso: string;
      lastIso: string | null;
    }[];
    for (const r of rows) out.set(r.sessionId, { firstIso: r.firstIso, lastIso: r.lastIso });
    return out;
  }

  /**
   * Which of these sessions have USAGE rows, i.e. which ones the drill-down can
   * actually open. Served by `idx_messages_session`.
   *
   * Lives here rather than in `SearchIndex` because it is a `messages` query
   * and `messages` is this class's: the search index reads the FTS tables and
   * nothing else, and `/api/search` gets this answer by having the function
   * handed in (see `startServer`). The text index and the usage table are
   * filled by different passes, so "searchable" and "costable" are genuinely
   * different sets — 5 of 377 session hits across a sample of five real queries
   * were in the first and not the second.
   */
  sessionsWithUsage(sessionIds: string[]): Set<string> {
    if (!sessionIds.length) return new Set();
    const holes = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        // PROVIDER-BLIND by the session-route rule. This is literally the "can
        // the drill-down open it" question: `/api/search` uses it to decide
        // which hits get a link, and stamping it would silently unlink every
        // foreign session from search.
        `SELECT DISTINCT session_id AS sessionId FROM messages
         WHERE session_id IN (${holes})`,
      )
      .all(...(sessionIds as never[])) as { sessionId: string }[];
    return new Set(rows.map((r) => r.sessionId));
  }

  /**
   * Every RECENTLY ACTIVE subagent of each of `sessionIds`, in ONE query.
   *
   * The transcript-derived half of the live panel's agent chips (live-agents
   * PR 3). A subagent writes its rows under its PARENT's `session_id` (verified:
   * an `agent-<id>.jsonl` under `…/<sessionId>/subagents/` carries that same
   * `sessionId` on every line), so "this session's agents" is just its rows with
   * a non-null `agent_id` — no path joins, no re-resolution.
   *
   * `sinceIso` selects WHICH agents are live and nothing else. That distinction
   * is the whole reason this is two queries instead of one. Folding the bound
   * into the aggregate — which is what it did first — measures each agent over
   * a WINDOW that slides forward with the clock, so a running agent's chip cost
   * goes DOWN between two polls as its early rows fall out the back
   * ($0.84 -> $1.01 -> $0.87 against a monotonically rising truth), and its
   * `startedAt` — the chip sort key — walks forward every 10s while the agent's
   * real first row never moves. So: query 1 picks the live `(session, agent)`
   * pairs inside the window; query 2 aggregates those pairs over their FULL
   * history. Both are batched; neither is per session.
   *
   * The bound still keeps ghosts out and keeps this cheap: the caller passes the
   * widest window any agent could still count as running or just-finished in, so
   * an agent that last wrote a row days ago is not in query 1's result and never
   * reaches query 2. Nothing downstream can resurrect a folded session on the
   * strength of a stale agent.
   *
   * `finishedAt` comes from `agent_types`, NOT from the presence of an
   * `agent_links` result half: an async launch writes that half at LAUNCH time
   * (`status: "async_launched"`), so it would mark every async agent finished
   * the instant it started. See `agentCompletionFromEntry`.
   *
   * The link join is `AGENT_LINK_LATEST`, whose header carries the rule. This
   * method is where it was first worked out: `description` is the column a
   * per-column `MAX()` mismatches most visibly.
   */
  liveSessionAgents(sessionIds: string[], sinceIso: string): Map<string, LiveAgent[]> {
    const out = new Map<string, LiveAgent[]>();
    if (!sessionIds.length) return out;
    const holes = sessionIds.map(() => "?").join(",");

    // PROVIDER-BLIND by the session-route rule, on BOTH queries below: "which
    // agents does this session have and what are they" is identity. It is a
    // no-op in practice today (nothing but the Claude ingest writes an
    // `agent_id`), so the ruling is about what happens if that changes: a live
    // panel row belongs to ONE session, so its chips are that session's
    // provider's by construction and nothing sums across providers here.
    const live = this.db
      .query(
        `SELECT DISTINCT session_id AS sessionId, agent_id AS agentId
         FROM messages
         WHERE session_id IN (${holes})
           AND agent_id IS NOT NULL
           AND timestamp >= ?`,
      )
      .all(...([...sessionIds, sinceIso] as never[])) as {
      sessionId: string;
      agentId: string;
    }[];
    if (!live.length) return out;

    // Query 2 — the numbers, UNBOUNDED over each live pair's whole history, so
    // totals only ever grow and `startedAt` is the agent's real first row.
    // A row-value `IN (VALUES …)` keeps the pair intact (an agent id is unique
    // in practice, but joining on it alone would silently merge a repeat), and
    // keeps this one statement rather than one per agent.
    const pairHoles = live.map(() => "(?,?)").join(",");
    const pairParams = live.flatMap((p) => [p.sessionId, p.agentId]);
    const rows = this.db
      .query(
        // PROVIDER-BLIND, the second half of this method's one ruling above.
        `SELECT m.session_id AS sessionId, m.agent_id AS agentId, m.model AS model,
                MIN(m.timestamp) AS startIso, MAX(m.timestamp) AS lastIso,
                ${TOKEN_SUM_SQL_M},
                COALESCE(t.agent_type, l.agent_type) AS agentType,
                l.skill AS skill,
                l.description AS description,
                t.finished_at AS finishedAt
         FROM messages m
         LEFT JOIN agent_types t ON t.agent_id = m.agent_id
         LEFT JOIN ${AGENT_LINK_LATEST} l
           ON l.agent_id = m.agent_id
         WHERE (m.session_id, m.agent_id) IN (VALUES ${pairHoles})
         GROUP BY m.session_id, m.agent_id, m.model`,
      )
      .all(...(pairParams as never[])) as (Omit<GroupRow, "k"> & {
      sessionId: string;
      agentId: string;
      startIso: string;
      lastIso: string;
      agentType: string | null;
      skill: string | null;
      description: string | null;
      finishedAt: string | null;
    })[];

    // Fold the per-model rows of one agent together, picking the dominant
    // (max-cost) model exactly like `sessionTimeline` does — per-model rates and
    // cache multipliers can't be expressed in the GROUP BY.
    const accs = new Map<string, LiveAgent & { bestCost: number }>();
    for (const r of rows) {
      const key = `${r.sessionId}\u0000${r.agentId}`;
      const cost = costForTokens(r.model, r);
      const tokens =
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      let a = accs.get(key);
      if (!a) {
        accs.set(
          key,
          (a = {
            sessionId: r.sessionId,
            agentId: r.agentId,
            agentType: r.agentType,
            skill: r.skill,
            description: r.description,
            model: r.model,
            startedAt: r.startIso,
            lastActivityIso: r.lastIso,
            totalTokens: 0,
            costUSD: 0,
            finishedAt: r.finishedAt,
            bestCost: -Infinity,
          }),
        );
      }
      a.costUSD += cost;
      a.totalTokens += tokens;
      if (r.startIso < a.startedAt) a.startedAt = r.startIso;
      if (r.lastIso > a.lastActivityIso) a.lastActivityIso = r.lastIso;
      if (cost > a.bestCost || (cost === a.bestCost && r.model < a.model)) {
        a.model = r.model;
        a.bestCost = cost;
      }
    }

    for (const a of accs.values()) {
      const { bestCost: _drop, ...agent } = a;
      const list = out.get(agent.sessionId);
      if (list) list.push(agent);
      else out.set(agent.sessionId, [agent]);
    }
    // Oldest first, then by id: a stable total order, so the chips of a session
    // don't reshuffle between two 10s polls.
    for (const list of out.values()) {
      list.sort(
        (x, y) =>
          x.startedAt.localeCompare(y.startedAt) || x.agentId.localeCompare(y.agentId),
      );
    }
    return out;
  }

  /**
   * The LAST thing each of these sessions' main loops SAID, in ONE query — the
   * newest `message_text` row of kind `assistant` per session, raw.
   *
   * The live panel's `main loop` row narrated itself with the last PreToolUse
   * tail (`Bash cat > …/scratchpad/pr`), which says what the loop is touching
   * and never what it is doing. The model's own last line is already ingested
   * here, so this is a read, not a new collection.
   *
   * `kind = 'assistant'` is the MAIN LOOP's prose specifically, and needs no
   * agent filter: a subagent's transcript is excluded from this table at FILE
   * level by the text sink (`isSubagentTranscript`), so an `assistant` row
   * under a session id is that session's own loop talking. `session_id` is
   * nullable in the schema; `IN (?…)` never matches a null, so those rows are
   * out by construction.
   *
   * ORDERED `timestamp DESC, id DESC`, and the tiebreak is not decoration:
   * `id` is insertion order and only NEAR-chronological (see the table's own
   * header — resumed sessions replay uuids, and a re-read walks files by
   * mtime), so neither column alone is a total order. Measured over the live
   * corpus on 2026-08-06: the two orderings pick the same row for all 17547
   * sessions that have prose, so the tiebreak buys determinism rather than a
   * different answer — which is exactly why it is cheap to keep.
   *
   * BATCHED, on the `/api/live` handler's rule that nothing per-session is
   * queried in a loop (`sessionActivitySpans`, `liveSessionAgents`). The shape
   * is a MAX over a sort KEY rather than a `ROW_NUMBER()` window: the key is a
   * short string, so the grouping never sorts a candidate's `text` (up to 8 KB,
   * `MESSAGE_TEXT_MAX_BYTES`) at all, where the window form orders whole rows
   * through a temp B-tree. Measured against the eight heaviest sessions in the
   * real corpus (228-338 assistant rows each, 2026-08-06): window form 3.14
   * ms/session, this form 1.00 ms/session. Both return the identical row for
   * all 400 heaviest sessions.
   *
   * Only the WINNERS' text is fetched, by rowid, and CLIPPED to 4096 BYTES:
   * unclipped, this join materialized 470 KB-1.17 MB per request at panel scale
   * to deliver a few hundred chars of survivors. The clip goes through BLOB
   * rather than `substr(text, …)` because SQLite's TEXT string functions stop at
   * the first NUL, which would truncate a NUL-bearing line instead of leaving
   * that NUL for the caller's sanitizer to turn into a space (no corpus row
   * holds one; this keeps a contract, it does not chase a case).
   *
   * 4096 IS NOW A ~4x MARGIN, NOT A ~17x ONE, and it survived the raise on a
   * measurement rather than on its original arithmetic. That arithmetic was
   * "4096 bytes is ≥1024 chars at UTF-8's worst, so a cut sequence is always
   * past the 240 cap"; live-uniform PR 4 raised the cap to 1000 and added a
   * leading-fence skip, so the clip now has to hold a payload the reader never
   * sees PLUS 1000 chars of the prose underneath it. Re-measured over the 3,053
   * messages the panel draws: **0** rows deliver less prose than the cap would
   * take, and the largest leading block is 6,365 B against a 8 KB ingest
   * ceiling. Raise this the next time either number moves.
   *
   * The key is `timestamp ! zero-padded id`, and the id is read back off the
   * END of the string (`substr(…, -19)`), so the decode depends on neither the
   * timestamp's width nor the separator. 19 digits is a decade of headroom over
   * the corpus (max id 267736) and stays inside a 64-bit integer.
   *
   * The separator is `!` (0x21) because it must sort BELOW every character an
   * ISO stamp can hold (`+`, 0x2B, is the lowest): with a higher one a
   * strict-prefix stamp (`…T10:00:00`) beats the longer, later
   * `…T10:00:00.500Z`. INVARIANT, stated plainly: this key — and the
   * `timestamp DESC` it mirrors — is chronological only while the stamps share
   * one format. Ingest writes `message_text.timestamp` verbatim from the JSONL
   * (`parse.ts`); all 17547 corpus stamps are 24 chars today, and nothing
   * enforces that.
   *
   * Text is returned RAW — clipped as above, stripped of the two snippet-marker
   * controls on ingest (`truncateMessageText`), and nothing else.
   * Sanitizing for a one-line row is the CALLER's job, because "one line, 240
   * chars, no BIDI" is a display contract of the panel and not a property of
   * the corpus. Sessions with no prose row are simply ABSENT from the map.
   */
  sessionsLastProse(sessionIds: string[]): Map<string, { text: string; atIso: string }> {
    const out = new Map<string, { text: string; atIso: string }>();
    if (!sessionIds.length) return out;
    // Placeholders, not interpolation: these ids arrive from an unauthenticated
    // ingress. Bounded by the heartbeat store's global session cap, well under
    // SQLite's parameter limit — the same argument `sessionActivitySpans` makes.
    const holes = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT m.session_id AS sessionId, m.timestamp AS atIso,
                CAST(substr(CAST(m.text AS BLOB), 1, 4096) AS TEXT) AS text
         FROM message_text m
         JOIN (
           SELECT CAST(substr(MAX(printf('%s!%019d', timestamp, id)), -19) AS INTEGER) AS id
           FROM message_text
           WHERE session_id IN (${holes}) AND kind = 'assistant'
           GROUP BY session_id
         ) w ON w.id = m.id`,
      )
      .all(...(sessionIds as never[])) as {
      sessionId: string;
      atIso: string;
      text: string;
    }[];
    for (const r of rows) out.set(r.sessionId, { text: r.text, atIso: r.atIso });
    return out;
  }

  /**
   * Totals for ONE session over `[fromIso, toIso)` — `usageBetween` narrowed to
   * a session, for the live panel's per-session $/h chip.
   *
   * A separate method rather than an optional filter on `usageBetween` because
   * the two ride different indexes: the window queries are a `timestamp` range
   * scan, this seeks `idx_messages_session` to one session. The timestamp range
   * is then a POST-FILTER over that session's rows, not a bound inside the
   * index (EXPLAIN: `SEARCH messages USING INDEX idx_messages_session
   * (session_id=?)`), so the cost is the session's whole history however short
   * the window — cheap for a normal session, and the reason `/api/live` skips
   * this call entirely for the long-idle sessions it folds away.
   */
  sessionUsageBetween(
    sessionId: string,
    fromIso: string,
    toIso: string,
    /**
     * CLAUDE-ONLY BY DEFAULT via a trailing provider parameter — a load-bearing
     * site (the live panel's per-session $/h chip, through `limits.ts`). NOT
     * covered by the session-route rule above: this answers "what did it SPEND",
     * which is money, not identity.
     */
    provider: string = DEFAULT_PROVIDER,
  ): Totals {
    return this.totalsWhere(
      "session_id = ? AND timestamp >= ? AND timestamp < ?",
      [sessionId, fromIso, toIso],
      provider,
      "provider",
    );
  }

  /**
   * The project one session is displayed under — `dominantProject` (max folded
   * cost) over that session's `(project, model)` sums. The session DETAIL's half
   * of the shared rule; `sessions()` gets the same answer by widening the fold
   * it already runs, so neither view can drift from the other.
   *
   * "" for a session with no rows, which only `sessionDetail` can ask for and
   * which it already returns null on.
   */
  sessionProject(sessionId: string): string {
    // PROVIDER-BLIND by the session-route rule: "which project is this session
    // displayed under". It folds cost only to pick the DOMINANT project — the
    // number never leaves this method — so no accounting escapes.
    const rows = this.db
      .query(
        `SELECT project, model, ${TOKEN_SUM_SQL}
         FROM messages WHERE session_id = ? GROUP BY project, model`,
      )
      .all(sessionId) as (GroupRow & { project: string })[];
    return dominantProject(rows);
  }

  /** The RAW prompt title for one session, or null — see `sessionPromptTitles`. */
  sessionPromptTitle(sessionId: string): string | null {
    const row = this.db
      .query("SELECT title FROM session_meta WHERE session_id = ?")
      .get(sessionId) as { title: string | null } | null;
    return row?.title ?? null;
  }

  /**
   * Full drill-down for one session: harvested title, scope (project / hosts /
   * activity span), folded totals, and the per-model / per-hour / per-tag /
   * per-agent-type slices — all scoped to `sessionId`. Returns null (server →
   * 404) when the session has no messages. The model fold doubles as the
   * empty-session probe and the totals accumulator, so a session with rows
   * always yields a non-null detail.
   */
  sessionDetail(sessionId: string): SessionDetail | null {
    // PROVIDER-BLIND by the session-route rule, on all THREE queries below
    // (models, scope, hours): this IS the drill-down, and default-deny would
    // 404 `/api/session` for every foreign session.
    //
    // Its `skills`/`mcp`/`agents` slices at the bottom are a deliberate
    // exception and take the Claude DEFAULT of their parameterised methods:
    // skill spans, MCP tags and subagent links are Claude-shaped facts with no
    // foreign analogue, so those slices are empty for a foreign session — an
    // honest empty, not a hidden one.
    const modelRows = this.db
      .query(
        `SELECT model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE session_id = ? GROUP BY model`,
      )
      .all(sessionId) as GroupRow[];
    if (!modelRows.length) return null;

    const totals = emptyTotals();
    const models: ModelSplit[] = modelRows.map((r) => {
      addGroupRow(totals, r);
      return {
        model: r.model,
        totalTokens:
          r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
        costUSD: costForTokens(r.model, r),
        messages: r.messages,
        priced: priceForModel(r.model) !== null,
      };
    });
    models.sort((a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens);

    // Scope meta. The project is NOT in this query any more: it used to be
    // `MAX(project)` here and an arbitrary group row's `m.project` in
    // `sessions()`, and the two disagreed for 100 sessions — see
    // `dominantProject`, which both now go through.
    const scope = this.db
      .query(
        // PROVIDER-BLIND, `sessionDetail`'s ruling (second of its three).
        `SELECT MIN(timestamp) AS firstActivity,
                MAX(timestamp) AS lastActivity,
                GROUP_CONCAT(DISTINCT host) AS hosts
         FROM messages WHERE session_id = ?`,
      )
      .get(sessionId) as {
      firstActivity: string;
      lastActivity: string;
      hosts: string | null;
    };

    const metaRow = this.db
      .query(
        `SELECT title, custom_title AS customTitle, created_at AS createdAt
           FROM session_meta WHERE session_id = ?`,
      )
      .get(sessionId) as {
      title: string | null;
      customTitle: string | null;
      createdAt: string;
    } | null;
    const project = this.sessionProject(sessionId);
    const picked = metaRow
      ? pickDisplayName(metaRow.customTitle, metaRow.title, this.folderNameTest())
      : null;
    const displayMeta =
      metaRow && picked?.name != null
        ? {
            title: picked.name,
            renamed: picked.renamed,
            // '' on a row a `/rename` line created before any prompt: no
            // prompt, no creation time — null, never an empty timestamp.
            createdAt: metaRow.createdAt || null,
          }
        : null;

    // Message-time hourly buckets (folded across models), like
    // hourTotalsByProject but grouped by hour alone within the session.
    const hourRows = this.db
      .query(
        // PROVIDER-BLIND, `sessionDetail`'s ruling (third of its three).
        `SELECT strftime('%Y-%m-%dT%H:00:00Z', timestamp) AS hour, model,
                ${TOKEN_SUM_SQL}
         FROM messages WHERE session_id = ? GROUP BY hour, model`,
      )
      .all(sessionId) as (GroupRow & { hour: string })[];
    const hourMap = new Map<string, SessionHour>();
    for (const r of hourRows) {
      let h = hourMap.get(r.hour);
      if (!h)
        hourMap.set(
          r.hour,
          (h = { hour: r.hour, totalTokens: 0, costUSD: 0, messages: 0 }),
        );
      h.totalTokens +=
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      h.costUSD += costForTokens(r.model, r);
      h.messages += r.messages;
    }
    const hours = [...hourMap.values()].sort((a, b) =>
      a.hour.localeCompare(b.hour),
    );

    return {
      meta: displayMeta,
      project,
      hosts: scope.hosts ? scope.hosts.split(",").filter(Boolean).sort() : [],
      firstActivity: scope.firstActivity,
      lastActivity: scope.lastActivity,
      totals,
      models,
      hours,
      skills: this.tagTotals("skill", undefined, sessionId),
      mcp: this.tagTotals("mcp", undefined, sessionId),
      agents: this.agentTypeTotals(undefined, sessionId),
    };
  }

  /**
   * The main-loop transcript files one session was parsed from, for the two
   * on-demand readers over them (`/api/session-prompts` and
   * `/api/session-tools`, which stream the same files in separate passes).
   * Pure SQL — the endpoint layer does all the filesystem work.
   *
   * Three cheap queries instead of the six-query `sessionDetail`: a LIMIT 1
   * existence probe (so "unknown session" stays a 404, distinct from "known
   * session, no readable transcript"), then the distinct `source_file`s, then
   * the any-file fallback.
   *
   * `agent_id IS NULL` is the main-loop discriminator — path shape is not:
   * legacy flat `agent-<id>.jsonl` files sit next to main transcripts, and
   * workflow agents nest as `subagents/workflows/wf_<id>/agent-<id>.jsonl`.
   *
   * Ordering is newest-activity first (`MAX(timestamp)`, not MIN: the file
   * whose activity extends latest holds the newest prompts), so a byte budget
   * spent in this order loses the OLDEST history, never the newest prompts.
   * `source_file DESC` is the deterministic tiebreak — forked/replayed files
   * can share timestamps. Several files per session is normal (fork/resume).
   */
  sessionTranscriptFiles(sessionId: string): SessionTranscriptFiles {
    // A SPLIT, NOT A STAMP: one method, three queries, two rulings.
    //
    // The probe is PROVIDER-BLIND, and it is the single most damaging
    // mis-ruling available in this whole audit. Counted in `routes.ts`: this
    // method has SIX call sites (903, 1001, 1066, 1144, 1391, 1478); five read
    // `exists` (1391 takes only `.files`), and those five turn a false one into
    // a 404 on SIX routes — `/api/session-prompts`, `/api/session-handoff`,
    // `/api/session-tools` and `/api/session-extras` directly, plus
    // `/api/session-agent` and `/api/session-agent-step` through the
    // `mainLoopFiles` helper at 1144. Stamping this query alone would make every
    // foreign session unopenable while every other read said it was there.
    const probe = this.db
      .query("SELECT 1 AS ok FROM messages WHERE session_id = ? LIMIT 1")
      .get(sessionId) as { ok: number } | null;
    if (!probe) return { exists: false, files: [], anySourceFile: null };

    // ...and BOTH file halves are CLAUDE-ONLY: these paths are handed to
    // readers that parse Claude's JSONL line format, so a foreign path is a
    // wrong answer rather than a coarse one. A known foreign session therefore
    // reports `exists: true` with an empty list — "known session, no readable
    // transcript", which is exactly the state the probe exists to distinguish.
    const rows = this.db
      .query(
        `SELECT source_file, MAX(timestamp) AS lastTs
         FROM messages
         WHERE session_id = ? AND agent_id IS NULL AND provider = 'claude'
         GROUP BY source_file
         ORDER BY lastTs DESC, source_file DESC`,
      )
      .all(sessionId) as { source_file: string }[];

    // Any file at all — including a subagent one — as an anchor the server can
    // walk up from to find the main transcript on disk (see `anySourceFile`).
    const any = this.db
      .query(
        `SELECT source_file FROM messages
          WHERE session_id = ? AND source_file IS NOT NULL AND provider = 'claude'
          LIMIT 1`,
      )
      .get(sessionId) as { source_file: string } | null;

    return {
      exists: true,
      files: rows.map((r) => r.source_file),
      anySourceFile: any?.source_file ?? null,
    };
  }

  /**
   * Which of the known providers one session's rows carry, in `PROVIDERS` order.
   *
   * The DISPATCH FACT behind the drill-down's second transcript reader: the FOUR
   * routes it serves (`/api/session-prompts`, `/api/session-tools`, and the two
   * agent routes under `agent=main`) ask it what to do when the store hands back
   * an empty (Claude-only) main-loop file list, and serve from opencode's own
   * database instead of the `no-transcript` envelope only when the answer is
   * exactly `["opencode"]`. A fifth caller — the per-agent sheet — uses it only
   * to choose between a 404 and a graceful envelope.
   *
   * EXACTLY, never "contains opencode": a list of both would mean rows of two
   * corpora filed under one session id, and the honest answer there is to keep
   * serving the Claude reader's envelope rather than to paint one provider's
   * prose over the other's numbers. No such session exists (the two id spaces do
   * not overlap — opencode's are `ses_<26>`), which is why this is a guard
   * rather than a policy.
   *
   * One `EXISTS` probe per known provider, with the session id in the predicate,
   * so each stops inside `idx_messages_session` rather than scanning a corpus.
   */
  sessionProviders(sessionId: string): string[] {
    const probe = this.db.query(
      "SELECT EXISTS(SELECT 1 FROM messages WHERE session_id = ? AND provider = ?) AS e",
    );
    return PROVIDERS.filter((p) => (probe.get(sessionId, p) as { e: number }).e === 1);
  }

  /**
   * The same main-loop transcript files, ordered EARLIEST-STARTING first
   * (`MIN(timestamp)`), for the session-list title reader (`/api/session-titles`)
   * — which head-scans ONE file per session and wants the session's ORIGINAL
   * first prompt.
   *
   * That is USUALLY the same line `session_meta.title` holds, but it is not
   * provable: the title is written first-wins in SCAN order, so for a
   * session whose segments were ingested out of order the stored title can
   * itself come from a resumed segment. Measured on this corpus: the two
   * disagree for ~9% of multi-file sessions (e.g. session 311b461f). The
   * earliest-starting file is still the right choice — it is the one answer that
   * is stable and means something ("what this session opened with"). The
   * route upgrades to that head line unless the session is renamed, or the line
   * is a PEER message the stored title is not a prefix of — the prefix test
   * applies to peer head lines only (`/api/session-titles`).
   *
   * Deliberately not `sessionTranscriptFiles` read from either end. That list is
   * ordered by each file's MAX(timestamp), so:
   *
   *   - `files[0]` is the file whose activity extends LATEST — for a resumed or
   *     forked session that is the resumed segment, whose first prompt is not
   *     what the session was about. The list would render the stored title, then
   *     visibly change its mind when the longer one landed.
   *   - `files[len - 1]` is the file whose activity ENDED first, which is not the
   *     file that STARTED first either: a long file running 09:00–15:00 sorts
   *     ahead of a short one running 10:00–11:00, so the tail is the short one.
   *
   * Same `agent_id IS NULL` main-loop discriminator as its sibling, with
   * `source_file ASC` as the deterministic tiebreak (forked/replayed files can
   * share timestamps). No existence probe: the caller iterates sessions the store
   * has just listed, and treats "no file" as simply absent from its map rather
   * than as an error. Rows predating `source_file` are excluded outright, so the
   * result never carries a null path.
   */
  sessionTranscriptFilesByStart(sessionId: string): string[] {
    const rows = this.db
      .query(
        // CLAUDE-ONLY by the session-route rule — a file-returning method, and
        // its caller head-scans each path as a Claude transcript. NO existence
        // probe here (see the header), so a foreign session simply returns no
        // file, which the caller already treats as "absent" rather than error.
        `SELECT source_file, MIN(timestamp) AS firstTs
         FROM messages
         WHERE session_id = ? AND agent_id IS NULL AND source_file IS NOT NULL
           AND provider = 'claude'
         GROUP BY source_file
         ORDER BY firstTs ASC, source_file ASC`,
      )
      .all(sessionId) as { source_file: string }[];
    return rows.map((r) => r.source_file);
  }

  /**
   * Per-session waterfall: one span for the main
   * loop (`agent_id IS NULL`) plus one per distinct subagent `agent_id`, each
   * folded across every model it used. Returns null for an empty/missing session
   * (server → 404); `main` is null when the session is 100% subagent rows.
   *
   * A single grouped query feeds it — per `(agent_id, model)` token/time sums,
   * with the agent type resolved the same way `agentTypeTotals` does it
   * (`agent_types` over the shared `AGENT_LINK_LATEST` join, which also carries
   * the skill) so a re-linked agent can't double-count its rows.
   * Folding to spans and picking each span's dominant model (max cost, like
   * delegationByModel) happens in JS: per-model rates and cache multipliers
   * can't be expressed in the GROUP BY.
   */
  sessionTimeline(sessionId: string): SessionTimeline | null {
    // THE SECOND SPLIT, and it is inside the PROJECTION rather than across
    // queries. The row set stays PROVIDER-BLIND by the session-route rule (this
    // is `/api/session-timeline`, and default-deny would 404 it for every
    // foreign session), while the two FILE columns are CLAUDE-ONLY: they exist
    // only to derive `workflowId`, which is read out of a Claude transcript
    // path. Splitting the method in two would mean scanning the same session
    // twice for one nullable string, so the scope is spelled in the CASE
    // expressions instead — `agentFileCase` carries one, `anyFile` the other.
    const rows = this.db
      .query(
        `SELECT m.agent_id AS agentId, m.model AS model,
                MIN(m.timestamp) AS startIso, MAX(m.timestamp) AS endIso,
                ${TOKEN_SUM_SQL_M},
                ${agentFileCase("m.source_file", "m.provider")} AS agentFile,
                MAX(CASE WHEN m.provider = 'claude' THEN m.source_file END) AS anyFile,
                COALESCE(t.agent_type, l.agent_type) AS agentType, l.skill AS skill
         FROM messages m
         LEFT JOIN agent_types t ON t.agent_id = m.agent_id
         LEFT JOIN ${AGENT_LINK_LATEST} l
           ON l.agent_id = m.agent_id
         WHERE m.session_id = ?
         GROUP BY m.agent_id, m.model`,
      )
      .all(sessionId) as (Omit<GroupRow, "k"> & {
      agentId: string | null;
      startIso: string;
      endIso: string;
      agentType: string | null;
      skill: string | null;
      agentFile: string | null;
      anyFile: string | null;
    })[];
    if (!rows.length) return null;

    interface Acc {
      agentId: string | null;
      agentType: string | null;
      skill: string | null;
      startIso: string;
      endIso: string;
      costUSD: number;
      totalTokens: number;
      messages: number;
      model: string; // running dominant (max-cost) model
      bestCost: number;
      // Source-file resolution, folded across the span's per-model rows: the
      // greatest agent-<id>.jsonl path seen (the subagent's own transcript) and,
      // as a fallback, the greatest path of any kind. Only `workflowId` is
      // published from them — the paths never leave the store.
      agentFile: string | null;
      anyFile: string | null;
    }
    // agent_id NULL is the main loop; this sentinel key can't collide with a real
    // agent id (it isn't a valid UUID and carries the NUL escape, never a byte).
    const MAIN_KEY = "\u0000main";
    const accs = new Map<string, Acc>();
    for (const r of rows) {
      const key = r.agentId ?? MAIN_KEY;
      const cost = costForTokens(r.model, r);
      const tokens =
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      let a = accs.get(key);
      if (!a) {
        accs.set(
          key,
          (a = {
            agentId: r.agentId,
            agentType: r.agentType,
            skill: r.skill,
            startIso: r.startIso,
            endIso: r.endIso,
            costUSD: 0,
            totalTokens: 0,
            messages: 0,
            model: r.model,
            bestCost: -Infinity,
            agentFile: null,
            anyFile: null,
          }),
        );
      }
      if (r.agentFile && (!a.agentFile || r.agentFile > a.agentFile))
        a.agentFile = r.agentFile;
      if (r.anyFile && (!a.anyFile || r.anyFile > a.anyFile)) a.anyFile = r.anyFile;
      a.costUSD += cost;
      a.totalTokens += tokens;
      a.messages += r.messages;
      if (r.startIso < a.startIso) a.startIso = r.startIso;
      if (r.endIso > a.endIso) a.endIso = r.endIso;
      // Dominant model = max cost; tie-break by model id so equal-cost (e.g. all
      // unpriced) spans resolve deterministically.
      if (cost > a.bestCost || (cost === a.bestCost && r.model < a.model)) {
        a.model = r.model;
        a.bestCost = cost;
      }
    }

    const toSpan = (a: Acc): TimelineSpan => ({
      agentId: a.agentId,
      agentType: a.agentType,
      skill: a.skill,
      model: a.model,
      startIso: a.startIso,
      endIso: a.endIso,
      costUSD: a.costUSD,
      totalTokens: a.totalTokens,
      messages: a.messages,
      workflowId: workflowIdFromPath(a.agentFile ?? a.anyFile),
    });

    const mainAcc = accs.get(MAIN_KEY);
    const agents = [...accs.values()]
      .filter((a) => a.agentId !== null)
      .map(toSpan)
      .sort(
        (x, y) =>
          x.startIso.localeCompare(y.startIso) ||
          (x.agentId! < y.agentId! ? -1 : 1),
      );
    return { main: mainAcc ? toSpan(mainAcc) : null, agents };
  }

  /**
   * Every usage row of one session, raw and ascending by timestamp, for the
   * per-prompt cost buckets `/api/session-prompts` attaches.
   *
   * This is DELIBERATELY the one raw-rows method on the store: every other
   * drill-down aggregates in SQL. Bucketing rows into `[prompt[i], prompt[i+1])`
   * windows cannot be a GROUP BY — the boundaries are prompt timestamps read out
   * of transcript files, not anything the DB knows — so the rows have to cross
   * into JS. It stays affordable because it is session-scoped (`idx_messages_session`;
   * the largest real session is 3,277 rows, ~7ms) and narrow (no ids/paths/prose).
   *
   * `ORDER BY timestamp` uses SQLite's byte compare on the normalized ISO
   * strings — the same ordering the server's merge walk assumes.
   */
  sessionMessageRows(sessionId: string): SessionMessageRow[] {
    return this.db
      .query(
        // PROVIDER-BLIND by the session-route rule: these rows are bucketed
        // into ONE session's per-prompt costs and never summed across sessions,
        // so they describe the session being viewed and nothing wider.
        `SELECT timestamp, model, agent_id AS agentId,
                ${TOKEN_COLS_SQL}
         FROM messages WHERE session_id = ?
         ORDER BY timestamp ASC`,
      )
      .all(sessionId) as SessionMessageRow[];
  }

  /**
   * The transcript file to read ONE subagent's prompt/result out of, or null
   * when the session has no rows for that agent id (the server turns that into
   * a 404 — the query doubles as the session-membership check, since 4 agent
   * ids recur across sessions).
   *
   * Same agent-file-preferring resolution as `sessionTimeline`: the subagent's
   * own `agent-<id>.jsonl` if any of its rows were read from one, otherwise any
   * file its rows came from — for a handful of agents that is the parent's main
   * transcript, which the server can still filter by `agentId`.
   */
  sessionAgentSourceFile(sessionId: string, agentId: string): string | null {
    const r = this.db
      .query(
        // CLAUDE-ONLY by the session-route rule: it returns a path a reader
        // parses as a Claude transcript. The `COUNT(*)` doubles as this
        // method's membership check, so scoping it is what turns "a foreign
        // agent" into null (-> a 404) rather than into a foreign path.
        `SELECT ${agentFileCase()} AS agentFile,
                MAX(source_file) AS anyFile, COUNT(*) AS n
         FROM messages
         WHERE session_id = ? AND agent_id = ? AND provider = 'claude'`,
      )
      .get(sessionId, agentId) as
      | { agentFile: string | null; anyFile: string | null; n: number }
      | null;
    if (!r || !r.n) return null;
    return r.agentFile ?? r.anyFile;
  }

  /**
   * Does this session hold rows for this agent — whatever provider wrote them?
   *
   * The membership half of `sessionAgentSourceFile`, split out because that
   * method answers TWO questions with one null and only one of them is about
   * Claude. Its `COUNT(*)` is provider-scoped on purpose (the path it returns is
   * parsed as Claude JSONL), so for an opencode session it answers "no such
   * agent" to an agent the session plainly has — 25 of 78 live opencode sessions
   * draw subagent bars whose sheet then 404s. The routes ask this before turning
   * a missing file into a 404, so an agent that EXISTS gets an envelope and one
   * that does not still gets the wrong-request status.
   */
  sessionHasAgent(sessionId: string, agentId: string): boolean {
    const r = this.db
      .query(
        "SELECT 1 AS ok FROM messages WHERE session_id = ? AND agent_id = ? LIMIT 1",
      )
      .get(sessionId, agentId) as { ok: number } | null;
    return r !== null;
  }

  /**
   * The same resolution as `sessionAgentSourceFile`, for EVERY subagent of a
   * session in one query — the bulk source for the timeline's per-bar prompt
   * snippets, which would otherwise be one query (and one endpoint round-trip)
   * per bar.
   *
   * Only agents whose OWN `agent-<id>.jsonl` was found are returned: the
   * snippet reader head-scans each file, and the fallback file is the parent's
   * main transcript, which is up to ~100 MB and would have to be streamed in
   * full to find one agent's opening line. A missing snippet is a non-event on
   * the bar (it keeps its type label), so paying that is not worth it.
   */
  sessionAgentFiles(sessionId: string): { agentId: string; file: string }[] {
    return this.db
      .query(
        // CLAUDE-ONLY by the session-route rule — same file contract as
        // `sessionAgentSourceFile`, batched.
        `SELECT agent_id AS agentId, ${agentFileCase()} AS file
         FROM messages
         WHERE session_id = ? AND agent_id IS NOT NULL AND provider = 'claude'
         GROUP BY agent_id
         HAVING file IS NOT NULL`,
      )
      .all(sessionId) as { agentId: string; file: string }[];
  }

  /**
   * `sessionAgentFiles` BATCHED over `(session, agent)` PAIRS — the live panel's
   * source for which file each live subagent's newest sentence may be read from.
   *
   * SAME RULE, deliberately not a second one: the agent's own `agent-*.jsonl`
   * (`agentFileCase`) or no row at all (`HAVING file IS NOT NULL`). A bare
   * `MAX(source_file)` would be the WRONG value rather than a coarser one — an
   * agent's rows can appear in its parent's transcript (inline sidechain lines
   * carry `agent_id` inside the parent's file) and in a flat project-level path,
   * and tail-reading the parent's transcript would print the MAIN LOOP's newest
   * sentence on the agent's row as the agent's own. A fallback ladder can cover
   * a missing sentence; nothing covers a wrong one.
   *
   * PAIRS, NOT SESSIONS, and that is the whole reason this exists beside the
   * per-session method: the caller already knows which agents are live (they are
   * `liveSessionAgents`' own output, bounded by `agentWindowMs`), so re-grouping
   * every row of every live session — including the days-idle ghosts whose
   * agents the window already threw away — buys nothing. The row-value
   * `IN (VALUES …)` keeps the pair intact for the reason `liveSessionAgents`
   * gives: joining on `agent_id` alone would silently merge a repeat.
   *
   * THE COST IS THE SESSIONS' SIZE, NOT THE PAIR COUNT, and that is worth
   * saying because the shape suggests otherwise. `EXPLAIN QUERY PLAN` on the
   * production database is `SEARCH messages USING INDEX idx_messages_session
   * (session_id=?)` + `USE TEMP B-TREE FOR GROUP BY`: the pair list seeks by
   * SESSION and the agent half is a filter, so each distinct session in the
   * list is walked whole. Measured (2026-08-08, 338,786 rows, warm): 0.21 ms
   * for 4 pairs across 2 sessions, 0.33 ms for 8 across 3 — the shape a live
   * poll actually asks — and 26 ms for the pathological 79 pairs across the 8
   * sessions that ran agents in a whole day, several of them thousands of rows
   * long. The per-session form over those same 8 sessions is 19 ms, so batching
   * is not what bounds this; the `agentWindowMs` filter on the pairs is, by
   * keeping the SESSION count at what is live right now. (An index on
   * `agent_id` would collapse it outright. That is a migration, and this is not
   * yet a query anything waits on.)
   *
   * BOUNDED IN STATEMENTS, because it is the one part of this mechanism that
   * cannot fail soft. Everything downstream renders "no sentence" when it goes
   * wrong; a throw HERE happens inside `/api/live` and takes the whole poll —
   * every session's row, on every open browser — with it. The pair list is not
   * self-limiting: `AgentProseReader`'s 32-agent cap sheds AFTER this query, so
   * the store side is the fail-safe rather than the policy, and it is handed
   * however many agents `liveSessionAgents` found inside the window.
   *
   * The ceiling is real and it is nastier than a clean error. Measured against
   * this Bun's SQLite (3.51.0): 32,767 pairs / 65,534 binds is fine, and at
   * 32,768 pairs / 65,536 binds the bound-parameter count WRAPS — the failure
   * is `expected 0 values, received 65536`, not `too many SQL variables`, which
   * only appears far above that. An error message that names the wrong number
   * is a bad thing to meet for the first time in production.
   */
  liveAgentFiles(
    pairs: { sessionId: string; agentId: string }[],
    opts: { chunkPairs?: number } = {},
  ): { sessionId: string; agentId: string; file: string }[] {
    if (!pairs.length) return [];
    const out: { sessionId: string; agentId: string; file: string }[] = [];
    for (const chunk of chunkPairsBySession(pairs, opts.chunkPairs ?? LIVE_AGENT_FILES_CHUNK)) {
      const holes = chunk.map(() => "(?,?)").join(",");
      const params = chunk.flatMap((p) => [p.sessionId, p.agentId]);
      out.push(
        ...(this.db
          .query(
            // CLAUDE-ONLY by the session-route rule: the live panel
            // tail-reads each returned path for the agent's newest sentence,
            // which only parses as a Claude transcript. "A fallback ladder can
            // cover a missing sentence; nothing covers a wrong one" (header)
            // applies to a foreign path exactly as it applies to a parent's.
            `SELECT session_id AS sessionId, agent_id AS agentId, ${agentFileCase()} AS file
             FROM messages
             WHERE (session_id, agent_id) IN (VALUES ${holes})
               AND provider = 'claude'
             GROUP BY session_id, agent_id
             HAVING file IS NOT NULL`,
          )
          .all(...(params as never[])) as {
          sessionId: string;
          agentId: string;
          file: string;
        }[]),
      );
    }
    return out;
  }

  /**
   * Recent sessions, optionally scoped to a project, newest activity first.
   * Each carries full pricing-folded totals plus first/last activity and host.
   *
   * The grouping carries `m.project` as a KEY rather than as a bare column, so
   * the project each row shows is `dominantProject` over the same rows the fold
   * already walks — the identical rule `sessionDetail` applies, at the cost of a
   * few extra group rows (109 of ~17.4k sessions spanned more than one project
   * on the 2026-08-03 snapshot — see `dominantProject`) and
   * no extra query. Under a `project` filter every returned row is that project
   * by construction, so a project-scoped list still labels its sessions with the
   * project it is a list OF.
   */
  sessions(
    filter: {
      project?: string;
      limit?: number;
      /**
       * OPT-IN PROVIDER SCOPE, and the default is still blind.
       *
       * PR 1 ruled this list PROVIDER-BLIND by the session-route rule: it is
       * where the drill-down is reached from, and a list that hides a
       * provider's sessions makes them unreachable. That ruling holds for a
       * caller that names no provider, which is what keeps every existing
       * caller — and every saved URL — answering exactly what it did.
       *
       * What the ruling did not anticipate is a RANKED list under a switch that
       * says which corpus is on screen: a blind list sorted by spend puts
       * another provider's dollars at the top of a page the reader has pointed
       * at this one. So the switch passes its provider explicitly and gets a
       * scoped list; nothing else does, and the unreachability the rule guards
       * against needs only that some route still answers blind — this one does.
       */
      provider?: string;
    } = {},
  ): SessionSummary[] {
    // A PAGE SIZE IS AN INTEGER IN [1, SESSIONS_LIMIT_MAX], checked here rather
    // than coped with. `limit` reaches a `LIMIT ?` bind, where `50.5` is a
    // `datatype mismatch` from SQLite and a five-digit value is a fold of the
    // whole corpus; there is no reading of either that the caller meant.
    //
    // ABSENT IS STILL ABSENT, and is not validated: no limit asks for every
    // session, which is what the tests and `scripts/provider-differential.ts`'s
    // sibling reads use. Every HTTP caller passes one.
    if (filter.limit !== undefined) {
      if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > SESSIONS_LIMIT_MAX) {
        throw new RangeError(
          `sessions(): limit must be an integer in [1, ${SESSIONS_LIMIT_MAX}], got ${filter.limit}`,
        );
      }
    }
    const clauses = ["m.session_id IS NOT NULL"];
    const params: unknown[] = [];
    if (filter.project) {
      clauses.push("m.project = ?");
      params.push(filter.project);
    }
    if (filter.provider !== undefined) {
      clauses.push("m.corpus = ?");
      params.push(filter.provider);
    }
    const where = clauses.join(" AND ");
    // TOP-N BEFORE THE FOLD, when the caller asked for one.
    //
    // The list is ranked by newest activity and cut to `limit` — 50 for a bare
    // `curl`, 200 for the dashboard's project page — but the fold ran over EVERY
    // session first and threw the other ~20,800 away in JS, which is why the
    // cost grew with the corpus rather than with the page. Measured 2026-09-06
    // on the deployed copy (20,851 Claude sessions, five runs, median, SQLite's
    // default page cache): `sessions({limit: 50, provider: "claude"})` was 669
    // ms folding all and is 123 ms picking the ids first. This picks them in
    // SQL and folds only those.
    //
    // THE ORDERING KEY IS THE ONE THE JS SORT BELOW USES, tie-break included:
    // `MAX(timestamp)` descending, then `session_id` ascending. The tie-break is
    // FORWARD-DEFENSIVE rather than load-bearing today: no input distinguishes
    // it from its absence, because the `ORDER BY`'s input is a `GROUP BY
    // m.session_id` whose own order is `session_id` ascending, which is also the
    // JS fold's insertion order under a stable sort. It stays because that
    // equivalence rests on the planner's choice and SQLite does not document its
    // sorter as stable, and because the ties are real rather than hypothetical:
    // measured 2026-09-06, 17 timestamps on the deployed corpus are the newest
    // message of more than one session. They are deep, though — the first
    // corpus-wide tie is at rank 7,939, the earliest project-scoped one at rank
    // 142 — so no page anything asks for reaches one today. Forward-defensive,
    // not a bug fixed.
    const scoped = [...params];
    let inList = "";
    if (filter.limit !== undefined) {
      const top = this.db
        .query(
          `SELECT m.session_id AS id
           FROM messages m
           WHERE ${where}
           GROUP BY m.session_id
           ORDER BY MAX(m.timestamp) DESC, m.session_id ASC
           LIMIT ?`,
        )
        .all(...([...params, filter.limit] as never[])) as { id: string }[];
      if (top.length === 0) return [];
      inList = ` AND m.session_id IN (${top.map(() => "?").join(",")})`;
      scoped.push(...top.map((t) => t.id));
    }
    const rows = this.db
      .query(
        `SELECT m.session_id AS k, m.model, m.project,
                MAX(m.timestamp) AS lastActivity,
                MIN(m.timestamp) AS firstActivity,
                GROUP_CONCAT(DISTINCT m.host) AS hosts,
                sm.title AS title, sm.custom_title AS customTitle,
                ${TOKEN_SUM_SQL_M}
         FROM messages m
         LEFT JOIN session_meta sm ON sm.session_id = m.session_id
         WHERE ${where}${inList}
         GROUP BY m.session_id, m.project, m.model`,
      )
      .all(...(scoped as never[])) as (GroupRow & {
      project: string;
      lastActivity: string;
      firstActivity: string;
      hosts: string | null;
      title: string | null;
      customTitle: string | null;
    })[];

    const map = new Map<string, SessionSummary>();
    // Per-session `(project, model)` candidates for `dominantProject`, kept
    // beside the fold rather than re-queried.
    const projectRows = new Map<string, (GroupRow & { project: string })[]>();
    // `/rename` names, judged by `pickDisplayName`'s rule after the fold.
    const custom = new Map<string, string>();
    // Hosts accumulate across EVERY group row, like the timestamps and the
    // token sums beside them — `GROUP_CONCAT(DISTINCT m.host)` is distinct only
    // within its own group, and a session's groups are now `(project, model)`
    // rather than `(model)`. Reading the first row's list would drop the host of
    // a session that changed machine and project, which is the two-host case the
    // column exists to show.
    const hosts = new Map<string, Set<string>>();
    for (const r of rows) {
      const cands = projectRows.get(r.k);
      if (cands) cands.push(r);
      else projectRows.set(r.k, [r]);
      let seen = hosts.get(r.k);
      if (!seen) hosts.set(r.k, (seen = new Set<string>()));
      for (const h of (r.hosts ?? "").split(",")) if (h) seen.add(h);
      let s = map.get(r.k);
      if (!s) {
        s = {
          sessionId: r.k,
          project: r.project,
          lastActivity: r.lastActivity,
          firstActivity: r.firstActivity,
          hosts: [],
          ...(r.title ? { title: r.title } : {}),
          ...emptyTotals(),
        };
        map.set(r.k, s);
        if (r.customTitle) custom.set(r.k, r.customTitle);
      }
      if (r.lastActivity > s.lastActivity) s.lastActivity = r.lastActivity;
      if (r.firstActivity < s.firstActivity) s.firstActivity = r.firstActivity;
      s.input += r.input;
      s.output += r.output;
      s.cacheRead += r.cacheRead;
      s.cacheWrite5m += r.cacheWrite5m;
      s.cacheWrite1h += r.cacheWrite1h;
      s.totalTokens +=
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      s.costUSD += costForTokens(r.model, r);
      s.messages += r.messages;
    }
    // One folder-set read for the whole list, and none when nobody is named.
    const isFolderName = custom.size ? this.folderNameTest() : null;
    for (const [k, s] of map) {
      s.project = dominantProject(projectRows.get(k)!);
      s.hosts = [...hosts.get(k)!].sort();
      if (!isFolderName) continue;
      const { name } = pickDisplayName(custom.get(k) ?? null, s.title ?? null, isFolderName);
      if (name) s.title = name;
    }
    const sorted = [...map.values()].sort((a, b) =>
      b.lastActivity.localeCompare(a.lastActivity),
    );
    return filter.limit ? sorted.slice(0, filter.limit) : sorted;
  }

  /** Tokens attributed to models with no known price, keyed by raw model id. */
  unknownModelTokens(
    /**
     * PROVIDER-PARAMETERISED (default Claude), and this one the plan left open.
     * The argument for opening it outright is that it is an ingest-HEALTH
     * signal, which wants every row. Its actual consumer decides it: it is
     * `/api/summary`'s `unknownModel` bucket (`routes.ts`) and the CLI report
     * (`main.ts`), sitting beside `allTime`/`today`/`thisWeek` — all of which
     * are Claude by default here. An unscoped read would put a provider's whole
     * unpriced corpus into a card scoped to another one, and would do it loudly
     * (opencode models are unpriced in `pricing.ts` today, so ALL of them land
     * in this bucket). So it follows the summary it is displayed in, and the
     * switch re-points it with the rest.
     */
    provider: string = DEFAULT_PROVIDER,
  ): Map<string, number> {
    return unpricedTokens(this.modelTotalRows(provider));
  }

  /**
   * Register a prepared statement this store KEEPS, so `close()` finalizes it.
   *
   * HYGIENE, NOT THE WAL GUARANTEE — and getting that backwards is what shipped
   * a broken close once already. `db.query()` caches statements and `db.close()`
   * finalizes what is still IN that cache; a statement evicted past the cache is
   * finalized by nothing, and closing over a live statement makes
   * `sqlite3_close_v2` a DEFERRED close: the connection stays open and the WAL
   * is never checkpointed, so everything this process wrote is left in the
   * `-wal` rather than in the database beside it. Re-measured on bun 1.3.10
   * exactly at the boundary: 20 cached statements close cleanly, 21 do not (the
   * cache holds 20).
   *
   * Registering the constructor's own statements here shrinks that leak but
   * CANNOT close it, which is why `close()` no longer relies on it: this class
   * also runs ~33 ad-hoc `this.db.query(...)` reads that go through the cache
   * rather than through here, plus the open-time probes and the migrations, so
   * an ordinary `ingest` overflows 20 whatever this list holds — measured, a
   * fresh-database ingest with every one of those sites registered still left
   * its newest rows in the `-wal`. What closes it is the explicit checkpoint in
   * `close()`, which does not care how many statements are live.
   *
   * THE SYMPTOM IS SILENT, AND THAT IS THE DANGEROUS PART. A bare copy of the
   * database (`cp usage.db /tmp/x.db`, which is how anyone rehearses
   * `make backup`) OPENS FINE at production scale and is simply missing the
   * newest rows: `wal_autocheckpoint` has long since moved the bulk of the file
   * across, so the copy is short by whatever the last pass wrote — measured
   * during review on a production-shaped database, 11,700 of 11,766 messages
   * and 37 of 78 `session_meta`. Nothing announces the gap. The 4 KB copy with
   * no tables in
   * it that `test/backup.test.ts` caught is the same bug at the other end of
   * the scale — a database young enough that the autocheckpoint had never fired
   * — and it is the degenerate case, not the shape to look for.
   */
  private own<T extends { finalize(): void }>(stmt: T): T {
    this.owned.push(stmt);
    return stmt;
  }

  close(): void {
    // Finalize what this store owns — see `own`. Hygiene: it releases the
    // statements this object made, and it is not what saves the WAL.
    for (const stmt of this.owned) {
      try {
        stmt.finalize();
      } catch {
        // A statement already finalized (a double close) is not a reason to
        // leave the rest of them open.
      }
    }
    this.owned.length = 0;
    // THE WAL CHECKPOINT, and it is this line rather than the loop above.
    // `db.close()` is a `close_v2`, which defers whenever any statement is still
    // live — and with bun's 20-statement cache overflowed by the ad-hoc reads
    // (see `own`) that is the ordinary case, not the exotic one. A deferred
    // close never checkpoints, so whatever this process wrote stays in the
    // `-wal`. An explicit TRUNCATE checkpoint moves it into the main file and
    // resets it to zero bytes BEFORE the close.
    //
    // WHAT IT BUYS, stated at the strength it actually holds: when this
    // connection can drain the readers, the wal is empty at close and the main
    // file alone is a complete database — the property `test/backup.test.ts`
    // and `test/store.test.ts` pin. When another connection holds a read the
    // checkpoint YIELDS instead, the wal stays where it is, and a bare `cp` of
    // `usage.db` is self-contained only once every connection has closed. That
    // is the pre-existing multi-process reality, not a regression: the mini
    // runs `serve` against this file permanently.
    //
    // A SHORT `busy_timeout` FIRST, and it is load-bearing. The constructor sets
    // 60 seconds (see `PRAGMA busy_timeout` there) and a TRUNCATE checkpoint
    // waits on it — measured through `openStore()` against a byte copy of the
    // production database with a second connection holding a read transaction
    // for longer than the timeout, `close()` stalled 60,444 ms; at timeout 0,
    // 8 ms. The mini's `serve` holds `data/usage.db` permanently, so at 60 s
    // every CLI verb there would hang for a minute at exit waiting for a
    // checkpoint that was never going to succeed.
    //
    // ZERO WAS THE FIRST ANSWER AND THIS IS THE FOLLOW-UP PR #183 NAMED. Zero
    // buys the bounded exit and forfeits the TRANSIENT race outright: a reader
    // that lets go a moment into the close is not waited for at all, and the wal
    // stays populated until some later close or autocheckpoint drains it.
    // `CLOSE_CHECKPOINT_BUSY_TIMEOUT_MS` buys back the SHORT transients and
    // nothing beyond them.
    //
    // WHAT IT WINS AND WHAT IT DOES NOT, measured rather than reasoned — a
    // reader held in ANOTHER PROCESS and released a fixed number of ms into the
    // close (a same-process timer proves nothing: `close()` is synchronous and
    // blocks the loop the timer would fire on, so every such run reports
    // `busy: 1`). At the 150 shipped here, two sweeps, 200-row fixture:
    //
    //     releases at   30 / 60 / 90 / 120 / 140 ms -> busy 0, close 32/61/92/122/143 ms
    //     releases at  160 / 200 / 300 / 600 ms     -> busy 1, close ~152-155 ms
    //
    // So the timeout wins a reader that is gone WITHIN the timeout and loses
    // every other one, at a bounded cost of ~155 ms. It does not "wait out a
    // reader on its way out" in any wider sense — an earlier version of this
    // comment cited a 300 ms reader as the case it wins, and 300 ms is on the
    // losing side of the line. The value is a floor on the transients it can
    // catch, not a bet on any particular reader's exit; what makes it right is
    // the other end, which is measured too: the persistent-reader case — the one
    // no wait can ever win, and the mini's `serve` is exactly that — costs a
    // sixth of a second instead of the constructor's minute.
    //
    // BUSY IS STILL ACCEPTED AND NEVER RETRIED. The timeout changes how long one
    // attempt waits, not how many there are; a checkpoint that comes back
    // `busy: 1` leaves the wal where it is, exactly as before. The connection is
    // closing, so there is nothing to restore the old value for.
    try {
      // INSIDE the try with the checkpoint, not before it: `close()` is the one
      // method every caller runs in a `finally`, and it must not grow a throw
      // path. A connection that refuses the timeout is one that would refuse the
      // checkpoint too, and the handling is the same either way.
      this.db.exec(`PRAGMA busy_timeout = ${CLOSE_CHECKPOINT_BUSY_TIMEOUT_MS};`);
      // `.get()` rather than `exec`, because a BUSY checkpoint does not throw —
      // it RETURNS `{ busy: 1, log, checkpointed }`, which `exec` discarded.
      // Observed here so `lastCheckpoint` can say which of the two outcomes
      // above this close got, instead of the catch below being asked to stand
      // for a failure it never sees.
      this.lastCheckpoint =
        (this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as CheckpointResult | null) ??
        null;
    } catch {
      // The remaining failure, and it is a THROW rather than a busy row:
      // `openReadOnly`'s handle, where SQLite answers "attempt to write a
      // readonly database" (measured). That store prepares no statements and
      // writes nothing, so it has no WAL frames of its own to flush and nothing
      // to lose by skipping this.
      this.lastCheckpoint = null;
    }
    this.db.close();
  }

  /**
   * A store bound to an existing database, opened READ-ONLY and WITHOUT running
   * migrations — the shape a one-shot script needs against `data/usage.db`.
   *
   * The constructor cannot serve this: it opens with `create: true` and calls
   * `migrate()`, and running migrations from an acceptance script against the
   * production database is exactly the thing `make backup` exists to make
   * deliberate. So the object is built without it, and the price is stated in the
   * return TYPE rather than in a comment: only the query methods listed here are
   * present, and every writer — whose prepared statements the constructor would
   * have made — is unreachable through it instead of throwing at the first call.
   *
   * Read-only first, then read-write on failure, for the reason
   * `scripts/backfill-search.ts:openForReading` documents at length: a
   * `readonly: true` connection cannot create the `-shm` file a WAL-headered
   * database wants, so it fails outright on a copy taken without its sidecars.
   * Read-only is the belt, not the guarantee — not opening a writer is.
   *
   * The fallback is fenced on the file EXISTING, because `{ readonly: true }`
   * throws on a missing file too and `new Database(path)` then CREATES it: a
   * script pointed at a typo'd path got an empty database and passed every corpus
   * assertion against zero rows. A missing file is an argument error, not a
   * sidecar problem.
   */
  static openReadOnly(path: string): ReadOnlyStore {
    const store = Object.create(SqliteStore.prototype) as SqliteStore;
    let db: Database;
    try {
      db = new Database(path, { readonly: true });
    } catch (err) {
      if (!existsSync(path)) throw new Error(`no database at ${path}`, { cause: err });
      db = new Database(path);
    }
    (store as unknown as { db: Database }).db = db;
    // `Object.create` skips the field initializers, so the owned-statement list
    // has to be set here too — `close()` is in `ReadOnlyStore` and iterates it.
    // Empty is the truth for this shape: it prepares no statements of its own.
    (store as unknown as { owned: Array<{ finalize(): void }> }).owned = [];
    // ...AND SO DOES `lastCheckpoint`, for the same reason and one PR's worth of
    // foresight. `close()` assigns it on every path, so today the only window in
    // which this object could hand out `undefined` where its type says
    // `CheckpointResult | null` is before its own close. That window is exactly
    // the size of the day someone adds `lastCheckpoint` to `ReadOnlyStore`'s
    // `Pick` below — at which point a caller reading it before closing gets an
    // `undefined` the type forbids, from a field initializer `Object.create`
    // never ran. Two words now, or a type lie later. (Named follow-up, PR #183.)
    (store as unknown as { lastCheckpoint: CheckpointResult | null }).lastCheckpoint = null;
    return store;
  }
}

/**
 * The read-only slice of `SqliteStore` — what `openReadOnly` can safely offer.
 *
 * Every member reads through `this.db` alone. Adding one here is a claim that it
 * does; check before you do, because the object has no prepared statements and no
 * host.
 */
export type ReadOnlyStore = Pick<
  SqliteStore,
  // NOT `db`: the connection is a writer's handle, `db.run` reaches every table,
  // and including it made the whole point of this type — that a writer is
  // unreachable rather than merely unused — a comment instead of a check.
  | "close"
  | "messageTextRows"
  | "planPathRows"
  | "planSessionAggregates"
  | "sessionPromptTitles"
  | "sessionDisplayNames"
  | "sessionNames"
  | "planDispatches"
  | "planDispatchSpend"
  | "planVerdictTimes"
  | "pipelineLedgerInput"
  // Added for `scripts/provider-differential.ts`, which has to call EVERY read
  // affected by the provider audit against a frozen copy of the production
  // database. Each was checked against the rule above — they read through
  // `this.db` alone and touch no prepared statement and no `this.host`.
  //
  // `count()` is deliberately NOT here and cannot be: it is the one read served
  // by a PREPARED STATEMENT (`countStmt`), which only the constructor makes, so
  // it would throw on this object rather than merely be unavailable.
  | "hostHistogram"
  | "grandTotals"
  | "dayTotals"
  | "projectTotals"
  | "agentTypeTotals"
  | "tagTotals"
  | "campaignUsage"
  | "sessionsWithImplementerDispatch"
  | "metricsRows"
  | "lastMessageByHost"
  | "totalsForDate"
  | "totalsSince"
  | "usageSince"
  | "usageBetween"
  | "messageCountBetween"
  | "firstMessageIso"
  | "recentByProjectModel"
  | "recentByModelBuckets"
  | "activityRows"
  | "delegationByModel"
  | "projectSummaries"
  | "dayTotalsFor"
  | "hourTotalsByProject"
  | "modelSplit"
  | "sessionOrigin"
  | "sessionActivitySpans"
  | "sessionsWithUsage"
  | "liveSessionAgents"
  | "sessionsLastProse"
  | "sessionUsageBetween"
  | "sessionProject"
  | "sessionPromptTitle"
  | "sessionDetail"
  | "sessionTranscriptFiles"
  | "sessionTranscriptFilesByStart"
  | "sessionTimeline"
  | "sessionMessageRows"
  | "sessionAgentSourceFile"
  | "sessionAgentFiles"
  | "liveAgentFiles"
  | "sessions"
  | "unknownModelTokens"
>;
