// The CLI (src/main.ts) driven as a subprocess over a fixture tree.
//
// main.ts had no test at all, and that is exactly where the defect this file
// pins down lived: `ingest` and `sync` each hand-wrote the scanner's sink
// object and both omitted `sessionMeta`, so a CLI ingest harvested every
// session title into a Map that died with the process — while persisting the
// cursor that stops the next scan from re-reading those bytes. The title was
// gone for good, and every in-process test passed, because every in-process
// test built its own scanner.
//
// So the assertion that matters is not "the CLI runs": it is that the CLI's
// ingest and the serve path's ingest (`runIngest`) leave the SAME six tables
// behind. Never against the real data/usage.db — the subprocess is run with its
// cwd in a temp dir, so even a dropped `--db` could not reach it.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { shortHostname, SqliteStore } from "../src/store";
import { runIngest } from "../src/server";
import {
  absolutizeConfig,
  knownHostsFromConfig,
  opencodeDbPath,
  parseConfig,
} from "../src/config";
// Importable because src/main.ts guards its own `main()` behind
// `import.meta.main` — see the note there.
import {
  IDLE_INGEST_LOG_MS,
  makeIngestLogger,
  opencodeHostLabel,
  opencodeLine,
  opencodeSource,
  openStore,
  parseArgs,
  parseServeArgs,
  resolveDb,
  serveIngestLogger,
  storableRoots,
} from "../src/main";
import {
  dumpSqlite,
  FIXTURE_AGENT_ID,
  writeIngestFixture,
  FIXTURE_ROW_COUNT,
  FIXTURE_SESSION,
  FIXTURE_TITLE,
} from "./ingest-fixture";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");

/** Roughly 10x the observed cold-start cost of one `usage ingest` run. */
const CLI_TIMEOUT_MS = 30_000;

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-main-"));
  root = writeIngestFixture(dir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Run the CLI as a subprocess, cwd'd into the temp dir.
 *
 * `process.execPath` rather than a PATH-resolved "bun": the same discipline the
 * capture/reap suites apply with `/bin/bash`, and here it also guarantees the
 * child is the interpreter running this test rather than whichever bun a CI
 * PATH happens to offer. The env is minimal and explicit for the same reason —
 * anything inherited could only introduce machine-dependence.
 *
 * `--no-config` ON EVERY CONFIGLESS `ingest` BELOW, and it is not cosmetic.
 * `ingest`/`serve` fall back to the repo's own `claude-usage.json`, whose path
 * is derived from the source tree and not from `$HOME` — so without the flag
 * these subprocesses would load the developer's real sync config (production
 * DB path, `mini`/`macpro` host labels, the macpro mirror as a second root) on
 * a machine that has one and take the configless path in CI, which does not.
 * Two different code paths behind one green suite. The flag is the explicit
 * spelling of "no config", and it makes the two identical again.
 */
function cli(...args: string[]): { code: number; out: string; err: string } {
  return runCli({}, ...args);
}

/**
 * `cli` with the three knobs the config-floor cases need: a different `main.ts`
 * (see `checkoutWithConfig`), extra environment (`CLAUDE_USAGE_CONFIG`), and a
 * different cwd — which the relative-root cases need because a relative root IS
 * a statement about the cwd, and `..` cannot be exercised from the top of the
 * fixture tree.
 */
function runCli(
  opts: { main?: string; env?: Record<string, string>; cwd?: string },
  ...args: string[]
): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", opts.main ?? MAIN, ...args],
    cwd: opts.cwd ?? dir,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: dir, ...(opts.env ?? {}) },
    timeout: CLI_TIMEOUT_MS,
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

/**
 * A second checkout of `src/` inside the temp tree, with `claude-usage.json`
 * beside it — the only way to drive the UNTYPED default-config path without
 * `CLAUDE_USAGE_CONFIG`, because `DEFAULT_CONFIG_PATH` is derived from the
 * source tree rather than from `$HOME`. (The copy is cheap and
 * dependency-free — this repo has no runtime dependencies.)
 *
 * `null` means "no config beside it", which is the CI checkout's own shape:
 * `claude-usage.json` is gitignored.
 *
 * Returns the `src/main.ts` to run.
 */
function checkoutWithConfig(json: string | null): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  cpSync(join(import.meta.dir, "..", "src"), join(repo, "src"), { recursive: true });
  const cfg = join(repo, "claude-usage.json");
  if (json === null) rmSync(cfg, { force: true });
  else writeFileSync(cfg, json);
  return join(repo, "src", "main.ts");
}

/**
 * Nothing on stderr that reads like a failure.
 *
 * Not `toBe("")`: a toolchain is free to write an install or deprecation notice
 * there, and a suite that fails on that is a suite people learn to ignore. The
 * exit code is asserted separately, so this is the second, narrower net.
 */
function expectNoErrors(err: string): void {
  expect(err).not.toMatch(/error|Error|ERROR|not found|Traceback/);
}

describe("usage ingest", () => {
  test("persists the harvested session title (the sessionMeta omission)", () => {
    const db = join(dir, "cli.db");
    const r = cli("ingest", "--no-config", "--db", db, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);

    const store = new SqliteStore(db, { host: "h" });
    // Fails on pre-factory main.ts: the scan harvested this title into the
    // scanner's discarded in-memory Map instead of the store.
    expect(store.sessionPromptTitle(FIXTURE_SESSION)).toBe(FIXTURE_TITLE);
    store.close();
  });

  test("writes exactly what the serve-path ingest writes", () => {
    const cliDb = join(dir, "cli.db");
    expect(cli("ingest", "--no-config", "--db", cliDb, root).code).toBe(0);

    const serveDb = join(dir, "serve.db");
    // No explicit host on EITHER side: the CLI opens its store with the default
    // (`usage ingest <root>` takes bare-string roots, so rows carry the store's
    // own host), and `messages.host` is part of the dump, so the reference side
    // has to default it the same way.
    const serveStore = new SqliteStore(serveDb);
    runIngest(serveStore, { roots: [root] });

    const cliStore = new SqliteStore(cliDb);
    expect(dumpSqlite(cliStore)).toEqual(dumpSqlite(serveStore));
    cliStore.close();
    serveStore.close();
  });

  test("reports row counts and is idempotent on a second run", () => {
    const db = join(dir, "cli.db");
    const first = cli("ingest", "--no-config", "--db", db, root);
    expect(first.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );

    const second = cli("ingest", "--no-config", "--db", db, root);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`Claude message rows: ${FIXTURE_ROW_COUNT} total, 0 new`);

    // "0 new" is NOT evidence the cursors were persisted: message-id dedup
    // makes a full re-read report 0 new just as happily, which is exactly how a
    // dropped `cursors` sink would hide here. The cursors themselves have to be
    // read back — and they have to be at EOF, or the next ingest re-reads bytes
    // this one already charged for.
    const store = new SqliteStore(db);
    const cursors = store.db
      .query("SELECT file, offset FROM cursors")
      .all() as { file: string; offset: number }[];
    expect(cursors.length).toBe(2); // the main transcript and the subagent's
    for (const c of cursors) expect(c.offset).toBe(statSync(c.file).size);
    store.close();
  });

  test("never touches the default DB when --db is given", () => {
    const db = join(dir, "cli.db");
    expect(cli("ingest", "--no-config", "--db", db, root).code).toBe(0);
    expect(existsSync(join(dir, "data", "usage.db"))).toBe(false);
    expect(existsSync(db)).toBe(true);
  });
});

/**
 * A config file in the temp dir, valid for the fixture tree. `localHost` is a
 * LABEL, deliberately unlike any real `hostname -s` — which is the whole point
 * of the tests below.
 */
function writeConfig(over: Record<string, unknown> = {}): string {
  const path = join(dir, "claude-usage.json");
  writeFileSync(
    path,
    JSON.stringify({
      localRoot: root,
      localHost: "mini",
      remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/", root: "data/remote/macpro" }],
      ...over,
    }),
  );
  return path;
}

/**
 * THE THIRD SOURCE, driven through the CLI verbs that build it.
 *
 * This is the pin for the failure the source itself invites: `serve`'s tick,
 * `ingest` and `sync` each used to build their scanners inline, so a source
 * wired into one of them was silently absent from the other two — and `ingest`
 * is the verb a first backfill and `--relink` recovery actually run. All three
 * now go through `runIngest`, and these tests are what would notice if one of
 * them stopped.
 */
describe("the opencode source reaches every verb", () => {
  /** The sanitized opencode corpus, as a database in this test's temp dir. */
  function writeOpencodeDb(): string {
    const path = join(dir, "opencode.db");
    const db = new Database(path, { create: true });
    db.exec(
      readFileSync(
        join(import.meta.dir, "fixtures", "opencode", "opencode-sanitized.sql"),
        "utf8",
      ),
    );
    db.close();
    return path;
  }

  test("opencode rows are filed under THIS machine, not the config's localHost", () => {
    // The end-to-end pin for `opencodeHostLabel`, driven through the verb an
    // operator actually runs. This config is the deployed producer's shape: it
    // SERVES nothing (`localHost` names the other machine) and pushes to it, and
    // `hostAliases` is where the two names for this machine already meet. Filing
    // opencode rows under `localHost` put every one of them on a host that has
    // never run opencode.
    const db = join(dir, "hostlabel.db");
    const cfg = writeConfig({
      opencodeDb: writeOpencodeDb(),
      hostAliases: { [shortHostname()]: "macpro" },
    });
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);

    const s = new SqliteStore(db);
    const hosts = s.db
      .query("SELECT DISTINCT host FROM messages WHERE provider = 'opencode'")
      .all() as { host: string }[];
    expect(hosts).toEqual([{ host: "macpro" }]);
    // ...and the Claude rows from the same pass keep the label their ROOT names
    // (`localHost`), so this is about the opencode source and not about the
    // store's default host having moved.
    const claudeHosts = s.db
      .query("SELECT DISTINCT host FROM messages WHERE provider = 'claude'")
      .all() as { host: string }[];
    expect(claudeHosts).toEqual([{ host: "mini" }]);
    s.close();
  });

  test("a relative opencodeDb resolves against the CONFIG FILE, not the cwd", () => {
    // Same rule as every other path in the config (see `absolutizeConfig`): the
    // base is the config file's own directory. A cwd-relative source path would
    // make the watermark's key — the absolute db path — depend on which
    // directory the ingest was launched from, and each shell would then get its
    // own cursor and its own full re-read.
    const cfg = absolutizeConfig(
      parseConfig(JSON.stringify({ opencodeDb: "state/opencode.db", remotes: [] })),
      "/srv/example",
    );
    expect(cfg.opencodeDb).toBe("/srv/example/state/opencode.db");
    expect(opencodeDbPath(cfg)).toBe("/srv/example/state/opencode.db");
    // An absolute value passes through untouched, and an absent key stays absent
    // — there is deliberately NO default path (see `SyncConfig.opencodeDb`).
    expect(
      absolutizeConfig(
        parseConfig(JSON.stringify({ opencodeDb: "/abs/opencode.db", remotes: [] })),
        "/srv/example",
      ).opencodeDb,
    ).toBe("/abs/opencode.db");
    expect(opencodeDbPath(parseConfig(JSON.stringify({ remotes: [] })))).toBeNull();
    expect(opencodeDbPath(null)).toBeNull();
  });

});

describe("config + positional roots", () => {
  test("ingest --config X <root> stores rows under the config's own host label", () => {
    // THE DEFECT: with a config, the store gets `knownHosts` = ["mini",
    // "macpro"] but kept defaulting its own `host` to `shortHostname()`
    // ("example-mini"). A positional root carries no per-root host, so every row
    // took that default and the host guard threw on the FIRST one — this whole
    // command was unrunnable, and the same wiring under `serve --config X <dir>`
    // failed every tick forever behind a caught exception.
    const db = join(dir, "cfg.db");
    const cfg = writeConfig();
    const r = cli("ingest", "--db", db, "--config", cfg, root);
    expectNoErrors(r.err);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `Claude message rows: ${FIXTURE_ROW_COUNT} total, ${FIXTURE_ROW_COUNT} new`,
    );

    const store = new SqliteStore(db);
    expect(store.hostHistogram()).toEqual([{ host: "mini", messages: FIXTURE_ROW_COUNT }]);
    store.close();
  });

  test("openStore takes the host from the same file as the allow-list", () => {
    const cfg = absolutizeConfig(
      parseConfig(JSON.stringify({ localHost: "mini", remotes: [] })),
      dir,
    );
    const store = openStore(join(dir, "os.db"), cfg, null);
    expect(store.host).toBe("mini");
    // And the pair is consistent: the store's own default host passes its own
    // guard, which is the invariant that was broken.
    expect(() =>
      store.upsert({
        dedupKey: "k",
        messageId: "k",
        requestId: "r",
        timestamp: "2026-08-03T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/p",
        sessionId: "s",
        sourceFile: "/p/s.jsonl",
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      }),
    ).not.toThrow();
    store.close();
  });

  test("openStore hands the store the config's repoPaths as folder names", () => {
    // `blog-skriver` is a configured checkout with no `messages.project` row, so
    // only the repoPaths seed can make it a folder name.
    const cfg = absolutizeConfig(
      parseConfig(
        JSON.stringify({ localHost: "mini", repoPaths: { "rune/blog-skriver": "/src/blog-skriver" } }),
      ),
      dir,
    );
    const store = openStore(join(dir, "os-repos.db"), cfg, null, () => {});
    store.upsertSessionMeta({ sessionId: "s", title: "write the post", createdAt: "t1" });
    store.upsertCustomTitle("s", "blog-skriver");
    expect(store.sessionDisplayNames(["s"]).get("s")).toBe("write the post");
    store.close();
  });

  test("no config, no opinion: the store keeps its hostname default", () => {
    const store = openStore(join(dir, "os2.db"), null, null);
    expect(store.host).toBe(new SqliteStore(join(dir, "os3.db")).host);
    store.close();
  });
});

describe("--db resolution", () => {
  test("a TYPED --db wins even when it equals the default string", () => {
    const cfg = absolutizeConfig(parseConfig(JSON.stringify({ db: "/cfg/usage.db" })), dir);
    // The bug: `data/usage.db` typed out and `data/usage.db` defaulted are the
    // same string, and comparing to the default silently threw away the
    // operator's instruction and opened the config's DB instead.
    expect(resolveDb("data/usage.db", cfg, true)).toBe("data/usage.db");
    expect(resolveDb("data/usage.db", cfg, false)).toBe("/cfg/usage.db");
    expect(resolveDb("/elsewhere.db", cfg, true)).toBe("/elsewhere.db");
    expect(resolveDb("data/usage.db", null, false)).toBe("data/usage.db");
  });

  test("both parsers report whether --db was typed", () => {
    expect(parseArgs(["--db", "data/usage.db", "root"])).toMatchObject({
      db: "data/usage.db",
      dbExplicit: true,
      rest: ["root"],
    });
    expect(parseArgs(["root"])).toMatchObject({ db: "data/usage.db", dbExplicit: false });
    expect(parseServeArgs(["--db", "data/usage.db"])).toMatchObject({ dbExplicit: true });
    expect(parseServeArgs([])).toMatchObject({ dbExplicit: false });
  });
});

/**
 * The config FLOOR: `ingest`/`serve` fall back to the default config, and
 * `--no-config` is the only way to opt out.
 *
 * What this closes: a bare `usage ingest` from the repo used to open
 * `data/usage.db` (cwd-relative — the production DB) with no `pathBase`, no
 * `knownHosts` and `host = shortHostname()`. Ten rows landed under
 * `example-mini` that way, and migration 11 is cleaning them up.
 */
describe("the config floor", () => {
  test("an invalid config is an EXIT on the write paths, not a shrug", () => {
    // `report` swallows this (see `defaultConfigIfPresent`): the worst a wrong
    // read does is print the wrong window. `ingest` would write.
    const bad = join(dir, "broken.json");
    writeFileSync(bad, "{ not json");
    const db = join(dir, "never.db");
    const r = cli("ingest", "--db", db, "--config", bad, root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid config");
    // Nothing was opened, so nothing was created.
    expect(existsSync(db)).toBe(false);
    expect(existsSync(join(dir, "data", "usage.db"))).toBe(false);
  });

  test("a BROKEN default config exits 1 — absent is not the same as invalid", () => {
    // The one leg `--config <broken>` cannot reach: `DEFAULT_CONFIG_PATH` is
    // derived from the source tree, so exercising the untyped path means running
    // a copy of `src/` with a broken `claude-usage.json` beside it. (The copy is
    // cheap and dependency-free — this repo has no runtime dependencies.)
    //
    // Why it must exit rather than shrug: swallowing the parse failure into a
    // null config is precisely the unguarded path this PR closes — cwd-relative
    // DB, no `pathBase`, no `knownHosts`, `host = shortHostname()`. Under the
    // serve plist that is the live database, unattended.
    const main = checkoutWithConfig("{ not json");
    const db = join(dir, "never2.db");
    const proc = runCli({ main }, "ingest", "--db", db, root);
    expect(proc.code).toBe(1);
    expect(proc.err).toContain("Invalid config");
    expect(proc.err).toContain("--no-config");
    expect(existsSync(db)).toBe(false);

    // ABSENT, same tree: the config is removed and the very same command runs.
    checkoutWithConfig(null);
    const ok = runCli({ main }, "ingest", "--db", db, root);
    expect(ok.code).toBe(0);
    expect(existsSync(db)).toBe(true);
  });

  test("--relink refuses without a config", () => {
    // `--relink` clears every main-transcript cursor and the re-read that
    // follows re-runs `host = excluded.host` over all of history — the
    // 2026-07-07 mechanism. There is no configless spelling of that.
    const db = join(dir, "relink.db");
    const r = cli("ingest", "--no-config", "--relink", "--db", db, root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--relink needs a config");
    expect(existsSync(db)).toBe(false);
  });

  test("both parsers understand --no-config", () => {
    expect(parseArgs(["--no-config", "root"])).toMatchObject({
      noConfig: true,
      config: undefined,
      rest: ["root"],
    });
    expect(parseArgs(["root"])).toMatchObject({ noConfig: false });
    expect(parseServeArgs(["--no-config"])).toMatchObject({ noConfig: true });
    expect(parseServeArgs([])).toMatchObject({ noConfig: false });
  });

  test("storableRoots unions the scan roots with the sources that are not roots", () => {
    // `codexRootDir` is a DEFAULT, not a config field — the deployed config sets
    // no `codexRoot` — so a union built from the config's literal keys would
    // refuse all 28 `~/.codex/sessions` cursor keys. The opencode database
    // contributes its DIRECTORY, because its rows' `source_file` IS the database
    // file.
    const cfg = absolutizeConfig(
      parseConfig(
        JSON.stringify({ localRoot: "/tree", opencodeDb: "/state/opencode.db" }),
      ),
      dir,
    );
    expect(storableRoots(cfg, [{ dir: "/tree", host: "mini" }])).toEqual([
      "/tree",
      `${homedir()}/.codex/sessions`,
      "/state",
    ]);
    // No config at all still names the Codex default, and nothing for opencode.
    expect(storableRoots(null, ["/tmp/tree"])).toEqual([
      "/tmp/tree",
      `${homedir()}/.codex/sessions`,
    ]);
  });

  test("an EMPTY root is dropped rather than passed on as a root", () => {
    // `""` is not a narrow root, it is the absence of one: the store's
    // containment test asks whether a key starts with `<root>/`, and for `""`
    // that is `/` — every absolute key on the machine. One entry like that turns
    // the whole guard into a rubber stamp while every other root goes on looking
    // meaningful, and nothing fails. It can arrive from a `dirname` of a bare
    // filename or an empty positional argument.
    expect(storableRoots(null, ["", "/tmp/tree"])).toEqual([
      "/tmp/tree",
      `${homedir()}/.codex/sessions`,
    ]);
  });

  test("openStore hands the store exactly the roots the guard measures against", () => {
    // THE CLI-TO-GUARD WIRING, and it is pinned here because it cannot be
    // pinned anywhere else: a scanner's keys are under the roots it was handed
    // by construction, so no CLI run ever trips containment and a call site that
    // dropped its roots would behave identically on every input this repo has.
    // (`openStore`'s third argument is REQUIRED for the same reason — dropping
    // it at either write call site is a type error, which `make test` catches.)
    const cfg = absolutizeConfig(
      parseConfig(
        JSON.stringify({ localRoot: "/tree", opencodeDb: "/state/opencode.db" }),
      ),
      dir,
    );
    const wired = openStore(join(dir, "wire.db"), cfg, [{ dir: "/tree", host: "mini" }]);
    expect(wired.storableRootDirs).toEqual([
      "/tree",
      `${homedir()}/.codex/sessions`,
      "/state",
    ]);
    wired.close();
    // ...and `null` is the spelling that leaves the containment half off.
    const unscanned = openStore(join(dir, "wire2.db"), cfg, null);
    expect(unscanned.storableRootDirs).toBeNull();
    unscanned.close();
  });

  test("--config and --no-config together is an error, not a silent winner", () => {
    // They used to resolve, silently, to CONFIGLESS — the exact unguarded path
    // the `--config` the operator also typed was asking to close.
    const cfg = writeConfig();
    const db = join(dir, "conflict.db");
    const i = cli("ingest", "--config", cfg, "--no-config", "--db", db, root);
    expect(i.code).toBe(1);
    expect(i.err).toContain("contradict each other");
    expect(existsSync(db)).toBe(false);
    const s = cli("serve", "--port", "0", "--config", cfg, "--no-config", "--db", db);
    expect(s.code).toBe(1);
    expect(s.err).toContain("contradict each other");
    expect(existsSync(db)).toBe(false);
  });

});

/**
 * THE CONFIGLESS RELATIVE ROOT, in every spelling an operator can type.
 *
 * `--no-config` has no `pathBase`, so relative keys are what it stores BY
 * DESIGN, and its roots are handed to the containment guard the same as any
 * other. The two sides are then built by different code: the walker
 * concatenates the root onto each path it finds, while the guard runs both
 * sides through `normalizePathSpelling`. For `.` and `./` those disagree —
 * `normalize("./p/s.jsonl")` is `p/s.jsonl`, which starts with neither `./` nor
 * the normalized root `.` plus a separator — so the guard refused the walker's
 * own keys, out of the scan, as an unhandled throw with a `<db>-wal` left
 * behind. `./tree`, `..` and `../tree` all survive that (their normalized root
 * keeps a real prefix), which is why the round-1 pin on `./tree` missed it.
 *
 * So the pin is the whole spelling family, not one member of it — and the `.`
 * case additionally pins the STORED spelling, because these keys are what
 * `cursors.file` is keyed by: a key that normalized on the way in would miss
 * its own cursor on the next run of the same command.
 */
describe("configless relative roots", () => {

  test("a `.` root stores the keys its walker built, byte for byte", () => {
    // The exact spelling 2984148 (this PR's first commit, before the
    // containment half existed) wrote for this tree. Nothing normalizes a key
    // on the way in and nothing may start: `cursors.file` is these strings.
    const db = join(dir, "dot.db");
    expect(runCli({ cwd: dir }, "ingest", "--no-config", "--db", db, ".").code).toBe(0);
    const store = new SqliteStore(db);
    const keys = (
      store.db
        .query("SELECT DISTINCT source_file AS f FROM messages ORDER BY 1")
        .all() as { f: string }[]
    ).map((r) => r.f);
    const project = "-Users-rune-source-private-torrent-manager";
    store.close();
    expect(keys).toEqual([
      `./projects/${project}/${FIXTURE_SESSION}.jsonl`,
      `./projects/${project}/${FIXTURE_SESSION}/subagents/agent-${FIXTURE_AGENT_ID}.jsonl`,
    ]);
  });

  test("a relative positional root is refused before any database exists", () => {
    // It was refused anyway — the store has a `pathBase`, so the first upsert
    // threw — but it threw from inside the scan: an unhandled stack trace, and a
    // freshly created, freshly migrated database plus its -wal left behind by a
    // command that stored nothing.
    const cfg = writeConfig();
    const db = join(dir, "rel.db");
    const r = cli("ingest", "--config", cfg, "--db", db, "./tree");
    expect(r.code).toBe(1);
    expect(r.err).toContain("refusing to scan the relative root");
    // A diagnostic, not a trace.
    expect(r.err).not.toContain("at <anonymous>");
    expect(existsSync(db)).toBe(false);
    expect(existsSync(`${db}-wal`)).toBe(false);
    // `serve` takes the same gate, and there it is a KeepAlive crash loop.
    const s = cli("serve", "--port", "0", "--config", cfg, "--db", db, "./tree");
    expect(s.code).toBe(1);
    expect(s.err).toContain("refusing to scan the relative root");
    expect(existsSync(db)).toBe(false);
  });
});

/**
 * THE EVERYTHING-ROOT, refused where a refusal is a diagnostic.
 *
 * `/` as a storable root turns the containment half into a rubber stamp, and
 * the store refuses it — from its CONSTRUCTOR, which is the wrong place for a
 * refusal the CLI can reach: under launchd that is an unhandled throw on every
 * start, i.e. the KeepAlive loop this PR set out to remove. Two ways in, and
 * neither needs an operator to type `/` as a root: `dirname` of an
 * `opencodeDb` at the filesystem root is `/`, and `usage ingest /` is one
 * character. The constructor guard stays as the last resort (pinned in
 * test/store.test.ts) — these pin that nothing routine reaches it.
 */
describe("a root that contains everything is refused before the store opens", () => {
  /**
   * Every fact one refused run has to show, in ONE object: the exit, the
   * diagnostic, the absence of a trace, the absence of the CONSTRUCTOR's
   * refusal (which is what "before the store opens" means), and the absence of
   * the database a constructor throw leaves behind.
   *
   * One `expect` rather than five, because as five only the first to fail would
   * ever be reached — and an assertion that is never reached is an assertion
   * never shown to be able to fail.
   */
  function refusal(db: string, r: { code: number; err: string }) {
    return {
      code: r.code,
      diagnosed: r.err.includes("refusing to scan"),
      trace: /\n\s+at /.test(r.err),
      fromConstructor: r.err.includes("refusing to open a store"),
      db: existsSync(db),
    };
  }
  const REFUSED = {
    code: 1,
    diagnosed: true,
    trace: false,
    fromConstructor: false,
    db: false,
  };

  test("`ingest /` is a diagnostic, not a constructor throw", () => {
    const db = join(dir, "slash.db");
    expect(refusal(db, cli("ingest", "--no-config", "--db", db, "/"))).toEqual(REFUSED);
  });

  test("an opencodeDb at the filesystem root is refused on every verb that opens a store", () => {
    const cfg = writeConfig({ opencodeDb: "/opencode.db" });
    const db = join(dir, "opencode-root.db");
    // `sync` is in here because its store is opened past an rsync of every
    // configured remote: a root it was never going to accept has to cost
    // nothing, so its gate is before the pull, not before the open.
    const verbs = [
      ["ingest", "--config", cfg, "--db", db, root],
      ["serve", "--port", "0", "--config", cfg, "--db", db],
      ["sync", "--config", cfg, "--db", db],
    ];
    expect(
      verbs.map((argv) => ({ verb: argv[0], ...refusal(db, cli(...argv)) })),
    ).toEqual(verbs.map((argv) => ({ verb: argv[0], ...REFUSED })));
  });
});

describe("makeIngestLogger (the quiet serve tick)", () => {
  /** A logger over a fake clock, collecting the lines it would have printed. */
  function harness(idleMs = IDLE_INGEST_LOG_MS) {
    const lines: string[] = [];
    let nowMs = Date.parse("2026-08-03T09:00:00.000Z");
    const log = makeIngestLogger(() => 1000, {
      now: () => nowMs,
      log: (l) => lines.push(l),
      idleMs,
    });
    /** One tick's counts, spelled the way the serve loop spells them. */
    const tick = (claude: number, opencode = 0, opencodeSkipped: string | null = null, opencodePipeline = 0) =>
      log({ claude, opencode, opencodeSkipped, opencodePipeline });
    return { lines, log: tick, advance: (ms: number) => (nowMs += ms) };
  }

  test("an unchanged opencode database prints no line of its own, and the heartbeat names it", () => {
    const lines: string[] = [];
    let nowMs = Date.parse("2026-08-03T09:00:00.000Z");
    const log = makeIngestLogger(() => 1000, { now: () => nowMs, log: (l) => lines.push(l) });
    const counts = { claude: 0, opencode: 0, opencodeSkipped: null, opencodePipeline: 0 };
    log(counts);
    nowMs += 60_000;
    log({ ...counts, opencodeUnchanged: true });
    expect(lines).toHaveLength(1);
    nowMs += IDLE_INGEST_LOG_MS;
    log({ ...counts, opencodeUnchanged: true });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toEndWith("(1,000 total), opencode unchanged");
  });

  test("a no-change tick logs NOTHING after the first line", () => {
    const h = harness();
    // The first tick after a restart always speaks — a human is looking then.
    h.log(0);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain("ingest: 0 new Claude message rows (1,000 total)");

    // 59 minutes of once-a-minute idle ticks: silence. This is the 39,000-line
    // log the change exists for — at the deployed `--interval 1` the old
    // logger wrote every one of these.
    for (let i = 0; i < 59; i++) {
      h.advance(60_000);
      h.log(0);
    }
    expect(h.lines).toHaveLength(1);
  });

  test("but says something once an hour, so silence still means 'alive'", () => {
    const h = harness();
    h.log(0);
    h.advance(60 * 60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
    // ...and the hourly clock restarts from the line it just wrote.
    h.advance(59 * 60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
  });

  test("the line SPLITS the providers, and a skipped source breaks the silence", () => {
    const h = harness();
    h.log(0); // startup line
    h.advance(60_000);

    // opencode rows are work: a tick that wrote only those must not read as an
    // idle tick, and must not have its rows counted as Claude ones.
    h.log(0, 40);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain("ingest: 0 new Claude message rows");
    expect(h.lines[1]).toContain("40 new opencode rows");

    // A configured source that did not run is exactly what a quiet log hides.
    h.advance(60_000);
    h.log(0, 0, "no opencode database at /gone.db");
    expect(h.lines).toHaveLength(3);
    expect(h.lines[2]).toContain("opencode SKIPPED (no opencode database at /gone.db)");

    // The source coming BACK is news too — the reason changed, from a string to
    // null — so the recovery gets its one line.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(4);
    expect(h.lines[3]).not.toContain("SKIPPED");

    // ...and a plain idle tick after that is silent again, so the three lines
    // above are about the opencode fields rather than about the quiet policy
    // having been lost.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(4);
  });

  test("a skip reason that does not CHANGE stops being news after one line", () => {
    // The spam this qualifier exists for. `opencodeSkipped` is recomputed from a
    // persistent condition (a database path that is not there) on every tick, so
    // without the change test every one of them was "notable" — one line a
    // minute under the serve plist's `--interval 1`, 1,440 a day, all saying the
    // same sentence.
    const h = harness();
    const reason = "no opencode database at /gone.db";
    h.log(0, 0, reason); // startup line, which also carries the reason
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(`opencode SKIPPED (${reason})`);

    // 59 more minutes of the same failure: nothing more to say.
    for (let i = 0; i < 59; i++) {
      h.advance(60_000);
      h.log(0, 0, reason);
    }
    expect(h.lines).toHaveLength(1);

    // The hourly heartbeat still fires, and still carries the reason — silence
    // must not become "we forgot to mention the source is down".
    h.advance(60_000);
    h.log(0, 0, reason);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain(`opencode SKIPPED (${reason})`);

    // A DIFFERENT reason is news immediately, inside the idle hour.
    h.advance(60_000);
    h.log(0, 0, "cannot open the opencode database read-only at /gone.db");
    expect(h.lines).toHaveLength(3);
    expect(h.lines[2]).toContain("cannot open the opencode database read-only");
  });

  test("a tick that ingested rows always logs, and resets the idle clock", () => {
    const h = harness();
    h.log(0); // startup line
    h.advance(60_000);
    h.log(7);
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]).toContain("ingest: 7 new Claude message rows");
    // The work line counts as the hourly heartbeat: an idle tick right after it
    // is still quiet.
    h.advance(60_000);
    h.log(0);
    expect(h.lines).toHaveLength(2);
  });
});

describe("opencodeHostLabel (which machine an opencode row is filed under)", () => {
  /** The deployed shape: this checkout serves nothing and pushes to the mini. */
  const producerCfg = () =>
    parseConfig(
      JSON.stringify({
        localHost: "mini",
        hostAliases: { "example-mini": "mini", "example-laptop": "macpro" },
        remotes: [{ host: "macpro", sshTarget: "macpro:.claude/projects/" }],
      }),
    );

  test("is the label of THIS machine, not the config's localHost", () => {
    // THE BUG THIS PINS. `localHost` is the label of the machine that SERVES the
    // dashboard; on a producer host, that is a different machine. Filing
    // opencode rows under it puts every one of them on a host that has never run
    // opencode — the `messages.host` corruption class the 2026-07-07 incident is
    // named for, and one no total can see.
    expect(opencodeHostLabel(producerCfg(), "example-laptop")).toBe("macpro");
    expect(opencodeHostLabel(producerCfg(), "example-laptop")).not.toBe("mini");
  });

  test("`macpro` is a label the store's host guard ACCEPTS", () => {
    // The premise the assertion above rests on, measured rather than assumed:
    // the in-code comment this replaces claimed `localHost` was "the only label
    // that WORKS". `knownHosts` is `[localHost, ...remotes[].host]`, so the
    // remote's own label is accepted too — which is why the true label is
    // storable and the whole fix is possible.
    const cfg = producerCfg()!;
    expect(knownHostsFromConfig(cfg)).toEqual(["mini", "macpro"]);
    const store = new SqliteStore(join(dir, "hostguard.db"), {
      host: cfg.localHost!,
      knownHosts: knownHostsFromConfig(cfg),
    });
    expect(() =>
      store.upsert({
        dedupKey: "oc-1 ",
        messageId: "oc-1",
        requestId: null,
        timestamp: "2026-08-30T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/repo/example",
        host: opencodeHostLabel(cfg, "example-laptop"),
        sessionId: "ses_x",
        sourceFile: "/tmp/opencode.db",
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
        provider: "opencode",
      }),
    ).not.toThrow();
    expect(
      store.db.query("SELECT host FROM messages").all(),
    ).toEqual([{ host: "macpro" }]);
    store.close();
  });

  test("falls back to localHost only when this machine is in no label", () => {
    // A single-machine deployment: no alias, and the raw name is not a label.
    // `localHost` IS this machine there, so it is the right answer — and it is
    // the only one the host guard would accept.
    const solo = parseConfig(JSON.stringify({ localHost: "mac", remotes: [] }));
    expect(opencodeHostLabel(solo, "some-laptop")).toBe("mac");
  });

  test("takes the raw hostname when the config names machines by it", () => {
    // No `hostAliases`, and the raw name is itself a configured label — the
    // alias step finds nothing, and falling through to `localHost` would be the
    // original bug in a config that never needed an alias.
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        remotes: [{ host: "example-laptop", sshTarget: "x:y/" }],
      }),
    );
    expect(opencodeHostLabel(cfg, "example-laptop")).toBe("example-laptop");
  });

  test("an alias to a label the config does not know is ignored", () => {
    // `hostAliases` is validated as a map of strings and nothing checks its
    // VALUES against the host labels (see `SyncConfig.hostAliases`), so a typo
    // must not produce a label the store would then refuse.
    const cfg = parseConfig(
      JSON.stringify({
        localHost: "mini",
        hostAliases: { "example-laptop": "macrpo" },
        remotes: [{ host: "macpro", sshTarget: "x:y/" }],
      }),
    );
    expect(opencodeHostLabel(cfg, "example-laptop")).toBe("mini");
  });

  test("configless is the raw hostname", () => {
    expect(opencodeHostLabel(null, "example-laptop")).toBe("example-laptop");
    expect(opencodeHostLabel(undefined, "whatever")).toBe("whatever");
  });
});

describe("serveIngestLogger (the total the unattended verb prints)", () => {
  test("counts CLAUDE rows, not every row in the table", () => {
    // `serve` printed `store.count()`, which is all-providers by design (it is
    // the ingest row counter), into a line that says "Claude message rows". On
    // this machine that silently added 5,723 opencode rows to the Claude total —
    // and it is the verb that runs unattended, so nobody reads it beside a
    // command they just typed.
    const store = new SqliteStore(join(dir, "serve-total.db"), { host: "mini" });
    const row = (id: string, provider?: string) => ({
      dedupKey: `${id} `,
      messageId: id,
      requestId: null,
      timestamp: "2026-08-30T10:00:00.000Z",
      model: "claude-opus-4-8",
      project: "/repo/example",
      sessionId: "s1",
      sourceFile: "/tmp/a.jsonl",
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...(provider ? { provider } : {}),
    });
    store.upsert(row("c1"));
    store.upsert(row("c2"));
    store.upsert(row("o1", "opencode"));
    store.upsert(row("o2", "opencode"));
    store.upsert(row("o3", "opencode"));
    expect(store.count()).toBe(5);

    const lines: string[] = [];
    const log = serveIngestLogger(store, { log: (l) => lines.push(l) });
    log({ claude: 1, opencode: 3, opencodeSkipped: null, opencodePipeline: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("1 new Claude message rows (2 total)");
    expect(lines[0]).not.toContain("(5 total)");
    store.close();
  });
});

describe("opencodeLine (the CLI's one opencode line)", () => {
  const cfgWithDb = () =>
    absolutizeConfig(
      parseConfig(JSON.stringify({ opencodeDb: "/srv/opencode.db", localHost: "mini", remotes: [] }))!,
      "/srv/claude-usage.json",
    );

  test("an EMPTY skip reason is still a skip, not a caught-up pass", () => {
    // The two readers of `opencodeSkipped` used to disagree: this one tested it
    // for truthiness while `makeIngestLogger` compared it to null, so an empty
    // reason printed a FAILED pass here as a healthy one. Both compare to null
    // now, and `ingestOpencode` coerces an empty reason at the throw site — this
    // pins the reader half, which is the half a future empty string would reach.
    const line = opencodeLine(
      opencodeSource(cfgWithDb()),
      { claude: 0, opencode: 0, opencodeSkipped: "", opencodePipeline: 0 },
      99,
    );
    expect(line).toContain("SKIPPED");
    expect(line).not.toContain("99");
  });

});
