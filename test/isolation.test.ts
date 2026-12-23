// The suite's isolation from the machine it runs on: `test/preload.ts` and
// `realTool`. CI has neither a `claude-usage.json` nor an `rm` wrapper, so
// without these a break shows up only on a developer's machine.
import { afterAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfigPath } from "../src/config";
import { cleanupTempDirs, realTool, tempDir } from "./capture-env.ts";

afterAll(cleanupTempDirs);

test("the default config is a path that does not exist", () => {
  expect(process.env.CLAUDE_USAGE_CONFIG).toBeTruthy();
  expect(existsSync(defaultConfigPath())).toBe(false);
});

test("git reads no global or system config, in a child too", () => {
  for (const scope of ["--global", "--system"]) {
    const r = Bun.spawnSync(["git", "config", scope, "--list"], { env: { ...process.env } });
    expect(r.stdout.toString()).toBe("");
  }
});

test("realTool passes over a wrapper that is first on PATH", () => {
  const dir = tempDir("cu-wrapper-");
  writeFileSync(join(dir, "rm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH}`;
  expect(Bun.which("rm", { PATH: path })).toBe(join(dir, "rm"));
  expect(realTool("rm", path)).toMatch(/^\/(usr\/)?bin\/rm$/);
  // A tool the system directories do not have still comes from PATH.
  writeFileSync(join(dir, "cu-only-here"), "#!/bin/sh\n", { mode: 0o755 });
  expect(realTool("cu-only-here", path)).toBe(join(dir, "cu-only-here"));
});
