// Give the ledger rows of a checkout that moved to another GitHub repo their old
// repo's key (`config.formerRepos`, docs/cross-machine.md).
//
//   make rekey-former-repos                       # prints the plan
//   make stop && make backup && make rekey-former-repos ARGS=--write && make start
//
// Write with serve stopped: a serve without the entry would confirm the old
// commits under the checkout again, and one with it would ask GitHub for new PRs
// with the old numbers. A pipeline backfill with `--config` runs this itself,
// because it stores the old rows it adds under the checkout path.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { loadConfig, type SyncConfig } from "../src/config";
import { rekeyFormerRepo } from "../src/former-repos";
import { type GitCommit, parseGitLog, spawnGitLog } from "../src/merge-confirm";
import { repoAliasMap } from "../src/pipeline-ledger";
import { withDerivedRepoPaths } from "../src/repo-derive";

const USAGE = "usage: rekey-former-repos.ts --config <file> [--db <file>] [--write]";

/** Each `formerRepos` checkout's commits from after its move. Throws when a git log cannot be read, so call it before any write. */
export async function readFormerLogs(cfg: Pick<SyncConfig, "formerRepos">): Promise<Map<string, GitCommit[]>> {
  const logs = new Map<string, GitCommit[]>();
  for (const [checkout, f] of Object.entries(cfg.formerRepos ?? {})) {
    const res = await spawnGitLog(checkout, f.until);
    if (!res.ok) throw new Error(`${checkout}: git log failed, nothing changed: ${res.error}`);
    logs.set(checkout, parseGitLog(res.out));
  }
  return logs;
}

/** Rekey every `formerRepos` checkout in the database at `path`, in one transaction. */
export function rekeyAll(
  path: string,
  cfg: Pick<SyncConfig, "formerRepos" | "repoPaths">,
  logs: ReadonlyMap<string, GitCommit[]>,
  write: boolean,
  log: (line: string) => void,
): void {
  const handle = new Database(path);
  try {
    handle.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE");
    for (const [checkout, f] of Object.entries(cfg.formerRepos ?? {})) {
      const n = rekeyFormerRepo(handle, checkout, f, repoAliasMap(cfg.repoPaths), logs.get(checkout)!);
      log(
        `${checkout} → ${f.slug}, before ${f.until}: ${n.eventRepo} event repos, ${n.eventProject} event projects, ` +
          `${n.confirmations} confirmations` +
          (n.dropped ? ` (${n.dropped} dropped: both keys had one)` : "") +
          `; ${n.redated.length} redated from its commit` +
          (n.redated.length ? ` (${n.redated.map((p) => `#${p}`).join(", ")})` : ""),
      );
    }
    handle.exec(write ? "COMMIT" : "ROLLBACK");
  } finally {
    handle.close();
  }
}

export async function main(argv: string[], log: (line: string) => void = console.log): Promise<number> {
  let config: string | undefined;
  let db: string | undefined;
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") config = argv[++i];
    else if (argv[i] === "--db") db = argv[++i];
    else if (argv[i] === "--write") write = true;
    else return log(`unknown argument ${argv[i]}\n${USAGE}`), 2;
  }
  if (!config) return log(USAGE), 2;
  // The repo keys as serve and the backfills fold them.
  const cfg = withDerivedRepoPaths(loadConfig(config));
  if (!cfg || !Object.keys(cfg.formerRepos ?? {}).length) return log("no formerRepos in the config: nothing to rekey"), 0;
  const path = db ?? cfg.db;
  if (!path || !existsSync(path)) return log(`no database at ${path}`), 2;
  try {
    rekeyAll(path, cfg, await readFormerLogs(cfg), write, log);
  } catch (e) {
    return log((e as Error).message), 1;
  }
  log(write ? "written" : "plan only: pass --write to apply");
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
