// Review 5 P7, fix round 2: the stale-lock double acquire (1), the refusal text
// that still told an operator to hand-run `--rebuild` (2), and the wiring that
// no test held: the real `--rebuild` entry takes the lock, and the exit hook
// releases it (3).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedPort } from "./closed-port";
import { SqliteStore } from "../src/store";
import {
  acquireRebuildLock,
  canonicalDbPath,
  type ProcessProbe,
  rebuildLockPath,
  registerServe,
  releaseRebuildLock,
  servePidfilePath,
  unregisterAll,
} from "../src/serve-registry";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "scripts", "backfill-pipeline.ts");
let dir: string;
beforeEach(() => {
  dir = canonicalDbPath(mkdtempSync(join(tmpdir(), "p7f2-")));
});
afterEach(() => {
  unregisterAll();
  releaseRebuildLock();
  rmSync(dir, { recursive: true, force: true });
});

describe("1: a stale lock is replaced by exactly one rebuild", () => {
  test("A acquires between B's read of the stale lock and B's replace: only A wins", () => {
    const db = join(dir, "r.db");
    const lock = rebuildLockPath(db);
    writeFileSync(lock, JSON.stringify({ pid: 999_999, startedAtMs: 1 }) + "\n"); // dead pid
    // A's pid is alive and a rebuild; the stale holder is dead.
    const alive: ProcessProbe = (pid) =>
      pid === 11_111
        ? { alive: true, command: "bun scripts/backfill-pipeline.ts --rebuild", startedAtMs: 1_000 }
        : { alive: false };
    let aResult: unknown = null;
    let nested = false;
    const probeB: ProcessProbe = (pid) => {
      if (!nested) {
        nested = true;
        // Rebuild A runs its whole acquire while B sits between its read and its replace.
        aResult = acquireRebuildLock(db, alive, 11_111);
      }
      return alive(pid);
    };
    let bError: unknown = null;
    try {
      acquireRebuildLock(db, probeB, 22_222);
    } catch (e) {
      bError = e;
    }
    expect(aResult).toEqual({ file: lock });
    expect(String(bError)).toMatch(/another rebuild took .*r\.db\.rebuild\.lock first/);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(11_111);
    expect(existsSync(`${lock}.replace`)).toBe(false);
  });

  test("a leftover .replace (a replacer killed mid-replace) refuses and leaves the stale lock alone", () => {
    const db = join(dir, "g.db");
    const lock = rebuildLockPath(db);
    const stale = JSON.stringify({ pid: 999_999, startedAtMs: 1 }) + "\n";
    writeFileSync(lock, stale);
    writeFileSync(`${lock}.replace`, JSON.stringify({ pid: 999_998 }) + "\n");
    expect(() => acquireRebuildLock(db, () => ({ alive: false }), 44_444)).toThrow(/\.replace exists/);
    expect(readFileSync(lock, "utf8")).toBe(stale);
  });

  test("release leaves a lock that another process wrote after ours", () => {
    const db = join(dir, "rel.db");
    const lock = rebuildLockPath(db);
    acquireRebuildLock(db);
    const theirs = JSON.stringify({ pid: 33_333, startedAtMs: Date.now() }) + "\n";
    writeFileSync(lock, theirs);
    releaseRebuildLock();
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(theirs);
  });
});

describe("2: the already-populated refusal names make rebuild-pipeline", () => {
  test("a run without --force on a populated DB says to run make rebuild-pipeline, not to add --rebuild", () => {
    const db = join(dir, "pop.db");
    const store = new SqliteStore(db, { host: "mini" });
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s1",
      uuid: "u1",
      toolUseId: "",
      seq: 0,
      timestamp: "2026-08-06T12:00:00.000Z",
      project: "/repo",
      kind: "gate-review-floor",
      prNumber: null,
      repo: "/repo",
      quote: "Review floor: satisfied",
      markersVersion: 2,
    });
    store.close();
    mkdirSync(join(dir, "roots"));
    const cfg = join(dir, "cfg.json");
    writeFileSync(cfg, JSON.stringify({ db, localRoot: join(dir, "roots"), localHost: "mini" }));
    const proc = Bun.spawnSync({ cmd: [process.execPath, "run", SCRIPT, "--config", cfg] });
    const err = proc.stderr.toString().replace(/\s+/g, " ");
    expect(proc.exitCode).not.toBe(0);
    expect(err).toMatch(/pipeline_event already has 1 rows/);
    expect(err).toContain("After a marker rule changes, run `make rebuild-pipeline`");
    expect(err).not.toMatch(/add --rebuild/);
  });
});

describe("3: the real --rebuild entry takes the lock, and the exit hook gives it back", () => {
  test("the lock names the running rebuild during its run, refuses a serve, and is gone after a normal exit", async () => {
    const db = join(dir, "e.db");
    new SqliteStore(db, { host: "mini" }).close();
    mkdirSync(join(dir, "roots"));
    const cfg = join(dir, "cfg.json");
    writeFileSync(cfg, JSON.stringify({ db, localRoot: join(dir, "roots"), localHost: "mini" }));
    // Hold the write lock, so the rebuild waits on its first write (busy
    // timeout) with its lock taken: the window this test observes from outside.
    const blocker = new Database(db);
    blocker.exec("BEGIN EXCLUSIVE");
    // A dead pid's pidfile: the rebuild prints that it ignored it once its own
    // look for live serves has passed. Registering before that is refused (#19).
    const stale = servePidfilePath(db, 999_999);
    writeFileSync(stale, JSON.stringify({ pid: 999_999, port: 1, startedAtMs: 1 }) + "\n");
    const child = Bun.spawn({
      cmd: [process.execPath, "run", SCRIPT, "--config", cfg, "--force", "--rebuild", "--port", String(closedPort())],
      stdout: "pipe",
      stderr: "pipe",
    });
    const lock = rebuildLockPath(db);
    const out = child.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    /** Read the child's stdout until it holds `text`, or to its end. */
    const readUntil = async (text?: string) => {
      while (text === undefined || !stdout.includes(text)) {
        const { done, value } = await out.read();
        if (done) return;
        stdout += decoder.decode(value, { stream: true });
      }
    };
    try {
      // Killing the child ends its stdout, so a missing line fails with its output.
      const giveUp = setTimeout(() => child.kill(), 15_000);
      await readUntil(`ignored a stale serve pidfile ${stale}`);
      clearTimeout(giveUp);
      if (!stdout.includes(stale)) {
        throw new Error(`the rebuild never got past its guard:\n${stdout}${await new Response(child.stderr).text()}`);
      }
      expect(existsSync(lock)).toBe(true);
      expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(child.pid);
      // A serve starting now is refused by the real process probe.
      expect(registerServe(db, 1)).toEqual({ refused: expect.stringMatching(new RegExp(`^a rebuild \\(pid ${child.pid}\\) holds`)) });
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
    await readUntil();
    const code = await child.exited;
    expect([code, await new Response(child.stderr).text()]).toEqual([0, expect.anything()]);
    expect(stdout).toMatch(/--rebuild: deleted 0 pipeline events/);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  test("a process that takes the lock and exits normally leaves no lock behind", () => {
    const db = join(dir, "x.db");
    const src = `const m = await import(${JSON.stringify(join(REPO, "src", "serve-registry.ts"))});
m.acquireRebuildLock(${JSON.stringify(db)});
console.log(require("node:fs").existsSync(m.rebuildLockPath(${JSON.stringify(db)})));`;
    const proc = Bun.spawnSync({ cmd: [process.execPath, "-e", src] });
    expect([proc.exitCode, proc.stdout.toString().trim()]).toEqual([0, "true"]);
    expect(existsSync(rebuildLockPath(db))).toBe(false);
  });
});
