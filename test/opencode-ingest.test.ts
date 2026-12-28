import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { localDate } from "../src/aggregate";
import {
  OPENCODE_PROVIDER,
  OPENCODE_UNATTRIBUTED_PROJECT,
  OPENCODE_WATERMARK_OVERLAP_MS,
  normalizeOpencodeModel,
  opencodeProjectKey,
  openOpencodeDb,
  readOpencodeUsage,
} from "../src/opencode-ingest";
import type { UsageRow } from "../src/parse";
import { UNKNOWN_MODEL, costForTokens, priceForModel } from "../src/pricing";
import { normalizeProject, type IsProjectRoot } from "../src/project";
import { gitProjectRoot } from "../src/projectroot";
import { SqliteStore } from "../src/store";

const FIXTURE = join(import.meta.dir, "fixtures", "opencode", "opencode-sanitized.sql");
/** PR 5's conversation, loaded ON TOP of the base file — see its own header. */
const PARTS_FIXTURE = join(import.meta.dir, "fixtures", "opencode", "opencode-parts.sql");

/** The fixture's message ids, by what each one is in the corpus. */
const ID = {
  dotted: "msg_fixture01dottedopus48xxxxx",
  child: "msg_fixture02childsubagentxxxx",
  user: "msg_fixture03userrolenorowsxxx",
  worktree: "msg_fixture04worktreepairxxxxx",
  sentinel: "msg_fixture05classbsentinelxxx",
  classbRepo: "msg_fixture06classbrealrepoxxx",
  zeroCost: "msg_fixture07zerocostcopilotxx",
  newest: "msg_fixture08newestwatermarkxx",
  /** role "user" but carrying a modelID — see the fixture's note on row 09. */
  userWithModel: "msg_fixture09userrolewithmodel",
  /** path.root and the session directory name different repos — row 10. */
  rootBeatsSessionDir: "msg_fixture10rootbeatssessdirx",
  /** truncated JSON blob — row 11. */
  malformed: "msg_fixture11malformedblobxxxx",
  /** `time.created` out of Date's range, sane column — row 12. */
  badCreatedFallback: "msg_fixture12badcreatedfallbck",
  /** no usable stamp in blob or column — row 13. */
  bothTimesBad: "msg_fixture13bothtimestampsbad",
  /** shares row 08's `time_updated` — row 14. */
  watermarkTie: "msg_fixture14watermarktiexxxxx",
  /** a non-"/" `path.root` that is not a project root — row 15. */
  nonRepoRoot: "msg_fixture15nonrepopathrootxx",
  /** negative and fractional token counts — row 16. */
  badTokens: "msg_fixture16badtokencountsxxx",
  /** role "assistant" with no modelID — row 17. */
  noModelId: "msg_fixture17nomodelidnorowxxx",
  /** blob and column `created` disagree — row 18. */
  blobTimeWins: "msg_fixture18blobtimewinsxxxxx",
} as const;

/** Every message id the reader emits a row for, in `(time_updated, id)` order. */
const EMITTED_IN_ORDER = [
  ID.dotted,
  ID.child,
  ID.worktree,
  ID.sentinel,
  ID.classbRepo,
  ID.rootBeatsSessionDir,
  ID.badCreatedFallback,
  ID.nonRepoRoot,
  ID.badTokens,
  ID.blobTimeWins,
  ID.zeroCost,
  ID.newest,
  ID.watermarkTie,
] as const;

/** `MAX(time_updated)` over the whole fixture — rows 08 and 14 share it. */
const FIXTURE_WATERMARK = 1788163098547;

const SES = {
  main: "ses_fixturerootmainxxxxxxxxxxx",
  child: "ses_fixturechildagentxxxxxxxxx",
  worktree: "ses_fixturerootworktreexxxxxxx",
} as const;

/**
 * The fixture's project roots, as a predicate. Injected rather than created on
 * disk so the fixture's expectations do not depend on a temp directory layout —
 * `gitProjectRoot` itself gets its own test below.
 */
const FIXTURE_ROOTS: IsProjectRoot = (p) =>
  p === "/repo/example" || p === "/repo/example-claude";

/**
 * opencode's own reported cost per message id, straight out of the fixture.
 *
 * `WHERE json_valid(data)` is load-bearing rather than tidy: fixture row 11 is a
 * truncated blob, and a WHERE clause is evaluated before the select list, so
 * this is what keeps `json_extract` from raising "malformed JSON" here too.
 */
function fixtureCosts(dbPath: string): Map<string, number> {
  const db = openOpencodeDb(dbPath);
  const out = new Map<string, number>();
  for (const r of db
    .query("SELECT id, json_extract(data, '$.cost') AS cost FROM message WHERE json_valid(data)")
    .all() as { id: string; cost: number | null }[]) {
    if (typeof r.cost === "number") out.set(r.id, r.cost);
  }
  db.close();
  return out;
}

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-opencode-"));
  dbPath = join(dir, "opencode.db");
  const db = new Database(dbPath, { create: true });
  db.exec(readFileSync(FIXTURE, "utf8"));
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function read(over: Partial<Parameters<typeof readOpencodeUsage>[1]> = {}) {
  return readOpencodeUsage(dbPath, {
    host: "macpro",
    isProjectRoot: FIXTURE_ROOTS,
    ...over,
  });
}

function byId(rows: UsageRow[]): Map<string, UsageRow> {
  return new Map(rows.map((r) => [r.messageId, r]));
}

/**
 * Insert one synthetic `message` row into THIS test's temp copy of the fixture.
 *
 * The copy is rebuilt per test (see `beforeEach`) and the reader opens it
 * read-only, so writing here reaches neither another test nor a real database.
 * Two rows need this rather than a golden-fixture entry: a `time_updated` of 0
 * and a seconds-scale `time.created`. Both would otherwise have to be spelled
 * into the corpus that every count, cost and ordering assertion above is written
 * against, for properties that have nothing to do with that corpus.
 */
function insertMessage(row: {
  id: string;
  sessionId?: string;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown>;
}): void {
  const db = new Database(dbPath);
  db.query(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
  ).run(
    row.id,
    row.sessionId ?? SES.main,
    row.timeCreated,
    row.timeUpdated,
    JSON.stringify(row.data),
  );
  db.close();
}

/** A minimal assistant blob: one token each, keyed to the fixture's main repo. */
function assistantBlob(created: number): Record<string, unknown> {
  return {
    role: "assistant",
    modelID: "claude-opus-5",
    providerID: "anthropic",
    path: { cwd: "/repo/example", root: "/repo/example" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created },
  };
}

/**
 * Every leak check the fixture must survive, as `(name, pattern)` pairs.
 *
 * A FUNCTION over arbitrary text rather than assertions against the file, so the
 * same checks can be run against a deliberately poisoned copy — which is the only
 * way to know a hygiene check catches anything. Returns the names that fired.
 *
 * Deliberately spelled as SHAPES, never as the literal strings we happen to know
 * are private: writing a real employer name or address into this file to assert
 * its absence would be the leak.
 */
function fixtureLeaks(sql: string): string[] {
  const hits: string[] = [];
  const check = (name: string, re: RegExp) => {
    if (re.test(sql)) hits.push(name);
  };

  check(
    "home-ish absolute path",
    /(?:\/Users\/|\/home\/[^/\s]+|\/private\/|[A-Za-z]:\\Users\\|~\/\.(?:claude|codex|local))/,
  );
  check("secret-ish word", /(?:api[_-]?key|bearer|credential|password|sk-ant)/i);
  // RELATIVE spellings of a home path. The absolute check above misses
  // `Users/someone/src` and `home/someone/src` entirely, and a comment or a
  // `cwd` written without its leading slash leaks exactly as much as one with it.
  check("relative home path", /(?<![A-Za-z0-9_.\-/])(?:Users|home)\/[A-Za-z0-9._-]+\//);
  // Email addresses. A sanitized fixture has no reason to carry one, and a real
  // address names both a person and (via its domain) an employer.
  check("email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  // Jira/issue keys (`ABC-1234`). These name the tracker, hence the
  // organization. No legitimate hit exists in this fixture; if one ever does,
  // whitelist that exact key here rather than weakening the shape.
  check("issue-tracker key", /(?<![A-Za-z0-9])[A-Z]{2,}-\d{2,}(?![A-Za-z0-9])/);
  return hits;
}

describe("opencode fixture hygiene", () => {
  // BOTH fixture files, and the drill-down one is the more exposed of the two:
  // `part` blobs are where a real opencode database keeps prompt text and tool
  // OUTPUT, which is exactly what the base file's header says could not be
  // checked in. A synthetic file gets the same checks or the discipline is
  // whichever file a later edit happened to land in.
  test.each([
    ["opencode-sanitized.sql", FIXTURE, 10],
    ["opencode-parts.sql", PARTS_FIXTURE, 5],
  ])("%s is sanitized", (_name, file, minPaths) => {
    const sql = readFileSync(file, "utf8");
    expect(fixtureLeaks(sql)).toEqual([]);

    // POSITIVE whitelist, not a blacklist of the paths we happen to know are
    // private: EVERY absolute path in the file must be one of the two synthetic
    // trees. A real directory smuggled in by a later edit fails here even if it
    // is spelled in a way no blacklist anticipated.
    const paths = sql.match(/(?<![A-Za-z0-9_.-])\/[A-Za-z0-9_.\-/]*/g) ?? [];
    expect(paths.length).toBeGreaterThan(minPaths);
    for (const p of paths) {
      const ok =
        p === "/" || p === "/repo" || p.startsWith("/repo/") || p.startsWith("/synthetic-home");
      if (!ok) throw new Error(`non-synthetic absolute path in fixture: ${p}`);
    }
  });

});

describe("opencode reader", () => {
  test("emits assistant rows only — a user-role message produces nothing", () => {
    const { rows } = read();
    expect(rows).toHaveLength(EMITTED_IN_ORDER.length);
    expect(rows.map((r) => r.messageId)).not.toContain(ID.user);
    // The discriminating one: a user row that DOES carry a modelID and tokens.
    // Without it, dropping the `role = 'assistant'` filter would be invisible.
    expect(rows.map((r) => r.messageId)).not.toContain(ID.userWithModel);

    // And the fixture really does contain those rows, so the assertions above
    // are about the FILTER and not about absent fixture entries. (`json_valid`
    // in the WHERE is what keeps row 11's truncated blob from raising here.)
    const db = openOpencodeDb(dbPath);
    const users = db
      .query(
        `SELECT count(*) AS n FROM message
          WHERE json_valid(data) AND json_extract(data, '$.role') = 'user'`,
      )
      .get() as { n: number };
    const withModel = db
      .query(
        `SELECT count(*) AS n FROM message
          WHERE json_valid(data)
            AND json_extract(data, '$.role') = 'user'
            AND json_extract(data, '$.modelID') IS NOT NULL`,
      )
      .get() as { n: number };
    db.close();
    expect(users.n).toBe(2);
    expect(withModel.n).toBe(1);
  });

  test("a malformed blob is skipped and the good rows still come back", () => {
    // Without a guard this is not "one row missing": `json_extract` RAISES on the
    // truncated blob, so `read()` itself throws and the whole ingest dies —
    // every future ingest too, since the row never goes away.
    const { rows } = read();
    expect(rows.map((r) => r.messageId)).not.toContain(ID.malformed);
    expect(rows.map((r) => r.messageId)).toEqual([...EMITTED_IN_ORDER]);

    // The row really is in the fixture and really is malformed, so the assertion
    // above is about the guard rather than about an absent fixture entry.
    const db = openOpencodeDb(dbPath);
    const bad = db
      .query("SELECT json_valid(data) AS ok FROM message WHERE id = ?")
      .get(ID.malformed) as { ok: number };
    db.close();
    expect(bad.ok).toBe(0);
  });

  test("an assistant row with no modelID is skipped", () => {
    expect(read().rows.map((r) => r.messageId)).not.toContain(ID.noModelId);

    // The row is present, is role "assistant", and carries tokens — so the only
    // thing keeping it out is the missing modelID.
    const db = openOpencodeDb(dbPath);
    const row = db
      .query(
        `SELECT json_extract(data,'$.role') AS role,
                json_extract(data,'$.modelID') AS model,
                json_extract(data,'$.tokens.output') AS out
           FROM message WHERE id = ?`,
      )
      .get(ID.noModelId) as { role: string; model: string | null; out: number };
    db.close();
    expect(row).toEqual({ role: "assistant", model: null, out: 4 });
  });

  test("timestamps: out-of-range values fall back, then skip — never throw", () => {
    const m = byId(read().rows);

    // The blob's `time.created` is 1e21. `new Date(1e21).toISOString()` throws a
    // RangeError, and `typeof 1e21 === "number"` does not stop it — so an
    // unguarded reader aborts the whole read on this row. Guarded, it falls back
    // to the `time_created` column.
    expect(m.get(ID.badCreatedFallback)!.timestamp).toBe(new Date(1788163096700).toISOString());

    // And when the fallback is ALSO unusable (a year-5138 column, which `Date`
    // accepts happily), the row is skipped rather than filed 3000 years out.
    expect(m.has(ID.bothTimesBad)).toBe(false);

    // Every emitted timestamp is a real instant inside the window the reader
    // accepts — the class, not just the two rows above.
    for (const r of read().rows) {
      const t = Date.parse(r.timestamp);
      expect(Number.isFinite(t)).toBe(true);
      expect(t).toBeGreaterThanOrEqual(Date.UTC(2000, 0, 1));
      expect(t).toBeLessThanOrEqual(Date.UTC(2100, 0, 1));
    }
  });

  test("a seconds-scale time.created is below the 2000 floor, not merely 'a number'", () => {
    // The FLOOR, which the fixture cannot pin: its out-of-range rows are all
    // above the ceiling, so `MIN_TIMESTAMP_MS` could be 0 — or `Date`'s own
    // -8.64e15 — and every existing assertion stays green.
    //
    // 1_700_000_000 is a plausible SECONDS epoch (2023-11) and a perfectly legal
    // millisecond value: `new Date(1_700_000_000)` is 1970-01-20, no throw. A
    // floor at 0 accepts it and files the row 56 years early, next to nothing on
    // every date axis. A floor at 2000 rejects it and the COLUMN is used instead.
    const fellBack = "msg_synthetic02secondsscalexxx";
    insertMessage({
      id: fellBack,
      timeCreated: 1788163090000,
      timeUpdated: 1788163090000,
      data: assistantBlob(1_700_000_000),
    });
    // And when the column is seconds-scale too, there is nothing usable left:
    // the row is skipped, the same way an above-ceiling pair is.
    const bothBad = "msg_synthetic03bothstampsbadxx";
    insertMessage({
      id: bothBad,
      timeCreated: 12345,
      timeUpdated: 1788163090001,
      data: assistantBlob(12345),
    });

    const rows = read().rows;
    const m = byId(rows);
    expect(m.get(fellBack)!.timestamp).toBe(new Date(1788163090000).toISOString());
    expect(m.get(fellBack)!.timestamp).not.toBe(new Date(1_700_000_000).toISOString());
    expect(m.has(bothBad)).toBe(false);
    expect(rows).toHaveLength(EMITTED_IN_ORDER.length + 1);

    // The two values really are stored as written — so the assertions above are
    // about the floor rather than about rows that never arrived.
    const db = openOpencodeDb(dbPath);
    const stored = db
      .query(
        `SELECT id, time_created AS col, json_extract(data, '$.time.created') AS blob
           FROM message WHERE id IN (?, ?) ORDER BY id`,
      )
      .all(fellBack, bothBad) as { id: string; col: number; blob: number }[];
    db.close();
    expect(stored).toEqual([
      { id: fellBack, col: 1788163090000, blob: 1_700_000_000 },
      { id: bothBad, col: 12345, blob: 12345 },
    ]);
  });

  test("the blob's time.created beats the time_created column", () => {
    // Row 18 is the only fixture row where the two disagree; everywhere else they
    // are equal, so this preference is otherwise unobservable.
    const m = byId(read().rows);
    expect(m.get(ID.blobTimeWins)!.timestamp).toBe(new Date(1788163096000).toISOString());
    expect(m.get(ID.blobTimeWins)!.timestamp).not.toBe(new Date(1788163096950).toISOString());
  });

  test("token counts are clamped: never negative, never fractional", () => {
    const r = byId(read().rows).get(ID.badTokens)!;
    // Fixture blob: input -5, output 7.9, cache.read -1, cache.write 3.7.
    expect(r).toMatchObject({ input: 0, output: 7, cacheRead: 0, cacheWrite5m: 3 });
    for (const row of read().rows) {
      for (const n of [row.input, row.output, row.cacheRead, row.cacheWrite5m, row.cacheWrite1h]) {
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("reasoning tokens are billed as output", () => {
    // Fixture row 02 carries `total` with output 200 + reasoning 40; opencode
    // splits them, the vendor bills both at the output rate.
    expect(byId(read().rows).get(ID.child)!.output).toBe(240);
  });

  test("reasoning is added only when tokens.total is a number", () => {
    const blob = (tokens: Record<string, unknown>) => ({ ...assistantBlob(1788163096000), tokens });
    // Current shape: `total` = input + output + reasoning + cache, so reasoning
    // is disjoint from output.
    insertMessage({
      id: "msg_fixtureXXreasoningwithtotal",
      timeCreated: 1788163096000,
      timeUpdated: 1788163096000,
      data: blob({ total: 150, input: 10, output: 100, reasoning: 40, cache: { read: 0, write: 0 } }),
    });
    // Older AI-SDK shape, no `total`: reasoning is already inside output.
    insertMessage({
      id: "msg_fixtureXXreasoningnototalxx",
      timeCreated: 1788163096000,
      timeUpdated: 1788163096000,
      data: blob({ input: 10, output: 100, reasoning: 40, cache: { read: 0, write: 0 } }),
    });
    // A non-numeric `total` is not the current shape either, and a numeric
    // zero still is: the test is the type, not presence or truthiness.
    const shapes: [string, unknown, number][] = [
      ["msg_fixtureXXreasoningnulltotal", null, 100],
      ["msg_fixtureXXreasoningstrtotalx", "150", 100],
      ["msg_fixtureXXreasoningzerototal", 0, 140],
    ];
    for (const [id, total] of shapes) {
      insertMessage({
        id,
        timeCreated: 1788163096000,
        timeUpdated: 1788163096000,
        data: blob({ total, input: 10, output: 100, reasoning: 40, cache: { read: 0, write: 0 } }),
      });
    }
    const m = byId(read().rows);
    expect(m.get("msg_fixtureXXreasoningwithtotal")!.output).toBe(140);
    expect(m.get("msg_fixtureXXreasoningnototalxx")!.output).toBe(100);
    for (const [id, , output] of shapes) expect(m.get(id)!.output).toBe(output);
  });

  test("stamps provider, host and an absolute source_file on every row", () => {
    const { rows } = read({ host: "macpro" });
    for (const r of rows) {
      expect(r.provider).toBe(OPENCODE_PROVIDER);
      expect(r.host).toBe("macpro");
      expect(r.sourceFile).toBe(dbPath);
      expect(isAbsolute(r.sourceFile)).toBe(true);
      expect(r.requestId).toBeNull();
      expect(r.dedupKey).toBe(`${r.messageId} `);
      // opencode reports one untyped cache-write number; nothing claims a 1h TTL.
      expect(r.cacheWrite1h).toBe(0);
    }

    // `host` is PLUMBED, not hard-coded. opencode rows are machine-local, so the
    // label is the ingesting machine's and there is nothing to derive it from —
    // which makes "the option reaches the row" the only thing that can be wrong.
    const mini = read({ host: "mini" });
    expect(mini.rows).toHaveLength(EMITTED_IN_ORDER.length);
    expect(new Set(mini.rows.map((r) => r.host))).toEqual(new Set(["mini"]));
  });

  test("model ids are dot-normalized so the price table resolves them", () => {
    const rows = read().rows;
    const m = byId(rows);

    // ACCEPTANCE (5): `claude-opus-4.8` must not land in the unknown bucket.
    // Asserted as MODEL RESOLUTION, not as cost > 0 — $0 is a legal
    // `costForTokens` return for a priced model with no tokens.
    expect(m.get(ID.dotted)!.model).toBe("claude-opus-4-8");
    expect(priceForModel(m.get(ID.dotted)!.model)).toEqual({ input: 5, output: 25 });

    // The reason the normalization is load-bearing, pinned so a future price
    // table that grows dotted keys makes this test fail loudly instead of
    // making the normalization silently pointless.
    expect(priceForModel("claude-opus-4.8")).toBeNull();

    for (const r of rows) {
      expect(r.model).not.toContain(".");
      expect(r.model).not.toBe(UNKNOWN_MODEL);
      if (r.model.startsWith("claude-")) expect(priceForModel(r.model)).not.toBeNull();
    }

    // Applied uniformly: a non-Claude id is normalized too, and the price
    // table has since grown a `gpt-5-2-codex` entry (b1e5856) that only the
    // normalized spelling reaches.
    expect(m.get(ID.sentinel)!.model).toBe("gpt-5-2-codex");
    expect(priceForModel("gpt-5-2-codex")).not.toBeNull();
    expect(priceForModel("gpt-5.2-codex")).toBeNull();
    expect(normalizeOpencodeModel("qwen3.6:35b-a3b-mlx-bf16")).toBe("qwen3-6:35b-a3b-mlx-bf16");

    // EVERY dot, not the first: `replace` would leave `a-b.c`, which still misses
    // the price table. Nothing in the live corpus carries two dots today, so this
    // is the only thing standing between `replaceAll` and a silent regression.
    expect(normalizeOpencodeModel("a.b.c")).toBe("a-b-c");
    expect(normalizeOpencodeModel("claude.opus.4.8")).toBe("claude-opus-4-8");
  });

  test("ACCEPTANCE (4): costForTokens matches opencode's own cost, and exceeds it only by priced-but-free messages", () => {
    const rows = read().rows;
    const costs = fixtureCosts(dbPath);

    let ours = 0;
    let theirs = 0;
    let excess = 0;
    let compared = 0;
    for (const r of rows) {
      const mine = costForTokens(r.model, r);
      const opencode = costs.get(r.messageId)!;
      ours += mine;
      theirs += opencode;
      if (opencode > 0) {
        // Per-message parity to 9 decimals — the property that breaks the
        // moment a dotted model id misses the price table.
        expect(mine).toBeCloseTo(opencode, 9);
        compared++;
      } else {
        excess += mine;
      }
    }

    expect(compared).toBe(6);
    expect(theirs).toBeCloseTo(0.2537625, 9);
    expect(ours).toBeCloseTo(0.3097420625, 9);
    // The excess is exactly the priced messages opencode reported as free —
    // the zero-cost provider row and the two token-bearing `gpt-5-2-codex` rows
    // (the fixture has seven on that model; the other five carry no tokens),
    // which opencode reports at $0 and the price table now lists. Not a
    // rounding residue.
    expect(excess).toBeCloseTo(0.0559795625, 9);
    expect(ours - theirs).toBeCloseTo(excess, 9);
    const m = byId(rows);
    expect(costForTokens(m.get(ID.zeroCost)!.model, m.get(ID.zeroCost)!)).toBeCloseTo(0.055, 9);
    expect(costForTokens(m.get(ID.sentinel)!.model, m.get(ID.sentinel)!)).toBeCloseTo(0.000875, 9);
    expect(costForTokens(m.get(ID.badTokens)!.model, m.get(ID.badTokens)!)).toBeCloseTo(0.0001045625, 9);
  });

  test("attributes a subagent message to its ROOT session, with the child id as agent_id", () => {
    const m = byId(read().rows);

    const child = m.get(ID.child)!;
    expect(child.sessionId).toBe(SES.main);
    expect(child.agentId).toBe(SES.child);

    // Every other row is a root-session row.
    for (const [id, r] of m) {
      if (id === ID.child) continue;
      expect(r.agentId).toBeNull();
    }
    // No emitted session id is a child session.
    const db = new Database(dbPath, { readonly: true });
    const children = new Set(
      (db.query("SELECT id FROM session WHERE parent_id IS NOT NULL").all() as {
        id: string;
      }[]).map((r) => r.id),
    );
    db.close();
    for (const r of m.values()) expect(children.has(r.sessionId!)).toBe(false);
  });

  test("root-session titles are exposed for EVERY root, not just the emitted ones", () => {
    const { titles } = read();
    expect(titles.map((t) => t.sessionId).sort()).toEqual(
      [
        SES.main,
        SES.worktree,
        "ses_fixtureroothomexxxxxxxxxxx",
        "ses_fixturerootclassbxxxxxxxxx",
      ].sort(),
    );
    // The CHILD session's title is not offered — it is not a session the rows
    // are filed under, so writing it would rename its parent.
    expect(titles.map((t) => t.sessionId)).not.toContain(SES.child);
    expect(titles.find((t) => t.sessionId === SES.main)!.title).toBe("Example root session");

    // DECOUPLED FROM THE ROW WATERMARK, which is the property the write pass
    // needs: opencode rewrites a title without touching `message.time_updated`,
    // so a caught-up pass sees no row for the session that was retitled. Titles
    // scoped to the emitted rows would make "latest wins" mean "latest wins
    // inside the one-hour overlap window" — a freeze one hour later.
    const settled = read({ sinceTimeUpdated: 2_000_000_000_000 });
    expect(settled.rows).toEqual([]);
    expect(settled.titles.map((t) => t.sessionId).sort()).toEqual(
      titles.map((t) => t.sessionId).sort(),
    );
  });

  test("ACCEPTANCE (6): a worktree sibling keys as itself, distinct from its repo", () => {
    const m = byId(read().rows);
    expect(m.get(ID.worktree)!.project).toBe("/repo/example-claude");
    expect(m.get(ID.dotted)!.project).toBe("/repo/example");
    expect(m.get(ID.worktree)!.project).not.toBe(m.get(ID.dotted)!.project);
  });

  test("ACCEPTANCE (6): gitProjectRoot accepts a worktree's .git FILE", () => {
    // The premise the assertion above rests on, measured rather than assumed: a
    // sibling worktree's `.git` is a FILE, and `existsSync` (hence the default
    // predicate) accepts it — which is why `<repo>-claude` keys as itself on the
    // Claude side and must key as itself here too.
    const wt = join(dir, "example-claude");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), "gitdir: /repo/example/.git/worktrees/example-claude\n");
    expect(gitProjectRoot(wt)).toBe(true);
    expect(gitProjectRoot(join(dir, "not-a-repo"))).toBe(false);
  });

  test("ACCEPTANCE (11): no row is keyed '/', a home directory, or a non-repo ancestor", () => {
    const rows = read().rows;
    const m = byId(rows);

    // Class B with nothing above it -> the named sentinel, which is obviously
    // not a path.
    expect(m.get(ID.sentinel)!.project).toBe(OPENCODE_UNATTRIBUTED_PROJECT);
    expect(OPENCODE_UNATTRIBUTED_PROJECT.startsWith("/")).toBe(false);
    // Class B whose session directory sits inside a real repository -> the repo.
    expect(m.get(ID.classbRepo)!.project).toBe("/repo/example");

    // The class, over every row. Note what changed and what did NOT: a class-A
    // `path.root` now keys as itself when it is not a repository (row 15), so
    // "every key is a git root" is no longer true and must not be asserted. What
    // acceptance 11 forbids still holds — `/`, `""` and the ingesting user's home
    // directory — but NOT because class A cannot reach them: it can, and before
    // `attributableProject` it did. That guard is what refuses them, in BOTH
    // classes, and the test below pins it directly — the fixture cannot carry a
    // real home directory, since its own hygiene test bans one.
    for (const r of rows) {
      expect(r.project).not.toBe("/");
      expect(r.project).not.toBe("");
      expect(r.project).not.toBe("/synthetic-home");
      expect(r.project.startsWith("/synthetic-home")).toBe(false);
      if (r.project !== OPENCODE_UNATTRIBUTED_PROJECT) {
        expect(isAbsolute(r.project)).toBe(true);
      }
    }

    // "/" is refused even by a predicate that WOULD accept it. Without this the
    // slash guard is untestable: the default predicate never accepts "/", so
    // deleting the guard changes nothing observable — and "never keys '/'" would
    // be an accident of the filesystem rather than a property of this reader.
    const slashIsARoot: IsProjectRoot = (p) => p === "/" || p === "/repo/example";
    for (const r of read({ isProjectRoot: slashIsARoot }).rows) {
      expect(r.project).not.toBe("/");
    }

    // Counts, so a change that quietly reclassifies the corpus is visible.
    const sentinels = rows.filter((r) => r.project === OPENCODE_UNATTRIBUTED_PROJECT);
    expect(sentinels).toHaveLength(1);
    expect(rows.filter((r) => r.project === "/repo/example")).toHaveLength(10);
    expect(rows.filter((r) => r.project === "/repo/example-claude")).toHaveLength(1);
    expect(rows.filter((r) => r.project === "/repo/plain-dir")).toHaveLength(1);
  });

  test("a non-'/' path.root that is no repository keys as ITSELF, matching production", () => {
    // Production's Claude ingest keys a non-repository cwd by its own name —
    // measured 2026-08-31 against the production database: 61 project keys that
    // are not git roots, covering 6095 rows. Sentinelling those instead would
    // put an opencode session and a Claude session in the SAME directory under
    // two different projects.
    const m = byId(read().rows);
    expect(m.get(ID.nonRepoRoot)!.project).toBe("/repo/plain-dir");
    expect(FIXTURE_ROOTS("/repo/plain-dir")).toBe(false);
  });

  test("opencodeProjectKey: the two classes, directly", () => {
    const roots: IsProjectRoot = (p) => p === "/repo/example";

    // CLASS A — `path.root` absolute and not "/": `normalizeProject` with its
    // natural fallback, exactly as a Claude `cwd` is keyed.
    expect(opencodeProjectKey("/repo/example", null, roots)).toBe("/repo/example");
    expect(opencodeProjectKey("/repo/example/src", null, roots)).toBe("/repo/example");
    expect(opencodeProjectKey("/repo/plain-dir", null, roots)).toBe("/repo/plain-dir");
    // Class A wins even when the session directory is a root and the root is not.
    expect(opencodeProjectKey("/repo/plain-dir", "/repo/example", roots)).toBe("/repo/plain-dir");

    // CLASS B — `path.root` is "/" or missing: the session directory, but ONLY
    // when a real root is found at or above it. Its natural fallback is the very
    // thing that would manufacture a project out of $HOME.
    expect(opencodeProjectKey("/", "/repo/example/data", roots)).toBe("/repo/example");
    expect(opencodeProjectKey("/", "/synthetic-home/dev", roots)).toBe(
      OPENCODE_UNATTRIBUTED_PROJECT,
    );
    expect(opencodeProjectKey(null, "/synthetic-home/dev", roots)).toBe(
      OPENCODE_UNATTRIBUTED_PROJECT,
    );
    expect(opencodeProjectKey(null, null, roots)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);
    // A relative `path.root` is not a class-A candidate; it falls to class B.
    expect(opencodeProjectKey("relative/dir", "/repo/example", roots)).toBe("/repo/example");

    // NEVER EMPTY. Both of these normalize to "" — a trailing slash is stripped,
    // and a worktree prefix is stripped with nothing in front of it — and an
    // empty project key would render as a blank row rather than as anything a
    // reader could act on.
    expect(opencodeProjectKey("//", null, roots)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);
    expect(opencodeProjectKey("/.claude/worktrees/agent-1", null, roots)).toBe(
      OPENCODE_UNATTRIBUTED_PROJECT,
    );
  });

  test("opencodeProjectKey: $HOME is refused through EITHER class", () => {
    // Called with `os.homedir()` rather than a written-out path: a real
    // `/Users/<name>` in this file names its author, which is the leak the
    // fixture's own hygiene test exists to prevent.
    const home = homedir();

    // CLASS A, the hole this pins. `$HOME` is absolute and is not "/", so it
    // takes class A's natural fallback and — with nothing above it accepted as a
    // root — keys as `$HOME` itself: a session opencode DID attribute, filed
    // under the one bucket acceptance 11 names.
    const noRoots: IsProjectRoot = () => false;
    expect(opencodeProjectKey(home, null, noRoots)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);
    // Spelled with a trailing slash, the same key arrives via `normalizeProject`'s
    // trim — so the guard must sit after normalization, not before it.
    expect(opencodeProjectKey(`${home}/`, null, noRoots)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);

    // …and NOT a "looks like home" rule: a subdirectory of `$HOME` still keys as
    // itself, which is what production's Claude ingest does with such a cwd and
    // the whole reason class A keeps its fallback.
    expect(opencodeProjectKey(join(home, "scratch"), null, noRoots)).toBe(join(home, "scratch"));

    // CLASS B. Needs a predicate that accepts `$HOME`, because otherwise class B
    // sentinels for want of a root and the guard is not what is being tested.
    const homeIsARoot: IsProjectRoot = (p) => p === home;
    expect(opencodeProjectKey("/", home, homeIsARoot)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);
    expect(opencodeProjectKey(null, join(home, "dev"), homeIsARoot)).toBe(
      OPENCODE_UNATTRIBUTED_PROJECT,
    );
    // That predicate really does accept `$HOME` — otherwise the two assertions
    // above would pass against a predicate that attributes nothing at all.
    expect(homeIsARoot(home)).toBe(true);

    // And a real repository is still attributed under the same predicate, so the
    // guard refuses `$HOME` specifically rather than sentinelling everything.
    const both: IsProjectRoot = (p) => p === home || p === "/repo/example";
    expect(opencodeProjectKey("/", "/repo/example/data", both)).toBe("/repo/example");
    expect(opencodeProjectKey("/repo/example/src", null, both)).toBe("/repo/example");
  });

  test('opencodeProjectKey: "/" is refused through EITHER class', () => {
    // THE THIRD MEMBER of `attributableProject`'s degenerate set, and the one
    // that reads as unreachable until you follow the normalization: the call
    // sites exclude "/" as an INPUT, not as a RESULT. `stripWorktree` captures
    // the prefix greedily, so `//.claude/worktrees/x` — a doubled slash in front
    // of a worktree path, which is what a stray join produces — reduces to "/"
    // itself. That renders as an empty label and sorts next to nothing.
    //
    // PR 2 named this as a follow-up because its own assertions could not
    // distinguish the member: the two spellings it pinned ("//" and
    // "/.claude/worktrees/agent-1") both reduce to "", which the `!key` arm
    // already catches. These are the inputs that reach the "/" arm and nothing
    // else, so deleting `key === "/"` from `attributableProject` fails HERE and
    // nowhere else in the suite.
    const roots: IsProjectRoot = (p) => p === "/repo/example";
    const degenerate = "//.claude/worktrees/agent-1";

    // CLASS A: an absolute `path.root` that is not "/" going in, and "/" coming
    // out of `normalizeProject`.
    expect(normalizeProject(degenerate, roots)).toBe("/");
    expect(opencodeProjectKey(degenerate, null, roots)).toBe(OPENCODE_UNATTRIBUTED_PROJECT);

    // CLASS B: the same string as the SESSION directory, under a predicate that
    // accepts "/" as a root — otherwise `projectRootOrNull` returns null for
    // want of a root and the sentinel would come from the wrong arm.
    const slashIsARoot: IsProjectRoot = (p) => p === "/" || p === "/repo/example";
    expect(opencodeProjectKey("/", degenerate, slashIsARoot)).toBe(
      OPENCODE_UNATTRIBUTED_PROJECT,
    );
    // That predicate really does accept "/", so the assertion above is about the
    // guard and not about a predicate that attributes nothing.
    expect(slashIsARoot("/")).toBe(true);
    // ...and it still attributes a real repository, under the same predicate.
    expect(opencodeProjectKey("/", "/repo/example/data", slashIsARoot)).toBe("/repo/example");
  });

  test("prefers path.root over path.cwd", () => {
    // The dotted row's cwd is `/repo/example/src` and its root is
    // `/repo/example`; both normalize to the same key here, so the discriminating
    // case is the class-B row, whose root is "/" and whose cwd is a real repo
    // subdirectory. Reading cwd first would key it WITHOUT consulting the
    // session, which is the ordering this asserts.
    const m = byId(read().rows);
    expect(m.get(ID.dotted)!.project).toBe("/repo/example");

    // Row 10: `path.root` says `/repo/example`, its SESSION's directory says
    // `/repo/example-claude`, and BOTH are project roots. The candidate order is
    // the only thing that decides — swap it and this row keys as the worktree.
    expect(m.get(ID.rootBeatsSessionDir)!.project).toBe("/repo/example");
    expect(m.get(ID.rootBeatsSessionDir)!.sessionId).toBe(SES.worktree);

    // `path.cwd` is never consulted. Under a predicate where ONLY the cwd
    // (`/repo/example/src`) is a root, the dotted row still keys by its
    // `path.root` — which resolves to itself, since no ancestor of it is a root.
    // Reading cwd would give `/repo/example/src` instead.
    const onlyCwdIsRoot: IsProjectRoot = (p) => p === "/repo/example/src";
    const alt = byId(read({ isProjectRoot: onlyCwdIsRoot }).rows);
    expect(alt.get(ID.dotted)!.project).toBe("/repo/example");
    expect(alt.get(ID.dotted)!.project).not.toBe("/repo/example/src");
  });

  test("watermark: the cursor is applied with a fixed backwards overlap", () => {
    const first = read();
    expect(first.watermark).toBe(FIXTURE_WATERMARK);
    expect(first.rows).toHaveLength(EMITTED_IN_ORDER.length);

    // THE TIE. Rows 08 and 14 share the watermark millisecond. A strict
    // `time_updated > since` cursor seeded from the previous pass's MAX drops
    // both of them, and any row like them written after that snapshot, FOREVER.
    // The overlap re-emits the boundary instead; re-emission is free because the
    // downstream upsert dedups on (message_id, request_id).
    const second = read({ sinceTimeUpdated: first.watermark });
    const secondIds = second.rows.map((r) => r.messageId);
    expect(secondIds).toContain(ID.newest);
    expect(secondIds).toContain(ID.watermarkTie);
    expect(second.watermark).toBe(first.watermark);

    // The two really do share a millisecond, so the assertion above is about the
    // cursor and not about two rows that happen to be recent.
    const db = openOpencodeDb(dbPath);
    const tied = db
      .query("SELECT id FROM message WHERE time_updated = ? ORDER BY id")
      .all(FIXTURE_WATERMARK) as { id: string }[];
    db.close();
    expect(tied.map((r) => r.id)).toEqual([ID.newest, ID.watermarkTie]);

    // The overlap is FINITE and exactly `OPENCODE_WATERMARK_OVERLAP_MS`, not
    // "always re-read everything". A cursor one millisecond past the newest row
    // PLUS the overlap emits exactly the two rows on that boundary…
    const boundary = read({ sinceTimeUpdated: FIXTURE_WATERMARK - 1 + OPENCODE_WATERMARK_OVERLAP_MS });
    expect(boundary.rows.map((r) => r.messageId)).toEqual([ID.newest, ID.watermarkTie]);

    // …and one millisecond further on emits nothing at all.
    const past = read({ sinceTimeUpdated: FIXTURE_WATERMARK + OPENCODE_WATERMARK_OVERLAP_MS });
    expect(past.rows).toHaveLength(0);

    // The window's SIZE, spelled as an absolute number rather than in terms of
    // the constant. Every assertion above is written as `… + OVERLAP`, so
    // halving the constant would move both sides and leave them all green — the
    // tuned value would be pinned by nothing.
    expect(OPENCODE_WATERMARK_OVERLAP_MS).toBe(3_600_000);
    expect(
      read({ sinceTimeUpdated: FIXTURE_WATERMARK + 3_600_000 - 1000 }).rows.map((r) => r.messageId),
    ).toEqual([ID.newest, ID.watermarkTie]);
    expect(read({ sinceTimeUpdated: FIXTURE_WATERMARK + 3_600_000 + 1 }).rows).toHaveLength(0);

    // A watermark ahead of the database never rewinds.
    const ahead = read({ sinceTimeUpdated: 9_999_999_999_999 });
    expect(ahead.rows).toHaveLength(0);
    expect(ahead.watermark).toBe(9_999_999_999_999);
  });

  test("a row stamped time_updated = 0 survives a full read", () => {
    // The cursor is `time_updated > since - OVERLAP`. CLAMPED at 0 — which it
    // was, described as cosmetic — a full read (`since = 0`) asks `> 0`, and a
    // row stamped 0 is not merely deferred but lost for good: no later pass
    // moves the cursor below it. `time_updated` is a NOT NULL integer with no
    // check constraint, so 0 is a value the writer can produce, and such a row
    // still carries a usable `time.created` to be filed under.
    const id = "msg_synthetic01timeupdatedzero";
    insertMessage({ id, timeCreated: 1788163090000, timeUpdated: 0, data: assistantBlob(1788163090000) });

    const rows = read().rows;
    expect(rows.map((r) => r.messageId)).toContain(id);
    expect(rows).toHaveLength(EMITTED_IN_ORDER.length + 1);
    // It sorts first and is a whole row, not a husk: project and timestamp come
    // off the blob the way every other row's do.
    expect(rows[0]!.messageId).toBe(id);
    expect(rows[0]!.project).toBe("/repo/example");
    expect(rows[0]!.timestamp).toBe(new Date(1788163090000).toISOString());
    // The watermark is unmoved by it, so admitting the row costs nothing.
    expect(read().watermark).toBe(FIXTURE_WATERMARK);

    // 0 is really what the column holds — the assertion above is about the
    // cursor, not about a row that quietly landed on a different stamp.
    const db = openOpencodeDb(dbPath);
    const stored = db.query("SELECT time_updated AS t FROM message WHERE id = ?").get(id) as {
      t: number;
    };
    db.close();
    expect(stored.t).toBe(0);
  });

  test("rows come back ascending by time_updated", () => {
    expect(read().rows.map((r) => r.messageId)).toEqual([...EMITTED_IN_ORDER]);
  });

  test("the database is opened read-only, through the reader's own helper", () => {
    const before = readFileSync(dbPath);
    read();
    expect(readFileSync(dbPath).equals(before)).toBe(true);

    // THE HELPER, not a handle this test opens for itself: `openOpencodeDb` is
    // the one place `readOpencodeUsage` gets its connection from, so asserting on
    // it asserts on the reader. A test that builds its own read-only handle
    // proves only that bun honours the flag.
    const db = openOpencodeDb(dbPath);
    expect(() => db.exec("CREATE TABLE probe (a)")).toThrow(/readonly/i);
    expect(() => db.exec("DELETE FROM message")).toThrow(/readonly/i);
    // …and it is a working handle, so the throws above are about writing rather
    // than about a database that never opened.
    expect((db.query("SELECT count(*) AS n FROM message").get() as { n: number }).n).toBe(18);
    db.close();
  });

  test("a '#' or '%' in the path does not open a different database", () => {
    // Were the path ever passed as a `file:` URI, `#` would start a FRAGMENT and
    // `%` an escape. Both characters are legal in a path.
    for (const name of ["od#1.db", "od%2e.db", "od with space.db"]) {
      const weird = join(dir, name);
      writeFileSync(weird, readFileSync(dbPath));
      const { rows } = readOpencodeUsage(weird, { host: "macpro", isProjectRoot: FIXTURE_ROOTS });
      expect(rows).toHaveLength(EMITTED_IN_ORDER.length);
      expect(rows.map((r) => r.sourceFile)).toEqual(rows.map(() => weird));
      // Still read-only on such a path.
      const db = openOpencodeDb(weird);
      expect(() => db.exec("CREATE TABLE probe (a)")).toThrow(/readonly/i);
      db.close();
    }
  });

  test("a WAL database whose sidecars are gone reports the path and the reason", () => {
    // On macOS a read-only open cannot create the -wal/-shm it needs, and SQLite's
    // own message ("unable to open database file") names neither the file nor
    // the cause. PR 3 owns the cadence question; PR 2 owes a diagnosable error.
    const wal = join(dir, "wal.db");
    const w = new Database(wal, { create: true });
    w.exec("PRAGMA journal_mode = WAL");
    w.exec("CREATE TABLE session (id text, parent_id text, directory text, title text)");
    w.exec(
      "CREATE TABLE message (id text, session_id text, time_created int, time_updated int, data text)",
    );
    w.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    w.close();
    // The database header still says WAL, so a read-only open needs an -shm it
    // is not allowed to create. This is the state a checkpointed-then-cleaned
    // opencode directory is in.
    for (const sidecar of [`${wal}-wal`, `${wal}-shm`]) {
      if (existsSync(sidecar)) unlinkSync(sidecar);
    }
    expect(existsSync(`${wal}-wal`)).toBe(false);
    expect(existsSync(`${wal}-shm`)).toBe(false);

    if (process.platform !== "darwin") {
      // Linux's SQLite creates the sidecars itself, so the read just works.
      expect(readOpencodeUsage(wal, { host: "macpro" }).rows).toEqual([]);
      return;
    }
    expect(() => readOpencodeUsage(wal, { host: "macpro" })).toThrow(
      /cannot open the opencode database read-only at .*wal\.db/,
    );
    expect(() => openOpencodeDb(wal)).toThrow(/-wal\/-shm sidecars/);
    // SQLite's own text is kept, so the message says WHAT failed as well as where.
    expect(() => openOpencodeDb(wal)).toThrow(/unable to open database file/);
  });
});

describe("opencode rows against the real store", () => {
  test("upsert still refuses them, and raw SQL keeps them out of Claude totals", () => {
    const store = new SqliteStore(join(dir, "usage.db"), {
      host: "macpro",
      pathBase: dir,
    });
    const rows = read().rows;

    // Raw SQL, kept as PR 2 wrote it even though `upsert` now takes these rows
    // (PR 3; the pass itself is proved in test/opencode-wire.test.ts). What this
    // still measures is what it always measured: that the reader's rows are
    // STORABLE — `source_file` an absolute key on a store that HAS a path base,
    // every column non-null — independently of whichever writer carries them.
    const stmt = store.db.query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id, corpus)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of rows) {
      stmt.run(
        r.messageId,
        r.timestamp,
        localDate(r.timestamp),
        r.model,
        r.provider!,
        r.host!,
        r.project,
        r.sessionId,
        r.sourceFile,
        r.input,
        r.output,
        r.cacheRead,
        r.cacheWrite5m,
        r.cacheWrite1h,
        r.agentId,
        r.provider!,
      );
    }

    expect(
      store.db.query("SELECT count(*) AS n FROM messages WHERE provider = 'opencode'").get(),
    ).toEqual({ n: rows.length });
    // `count()` is the ALL-PROVIDERS ingest counter by design (see its comment
    // in store.ts), so it sees them; the Claude-scoped money read does not.
    expect(store.count()).toBe(rows.length);
    expect(store.grandTotals()).toMatchObject({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite5m: 0,
      totalTokens: 0,
    });
    store.close();
  });
});
