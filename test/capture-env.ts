// Shared rig for the capture-script spawn tests (capture-ratelimits,
// capture-needs-attention, capture-session-heartbeat).
//
// NOT a `*.test.ts`, deliberately: bun's runner only collects `*.test.*` /
// `*_test.*` / `*.spec.*`, so importing this from three test files does not
// re-register anyone's tests three times.
//
// THE HYGIENE RULE THESE HELPERS EXIST TO ENFORCE. Two of the three scripts
// POST. Their URL defaults are `http://127.0.0.1:8787` — which is NOT a safe
// address here: on the dashboard host that is the live server, so the default
// is production, and the installed hooks on every other host carry the real
// dashboard's address. So `oneShotServer()` below
// is the only way these tests are meant to obtain a URL, and every `run()`
// helper seeds the env var with a refused loopback address before spreading the
// caller's overrides on top, so the failure mode of forgetting is a connection
// refused rather than a production write.

import { expect } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** An address nothing listens on: port 1 on loopback, refused immediately. */
export const DEAD_URL = "http://127.0.0.1:1/api/dead";

/**
 * Every temp dir this rig and its callers have made, so a suite can delete them
 * in one `afterAll`. These tests need a FRESH dir per spawn (the stamp files
 * throttle by session id, and the ids are reused), which is ~175 dirs per run —
 * left behind, that is a /tmp that grows by a full run's worth every time the
 * suite is executed, on a machine where the suite runs on every commit.
 */
const madeDirs: string[] = [];

/** `mkdtemp` under $TMPDIR, remembered for cleanupTempDirs(). */
export function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(d);
  return d;
}

/** Delete every tempDir() made so far. Call from `afterAll`. */
export function cleanupTempDirs(): void {
  for (const d of madeDirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** `hostname -s` — what the scripts stamp into `host` and name files after. */
export const HOST =
  Bun.spawnSync({ cmd: ["hostname", "-s"] }).stdout.toString().trim() || "unknown";

/**
 * The absolute path of the real `name`: the system directories first, then PATH.
 *
 * A wrapper can sit first on PATH. Claude Code's `rm` guard does, and it runs
 * the next `rm` on PATH, so a fake `rm` that calls the guard is called back by it.
 */
export function realTool(name: string, path = process.env.PATH ?? ""): string | null {
  return Bun.which(name, { PATH: `/usr/bin:/bin:${path}` });
}

/**
 * A bin dir holding the ordinary userland these scripts assume MINUS the named
 * tools — the honest shape of "no jq here". A PATH containing nothing but a
 * shell is a different (and undefended) scenario: these scripts resolve paths
 * and read the clock with `dirname`/`date`/`hostname` before they ever check
 * for jq, and their headers say as much ("it does still assume a POSIX
 * userland").
 */
export function posixBinWithout(...missing: string[]): string {
  // THE RIG'S OWN GUARD. The loop below silently skips any tool `realTool`
  // cannot resolve, so on a host (or a CI runner) without jq the "no jq" tests
  // would build a bin dir that never had jq in it and assert the script's
  // no-jq behaviour against a PATH that is identical to the one every other
  // test uses — vacuously green, and green in exactly the case the tests exist
  // to catch. jq and curl are the two the scripts actually depend on.
  expect(realTool("jq")).toBeTruthy();
  expect(realTool("curl")).toBeTruthy();
  const bin = tempDir("cu-posixbin-");
  const tools = ["bash", "cat", "curl", "date", "dirname", "find", "hostname",
    "id", "jq", "mkdir", "mv", "readlink", "rm", "sleep"];
  for (const t of tools) {
    if (missing.includes(t)) continue;
    const real = realTool(t);
    if (real) symlinkSync(real, join(bin, t));
  }
  return bin;
}

export type Captured = {
  /** The JSON body the script POSTed, or null if it never posted. */
  body: Record<string, unknown> | null;
  /** The path it posted to — asserted so a wrong-endpoint change is visible. */
  path: string | null;
  /**
   * The request METHOD, and the `content-type` it was sent with. Recorded
   * because the live server gates on both — `/api/heartbeat` and
   * `/api/attention` only match `req.method === "POST"` — while this rig's
   * server answers anything. Without them a script edited to `-X PUT` or to
   * `text/plain` still delivers a body here and passes every other assertion,
   * i.e. a total ingest outage that CI cannot see.
   */
  method: string | null;
  contentType: string | null;
};

/**
 * Serve one request on a free loopback port, hand its URL to `fn`, and report
 * what arrived. `waitMs` is how long to keep waiting after `fn` resolves, for
 * the scripts whose curl outlives them.
 */
export async function oneShotServer(
  fn: (url: string) => Promise<void>,
  waitMs = 2000,
): Promise<Captured> {
  const got: Captured = { body: null, path: null, method: null, contentType: null };
  let resolveGot: () => void;
  const arrived = new Promise<void>((r) => {
    resolveGot = r;
  });
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      got.path = new URL(req.url).pathname;
      got.method = req.method;
      got.contentType = req.headers.get("content-type");
      try {
        got.body = (await req.json()) as Record<string, unknown>;
      } catch {
        got.body = null;
      }
      resolveGot();
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  });
  try {
    await fn(`http://127.0.0.1:${srv.port}/api/probe`);
    await Promise.race([arrived, Bun.sleep(waitMs)]);
    return got;
  } finally {
    srv.stop(true);
  }
}
