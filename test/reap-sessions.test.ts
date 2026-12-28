// scripts/reap-sessions.sh — THE SHELL REAPER, tested against the real script.
//
// This file exists because of an asymmetry: `src/reaper.ts` is the algorithm the
// DASHBOARD host runs, and it had a test file from the start — while this script
// is what the mac pro actually runs under launchd, is the only reaper on that
// machine, and had none. Every rule below is duplicated between the two
// implementations by necessity (one host has a server process, the other does
// not), and duplication with tests on only one side is how the two drift.
//
// Everything is driven through the real script with a stubbed `PATH`: the script
// calls `ps`, `pgrep`, `sysctl` and `hostname` bare precisely so this seam
// exists. The registry is a scratch dir and the dashboard is a one-shot Bun
// server, so nothing here touches the machine's own state.

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "reap-sessions.sh");

const BOOT_SEC = 1783110258;
const LSTART = "Fri Jul  3 22:26:02 2026";
/** ...as the registry records it: whitespace-collapsed. */
const LSTART_COLLAPSED = "Fri Jul 3 22:26:02 2026";

interface Stubs {
  /** pids the fake `ps` calls live claudes, with the shared start time. */
  alive?: number[];
  /** Exit status the fake `ps` uses instead of reporting anything. */
  psStatus?: number;
  /** Exit status of the fake `pgrep`: 0 = claude running, 1 = none, else broken. */
  pgrepStatus?: number;
  /** A bash line the fake `ps` runs first: something landing mid-judgement. */
  psSideEffect?: string;
}

/**
 * A bin dir the script will find before the real one.
 *
 * The `ps` stub takes the same batched form the script now uses — one call with
 * a comma list — and prints one line per pid it knows about, which is exactly
 * what the real `ps -p` does.
 */
function fakeBin(stubs: Stubs): string {
  const bin = mkdtempSync(join(tmpdir(), "cu-reapbin-"));
  const alive = stubs.alive ?? [];
  const psStatus = stubs.psStatus ?? 0;
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/bash
echo "$*" >>"${bin}/ps.calls"
${stubs.psSideEffect ?? ""}
${psStatus !== 0 ? `exit ${psStatus}` : ""}
for p in ${alive.length ? alive.join(" ") : '""'}; do
  [ -n "$p" ] || continue
  case ",$*," in
    *"$p"*) echo "$p ${LSTART}     claude" ;;
  esac
done
exit 0
`,
  );
  writeFileSync(
    join(bin, "pgrep"),
    `#!/bin/bash\necho "$*" >>"${bin}/pgrep.calls"\nexit ${stubs.pgrepStatus ?? 1}\n`,
  );
  writeFileSync(
    join(bin, "sysctl"),
    `#!/bin/bash\necho "{ sec = ${BOOT_SEC}, usec = 673437 } Fri Jul  3 22:24:18 2026"\n`,
  );
  writeFileSync(join(bin, "hostname"), `#!/bin/bash\necho test-box\n`);
  for (const n of ["ps", "pgrep", "sysctl", "hostname"]) chmodSync(join(bin, n), 0o755);
  return bin;
}

interface Recorded {
  reaped: string[];
  reports: Record<string, unknown>[];
  /** The stub bin dir this pass ran with — its `*.calls` files are assertions. */
  bin: string;
}

/**
 * Run one pass against a scratch dashboard, and report what it POSTed.
 *
 * `eventResponse` is the dashboard's answer to a `Reaped`, which is the whole
 * point of several cases below: every one of them is a 200, and only some of
 * them mean the session was actually tombstoned.
 */
async function pass(
  regDir: string,
  stubs: Stubs = {},
  eventResponse: Record<string, unknown> = {
    ok: true,
    host: "test-box",
    outcome: "accepted",
    transition: "applied",
  },
  extraEnv: Record<string, string> = {},
  /** Runs while the dashboard holds a `Reaped`, before it answers. */
  onReap: (sessionId: string) => void = () => {},
): Promise<Recorded> {
  const bin = fakeBin(stubs);
  const got: Recorded = { reaped: [], reports: [], bin };
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      if (new URL(req.url).pathname === "/api/event") {
        got.reaped.push(String(body.sessionId));
        onReap(String(body.sessionId));
        return Response.json(eventResponse);
      }
      got.reports.push(body);
      return Response.json({ ok: true });
    },
  });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const proc = Bun.spawn({
      cmd: ["/bin/bash", SCRIPT],
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: regDir,
        CLAUDE_USAGE_EVENT_URL: `${base}/api/event`,
        CLAUDE_USAGE_REAPER_URL: `${base}/api/reaper`,
        CLAUDE_USAGE_REGISTRY_DIR: regDir,
        ...extraEnv,
      },
    });
    // The script's own contract: it fails quietly and exits 0, always.
    expect(await proc.exited).toBe(0);
    return got;
  } finally {
    srv.stop(true);
  }
}

function registry(entries: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "cu-shellreg-"));
  for (const [sid, body] of Object.entries(entries)) writeFileSync(join(d, sid), body);
  return d;
}

const entry = (pid: number, over: { start?: string | null; boot?: number } = {}) =>
  [
    `pid=${pid}`,
    `start=${over.start === undefined ? LSTART_COLLAPSED : (over.start ?? "")}`,
    `boot=${over.boot ?? BOOT_SEC}`,
  ].join("\n") + "\n";

describe("reap-sessions.sh judges the registry", () => {
  test("a dead pid is reaped and its entry deleted; a live one is left alone", async () => {
    const d = registry({ "dead-one": entry(1), "live-one": entry(2) });
    const got = await pass(d, { alive: [2] });
    expect(got.reaped).toEqual(["dead-one"]);
    expect(readdirSync(d)).toEqual(["live-one"]);
    expect(got.reports[0]).toMatchObject({ host: "test-box", examined: 2, reaped: 1 });
  });

  test("PID REUSE: a live pid with a different start time is not the same session", async () => {
    // The fake `ps` reports one fixed start time, so an entry recording a
    // different one is the pid-reuse case: same number, different process.
    const d = registry({ "reused": entry(2, { start: "Sat Jul 5 09:00:00 2026" }) });
    const got = await pass(d, { alive: [2], pgrepStatus: 1 });
    expect(got.reaped).toEqual(["reused"]);
  });

  test("an entry rewritten during the POST survives, even with the same identity", async () => {
    const d = registry({ "resumed": entry(1) });
    const path = join(d, "resumed");
    const minuteAgo = new Date(Date.now() - 60_000); // recent enough for the age sweep
    utimesSync(path, minuteAgo, minuteAgo);
    const got = await pass(d, {}, undefined, {}, () => writeFileSync(path, entry(1)));
    expect(got.reaped).toEqual(["resumed"]);
    expect(readdirSync(d)).toEqual(["resumed"]);
    expect(got.reports[0]).toMatchObject({ examined: 1, reaped: 0 });
  });

});

describe("reap-sessions.sh and the safety valve", () => {
  test("REFUSED: a majority dead while claude is still running reaps nothing", async () => {
    const d = registry({ a: entry(1), b: entry(2), c: entry(3) });
    // pgrep exits 0 — a claude IS running, so nothing exempts the mass reap.
    const got = await pass(d, { alive: [1], pgrepStatus: 0 });
    expect(got.reaped).toEqual([]);
    expect(readdirSync(d).sort()).toEqual(["a", "b", "c"]);
    expect(got.reports[0]).toMatchObject({ refused: true, reaped: 0, exemption: null });
  });

  test("FAIL CLOSED: a `ps` that could not RUN reaps nothing and says so", async () => {
    const d = registry({ a: entry(1), b: entry(2) });
    const got = await pass(d, { psStatus: 2, pgrepStatus: 1 });
    expect(got.reaped).toEqual([]);
    expect(readdirSync(d).sort()).toEqual(["a", "b"]);
    // `unknown` is what tells "saw nothing" apart from "found nothing".
    expect(got.reports[0]).toMatchObject({ examined: 2, reaped: 0, unknown: 2 });
  });

});

