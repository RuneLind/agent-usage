// Review 6 P8: three readings that scanned one text over and over (a split
// check's negation, a class check's opening, a shell word), and the pidfiles a
// killed serve left behind.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { CLASS_CHECK_ROUND_RE, parseFixLoopStatement } from "../src/pipeline-ledger";
import { literalWord, mergeVerbsOf, ShellWords, SPLIT_NEG_BEFORE_RE } from "../src/pipeline-markers";
import {
  canonicalDbPath,
  registerServe,
  servePidfilePath,
  serveRegistrations,
  sweepDeadPidfiles,
  unregisterAll,
} from "../src/serve-registry";

/**
 * Each slow input took the old code 2-3.5 s (measured 2026-12-24) and takes
 * the new one under 0.1 s. The time is asserted, not left to the test timeout:
 * bun cannot interrupt a synchronous scan, so a slow one has to finish to fail.
 */
const SLOW_MS = 1_000;
const TIMEOUT = 120_000;
function slowOnes(scans: Record<string, () => void>): string[] {
  return Object.entries(scans).flatMap(([name, scan]) => {
    const t0 = performance.now();
    scan();
    const ms = Math.round(performance.now() - t0);
    return ms < SLOW_MS ? [] : [`${name}: ${ms} ms`];
  });
}

describe("the split check's negation", () => {
  test("a run of underscores is read once, alone, between words and inside one", () => {
    const run = "_".repeat(280);
    const refuses = (s: string) => () => expect(SPLIT_NEG_BEFORE_RE.test(s)).toBe(false);
    expect(
      slowOnes({
        alone: refuses(`not${"_".repeat(195)}/`),
        between: refuses(`not a${run}b${run}/`),
        inside: refuses(`not ${"a_".repeat(35_000)}/`),
      }),
    ).toEqual([]);
    expect(SPLIT_NEG_BEFORE_RE.test(`not${run}`)).toBe(true);
  }, TIMEOUT);

  test("at most two words sit between the negator and the phrase, underscores or not", () => {
    for (const s of ["no ", "not a ", "not a new ", "not _a_ b_", "no __ a __ b ", "didn't_do_a ", "not a_b c_d "]) {
      expect([s, SPLIT_NEG_BEFORE_RE.test(s)]).toEqual([s, true]);
    }
    for (const s of ["", "not a b c ", "not a_ b_ c_", "nota ", "x_no ", "not a/b "]) {
      expect([s, SPLIT_NEG_BEFORE_RE.test(s)]).toEqual([s, false]);
    }
  });
});

describe("the class check's opening", () => {
  test("a long run of blanks is read once", () => {
    const run = " ".repeat(3_000);
    const refuses = (s: string) => () => expect(CLASS_CHECK_ROUND_RE.test(s)).toBe(false);
    expect(slowOnes({ "one run": refuses(`${run}x`), "two runs": refuses(`${run}:${run}x`) })).toEqual([]);
  }, TIMEOUT);

  test("every opening the grammar allows still reads", () => {
    for (const open of ["", " ", ":", ": ", " : ", "** ", "**:** ", " ** ", " — ", ":  ", " (", "***,*** ", " *"]) {
      const st = parseFixLoopStatement("class-check", `class check${open}round 3 on the lexer — enumerating the states`);
      expect([open, st?.round, st?.decision]).toEqual([open, open === "" ? undefined : 3, open === "" ? undefined : "enumerate"]);
    }
    expect(CLASS_CHECK_ROUND_RE.test(":: round 3")).toBe(false);
    expect(CLASS_CHECK_ROUND_RE.test("**** **** round 3")).toBe(false);
  });
});

describe("shell words", () => {
  test("45 KB of unquoted JSON is scanned once, not from every brace", () => {
    let json = "";
    for (let i = 0; json.length < 45_000; i++) json += `{"k${i}":{"a":[1,2],"b":"x y"},"c":`;
    const commas = "{" + ",".repeat(60_000);
    expect(
      slowOnes({
        json: () =>
          expect(mergeVerbsOf(`curl -d ${json}\ngh pr merge 5`)).toMatchObject([{ kind: "pr-merge", pr: 5 }]),
        braces: () => expect(mergeVerbsOf(`echo ${"x{".repeat(6_000)}\ngh pr merge 5`)).toHaveLength(1),
        commas: () => expect(literalWord(commas)).toBe(commas),
      }),
    ).toEqual([]);
  }, TIMEOUT);

  test("a brace group is an expansion only with a comma or `..` and no space in it", () => {
    for (const w of ["{a,b}", "x{a..b}", "{a{b,c}", "{,}"]) expect([w, literalWord(w)]).toEqual([w, null]);
    for (const w of ["{a}", "{a.b}", "{a, b}", "{a,b", "{}", "a,b}"]) expect([w, literalWord(w)]).toEqual([w, w]);
  });

  test("nested and unclosed groups are scanned once each, asked from every offset", () => {
    const everyEnd = (code: string) => () => {
      const words = new ShellWords(code);
      let past = 0;
      for (let i = 0; i < code.length; i++) past += words.end(i) >= i ? 0 : 1;
      expect(past).toBe(0);
    };
    expect(
      slowOnes({
        parens: everyEnd("$(".repeat(45_000)),
        quoted: everyEnd('{"$(a)'.repeat(8_000)),
        unclosed: everyEnd("{'".repeat(14_000)),
      }),
    ).toEqual([]);
  }, TIMEOUT);

  test("a word's end is the same from every offset, in any order of asking", () => {
    // Each `end` is the offset just past the word that starts at the key.
    const cases: [string, Record<number, number>][] = [
      [`a{b{c d`, { 0: 5, 2: 5, 4: 5, 5: 5, 6: 7 }],
      [`{"a b":{"c`, { 1: 10, 2: 3, 4: 10, 8: 10, 9: 10 }],
      [`x$(a (b) "$(c)" ')' d)y z`, { 0: 23, 3: 4, 12: 13, 22: 23 }],
      [`x$(a $(b c`, { 0: 10, 3: 4, 5: 10, 7: 8 }],
      ["`a b`c d", { 0: 6, 1: 2, 5: 6 }],
      ["a${b c}d ${e", { 0: 8, 3: 4, 9: 12 }],
      [`"$(a "b" )c" d`, { 0: 12, 1: 14, 5: 8 }],
      [`"$(a)" b`, { 0: 6, 1: 8 }],
      ["a\\", { 0: 2, 1: 2 }],
    ];
    for (const [code, ends] of cases) {
      const at = Object.keys(ends).map(Number);
      for (const order of [at, [...at].reverse()]) {
        const words = new ShellWords(code);
        for (const i of order) expect([code, i, words.end(i)]).toEqual([code, i, ends[i]!]);
      }
    }
  });

  test("a word's first and last characters are literalWord's, from every offset", () => {
    for (const w of [
      "gh", "/usr/local/bin/gh", `"/a b/"g\\h`, "'timeout'", `{x{command`, `{"a":1,"b":2`, "a{b,c}d", "{a..b}gh", "$X/gh", "{x$Y",
      `"a$b"`, "command-with-tail", "a/printf", "\\\ngh", "{,/git", `'open`, "\\",
    ]) {
      const words = new ShellWords(w);
      for (let i = w.length - 1; i >= 0; i--) {
        const word = w.slice(i, words.end(i));
        const lit = literalWord(word);
        expect([w, i, words.head(i)]).toEqual([w, i, (lit ?? word).slice(0, 8)]);
        const base = (lit ?? "").split("/").pop()!;
        if (base.length < 8) expect([w, i, words.base(i)]).toEqual([w, i, base]);
        else expect(words.base(i)).toHaveLength(8);
      }
    }
  });
});

describe("the pidfiles of killed serves", () => {
  let dir: string;
  let db: string;
  beforeEach(() => {
    dir = canonicalDbPath(mkdtempSync(join(tmpdir(), "p8-")));
    db = join(dir, "usage.db");
  });
  afterEach(() => {
    unregisterAll();
    rmSync(dir, { recursive: true, force: true });
  });
  /** A pid that ran and is gone. */
  const deadPid = () => Bun.spawnSync(["true"]).pid;
  const plant = (pid: number, over: Record<string, unknown> = {}, forDb = db) => {
    const file = servePidfilePath(forDb, pid);
    writeFileSync(file, JSON.stringify({ pid, port: 1, startedAtMs: 5_000, db: forDb, host: hostname(), ...over }));
    return file;
  };

  test("registerServe removes a dead serve's file and keeps its own and a live one's", () => {
    const dead = plant(deadPid());
    // Written before `host` was: removed on the same terms.
    const old = plant(deadPid(), { host: undefined });
    // The parent is alive; the reader calls the file stale (an earlier process
    // wrote it), and it still stays until that pid is gone.
    const reused = plant(process.ppid);
    const r = registerServe(db, 8799) as { file: string };
    expect([dead, old, reused, r.file].map((f) => existsSync(f))).toEqual([false, false, true, true]);
    expect(serveRegistrations(db).live.map((x) => x.pid)).toEqual([process.pid]);
    expect(JSON.parse(readFileSync(r.file, "utf8")).host).toBe(hostname());
  });

  test("a file this process wrote stays, whatever pid it names", () => {
    const first = registerServe(db, 1, deadPid()) as { file: string };
    registerServe(db, 1);
    expect(existsSync(first.file)).toBe(true);
  });

  test("a dead pid's file stays when it is another host's, another DB's, unreadable or not a plain file", () => {
    const pid = deadPid();
    const gone = () => true;
    const other = join(dir, "other.db");
    const kept = [
      plant(9_001, { host: "not-this-host" }),
      plant(9_002, { db: other }),
      plant(9_003, { pid: 9_004 }),
      plant(9_005, {}, other),
    ];
    const torn = servePidfilePath(db, 9_006);
    writeFileSync(torn, "");
    const linked = servePidfilePath(db, 9_007);
    const target = join(dir, "zz.serve-9007.pid");
    writeFileSync(target, JSON.stringify({ pid: 9_007, db, host: hostname() }));
    symlinkSync(target, linked);
    const folder = servePidfilePath(db, 9_009);
    mkdirSync(folder);
    for (const name of ["usage.db.serve-9010.pid.bak", "usage.db.serve-09011.pid", "xusage.db.serve-9012.pid", "usage.db"]) {
      writeFileSync(join(dir, name), JSON.stringify({ pid: Number(/\d+/.exec(name)?.[0]), db }));
    }
    const before = readdirSync(dir).sort();
    expect(sweepDeadPidfiles(db, gone)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect([...kept, torn, linked, folder].every((f) => existsSync(f))).toBe(true);
    const mine = plant(pid);
    expect(sweepDeadPidfiles(db)).toEqual([mine]);
  });

  test("a file whose DB path reaches this one through a symlink is this DB's", () => {
    const link = join(dir, "link");
    symlinkSync(dir, link);
    writeFileSync(db, "");
    const file = plant(9_001, { db: join(link, "usage.db") });
    expect(sweepDeadPidfiles(join(link, "usage.db"), () => true)).toEqual([file]);
  });

  // As root the signal is allowed, so pid 1 would not show the EPERM answer.
  test.skipIf(process.getuid?.() === 0)("a live pid this user may not signal keeps its file", () => {
    let code: string | undefined;
    try {
      process.kill(1, 0);
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("EPERM");
    const init = plant(1);
    expect(sweepDeadPidfiles(db)).toEqual([]);
    expect(existsSync(init)).toBe(true);
  });

  test("a directory that cannot be listed sweeps nothing and does not throw", () => {
    expect(sweepDeadPidfiles(join(dir, "missing", "usage.db"), () => true)).toEqual([]);
  });

  test("a serve refused by a running rebuild sweeps nothing", () => {
    const dead = plant(deadPid());
    writeFileSync(`${db}.rebuild.lock`, JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), db }));
    expect(registerServe(db, 1)).toHaveProperty("refused");
    expect(existsSync(dead)).toBe(true);
  });
});
