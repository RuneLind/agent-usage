import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteForkCopies, planForkCopies, run } from "../scripts/delete-fork-copies";
import { readOpencodeUsage } from "../src/opencode-ingest";
import { ingestOpencode } from "../src/opencode-scan";
import { SqliteStore } from "../src/store";

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
let dir: string;
let oc: string;
let dbPath: string;
let store: SqliteStore;

function session(id: string, created: number) {
  const db = new Database(oc);
  db.query("INSERT INTO session VALUES (?, NULL, '/repo/app', ?, ?)").run(id, id, created);
  db.close();
}

/** One message in opencode; `stored` files it in the dashboard as the old reader did, copy or not. */
function message(id: string, sid: string, at: number, over: { input?: number; model?: string; stored?: boolean } = {}) {
  const { input = 100, model = "claude-opus-4.8", stored = true } = over;
  const db = new Database(oc);
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    id, sid, at, at,
    JSON.stringify({
      role: "assistant", modelID: model, path: { root: "/repo/app" }, time: { created: at },
      tokens: { input, output: 10, cache: { read: 0, write: 0 } },
    }),
  );
  db.close();
  if (!stored) return;
  const r = readOpencodeUsage(oc, { host: "macpro", isProjectRoot: () => true });
  store.upsert([...r.rows, ...r.forkCopies].find((x) => x.messageId === id)!);
}

const read = () => readOpencodeUsage(oc, { host: "macpro", isProjectRoot: () => true });
const pairs = () => planForkCopies(store.db, read()).remove.map((r) => [r.copy.message_id, r.original.message_id]).sort();
const kept = () => planForkCopies(store.db, read()).keep.map((r) => r.message_id);
const storedIds = () =>
  (store.db.query("SELECT message_id AS id FROM messages ORDER BY id").all() as { id: string }[]).map((r) => r.id);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-fork-copies-"));
  oc = join(dir, "opencode.db");
  dbPath = join(dir, "usage.db");
  const db = new Database(oc, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);
    CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created integer, time_updated integer, data text);`);
  db.close();
  store = new SqliteStore(dbPath, { host: "macpro", knownHosts: ["macpro"] });
  session("ses_a", T0);
  session("ses_fork", T0 + 1000);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("planForkCopies", () => {
  test("a stored copy is paired with its stored original", () => {
    message("msg_a", "ses_a", T0 + 1);
    message("msg_copy", "ses_fork", T0 + 1);
    message("msg_own", "ses_fork", T0 + 2000);
    expect(pairs()).toEqual([["msg_copy", "msg_a"]]);
    expect(kept()).toEqual([]);
  });

  test("a copy whose original opencode holds but the store does not is kept", () => {
    message("msg_a", "ses_a", T0 + 1, { stored: false });
    message("msg_copy", "ses_fork", T0 + 1);
    expect(pairs()).toEqual([]);
    expect(kept()).toEqual(["msg_copy"]);
  });

  test.each([
    ["model", "'other'"], ["timestamp", "'2026-11-27T12:00:00.002Z'"], ["host", "'mini'"], ["input", 7], ["output", 7],
    ["cache_read", 7], ["cache_write_5m", 7], ["cache_write_1h", 7],
  ])("a stored %s that differs is no original", (column, value) => {
    message("msg_a", "ses_a", T0 + 1);
    message("msg_copy", "ses_fork", T0 + 1);
    store.db.exec(`UPDATE messages SET ${column} = ${value} WHERE message_id = 'msg_a'`);
    expect(pairs()).toEqual([]);
    expect(kept()).toEqual(["msg_copy"]);
  });

  test("two copies do not vouch for each other when the original is gone", () => {
    session("ses_fork2", T0 + 2000);
    message("msg_copy1", "ses_fork", T0 + 1);
    message("msg_copy2", "ses_fork2", T0 + 1);
    expect(pairs()).toEqual([]);
    expect(kept().sort()).toEqual(["msg_copy1", "msg_copy2"]);
  });

  test("one original covers a copy in each fork, but only one per fork", () => {
    session("ses_fork2", T0 + 2000);
    message("msg_a", "ses_a", T0 + 1);
    message("msg_copy1", "ses_fork", T0 + 1);
    message("msg_copy2", "ses_fork2", T0 + 1);
    message("msg_copy1x", "ses_fork", T0 + 1);
    expect(pairs()).toEqual([["msg_copy1", "msg_a"], ["msg_copy2", "msg_a"]]);
    expect(kept()).toEqual(["msg_copy1x"]);
  });

  test("a copy that was never stored is counted, not planned", () => {
    message("msg_a", "ses_a", T0 + 1);
    message("msg_copy", "ses_fork", T0 + 1, { stored: false });
    expect(planForkCopies(store.db, read())).toMatchObject({ remove: [], keep: [], notStored: 1 });
  });
});

describe("run", () => {
  let config: string;
  let lines: string[];
  const go = (args: string[], check = () => [] as string[]) =>
    run(["--config", config, ...args], (l) => lines.push(l), check);
  beforeEach(() => {
    lines = [];
    mkdirSync(join(dir, "projects"));
    config = join(dir, "config.json");
    writeFileSync(config, JSON.stringify({
      db: dbPath, localRoot: join(dir, "projects"), localHost: "macpro", remotes: [], opencodeDb: { path: oc, host: "macpro" },
    }));
    message("msg_a", "ses_a", T0 + 1);
    message("msg_copy", "ses_fork", T0 + 1);
    message("msg_orphan", "ses_fork", T0 + 2, { input: 0 });
    message("msg_own", "ses_fork", T0 + 2000);
  });

  test("the default lists and writes nothing, even while serve runs", () => {
    go([], () => ["pid 1 listens"]);
    expect(storedIds()).toEqual(["msg_a", "msg_copy", "msg_orphan", "msg_own"]);
    // 100 input at $5/M + 10 output at $25/M.
    expect(lines).toContain("Copies whose original is stored: 1 rows, $0.00");
    expect(lines.find((l) => l.includes("msg_copy"))).toContain("$0.0008  msg_copy (ses_fork) copies msg_a (ses_a)");
    expect(lines.at(-1)).toStartWith("Dry run: nothing written");
  });

  test("--delete removes the copy only, a second run finds none, and a full ingest does not bring it back", () => {
    // A Claude row equal to the copy in everything but its id and provider.
    store.db.exec(`CREATE TEMP TABLE t AS SELECT * FROM messages WHERE message_id = 'msg_copy';
      UPDATE t SET message_id = 'msg_claude', provider = 'claude'; INSERT INTO messages SELECT * FROM t`);
    go(["--delete"]);
    const left = ["msg_a", "msg_claude", "msg_orphan", "msg_own"];
    expect(storedIds()).toEqual(left);
    expect(lines).toContain("Deleted. opencode rows: 4 before, 3 after");
    go(["--delete"]);
    expect(lines).toContain("Deleted. opencode rows: 3 before, 3 after");
    expect(ingestOpencode(store, oc, { host: "macpro", isProjectRoot: () => true }).added).toBe(0);
    expect(storedIds()).toEqual(left);
  });

  test("--delete is refused while serve runs, and rolled back when serve starts before the commit", () => {
    expect(() => go(["--delete"], () => ["pid 1 listens"])).toThrow("refusing to delete: pid 1 listens");
    let calls = 0;
    expect(() => go(["--delete"], () => (++calls === 3 ? ["pid 2 listens"] : []))).toThrow(
      "refusing inside the delete transaction; nothing was written: pid 2 listens",
    );
    expect(storedIds()).toEqual(["msg_a", "msg_copy", "msg_orphan", "msg_own"]);
  });

  test("the serve check runs under the lock, before the first write and after the last", () => {
    const seen: boolean[] = [];
    deleteForkCopies(store.db, read(), () => seen.push(storedIds().includes("msg_copy")));
    expect(seen).toEqual([true, false]);
  });

  describe.each([["the dry run", []], ["--delete", ["--delete"]]])("%s", (_name, flags) => {
    test("refuses a --db that does not exist, by its path, and creates nothing", () => {
      const missing = join(dir, "usgae.db");
      expect(() => go(["--db", missing, ...flags])).toThrow(`no dashboard database at ${missing}`);
      expect(existsSync(missing)).toBe(false);
    });

    test("refuses a database that is not the dashboard's, and adds no tables to it", () => {
      expect(() => go(["--db", oc, ...flags])).toThrow(`no dashboard database at ${oc}`);
      const other = new Database(oc, { readonly: true });
      expect(other.query("SELECT name FROM sqlite_master WHERE name = 'cursors'").get()).toBeNull();
      other.close();
    });
  });

  test("the dry run reads a WAL database copied without its -wal and -shm", () => {
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const copy = join(dir, "copy.db");
    copyFileSync(dbPath, copy);
    go(["--db", copy]);
    expect(lines).toContain("Copies whose original is stored: 1 rows, $0.00");
  });

  test("the lines say what was looked for: a kept copy has no MATCHING original, a deleted one is not in the store", () => {
    go(["--delete"]);
    expect(lines).toContain("Kept, no matching original: 1 rows, $0.00");
    expect(lines).toContain("Copies in the opencode database that are not in the store: 0");
    lines = [];
    go([]);
    expect(lines).toContain("Copies in the opencode database that are not in the store: 1");
  });

  test("--help prints the usage; no opencodeDb and stray flags are refused", () => {
    go(["--help", "--delete"]);
    expect(lines[0]).toStartWith("Usage: bun run scripts/delete-fork-copies.ts");
    expect(storedIds()).toContain("msg_copy");
    expect(() => go(["--force"])).toThrow("--root and --force mean nothing here");
    expect(() => go(["--dry-run"])).toThrow("unknown argument --dry-run");
    writeFileSync(config, JSON.stringify({ db: dbPath, localRoot: join(dir, "projects"), localHost: "macpro", remotes: [] }));
    expect(() => go([])).toThrow("needs --config naming an opencodeDb");
  });
});
