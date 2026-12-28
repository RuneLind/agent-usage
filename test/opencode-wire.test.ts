import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPENCODE_PROVIDER,
  opencodeSourceFile,
  readOpencodeUsage,
} from "../src/opencode-ingest";
import { ingestOpencode, opencodeSessionTitle } from "../src/opencode-scan";
import { capSessionTitle, firstUserTextFromEntry, SESSION_TITLE_MAX } from "../src/parse";
import type { IsProjectRoot } from "../src/project";
import { runIngest, startServer } from "../src/server";
import { DEFAULT_PROVIDER, SqliteStore } from "../src/store";

/**
 * PR 3's proof: the pass that WRITES opencode rows into `data/usage.db`.
 *
 * PR 2 proved the reader; this proves the wiring — the provider reaching the
 * stored column, the watermark surviving the cursor resets that would have eaten
 * it, the titles following opencode's rewrite rather than freezing, and a source
 * that is closed or absent costing the Claude ingest nothing.
 *
 * Every fixture here is the sanitized opencode corpus `test/fixtures/opencode/`
 * (see `test/opencode-ingest.test.ts` for what each row is for); every host label
 * is `macpro`, one of the two `messages.host` must stay.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "opencode", "opencode-sanitized.sql");

/** The fixture's project roots, injected — same predicate PR 2's tests use. */
const FIXTURE_ROOTS: IsProjectRoot = (p) =>
  p === "/repo/example" || p === "/repo/example-claude";

/** Assistant rows the fixture emits (see `EMITTED_IN_ORDER` in the reader's test). */
const EMITTED_ROWS = 13;
/** Root sessions those rows attribute to, and therefore titles written. */
const EMITTED_TITLES = 4;
/** `MAX(time_updated)` over the whole fixture table. */
const FIXTURE_WATERMARK = 1788163098547;

let dir: string;
let ocPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-opencode-wire-"));
  ocPath = join(dir, "opencode.db");
  const db = new Database(ocPath, { create: true });
  db.exec(readFileSync(FIXTURE, "utf8"));
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function store(name = "usage.db"): SqliteStore {
  return new SqliteStore(join(dir, name), {
    host: "macpro",
    knownHosts: ["mini", "macpro"],
    pathBase: dir,
  });
}

function ingest(s: SqliteStore, warn: string[] = []) {
  return ingestOpencode(s, ocPath, {
    host: "macpro",
    isProjectRoot: FIXTURE_ROOTS,
    warn: (l) => warn.push(l),
  });
}

/** Set one session's title in the source database, as opencode's model would. */
function retitle(sessionId: string, title: string): void {
  const db = new Database(ocPath);
  db.query("UPDATE session SET title = ? WHERE id = ?").run(title, sessionId);
  db.close();
}

describe("the store's write surface", () => {
  test("upsert STORES a foreign provider (PR 2's refusal is gone)", () => {
    const s = store();
    const rows = ingest(s);
    expect(rows.skipped).toBeNull();
    expect(rows.added).toBe(EMITTED_ROWS);

    // The stored column, not the row object: this is the thing PR 2's guard
    // existed to prevent being silently wrong.
    const providers = s.db
      .query("SELECT provider, COUNT(*) AS n FROM messages GROUP BY provider")
      .all() as { provider: string; n: number }[];
    expect(providers).toEqual([{ provider: OPENCODE_PROVIDER, n: EMITTED_ROWS }]);
    expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(EMITTED_ROWS);
    expect(s.countByProvider(DEFAULT_PROVIDER)).toBe(0);
    s.close();
  });

  test("an opencode write does NOT move the /api/limits invalidation mark", () => {
    const s = store();
    s.takeMessagesWriteMark(); // arm

    ingest(s);
    const mark = s.takeMessagesWriteMark();
    // `oldestWriteMs` drops cached HOURS of Claude spend (limits.ts). The
    // fixture's rows are dated 2026-06, far behind anything cached, so an
    // unscoped mark here would invalidate every cached hour on the dashboard for
    // spend no cached hour contains.
    expect(mark.oldestWriteMs).toBe(Number.POSITIVE_INFINITY);
    // `seq` stays blind on purpose — it counts rows this process wrote.
    expect(mark.seq).toBe(EMITTED_ROWS);

    // ...and the Claude path still moves it, so the assertion above is about the
    // provider and not about the mark being broken.
    s.upsert({
      dedupKey: "claude-1 ",
      messageId: "claude-1",
      requestId: null,
      timestamp: "2020-01-01T00:00:00.000Z",
      model: "claude-opus-4-8",
      project: "/repo/example",
      host: "macpro",
      sessionId: "claude-session",
      sourceFile: join(dir, "claude.jsonl"),
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
    });
    expect(s.takeMessagesWriteMark().oldestWriteMs).toBe(
      Date.parse("2020-01-01T00:00:00.000Z"),
    );
    s.close();
  });

});

describe("the watermark", () => {
  test("round-trips, and a second pass adds nothing", () => {
    const s = store();
    const first = ingest(s);
    expect(first.watermark).toBe(FIXTURE_WATERMARK);
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);

    const second = ingest(s);
    expect(second.added).toBe(0);
    // Re-READ is not re-WRITTEN: the overlap window deliberately re-emits the
    // tail of the table, and those rows dedup on (message_id, request_id).
    expect(second.read).toBeGreaterThan(0);
    expect(s.count()).toBe(EMITTED_ROWS);
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    s.close();
  });

  test("survives the cursor resets that would have eaten a `cursors` row", () => {
    const s = store();
    ingest(s);
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);

    // THE REASON THE TABLE EXISTS. `--relink` calls this on demand, and two
    // migrations do `DELETE FROM cursors` wholesale; a watermark stored as a
    // cursor row would silently vanish into any of them.
    s.resetNonSubagentCursors();
    s.db.exec("DELETE FROM cursors");
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    s.close();
  });

  test("is per source database, not one shared clock", () => {
    const s = store();
    ingest(s);
    const other = join(dir, "other-opencode.db");
    expect(s.opencodeWatermark(other)).toBeNull();
    s.close();
  });

  test("a lost watermark costs a re-read, not rows", () => {
    const s = store();
    ingest(s);
    s.db.exec("DELETE FROM opencode_ingest_state");
    expect(s.opencodeWatermark(ocPath)).toBeNull();

    const again = ingest(s);
    expect(again.read).toBe(EMITTED_ROWS); // a FULL re-read...
    expect(again.added).toBe(0); // ...that changes nothing.
    expect(s.count()).toBe(EMITTED_ROWS);
    s.close();
  });

  test("is written only AFTER the rows land — a rejected FIRST row stores none", () => {
    // A store that refuses these rows outright. The host guard is what provokes
    // it, and note what that means: `host` is uniform across a pass, so this
    // rejects row ONE and nothing is written at all. It pins "the watermark is
    // not written on a pass that threw", which is a weaker claim than the name
    // used to suggest — the partial batch is the test below.
    const guarded = new SqliteStore(join(dir, "guarded.db"), {
      host: "macpro",
      knownHosts: ["macpro"],
      pathBase: dir,
    });
    expect(() =>
      ingestOpencode(guarded, ocPath, { host: "mini", isProjectRoot: FIXTURE_ROOTS }),
    ).toThrow(/refusing to store a row under host "mini"/);
    expect(guarded.countByProvider(OPENCODE_PROVIDER)).toBe(0);
    expect(guarded.opencodeWatermark(ocPath)).toBeNull();
    guarded.close();
  });

  test("...and a batch that dies HALFWAY leaves the cursor where it was", () => {
    // THE PROPERTY THAT MATTERS, and the one no uniform-guard failure can reach:
    // rows 1..k stored, row k+1 throws. If the watermark had been written first
    // (or written anyway), the next pass would start past rows k+1..n and they
    // would be skipped permanently — a silent, unrecoverable hole, since nothing
    // revisits a window the cursor has passed.
    //
    // Provoked by making the WRITE fail on a chosen row rather than the data
    // fail a guard: every per-row guard this store has (host, storable key)
    // reads a field that is uniform across a pass, so a genuinely partial batch
    // cannot be built out of the fixture.
    const s = store("partial.db");
    const realUpsert = s.upsert.bind(s);
    let written = 0;
    const STOP_AFTER = 5;
    s.upsert = (row) => {
      if (written === STOP_AFTER) throw new Error("disk full, halfway through");
      realUpsert(row);
      written++;
    };
    expect(() => ingest(s)).toThrow(/disk full, halfway through/);

    // Half a batch really did land...
    expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(STOP_AFTER);
    // ...and the cursor did not move, so the next pass re-offers the whole
    // window, including the rows the throw skipped.
    expect(s.opencodeWatermark(ocPath)).toBeNull();

    s.upsert = realUpsert;
    const recovery = ingest(s);
    expect(recovery.added).toBe(EMITTED_ROWS - STOP_AFTER);
    expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(EMITTED_ROWS);
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    s.close();
  });
});

describe("titles", () => {
  test("only ROOT sessions get a row, and the child's title is not written", () => {
    const s = store();
    const res = ingest(s);
    expect(res.titles).toBe(EMITTED_TITLES);

    const rows = s.db
      .query("SELECT session_id, title FROM session_meta ORDER BY session_id")
      .all() as { session_id: string; title: string }[];
    expect(rows.map((r) => r.title).sort()).toEqual([
      "Class B rescued by directory",
      "Example root session",
      "Unattributed home session",
      "Worktree pair session",
    ]);
    // The child session is a separate `session` row upstream; its spend is filed
    // under its ROOT, so it has no session of its own on this dashboard.
    expect(rows.some((r) => r.session_id === "ses_fixturechildagentxxxxxxxxx")).toBe(
      false,
    );
    s.close();
  });

  test("a rewritten opencode title REPLACES the stored one", () => {
    const s = store();
    const first = ingest(s);
    expect(first.titles).toBe(EMITTED_TITLES);
    expect(s.sessionPromptTitle("ses_fixturerootmainxxxxxxxxxxx")).toBe("Example root session");

    // opencode's model rewrites a title as the conversation develops. With the
    // Claude path's INSERT OR IGNORE this would still read "Example root
    // session" — the title from whichever pass happened to see the session
    // first, which on an ad-hoc ingest can be minutes into a session that then
    // runs for hours.
    //
    // NO WATERMARK RESET, and that is the whole test. An earlier version deleted
    // `opencode_ingest_state` here to "force a re-read", which forced the one
    // state in which the bug cannot appear.
    //
    // ANOTHER SESSION MOVES THE CLOCK FIRST, and that step is load-bearing
    // rather than scene-setting: the cursor is a whole-table MAX applied with a
    // one-hour backwards overlap, so a retitle while the fixture is the newest
    // thing in the database still re-emits the retitled session's own rows and
    // the freeze stays hidden. A single newer message from a DIFFERENT session
    // — the ordinary case, since these are hours-long conversations on a shared
    // clock — puts this session's rows outside the overlap for good.
    const other = new Database(ocPath);
    other.exec(
      `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES
        ('msg_fixturelaterworktreexxxxxx', 'ses_fixturerootworktreexxxxxxx',
         ${FIXTURE_WATERMARK + 2 * 60 * 60 * 1000},
         ${FIXTURE_WATERMARK + 2 * 60 * 60 * 1000},
         '{"role":"assistant","modelID":"claude-opus-4.8","providerID":"anthropic",` +
        `"path":{"cwd":"/repo/example-claude","root":"/repo/example-claude"},` +
        `"tokens":{"input":1,"output":1,"cache":{"read":0,"write":0}},` +
        `"time":{"created":${FIXTURE_WATERMARK + 2 * 60 * 60 * 1000}}}')`,
    );
    other.close();
    const clockMover = ingest(s);
    expect(clockMover.added).toBe(1);
    expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK + 2 * 60 * 60 * 1000);

    // Now the retitle, on a session two hours behind the cursor. Titles read off
    // the emitted rows would never see it again — "latest wins" degraded to
    // "latest wins inside the overlap window", which is the freeze one hour
    // later.
    retitle("ses_fixturerootmainxxxxxxxxxxx", "What the session turned out to be about");
    // What the pass re-offers, before it runs: only the clock-mover, which sits
    // ON the watermark and so is inside the overlap. The RETITLED session is
    // not in it — which is the state that used to freeze its title.
    const offered = readOpencodeUsage(ocPath, {
      host: "macpro",
      isProjectRoot: FIXTURE_ROOTS,
      sinceTimeUpdated: s.opencodeWatermark(ocPath)!,
    });
    expect(offered.rows.map((r) => r.messageId)).toEqual([
      "msg_fixturelaterworktreexxxxxx",
    ]);
    expect(offered.rows.map((r) => r.sessionId)).not.toContain(
      "ses_fixturerootmainxxxxxxxxxxx",
    );

    const second = ingest(s);
    expect(second.added).toBe(0); // a caught-up pass: nothing new to store...
    expect(second.titles).toBe(1); // ...and exactly one title moved.
    expect(s.sessionPromptTitle("ses_fixturerootmainxxxxxxxxxxx")).toBe(
      "What the session turned out to be about",
    );

    // A third pass with nothing retitled writes no title at all — the
    // `WHERE title IS NOT` guard, so the count reports titles that MOVED.
    expect(ingest(s).titles).toBe(0);
    s.close();
  });

  test("a title read is not gated on the session having rows in the pass", () => {
    // The mechanism behind the test above, one layer down: a title edit does not
    // touch `message.time_updated`, so the row watermark cannot see one. The
    // reader therefore offers EVERY root session's title on every pass, and this
    // pins that it does so even when the pass emits nothing at all.
    const settled = readOpencodeUsage(ocPath, {
      host: "macpro",
      isProjectRoot: FIXTURE_ROOTS,
      // Well past the fixture's newest row: no message can be emitted, even
      // through the one-hour overlap window.
      sinceTimeUpdated: FIXTURE_WATERMARK + 48 * 60 * 60 * 1000,
    });
    expect(settled.rows).toEqual([]);
    expect(settled.titles).toHaveLength(EMITTED_TITLES);
    // ...and still only ROOT sessions: a child's title would rename its parent.
    expect(settled.titles.map((t) => t.sessionId)).not.toContain(
      "ses_fixturechildagentxxxxxxxxx",
    );
  });

  test("a retitled session this dashboard holds no row for is not invented", () => {
    // The other half of the unconditional read. Every root session's title
    // arrives every pass, including sessions whose messages this dashboard has
    // never stored (all filtered, or the store was pointed at a different
    // corpus). `created_at` is "when this dashboard first saw the session",
    // which only the ROWS can answer — so the write is an UPDATE that touches
    // nothing rather than an INSERT with a made-up date.
    const s = store();
    const ocDb = new Database(ocPath);
    ocDb.exec(
      `INSERT INTO session (id, project_id, parent_id, slug, directory, title,
                            version, time_created, time_updated)
       VALUES ('ses_fixturerootemptyxxxxxxxxxx', 'prj_example', NULL, 'root-empty',
               '/repo/example', 'A session with no assistant rows', '0.0.0-fixture',
               1788163096000, 1788163097000)`,
    );
    ocDb.close();

    const res = ingest(s);
    // The reader offered five root titles; the writer stored the four it can
    // date.
    expect(res.titles).toBe(EMITTED_TITLES);
    expect(s.sessionPromptTitle("ses_fixturerootemptyxxxxxxxxxx")).toBeNull();
    expect(
      s.db
        .query("SELECT COUNT(*) AS n FROM session_meta")
        .get() as { n: number },
    ).toEqual({ n: EMITTED_TITLES });
    s.close();
  });

  test("the CLAUDE path is still first-seen-wins", () => {
    const s = store();
    s.upsertSessionMeta({
      sessionId: "claude-session",
      title: "the first prompt",
      createdAt: "2026-08-10T10:00:00.000Z",
    });
    s.upsertSessionMeta({
      sessionId: "claude-session",
      title: "a later prompt",
      createdAt: "2026-08-10T11:00:00.000Z",
    });
    expect(s.sessionPromptTitle("claude-session")).toBe("the first prompt");
    s.close();
  });

  test("created_at is the earliest row seen, and is NOT rewritten", () => {
    const s = store();
    ingest(s);
    const before = s.db
      .query("SELECT created_at FROM session_meta WHERE session_id = ?")
      .get("ses_fixturerootmainxxxxxxxxxxx") as { created_at: string };
    const earliest = s.db
      .query(
        "SELECT MIN(timestamp) AS t FROM messages WHERE session_id = ? AND provider = ?",
      )
      .get("ses_fixturerootmainxxxxxxxxxxx", OPENCODE_PROVIDER) as { t: string };
    expect(before.created_at).toBe(earliest.t);

    retitle("ses_fixturerootmainxxxxxxxxxxx", "second thoughts");
    // No watermark reset: the pass that carries the new title emits no row for
    // this session, which is exactly the pass whose write must not re-date it.
    ingest(s);
    expect(s.sessionPromptTitle("ses_fixturerootmainxxxxxxxxxxx")).toBe("second thoughts");
    const after = s.db
      .query("SELECT created_at FROM session_meta WHERE session_id = ?")
      .get("ses_fixturerootmainxxxxxxxxxxx") as { created_at: string };
    expect(after.created_at).toBe(before.created_at);
    s.close();
  });

  test("opencodeSessionTitle collapses and caps exactly as the Claude side does", () => {
    expect(opencodeSessionTitle("  a\n  multi   line\ttitle  ")).toBe("a multi line title");
    const long = "x".repeat(SESSION_TITLE_MAX + 40);
    const capped = opencodeSessionTitle(long);
    expect(capped).toHaveLength(SESSION_TITLE_MAX);
    expect(capped.endsWith("…")).toBe(true);
    expect(opencodeSessionTitle("   ")).toBe("");

    // "exactly as the Claude side does" is a CLAIM ABOUT ANOTHER FUNCTION, so
    // this compares the two rather than each against its own literal. Both go
    // through `capSessionTitle` now; a copy of `slice(0, max - 1) + "…"` on
    // either side could drift without a single assertion above noticing.
    const claudeEntry = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: long }] },
    };
    expect(firstUserTextFromEntry(claudeEntry)).toBe(opencodeSessionTitle(long));
    expect(firstUserTextFromEntry(claudeEntry)).toBe(capSessionTitle(long));
    // ...at a non-default cap too, so the agreement is not an artifact of one
    // constant both happen to read.
    expect(firstUserTextFromEntry(claudeEntry, 20)).toBe(opencodeSessionTitle(long, 20));
    // A title exactly AT the cap keeps every character — the boundary the
    // ellipsis budget turns on.
    const exact = "y".repeat(SESSION_TITLE_MAX);
    expect(opencodeSessionTitle(exact)).toBe(exact);
    expect(capSessionTitle(exact)).toBe(exact);
  });
});

describe("a source that is not readable", () => {
  test("an absent database is a skip, not a throw", () => {
    const s = store();
    const warn: string[] = [];
    const res = ingestOpencode(s, join(dir, "nope.db"), { host: "macpro", warn: (l) => warn.push(l) });
    expect(res.skipped).toMatch(/no opencode database at /);
    expect(res.added).toBe(0);
    expect(s.count()).toBe(0);
    // NOT a warning: "this machine has no opencode" is the normal state
    // everywhere but the one machine that runs it. The caller's summary line
    // still says so (`opencodeLine`).
    expect(warn).toEqual([]);
    s.close();
  });

  test("a failure with NOTHING to say still reports a non-empty reason", () => {
    // `skipped` is a `string | null` whose null means "the pass ran". An
    // `Error("")` would make a failed pass indistinguishable from a good one for
    // any reader that tests it for truthiness, so the reason is coerced at the
    // throw site. Provoked through `isProjectRoot`, which the reader calls
    // inside the guarded region — the one injection point that can raise an
    // error this module did not phrase itself.
    const s = store();
    const warn: string[] = [];
    const res = ingestOpencode(s, ocPath, {
      host: "macpro",
      isProjectRoot: () => {
        throw new Error("");
      },
      warn: (l) => warn.push(l),
    });
    expect(res.skipped).toBe("unknown error");
    expect(res.skipped).not.toBe("");
    expect(warn).toEqual(["[opencode] skipping this pass: unknown error"]);
    expect(s.opencodeWatermark(ocPath)).toBeNull();
    s.close();
  });

  test("a WAL database with no sidecars is a WARNING, not a failed ingest", () => {
    // The state a cleanly-closed opencode is in: the header still says WAL, and
    // a read-only handle may not create the -shm it would need to recover.
    const wal = join(dir, "wal.db");
    const w = new Database(wal, { create: true });
    w.exec("PRAGMA journal_mode = WAL;");
    w.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);");
    w.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);");
    w.close();
    for (const sidecar of [`${wal}-wal`, `${wal}-shm`]) {
      try {
        unlinkSync(sidecar);
      } catch {
        /* already gone */
      }
    }
    // Linux opens this state fine, so make the file unreadable there.
    if (process.platform !== "darwin") chmodSync(wal, 0);

    const s = store();
    const warn: string[] = [];
    const res = ingestOpencode(s, wal, { host: "macpro", warn: (l) => warn.push(l) });
    expect(res.skipped).toMatch(/cannot open the opencode database read-only/);
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/^\[opencode\] skipping this pass: /);
    // The watermark is untouched, so the next pass retries the same window.
    expect(s.opencodeWatermark(wal)).toBeNull();
    s.close();
  });
});

describe("migration 10", () => {
  test("is the opencode-ingest-state step, and it runs on a v9 database", () => {
    // WHICH step this fixture exercises, spelled as a claim: an assertion on the
    // final stamp alone stays true however the list is reordered.
    expect(SqliteStore.migrationNames()[9]).toBe("opencode-ingest-state");

    const path = join(dir, "old.db");
    const raw = new Database(path, { create: true });
    raw.exec(`
      CREATE TABLE messages (
        message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
        host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
        source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL, agent_id TEXT,
        PRIMARY KEY (message_id, request_id)
      );
      INSERT INTO messages VALUES
        ('claude-row', '', '2026-08-10T09:00:00.000Z', '2026-08-10',
         'claude-opus-4-8', 'claude', 'mini', '/repo/example', 'claude-session',
         '/tmp/claude.jsonl', 100, 20, 5, 2, 1, NULL);
      PRAGMA user_version = 9;
    `);
    expect(
      raw.query("SELECT name FROM sqlite_master WHERE name = 'opencode_ingest_state'").all(),
    ).toEqual([]);
    raw.close();

    const s = new SqliteStore(path, { host: "mini" });
    expect(s.db.query("PRAGMA user_version").get()).toEqual({
      user_version: SqliteStore.latestVersion(),
    });
    // The table exists and is usable, and the Claude row is untouched.
    s.setOpencodeWatermark("/some/opencode.db", 42);
    expect(s.opencodeWatermark("/some/opencode.db")).toBe(42);
    expect(s.count()).toBe(1);
    expect(s.countByProvider(DEFAULT_PROVIDER)).toBe(1);
    s.close();
  });
});

describe("migration 14", () => {
  test("clears the opencode watermark once, so the next pass re-reads and rewrites every row", () => {
    expect(SqliteStore.migrationNames()[13]).toBe("opencode-reread-reasoning");
    const s = store();
    ingest(s);
    // A row as the pre-fix reader stored it: reasoning (40) left out of output.
    s.db.exec("UPDATE messages SET output = 200 WHERE message_id = 'msg_fixture02childsubagentxxxx'");
    s.db.exec("PRAGMA user_version = 13");
    s.close();

    const s2 = store();
    expect(s2.opencodeWatermark(ocPath)).toBeNull();
    ingest(s2);
    const row = s2.db
      .query("SELECT output FROM messages WHERE message_id = 'msg_fixture02childsubagentxxxx'")
      .get() as { output: number };
    expect(row.output).toBe(240);
    expect(s2.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    s2.close();

    // Once: a later open leaves the new watermark alone.
    const s3 = store();
    expect(s3.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    s3.close();
  });
});

describe("runIngest, the one pass all three verbs call", () => {
  test("runs the opencode source and reports it as its own count", () => {
    const s = store();
    const counts = runIngest(s, {
      roots: [],
      opencodeDbPath: ocPath,
      opencodeHost: "macpro",
    });
    expect(counts.opencode).toBe(EMITTED_ROWS);
    expect(counts.claude).toBe(0);
    expect(counts.claude + counts.opencode).toBe(EMITTED_ROWS);
    expect(counts.opencodeSkipped).toBeNull();
    expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(EMITTED_ROWS);
    s.close();
  });

  test("no opencodeDbPath is a no-op, not a skip", () => {
    const s = store();
    const counts = runIngest(s, { roots: [] });
    expect(counts).toEqual({ claude: 0, opencode: 0, opencodeSkipped: null, opencodePipeline: 0 });
    expect(s.count()).toBe(0);
    s.close();
  });

  test("a path with no host label THROWS rather than guessing one", () => {
    // This used to fall back to `store.host` — the store's CLAUDE label, which
    // on a producer host names the machine that SERVES the dashboard rather
    // than the one running opencode. The fallback would have written every row
    // under that label and the host guard would have accepted it, because it is
    // a configured label; the corruption is invisible in every total.
    const s = store();
    expect(() => runIngest(s, { roots: [], opencodeDbPath: ocPath })).toThrow(
      /opencodeDbPath was given without opencodeHost/,
    );
    expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(0);
    s.close();
  });

});

describe("the serve tick", () => {
  test("startServer's startup ingest reads the opencode source too", async () => {
    // The verb with no CLI summary line to read: if `serve` stopped passing the
    // source through, the only symptom would be a dashboard that quietly stopped
    // gaining opencode rows. `intervalMinutes: 0` leaves just the startup tick.
    const s = store();
    const counts: Array<{ claude: number; opencode: number }> = [];
    const running = await startServer({
      store: s,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      opencodeDbPath: ocPath,
      opencodeHost: "macpro",
      intervalMinutes: 0,
      rateLimitsDir: join(dir, "no-rate-limits"),
      heartbeatPath: null,
      onIngest: (c) => counts.push({ claude: c.claude, opencode: c.opencode }),
    });
    try {
      expect(s.countByProvider(OPENCODE_PROVIDER)).toBe(EMITTED_ROWS);
      expect(counts).toEqual([{ claude: 0, opencode: EMITTED_ROWS }]);
      expect(s.opencodeWatermark(ocPath)).toBe(FIXTURE_WATERMARK);
    } finally {
      running.stop();
      s.close();
    }
  });

});

describe("what the rows look like", () => {
  test("no row lands on a degenerate project key, and none is <unknown> model", () => {
    const s = store();
    ingest(s);
    const bad = s.db
      .query(
        `SELECT COUNT(*) AS n FROM messages
          WHERE provider = ? AND (project = '' OR project = '/' OR project IS NULL)`,
      )
      .get(OPENCODE_PROVIDER) as { n: number };
    expect(bad.n).toBe(0);
    // The dotted-model normalization (`claude-opus-4.8` -> `claude-opus-4-8`)
    // has to survive the write, or real Opus spend renders as an unknown model.
    const models = s.db
      .query("SELECT DISTINCT model FROM messages WHERE provider = ?")
      .all(OPENCODE_PROVIDER) as { model: string }[];
    expect(models.every((m) => !m.model.includes("."))).toBe(true);
    expect(models.some((m) => m.model === "claude-opus-4-8")).toBe(true);
    s.close();
  });

  test("source_file is the opencode database, so no transcript reader finds lines", () => {
    const s = store();
    ingest(s);
    const files = s.db
      .query("SELECT DISTINCT source_file AS f FROM messages WHERE provider = ?")
      .all(OPENCODE_PROVIDER) as { f: string }[];
    expect(files).toEqual([{ f: opencodeSourceFile(ocPath) }]);

    // ...and the claude-only file readers refuse to hand it out: a known
    // opencode session is `exists: true` with nothing to read, which is the 200
    // `available: false` the routes turn into.
    const t = s.sessionTranscriptFiles("ses_fixturerootmainxxxxxxxxxxx");
    expect(t.exists).toBe(true);
    expect(t.files).toEqual([]);
    expect(t.anySourceFile).toBeNull();
    s.close();
  });
});
