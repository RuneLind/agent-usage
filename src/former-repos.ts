import type { Database } from "bun:sqlite";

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
}

/**
 * Give a moved checkout's stored ledger rows from before the move the old repo's
 * key. They were stored under the checkout path, which now means the new repo.
 * Only rows with exactly that key: extraction folds a worktree onto its checkout.
 * A confirmation goes by its merge time; one with none is left. A second run
 * changes nothing. The caller owns the transaction.
 */
export function rekeyFormerRepo(db: Database, path: string, { slug, until }: FormerRepo): RekeyCounts {
  const before = (column: string) => `julianday(${column}) < julianday(?3)`;
  const run = (sql: string) => db.query(sql).run(slug, path, until).changes;
  const confirmations = run(`UPDATE OR IGNORE merge_confirm SET project = ?1 WHERE project = ?2 AND ${before("merged_at")}`);
  // What is left has a row under the old key already, which GitHub or an export gave.
  db.query(`DELETE FROM merge_confirm WHERE project = ?1 AND julianday(merged_at) < julianday(?2)`).run(path, until);
  return {
    eventRepo: run(`UPDATE pipeline_event SET repo = ?1 WHERE repo = ?2 AND ${before("timestamp")}`),
    eventProject: run(`UPDATE pipeline_event SET project = ?1 WHERE project = ?2 AND ${before("timestamp")}`),
    confirmations,
  };
}
