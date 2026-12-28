// The work profile's way to the dashboard host: its push job, its transport
// gauge and its status-line capture (`install-capture-scripts.sh --work-profile`).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const body = (label: string) => read(`deploy/${label}.plist`).replace(/<!--[\s\S]*?-->/g, "").replace(/\n\s*\n/g, "\n");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-work-push-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the work push job", () => {
  test("is the personal push job with other folders, and nothing else", () => {
    const expected = body("com.rune.agent-usage-push")
      .replaceAll("/Users/rune/.claude/", "/Users/rune/.claude-work/")
      .replaceAll("data/remote/macpro/", "data/remote/macpro-work/")
      .replaceAll("agent-usage-push", "agent-usage-push-work");
    expect(body("com.rune.agent-usage-push-work")).toBe(expected);
  });

  test("lands in the folder the example config names as the work root", () => {
    const cfg = JSON.parse(read("claude-usage.example.json"));
    expect(body("com.rune.agent-usage-push-work")).toContain(`/${cfg.accountRoots[0].root}/`);
  });

  test("is rendered with the other hand-installed plists", () => {
    expect(/^HAND_PLISTS := (.*)$/m.exec(read("Makefile"))![1]!.split(" ")).toContain("com.rune.agent-usage-push-work.plist");
  });
});

test("the work tree's freshness has a series of its own", async () => {
  const now = Math.floor(Date.now() / 1000);
  const tree = (name: string, age: number) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "s.jsonl"), "");
    utimesSync(join(dir, name, "s.jsonl"), now - age, now - age);
    return join(dir, name);
  };
  const store = new SqliteStore(join(dir, "u.db"));
  const srv = await startServer({
    store,
    roots: [
      { dir: tree("personal", 500), host: "macpro", remote: true },
      { dir: tree("work", 40), host: "macpro", remote: true, account: "work" },
    ],
    port: 0,
    rateLimitsDir: join(dir, "none"),
    heartbeatPath: null,
  });
  try {
    const text = await (await fetch(new URL("/metrics", srv.url))).text();
    expect(text.split("\n").filter((l) => /^claudeusage_\w*transport\w*\{/.test(l))).toEqual([
      `claudeusage_remote_transport_timestamp_seconds{host="macpro"} ${now - 500}`,
      `claudeusage_account_transport_timestamp_seconds{account="work",host="macpro"} ${now - 40}`,
    ]);
  } finally {
    srv.stop();
    store.close();
  }
});

describe("install-capture-scripts.sh --work-profile", () => {
  const home = () => join(dir, "home");
  const line = (profile: string) =>
    `printf '%s' "$input" | CLAUDE_USAGE_RATELIMITS_DIR="$HOME/${profile}/projects/.claude-usage-ratelimits" "/x/scripts/capture-ratelimits.sh" >/dev/null 2>&1 &\n`;
  const PLAIN = "#!/bin/bash\ninput=$(cat)\necho hi\n";

  function install(args: string[], hostname = "some-dashboard") {
    mkdirSync(join(dir, "deploy"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(home(), ".claude"), { recursive: true });
    for (const f of ["install-capture-scripts.sh", "local-env.sh"]) cpSync(join(ROOT, "deploy", f), join(dir, "deploy", f));
    cpSync(join(ROOT, "scripts/capture-ratelimits.sh"), join(dir, "scripts/capture-ratelimits.sh"));
    const r = Bun.spawnSync(["bash", join(dir, "deploy/install-capture-scripts.sh"), ...args], {
      env: {
        PATH: process.env.PATH!,
        HOME: home(),
        CLAUDE_USAGE_DASHBOARD_IP: "10.4.4.4",
        CLAUDE_USAGE_DASHBOARD_HOSTNAME: hostname,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }
  function workStatusline(text: string): string {
    mkdirSync(join(home(), ".claude-work"), { recursive: true });
    const f = join(home(), ".claude-work/statusline.sh");
    writeFileSync(f, text, { mode: 0o755 });
    return f;
  }

  // On the dashboard host the personal capture has no dir of its own: it falls
  // back to data/ratelimits/, which the personal cards read.
  for (const host of ["some-dashboard", Bun.spawnSync(["hostname", "-s"]).stdout.toString().trim()]) {
    test(`a snapshot lands in the work tree and nowhere else (dashboard: ${host === "some-dashboard" ? "elsewhere" : "here"})`, () => {
      const f = workStatusline(PLAIN);
      const r = install(["--work-profile", join(home(), ".claude-work")], host);
      expect(r.code, r.err).toBe(0);
      const blob = JSON.stringify({
        rate_limits: { five_hour: { used_percentage: 5, resets_at: Math.floor(Date.now() / 1000) + 3600 } },
      });
      Bun.spawnSync(["bash", "-c", `"${f}"; for i in $(seq 100); do ls "$HOME"/.claude-work/projects/.claude-usage-ratelimits/*.json >/dev/null 2>&1 && break; sleep 0.05; done; sleep 0.2`], {
        stdin: Buffer.from(blob),
        env: { PATH: process.env.PATH!, HOME: home() },
      });
      expect(existsSync(join(home(), ".claude-work/projects/.claude-usage-ratelimits"))).toBe(true);
      expect(existsSync(join(dir, "data/ratelimits"))).toBe(false);
      expect(existsSync(join(home(), ".claude/projects"))).toBe(false);
      // Live capture from this profile is not wired: the panel cannot label it yet.
      expect(readFileSync(f, "utf8")).not.toContain("heartbeat");
      expect(existsSync(join(home(), ".claude/capture-ratelimits.sh"))).toBe(false);
    });
  }

  test("a second run changes nothing", () => {
    const f = workStatusline(PLAIN);
    install(["--work-profile", join(home(), ".claude-work")]);
    const once = readFileSync(f, "utf8");
    expect(once).toContain("capture-ratelimits.sh");
    expect(install(["--work-profile", join(home(), ".claude-work")]).code).toBe(0);
    expect(readFileSync(f, "utf8")).toBe(once);
  });

  test("a status line already wired by hand for this profile is accepted", () => {
    const text = PLAIN + line(".claude-work");
    const f = workStatusline(text);
    expect(install(["--work-profile", join(home(), ".claude-work")]).code).toBe(0);
    expect(readFileSync(f, "utf8")).toBe(text);
  });

  test("a status line copied from the personal profile is refused: it feeds the personal cards", () => {
    const text = PLAIN + line(".claude");
    const f = workStatusline(text);
    const r = install(["--work-profile", join(home(), ".claude-work")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("personal");
    expect(readFileSync(f, "utf8")).toBe(text);
  });

  test("a status line that IS the personal one is refused", () => {
    mkdirSync(join(home(), ".claude"), { recursive: true });
    mkdirSync(join(home(), ".claude-work"), { recursive: true });
    writeFileSync(join(home(), ".claude/statusline.sh"), PLAIN);
    symlinkSync(join(home(), ".claude/statusline.sh"), join(home(), ".claude-work/statusline.sh"));
    const r = install(["--work-profile", join(home(), ".claude-work")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("same file");
    expect(readFileSync(join(home(), ".claude/statusline.sh"), "utf8")).toBe(PLAIN);
  });

  test("the personal profile, a missing one and an unknown argument are refused", () => {
    for (const args of [["--work-profile", join(home(), ".claude")], ["--work-profile", join(home(), "nope")], ["--work-profile"], ["--wrok-profile", "x"]]) {
      const r = install(args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toContain("ERROR");
    }
  });
});
