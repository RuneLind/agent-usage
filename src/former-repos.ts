import type { Database } from "bun:sqlite";
import type { GitCommit } from "./merge-confirm";
import { ledgerRepoCanon } from "./pipeline-ledger";

/** The repo a checkout held before it moved to another one — see `SyncConfig.formerRepos`. */
export interface FormerRepo {
  /** The old `owner/repo`. */
  slug: string;
  /** When the checkout moved to its new repo: work before this instant was the old repo's. */
  until: string;
}

/** Checkout path → its former repo. */
export type FormerRepos = Readonly<Record<string, FormerRepo>>;

/** `repoPaths` without any former slug as a key: an alias would fold it back onto the checkout. */
export function withoutFormerSlugs(
  repoPaths: Record<string, string> | undefined,
  former: FormerRepos | undefined,
): Record<string, string> | undefined {
  const slugs = new Set(Object.values(former ?? {}).map((f) => f.slug.toLowerCase()));
  if (!repoPaths || !slugs.size) return repoPaths;
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(repoPaths)) if (!slugs.has(k.toLowerCase())) out[k] = v;
  return out;
}

/** The rows one `rekeyFormerRepo` moved, per column it changed. */
export interface RekeyCounts {
  eventRepo: number;
  eventProject: number;
  confirmations: number;
  /** Confirmations deleted, because both keys had one for the PR. */
  dropped: number;
  /** The new PRs whose confirmation got its commit's date. */
  redated: number[];
}

/**
 * The stored keys the ledger reads as the checkout `path`: itself, its worktrees,
 * and its aliases. Extraction folds most of them, not all (`<checkout>-wt-x #318`),
 * and a row left under one would fold onto the new repo.
 */
function checkoutKeys(db: Database, path: string, aliases: Map<string, string>): string[] {
  const keys = (sql: string) => (db.query(sql).values() as [string][]).map(([k]) => k);
  const repos = keys("SELECT DISTINCT repo FROM pipeline_merge_event WHERE repo IS NOT NULL");
  const projects = [path, ...keys("SELECT DISTINCT project FROM pipeline_merge_event WHERE project IS NOT NULL")];
  const canon = ledgerRepoCanon(aliases, projects, repos, projects);
  return keys(`SELECT repo FROM pipeline_event WHERE repo LIKE '/%' UNION
               SELECT project FROM pipeline_event WHERE project LIKE '/%' UNION
               SELECT project FROM merge_confirm WHERE project LIKE '/%'`).filter((k) => canon(k) === canon(path));
}

/** GitHub's merge time over a commit's date over none, as the store's upsert ranks them. */
const dateRank = (row: string) =>
  `(CASE WHEN ${row}.merged_at IS NULL THEN 0 WHEN ${row}.merged_at_approx = 1 THEN 1 ELSE 2 END)`;

/**
 * Give a moved checkout's stored ledger rows from before the move the old repo's
 * key. They were stored under the checkout path, which now means the new repo. A
 * confirmation goes by its merge time; one with none is left. Where the old key has
 * one for the PR too, the better dated of the two stays. A second run changes
 * nothing. The caller owns the transaction.
 *
 * A new PR can hold the date of the old PR with its number. `commits` are the
 * checkout's from after the move: a confirmation of one of them that is dated
 * before the move gets its commit's date, and so stays. That date is approximate
 * (`merged_at_approx`), so the refresh asks GitHub for the exact one.
 */
export function rekeyFormerRepo(
  db: Database,
  path: string,
  { slug, until }: FormerRepo,
  aliases: Map<string, string> = new Map(),
  commits: readonly GitCommit[] = [],
): RekeyCounts {
  const counts: RekeyCounts = { eventRepo: 0, eventProject: 0, confirmations: 0, dropped: 0, redated: [] };
  const redate = db.query(
    `UPDATE merge_confirm SET merged_at = ?1, merged_at_approx = 1
      WHERE project = ?2 AND sha = ?3 AND julianday(merged_at) < julianday(?4) RETURNING pr_number`,
  );
  for (const key of checkoutKeys(db, path, aliases)) {
    for (const c of commits) {
      if (c.committedAt) counts.redated.push(...(redate.values(c.committedAt, key, c.sha, until) as [number][]).map(([n]) => n));
    }
    const move = (table: string, column: string, time: string, or = "") =>
      db
        .query(`UPDATE ${or} ${table} SET ${column} = ?1 WHERE ${column} = ?2 AND julianday(${time}) < julianday(?3)`)
        .run(slug, key, until).changes;
    counts.eventRepo += move("pipeline_event", "repo", "timestamp");
    counts.eventProject += move("pipeline_event", "project", "timestamp");
    counts.dropped += db
      .query(
        `DELETE FROM merge_confirm AS o WHERE project = ?1 AND EXISTS (
           SELECT 1 FROM merge_confirm c WHERE c.project = ?2 AND c.pr_number = o.pr_number
              AND julianday(c.merged_at) < julianday(?3) AND ${dateRank("c")} > ${dateRank("o")})`,
      )
      .run(slug, key, until).changes;
    counts.confirmations += move("merge_confirm", "project", "merged_at", "OR IGNORE");
    counts.dropped += db
      .query("DELETE FROM merge_confirm WHERE project = ?1 AND julianday(merged_at) < julianday(?2)")
      .run(key, until).changes;
  }
  counts.redated.sort((a, b) => a - b);
  return counts;
}
