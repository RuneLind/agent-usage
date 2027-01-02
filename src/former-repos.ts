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
 * moved checkout before the move, else the key itself. PR numbers start at 1 in
 * the new repo, so without the split the old repo's #13 and the new one's #13 are
 * one ledger key. `canon` is the ledger's own canonicalization, which decides what
 * is in the checkout: its worktrees and aliases are, a sibling repo `<checkout>-x`
 * is not. A slug key already names its repo and is never re-read, nor is a key
 * with no time. `at` is an ISO time or epoch ms.
 */
export function formerRepoKeyer(
  former: FormerRepos,
  canon: (repo: string) => string,
): (repo: string, at: string | number | null | undefined) => string {
  const moved = new Map(
    Object.entries(former).map(([path, f]) => [canon(path), { slug: f.slug, untilMs: Date.parse(f.until) }]),
  );
  const memo = new Map<string, { slug: string; untilMs: number } | null>();
  return (repo, at) => {
    if (!at || !repo.startsWith("/")) return repo;
    let hit = memo.get(repo);
    if (hit === undefined) memo.set(repo, (hit = moved.get(canon(repo)) ?? null));
    return hit && (typeof at === "number" ? at : Date.parse(at)) < hit.untilMs ? hit.slug : repo;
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
