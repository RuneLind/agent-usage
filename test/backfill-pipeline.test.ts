// The standalone pipeline backfill (scripts/backfill-pipeline.ts).
//
// The load-bearing test here is the EQUIVALENCE one: the same tree, walked by
// the live scanner and by this script, has to land the same rows in both
// pipeline tables. test/ingest-differential.test.ts already compares the two
// SINKS (in-memory vs SQLite) but never runs a backfill, so nothing until now
// checked the second WALK — the one that visits files in a different order, with
// its own context construction and its own file-level routing.
//
// The fixture tree is `test/fixtures/pipeline/` from the extraction PR, reused
// deliberately: it carries both a main transcript and reviewer subagent
// transcripts, and without the subagent half the parity assertion would prove
// nothing about the one place this walk INVERTS its precedent (the search
// backfill drops subagent files at file level; copied as-is that would backfill
// zero `review_run` rows).
//
// Never against data/usage.db: every case opens its own store in a temp dir. The
// fixture tree itself is only ever read.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedPort } from "./closed-port";
import { SqliteStore } from "../src/store";
import { makeScanner, type RootConfig } from "../src/scan";
import {
  assertRebuildScope,
  backfill,
  clearPipelineMarkers,
  countTargets,
  markersFromFile,
} from "../scripts/backfill-pipeline";
import { collectFiles } from "../scripts/backfill-search";

const root = join(import.meta.dir, "fixtures", "pipeline");
/**
 * The root's label is deliberately NOT the store's own default host below.
 * With the two equal, dropping `host` from the walk's context passed every
 * assertion here — and `host` is the column the 2026-07-07 incident corrupted,
 * in the one table a per-host ledger view reads.
 */
const roots = (): RootConfig[] => [{ dir: root, host: "macpro" }];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-backfill-pipeline-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const openStore = (name: string) => new SqliteStore(join(dir, name), { host: "mini" });

/** Both pipeline tables, in a stable order, as plain rows. */
function dump(store: SqliteStore) {
  return {
    events: store.db
      .query("SELECT * FROM pipeline_event ORDER BY uuid, kind, tool_use_id, seq")
      .all(),
    runs: store.db.query("SELECT * FROM review_run ORDER BY agent_id").all(),
  };
}

describe("the backfill and the live scanner write the same rows", () => {
  test("one fixture tree, two walks, identical pipeline_event and review_run", () => {
    // NEITHER side pins `isProjectRoot`: both take the production default
    // (`gitProjectRoot`), because that is the predicate the deployed backfill
    // uses and the assertion is about the two walks AGREEING, not about which
    // project the fixture cwds resolve to on the machine running the suite.
    const live = openStore("live.db");
    makeScanner(live).scan(roots());

    const back = openStore("back.db");
    const result = backfill(back, roots());

    expect(dump(back)).toEqual(dump(live));
    // ...and it is not two empty tables agreeing. The subagent half is the point:
    // SEVEN subagent transcripts in the fixture, five of which are reviews that
    // state a verdict, and the search backfill's file-level exclusion would have
    // found none of them. One of the five is a `general-purpose` agent that is a
    // reviewer only because its transcript OPENS with a review brief — the rule
    // this walk reads off the first parsed entry and the scanner off the first
    // line, which is what this equality also pins.
    const counts = countTargets(back);
    expect(counts.events).toBeGreaterThan(0);
    expect(counts.runs).toBe(5);
    expect(result.eventsInserted).toBe(counts.events);
    live.close();
    back.close();
  });

  test("the walk INCLUDES subagent transcripts — the one inversion", () => {
    const mains = collectFiles(roots()).map((f) => f.file);
    const all = collectFiles(roots(), { includeSubagents: true }).map((f) => f.file);
    expect(mains.some((f) => f.includes("/subagents/"))).toBe(false);
    expect(all.length).toBeGreaterThan(mains.length);
    expect(all.filter((f) => f.includes("/subagents/")).length).toBe(7);

    // Routing is per file and mutually exclusive, exactly as src/scan.ts routes:
    // a subagent file yields verdicts and no events, a main file the reverse.
    const byFile = collectFiles(roots(), { includeSubagents: true }).map((f) => ({
      file: f.file,
      ...markersFromFile(f),
    }));
    for (const m of byFile) {
      if (m.file.includes("/subagents/")) expect(m.events).toEqual([]);
      else expect(m.runs).toEqual([]);
    }
    expect(byFile.some((m) => m.runs.length > 0)).toBe(true);
    expect(byFile.some((m) => m.events.length > 0)).toBe(true);
  });
});

describe("attribution: the ROOT's host, and the project fallback for a cwd-less entry", () => {
  const CWD = "/Users/rune/source/private/torrent-manager";
  const PROJECT_DIR = "-Users-rune-source-private-torrent-manager";

  /**
   * A tree of its own, because the checked-in fixture carries a `cwd` on every
   * entry and so never exercises the fallback: with it, `fallbackProject:
   * "WRONG"` passed every assertion in this file.
   */
  function writeTree(): RootConfig[] {
    const projects = join(dir, "projects");
    const project = join(projects, PROJECT_DIR);
    mkdirSync(project, { recursive: true });
    const merge = (uuid: string, cwd: string | null) =>
      JSON.stringify({
        type: "assistant",
        ...(cwd ? { cwd } : {}),
        sessionId: "s1",
        uuid,
        timestamp: "2026-08-07T10:00:00.000Z",
        message: {
          role: "assistant",
          id: `m_${uuid}`,
          content: [
            { type: "tool_use", id: `tu_${uuid}`, name: "Bash", input: { command: "gh pr merge --squash" } },
          ],
        },
      }) + "\n";
    // One entry WITH a cwd and one WITHOUT — the second is the only way the
    // dash-encoded directory fallback is ever reached.
    writeFileSync(join(project, "s1.jsonl"), merge("with-cwd", CWD) + merge("no-cwd", null));
    return [{ dir: projects, host: "macpro" }];
  }

  test("rows carry the root's label and the fallback project, not the store's defaults", () => {
    const store = openStore("t.db"); // whose own default host is `mini`
    backfill(store, writeTree());

    expect(
      store.db.query("SELECT uuid, host, project FROM pipeline_event ORDER BY uuid").all(),
    ).toEqual([
      { uuid: "no-cwd", host: "macpro", project: PROJECT_DIR },
      { uuid: "no-cwd", host: "macpro", project: PROJECT_DIR },
      { uuid: "with-cwd", host: "macpro", project: CWD },
      { uuid: "with-cwd", host: "macpro", project: CWD },
    ]);
    store.close();
  });
});

describe("the backfill is idempotent and leaves cursors alone", () => {
  test("a second run writes nothing", () => {
    const store = openStore("t.db");
    const first = backfill(store, roots());
    expect(first.eventsInserted).toBeGreaterThan(0);
    expect(first.runsWritten).toBeGreaterThan(0);
    const afterFirst = countTargets(store);

    const second = backfill(store, roots());
    expect(second.eventsOffered).toBe(first.eventsOffered);
    // Insert-if-absent on the events; on the review runs it is store.ts's
    // `WHERE excluded.timestamp > review_run.timestamp` in `upsertReviewRun` —
    // strictly greater, so re-offering the same verdict entry at the same
    // timestamp is a no-op rather than a rewrite.
    expect(second.eventsInserted).toBe(0);
    expect(second.runsWritten).toBe(0);
    // The rows themselves, before and after — the second run added none.
    expect(countTargets(store)).toEqual(afterFirst);
    // ...and every offer it made is now attributed to the table, not to a
    // within-walk replay: the fresh run's `eventsPresent` was 0.
    expect(first.eventsPresent).toBe(0);
    expect(second.eventsPresent + second.eventsRepeated).toBe(second.eventsOffered);
    expect(second.eventsPresent).toBe(afterFirst.events);
    store.close();
  });

  test("--rebuild clears THIS walk's hosts, so the walk re-extracts them", () => {
    // Insert-if-absent is why a marker RULE change cannot reach history on its
    // own: measured at v4, 3,033 of 4,859 offers were stepped over, among them
    // a `merge-cmd` whose repo the v2 extractor had recorded wrong. `--rebuild`
    // is the way out, and it is scoped by HOST so a one-root walk cannot delete
    // the other machine's rows.
    const store = openStore("t.db");
    backfill(store, roots());
    const seeded = countTargets(store);
    expect(seeded.events).toBeGreaterThan(0);
    // A row belonging to a host this walk does not cover.
    store.upsertPipelineEvent({
      host: "other-box",
      sessionId: "s_other",
      uuid: "other-1",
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

    const cleared = clearPipelineMarkers(store, ["macpro"]);
    expect(cleared.events).toBe(seeded.events);
    expect(cleared.runs).toBe(seeded.runs);
    // Only the walked host's rows went.
    expect(countTargets(store)).toEqual({ events: 1, runs: 0 });

    const again = backfill(store, roots());
    expect(again.eventsInserted).toBe(seeded.events);
    expect(countTargets(store)).toEqual({
      events: seeded.events + 1,
      runs: seeded.runs,
    });
    store.close();
  });

  test("--rebuild refuses a positional --root, and the CLI leaves the rows", () => {
    // THE MEASURED HAZARD. `--root <one project dir> --host mini --force
    // --rebuild` deleted mini's whole ledger (1,103 events, 291 review runs),
    // re-derived the 11 files it walked, printed "Cursors … unchanged, as
    // required" and exited 0. The delete is scoped by host; the walk is scoped
    // by the tree it was given.
    expect(() => assertRebuildScope({ roots: [root], force: true })).toThrow(/--config/);
    // ...and the second refusal, which only an EMPTY database can reach.
    expect(() => assertRebuildScope({ roots: [], force: false })).toThrow(/--force/);
    expect(() => assertRebuildScope({ roots: [], force: true })).not.toThrow();

    // End to end, because the refusal is only worth anything if it fires before
    // the delete does: seed a database, then run the real CLI the wrong way.
    const dbPath = join(dir, "refuse.db");
    const store = openStore("refuse.db");
    backfill(store, roots());
    const seeded = countTargets(store);
    expect(seeded.events).toBeGreaterThan(0);
    store.close();

    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        join(import.meta.dir, "..", "scripts", "backfill-pipeline.ts"),
        "--db",
        dbPath,
        "--root",
        root,
        "--host",
        "macpro",
        "--force",
        "--rebuild",
      ],
      // Without `env` the child gets the environment bun started with, not the preload's.
      env: { ...process.env },
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toMatch(/--rebuild deletes every/);

    const after = openStore("refuse.db");
    expect(countTargets(after)).toEqual(seeded);
    after.close();
  });

  test("...and the CONFIG-mode rebuild still clears and re-derives", () => {
    // The path the refusal above leaves open, run as the operator runs it:
    // `--config`, whose roots are every configured tree under its own label.
    const dbPath = join(dir, "cfg.db");
    const store = openStore("cfg.db");
    backfill(store, [{ dir: root, host: "macpro" }]);
    const seeded = countTargets(store);
    // A row of a host this config does not cover, to prove the delete is still
    // scoped rather than a truncate.
    store.upsertPipelineEvent({
      host: "other-box",
      sessionId: "s_other",
      uuid: "other-1",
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

    const cfgPath = join(dir, "cfg.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ db: dbPath, localRoot: root, localHost: "macpro" }),
    );
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        join(import.meta.dir, "..", "scripts", "backfill-pipeline.ts"),
        "--config",
        cfgPath,
        "--force",
        "--rebuild",
        "--port",
        String(closedPort()),
      ],
    });
    const out = proc.stdout.toString();
    expect(proc.exitCode).toBe(0);
    expect(out).toMatch(new RegExp(`--rebuild: deleted ${seeded.events} pipeline events`));
    // The cursor claim is still made — this scratch database simply has no
    // cursor rows to compare, which is its own line.
    expect(out).toMatch(/^Cursors: /m);

    const after = openStore("cfg.db");
    // Everything back, at the current markers version, plus the untouched row of
    // the host this walk never covered.
    expect(countTargets(after)).toEqual({ events: seeded.events + 1, runs: seeded.runs });
    expect(
      after.db
        .query("SELECT COUNT(*) AS n FROM pipeline_event WHERE host = 'other-box'")
        .get(),
    ).toEqual({ n: 1 });
    after.close();
  });

  test("clearing with no hosts at all is refused, not an unscoped DELETE", () => {
    // `WHERE host IN ()` is a syntax error at best and a whole-table delete at
    // worst. No caller can produce an empty list today; the guard exists because
    // the next refactor is what would.
    const store = openStore("t.db");
    backfill(store, roots());
    const seeded = countTargets(store);
    expect(() => clearPipelineMarkers(store, [])).toThrow(/unscoped/);
    expect(countTargets(store)).toEqual(seeded);
    store.close();
  });

  test("a file that cannot be READ is counted, not silently zero", () => {
    // A chmod-000 tree walked green: "Backfilled 0 pipeline events … Cursors …
    // as required", exit 0. Unreadable is now a distinct outcome from "read and
    // yielded nothing", which is what lets the CLI warn (and, past a tenth of
    // the corpus, fail).
    const walked = collectFiles(roots(), { includeSubagents: true });
    const missing = { ...walked[0]!, file: join(dir, "gone.jsonl") };
    expect(markersFromFile(missing)).toEqual({ events: [], runs: [], unreadable: true });

    const store = openStore("t.db");
    expect(backfill(store, roots()).filesUnreadable).toBe(0);
    store.close();
  });

});

describe("known repositories reach the backfill's extractor as the scanner's (markers v19 fix round 2)", () => {
  const dot = "/Users/rune/dotfiles";
  const sub = `${dot}/nvim`;
  /** A remote tree with one session in `~/dotfiles/nvim` that merges from `~/dotfiles`. */
  function writeTree(): RootConfig {
    const tree = join(dir, "tree");
    const proj = join(tree, "-Users-rune-dotfiles-nvim");
    mkdirSync(proj, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      uuid: "known-merge",
      timestamp: "2026-10-01T13:00:00.000Z",
      sessionId: "known-s",
      cwd: sub,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_km", name: "Bash", input: { command: `cd ${dot} && gh pr merge 5 --squash` } }],
      },
    });
    writeFileSync(join(proj, "known-s.jsonl"), line + "\n");
    return { dir: tree, host: "macpro", remote: true };
  }
  const mergeRepo = (store: SqliteStore) =>
    (store.db.query("SELECT repo FROM pipeline_event WHERE kind = 'merge-cmd'").get() as { repo: string }).repo;
  const confirmDot = (store: SqliteStore) =>
    store.upsertMergeConfirm({ project: dot, prNumber: 1, sha: "abc", subject: "x (#1)", confirmedAt: "2026-10-01T00:00:00Z" });

  test("a confirmation key and a configured checkout are known to both walks", () => {
    const tree = writeTree();
    const live = openStore("live.db");
    confirmDot(live);
    makeScanner(live).scan([tree]);
    const back = openStore("back.db");
    confirmDot(back);
    backfill(back, [tree]);
    expect([mergeRepo(live), mergeRepo(back)]).toEqual([dot, dot]);
    // A configured checkout, with no confirmation.
    const cfg = openStore("cfg.db");
    backfill(cfg, [{ ...tree, knownRepos: new Set([dot]) }]);
    expect(mergeRepo(cfg)).toBe(dot);
    // Nothing known: the depth rule reads `~/dotfiles` as a container.
    const none = openStore("none.db");
    backfill(none, [tree]);
    expect(mergeRepo(none)).toBe(sub);
    for (const s of [live, back, cfg, none]) s.close();
  });
});
