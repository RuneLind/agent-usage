import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_TOUCHES_SQL } from "../src/opencode-ingest";
import { OPENCODE_PIPELINE_SQL } from "../src/opencode-pipeline";
import { ingestOpencode, type OpencodeIngestOptions } from "../src/opencode-scan";
import type { IsProjectRoot } from "../src/project";
import { runIngest } from "../src/server";
import { SqliteStore } from "../src/store";

/**
 * A pass over an unchanged opencode database opens nothing. Statements are
 * counted on `Database.prototype`, filtered to handles that are not the store's.
 */

const ROOTS: IsProjectRoot = (p) => p === "/repo/app";
const T0 = Date.UTC(2026, 8, 28, 17, 0, 0);

let dir: string;
let ocPath: string;
let stores: SqliteStore[];
let statements: string[];
/** Runs before a source statement; may throw, or change the file under the read. */
let onStatement: (sql: string) => void;
let restore: (() => void)[];

/** Make a source database at `path` holding `ids`, one assistant message each. */
function source(path: string, ids: string[]): void {
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text, time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int, time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created int, time_updated int, data text);
           INSERT INTO session VALUES ('ses_a', NULL, '/repo/app', 'title', ${T0});`);
  for (const id of ids) message(db, id);
  db.close();
}

function message(db: Database, id: string): void {
  db.query("INSERT INTO message VALUES (?, 'ses_a', ?, ?, ?)").run(
    id,
    T0,
    T0,
    JSON.stringify({
      role: "assistant",
      modelID: "claude-opus-4-8",
      path: { cwd: "/repo/app", root: "/repo/app" },
      time: { created: T0 },
      tokens: { input: 1, output: 1, cache: { read: 0, write: 0 } },
    }),
  );
}

/** Commit one more message through a fresh connection. */
function append(id: string): void {
  const db = new Database(ocPath);
  message(db, id);
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-opencode-unchanged-"));
  ocPath = join(dir, "opencode.db");
  source(ocPath, ["msg_1"]);
  stores = [];
  statements = [];
  onStatement = () => {};
  const readers = new WeakSet<Database>();
  const spy = (name: "query" | "prepare" | "exec") => {
    const original = Database.prototype[name] as (...a: unknown[]) => unknown;
    const s = spyOn(Database.prototype, name).mockImplementation(function (this: Database, ...a: unknown[]) {
      // Only `openOpencodeDb` probes a new handle with this statement.
      if (a[0] === "SELECT 1") readers.add(this);
      if (readers.has(this)) {
        statements.push(String(a[0]));
        onStatement(String(a[0]));
      }
      return original.apply(this, a);
    } as never);
    restore.push(() => s.mockRestore());
  };
  restore = [];
  spy("query");
  spy("prepare");
  spy("exec");
});
afterEach(() => {
  for (const r of restore) r();
  for (const s of stores) s.close();
  rmSync(dir, { recursive: true, force: true });
});

function store(name = "usage.db"): SqliteStore {
  const s = new SqliteStore(join(dir, name), { host: "macpro", knownHosts: ["mini", "macpro"], pathBase: dir });
  stores.push(s);
  return s;
}

const warned: string[] = [];
const warn = (l: string) => void warned.push(l);
function pass(s: SqliteStore, opts: Partial<OpencodeIngestOptions> = {}, path = ocPath) {
  statements = [];
  warned.length = 0;
  return ingestOpencode(s, path, { host: "macpro", isProjectRoot: ROOTS, warn, ...opts });
}
/** A store whose last pass was complete, checked to be remembered. */
function caughtUp(): SqliteStore {
  const s = store();
  expect(pass(s).unchanged).toBe(false);
  expect(pass(s).unchanged).toBe(true);
  return s;
}
/** Give `path` a fixed mtime, so a test can change one part of the identity alone. */
const freeze = (path: string) => utimesSync(path, 1_700_000_000, 1_700_000_000);

describe("an unchanged opencode database", () => {
  test("is not opened by the second pass, which is not a skip and warns nothing", () => {
    const s = store();
    const first = pass(s);
    expect(first).toMatchObject({ added: 1, skipped: null, unchanged: false });
    // Three opens (usage, touches, pipeline): the counter does see the source.
    expect(statements.filter((q) => q === "SELECT 1")).toHaveLength(3);

    const second = pass(s);
    expect(statements).toEqual([]);
    expect(second).toEqual({
      added: 0, read: 0, titles: 0, touches: 0, pipeline: 0,
      watermark: first.watermark, skipped: null, unchanged: true,
    });
    expect(warned).toEqual([]);
  });

  test("runIngest reports it beside the counts", () => {
    const s = store();
    const sources = { roots: [], opencodeDbPath: ocPath, opencodeHost: "macpro", opencodeKnownRepos: new Set(["/repo/app"]) };
    expect(runIngest(s, sources).opencodeUnchanged).toBeUndefined();
    expect(runIngest(s, sources)).toEqual({
      claude: 0, opencode: 0, opencodeSkipped: null, opencodePipeline: 0, opencodeUnchanged: true,
    });
  });
});

describe("a changed file is read again", () => {
  test("a commit to the database", () => {
    const s = caughtUp();
    append("msg_2");
    expect(pass(s)).toMatchObject({ added: 1, unchanged: false });
  });

  test("the modification time alone", () => {
    freeze(ocPath);
    const s = caughtUp();
    utimesSync(ocPath, 1_700_000_001, 1_700_000_001);
    expect(pass(s).unchanged).toBe(false);
  });

  test("the size alone", () => {
    freeze(ocPath);
    const s = caughtUp();
    const { ino, size } = statSync(ocPath);
    append("x".repeat(20_000));
    freeze(ocPath);
    expect(statSync(ocPath).ino).toBe(ino);
    expect(statSync(ocPath).size).toBeGreaterThan(size);
    expect(pass(s)).toMatchObject({ added: 1, unchanged: false });
  });

  test("the inode alone, as rsync's rename leaves it", () => {
    freeze(ocPath);
    const s = caughtUp();
    const next = join(dir, "next.db");
    copyFileSync(ocPath, next);
    freeze(next);
    renameSync(next, ocPath);
    expect(pass(s).unchanged).toBe(false);
  });

  test("a -wal that appears", () => {
    const s = caughtUp();
    writeFileSync(`${ocPath}-wal`, "");
    expect(pass(s).unchanged).toBe(false);
  });

  test("a commit that lands only in the -wal, also behind a symlink", () => {
    const link = join(dir, "link.db");
    symlinkSync(ocPath, link);
    const live = new Database(ocPath);
    try {
      live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      message(live, "msg_2");
      const s = store();
      expect(pass(s, {}, link).added).toBe(2);
      expect(pass(s, {}, link).unchanged).toBe(true);
      const main = statSync(ocPath, { bigint: true });
      message(live, "msg_3");
      expect(statSync(ocPath, { bigint: true }).mtimeNs).toBe(main.mtimeNs);
      expect(pass(s, {}, link)).toMatchObject({ added: 1, unchanged: false });
    } finally {
      live.close();
    }
  });

  test("a commit in the -wal that readers see only after the usage read", () => {
    const live = new Database(ocPath);
    const header = () => readFileSync(`${ocPath}-shm`).subarray(0, 96);
    const publish = (h: Uint8Array) => {
      const fd = openSync(`${ocPath}-shm`, "r+");
      writeSync(fd, h, 0, h.length, 0);
      closeSync(fd);
    };
    try {
      live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      message(live, "msg_2");
      const old = header();
      message(live, "msg_3");
      const committed = header();
      // SQLite's own state while it fsyncs the -wal: frames written, not yet published.
      publish(old);
      const s = store();
      onStatement = (sql) => {
        if (sql === OPENCODE_TOUCHES_SQL) publish(committed);
      };
      const wal = statSync(`${ocPath}-wal`, { bigint: true });
      expect(pass(s)).toMatchObject({ added: 2, skipped: null, unchanged: false });
      expect(warned).toEqual([]);
      onStatement = () => {};
      expect(statSync(`${ocPath}-wal`, { bigint: true }).mtimeNs).toBe(wal.mtimeNs);
      expect(pass(s)).toMatchObject({ added: 1, unchanged: false });
      expect(pass(s).unchanged).toBe(true);
    } finally {
      live.close();
    }
  });

  test("one replaced DURING the read is read by the next pass", () => {
    const next = join(dir, "next.db");
    source(next, ["msg_1", "msg_2"]);
    const s = store();
    // Called once the usage read has closed its handle and before the touches
    // open theirs: a rename under an open handle is an I/O error instead.
    let replace = true;
    const isProjectRoot: IsProjectRoot = (p) => {
      if (replace) renameSync(next, ocPath);
      replace = false;
      return ROOTS(p);
    };
    expect(pass(s, { isProjectRoot })).toMatchObject({ added: 1, unchanged: false });
    expect(replace).toBe(false);
    expect(warned).toEqual([]); // every read succeeded, so only the signature can tell
    expect(pass(s, { isProjectRoot })).toMatchObject({ added: 1, unchanged: false });
    expect(pass(s, { isProjectRoot }).unchanged).toBe(true);
  });
});

describe("an incomplete pass is not remembered", () => {
  for (const [name, failing] of [
    ["file-touch", OPENCODE_TOUCHES_SQL],
    ["pipeline", OPENCODE_PIPELINE_SQL],
  ] as const) {
    test(`a failed ${name} read`, () => {
      const s = store();
      onStatement = (sql) => {
        if (sql === failing) throw new Error("disk I/O error");
      };
      expect(pass(s)).toMatchObject({ skipped: null, unchanged: false });
      expect(warned).toEqual([`[opencode] ${name} read failed (usage rows are unaffected): disk I/O error`]);
      onStatement = () => {};
      expect(pass(s).unchanged).toBe(false);
      expect(pass(s).unchanged).toBe(true);
    });
  }

  test("a failed read of the store's known repos, which costs only the pipeline rows", () => {
    const s = store();
    const keys = spyOn(s, "knownRepoKeys").mockImplementation(() => {
      throw new Error("database is locked");
    });
    expect(pass(s)).toMatchObject({ added: 1, titles: 1, pipeline: 0, skipped: null, unchanged: false });
    expect(warned).toEqual(["[opencode] pipeline read failed (usage rows are unaffected): database is locked"]);
    expect(s.opencodeWatermark(ocPath)).toBe(T0);
    keys.mockRestore();
    expect(pass(s).unchanged).toBe(false);
    expect(pass(s).unchanged).toBe(true);
  });

  test("a known-repos read that fails and succeeds when asked again", () => {
    const s = store();
    const keys = spyOn(s, "knownRepoKeys");
    // Twice: the second pass must not match the first on "both unknown".
    for (let i = 0; i < 2; i++) {
      keys.mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      expect(pass(s)).toMatchObject({ read: 1, skipped: null, unchanged: false });
      expect(warned).toEqual([]);
    }
    keys.mockRestore();
  });

  test("a skipped pass says it is not unchanged", () => {
    const s = store();
    const missing = pass(s, {}, join(dir, "none.db"));
    expect(missing.skipped).toContain("no opencode database");
    expect(missing.unchanged).toBe(false);
    onStatement = () => {
      throw new Error("disk I/O error");
    };
    const failed = pass(s);
    expect(failed.skipped).toContain("disk I/O error");
    expect(failed.unchanged).toBe(false);
  });

  test("files whose identity cannot be told never match", () => {
    symlinkSync(`${ocPath}-wal`, `${ocPath}-wal`); // stat fails with ELOOP, not "absent"
    const s = store();
    for (let i = 0; i < 2; i++) expect(pass(s)).toMatchObject({ read: 1, skipped: null, unchanged: false });
  });

  test("nor does one whose -shm cannot be read", () => {
    mkdirSync(`${ocPath}-shm`);
    const s = store();
    for (let i = 0; i < 2; i++) expect(pass(s)).toMatchObject({ read: 1, skipped: null, unchanged: false });
  });

  test("and it forgets the complete pass before it", () => {
    const s = caughtUp();
    onStatement = () => {
      throw new Error("disk I/O error");
    };
    expect(pass(s, { host: "mini" }).skipped).toContain("disk I/O error");
    onStatement = () => {};
    expect(pass(s).unchanged).toBe(false);
  });
});

describe("the pass's other inputs", () => {
  test("a second store is not skipped, even one that stores the same watermark", () => {
    const first = caughtUp();
    expect(pass(store("second.db"))).toMatchObject({ added: 1, unchanged: false });
    const third = store("third.db");
    third.setOpencodeWatermark(ocPath, first.opencodeWatermark(ocPath)!);
    expect(pass(third)).toMatchObject({ added: 1, unchanged: false });
  });

  test("two databases on one store are remembered separately", () => {
    const s = caughtUp();
    const other = join(dir, "other.db");
    source(other, ["msg_9"]);
    expect(pass(s, {}, other)).toMatchObject({ added: 1, unchanged: false });
    expect(pass(s).unchanged).toBe(true);
    expect(pass(s, {}, other).unchanged).toBe(true);
    append("msg_2");
    expect(pass(s, {}, other).unchanged).toBe(true);
    expect(pass(s)).toMatchObject({ added: 1, unchanged: false });
  });

  test("a lost or moved watermark, and one a v1-only reader stored", () => {
    const s = caughtUp();
    s.db.exec("DELETE FROM opencode_ingest_state");
    expect(pass(s)).toMatchObject({ read: 1, unchanged: false });
    s.setOpencodeWatermark(ocPath, 42);
    expect(pass(s).unchanged).toBe(false);
    s.db.exec("UPDATE opencode_ingest_state SET v2_aware = 0");
    expect(pass(s).unchanged).toBe(false);
    expect(pass(s).unchanged).toBe(true);
  });

  test("another host, project-root test or repo-key function", () => {
    const s = caughtUp();
    expect(pass(s, { host: "mini" }).unchanged).toBe(false);
    pass(s);
    expect(pass(s, { isProjectRoot: () => false }).unchanged).toBe(false);
    pass(s);
    expect(pass(s, { repoKeyOf: (r) => r }).unchanged).toBe(false);
  });

  test("a repo the config or the store's merge confirmations newly know", () => {
    const s = caughtUp();
    expect(pass(s, { knownRepos: new Set(["/repo/app"]) }).unchanged).toBe(false);
    pass(s);
    s.upsertMergeConfirm({
      project: "/repo/other", prNumber: 1, sha: "abc", subject: "x (#1)", confirmedAt: "2026-09-28T17:00:00.000Z",
    });
    expect(pass(s).unchanged).toBe(false);
    expect(pass(s).unchanged).toBe(true);
  });
});
