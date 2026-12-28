// `make backup` — the pre-migration safety net (scripts/backup-db.ts).
//
// NEVER against data/usage.db: every case here builds its own store in a temp
// dir. The point of the target is to protect the real DB, and a test that
// touched it would be the one thing in the repo most able to hurt it.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../src/store";
import {
  backupDb,
  backupStateFiles,
  parseArgs,
  pruneBackups,
} from "../scripts/backup-db";
import type { UsageRow } from "../src/parse";

function row(id: string): UsageRow {
  return {
    dedupKey: `${id} `,
    messageId: id,
    requestId: null,
    timestamp: "2026-08-01T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/claude-usage",
    sessionId: "s1",
    sourceFile: "/tmp/a.jsonl",
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
  };
}

let dir: string;
let db: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-backup-"));
  db = join(dir, "usage.db");
  const store = new SqliteStore(db, { host: "mini" });
  for (const id of ["m1", "m2", "m3"]) store.upsert(row(id));
  store.close();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("backupStateFiles", () => {
  // The half of data/ that `usage.db` cannot be rebuilt from — see the
  // function's header. `dest` is the DB snapshot; the copies go BESIDE IT.
  let outDir: string;
  let dest: string;
  beforeEach(() => {
    outDir = join(dir, "backups");
    dest = join(outDir, "usage-2026-08-03-0905.db");
    mkdirSync(outDir, { recursive: true });
  });

  test("copies the irrecoverable JSON siblings INTO the backup dir, stamped", () => {
    writeFileSync(join(dir, "weekly-gauge.json"), '{"weeks":[]}');
    writeFileSync(join(dir, "fable-calibration.json"), '{"weeks":[1]}');
    writeFileSync(join(dir, "weekly-reset.json"), '{"resets":[]}');
    const { written, failed } = backupStateFiles(db, dest, "2026-08-03-0905");
    expect(failed).toBe(0);
    // Full paths, not basenames: writing these next to the LIVE db instead of
    // into the snapshot directory is the mistake worth pinning.
    expect(written).toEqual([
      join(outDir, "fable-calibration-2026-08-03-0905.json"),
      join(outDir, "weekly-gauge-2026-08-03-0905.json"),
      join(outDir, "weekly-reset-2026-08-03-0905.json"),
    ]);
    expect(readFileSync(written[1]!, "utf8")).toBe('{"weeks":[]}');
    expect(existsSync(join(dir, "weekly-gauge-2026-08-03-0905.json"))).toBe(false);
  });

  test("copies the .corrupt- asides too — they can be the only surviving copy", () => {
    writeFileSync(join(dir, "weekly-gauge.json"), '{"weeks":[]}');
    writeFileSync(join(dir, "weekly-gauge.json.corrupt-1786267082872"), "{trunca");
    const { written } = backupStateFiles(db, dest, "2026-08-03-0905");
    expect(written.map((p) => p.split("/").pop())).toEqual([
      "weekly-gauge-2026-08-03-0905.json",
      // Under its own name: already unique, already timestamped.
      "weekly-gauge.json.corrupt-1786267082872",
    ]);
    expect(readFileSync(written[1]!, "utf8")).toBe("{trunca");
  });

  test("copies the work subscription's gauge record and its asides", () => {
    writeFileSync(join(dir, "weekly-gauge.work.json"), '{"weeks":[2]}');
    writeFileSync(join(dir, "weekly-gauge.work.json.corrupt-1786267082872"), "{trunca");
    const { written, failed } = backupStateFiles(db, dest, "2026-08-03-0905");
    expect(failed).toBe(0);
    expect(written).toEqual([
      join(outDir, "weekly-gauge.work-2026-08-03-0905.json"),
      join(outDir, "weekly-gauge.work.json.corrupt-1786267082872"),
    ]);
    expect(readFileSync(written[0]!, "utf8")).toBe('{"weeks":[2]}');
  });

  test("refuses to overwrite, and reports the failure rather than swallowing it", () => {
    writeFileSync(join(dir, "weekly-gauge.json"), '{"weeks":[]}');
    writeFileSync(join(outDir, "weekly-gauge-2026-08-03-0905.json"), "MINE");
    const { written, failed } = backupStateFiles(db, dest, "2026-08-03-0905");
    expect(written).toEqual([]);
    // Counted, because `main` exits non-zero on it: "the backup ran" and "the
    // irrecoverable half is in it" have to be the same statement.
    expect(failed).toBe(1);
    expect(readFileSync(join(outDir, "weekly-gauge-2026-08-03-0905.json"), "utf8")).toBe("MINE");
  });
});

describe("backupDb", () => {
  test("produces an openable SQLite file holding the same rows", () => {
    const dest = join(dir, "backups", "usage-2026-08-03-0905.db");
    const { path, bytes } = backupDb(db, dest);
    expect(path).toBe(dest);
    expect(bytes).toBeGreaterThan(0);

    // THE ASSERTION THAT MATTERS: not "a file appeared" but "SQLite can read it
    // and the rows are there". A truncated or torn copy opens and then fails
    // here, which is exactly the failure a `cp` of a WAL-mode DB produces.
    const copy = new Database(path, { readonly: true });
    const n = copy.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
    expect(n.n).toBe(3);
    const hosts = copy.query("SELECT DISTINCT host AS h FROM messages").all() as {
      h: string;
    }[];
    expect(hosts.map((x) => x.h)).toEqual(["mini"]);
    copy.close();
  });

  test("captures rows that are still only in the WAL (why it is not a `cp`)", () => {
    // Leave a live connection open with uncheckpointed writes — the state the
    // serve job's DB is in essentially always.
    const store = new SqliteStore(db, { host: "mini" });
    store.upsert(row("m4"));

    const dest = join(dir, "b.db");
    backupDb(db, dest);
    const copy = new Database(dest, { readonly: true });
    expect((copy.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n)
      .toBe(4);
    copy.close();
    store.close();
  });

  test("refuses to overwrite an existing backup, and leaves it untouched", () => {
    const dest = join(dir, "b.db");
    backupDb(db, dest);
    const first = Bun.file(dest).size;
    // The realistic accident the minute-resolution name makes likely: running
    // `make backup` twice in a row.
    expect(() => backupDb(db, dest)).toThrow(`refusing to overwrite ${dest}`);
    expect(Bun.file(dest).size).toBe(first);
  });

  test("refuses a missing source instead of backing up an empty DB", () => {
    // SQLite would happily CREATE the source and snapshot the empty result —
    // a green run producing a useless file, the worst available outcome.
    const missing = join(dir, "nope.db");
    expect(() => backupDb(missing, join(dir, "b.db"))).toThrow(`no database at ${missing}`);
    expect(readdirSync(dir).includes("b.db")).toBe(false);
    expect(readdirSync(dir).includes("nope.db")).toBe(false);
  });

  test("does not change the source file", () => {
    // The connection is deliberately NOT read-only (see below), so this is the
    // assertion that keeps the "a backup must not mutate what it protects"
    // promise: `VACUUM INTO` reads the source and writes only the destination.
    const before = Bun.file(db).size;
    backupDb(db, join(dir, "b.db"));
    expect(Bun.file(db).size).toBe(before);
  });

  test("works on a bare copy of a WAL DB, with no -wal/-shm sidecars alongside", () => {
    // THE `{ readonly: true }` REGRESSION. A DB written in WAL mode keeps that
    // in its header even once the WAL is checkpointed away, and opening such a
    // file requires creating the `-shm` sidecar — which a read-only connection
    // cannot do, so it fails outright with "unable to open database file".
    // `cp usage.db /tmp/x.db && make backup DB=/tmp/x.db` is exactly that
    // shape, and it is the most natural way anyone would rehearse this command
    // before running it on the real DB.
    const bare = join(dir, "copied-without-sidecars.db");
    copyFileSync(db, bare); // the main file ONLY — never the sidecars
    expect(existsSync(`${bare}-wal`)).toBe(false);
    expect(existsSync(`${bare}-shm`)).toBe(false);

    const dest = join(dir, "from-bare.db");
    expect(() => backupDb(bare, dest)).not.toThrow();
    const copy = new Database(dest, { readonly: true });
    expect((copy.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n)
      .toBe(3);
    copy.close();
  });

  test("a FAILED vacuum leaves nothing at dest, so the retry is not blocked", () => {
    // WHY THIS MATTERS. A failed `VACUUM INTO` used to leave the destination
    // behind, and what it leaves is the worst possible artifact: reproduced on
    // a full 1 MiB volume, the remnant was a zero-length file that
    // `PRAGMA integrity_check` reports as "ok" while holding no tables at all,
    // and the overwrite refusal then treated that corpse as a backup and
    // blocked the retry into the same minute's filename. Disk-full is not
    // portable to force in a test; a destination that cannot be opened is, and
    // it exercises the same cleanup.
    const dest = join(dir, "dangling.db");
    symlinkSync(join(dir, "no-such-dir", "target.db"), dest);
    expect(() => backupDb(db, dest)).toThrow(/unable to open database/);

    // Nothing left at the path — not the symlink, not a journal.
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(dir).some((f) => f.endsWith("-journal"))).toBe(false);
    // ...and the retry the remnant used to block now goes through.
    const { bytes } = backupDb(db, dest);
    expect(bytes).toBeGreaterThan(0);
  });

  test("tolerates a path SQL-quoting would break", () => {
    // Bound as a parameter, not interpolated: a directory named O'Brien is the
    // classic way a hand-quoted path turns into a syntax error.
    const odd = join(dir, "O'Brien");
    const dest = join(odd, "b.db");
    const { bytes } = backupDb(db, dest);
    expect(bytes).toBeGreaterThan(0);
    new Database(dest, { readonly: true }).close();
  });
});

describe("parseArgs", () => {

  test("a flag whose value is another flag is a usage error, not a filename", () => {
    // `--db --out /x` used to set db to the literal string "--out" and then
    // report `no database at .../--out`, which reads as a path problem rather
    // than the typo it is.
    expect(() => parseArgs(["--db", "--out", "/x"])).toThrow("--db needs a path");
    expect(() => parseArgs(["--out", "--db"])).toThrow("--out needs a path");
  });

  test("a trailing flag with no value is refused, not silently defaulted", () => {
    // The dangerous one: it used to fall back to the DEFAULT db, so an operator
    // who fat-fingered the argument got a green run backing up the wrong file.
    expect(() => parseArgs(["--db"])).toThrow("--db needs a path (got nothing)");
  });

  test("an unrecognized argument is refused rather than ignored", () => {
    expect(() => parseArgs(["--dbb", "/x"])).toThrow("unknown argument --dbb");
    expect(() => parseArgs(["/stray/positional"])).toThrow("unknown argument");
  });

  test("--keep defaults to 3 and takes only a whole number >= 1", () => {
    expect(parseArgs([]).keep).toBe(3);
    expect(parseArgs(["--keep", "5"]).keep).toBe(5);
    for (const bad of [["--keep"], ["--keep", "0"], ["--keep", "2.5"]]) {
      expect(() => parseArgs(bad)).toThrow("--keep needs a whole number >= 1");
    }
  });
});

describe("pruneBackups", () => {
  const touch = (out: string, names: string[]) => {
    mkdirSync(out, { recursive: true });
    for (const n of names) writeFileSync(join(out, n), "x");
  };

  test("keeps the newest N snapshots and leaves everything else alone", () => {
    const out = join(dir, "b");
    const snaps = [
      "usage-2026-10-01-0900.db",
      "usage-2026-10-20-0602.db",
      "usage-2026-10-20-1130.db",
      "usage-2026-11-04-0824.db",
      "usage-2026-11-05-1347.db",
    ];
    const others = [
      "weekly-gauge-2026-10-01-0900.json",
      "usage.db",
      "usage-2026-10-01-0900.db-journal",
      "usage-manual-copy.db",
      "pre-mig-usage-2026-07-07-0000.db",
      "claude-usage.json.pre-opencode-2026-09-15",
    ];
    touch(out, [...snaps, ...others]);
    const r = pruneBackups(out, 3, join(out, snaps[4]));
    expect(r.failed).toBe(0);
    expect(r.removed.sort()).toEqual([join(out, snaps[0]), join(out, snaps[1])]);
    expect(readdirSync(out).sort()).toEqual([...snaps.slice(2), ...others].sort());
  });

  test("never deletes the snapshot just written, even if it sorts as old", () => {
    const out = join(dir, "b");
    touch(out, ["usage-2026-01-01-0000.db", "usage-2026-11-01-0000.db", "usage-2026-11-02-0000.db"]);
    const r = pruneBackups(out, 1, join(out, "usage-2026-01-01-0000.db"));
    expect(readdirSync(out).sort()).toEqual(["usage-2026-01-01-0000.db", "usage-2026-11-02-0000.db"]);
    expect(r.removed).toEqual([join(out, "usage-2026-11-01-0000.db")]);
  });

  test("refuses keep < 1 rather than deleting every snapshot", () => {
    const out = join(dir, "b");
    touch(out, ["usage-2026-11-01-0000.db"]);
    expect(() => pruneBackups(out, 0, join(out, "x"))).toThrow("keep must be >= 1");
    expect(readdirSync(out)).toEqual(["usage-2026-11-01-0000.db"]);
  });
});

describe("the CLI wrapper", () => {
  const script = join(import.meta.dir, "..", "scripts", "backup-db.ts");
  const run = (...args: string[]) =>
    Bun.spawnSync({
      cmd: [process.execPath, "run", script, ...args],
      stdout: "pipe",
      stderr: "pipe",
    });

  test("prints the path and a human size, then refuses the second run", () => {
    const out = join(dir, "backups");
    const first = run("--db", db, "--out", out);
    expect(first.exitCode).toBe(0);
    const line = first.stdout.toString().trim();
    expect(line).toMatch(/^Backup: .*usage-\d{4}-\d{2}-\d{2}-\d{4}\.db \(\d/);
    expect(readdirSync(out)).toHaveLength(1);

    // Same minute -> same filename -> refused, with ONE directed line and no
    // stack trace, and without disturbing the backup that is already there.
    const second = run("--db", db, "--out", out);
    expect(second.exitCode).toBe(1);
    expect(second.stderr.toString()).toContain("backup failed: refusing to overwrite");
    expect(second.stderr.toString()).not.toContain("at <anonymous>");
    expect(readdirSync(out)).toHaveLength(1);
  });

  test("prunes older snapshots after a good backup, keeping --keep of them", () => {
    const out = join(dir, "backups");
    mkdirSync(out);
    for (const n of ["usage-2020-01-01-0000.db", "usage-2020-01-02-0000.db"]) {
      writeFileSync(join(out, n), "old");
    }
    const r = run("--db", db, "--out", out, "--keep", "2");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain(`Pruned: ${join(out, "usage-2020-01-01-0000.db")}`);
    const left = readdirSync(out).filter((f) => f.endsWith(".db")).sort();
    expect(left).toHaveLength(2);
    expect(left[0]).toBe("usage-2020-01-02-0000.db");
  });

  test("a failed backup prunes nothing", () => {
    const out = join(dir, "backups");
    mkdirSync(out);
    for (const n of ["usage-2020-01-01-0000.db", "usage-2020-01-02-0000.db"]) {
      writeFileSync(join(out, n), "old");
    }
    const r = run("--db", join(dir, "absent.db"), "--out", out, "--keep", "1");
    expect(r.exitCode).toBe(1);
    expect(readdirSync(out)).toHaveLength(2);
  });

  test("a state-copy failure still prunes: an already-copied .corrupt- aside must not stop retention", () => {
    // backupStateFiles copies .corrupt- asides under their own name and refuses
    // to overwrite, so once one has been copied EVERY later run reports a state
    // failure. Gating the prune on that would switch retention off for good.
    const out = join(dir, "backups");
    mkdirSync(out);
    const aside = "weekly-gauge.json.corrupt-2026-10-01T00-00-00";
    writeFileSync(join(dir, aside), "{");
    writeFileSync(join(out, aside), "{");
    const old = ["01", "02", "03", "04", "05"].map((d) => `usage-2020-01-${d}-0000.db`);
    for (const n of old) writeFileSync(join(out, n), "old");
    const r = run("--db", db, "--out", out, "--keep", "3");
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("backup INCOMPLETE");
    const left = readdirSync(out).filter((f) => /^usage-.*\.db$/.test(f)).sort();
    expect(left).toHaveLength(3);
    expect(left.slice(0, 2)).toEqual(old.slice(3));
    expect(existsSync(join(out, aside))).toBe(true);
  });

  test("an old snapshot that cannot be removed exits 1, backup kept", () => {
    const out = join(dir, "backups");
    // A directory with a snapshot's name: unlink fails with EPERM/EISDIR.
    mkdirSync(join(out, "usage-2019-01-01-0000.db"), { recursive: true });
    const r = run("--db", db, "--out", out, "--keep", "1");
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("1 old snapshot(s) could not be removed");
    expect(r.stdout.toString()).toMatch(/^Backup: .*usage-\d{4}-\d{2}-\d{2}-\d{4}\.db/);
    const fresh = r.stdout.toString().match(/^Backup: (\S+) /)![1];
    expect(existsSync(fresh)).toBe(true);
  });

});
