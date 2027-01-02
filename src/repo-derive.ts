// Repo keys from git remotes, so `repoPaths` is an override and not a list to
// keep by hand (round-13 R13-2).
//
// WHY. One repo is recorded under two keys — `gh pr merge 918 -R
// example-org/meadow-gizmo` and a squash message composed after `cd
// ~/source/acme/meadow-gizmo` — and only `config.repoPaths` joined the two. On
// 2026-10-06 five example-org repos were missing from it on both hosts, so their
// slug-keyed rows read `repoKeyUnresolved` and the laptop export could not
// confirm the path-keyed ones. Every checkout already knows its slug: it is
// `git remote get-url origin`.
//
// TWO SOURCES, and the config above both:
//   1. This host's checkouts: the first `cwd` of one transcript per project
//      directory of each local tree, the personal one and any local `accountRoots`
//      (`transcriptCwds`), folded to its git root,
//      asked for its `origin`. A second checkout whose sessions share a
//      project directory with another is not seen.
//   2. The confirm exports pushed from other hosts: each lists `{slug, path}`
//      for every checkout it knows of a repo, so the mini learns the laptop's
//      EMPLOYER checkouts, second clones included, without a checkout of its own.
// `mergeRepoPaths` lays the configured `repoPaths` over the result: a
// configured slug or path is never re-pointed, and a derived checkout of a
// configured repo folds onto the configured one.
//
// NODE-ONLY: it spawns `git` and reads the transcript tree. The ledger itself
// stays a pure function of the map this builds (`repoAliasMap`).

import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { remoteRootDir, rootsFromConfig, type SyncConfig } from "./config";
import { readRemoteConfirmExports } from "./confirm-export";
import { isApiRequestLine } from "./parse";
import { normalizeProject } from "./project";
import { gitProjectRoot } from "./projectroot";
import { withoutFormerSlugs } from "./former-repos";

const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

/**
 * The `owner/repo` a GitHub remote URL names, or null for any other host.
 * Covers the https, scp-style ssh and `ssh://` spellings, with or without
 * `.git` and a trailing slash; the host as `github.com`, `www.github.com`,
 * `ssh.github.com`, or an ssh-config alias `github.com-<name>` (one key per
 * account) in the two ssh forms.
 */
export function slugFromRemoteUrl(url: string): string | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?(?:www\.)?github\.com\/|ssh:\/\/(?:[^@/]+@)?(?:ssh\.)?github\.com(?:-[\w-]+)?(?::\d+)?\/|git@(?:ssh\.)?github\.com(?:-[\w-]+)?:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A checkout's `origin` URL, or null. */
export type OriginReader = (checkout: string) => string | null;

/** `git -C <checkout> remote get-url origin`, 5 s at most. */
export const gitOriginUrl: OriginReader = (checkout) => {
  try {
    const p = Bun.spawnSync(["git", "-C", checkout, "remote", "get-url", "origin"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5_000,
    });
    return p.success ? p.stdout.toString().trim() || null : null;
  } catch {
    return null;
  }
};

/** How much of a transcript's head is read for its first `cwd`. */
const CWD_HEAD_BYTES = 64 * 1024;

/**
 * One start `cwd` per project directory of a transcript tree: the first `cwd`
 * in the first `.jsonl` of each directory that has one. Exact where the
 * directory NAME is lossy (`/` and `-` both encode as `-`).
 */
export function transcriptCwds(root: string): string[] {
  const out = new Set<string>();
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  for (const d of dirs) {
    let files: string[];
    try {
      files = readdirSync(join(root, d)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const cwd = headCwd(join(root, d, f));
      if (cwd) {
        out.add(cwd);
        break;
      }
    }
  }
  return [...out];
}

function headCwd(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(CWD_HEAD_BYTES);
    const n = readSync(fd, buf, 0, CWD_HEAD_BYTES, 0);
    // Line by line, so a `cwd` nested inside an api-request line (a replayed
    // tool_use input) is never taken for the transcript's own.
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      if (isApiRequestLine(line)) continue;
      const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(line);
      if (!m) continue;
      const cwd = JSON.parse(m[1]!) as string;
      return cwd && cwd.startsWith("/") ? cwd : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One `{slug, path}` pair: a checkout and the GitHub repo its `origin` names. */
export interface SlugPath {
  slug: string;
  path: string;
}

/**
 * The checkouts these `cwd`s were in (worktree-stripped, nearest `.git`
 * ancestor) and the slug each one's `origin` names. A `cwd` under no checkout,
 * or a checkout whose `origin` is not on GitHub, gives nothing.
 */
export function localSlugPaths(
  cwds: Iterable<string>,
  readOrigin: OriginReader = gitOriginUrl,
  isRepo: (path: string) => boolean = gitProjectRoot,
): SlugPath[] {
  const checkouts = new Set<string>();
  for (const cwd of cwds) {
    const root = normalizeProject(cwd, isRepo);
    if (isRepo(root)) checkouts.add(root);
  }
  const out: SlugPath[] = [];
  for (const path of [...checkouts].sort()) {
    const url = readOrigin(path);
    const slug = url ? slugFromRemoteUrl(url) : null;
    if (slug) out.push({ slug, path });
  }
  return out;
}

/**
 * A checkout no ledger key should land on when another one exists: a temp or
 * scratchpad copy (`/tmp`, `/private/tmp`, `/var/folders`, a `scratchpad`
 * directory) or a worktree (`-wt-`, `<x>-worktrees/`, `.claude/worktrees/`).
 */
const SCRATCH_PATH_RE =
  /^\/(?:private\/)?(?:tmp|var\/folders)(?:\/|$)|\/scratchpad(?:\/|$)|-wt-|-worktrees(?:\/|$)|\/worktrees\//;

/**
 * The derived `repoPaths`: slug → checkout, plus path → checkout for every
 * other checkout of the same repo (a `meadow-api-claude` clone beside
 * `meadow-api`), which is what the mini's config spelled out by hand.
 *
 * THIS HOST FIRST: a slug with a local checkout takes one of those as its
 * canonical — the local checkout is the one `git log` reads — and an exported
 * path for that slug becomes an alias of it (#247 fix round 1; it used to be
 * dropped, and the laptop's keys stayed a second key here). An exported path
 * that IS a local checkout is the local one's. Among several candidates the
 * canonical one is, in order: not a temp, scratchpad or worktree path
 * (`SCRATCH_PATH_RE`); named after the repo; the shortest; the first in sort
 * order. Slugs are compared case-insensitively.
 */
export function derivedRepoPaths(local: SlugPath[], exported: SlugPath[] = []): Record<string, string> {
  const bySlug = new Map<string, { slug: string; local: string[]; paths: string[] }>();
  const localPaths = new Set<string>();
  const add = (p: SlugPath, isLocal: boolean) => {
    if (!SLUG_RE.test(p.slug) || !p.path.startsWith("/")) return;
    const path = p.path.replace(/\/+$/, "");
    if (!isLocal && localPaths.has(path)) return;
    if (isLocal) localPaths.add(path);
    const k = p.slug.toLowerCase();
    let e = bySlug.get(k);
    if (!e) bySlug.set(k, (e = { slug: p.slug, local: [], paths: [] }));
    if (!e.paths.includes(path)) e.paths.push(path);
    if (isLocal && !e.local.includes(path)) e.local.push(path);
  };
  for (const p of local) add(p, true);
  for (const p of exported) add(p, false);
  const out: Record<string, string> = Object.create(null);
  for (const { slug, local: mine, paths } of bySlug.values()) {
    const leaf = slug.slice(slug.indexOf("/") + 1).toLowerCase();
    const named = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase() === leaf;
    const scratch = (p: string) => SCRATCH_PATH_RE.test(p);
    const [canonical] = [...(mine.length ? mine : paths)].sort(
      (a, b) =>
        Number(scratch(a)) - Number(scratch(b)) ||
        Number(named(b)) - Number(named(a)) ||
        a.length - b.length ||
        a.localeCompare(b),
    );
    out[slug] = canonical!;
    for (const p of paths) if (p !== canonical) out[p] = canonical!;
  }
  return out;
}

/**
 * `configured` over `derived`: a configured slug or path, as key or as value,
 * is never re-pointed, and every derived checkout of a repo folds onto the
 * checkout the config gives that repo (#247 fix round 1).
 *
 * BY GROUP. The derived map is read as groups — the entries sharing one
 * checkout, which `derivedRepoPaths` gives one per slug — and each group
 * retargets onto, in order: the value of a configured key for one of its
 * slugs (case-insensitively); the value of a configured key that is one of
 * its paths (`{"/n/x": "/n/x-main"}` takes the derived `/n/x` and its
 * `/n/x-claude` with it); a configured checkout among its paths; else its own
 * checkout. Then a derived entry is dropped when its key is a configured key,
 * when a path key is a configured checkout other than the target (never
 * folded into another), and when a slug key's target is already a configured
 * slug's checkout (that slug answers for it).
 */
export function mergeRepoPaths(
  configured: Record<string, string> | undefined,
  derived: Record<string, string>,
): Record<string, string> | undefined {
  const out: Record<string, string> = Object.create(null);
  const keyOf = (k: string) => (k.startsWith("/") ? k : k.toLowerCase());
  const trim = (v: string) => v.replace(/\/+$/, "");
  const conf = new Map<string, string>();
  const checkouts = new Set<string>();
  const slugged = new Set<string>();
  for (const [k, v] of Object.entries(configured ?? {})) {
    out[k] = v;
    conf.set(keyOf(k), trim(v));
    checkouts.add(trim(v));
    if (!k.startsWith("/")) slugged.add(trim(v));
  }
  const groups = new Map<string, string[]>();
  for (const [k, v] of Object.entries(derived)) {
    const g = groups.get(v);
    if (g) g.push(k);
    else groups.set(v, [k]);
  }
  for (const [checkout, keys] of groups) {
    const paths = [checkout, ...keys.filter((k) => k.startsWith("/"))];
    const target =
      keys.filter((k) => !k.startsWith("/")).map((k) => conf.get(keyOf(k))).find((v) => v !== undefined) ??
      paths.map((p) => conf.get(p)).find((v) => v !== undefined) ??
      paths.find((p) => checkouts.has(p)) ??
      checkout;
    const emit = (k: string) => {
      if (k === target || conf.has(keyOf(k))) return;
      if (k.startsWith("/") ? checkouts.has(k) : slugged.has(target)) return;
      out[k] = target;
    };
    for (const k of keys) emit(k);
    if (checkout !== target) emit(checkout);
  }
  return Object.keys(out).length ? out : configured;
}

/**
 * `cfg` with `repoPaths` replaced by the configured map laid over the derived
 * one — this host's checkouts (`transcriptCwds` of every local tree) and the
 * pairs of every confirm export pushed into a remote tree. Computed once per
 * process: a repo first seen after `serve` started is derived at its next
 * start. Null stays null (a configless run derives nothing).
 */
export function withDerivedRepoPaths<T extends SyncConfig | null>(
  cfg: T,
  opts: { readOrigin?: OriginReader; cwds?: Iterable<string>; exported?: SlugPath[] } = {},
): T {
  if (!cfg) return cfg;
  const localRoots = rootsFromConfig(cfg).filter((r) => !r.remote);
  const cwds = opts.cwds ?? localRoots.flatMap((r) => transcriptCwds(r.dir));
  const local = localSlugPaths(cwds, opts.readOrigin);
  const exported =
    opts.exported ??
    readRemoteConfirmExports(cfg.remotes.map((r) => ({ host: r.host, dir: remoteRootDir(r) }))).paths ??
    [];
  return {
    ...cfg,
    repoPaths: withoutFormerSlugs(mergeRepoPaths(cfg.repoPaths, derivedRepoPaths(local, exported)), cfg.formerRepos),
  };
}
