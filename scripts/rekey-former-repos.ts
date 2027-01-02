// Give the ledger rows of a checkout that moved to another GitHub repo their old
// repo's key (`config.formerRepos`, docs/cross-machine.md).
//
//   make backup && make rekey-former-repos              # prints the plan
//   make rekey-former-repos ARGS=--write                # applies it
//
// Run it with serve stopped: a serve without the entry would confirm the old
// commits under the checkout again, and one with it would ask GitHub for new PRs
// with the old numbers. A pipeline backfill runs this itself, because it stores
// the old rows it adds under the checkout path.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { loadConfig, type SyncConfig } from "../src/config";
import { rekeyFormerRepo } from "../src/former-repos";
import { type GitCommit, parseGitLog, spawnGitLog } from "../src/merge-confirm";
import { repoAliasMap } from "../src/pipeline-ledger";
import { withDerivedRepoPaths } from "../src/repo-derive";

const USAGE = "usage: rekey-former-repos.ts --config <file> [--db <file>] [--write]";

/** Rekey every `formerRepos` checkout in the database at `path`: 0 when done, 1 when a git log could not be read. */
export async function rekeyAll(
  path: string,
  cfg: Pick<SyncConfig, "formerRepos" | "repoPaths">,
  write: boolean,
  log: (line: string) => void,
): Promise<number> {
  const former = Object.entries(cfg.formerRepos ?? {});
  // Read before the transaction, which a serve tick would wait for.
  const logs = new Map<string, GitCommit[]>();
  for (const [checkout, f] of former) {
    const res = await spawnGitLog(checkout, f.until);
    if (!res.ok) return log(`${checkout}: git log failed, nothing changed: ${res.error}`), 1;
    logs.set(checkout, parseGitLog(res.out));
  }
  const handle = new Database(path);
  try {
    handle.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE");
    for (const [checkout, f] of former) {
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
  return 0;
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
  if (!cfg?.formerRepos) return log("no formerRepos in the config: nothing to rekey"), 0;
  const path = db ?? cfg.db;
  if (!path || !existsSync(path)) return log(`no database at ${path}`), 2;
  const code = await rekeyAll(path, cfg, write, log);
  if (code === 0) log(write ? "written" : "plan only: pass --write to apply");
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
