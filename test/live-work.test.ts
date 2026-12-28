// Live rows from the work subscription: how a row learns its label, how long it
// keeps it, and what `/api/live` says about it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_EVENTS, parseHookEvent } from "../src/events";
import { HeartbeatStore, parseHeartbeat } from "../src/heartbeat";
import { liveForView, type Live, type LiveSession } from "../src/liveview";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { EXEC, SLATED_SLUG, seedPlanStore, writePlanDir } from "./plan-fixture";

const dir = mkdtempSync(join(tmpdir(), "live-work-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ALIAS = { host: "macpro", via: "alias" } as const;
const beat = (account?: unknown) =>
  parseHeartbeat({ host: "example-laptop", sessionId: "s1", account })!;
const event = (account?: unknown, name = "UserPromptSubmit") =>
  parseHookEvent({ host: "example-laptop", sessionId: "s1", event: name, account })!;

test("only a known account is a label; anything else is an unlabelled sender", () => {
  for (const parse of [beat, event]) {
    expect(parse("work").account).toBe("work");
    for (const junk of [undefined, null, "", "Work", "claude-work", "constructor", 1, {}])
      expect(parse(junk).account).toBeNull();
  }
});

describe("the label on a record", () => {
  const store = () => new HeartbeatStore({ path: null, minIntervalMs: 0 });

  test("either pipe sets it, on a new record and on an existing one", () => {
    const a = store();
    a.record(beat("work"), ALIAS, 1_000);
    expect(a.find("s1")!.account).toBe("work");

    const b = store();
    b.upsertFromEvent(event("work"), ALIAS, 1_000);
    expect(b.find("s1")!.account).toBe("work");

    const c = store();
    c.record(beat(), ALIAS, 1_000);
    expect(c.find("s1")!.account).toBeNull();
    c.upsertFromEvent(event("work"), ALIAS, 2_000);
    expect(c.find("s1")!.account).toBe("work");

    const d = store();
    d.upsertFromEvent(event(), ALIAS, 1_000);
    d.record(beat("work"), ALIAS, 2_000);
    expect(d.find("s1")!.account).toBe("work");
  });

  test("an unlabelled signal never clears it", () => {
    const s = store();
    s.record(beat("work"), ALIAS, 1_000);
    s.upsertFromEvent(event(), ALIAS, 2_000);
    s.record(beat(), ALIAS, 3_000);
    expect(s.find("s1")!.account).toBe("work");
  });

  test("it survives a restart, and an older or damaged mirror reads as unlabelled", () => {
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const s = new HeartbeatStore({ path });
    // Event-only: with no beat to re-read, the record's own field is all there is.
    s.upsertFromEvent(event("work"), ALIAS, now);
    s.mirror(now, true);
    expect(new HeartbeatStore({ path }).find("s1")!.account).toBe("work");

    const file = JSON.parse(readFileSync(path, "utf8"));
    for (const account of [undefined, "constructor"]) {
      file.records[0].account = account;
      writeFileSync(path, JSON.stringify(file));
      expect(new HeartbeatStore({ path }).find("s1")!.account).toBeNull();
    }
  });
});

describe("a view's share of the payload", () => {
  const row = (sessionId: string, corpus?: string) => ({ sessionId, corpus }) as LiveSession;
  const host = (name: string, ...sessions: LiveSession[]) => ({
    host: name, sessions, signalLagSeconds: 60, synced: false,
  });
  const drawn = (l: Live) => l.hosts.map((h) => [h.host, ...h.sessions.map((s) => s.sessionId)]);

  test("a host with only the other view's rows goes; one the server sent empty stays", () => {
    const l: Live = {
      generatedAt: new Date().toISOString(), staleAfterSeconds: 900, unaliasedHosts: [],
      hosts: [
        host("macpro", row("w", "claude-work"), row("p", "claude"), row("old")),
        host("mini", row("m", "claude")),
        host("quiet"),
      ],
    };
    expect(drawn(liveForView(l, "claude"))).toEqual([["macpro", "p", "old"], ["mini", "m"], ["quiet"]]);
    expect(drawn(liveForView(l, "claude-work"))).toEqual([["macpro", "w"], ["quiet"]]);
    // The held payload is not touched: the next repaint filters it again.
    expect(l.hosts[0]!.sessions).toHaveLength(3);
  });
});

describe("GET /api/live", () => {
  let store: SqliteStore;
  let running: RunningServer;

  beforeAll(async () => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    running = await startServer({
      store, port: 0, host: "127.0.0.1", roots: [], heartbeatPath: null,
      intervalMinutes: 0, planDir: writePlanDir(dir),
    });
  });
  afterAll(() => {
    running.stop();
    store.close();
  });

  test("a work session is labelled, and still carries its plan", async () => {
    const post = (path: string, body: object) =>
      fetch(`http://127.0.0.1:${running.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ host: "mini", ...body }),
      });
    await post("/api/heartbeat", { sessionId: EXEC, account: "work" });
    await post("/api/heartbeat", { sessionId: "plain" });
    await post("/api/event", { sessionId: "hooked", event: "UserPromptSubmit", account: "work" });

    const live = (await (await fetch(`http://127.0.0.1:${running.port}/api/live`)).json()) as Live;
    const rows = new Map(live.hosts.flatMap((h) => h.sessions).map((s) => [s.sessionId, s]));
    expect(rows.get(EXEC)!.corpus).toBe("claude-work");
    expect(rows.get(EXEC)!.plan!.slug).toBe(SLATED_SLUG);
    expect(rows.get("hooked")!.corpus).toBe("claude-work");
    expect(rows.get("plain")!.corpus).toBe("claude");
  });
});

test("the documented settings.json command adds the hooks beside the ones already there", async () => {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "live-hooks.md"), "utf8");
  const section = doc.split("## A second profile")[1]!.split("\n## ")[0]!;
  const script = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes("settings.json"));
  expect(script).toContain("jq");
  const home = mkdtempSync(join(dir, "home-"));
  mkdirSync(join(home, ".claude-work"));
  const file = join(home, ".claude-work", "settings.json");
  const guard = { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] };
  const mine = { matcher: "idle_prompt", hooks: [{ type: "command", command: "mine.sh" }] };
  writeFileSync(file, JSON.stringify({ model: "m", hooks: { PreToolUse: [guard], Notification: [mine] } }));
  chmodSync(file, 0o600);

  const run = Bun.spawnSync({
    cmd: ["/bin/bash", "-c", script!],
    env: { HOME: home, PATH: process.env.PATH ?? "" },
  });
  expect(run.exitCode).toBe(0);
  const out = JSON.parse(readFileSync(`${file}.new`, "utf8"));
  // The file can hold tokens, so the copy must not be readable by others either.
  expect(statSync(`${file}.new`).mode & 0o077).toBe(0);
  expect(out.model).toBe("m");
  expect(out.hooks.PreToolUse[0]).toEqual(guard);
  expect(Object.keys(out.hooks).sort()).toEqual([...HOOK_EVENTS, "Notification"].sort());
  for (const name of HOOK_EVENTS) {
    const added = out.hooks[name].at(-1);
    expect(added.matcher).toBe("");
    expect(added.hooks[0].type).toBe("command");
    expect(added.hooks[0].command).toMatch(
      /^CLAUDE_USAGE_ACCOUNT=work CLAUDE_USAGE_EVENT_URL="[^"]+\/api\/event" '[^']+\/capture-hook-event\.sh'$/,
    );
  }
  expect(out.hooks.Notification[0]).toEqual(mine);
  const note = out.hooks.Notification[1];
  // The same matcher the script's own header gives.
  const header = readFileSync(join(import.meta.dir, "..", "scripts", "capture-needs-attention.sh"), "utf8");
  expect(header).toContain(`"matcher": "${note.matcher}"`);
  expect(note.hooks[0].type).toBe("command");
  expect(note.hooks[0].command).toMatch(
    /^CLAUDE_USAGE_ATTENTION_URL="[^"]+\/api\/attention" '[^']+\/capture-needs-attention\.sh'$/,
  );
});
