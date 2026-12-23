// The Host and Origin check, asked over a raw socket: `fetch` writes its own
// `Host`, and an HTTP/1.0 request without one cannot be spelled with it.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config";
import { parseServeArgs, serve } from "../src/main";
import { unregisterAll } from "../src/serve-registry";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";

let dir: string;
let store: SqliteStore;
let running: RunningServer;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-hostcheck-"));
  store = new SqliteStore(join(dir, "h.db"), { host: "test-host" });
  running = await startServer({
    store,
    roots: [],
    heartbeatPath: null,
    rateLimitsDir: join(dir, "none"),
    port: 0,
    host: "127.0.0.1",
    allowedHosts: ["Usage.Example.net"],
  });
});

afterAll(() => {
  running.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Send raw request text and return everything the server writes back. */
function send(text: string, port = running.port): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const c = connect(port, "127.0.0.1", () => c.write(text));
    c.on("data", (d) => (out += d));
    c.on("close", () => resolve(out));
    c.on("error", reject);
  });
}

const statusOf = (res: string): number => Number(res.split(" ")[1]);

/** `host`/`origin` null leaves the header out; `PORT` becomes the live port. */
async function ask(
  method: string,
  path: string,
  host: string | null,
  origin: string | null = null,
): Promise<number> {
  const live = (v: string) => v.replace("PORT", String(running.port));
  const lines = [
    // Only HTTP/1.0 may omit Host: Bun answers a 1.1 request without one itself.
    `${method} ${path} HTTP/${host === null ? "1.0" : "1.1"}`,
    ...(host === null ? [] : [`Host: ${live(host)}`]),
    ...(origin === null ? [] : [`Origin: ${live(origin)}`]),
    ...(method === "POST" ? ["Content-Type: application/json", "Content-Length: 2"] : []),
    "Connection: close",
    "",
    method === "POST" ? "{}" : "",
  ];
  return statusOf(await send(lines.join("\r\n")));
}

const ACCEPTED_HOSTS = [
  "127.0.0.1:PORT",
  "100.64.0.10:PORT",
  "[::1]:PORT",
  "[fd7a:115c:a1e0::1]",
  "localhost:PORT",
  "LocalHost",
  "localhost.",
  "example-mini:PORT",
  "host.docker.internal:PORT",
  "usage.example.net", // configured, in another case
  "USAGE.example.net.:PORT",
];

const REFUSED_HOSTS = [
  null,
  "",
  "evil.example",
  "evil.example:PORT",
  "evil.example.",
  "example-mini.local",
  "127.0.0.1.evil.example",
  "evil.example.host.docker.internal",
  "evil.usage.example.net",
  "999.1.1.1",
  "[evil]",
  "[1.2.3.4]",
  ".",
  "localhost/x",
  "localhost, evil.example", // how Bun joins two Host headers
  "user@localhost",
  "localhost:PORT:1",
];

describe("Host", () => {
  for (const host of ACCEPTED_HOSTS) {
    test(`accepts ${host}`, async () => {
      expect(await ask("GET", "/api/version", host)).toBe(200);
      expect(await ask("POST", "/api/reaper", host)).toBe(400); // the handler's own answer
    });
  }
  for (const host of REFUSED_HOSTS) {
    test(`refuses ${JSON.stringify(host)}`, async () => {
      expect(await ask("GET", "/api/version", host)).toBe(403);
      expect(await ask("POST", "/api/reaper", host)).toBe(403);
    });
  }
  test("is asked before any route, an unknown path and HEAD included", async () => {
    for (const path of ["/", "/metrics", "/api/search?q=x", "/nope"]) {
      expect(await ask("GET", path, "evil.example")).toBe(403);
    }
    expect(await ask("HEAD", "/api/version", "evil.example")).toBe(403);
  });
  test("the 403 says which check refused, and what to do about a name", async () => {
    const post = (host: string, origin: string) =>
      send(
        `POST /api/reaper HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\n` +
          "Content-Length: 0\r\nConnection: close\r\n\r\n",
      );
    expect(await post("evil.example", "http://evil.example")).toEndWith(
      '{"error":"host not allowed; a dotted name needs an entry in config.allowedHosts"}',
    );
    expect(await post("localhost", "http://evil.example")).toEndWith(
      '{"error":"cross-origin POST refused"}',
    );
  });
  // Accepted by the check, but no URL can be built from them.
  for (const host of ["localhost:99999", "localhost:65536", "xn--a", "4294967296"]) {
    test(`answers ${host} with a 400, not a 500`, async () => {
      expect(await ask("GET", "/api/version", host)).toBe(400);
      expect(await ask("POST", "/api/reaper", host)).toBe(400);
      const res = await send(`GET /api/version HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      expect(res).toEndWith('{"error":"malformed host"}');
    });
  }
  test("the highest port is still a valid Host", async () => {
    expect(await ask("GET", "/api/version", "localhost:65535")).toBe(200);
  });

  test("accepts every name --host binds, and no other", async () => {
    // The names need not resolve here: each listener is moved to loopback.
    const bind = Bun.serve;
    const spy = spyOn(Bun, "serve").mockImplementation(((o: object) =>
      bind({ ...o, hostname: "127.0.0.1", port: 0 } as never)) as never);
    let named: RunningServer;
    try {
      named = await startServer({
        store,
        roots: [],
        heartbeatPath: null,
        rateLimitsDir: join(dir, "none"),
        port: 8799,
        host: "Example-Mini.local, second.example.",
        allowedHosts: ["Usage.Example.net"],
      });
    } finally {
      spy.mockRestore();
    }
    try {
      const status = async (host: string) =>
        statusOf(
          await send(
            `GET /api/version HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
            named.port,
          ),
        );
      expect(await status("Example-Mini.local:8799")).toBe(200); // as the url spells it
      expect(await status("example-mini.local.")).toBe(200);
      expect(await status("SECOND.example")).toBe(200);
      expect(await status("usage.example.net")).toBe(200); // the config's still count
      expect(await status("evil.example")).toBe(403);
      expect(await status("evil.example-mini.local")).toBe(403);
    } finally {
      named.stop();
    }
  });
});

describe("Origin on a POST", () => {
  // [Host, Origin, passes]
  const rows: [string, string | null, boolean][] = [
    ["127.0.0.1:PORT", null, true],
    ["127.0.0.1:PORT", "http://127.0.0.1:PORT", true],
    ["[::1]:PORT", "http://[::1]:PORT", true],
    ["Example-Mini:PORT", "http://example-mini:PORT", true],
    ["localhost", "http://localhost", true],
    ["localhost:80", "http://localhost", true],
    ["localhost:443", "https://localhost", true],
    ["usage.example.net", "https://usage.example.net", true], // TLS proxy in front
    ["127.0.0.1:PORT", "null", false],
    ["127.0.0.1:PORT", "", false],
    ["127.0.0.1:PORT", "http://evil.example", false],
    ["127.0.0.1:PORT", "http://evil.example:PORT", false],
    ["127.0.0.1:PORT", "http://127.0.0.1:1", false], // another app on this machine
    ["127.0.0.1:PORT", "http://127.0.0.1", false],
    ["127.0.0.1:PORT", "http://localhost:PORT", false],
    ["localhost:80", "https://localhost", false],
    ["127.0.0.1:PORT", "chrome-extension://127.0.0.1:PORT", false],
    ["127.0.0.1:PORT", "127.0.0.1:PORT", false],
  ];
  for (const [host, origin, passes] of rows) {
    test(`${JSON.stringify(origin)} at ${host} ${passes ? "passes" : "is refused"}`, async () => {
      expect(await ask("POST", "/api/reaper", host, origin)).toBe(passes ? 400 : 403);
      // A read is not checked: the browser already keeps its answer from the page.
      expect(await ask("GET", "/api/version", host, origin)).toBe(200);
    });
  }

  test("covers all six POST routes", async () => {
    for (const path of [
      "/api/limits/reset",
      "/api/limits/calibrate",
      "/api/heartbeat",
      "/api/attention",
      "/api/event",
      "/api/reaper",
    ]) {
      expect(await ask("POST", path, "localhost", "http://evil.example")).toBe(403);
      expect(await ask("POST", path, "localhost")).not.toBe(403);
    }
  });

  // `refuse` never reads the body; this holds the premise that Bun discards it.
  test("a refused body does not become the next request on the connection", async () => {
    const out = await send(
      "POST /api/event HTTP/1.1\r\nHost: localhost\r\nOrigin: null\r\nContent-Length: 5\r\n\r\nhello" +
        "GET /api/version HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    expect(out.match(/HTTP\/1\.1 \d+/g)).toEqual(["HTTP/1.1 403", "HTTP/1.1 200"]);
  });
});

describe("config.allowedHosts", () => {
  const parse = (v: unknown) => parseConfig(JSON.stringify({ allowedHosts: v })).allowedHosts;

  test("takes host names; the example config accepts none", () => {
    expect(parse(["usage.example.net"])).toEqual(["usage.example.net"]);
    expect(parse(undefined)).toBeUndefined();
    const example = readFileSync(join(import.meta.dir, "..", "claude-usage.example.json"), "utf8");
    expect(parseConfig(example).allowedHosts).toEqual([]);
  });

  test("reaches the server from the config file", async () => {
    const cfg = join(dir, "cfg.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        db: join(dir, "wiring.db"),
        localRoot: join(dir, "none"),
        remotes: [],
        allowedHosts: ["a.example"],
      }),
    );
    let seen: unknown;
    const fake = (async (o: Record<string, unknown>) => {
      seen = o.allowedHosts;
      (o.store as SqliteStore).close();
      return { url: "http://127.0.0.1:0", port: 0, stop: () => {} };
    }) as never;
    const realLog = console.log;
    console.log = () => {};
    try {
      await serve(["--config", cfg, "--port", "8799", "--interval", "0"], { startServer: fake });
    } finally {
      console.log = realLog;
      unregisterAll();
    }
    expect(seen).toEqual(["a.example"]);
  });

  test("refuses what could never match a Host", () => {
    for (const bad of ["a.b", [1], [""], ["a.b:8787"], ["http://a.b"], ["*.a.b"], ["a.b/"]]) {
      expect(() => parse(bad)).toThrow(/config\.allowedHosts/);
    }
  });
});

test("serve without --host is loopback", () => {
  expect(parseServeArgs([]).host).toBe("127.0.0.1");
  expect(parseServeArgs(["--host"]).host).toBe("127.0.0.1");
});
