import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuildInfo, serveCommitLine } from "../src/buildinfo";

function git(dir: string, ...args: string[]): string {
  const r = Bun.spawnSync(
    ["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

describe("readBuildInfo", () => {
  let repo: string;
  let plain: string;
  let head: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "buildinfo-repo-"));
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "init");
    head = git(repo, "rev-parse", "HEAD");
    plain = mkdtempSync(join(tmpdir(), "buildinfo-plain-"));
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  });
  afterEach(() => {
    git(repo, "checkout", "-q", "--", "a.txt");
    rmSync(join(repo, "untracked.txt"), { force: true });
  });

  test("a clean checkout: the full HEAD sha, not dirty", () => {
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
    expect(head).toMatch(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
  });

  test("an edited tracked file is dirty", () => {
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: true });
  });

  test("an untracked file alone is NOT dirty", () => {
    writeFileSync(join(repo, "untracked.txt"), "x\n");
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
  });

  test("a directory that is not a repo yields nulls, not a throw", () => {
    expect(readBuildInfo(plain)).toEqual({ sha: null, dirty: null });
  });

  test("never rewrites .git/index (a boot must not take index.lock in a shared checkout)", () => {
    // Same content, newer mtime: the cached stat is stale, so a locking
    // `git status` would refresh and rewrite the index.
    writeFileSync(join(repo, "a.txt"), "one\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "a.txt"), future, future);
    const index = join(repo, ".git", "index");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(index, past, past);
    const before = statSync(index).mtimeMs;
    expect(readBuildInfo(repo)).toEqual({ sha: head, dirty: false });
    expect(statSync(index).mtimeMs).toBe(before);
  });

  test("an unborn repo answers status but not HEAD: {null, false}, not the no-git cell", () => {
    const r = mkdtempSync(join(tmpdir(), "buildinfo-unborn-"));
    try {
      git(r, "init", "-q");
      expect(readBuildInfo(r)).toEqual({ sha: null, dirty: false });
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });

});

describe("serveCommitLine", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  // Every (sha, dirty) cell readBuildInfo can produce; each banner must be true.
  test("no sha, status answered: HEAD has no commit (unborn repo or orphan branch)", () => {
    for (const dirty of [false, true]) {
      expect(serveCommitLine({ sha: null, dirty })).toBe("Serving commit unknown (HEAD has no commit)");
    }
  });
  test("a sha whose status failed says the dirty state is unknown, not clean", () => {
    expect(serveCommitLine({ sha, dirty: null })).toBe(
      "Serving commit 0123456789ab (dirty state unknown)",
    );
  });
});

