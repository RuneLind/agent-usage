// The two service definitions must not drift.
//
// `deploy/com.rune.agent-usage-serve.plist` (launchd, macOS) and
// `deploy/agent-usage-serve.service` (systemd, Linux) describe the SAME job,
// and the Makefile renders whichever one this host uses. Nothing else compares
// them: CI runs `plutil -lint` on the plist and has no systemd to check the
// unit with — `systemd-analyze verify` does not exist on the macOS runner — so
// a `--port` changed in one file and not the other would ship two dashboards
// that disagree about which port they are on, and both linters would stay
// green. That is what this file is for, and it is why the assertions are about
// AGREEMENT rather than about either file's contents in isolation.
//
// It also guards the seam the Makefile depends on: every `__PLACEHOLDER__` in
// either template has to be one the Makefile actually renders, and the config
// placeholders have to sit on lines of their own, because the launchd branch
// removes them with a line delete (`/__CONFIG_FLAG__/d`) on a host that has no
// claude-usage.json.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEPLOY = join(import.meta.dir, "..", "deploy");
const PLIST = readFileSync(join(DEPLOY, "com.rune.agent-usage-serve.plist"), "utf8");
const UNIT = readFileSync(join(DEPLOY, "agent-usage-serve.service"), "utf8");
const MAKEFILE = readFileSync(join(import.meta.dir, "..", "Makefile"), "utf8");
// Read for ONE claim: that `serve`'s no-flag default really is loopback, which is
// what makes an absent `--host` in either template a silent loss of the
// Tailscale address. Asserted so that changing the default breaks this test
// instead of quietly voiding its reasoning.
const MAIN_TS = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");

/**
 * The templates minus their comment headers.
 *
 * Both headers DOCUMENT the placeholders — that is their job — and a naive scan
 * for `__NAME__` therefore finds prose ("replace the __PLACEHOLDERS__") next to
 * the real ones. The payload is what the Makefile renders and what these tests
 * are about, so it is what they read.
 */
const PLIST_BODY = PLIST.replace(/<!--[\s\S]*?-->/g, "");
const UNIT_BODY = UNIT.split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

/**
 * The Makefile's commands, minus its comments — both the `#` kind and the `@#`
 * kind that sits inside a recipe. Same reason as the two above: this file's
 * comments quote the spellings they warn AGAINST, so a test that asserts a
 * spelling is absent has to read the commands, not the prose about them.
 */
const MAKEFILE_CMDS = MAKEFILE.split("\n")
  .filter((l) => !/^\s*@?#/.test(l))
  .join("\n");

/**
 * The plist's `ProgramArguments`, in order. Deliberately a regex over the one
 * `<array>` that follows the key rather than an XML parse: the file is a
 * template with placeholders, and pulling in a parser to read six strings would
 * be the only dependency in a repo that has none.
 */
function plistArgs(): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(PLIST);
  expect(block).not.toBeNull();
  return [...block![1]!.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
}

/**
 * The unit's `ExecStart=`, split on whitespace the way systemd splits it — and
 * then UNQUOTED, the way systemd also does.
 *
 * The quotes are not decoration: an empty `__HOST__` rendered bare would vanish
 * in the split and let `--host` swallow `--port`. Stripping them here rather
 * than matching `"__HOST__"` literally keeps every assertion below comparing
 * the same tokens the plist's one-element-per-argument form produces, so the
 * two arms stay comparable.
 */
function unitArgs(): string[] {
  const line = /^ExecStart=(.*)$/m.exec(UNIT);
  expect(line).not.toBeNull();
  return line![1]!
    .trim()
    .split(/\s+/)
    .map((a) => a.replace(/^"(.*)"$/, "$1"));
}

/** Everything after the `serve` subcommand — the flags the two must agree on. */
function flagsAfterServe(argv: string[]): string[] {
  const i = argv.indexOf("serve");
  expect(i).toBeGreaterThan(-1);
  return argv.slice(i + 1);
}

describe("the launchd plist and the systemd unit", () => {
  test("invoke the same bun, script and subcommand", () => {
    const p = plistArgs();
    const u = unitArgs();
    expect(p.slice(0, 4)).toEqual(["__BUN__", "run", "__REPO__/src/main.ts", "serve"]);
    expect(u.slice(0, 4)).toEqual(["__BUN__", "run", "__REPO__/src/main.ts", "serve"]);
  });

  test("agree on every flag after `serve`, config aside", () => {
    // The config arrives differently by necessity — the plist is one XML
    // element per argument, so it needs a flag placeholder AND a value
    // placeholder; the unit is a single command line, so one placeholder
    // carries both. Compare what is left once each spelling is removed.
    const p = flagsAfterServe(plistArgs()).filter(
      (a) => a !== "__CONFIG_FLAG__" && a !== "__CONFIG_PATH__",
    );
    const u = flagsAfterServe(unitArgs()).filter((a) => a !== "__CONFIG_ARGS__");
    expect(p).toEqual(u);
    // Not vacuous: the flags they agree on are the ones that matter.
    expect(p).toContain("--port");
    expect(p).toContain("--interval");
    expect(p).toContain("--host");
  });

  test("every recipe that binds or renders a host calls require-host", () => {
    // THE PRIMARY LAYER GETS A PIN TOO. The quoting assertion below exists
    // because dropping the quotes was a green change; `require-host` is the
    // guard that makes the bind guarantee independent of systemd's parser
    // altogether, and deleting IT from any of these three recipes was equally
    // green — 2976 tests, tsc and lint all passed without it.
    //
    // Anchored per recipe rather than counting occurrences, so moving a call
    // from one recipe to another cannot keep this green. `run` binds directly;
    // both `install-serve` arms render __HOST__ into a unit that outlives the
    // command. Nothing else spends SERVE_HOST to bind — `restart` does not
    // re-render, and `install`/`deploy` reach it through `install-serve`.
    // The recipe body: from a target's header line to the first line that is
    // neither indented (a recipe line) nor blank.
    // `index` points AT the newline before the header, so step past it before
    // looking for the header's own line end — otherwise this finds the same
    // newline and returns the header instead of the body.
    const bodyAt = (index: number) => {
      const after = MAKEFILE.slice(MAKEFILE.indexOf("\n", index + 1) + 1);
      const end = after.search(/^(?![\t\n])/m);
      return end === -1 ? after : after.slice(0, end);
    };
    // Each `install-serve` arm is located separately — a whole-file check would
    // pass with the guard present on one platform and missing on the other.
    const firstInstall = MAKEFILE.indexOf("\ninstall-serve:");
    const lastInstall = MAKEFILE.lastIndexOf("\ninstall-serve:");
    expect(firstInstall, "expected two install-serve arms").not.toBe(lastInstall);

    const recipes: Array<[string, string]> = [
      ["run", bodyAt(MAKEFILE.indexOf("\nrun:"))],
      ["install-serve (launchd)", bodyAt(firstInstall)],
      ["install-serve (systemd)", bodyAt(lastInstall)],
    ];
    for (const [name, body] of recipes) {
      expect(body, `${name} does not call require-host`).toContain("$(require-host)");
    }
    // The arms really are the two platforms, so neither slot above is the same
    // recipe counted twice.
    expect(recipes[1]![1], "the first arm should be launchd").toContain("launchctl");
    expect(recipes[2]![1], "the second arm should be systemd").toContain("systemctl");
  });

  test("the unit quotes __HOST__ and leaves __CONFIG_ARGS__ bare", () => {
    // ASSERTED ON THE RAW LINE, because `unitArgs()` strips quotes to keep the
    // two arms comparable — which means every other test here passes whether
    // the quotes are present or not. Without this one, deleting them is a
    // green change, and the bug it reopens is the one that motivated them:
    // systemd splits ExecStart on whitespace, so a bare empty `__HOST__`
    // vanishes and `--host` swallows `--port`.
    //
    // The two are opposite requirements on purpose. `__HOST__` renders to
    // exactly one argument and must stay one even when empty, so it is quoted.
    // `__CONFIG_ARGS__` renders to TWO arguments (`--config <path>`) or to
    // none, so quoting it would collapse it into one — or, when empty, into a
    // spurious empty positional that `serve` would read as an ingest root.
    expect(UNIT, "`--host` must be quoted in ExecStart").toMatch(
      /^ExecStart=.*\s--host\s+"__HOST__"\s/m,
    );
    expect(UNIT, "`__CONFIG_ARGS__` must NOT be quoted").toMatch(
      /^ExecStart=.*\sserve\s+__CONFIG_ARGS__\s/m,
    );
  });

  test("BOTH bind explicitly — neither may fall back to DEFAULT_HOST", () => {
    // The test above compares the two argvs to each other, so it stays green if
    // they drop `--host` TOGETHER. That is not a hypothetical: this unit shipped
    // with no `--host` at all. `DEFAULT_HOST` in src/main.ts is loopback, so an
    // omitted flag would ignore SERVE_HOST and cut off the other machines.
    // This asserts the placeholder itself, so the bind stays a rendered
    // DECISION on both platforms rather than a fallback on either.
    expect(flagsAfterServe(plistArgs())).toContain("__HOST__");
    expect(flagsAfterServe(unitArgs())).toContain("__HOST__");
    expect(MAIN_TS).toContain('const DEFAULT_HOST = "127.0.0.1"');
  });

  test("put the config in the same PLACE in the argv, not merely present", () => {
    // A `--config` that lands after `--port` on one platform and before it on
    // the other still parses, but the two files would no longer be the same
    // command — and this test's whole claim is that they are.
    expect(flagsAfterServe(plistArgs())[0]).toBe("__CONFIG_FLAG__");
    expect(flagsAfterServe(unitArgs())[0]).toBe("__CONFIG_ARGS__");
  });

  test("the unit carries the launchd keys' counterparts", () => {
    // KeepAlive -> Restart=always (`on-failure` would leave a cleanly-exited
    // dashboard down), RunAtLoad -> [Install] WantedBy, WorkingDirectory both.
    expect(PLIST).toContain("<key>KeepAlive</key>");
    expect(UNIT).toMatch(/^Restart=always$/m);
    expect(PLIST).toContain("<key>RunAtLoad</key>");
    expect(UNIT).toMatch(/^WantedBy=/m);
    expect(UNIT).toMatch(/^WorkingDirectory=__REPO__$/m);
  });

  test("the unit does not order against network-online.target", () => {
    // That target exists only in the SYSTEM manager. A *user* unit naming it
    // gets "Unit network-online.target not found" in the journal on every start
    // and no ordering whatsoever — the guarantee it looks like it buys is not
    // one this manager can give. `systemd-analyze verify` runs in system mode
    // by default and reports it clean, so nothing but this says so.
    expect(UNIT_BODY).not.toContain("network-online.target");
  });
});

describe("the templates and the Makefile that renders them", () => {
  test("every placeholder in either template is one the Makefile renders", () => {
    const placeholders = new Set<string>();
    for (const src of [PLIST_BODY, UNIT_BODY]) {
      for (const m of src.matchAll(/__[A-Z_]+__/g)) placeholders.add(m[0]);
    }
    // Not vacuous — if the regex ever stops matching, this is what says so.
    expect(placeholders.size).toBeGreaterThanOrEqual(4);
    for (const p of placeholders) {
      expect(MAKEFILE, `Makefile never renders ${p}`).toContain(p);
    }
  });

  test("the config placeholders own their lines, so a line delete is safe", () => {
    // The launchd branch drops the config with a sed line delete when the host
    // has no claude-usage.json. sed deletes whole LINES, so anything sharing a
    // line with a placeholder goes with it.
    for (const name of ["__CONFIG_FLAG__", "__CONFIG_PATH__"]) {
      const lines = PLIST_BODY.split("\n").filter((l) => l.includes(name));
      expect(lines.length, `${name} should appear on exactly one payload line`).toBe(1);
      expect(lines[0]!.trim()).toBe(`<string>${name}</string>`);
    }
  });

  test("the delete pattern is anchored on the ELEMENT, not the bare name", () => {
    // Both headers mention the placeholders in prose — documenting them is
    // their job — and a bare `/__CONFIG_FLAG__/d` deletes those lines too,
    // silently shredding the instructions that explain the file. Anchoring on
    // the whole `<string>…</string>` element is what keeps the delete confined
    // to the argv. (Caught here first: the pattern really was bare.)
    for (const name of ["__CONFIG_FLAG__", "__CONFIG_PATH__"]) {
      expect(MAKEFILE).toContain(`/<string>${name}<\\/string>/d`);
      expect(MAKEFILE, `bare /${name}/d would hit the header prose`).not.toContain(
        `-e '/${name}/d'`,
      );
    }
  });

  test("the deleteable config lines are the only argv lines that may vanish", () => {
    // Deleting them must leave a still-valid argv: the flags either side of the
    // pair are what the previous test's ordering claim rests on.
    const argv = plistArgs();
    const withoutConfig = argv.filter(
      (a) => a !== "__CONFIG_FLAG__" && a !== "__CONFIG_PATH__",
    );
    expect(withoutConfig).toEqual([
      "__BUN__",
      "run",
      "__REPO__/src/main.ts",
      "serve",
      "--host",
      "__HOST__",
      "--port",
      "8787",
      "--interval",
      "1",
    ]);
  });

  test("the systemd install RESTARTS, rather than trusting `enable --now`", () => {
    // `--now` starts a stopped unit and does nothing at all to a running one,
    // so re-installing over a live job wrote the new ExecStart to disk and left
    // the OLD process serving — and `make deploy` (install -> status -> smoke)
    // smoked that stale process and called it green. The launchd branch has
    // never had the hole: `bootout` + `bootstrap` is a real replace.
    expect(MAKEFILE).toContain("systemctl --user restart $(UNIT)");
    // Against the COMMANDS, not the whole file: the comment above that line
    // names `enable --now` in order to say why it is not enough, and a scan of
    // the raw text cannot tell the warning from the mistake.
    expect(MAKEFILE_CMDS, "`enable --now` is not a redeploy").not.toContain("enable --now");
  });

  test("a host with no service manager is pointed at ensure-serve.sh with its real bind", () => {
    // Ask for the manager this platform does not have, so the message prints.
    const missing = process.platform === "darwin" ? "systemd" : "launchd";
    const r = Bun.spawnSync(["make", "-C", join(DEPLOY, ".."), "assert-service-mgr", `SERVICE_MGR=${missing}`]);
    const out = r.stdout.toString();
    expect(r.exitCode).not.toBe(0);
    expect(out).toContain("scripts/ensure-serve.sh — which binds loopback");
    expect(out).not.toContain("EVERY interface");
  });

  // SCOPE, because the name used to claim more than the body checks: this reads
  // the LAST `ifeq` block only — the start/stop/status/logs/uninstall verbs.
  // `install-serve` and `restart` take `assert-service-mgr` too, but they live
  // in earlier `ifeq` blocks and are NOT covered here; removing it from either
  // is still a green change. Named for what it does rather than widened,
  // because the split that finds this block is the part worth keeping simple.
  test("every start/stop/status/logs verb, on BOTH arms, takes assert-service-mgr", () => {
    // The point of that target is that a host with no service manager gets a
    // directed message instead of `journalctl: command not found`. A verb that
    // skips it gets the missing-binary error the whole dispatch exists to
    // replace — `status` and `logs` both did.
    //
    // THIS TEST USED TO SLICE FROM THE LAST `.PHONY: start`, i.e. the systemd
    // arm alone — so it asserted the fix on one arm while the OTHER arm still
    // had the very defect the comment above describes, and stayed green. A
    // guard that can only see the half that is already correct is not a guard.
    // Both arms are checked now, from a split on the `ifeq` that separates
    // them, and `armed` below fails if that split ever stops finding two.
    const marker = "ifeq ($(SERVICE_MGR),launchd)";
    const armed = MAKEFILE.split(marker);
    expect(armed.length, `expected the ${marker} split to find both arms`).toBeGreaterThanOrEqual(
      2,
    );
    // The verb block is the last `ifeq`; its two halves straddle the `else`.
    const verbs = armed.at(-1)!;
    const [launchd, systemd] = verbs.split(/^else$/m) as [string, string];
    expect(launchd, "the first arm should be the launchd one").toContain("launchctl");
    expect(systemd, "the second arm should be the systemd one").toContain("systemctl");

    for (const [arm, src] of [
      ["launchd", launchd],
      ["systemd", systemd],
    ] as const) {
      for (const verb of ["start", "stop", "status", "logs"]) {
        expect(src, `${arm}'s \`${verb}\` skips assert-service-mgr`).toMatch(
          new RegExp(`^${verb}: assert-service-mgr `, "m"),
        );
      }
      // `uninstall` gets it transitively, via `stop`.
      expect(src, `${arm}'s \`uninstall\` should reach it via stop`).toMatch(
        /^uninstall: stop /m,
      );
    }
  });
});

describe("the serve job's PATH (round-12 PR A, fix round 1)", () => {
  test("the plist puts Homebrew on PATH, where gh lives on macOS", () => {
    const env = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(PLIST_BODY);
    expect(env).not.toBeNull();
    const path = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(env![1]!);
    expect(path?.[1]?.split(":")).toEqual(
      expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]),
    );
  });
});

describe("the laptop's confirm-export job", () => {
  const EXPORT = readFileSync(join(DEPLOY, "com.rune.agent-usage-confirm-export.plist"), "utf8").replace(
    /<!--[\s\S]*?-->/g,
    "",
  );
  const args = [...EXPORT.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);

  test("it writes the export INSIDE the tree the push job rsyncs, under the name the mini reads", () => {
    const push = readFileSync(join(DEPLOY, "com.rune.agent-usage-push.plist"), "utf8");
    expect(push).toContain("/Users/rune/.claude/projects/ \\");
    expect(args).toContain("confirm-export");
    expect(args[args.indexOf("--out") + 1]).toBe("__HOME__/.claude/projects/.claude-usage-confirm-export.json");
    expect(MAIN_TS).toContain('case "confirm-export":');
  });

  test("every placeholder it carries is one install-confirm-export renders", () => {
    const placeholders = new Set(EXPORT.match(/__[A-Z_]+__/g));
    const recipe = /^install-confirm-export:[\s\S]*?(?=\n\n)/m.exec(MAKEFILE)![0];
    for (const p of placeholders) expect(recipe).toContain(`s#${p}#`);
    expect([...placeholders].sort()).toEqual(["__BUN__", "__CONFIG_PATH__", "__HOME__", "__LOGDIR__", "__REPO__"]);
  });
});
