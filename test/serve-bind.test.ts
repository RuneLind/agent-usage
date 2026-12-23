// `--host` as a comma list: one dashboard process, one listener per address.
//
// This exists because the deployed dashboard's only reachable setting used to be
// `0.0.0.0`, i.e. the home LAN too — and `data/usage.db` is unauthenticated and
// holds verbatim prompt text. `127.0.0.1,<tailscale ip>` keeps the smoke probe,
// the local browser, the mac pro and the phone, and drops the LAN.
//
// The tests below prove the two things that are not obvious: that several
// `Bun.serve`s CAN share one port when their hostnames differ (they can — same
// port, different bind address, no `reusePort`), and that `port: 0` cannot join
// that party, because the OS assigns a port PER LISTENER and the one `port` a
// `RunningServer` reports would then be right for at most one of them.
import { afterAll, beforeAll, expect, test, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { parseHostList, startServer, type RunningServer } from "../src/server";

/** A port nothing holds: bind an ephemeral one, note it, hand it back. */
function borrowPort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
  const port = s.port!;
  s.stop(true);
  return port;
}

/**
 * `::1` is present on macOS and on every runner we use, but a machine with IPv6
 * off would fail the multi-bind test for a reason that has nothing to do with
 * this change — so ask the kernel rather than assume.
 */
function ipv6LoopbackWorks(): boolean {
  try {
    const s = Bun.serve({ port: 0, hostname: "::1", fetch: () => new Response("x") });
    s.stop(true);
    return true;
  } catch {
    return false;
  }
}

describe("parseHostList", () => {
  test("one address, a list, and the whitespace people actually type", () => {
    expect(parseHostList("0.0.0.0")).toEqual(["0.0.0.0"]);
    expect(parseHostList("127.0.0.1,100.64.0.10")).toEqual(["127.0.0.1", "100.64.0.10"]);
    expect(parseHostList("127.0.0.1, 100.64.0.10 ")).toEqual(["127.0.0.1", "100.64.0.10"]);
  });

  test("blanks drop and duplicates collapse — a repeat would EADDRINUSE against itself", () => {
    expect(parseHostList("127.0.0.1,,127.0.0.1")).toEqual(["127.0.0.1"]);
    expect(parseHostList(",")).toEqual([]);
    expect(parseHostList("   ")).toEqual([]);
  });
});

describe("startServer bind addresses", () => {
  let dir: string;
  let store: SqliteStore;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-bind-"));
    store = new SqliteStore(join(dir, "bind.db"), { host: "test-host" });
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The minimum a server needs here: no ingest, no heartbeat file, no snapshots. */
  const opts = () => ({
    store,
    roots: [] as string[],
    heartbeatPath: null,
    rateLimitsDir: join(dir, "no-ratelimits"),
  });

  test("`--port 0` with more than one host is an error, not a first-listener guess", async () => {
    // The silent version of this would be worse than a crash: `running.port`
    // would name one listener's port and the caller would probe another's.
    await expect(
      startServer({ ...opts(), port: 0, host: "127.0.0.1,::1" }),
    ).rejects.toThrow(/one address when --port is 0/);
  });

  test("a --host that names no address is an error, NOT a fall back to every interface", async () => {
    // The direction this whole change moves in: an unreadable bind address must
    // not be answered by binding the LAN. `SERVE_HOST=` renders an empty
    // <string> into the plist, and on main an empty hostname reached `Bun.serve`
    // and bound the wildcard — quietly, with `make smoke` green.
    for (const spec of ["", "   ", ","]) {
      await expect(startServer({ ...opts(), port: 0, host: spec })).rejects.toThrow(
        /names no address/,
      );
    }
    // ...while ABSENT still means the documented default.
    const running = await startServer({ ...opts(), port: 0 });
    try {
      expect(running.url).toBe(`http://127.0.0.1:${running.port}`);
    } finally {
      running.stop();
    }
  });

  test("`--port 0` with one host still resolves to the OS-assigned port", async () => {
    // The 59 existing `port: 0` call sites, in one assertion: the guard above
    // must not have cost them anything.
    const running = await startServer({ ...opts(), port: 0, host: "127.0.0.1" });
    try {
      expect(running.port).toBeGreaterThan(0);
      expect(running.url).toBe(`http://127.0.0.1:${running.port}`);
      expect((await fetch(`${running.url}/`)).status).toBe(200);
    } finally {
      running.stop();
    }
  });

  test.skipIf(!ipv6LoopbackWorks())(
    "two addresses, one port, one process — and stop() takes down both",
    async () => {
      const port = borrowPort();
      const running: RunningServer = await startServer({
        ...opts(),
        port,
        host: "127.0.0.1,::1",
      });
      try {
        // Same port on both, and the same route table behind both: the second
        // listener is not a second dashboard.
        expect(running.port).toBe(port);
        expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
        expect((await fetch(`http://[::1]:${port}/`)).status).toBe(200);
        // `url` names the FIRST address — the one you would open, and the one
        // `ensure-serve.sh` probes.
        expect(running.url).toBe(`http://127.0.0.1:${port}`);
      } finally {
        running.stop();
      }
      // Both gone, not just the primary. A `stop()` that closed servers[0] alone
      // left the port held and the next start died at bind.
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
      await expect(fetch(`http://[::1]:${port}/`)).rejects.toThrow();
    },
  );

  test.skipIf(!ipv6LoopbackWorks())(
    "a later address that cannot bind takes the earlier ones down with it",
    async () => {
      // Half a bind is not a running dashboard, and a listener orphaned by a
      // thrown `startServer` outlives the caller that never got a `stop()`.
      const port = borrowPort();
      const blocker = Bun.serve({ port, hostname: "::1", fetch: () => new Response("blocked") });
      try {
        await expect(startServer({ ...opts(), port, host: "127.0.0.1,::1" })).rejects.toThrow();
        // 127.0.0.1 bound first and must not have been left behind: a fresh
        // listener on it succeeds only if the failed start released it.
        const s = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("free") });
        expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("free");
        s.stop(true);
      } finally {
        blocker.stop(true);
      }
    },
  );
});
