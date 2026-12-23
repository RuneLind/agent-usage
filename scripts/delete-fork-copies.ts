// One-shot delete of the opencode usage rows that are a fork's copies.
//
//   make delete-fork-copies                  # print the plan; safe while serve runs
//   make stop                                # the serve job, and anything else that ingests
//   make backup
//   make delete-fork-copies ARGS=--delete
//   make start
//
// opencode forks a session by copying its messages under new ids. The reader
// skips the copies now (`isForkCopy`, src/opencode-ingest.ts); this removes the
// ones it stored before. Deploy that reader first, or the next full read stores
// them again.
//
// WHAT IS A COPY is read from the opencode database, through the same
// `readOpencodeUsage` the ingest runs: `messages` holds neither a session's
// creation time nor a fork's parent.
//
// A COPY IS DELETED ONLY WHILE ITS ORIGINAL IS STORED. The original is another
// stored row that the reader keeps (so no copy vouches for another), from
// another opencode session, equal in every column of `CONTENT`. One original
// covers one copy per fork, so two equal rows in a fork need two originals. A
// copy with no such match is listed and kept, though its original can be stored:
// one that finished after the fork has other token counts, and one whose session
// opencode has deleted is not in the read.
//
// Only `messages` rows go. `message_tags` never holds an opencode message, the
// totals are views, and `/metrics` counts Claude rows only, so no Prometheus
// counter falls. `session_meta` and `session_files` stay: they describe the
// fork, which has turns of its own.

import type { Database } from "bun:sqlite";
import { opencodeSource, openStore } from "../src/main";
import { OPENCODE_PROVIDER, readOpencodeUsage, type OpencodeReadResult } from "../src/opencode-ingest";
import type { UsageRow } from "../src/parse";
import { costForTokens } from "../src/pricing";
import { checkCursors, openForReading, prepareBackfill } from "./backfill-search";
import { refuseIfServeUp, servePort, serveRunning, type ServeCheck } from "./rederive-api-request";

const HELP = `Usage: bun run scripts/delete-fork-copies.ts --config claude-usage.json [--db PATH] [--delete]

Lists the stored opencode usage rows that a session fork copied from another
session, with the original each one repeats. Writes nothing without --delete.

  --config PATH  the config naming the opencode database (opencodeDb); required
  --db PATH      the dashboard database, when not the config's
  --delete       delete the listed rows. Run \`make stop\` and \`make backup\`
                 first: only a backup can undo it. Refused while serve runs.
  --help         this text`;

/** What makes two stored rows the same model call. `project` can differ: v2 keys it by session. */
const CONTENT = [
  "timestamp", "model", "host", "input", "output", "cache_read", "cache_write_5m", "cache_write_1h",
] as const;

interface StoredRow {
  message_id: string;
  session_id: string;
  timestamp: string;
  model: string;
  host: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
}

export interface Plan {
  remove: { copy: StoredRow; original: StoredRow }[];
  /** Stored copies no original was matched to; see the header for the two ways one can still be stored. */
  keep: StoredRow[];
  /** Copies the opencode database holds and the store does not. */
  notStored: number;
}

/** The opencode session a row's message is in; `sessionId` is the root it is filed under. */
const ownSession = (r: UsageRow) => r.agentId ?? r.sessionId;
const contentKey = (r: StoredRow) => CONTENT.map((c) => r[c]).join("|");

const usd = (r: StoredRow) =>
  costForTokens(r.model, {
    input: r.input,
    output: r.output,
    cacheRead: r.cache_read,
    cacheWrite5m: r.cache_write_5m,
    cacheWrite1h: r.cache_write_1h,
  });

export function planForkCopies(db: Database, read: Pick<OpencodeReadResult, "rows" | "forkCopies">): Plan {
  const stored = new Map(
    (
      db
        .query(`SELECT message_id, session_id, ${CONTENT.join(", ")} FROM messages WHERE provider = ? AND request_id = ''`)
        .all(OPENCODE_PROVIDER) as StoredRow[]
    ).map((r) => [r.message_id, r]),
  );
  const originals = new Map<string, { row: StoredRow; session: string | null }[]>();
  for (const r of read.rows) {
    const row = stored.get(r.messageId);
    if (!row) continue;
    const key = contentKey(row);
    const at = originals.get(key);
    if (at) at.push({ row, session: ownSession(r) });
    else originals.set(key, [{ row, session: ownSession(r) }]);
  }
  const plan: Plan = { remove: [], keep: [], notStored: 0 };
  const used = new Map<string, number>();
  for (const c of read.forkCopies) {
    const copy = stored.get(c.messageId);
    if (!copy) {
      plan.notStored++;
      continue;
    }
    const own = ownSession(c);
    const key = contentKey(copy);
    const perFork = `${own}|${key}`;
    const n = used.get(perFork) ?? 0;
    const original = originals.get(key)?.filter((o) => o.session !== own)[n];
    if (!original) {
      plan.keep.push(copy);
      continue;
    }
    used.set(perFork, n + 1);
    plan.remove.push({ copy, original: original.row });
  }
  return plan;
}

const total = (rows: StoredRow[]) => `${rows.length} rows, $${rows.reduce((s, r) => s + usd(r), 0).toFixed(2)}`;

export function planLines(p: Plan): string[] {
  const copies = p.remove.map((r) => r.copy);
  const by = (name: string, of: (r: StoredRow) => string) =>
    [...Map.groupBy(copies, of)].map(([k, rows]) => `  ${name} ${k}: ${total(rows)}`);
  return [
    ...p.remove.map(
      ({ copy, original }) =>
        `  ${copy.timestamp} ${copy.model} $${usd(copy).toFixed(4)}  ${copy.message_id} (${copy.session_id})` +
        ` copies ${original.message_id} (${original.session_id})`,
    ),
    `Copies whose original is stored: ${total(copies)}`,
    ...by("model", (r) => r.model),
    ...by("session", (r) => r.session_id),
    `Kept, no matching original: ${total(p.keep)}`,
    ...p.keep.map((r) => `  ${r.timestamp} ${r.model} $${usd(r).toFixed(4)}  ${r.message_id} (${r.session_id})`),
    `Copies in the opencode database that are not in the store: ${p.notStored}`,
  ];
}

/**
 * Plan and delete in one `BEGIN IMMEDIATE` transaction, so what is deleted was
 * checked against the rows under the lock. `assertIdle` runs before the first
 * write and after the last, and any throw rolls everything back.
 */
export function deleteForkCopies(
  db: Database,
  read: Pick<OpencodeReadResult, "rows" | "forkCopies">,
  assertIdle: () => void,
): Plan {
  return db
    .transaction(() => {
      assertIdle();
      const plan = planForkCopies(db, read);
      const del = db.query("DELETE FROM messages WHERE message_id = ? AND request_id = '' AND provider = ?");
      for (const { copy } of plan.remove) del.run(copy.message_id, OPENCODE_PROVIDER);
      assertIdle();
      return plan;
    })
    .immediate();
}

export function run(
  argv: string[],
  log: (line: string) => void = console.log,
  serveCheck: ServeCheck = serveRunning,
): void {
  if (argv.includes("--help")) return log(HELP);
  const apply = argv.includes("--delete");
  const { args, cfg, dbPath, cursorsBefore } = prepareBackfill(argv.filter((a) => a !== "--delete"));
  if (args.roots.length || args.force) throw new Error("--root and --force mean nothing here");
  // Missing, or a database of something else: `openStore` would create the
  // schema in it, and the delete would report 0 rows as a clean run.
  if (!cursorsBefore.columns.length) throw new Error(`no dashboard database at ${dbPath}`);
  const source = opencodeSource(cfg);
  if (!source) throw new Error("needs --config naming an opencodeDb: a copy is recognised from the opencode database");
  const idle = (when: string) => refuseIfServeUp(serveCheck, dbPath, servePort(), when);
  if (apply) idle("to delete");

  // A full read: a copy can sit anywhere behind the ingest's watermark.
  const read = readOpencodeUsage(source.path, { host: source.host });
  log(`${apply ? "" : "Dry run: "}fork copies in ${dbPath}, read against ${source.path}`);
  if (!apply) {
    const db = openForReading(dbPath);
    try {
      for (const line of planLines(planForkCopies(db, read))) log(line);
    } finally {
      db.close();
    }
    log("Dry run: nothing written. To delete: `make stop`, `make backup`, then run again with --delete");
    return;
  }
  const store = openStore(dbPath, cfg, null);
  try {
    const before = store.countByProvider(OPENCODE_PROVIDER);
    const plan = deleteForkCopies(store.db, read, () => idle("inside the delete transaction; nothing was written"));
    for (const line of planLines(plan)) log(line);
    log(`Deleted. opencode rows: ${before} before, ${store.countByProvider(OPENCODE_PROVIDER)} after`);
    const cursors = checkCursors(cursorsBefore, store.db);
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
    console.error(`delete-fork-copies: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
