// The work profile's way to the dashboard host: its push job and its transport
// gauge.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
      { dir: tree("local-work", 10), host: "mini", account: "work" },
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
