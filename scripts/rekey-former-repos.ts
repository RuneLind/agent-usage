// Give the ledger rows of a checkout that moved to another GitHub repo their old
// repo's key (`config.formerRepos`, docs/cross-machine.md).
//
//   make backup && make rekey-former-repos              # prints the plan
//   make rekey-former-repos ARGS=--write                # applies it
//
// Run it once after adding the entry. `make rebuild-pipeline` runs it again,
// because a rebuild extracts the rows anew under the checkout path. A
// confirmation is moved by its `merged_at`, so correct a wrong one first.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { loadConfig } from "../src/config";
import { rekeyFormerRepo } from "../src/former-repos";

const USAGE = "usage: rekey-former-repos.ts --config <file> [--db <file>] [--write]";

export function main(argv: string[], log: (line: string) => void = console.log): number {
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
  const cfg = loadConfig(config);
  const former = Object.entries(cfg?.formerRepos ?? {});
  if (!former.length) return log("no formerRepos in the config: nothing to rekey"), 0;
  const path = db ?? cfg?.db;
  if (!path || !existsSync(path)) return log(`no database at ${path}`), 2;
  const handle = new Database(path);
  try {
    handle.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE");
    for (const [checkout, f] of former) {
      const n = rekeyFormerRepo(handle, checkout, f);
      log(`${checkout} → ${f.slug}, before ${f.until}: ${n.eventRepo} event repos, ${n.eventProject} event projects, ${n.confirmations} confirmations`);
    }
    handle.exec(write ? "COMMIT" : "ROLLBACK");
    log(write ? "written" : "plan only: pass --write to apply");
  } finally {
    handle.close();
  }
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
