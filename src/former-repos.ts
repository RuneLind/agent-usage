import { canonRepoKey } from "./pipeline-ledger";

/** The repo a checkout held before it moved to another one — see `SyncConfig.formerRepos`. */
export interface FormerRepo {
  /** The old `owner/repo`. */
  slug: string;
  /** When the checkout moved to its new repo: work before this instant was the old repo's. */
  until: string;
}

/** Checkout path → its former repo. */
export type FormerRepos = Readonly<Record<string, FormerRepo>>;

/**
 * The repo key a stored PATH key meant at `iso`: the former slug for a key in a
 * moved checkout (its worktrees included) before the move, else the key itself.
 * PR numbers start at 1 in the new repo, so without the split the old repo's #13
 * and the new one's #13 are one ledger key. A slug key already names its repo and
 * is never re-read, nor is a key with no time. Undefined when no checkout moved.
 */
export function formerRepoKeyer(
  former: FormerRepos | undefined,
): ((repo: string, iso: string | null | undefined) => string) | undefined {
  const moved = Object.entries(former ?? {}).map(([path, f]) => ({
    path,
    roots: new Set([path]),
    slug: f.slug,
    untilMs: Date.parse(f.until),
  }));
  if (!moved.length) return undefined;
  const memo = new Map<string, (typeof moved)[number] | null>();
  return (repo, iso) => {
    if (!iso) return repo;
    let hit = memo.get(repo);
    if (hit === undefined) {
      hit = moved.find((m) => canonRepoKey(repo, undefined, m.roots) === m.path) ?? null;
      memo.set(repo, hit);
    }
    return hit && Date.parse(iso) < hit.untilMs ? hit.slug : repo;
  };
}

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
