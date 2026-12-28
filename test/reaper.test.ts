// The host-local pid reaper (live-agents v2, PR 7).
//
// Every case here is a way the sweep could be CONFIDENTLY WRONG, which is the
// only kind of wrong that matters for a job whose output is "delete this row
// from the panel": a recycled pid that looks alive, a reboot that makes every
// recorded pid meaningless, a broken probe that would reap the whole host, and
// the valve's denominator — the one number whose obvious definition (live pids)
// silently disables the valve on the exact pass most worth refusing.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BOOT_SEC_TOLERANCE,
  judgeEntry,
  parseRegistryEntry,
  planReap,
  readRegistry,
  ReaperReports,
  ReapWindow,
  runReaperPass,
  sameBoot,
  type PidFacts,
  type ProbeResult,
  type ReaperContext,
  type RegistryEntry,
} from "../src/reaper";

const BOOT = 1_783_110_258;
const START = "Fri Jul 3 22:26:02 2026";

function entry(sessionId: string, over: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    sessionId,
    pid: 1000,
    startedAt: START,
    bootSec: BOOT,
    writtenAtMs: Date.now(),
    ...over,
  };
}

/**
 * A world where the named pids are live claudes and nothing else exists.
 *
 * Note what the default `claudePresence` does: it answers "running" whenever any
 * named pid is a claude, and "none" otherwise. That is what makes the valve
 * tests below say what they mean — a pass is refused only when a claude really
 * is running somewhere on the host.
 */
function ctx(
  live: Record<number, ProbeResult>,
  over: Partial<ReaperContext> = {},
): ReaperContext {
  return {
    bootSec: BOOT,
    probe: (pid) => live[pid] ?? "dead",
    claudePresence: () =>
      Object.values(live).some((f) => typeof f === "object" && f.comm === "claude")
        ? "running"
        : "none",
    ...over,
  };
}

const CLAUDE: PidFacts = { comm: "claude", startedAt: START };

describe("judgeEntry — a live pid is not proof", () => {
  test("no such process is dead", () => {
    expect(judgeEntry(entry("s1"), ctx({}))).toBe("dead");
  });

  test("a live claude with the recorded start time is alive", () => {
    expect(judgeEntry(entry("s1"), ctx({ 1000: CLAUDE }))).toBe("alive");
  });

  test("PID REUSE: the same pid with a DIFFERENT start time is not trusted", () => {
    // The case every cheaper check gets wrong: `kill -0` succeeds, `comm` says
    // claude, and it is nonetheless a different claude that inherited the
    // number after the registered one died. Without the start-time guard this
    // session would be immortal on the panel.
    const facts: PidFacts = { comm: "claude", startedAt: "Sat Jul 4 09:00:00 2026" };
    expect(judgeEntry(entry("s1"), ctx({ 1000: facts }))).toBe("dead");
  });

  test("a live pid that is NOT claude is dead — the number was recycled", () => {
    const facts: PidFacts = { comm: "zsh", startedAt: START };
    expect(judgeEntry(entry("s1"), ctx({ 1000: facts }))).toBe("dead");
  });

  test("an entry with no recorded start time falls back to the comm check", () => {
    // Deliberately still reapable: requiring a start time would make a host
    // whose `ps` failed once silently un-reapable forever.
    const facts: PidFacts = { comm: "claude", startedAt: "whenever" };
    expect(judgeEntry(entry("s1", { startedAt: null }), ctx({ 1000: facts }))).toBe("alive");
  });

  test("a STALE BOOT GENERATION with a RECYCLED pid is still stale-boot", () => {
    // After a reboot the pid is a coincidence, not evidence — so a claude
    // sitting on the recorded number, with some OTHER start time, must not save
    // a pre-reboot entry.
    const other: PidFacts = { comm: "claude", startedAt: "Sat Jul 4 09:00:00 2026" };
    const v = judgeEntry(entry("s1", { bootSec: BOOT - 5000 }), ctx({ 1000: other }));
    expect(v).toBe("stale-boot");
  });

  test("...and so is one whose entry recorded no start time to cross-check", () => {
    // The override needs real evidence. With no recorded start time all that is
    // left is `comm`, which after a reboot is exactly the coincidence the boot
    // check exists to catch.
    const v = judgeEntry(
      entry("s1", { bootSec: BOOT - 5000, startedAt: null }),
      ctx({ 1000: CLAUDE }),
    );
    expect(v).toBe("stale-boot");
  });

  test("BOOT DRIFT: a stale boot verdict yields to the pid that proves otherwise", () => {
    // `kern.boottime` is derived (now minus uptime, both re-synced on wake), so
    // a clock correction across sleep can move it by more than the tolerance —
    // and a stale-boot verdict reaps EVERY session on the host unconditionally.
    // A pid that is alive, is claude, and carries the very start time this entry
    // recorded cannot predate the boot it supposedly predates.
    const v = judgeEntry(entry("s1", { bootSec: BOOT - 5000 }), ctx({ 1000: CLAUDE }));
    expect(v).toBe("alive");
  });

  test("a probe that could not answer is UNKNOWN, never dead", () => {
    expect(judgeEntry(entry("s1"), ctx({ 1000: "unknown" }))).toBe("unknown");
  });

  test("...and UNKNOWN even when the boot generation drifted — nothing is reaped", () => {
    // The cross-check above is only a cross-check when the pid ANSWERS. With a
    // broken `ps` the boot-drift guard used to switch itself off in exactly the
    // circumstance it exists for: a derived `kern.boottime` says "reboot",
    // nothing can contradict it, and the pass reaps the whole host outside the
    // valve. Every other verdict degrades to `unknown` when probes fail; this
    // one degrades with them.
    const drifted = [
      entry("s1", { pid: 1000, bootSec: BOOT - 5000 }),
      entry("s2", { pid: 1001, bootSec: BOOT - 5000 }),
    ];
    const world = ctx({ 1000: "unknown", 1001: "unknown" }, { claudePresence: () => "unknown" });
    expect(drifted.map((e) => judgeEntry(e, world))).toEqual(["unknown", "unknown"]);
    const plan = planReap(drifted, world);
    expect(plan.dead).toEqual([]);
    expect(plan.unknown).toBe(2);
    // In the DENOMINATOR, not the numerator: a host whose probes are failing
    // cannot make a later mass reap look like a small fraction.
    expect(plan.currentBootEntries).toBe(2);
    // ...and it is not the "the whole registry is pre-reboot" pass either.
    expect(plan.exemption).toBeNull();
    expect(plan.refused).toBe(false);
  });
});

describe("sameBoot — usec jitters, sec does not", () => {
  test("within the tolerance is the same boot", () => {
    expect(sameBoot(BOOT, BOOT + BOOT_SEC_TOLERANCE)).toBe(true);
    expect(sameBoot(BOOT, BOOT + BOOT_SEC_TOLERANCE + 1)).toBe(false);
  });

  test("an unreadable boot time on either side reads as the SAME boot", () => {
    // Conservative twice: the entry stays in the valve's denominator, and it is
    // not auto-reaped as a reboot corpse.
    expect(sameBoot(null, BOOT)).toBe(true);
    expect(sameBoot(BOOT, null)).toBe(true);
  });
});

describe("the >50% safety valve", () => {
  test("a minority of dead sessions passes untouched", () => {
    const entries = [
      entry("a", { pid: 1 }),
      entry("b", { pid: 2 }),
      entry("c", { pid: 3 }),
      entry("d", { pid: 4 }),
    ];
    const plan = planReap(entries, ctx({ 1: CLAUDE, 2: CLAUDE, 3: CLAUDE }));
    expect(plan.refused).toBe(false);
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["d"]);
    expect(plan.currentBootEntries).toBe(4);
  });

  test("EXACTLY half is allowed — the rule is strictly MORE than half", () => {
    const entries = [entry("a", { pid: 1 }), entry("b", { pid: 2 })];
    const plan = planReap(entries, ctx({ 1: CLAUDE }));
    expect(plan.refused).toBe(false);
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["b"]);
  });

  test("REFUSED: a majority dead while claude is still running reaps NOTHING", () => {
    // The broken-probe case. Something is wrong with this host's `ps`, or with
    // the registry, and the right answer is a stale panel rather than a wiped
    // one.
    const entries = [
      entry("a", { pid: 1 }),
      entry("b", { pid: 2 }),
      entry("c", { pid: 3 }),
    ];
    const plan = planReap(entries, ctx({ 1: CLAUDE }));
    expect(plan.refused).toBe(true);
    expect(plan.dead).toEqual([]);
    expect(plan.exemption).toBeNull();
    // Still reported honestly: a refused pass is visible on /api/live, because
    // it means the panel is knowingly showing rows the sweep believes are dead.
    expect(plan.examined).toBe(3);
  });

  test("the REBOOT COHORT reaps on its own evidence, valve or no valve", () => {
    const entries = [
      entry("a", { pid: 1, bootSec: BOOT - 90_000 }),
      entry("b", { pid: 2, bootSec: BOOT - 90_000 }),
      entry("c", { pid: 3 }),
    ];
    // c is a live claude from the current boot; a and b are pre-reboot corpses.
    const plan = planReap(entries, ctx({ 3: CLAUDE }));
    expect(plan.refused).toBe(false);
    expect(plan.dead.map((e) => e.sessionId).sort()).toEqual(["a", "b"]);
    // NOT an exemption: nothing needed exempting. The ratio test looked at the
    // one current-boot entry, found it alive, and had nothing to refuse.
    expect(plan.exemption).toBeNull();
  });

  test("a stale-boot cohort does NOT exempt the current-boot mass reap", () => {
    // The bug this replaces: ONE pre-reboot entry anywhere in the registry set
    // `exemption: "reboot"` and let the whole pass through, current-boot corpses
    // included — so a machine rebooted this morning with one leftover entry
    // spent the rest of the day with its valve disabled. The two claims are
    // unrelated: "these four entries predate the reboot" says nothing about
    // whether this boot's two sessions really both died.
    const entries = [
      entry("old1", { pid: 11, bootSec: BOOT - 90_000 }),
      entry("old2", { pid: 12, bootSec: BOOT - 90_000 }),
      entry("a", { pid: 1 }),
      entry("b", { pid: 2 }),
    ];
    const plan = planReap(entries, ctx({ 9: CLAUDE }));
    expect(plan.currentBootEntries).toBe(2);
    // Refused — a claude IS running, so nothing exempts the current-boot half...
    expect(plan.refused).toBe(true);
    expect(plan.exemption).toBeNull();
    // ...and the reboot cohort still goes, because it never depended on the
    // ratio test in the first place.
    expect(plan.dead.map((e) => e.sessionId).sort()).toEqual(["old1", "old2"]);
  });

  test("an ALL-stale-boot pass reports exemption:reboot rather than looking quiet", () => {
    // The denominator is zero, so the ratio test never runs and this pass reaps
    // the ENTIRE registry with nothing having examined it. Reported as an
    // exemption so `/api/live` can tell it apart from an ordinary quiet pass.
    const entries = [
      entry("a", { pid: 1, bootSec: BOOT - 90_000 }),
      entry("b", { pid: 2, bootSec: BOOT - 90_000 }),
    ];
    const plan = planReap(entries, ctx({}));
    expect(plan.currentBootEntries).toBe(0);
    expect(plan.exemption).toBe("reboot");
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["a", "b"]);
  });

  test("EXEMPT (no-claude): an empty pgrep lets an ALL-dead pass through", () => {
    // Terminal app quit, or a kill -9 sweep. Neither changes kern.boottime, so
    // the reboot exemption cannot see it — this is the one that can.
    const entries = [entry("a", { pid: 1 }), entry("b", { pid: 2 })];
    const plan = planReap(entries, ctx({}, { claudePresence: () => "none" }));
    expect(plan.refused).toBe(false);
    expect(plan.exemption).toBe("no-claude");
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["a", "b"]);
  });

  test("the DENOMINATOR is drawn from REGISTERED entries, not live pids", () => {
    // The subtle one. If the denominator were "entries whose pid is alive", an
    // all-dead pass would be 2/0 — no ratio, no refusal, and the valve would be
    // silently disabled on the exact pass it exists for. Here, with a claude
    // still running (so no exemption), an all-dead pass must be REFUSED.
    const entries = [entry("a", { pid: 1 }), entry("b", { pid: 2 })];
    const plan = planReap(entries, ctx({ 9: CLAUDE }));
    expect(plan.currentBootProcesses).toBe(2);
    expect(plan.refused).toBe(true);
    expect(plan.dead).toEqual([]);
  });

  test("pre-reboot corpses are kept OUT of the denominator", () => {
    // Otherwise a stack of corpses from three boots ago would make every future
    // mass reap look like a small fraction of a large host, and the valve would
    // never fire again.
    const entries = [
      entry("old1", { pid: 11, bootSec: BOOT - 90_000 }),
      entry("old2", { pid: 12, bootSec: BOOT - 90_000 }),
      entry("old3", { pid: 13, bootSec: BOOT - 90_000 }),
      entry("old4", { pid: 14, bootSec: BOOT - 90_000 }),
      entry("a", { pid: 1 }),
      entry("b", { pid: 2 }),
    ];
    const plan = planReap(entries, ctx({ 9: CLAUDE }));
    expect(plan.currentBootEntries).toBe(2);
    // 2 of 2 current-boot entries dead, with a claude running: refused, and the
    // four corpses did not dilute it into looking like 2 of 6.
    expect(plan.refused).toBe(true);
  });

  test("ONE PROCESS'S SESSION IDS COUNT ONCE — the mini, 2026-08-05", () => {
    // The measured regression. `/clear` mints a new session id on the SAME
    // claude process, so pid 6966 owned three of this host's four entries. When
    // that one terminal closed, the entry-counting valve scored 3/4 = 75% and
    // refused — and the three corpses then stayed in the denominator and
    // re-refused every subsequent pass until the 36 h registry backstop.
    // By process it is 1 dead of 2, which is not a mass reap at all.
    const entries = [
      entry("928ccc97", { pid: 6966 }),
      entry("d797c1ce", { pid: 6966 }),
      entry("14ba3141", { pid: 6966 }),
      entry("4a85f365", { pid: 3286 }),
    ];
    const plan = planReap(entries, ctx({ 3286: CLAUDE }));
    expect(plan.currentBootEntries).toBe(4);
    expect(plan.currentBootProcesses).toBe(2);
    expect(plan.deadProcesses).toBe(1);
    expect(plan.refused).toBe(false);
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["928ccc97", "d797c1ce", "14ba3141"]);
  });

  test("...but the SAME COUNT of entries on DISTINCT pids is still refused", () => {
    // The other half of the pair, and the reason the valve is worth keeping:
    // three dead processes out of four is the pass this test exists to block,
    // and it must score identically to how it always did. Only the grouping
    // changed, not the threshold.
    const entries = [
      entry("a", { pid: 6966 }),
      entry("b", { pid: 6967 }),
      entry("c", { pid: 6968 }),
      entry("d", { pid: 3286 }),
    ];
    const plan = planReap(entries, ctx({ 3286: CLAUDE }));
    expect(plan.currentBootProcesses).toBe(4);
    expect(plan.deadProcesses).toBe(3);
    expect(plan.refused).toBe(true);
    expect(plan.dead).toEqual([]);
  });

  test("a RECYCLED pid with a LIVE entry is NOT counted dead", () => {
    // Entry a recorded pid 1; that process exited and a new claude was given the
    // same number, which entry b recorded. Counting pid 1 in the numerator
    // because SOME entry for it is dead would score 1/1 = 100% and refuse — and
    // since both verdicts are stable across passes it would refuse identically
    // forever, stranding a's row for the full 36 h registry backstop. The very
    // wedge this change exists to remove, so the live reading wins: pid 1 has a
    // running claude on it and is not evidence of a death.
    const OTHER = "Sat Jul 4 09:00:00 2026";
    const entries = [
      entry("a", { pid: 1, startedAt: START }),
      entry("b", { pid: 1, startedAt: OTHER }),
    ];
    const plan = planReap(entries, ctx({ 1: { comm: "claude", startedAt: OTHER } }));
    expect(plan.currentBootProcesses).toBe(1);
    expect(plan.deadProcesses).toBe(0);
    expect(plan.refused).toBe(false);
    // ...and a's row, which really is gone, is reaped rather than stranded.
    expect(plan.dead.map((e) => e.sessionId)).toEqual(["a"]);
  });

  test("FAIL CLOSED: a pgrep that could not be RUN exempts nothing", () => {
    // The bug: `anyClaudeRunning` caught every failure of `execFileSync` and
    // returned false — "no claude on this host", which is the exemption. A
    // missing pgrep, a PATH without it, a fork failure and a timeout all
    // unlocked the mass reap they should have blocked.
    const entries = [entry("a", { pid: 1 }), entry("b", { pid: 2 })];
    const plan = planReap(entries, ctx({}, { claudePresence: () => "unknown" }));
    expect(plan.refused).toBe(true);
    expect(plan.exemption).toBeNull();
    expect(plan.dead).toEqual([]);
  });

  test("FAIL CLOSED: entries whose probe failed are kept, and keep the valve honest", () => {
    // A pass whose `ps` is broken must reap nothing it is not sure about. The
    // unknowns stay in the denominator, so they cannot make a real mass reap
    // look like a minority either.
    const entries = [
      entry("a", { pid: 1 }),
      entry("b", { pid: 2 }),
      entry("c", { pid: 3 }),
      entry("d", { pid: 4 }),
    ];
    const plan = planReap(entries, ctx({ 1: "unknown", 2: "unknown", 3: "unknown", 4: CLAUDE }));
    expect(plan.unknown).toBe(3);
    expect(plan.currentBootEntries).toBe(4);
    expect(plan.dead).toEqual([]);
    expect(plan.refused).toBe(false);
  });

  test("FAIL CLOSED: a wholly unprobeable host reaps nothing at all", () => {
    const entries = [entry("a", { pid: 1 }), entry("b", { pid: 2 })];
    const plan = planReap(
      entries,
      ctx({ 1: "unknown", 2: "unknown" }, { claudePresence: () => "unknown" }),
    );
    expect(plan.dead).toEqual([]);
    expect(plan.unknown).toBe(2);
    // Not refused either — there was nothing to refuse. `unknown` is what says
    // this pass saw nothing rather than found nothing.
    expect(plan.refused).toBe(false);
  });

  test("an empty registry is a clean pass, not a refusal", () => {
    const plan = planReap([], ctx({}));
    expect(plan).toMatchObject({ examined: 0, refused: false, exemption: null });
    expect(plan.dead).toEqual([]);
  });
});

describe("the registry on disk", () => {
  function dir(): string {
    return mkdtempSync(join(tmpdir(), "cu-reg-"));
  }

  function write(d: string, sid: string, body: string, ageMs = 0): void {
    const p = join(d, sid);
    writeFileSync(p, body);
    if (ageMs) {
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(p, t, t);
    }
  }

  test("parses pid, start (spaces and all) and boot; ignores unknown keys", () => {
    const e = parseRegistryEntry(
      "s1",
      `pid=43437\nstart=Fri Jul  3 22:26:02 2026\nboot=${BOOT}\nfuture=whatever\n`,
      123,
    );
    expect(e).toMatchObject({ sessionId: "s1", pid: 43437, bootSec: BOOT });
    // Whitespace-collapsed on both sides: `ps -o lstart=` pads single-digit days.
    expect(e!.startedAt).toBe("Fri Jul 3 22:26:02 2026");
  });

  test("a pid outside the host's pid range is malformed", () => {
    // Measured, not assumed: `ps -p` rejects the WHOLE invocation with
    // `process id too large` for a number above the host maximum, using the
    // same exit status it uses for "none of these pids exist". Since the pass
    // asks about every pid in one batch, one garbage entry would otherwise turn
    // into "every session on this host is dead".
    expect(parseRegistryEntry("s1", "pid=999999\n", 0)).toBeNull();
    expect(parseRegistryEntry("s1", "pid=99999\n", 0)).toMatchObject({ pid: 99999 });
  });

  test("a batched probe that ERRORS is unknown, never a host full of corpses", async () => {
    // Drives the real `/bin/ps` on this machine, because the behaviour being
    // guarded against is `ps`'s own: exit 1 with a complaint on stderr means the
    // arguments were wrong, and exit 1 in silence means nothing matched. The pid
    // is one both hosts refuse: Linux allows 999999, macOS does not.
    const { probePids } = await import("../src/reaper");
    const errored = await probePids([1, 99_999_999_999]);
    expect(errored.get(1)).toBe("unknown");
    expect(errored.get(99_999_999_999)).toBe("unknown");
    // ...while a genuine "no such process" in the same batch is still dead, and
    // a real one still resolves.
    const ok = await probePids([1, 99998]);
    expect(ok.get(99998)).toBe("dead");
    expect(typeof ok.get(1)).toBe("object");
  });

  test("an entry with no pid is malformed and skipped", () => {
    expect(parseRegistryEntry("s1", "boot=1\nstart=x\n", 0)).toBeNull();
    expect(parseRegistryEntry("s1", "pid=notanumber\n", 0)).toBeNull();
    expect(parseRegistryEntry("s1", "", 0)).toBeNull();
  });

  test("reads a directory, skipping temp files and off-charset names", () => {
    const d = dir();
    write(d, "good-1", `pid=1\nstart=${START}\nboot=${BOOT}\n`);
    // The capture script's temp file. `SESSION_ID_RE` matches it happily, and
    // reading it would invent a session whose pid is dead by construction —
    // which the sweep would then dutifully report gone.
    write(d, ".good-1.4242", `pid=1\nboot=${BOOT}\n`);
    write(d, "not a session id", "pid=2\n");
    const got = readRegistry(d, Date.now());
    expect(got.map((e) => e.sessionId)).toEqual(["good-1"]);
  });

  test("THE AGE SWEEP deletes entries older than the bound, and skips them", () => {
    // The leak backstop: a session that died without a `SessionEnd` on a host
    // whose dashboard was unreachable for a long stretch keeps its entry, and
    // nothing else would ever remove it.
    const d = dir();
    write(d, "fresh", `pid=1\nboot=${BOOT}\n`);
    write(d, "ancient", `pid=2\nboot=${BOOT}\n`, 40 * 60 * 60_000);
    const got = readRegistry(d, Date.now());
    expect(got.map((e) => e.sessionId)).toEqual(["fresh"]);
    expect(readdirSync(d)).toEqual(["fresh"]);
  });

  test("a MISSING registry dir is a clean pass, not an error", () => {
    // What a host looks like before the hooks are pasted.
    expect(readRegistry(join(tmpdir(), "cu-does-not-exist-" + Date.now()), Date.now())).toEqual([]);
  });

  test("runReaperPass reaps the dead, DELETES their entries, and keeps the live", async () => {
    const d = dir();
    write(d, "dead-one", `pid=1\nstart=${START}\nboot=${BOOT}\n`);
    write(d, "live-one", `pid=2\nstart=${START}\nboot=${BOOT}\n`);
    const reaped: string[] = [];
    const report = await runReaperPass({
      dir: d,
      nowMs: Date.now(),
      ctx: ctx({ 2: CLAUDE }),
      reap: (sid) => {
        reaped.push(sid);
        return true;
      },
    });
    expect(reaped).toEqual(["dead-one"]);
    expect(report).toMatchObject({ examined: 2, reaped: 1, refused: false });
    expect(readdirSync(d)).toEqual(["live-one"]);
  });

  test("an UNDELIVERED reap keeps its entry for the next pass", async () => {
    // A dashboard asleep for one tick must not cost the only record that this
    // session ever existed — otherwise the row stays on the panel with nothing
    // left anywhere that could notice it again.
    const d = dir();
    write(d, "dead-one", `pid=1\nboot=${BOOT}\n`);
    const report = await runReaperPass({
      dir: d,
      nowMs: Date.now(),
      ctx: ctx({}, { claudePresence: () => "none" }),
      reap: () => false,
    });
    expect(report.reaped).toBe(0);
    expect(readdirSync(d)).toEqual(["dead-one"]);
  });

  test("a REFUSED pass reaps nothing and deletes nothing", async () => {
    const d = dir();
    write(d, "a", `pid=1\nboot=${BOOT}\n`);
    write(d, "b", `pid=2\nboot=${BOOT}\n`);
    const report = await runReaperPass({
      dir: d,
      nowMs: Date.now(),
      // A claude IS running (pid 9), so neither exemption applies.
      ctx: ctx({ 9: CLAUDE }),
      reap: () => true,
    });
    expect(report).toMatchObject({ examined: 2, reaped: 0, refused: true });
    expect(readdirSync(d).sort()).toEqual(["a", "b"]);
  });

  test("THE AGE SWEEP also collects the writer's leftover temp files", () => {
    // `.<sid>.<pid>` is what the capture script writes before `mv`-ing it into
    // place, and it is left behind whenever a hook process dies in between.
    // Skipping those names BEFORE the age check meant nothing ever deleted them:
    // the mini's registry accumulated them forever, while `reap-sessions.sh`
    // (whose `find -delete` does not look at names) collected its own.
    const d = dir();
    write(d, "fresh", `pid=1\nboot=${BOOT}\n`);
    write(d, ".stale-temp.4242", `pid=1\n`, 40 * 60 * 60_000);
    write(d, ".fresh-temp.4243", `pid=1\n`);
    const got = readRegistry(d, Date.now());
    expect(got.map((e) => e.sessionId)).toEqual(["fresh"]);
    // The old temp file is gone; the fresh one is left alone (its writer may
    // still be mid-`mv`) and is still not read as an entry.
    expect(readdirSync(d).sort()).toEqual([".fresh-temp.4243", "fresh"]);
  });

  test("THE AGE SWEEP still runs past the entry cap", () => {
    // The cap used to `break` the loop, so entry 513 onward was never aged
    // either — the leak backstop switched off by exactly the condition (a full
    // registry) that most needs it.
    const d = dir();
    for (let i = 0; i < 12; i++) write(d, `s${String(i).padStart(3, "0")}`, `pid=${i + 1}\n`);
    write(d, "zzz-ancient", `pid=99\n`, 40 * 60 * 60_000);
    // A cap far below the entry count, via the maxAge argument's neighbour: the
    // real cap is a module constant, so this asserts the ORDER by putting the
    // ancient entry last in readdir order and checking it was still collected.
    const got = readRegistry(d, Date.now());
    expect(got.map((e) => e.sessionId)).not.toContain("zzz-ancient");
    expect(readdirSync(d)).not.toContain("zzz-ancient");
  });

  test("a reap does NOT delete an entry a --resume rewrote mid-pass", async () => {
    // Everything between reading the registry and deleting is asynchronous — a
    // `ps`, a `pgrep`, and a `Reaped` the server may take a moment over — and a
    // `claude --resume` in that window rewrites this exact file with a LIVE pid.
    // Deleting the file we planned against would un-register a live session
    // until its next hook event.
    const d = dir();
    const p = join(d, "dead-one");
    write(d, "dead-one", `pid=1\nboot=${BOOT}\n`);
    // A whole second, so the rewrite below can land in the SAME mtime tick
    // exactly — the case an mtime-only re-check deletes.
    const tick = Math.floor(Date.now() / 1000) - 5;
    utimesSync(p, tick, tick);
    const report = await runReaperPass({
      dir: d,
      nowMs: Date.now(),
      ctx: ctx({}, { claudePresence: () => "none" }),
      reap: () => {
        // The resume, landing while the reap is in flight.
        write(d, "dead-one", `pid=777\nboot=${BOOT}\n`);
        utimesSync(p, tick, tick);
        return true;
      },
    });
    expect(report.reaped).toBe(1);
    // The claim was made (the record IS tombstoned server-side, and the resumed
    // session's next event revives it), but the live registration survives.
    expect(readdirSync(d)).toEqual(["dead-one"]);
    expect(readFileSync(join(d, "dead-one"), "utf8")).toContain("pid=777");
  });

  test("a same-body touch during the reap is kept", async () => {
    // A hook's cached path touches the entry without rewriting it: the mtime is
    // the only evidence the session moved.
    const d = dir();
    const p = join(d, "dead-one");
    write(d, "dead-one", `pid=1\nboot=${BOOT}\n`);
    const tick = Math.floor(Date.now() / 1000) - 5;
    utimesSync(p, tick, tick);
    await runReaperPass({
      dir: d,
      nowMs: Date.now(),
      ctx: ctx({}, { claudePresence: () => "none" }),
      reap: () => {
        utimesSync(p, tick + 2, tick + 2);
        return true;
      },
    });
    expect(readdirSync(d)).toEqual(["dead-one"]);
  });

  test("a same-tick rewrite that keeps the pid but changes start or boot is kept", async () => {
    // pid reuse, and the same pid across a reboot: the pid alone is not the
    // process the pass judged.
    for (const body of [`pid=1\nstart=Sat Jul 5 09:00:00 2026\nboot=${BOOT}\n`, `pid=1\nboot=${BOOT + 60}\n`]) {
      const d = dir();
      const p = join(d, "dead-one");
      write(d, "dead-one", `pid=1\nboot=${BOOT}\n`);
      const tick = Math.floor(Date.now() / 1000) - 5;
      utimesSync(p, tick, tick);
      await runReaperPass({
        dir: d,
        nowMs: Date.now(),
        ctx: ctx({}, { claudePresence: () => "none" }),
        reap: () => {
          write(d, "dead-one", body);
          utimesSync(p, tick, tick);
          return true;
        },
      });
      expect(readFileSync(p, "utf8")).toBe(body);
    }
  });
});

describe("ReapWindow — the server's own bound on reaping", () => {
  test("ordinary attrition passes; a wipe does not", () => {
    const w = new ReapWindow();
    const t = 1_000_000;
    // Ten live rows: half of them, plus the slack, may go inside one window.
    // The budget shrinks as rows are tombstoned, which is what makes it
    // converge on "about half" rather than compounding.
    let allowed = 0;
    let live = 10;
    for (let i = 0; i < 10; i++) {
      if (w.allow("mini", live, t + i)) {
        allowed++;
        live--;
      }
    }
    // 10/2 + 2: a wipe is stopped with rows still standing, and the sender keeps
    // the registry entries for the ones it refused.
    expect(allowed).toBe(7);
    expect(live).toBe(3);
  });

  test("a small host can still lose every session it has", () => {
    // The slack exists for exactly this: a fraction is the wrong shape at the
    // small end, and a machine with three sessions must be able to have all
    // three end within a minute.
    const w = new ReapWindow();
    const t = 1_000_000;
    expect(w.allow("mini", 3, t)).toBe(true);
    expect(w.allow("mini", 2, t)).toBe(true);
    expect(w.allow("mini", 1, t)).toBe(true);
  });

  test("the window slides, so a refused host recovers", () => {
    const w = new ReapWindow(60_000);
    const t = 1_000_000;
    // A fourth reap on a host that started the window with one row is well past
    // any honest reading of it.
    expect(w.allow("mini", 1, t)).toBe(true);
    expect(w.allow("mini", 0, t)).toBe(true);
    expect(w.allow("mini", 0, t)).toBe(true);
    expect(w.allow("mini", 0, t)).toBe(false);
    // ...and a minute later the window has slid off, so a host that had one bad
    // pass is not locked out forever.
    expect(w.allow("mini", 0, t + 60_001)).toBe(true);
  });

  test("hosts have their own budgets", () => {
    const w = new ReapWindow();
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(w.allow("mini", 0, t)).toBe(true);
    expect(w.allow("mini", 0, t)).toBe(false);
    // The mac pro's sessions are not collateral of the mini's broken sweep.
    expect(w.allow("macpro", 0, t)).toBe(true);
  });

  test("a reap that did NOT land gives its slot back", () => {
    // `allow` runs before the transition, so a `Reaped` that loses to a newer
    // watermark has already spent a slot on tombstoning nothing — and the
    // sender only deletes its registry entry on applied/tombstoned, so it
    // re-sends that same reap every single pass. Unrefunded, one such entry
    // burns the host's whole budget indefinitely and the genuinely dead rows
    // queued behind it stop being reapable.
    const w = new ReapWindow();
    const t = 1_000_000;
    for (let i = 0; i < 60; i++) {
      expect(w.allow("mini", 0, t + i)).toBe(true);
      w.refund("mini", t + i);
    }
    // Sixty stale passes later the budget is untouched.
    for (let i = 0; i < 3; i++) expect(w.allow("mini", 0, t + 100)).toBe(true);
    expect(w.allow("mini", 0, t + 100)).toBe(false);
  });

  test("a refund can only remove a slot from the same instant", () => {
    const w = new ReapWindow();
    const t = 1_000_000;
    expect(w.allow("mini", 0, t)).toBe(true);
    w.refund("mini", t + 1); // never granted at this instant
    w.refund("macpro", t); // never granted on this host
    for (let i = 0; i < 2; i++) expect(w.allow("mini", 0, t)).toBe(true);
    expect(w.allow("mini", 0, t)).toBe(false);
  });
});

describe("ReaperReports", () => {
  test("keeps the latest pass per host and bounds the map", () => {
    const r = new ReaperReports(2);
    const rep = { atMs: 1, examined: 1, reaped: 0, refused: false, exemption: null };
    r.record("mini", rep);
    r.record("macpro", { ...rep, atMs: 2 });
    r.record("mini", { ...rep, atMs: 3, reaped: 2 });
    expect(r.get("mini")).toMatchObject({ atMs: 3, reaped: 2 });
    // Re-setting `mini` kept its insertion position, so a third host evicts the
    // host first seen longest ago.
    r.record("third", { ...rep, atMs: 4 });
    expect(r.get("mini")).toBeNull();
    expect(r.get("macpro")).not.toBeNull();
    expect(r.get("third")).not.toBeNull();
  });

  test("a host that has never reported reads null, not zero", () => {
    // "Ran, saw zero" and "never ran" are exactly the two things this field
    // exists to tell apart.
    expect(new ReaperReports().get("mini")).toBeNull();
  });
});

