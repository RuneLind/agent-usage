// The deployment's real addresses live in deploy/local.env (gitignored) and
// nowhere else. The Tailscale IP and the node names used to be RUNTIME DEFAULTS
// in the installer, the telemetry script and the capture scripts' fallback
// URLs, and a default that is wrong for the host running it fails silently --
// `make test` cannot see a heartbeat going to the wrong tailnet. So this test
// reads the files as text and pins the shape: no address default, a
// placeholder where a file is hand-installed, loopback where a fallback has to
// exist.
//
// AND IT MEASURES, because reading alone is not enough: `toContain(
// "deploy/local.env")` is satisfied by a COMMENT, so replacing the `. local.env`
// line with `true` would leave a text-only suite green. Every property below
// that a wrong edit could break silently is exercised by spawning the real
// script in a temp tree, not by grepping it.
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realTool } from "./capture-env.ts";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

// THE EXAMPLE SPELLINGS the docs and comments use for this deployment's
// addresses and node names. `\bexample-(mini|laptop)` has no trailing `\b`, so
// it also matches `example-laptop-otel`. Any of these reaching a runtime value
// is the failure this file exists to catch, at BOTH ends: not in a tracked
// file's default, and not accepted by the loader either -- a doc example
// copied into deploy/local.env is the obvious way for one to arrive.
const EXAMPLE_VALUES = [
  "100.64.0.10",
  "100.64.0.11",
  "192.168.0.10",
  "tailnet0000",
  "example-mini",
  "example-laptop",
  "example-laptop-otel",
] as const;
const KEYS = ["CLAUDE_USAGE_DASHBOARD_IP", "CLAUDE_USAGE_DASHBOARD_HOSTNAME",
  "CLAUDE_USAGE_OTEL_HOST_NAME", "CLAUDE_USAGE_DASHBOARD_PORT"] as const;
// The shape grid below runs over these; the port takes only a port, so it has
// its own test.
const ADDRESS_KEYS = KEYS.filter((k) => k !== "CLAUDE_USAGE_DASHBOARD_PORT");
const TOPOLOGY = /\b100\.64\.0\.\d+\b|\b192\.168\.0\.10\b|\btailnet0000\b|\bexample-(mini|laptop)/;

// ---------------------------------------------------------------------------
// Temp-tree rigs. Both spawn the REAL script out of a copy of deploy/, with
// HOME pointed inside the copy so nothing the script does before (or after) its
// guard can reach the real ~/.claude, and with every CLAUDE_USAGE_* variable of
// the ambient environment removed so the test says what the script sees.
// ---------------------------------------------------------------------------
// The plists installed by hand on a machine this Makefile never runs on. Kept in
// step with the Makefile's HAND_PLISTS, which the test below pins.
const HAND_PLISTS = [
  "com.rune.agent-usage-push.plist",
  "com.rune.agent-usage-push-work.plist",
  "com.rune.agent-usage-push-opencode.plist",
  "com.rune.agent-usage-reap.plist",
];
const DEPLOY_FILES = ["install-capture-scripts.sh", "enable-telemetry-macpro.sh", "local-env.sh"];

function deployTree(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, "deploy"));
  mkdirSync(join(dir, "home"));
  for (const f of DEPLOY_FILES) cpSync(join(ROOT, "deploy", f), join(dir, "deploy", f));
  return dir;
}

function cleanEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CLAUDE_USAGE_")) env[k] = v;
  }
  env.HOME = join(dir, "home");
  return { ...env, ...extra };
}

/** Run the installer in `dir`; `localEnv` is written verbatim (null = no file). */
function runInstaller(dir: string, localEnv: string | null, extra: Record<string, string> = {}) {
  const f = join(dir, "deploy/local.env");
  if (localEnv === null) rmSync(f, { force: true });
  else writeFileSync(f, localEnv);
  const r = Bun.spawnSync(["bash", join(dir, "deploy/install-capture-scripts.sh")], {
    env: cleanEnv(dir, extra),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/**
 * A PATH holding the ordinary userland MINUS curl, plus a curl that answers
 * instantly. enable-telemetry-macpro.sh probes the OTLP receiver before it does
 * anything else; without this the test would make a real 5 s outbound
 * connection to whatever address it is being handed, which is precisely the
 * thing the script is being tested for getting wrong.
 */
function binWithStubCurl(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "cat", "cp", "date", "dirname", "grep", "hostname", "id",
    "jq", "mkdir", "mktemp", "mv", "printf", "readlink", "rm", "sed", "tee", "tr", "uname"]) {
    const real = realTool(t);
    if (real) symlinkSync(real, join(bin, t));
  }
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nprintf 000\n", { mode: 0o755 });
  return bin;
}

describe("topology values live in deploy/local.env, never as defaults", () => {
  // The guard's own coverage. A list this regex does not match is a value that
  // can be reintroduced as a default with every assertion below still green.
  test("the TOPOLOGY guard matches every example value the docs use", () => {
    for (const v of EXAMPLE_VALUES) expect(v, `${v} is not covered by TOPOLOGY`).toMatch(TOPOLOGY);
  });

  test("deploy/local.env is gitignored, deploy/rendered/ too, and the example names every key", () => {
    const ig = read(".gitignore");
    expect(ig).toMatch(/^deploy\/local\.env$/m);
    expect(ig).toMatch(/^deploy\/rendered\/$/m);
    const ex = read("deploy/local.env.example");
    for (const k of ["CLAUDE_USAGE_DASHBOARD_IP", "CLAUDE_USAGE_DASHBOARD_HOSTNAME",
      "CLAUDE_USAGE_OTEL_HOST_NAME", "CLAUDE_USAGE_DASHBOARD_PORT"]) {
      expect(ex, `${k} missing from the example`).toMatch(new RegExp(`^${k}=`, "m"));
    }
    // The file is SOURCED as shell, so a value with a space in it runs its tail
    // as a command -- the loader cannot catch that, it happens before the loader
    // sees a value. Say so where the operator is typing.
    expect(ex, "the example does not say the file is sourced as shell").toContain("SOURCED AS SHELL");
    expect(ex, "the example does not show the hazard").toMatch(/runs `?host`? |runs its tail as a command/);
  });

  // THE VALUE PIPELINE, GENERATED. Patching one cell of this at a time leaves
  // a sibling uncovered -- fixing a CR-only value in the FILE says nothing about
  // a CR-only value in the ENVIRONMENT blanking a good file value. So this is
  // the cross product, and the reduction that makes it finite is stated rather
  // than assumed:
  //
  //   RESOLUTION (which source wins) depends only on whether the CLEANED value
  //   is empty, so its axis is five representative classes taken on BOTH
  //   sources: 5 x 5.
  //   VALIDATION (is the winner acceptable) depends only on the winning value,
  //   so every shape is taken on EACH source alone: 11 x 2.
  //
  // Every case exercises all four keys at once. The loader processes all four
  // in one call and only one of them had ever been tested.
  const SHAPES: Record<string, string> = {
    absent: "\u0000ABSENT",        // sentinel: the key is not set at all
    empty: "",
    crOnly: "\r",
    spacesOnly: "   ",
    valid: "10.1.1.1",
    trailingNewline: "10.1.1.1\n",
    trailingSpace: "10.1.1.1 ",
    leadingSpace: " 10.1.1.1",
    trailingCr: "10.1.1.1\r",
    scheme: "http://10.1.1.1/",
    embeddedSpace: "10.1.1.1 x",
    // Read from the example itself: a paraphrase would pin nothing about the
    // string an operator actually copies.
    bracket: read("deploy/local.env.example").match(/^CLAUDE_USAGE_DASHBOARD_IP="([^"]*)"/m)![1]!,
    equals: "a=b",
    docExample: "100.64.0.10",
    // A doc example is refused whatever its case, and as a dot- or
    // colon-delimited part of a longer value; a value that only shares a
    // prefix with one is not an example.
    docExampleCase: "Example-Mini",
    docExampleFqdn: "example-mini.tailnet0000.ts.net",
    docExampleWithPort: "100.64.0.10:8787",
    nearMissIp: "100.64.0.100",
    nearMissName: "example-minis",
    nearMissPrefix: "my-example-mini",
    // `:` separates IPv6 groups, not IPv4 octets: these four groups spell an
    // example's octets and are still a real address.
    ipv6Lookalike: "fd7a:115c:a1e0::100:64:0:10",
    docExampleV4Mapped: "::ffff:100.64.0.10",
  };
  const RESOLUTION_CLASSES = ["absent", "empty", "crOnly", "valid", "scheme"] as const;
  const ABSENT = SHAPES.absent!;

  // THE SPEC, stated independently of the implementation: clean, then the
  // environment wins if what is left is non-empty, then the winner must be a
  // usable address or node name and must not be a documentation example value.
  const clean = (v: string) => v.split("\r").join("");
  // Case ignored; an example counts when its `.` labels appear as a run of
  // the labels of one `:`-separated part of the value.
  const isDocExample = (v: string) =>
    v.toLowerCase().split(":").some((part) => {
      const labels = part.split(".");
      return EXAMPLE_VALUES.some((ex) => {
        const want = ex.split(".");
        for (let i = 0; i + want.length <= labels.length; i++) {
          if (want.every((w, j) => labels[i + j] === w)) return true;
        }
        return false;
      });
    });
  const expected = (fileRaw: string, envRaw: string) => {
    const f = fileRaw === ABSENT ? undefined : clean(fileRaw);
    const e = envRaw === ABSENT ? undefined : clean(envRaw);
    const v = e !== undefined && e !== "" ? e : (f ?? "");
    if (v !== "" && !/^[A-Za-z0-9._:-]+$/.test(v)) {
      return { rc: 1, why: /not a usable address or node name/ };
    }
    if (v !== "" && isDocExample(v)) {
      return { rc: 1, why: /DOCUMENTATION EXAMPLE VALUE/ };
    }
    return { rc: 0, resolved: v };
  };

  function runPipeline(fileRaw: string, envRaw: string) {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-pipe-"));
    try {
      mkdirSync(join(dir, "deploy"));
      cpSync(join(ROOT, "deploy/local-env.sh"), join(dir, "deploy/local-env.sh"));
      if (fileRaw !== ABSENT) {
        // Single-quoted so a value with a space or a bracket reaches the LOADER
        // rather than dying as shell. The UNQUOTED shape is what the example
        // file has to survive; "...is still valid shell" covers that.
        writeFileSync(join(dir, "deploy/local.env"),
          ADDRESS_KEYS.map((k) => k + "='" + fileRaw + "'").join("\n") + "\n");
      }
      const probe = join(dir, "probe.sh");
      writeFileSync(probe,
        '. "' + join(dir, "deploy/local-env.sh") + '"\n' +
        'agent_usage_load_local_env "' + dir + '" && rc=0 || rc=$?\n' +
        "printf 'rc[%s]' \"$rc\"\n" +
        ADDRESS_KEYS.map((k) => "printf ' " + k + "[%s]' \"${" + k + "-<unset>}\"").join("\n") + "\n" +
        "printf ' locals[%s%s%s%s%s]' \"${k+k}\" \"${pre+pre}\" \"${v+v}\" \"${lv+lv}\" \"${bad+bad}\"\n");
      const e = cleanEnv(dir);
      if (envRaw !== ABSENT) for (const k of ADDRESS_KEYS) e[k] = envRaw;
      const r = Bun.spawnSync(["bash", probe], { env: e, stdout: "pipe", stderr: "pipe" });
      return { out: r.stdout.toString(), err: r.stderr.toString() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function assertPipeline(fileShape: string, envShape: string) {
    const fileRaw = SHAPES[fileShape]!;
    const envRaw = SHAPES[envShape]!;
    const want = expected(fileRaw, envRaw);
    const { out, err } = runPipeline(fileRaw, envRaw);
    expect(out, "file=" + fileShape + " env=" + envShape + "\n" + err).toContain("rc[" + want.rc + "]");
    expect(out, "file=" + fileShape + " env=" + envShape + ": a loader variable outlived the call").toContain("locals[]");
    if (want.rc !== 0) {
      // The REASON, not just the status: a guard that refuses for an unrelated
      // reason keeps a status-only assertion green.
      expect(err, "file=" + fileShape + " env=" + envShape + " refused for the wrong reason").toMatch(want.why!);
      return;
    }
    // tsc cannot narrow the union on `rc`, and a case that forgot its expected
    // value must fail loudly rather than compare against undefined.
    expect(want.resolved, 'the case has no expected value').toBeDefined();
    for (const k of ADDRESS_KEYS) {
      const m = out.match(new RegExp(k + "\\[([^\\]]*)\\]"));
      const got = m![1] === "<unset>" ? "" : m![1]!;
      expect(got, "file=" + fileShape + " env=" + envShape + " key=" + k).toBe(want.resolved ?? "");
    }
  }

  describe("the value pipeline, every shape on each source", () => {
    for (const shape of Object.keys(SHAPES)) {
      test(shape + " in the file alone", () => assertPipeline(shape, "absent"));
      test(shape + " in the environment alone", () => assertPipeline("absent", shape));
    }
  });

  describe("the value pipeline, which source wins", () => {
    for (const f of RESOLUTION_CLASSES) {
      for (const e of RESOLUTION_CLASSES) {
        // absent x absent is already the first case of the shape grid above.
        if (f === "absent" && e === "absent") continue;
        test("file=" + f + " env=" + e, () => assertPipeline(f, e));
      }
    }
  });

  // `cp deploy/local.env.example deploy/local.env` is a documented step, so an
  // example that carried working-looking addresses as VALUES would make
  // following the step and rendering produce `http://100.64.0.10:8787` in a
  // plist that is then copied to the other host and loaded by launchd.
  // Best-effort, silent, and the exact class this file exists to kill. Two
  // ends: the example carries no usable value, and the loader refuses one if it
  // arrives anyway.
  test("deploy/local.env.example carries no usable value, and is still valid shell", () => {
    const ex = read("deploy/local.env.example");
    for (const line of ex.split("\n")) {
      if (!/^CLAUDE_USAGE_/.test(line)) continue;
      const v = line.slice(line.indexOf("=") + 1);
      expect(v, `${line} is a usable value; the example must not be`).toMatch(/[<>]/);
    }
    // ...AND it still sources. The file is `.`-sourced, so unquoted `<` and `>`
    // are redirections and an apostrophe opens a quote: for one commit the
    // documented `cp local.env.example local.env` died on a bash syntax error
    // naming neither the placeholder nor this file, and the loader -- which is
    // what is supposed to refuse them, by name, with the reason -- never ran.
    const r = Bun.spawnSync(["bash", "-c", `set -e; . "${join(ROOT, "deploy/local.env.example")}"`],
      { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, `the example is not valid shell:\n${r.stderr.toString()}`).toBe(0);
  });

  test("the loader refuses a documentation example value at runtime", () => {
    const dir = deployTree("agent-usage-env-example-");
    try {
      for (const v of EXAMPLE_VALUES) {
        const r = runInstaller(dir, `CLAUDE_USAGE_DASHBOARD_IP=${v}\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\n`);
        expect(r.code, `${v} was accepted:\n${r.out}`).not.toBe(0);
        expect(r.err, `${v} was refused without saying why`).toContain(v);
      }
      // ...and the copy-the-example path, end to end.
      cpSync(join(ROOT, "deploy/local.env.example"), join(dir, "deploy/local.env"));
      const r = Bun.spawnSync(["bash", join(dir, "deploy/install-capture-scripts.sh")], {
        env: cleanEnv(dir), stdout: "pipe", stderr: "pipe",
      });
      expect(r.exitCode, "an unedited copy of the example was accepted").not.toBe(0);
      // FOR THE RIGHT REASON. Asserting only "non-zero" was satisfied by the
      // syntax error an unquoted example produced, so the assertion stayed
      // green with every guard in the loader removed.
      expect(r.stderr.toString(), "refused, but not by the loader").toMatch(
        /is not a usable address or node name|is a DOCUMENTATION EXAMPLE VALUE/);
      expect(r.stderr.toString(), "the refusal does not name the key").toContain("CLAUDE_USAGE_DASHBOARD_IP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The loader EXPORTS, and that is load-bearing rather than tidy:
  // enable-telemetry-macpro.sh spawns install-capture-scripts.sh as a CHILD, and
  // the child re-loads the file for itself -- so without the export the parent's
  // environment-wins decision does not reach it.
  test("the loader exports, so a child process sees the resolved values", () => {
    const dir = deployTree("agent-usage-env-export-");
    try {
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=10.4.4.4\nAGENT_USAGE_STRAY=leaked\n");
      mkdirSync(join(dir, "nowhere-with-a-bad-value/deploy"), { recursive: true });
      writeFileSync(join(dir, "nowhere-with-a-bad-value/deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=http://nope/\n");
      const script = join(dir, "probe.sh");
      writeFileSync(script,
        `. "${join(dir, "deploy/local-env.sh")}"\n` +
        `agent_usage_load_local_env "${dir}"\n` +
        `bash -c 'printf "child sees [%s] stray [%s] port[%s]" "\${CLAUDE_USAGE_DASHBOARD_IP:-}" "\${AGENT_USAGE_STRAY:-}" "\${CLAUDE_USAGE_DASHBOARD_PORT+SET}"'\n` +
        `printf " leftovers[%s]" "$(set | grep -c \'^_agent_usage_env_\' || true)"\n` +
        // The refusal goes in a subshell with the four keys UNSET. Without that
        // the first call's exported value wins over the bad file by design, no
        // refusal happens, and both assertions below pass on anything -- which
        // is how the first version of this probe read green against a loader
        // that had no cleanup at all.
        `( unset CLAUDE_USAGE_DASHBOARD_IP CLAUDE_USAGE_DASHBOARD_HOSTNAME CLAUDE_USAGE_OTEL_HOST_NAME CLAUDE_USAGE_DASHBOARD_PORT\n` +
        `  agent_usage_load_local_env "${dir}/nowhere-with-a-bad-value" && rc=0 || rc=$?\n` +
        `  printf " refusal-rc[%s] after-refusal[%s]" "$rc" "$(set | grep -c \'^_agent_usage_env_\' || true)" )\n`);
      const r = Bun.spawnSync(["bash", script], { env: cleanEnv(dir), stdout: "pipe", stderr: "pipe" });
      expect(r.stdout.toString(), r.stderr.toString()).toContain("child sees [10.4.4.4]");
      // ...and ONLY the four keys it owns. `set -a` around the source exported
      // whatever else the operator had put in the file, and made the explicit
      // export above dead code at the same time.
      expect(r.stdout.toString(), "an unowned variable leaked into the child").toContain("stray []");
      // A key with no value stays UNSET rather than exported empty: exporting it
      // as "" turns an absence a caller could test for into a present-but-blank.
      expect(r.stdout.toString(), "an empty key was exported anyway").toContain("port[]");
      // And the capture temporaries do not survive the call -- on either path.
      // They were dropped only on success, so a refusal left four in the shell.
      expect(r.stdout.toString()).toContain("leftovers[0]");
      expect(r.stdout.toString(), "a refusal left its temporaries behind").toContain("after-refusal[0]");
      // The refusal's status has to survive the cleanup wrapper. Under the three
      // callers' `set -e` the inner function's non-zero return aborts before the
      // wrapper returns at all, so a wrapper that swallowed the status would be
      // invisible there -- and visible to any caller that guards the call.
      expect(r.stdout.toString(), "the wrapper swallowed the refusal's status").toContain("refusal-rc[1]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // An EMPTY environment variable does not override the file. Stated as the rule
  // everywhere the rule is stated, and pinned here, because "the environment
  // wins" read unconditionally would make a lookup that returned nothing blank
  // the deployment's address.
  test("an EMPTY environment variable does not override the file", () => {
    const dir = deployTree("agent-usage-env-empty-");
    try {
      const r = runInstaller(dir, "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\n",
        { CLAUDE_USAGE_DASHBOARD_IP: "" });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("heartbeat  -> http://10.9.9.9:8787/api/heartbeat");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // THE CLASS the rename produced. The author's checkouts keep the directory
  // name `claude-usage` (README says why), and the tree's paths and rendered
  // names spell it that way, so an `agent-usage` in a PATH, in a value
  // the dashboard renders, or in the name of an artifact another repo owns is
  // wrong. Hand sweeps miss members of this class, and a guard that exempts by
  // FILE PATH (testing its allowlist against the whole `git grep` output line)
  // exempts everything in an allowed file.
  //
  // So the guard is a PREDICATE over one line, and the predicate is tested
  // against known-bad and known-good lines BEFORE it is pointed at the tree.
  // That is the control: a predicate that matches nothing, or an allowlist that
  // swallows everything, reports a clean tree either way and only a fixture can
  // tell the difference.
  //
  // The allowlist is the two things that legitimately carry the new name after
  // a `/`: the directories that really do move with the rename (the log dir,
  // the XDG state dir) plus the GitHub repo, and the job basenames.
  const PATH_USE = /([A-Za-z0-9_.~{}-]*)\/agent-usage([^\s`"':]*)/g;
  // The path segment BEFORE `/agent-usage` that makes the use legitimate: the two
  // directories that genuinely move with the rename, and the GitHub repo.
  const OWNER_ALLOWED = /(Logs|state|state\}|RuneLind)$/;
  // A job BASENAME, which is followed by `.`, `-`, or the end of the path.
  // Never by `/`: that would make it a DIRECTORY, i.e. a checkout named after
  // the job, which is exactly what this guard is for. The rule used to test the
  // suffix alone and exempted `/Users/rune/work/agent-usage-serve/src` anywhere.
  const SUFFIX_ALLOWED = /^-(serve|push|reap|sync|confirm-export)([.\-]|$)/;
  // The two stamp dirs the capture scripts create and read themselves, and the
  // GNOME QA screenshots, allowed only UNDER $TMPDIR or /tmp: `-hb-<uid>` cannot be told from a checkout called
  // `agent-usage-hb-notes` by its shape alone, so the OWNER is what distinguishes
  // them. (A `/tmp/agent-usage-*.log` glob was allowlisted here too, for one
  // historical Makefile comment whose own point was that the file may be owned
  // by another user. The comment was reworded; the exemption is gone.)
  const STAMP_ALLOWED = /^-(hb-|attn-|gnome[-.])/;
  const STAMP_OWNER = /tmp\}?$/;
  // Values the dashboard renders, and artifacts another repo owns (verified
  // read-only against ~/source/private/netgate-monitoring: the file is
  // scrape.d/claude-usage.yml and its job_name is claude-usage). Only shapes
  // the PATH pattern cannot see -- `source/private/agent-usage` was here too and is
  // covered by the pattern (owner `private`); its mutant survived, so it is out.
  const BAD_IDIOMS = ["agent-usage \u00b7 mini", "read `agent-usage`", 'read "agent-usage"', "`agent-usage` at up to",
    "agent-usage-pr2", "scrape.d/agent-usage", "`agent-usage` target",
    // Recorded references to the OLD repo, its merges and its checkouts' files,
    // which the rename keeps verbatim (found by review: each was renamed once).
    "agent-usage;", "agent-usage merges", "agent-usage.bak", "against `agent-usage`",
    "key to agent-usage", "keys the row to agent-usage", "agent-usage-live-agents-nesting-v2",
    "agent-usage https://github.com/RuneLind/claude-usage/pull/", "/tmp/agent-usage-serve.",
    "com.rune.agent-usage-sync.plist.disabled",
    // The dashboard's own project row, which renders the kept checkout name.
    "reads `agent-usage`", 'project: "agent-usage"', 'title: "agent-usage"',
    'project).toBe("agent-usage")',
  ];

  function violatesRenameRule(line: string): boolean {
    for (const i of BAD_IDIOMS) if (line.includes(i)) return true;
    for (const m of line.matchAll(PATH_USE)) {
      const owner = m[1] ?? "";
      const suffix = m[2] ?? "";
      if (OWNER_ALLOWED.test(owner)) continue;
      if (SUFFIX_ALLOWED.test(suffix)) continue;
      if (STAMP_ALLOWED.test(suffix) && STAMP_OWNER.test(owner)) continue;
      return true;
    }
    return false;
  }

  // A REFUSAL LEAVES NOTHING BEHIND. The rejected value used to stay in the
  // caller's shell, where it won as the "environment" value on the next call --
  // so `agent_usage_load_local_env "$A" || agent_usage_load_local_env "$B"` could never
  // reach B, which is the one use the cleanup exists for.
  test("a refused source does not poison the next one", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-second-"));
    try {
      for (const [sub, val] of [["bad", "http://bad/"], ["good", "10.2.2.2"]] as const) {
        mkdirSync(join(dir, sub, "deploy"), { recursive: true });
        cpSync(join(ROOT, "deploy/local-env.sh"), join(dir, sub, "deploy/local-env.sh"));
        writeFileSync(join(dir, sub, "deploy/local.env"), `CLAUDE_USAGE_DASHBOARD_IP=${val}\n`);
      }
      const probe = join(dir, "probe.sh");
      writeFileSync(probe,
        `. "${join(dir, "bad/deploy/local-env.sh")}"\n` +
        `agent_usage_load_local_env "${join(dir, "bad")}" || agent_usage_load_local_env "${join(dir, "good")}"\n` +
        `printf 'final[%s]' "\${CLAUDE_USAGE_DASHBOARD_IP-<unset>}"\n`);
      const r = Bun.spawnSync(["bash", probe], { env: cleanEnv(dir), stdout: "pipe", stderr: "pipe" });
      expect(r.stdout.toString(), r.stderr.toString()).toContain("final[10.2.2.2]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A refusal puts the caller's values back: the value itself, and whether the
  // key was set at all. NOT the export attribute -- see the note in
  // deploy/local-env.sh for why that attempt was removed rather than repaired.
  test("a refusal restores the value and the unset-ness", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-restore-"));
    try {
      mkdirSync(join(dir, "deploy"));
      cpSync(join(ROOT, "deploy/local-env.sh"), join(dir, "deploy/local-env.sh"));
      // IP is valid and gets exported; the LATER key is what refuses.
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_HOSTNAME=http://bad/\n");
      const probe = join(dir, "probe.sh");
      writeFileSync(probe,
        `. "${join(dir, "deploy/local-env.sh")}"\n` +
        `CLAUDE_USAGE_DASHBOARD_IP=9.9.9.9\n` +
        `agent_usage_load_local_env "${dir}" || true\n` +
        `printf 'value[%s]' "$CLAUDE_USAGE_DASHBOARD_IP"\n` +
        `printf ' otel[%s]' "\${CLAUDE_USAGE_OTEL_HOST_NAME-<unset>}"\n`);
      const r = Bun.spawnSync(["bash", probe], { env: cleanEnv(dir), stdout: "pipe", stderr: "pipe" });
      const out = r.stdout.toString();
      expect(out, r.stderr.toString()).toContain("value[9.9.9.9]");
      // A key the caller never had must come back UNSET, not set-to-empty.
      expect(out, "a refusal left a key the caller never had").toContain("otel[<unset>]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the rename guard tells a violation from a legitimate use", () => {
    // Every one of these has actually been in the tree, or is the shape that
    // slipped past a previous version of this guard.
    const MUST_FLAG = [
      "docs/x.md:1:   printf '%s' | /ABS/PATH/agent-usage/scripts/capture-ratelimits.sh",
      "src/store.ts:1:   * prefix of the base's (`agent-usage-pr2`, `agent-usage2`)",
      "docs/x.md:1:> In ~/source/private/agent-usage (or wherever the repo is",
      "docs/x.md:1:The checkout lives at ~/source/private/agent-usage",              // end of line
      "docs/x.md:1:See `~/source/private/agent-usage` for the tree.",                 // before a backtick
      "deploy/agent-usage-serve.service:1:# runs out of /Users/rune/source/private/agent-usage/src/main.ts",
      "deploy/x.plist:1:  Logs: ~/Library/Logs/agent-usage/agent-usage-push.log (checkout: /Users/rune/source/private/agent-usage/deploy)",
      "deploy/ROLLOUT-metrics.md:1:1. Merge the scrape-job PR (`scrape.d/agent-usage.yml`).",
      "docs/dashboard.md:1:three - `agent-usage \u00b7 mini` on a session, the project path",
      "docs/x.md:1:the checkout at /tmp/agent-usage/scripts, which is not a stamp dir",
      // REGEX-ONLY fixtures: these carry no BAD_IDIOMS substring, so they fail
      // unless the PATH PATTERN itself covers them. Without them the idiom list
      // masks the pattern -- and it did: a pattern demanding a delimiter after
      // `agent-usage` survives its mutant without these. How many there are is
      // ASSERTED below, not written here.
      "docs/x.md:1:the checkout lives at /Users/rune/work/agent-usage",
      "docs/x.md:1:See `/Users/rune/work/agent-usage` for the tree.",
      "docs/x.md:1:run it from /Users/rune/work/agent-usage, not from a worktree",
      // A violation joined to an ALLOWED use with no whitespace between them --
      // the shape every scp target and log-path pair in this tree already has.
      "docs/x.md:1:see ~/Library/Logs/agent-usage/a:/Users/rune/work/agent-usage",
      // A checkout DIRECTORY named after a job. The suffix allowlist was
      // owner-blind, so each of these was exempt anywhere in the tree.
      "docs/x.md:1:the checkout at /Users/rune/work/agent-usage-serve/src",
      "docs/x.md:1:the checkout at /Users/rune/work/agent-usage-hb-notes/src",
      "docs/x.md:1:the checkout at /Users/rune/work/agent-usage-attn/src",
      "docs/x.md:1:the checkout at /Users/rune/work/agent-usage-gnome/src",
      // The glob whose exemption was removed: a `/tmp/agent-usage-*` path in prose
      // now has to be reworded, which is what the Makefile comment it was
      // added for did.
      "Makefile:1:# a stray `/tmp/agent-usage-*.log` owned by another user would make",
      "src/liveview.ts:1:  // three rows in a row read `agent-usage`, at up to 20ch each",
      // The dashboard's own row, rendered from the kept checkout name.
      "docs/testing.md:1:The dashboard's own row reads `agent-usage` on these machines.",
      "test/format.test.ts:1:    expect(row.project).toBe(\"agent-usage\")",
      "test/webclient.test.ts:1:      project: \"/x\", title: \"agent-usage\",",
    ];
    const MUST_ALLOW = [
      "Makefile:1:\t@echo \"output in $(LOGDIR)/agent-usage-confirm-export.{out,err}.log\"",
      "desktop/gnome/qa.js:1:    const file = Gio.File.new_for_path('/tmp/agent-usage-gnome.png');",
      "deploy/x.plist:1:  Logs: ~/Library/Logs/agent-usage/agent-usage-reap.err.log",
      "src/reaper.ts:1:  \"agent-usage\",",
      "scripts/reap-sessions.sh:1:REG_DIR=\"${X:-$HOME/.local/state/agent-usage/sessions}\"",
      "scripts/ensure-serve.sh:1:  *) STATE=\"${XDG_STATE_HOME:-$HOME/.local/state}/agent-usage\" ;;",
      "test/planrollup.test.ts:1:      repoUrls: { [LINKED_REPO]: \"RuneLind/agent-usage\" },",
      "deploy/README.md:1:| `agent-usage-serve.service` | a Linux dashboard host |",
      "Makefile:1:\t$(LOGDIR)/agent-usage-serve.out.log",
      "test/store.test.ts:1:  dir = mkdtempSync(join(tmpdir(), \"agent-usage-store-\"));",
      "deploy/x.plist:1:  <string>com.rune.agent-usage-reap</string>",
      "scripts/capture-session-heartbeat.sh:1:STAMP_DIR=\"${X:-${TMPDIR:-/tmp}/agent-usage-hb-$(id -u)}\"",
      "scripts/capture-needs-attention.sh:1:STAMP_DIR=\"${X:-${TMPDIR:-/tmp}/agent-usage-attn-$(id -u)}\"",
      "Makefile:1:\t@rm -f /tmp/agent-usage-hb-$(id -u)/stale",
      "docs/cross-machine.md:1:  scp rune@x:/Users/rune/source/private/claude-usage/deploy/rendered/com.rune.agent-usage-push.plist",
    ];
    // BOTH ARMS have to be exercised, and by more than one fixture each, or the
    // block degrades to "the idiom list fired" without anyone noticing.
    const regexOnly = MUST_FLAG.filter((l) => !BAD_IDIOMS.some((i) => l.includes(i)));
    expect(regexOnly.length, "too few fixtures exercise the path pattern alone").toBeGreaterThanOrEqual(5);
    expect(MUST_FLAG.length - regexOnly.length, "no fixture exercises the idiom list").toBeGreaterThanOrEqual(2);
    for (const l of MUST_FLAG) expect(violatesRenameRule(l), `not flagged: ${l}`).toBe(true);
    for (const l of MUST_ALLOW) expect(violatesRenameRule(l), `wrongly flagged: ${l}`).toBe(false);
  });

  test("no tracked source spells a path, a rendered name, or a foreign artifact `agent-usage`", () => {
    const r = Bun.spawnSync(["git", "grep", "-n", "-F", "-e", "agent-usage",
      "--", ":(exclude)test/local-env.test.ts"], { cwd: ROOT, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    // rc 0 (found) or 1 (none); anything else is git refusing the command, which
    // would otherwise read as a clean tree.
    expect([0, 1], `git grep failed: ${r.stderr.toString()}`).toContain(r.exitCode);
    const lines = r.stdout.toString().split("\n").filter(Boolean);
    // THE CONTROL ON THE POPULATION. A count floor is not one: `deploy/` alone
    // clears any round number while `src/`, `docs/`, `scripts/`, `test/` and the
    // Makefile silently stop being swept, which a pathspec typo does in one
    // character. Assert the areas instead -- each really does contain the name.
    const areas = ["src/", "test/", "docs/", "deploy/", "scripts/", "Makefile"];
    for (const a of areas) {
      expect(lines.some((l) => l.startsWith(a)), `the sweep read nothing under ${a}`).toBe(true);
    }
    const bad = lines.filter(violatesRenameRule);
    expect(bad.join("\n"), `the tree's checkout paths and rendered names spell claude-usage (README says why), and other repos own their own names:\n${bad.join("\n")}`).toBe("");
  });

  test("the installer and the telemetry script carry no address default", () => {
    for (const f of ["deploy/install-capture-scripts.sh", "deploy/enable-telemetry-macpro.sh"]) {
      const s = read(f);
      expect(s, `${f} still carries a topology default`).not.toMatch(TOPOLOGY);
    }
  });

  // ONE loader, three callers. Three implementations disagree about "a value in
  // the environment wins over the file"; this pins that there is one.
  test("all three callers load local.env through deploy/local-env.sh", () => {
    const loader = read("deploy/local-env.sh");
    expect(loader).toContain("agent_usage_load_local_env");
    for (const f of ["deploy/install-capture-scripts.sh", "deploy/enable-telemetry-macpro.sh", "Makefile"]) {
      const s = read(f);
      expect(s, `${f} does not source deploy/local-env.sh`).toContain("deploy/local-env.sh");
      expect(s, `${f} does not call the loader`).toContain("agent_usage_load_local_env");
    }
    // ...and nobody sources the values file behind the loader's back.
    for (const f of ["deploy/install-capture-scripts.sh", "deploy/enable-telemetry-macpro.sh"]) {
      expect(read(f), `${f} still sources local.env directly`).not.toMatch(/^\s*\.\s+"?\$\{?REPO\}?\/deploy\/local\.env/m);
    }
  });

  test("the hand-installed plists carry __DASHBOARD_IP__ and the Makefile renders it", () => {
    for (const p of HAND_PLISTS.map((n) => `deploy/${n}`)) {
      const s = read(p);
      // EXACTLY ONCE. A second occurrence in the file's own PROSE (explaining
      // what the placeholder is) is rewritten by the render sed too, so the real
      // address lands in a comment of the file that is scp'd to the other host.
      expect(count(s, "__DASHBOARD_IP__"), `${p} must carry the placeholder exactly once`).toBe(1);
      expect(s, `${p} still carries an address`).not.toMatch(TOPOLOGY);
    }
    const mk = read("Makefile");
    expect(mk).toMatch(/^render-hand-plists:/m);
    expect(mk, "the Makefile renders a different plist set").toContain(`HAND_PLISTS := ${HAND_PLISTS.join(" ")}`);
    expect(mk).toContain("__DASHBOARD_IP__");
  });

  test("the capture scripts fall back to loopback, not to a tailnet address", () => {
    for (const f of [
      "scripts/capture-hook-event.sh",
      "scripts/capture-needs-attention.sh",
      "scripts/capture-session-heartbeat.sh",
      "scripts/reap-sessions.sh",
    ]) {
      const s = read(f);
      expect(s, `${f} has no loopback fallback`).toMatch(/:-http:\/\/127\.0\.0\.1:8787/);
      expect(s, `${f} still carries a topology address`).not.toMatch(TOPOLOGY);
    }
  });

  // The reaper recipe the installer PRINTS is the only instruction anyone
  // follows for that job. MEASURED, both arms. A recipe naming the UNRENDERED
  // plist, which carries __DASHBOARD_IP__, would have launchd load a reaper
  // aimed at a host that does not resolve and, being best-effort, say nothing.
  // And WHERE it is
  // rendered depends on whether this checkout has the addresses at all, which
  // only the running installer knows: printing one arm unconditionally is how
  // this recipe and the plists' own install blocks came to disagree.
  test("the printed reaper recipe names the RENDERED plist, from whichever source this host has", () => {
    const dir = deployTree("agent-usage-env-recipe-");
    try {
      const withFile = runInstaller(dir, "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\n");
      expect(withFile.code, withFile.err).toBe(0);
      expect(withFile.out, "the recipe copies the unrendered plist").toContain("deploy/rendered/com.rune.agent-usage-reap.plist");
      expect(withFile.out, "the recipe does not say how to produce it").toContain("make render-hand-plists");
      expect(withFile.out).not.toMatch(/cp \S*\/deploy\/com\.rune\.agent-usage-reap\.plist/);

      expect(withFile.out, "the recipe does not pass the address it resolved")
        .toContain("CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9 CLAUDE_USAGE_DASHBOARD_PORT=8787 make render-hand-plists");

      // NO local.env, values from the environment -- which `make
      // render-hand-plists` handles perfectly well. The recipe must be the same
      // one, carrying the value this run resolved, rather than an `scp` from a
      // host whose address, path and username it would have to guess.
      const noFile = runInstaller(dir, null, {
        CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7", CLAUDE_USAGE_DASHBOARD_HOSTNAME: "not-this-host",
      });
      expect(noFile.code, noFile.err).toBe(0);
      expect(noFile.out).toContain("CLAUDE_USAGE_DASHBOARD_IP=10.7.7.7 CLAUDE_USAGE_DASHBOARD_PORT=8787 make render-hand-plists");
      expect(noFile.out).toContain("deploy/rendered/com.rune.agent-usage-reap.plist");
      expect(noFile.out, "the recipe scp'd from a guessed host").not.toContain("scp rune@");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // README and CLAUDE.md are where someone lands first; neither mentioned the
  // one file without which the installer now refuses to run at all.
  test("README.md and CLAUDE.md name deploy/local.env, not only the example", () => {
    for (const f of ["README.md", "CLAUDE.md"]) {
      // The `.example` spelling CONTAINS the real one, so a naive toContain
      // passes on a file that only ever names the template. Strike the example
      // out first and assert on what is left.
      const withoutExample = read(f).split("deploy/local.env.example").join("<example>");
      expect(withoutExample, `${f} names only deploy/local.env.example`).toContain("deploy/local.env");
    }
  });

  // MEASURED, not read.
  test("the installer refuses when neither local.env nor the env supplies the values", () => {
    const dir = deployTree("agent-usage-env-");
    try {
      const r = runInstaller(dir, null);
      expect(r.code).toBe(1);
      expect(r.err).toContain("CLAUDE_USAGE_DASHBOARD_IP");
      expect(r.err).toContain("deploy/local.env");
      expect(existsSync(join(dir, "home/.claude"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // `toContain("deploy/local.env")` is satisfied by the comments; the property
  // whose loss breaks the feature on both machines -- that the file's values are
  // actually READ -- needs a run.
  // The hostname is deliberately not this host, so the installer takes the
  // remote branch and prints the IP it resolved.
  test("the installer takes its values from local.env when the environment has none", () => {
    const dir = deployTree("agent-usage-env-file-");
    try {
      const r = runInstaller(dir, "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\n");
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("heartbeat  -> http://10.9.9.9:8787/api/heartbeat");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A caller that passes these explicitly must not have the file overwrite
  // them.
  test("a value in the environment wins over local.env (installer: ip, hostname and port)", () => {
    const dir = deployTree("agent-usage-env-envwins-");
    try {
      const r = runInstaller(
        dir,
        "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\nCLAUDE_USAGE_DASHBOARD_PORT=9999\n",
        {
          CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7",
          CLAUDE_USAGE_DASHBOARD_HOSTNAME: "also-not-this-host",
          CLAUDE_USAGE_DASHBOARD_PORT: "8080",
        },
      );
      expect(r.code, r.err).toBe(0);
      expect(r.out, "the environment's IP did not win").toContain("http://10.7.7.7:8080/api/heartbeat");
      expect(r.out, "the file's IP or port survived").not.toContain("10.9.9.9");
      expect(r.out).not.toContain(":9999");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A local.env saved from an editor that writes CRLF yields
  // `http://10.9.9.9<CR>:8787/...` -- a URL curl fails on with an unreadable
  // message. That is the silent-wrong-address class this file exists to kill,
  // arriving through deploy/local.env itself.
  test("a CRLF local.env does not put a carriage return in the URL", () => {
    const dir = deployTree("agent-usage-env-crlf-");
    try {
      const r = runInstaller(dir, "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\r\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\r\n");
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("heartbeat  -> http://10.9.9.9:8787/api/heartbeat");
      expect(r.out, "a carriage return reached the output").not.toContain("\r");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Shape, not just presence: a value that cannot be an address or a node name
  // is refused where it is loaded, naming the key, rather than travelling into
  // a URL and failing somewhere unrecognisable.
  test("a value that cannot be an address or a node name is refused by name", () => {
    const dir = deployTree("agent-usage-env-shape-");
    try {
      const r = runInstaller(dir, 'CLAUDE_USAGE_DASHBOARD_IP="http://10.9.9.9/"\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\n');
      expect(r.code, r.out).not.toBe(0);
      expect(r.err).toContain("CLAUDE_USAGE_DASHBOARD_IP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a value in the environment wins over local.env (telemetry script)", () => {
    const dir = deployTree("agent-usage-env-tel-");
    try {
      writeFileSync(join(dir, "deploy/local.env"),
        "CLAUDE_USAGE_DASHBOARD_IP=10.9.9.9\nCLAUDE_USAGE_DASHBOARD_HOSTNAME=not-this-host\nCLAUDE_USAGE_OTEL_HOST_NAME=from-the-file\n");
      const bin = binWithStubCurl(dir);
      const r = Bun.spawnSync(["bash", join(dir, "deploy/enable-telemetry-macpro.sh")], {
        env: cleanEnv(dir, {
          PATH: bin,
          CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7",
          CLAUDE_USAGE_OTEL_HOST_NAME: "from-the-environment",
        }),
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(out, "the environment's IP did not win").toContain("http://10.7.7.7:4318");
      expect(out).not.toContain("10.9.9.9");
      const settings = JSON.parse(readFileSync(join(dir, "home/.claude/settings.json"), "utf8"));
      expect(settings.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://10.7.7.7:4318");
      expect(settings.env.OTEL_RESOURCE_ATTRIBUTES).toBe("host.name=from-the-environment");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Also measured: the render target, in a temp tree with its own local.env.
  test("make render-hand-plists renders every hand-installed plist from local.env and refuses an unrendered placeholder", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-render-"));
    try {
      cpSync(join(ROOT, "Makefile"), join(dir, "Makefile"));
      mkdirSync(join(dir, "deploy"));
      for (const p of [...HAND_PLISTS, "local-env.sh"]) {
        cpSync(join(ROOT, "deploy", p), join(dir, "deploy", p));
      }
      const render = (env: Record<string, string> = {}) =>
        Bun.spawnSync(["make", "-C", dir, "render-hand-plists"], { env: { ...cleanEnv(dir), ...env }, stdout: "pipe", stderr: "pipe" });

      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=100.64.0.99\n");
      const r = render();
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      for (const p of HAND_PLISTS) {
        const out = readFileSync(join(dir, "deploy/rendered", p), "utf8");
        // Exactly once: the prose occurrence the sed used to rewrite as well put
        // the real address into a comment of a file that leaves this machine.
        expect(count(out, "100.64.0.99"), `${p} carries the address more than once`).toBe(1);
        expect(out).not.toContain("__DASHBOARD_IP__");
      }
      // The value the mini needs is the one thing the file must not lack.
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_HOSTNAME=x\n");
      const r2 = render();
      expect(r2.exitCode).not.toBe(0);
      expect(r2.stderr.toString()).toContain("CLAUDE_USAGE_DASHBOARD_IP");
      // A placeholder the sed does not know about must not reach deploy/rendered/:
      // that is how a plist grows a second __NAME__ without a rule for it.
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=100.64.0.99\n");
      writeFileSync(join(dir, "deploy/com.rune.agent-usage-reap.plist"),
        readFileSync(join(dir, "deploy/com.rune.agent-usage-reap.plist"), "utf8") + "<!-- __OTHER_VALUE__ -->\n");
      const r3 = render();
      expect(r3.exitCode).not.toBe(0);
      expect(r3.stderr.toString()).toContain("unrendered placeholder");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("make render-hand-plists honours the environment over the file, and strips CRLF", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-render2-"));
    try {
      cpSync(join(ROOT, "Makefile"), join(dir, "Makefile"));
      mkdirSync(join(dir, "deploy"));
      for (const p of [...HAND_PLISTS, "local-env.sh"]) {
        cpSync(join(ROOT, "deploy", p), join(dir, "deploy", p));
      }
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=100.64.0.99\r\n");
      const r = Bun.spawnSync(["make", "-C", dir, "render-hand-plists"], {
        env: cleanEnv(dir, { CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7" }),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      const out = readFileSync(join(dir, "deploy/rendered/com.rune.agent-usage-reap.plist"), "utf8");
      expect(out, "the environment's IP did not win").toContain("http://10.7.7.7:8787");
      expect(out).not.toContain("100.64.0.99");

      // ...and the file's own value, when it is the one used, arrives without
      // the carriage return an editor put on the end of it.
      writeFileSync(join(dir, "deploy/local.env"), "CLAUDE_USAGE_DASHBOARD_IP=10.5.5.5\r\n");
      const r2 = Bun.spawnSync(["make", "-C", dir, "render-hand-plists"], { env: cleanEnv(dir), stdout: "pipe", stderr: "pipe" });
      expect(r2.exitCode, r2.stderr.toString()).toBe(0);
      const out2 = readFileSync(join(dir, "deploy/rendered/com.rune.agent-usage-reap.plist"), "utf8");
      expect(out2).toContain("<string>http://10.5.5.5:8787</string>");

      // ...and with NO local.env at all: a caller may pass the values
      // explicitly, so the target has to render from the environment alone. Both cases above
      // write the file first, which is how this arm went unpinned.
      rmSync(join(dir, "deploy/local.env"));
      const r3 = Bun.spawnSync(["make", "-C", dir, "render-hand-plists"], {
        env: cleanEnv(dir, { CLAUDE_USAGE_DASHBOARD_IP: "10.6.6.6" }), stdout: "pipe", stderr: "pipe",
      });
      expect(r3.exitCode, r3.stderr.toString()).toBe(0);
      expect(readFileSync(join(dir, "deploy/rendered/com.rune.agent-usage-reap.plist"), "utf8"))
        .toContain("<string>http://10.6.6.6:8787</string>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hand-installed plists: rendered everywhere they are installed from", () => {
  // Every written install recipe for a hand-installed plist has to copy the
  // RENDERED file. The template carries __DASHBOARD_IP__, so a recipe that
  // fetches it gives launchd a job whose target does not resolve, and a
  // best-effort job says nothing about that.
  // A line that copies or fetches a hand plist's TEMPLATE: the path without
  // rendered/, beside a copy or fetch -- a command (`cp`, `scp`, `curl`,
  // `wget`, `rsync`, `ln`), a raw URL, or prose ("copy", "fetch", "download").
  const TEMPLATE = /deploy\/com\.rune\.agent-usage-(push|push-work|push-opencode|reap)\.plist/;
  const COPY = /\b(cp|scp|curl|wget|rsync|ln|copy|copies|fetch|fetches|fetched|download)\b|raw\.githubusercontent/i;
  const copiesTemplate = (grepLine: string) => {
    // git grep prefixes `file:line:`, and a plist's own FILE NAME is a template path.
    const l = grepLine.replace(/^[^:]*:\d+:/, "");
    return TEMPLATE.test(l) && COPY.test(l);
  };

  test("the hand-plist sweep tells a template copy from a rendered one", () => {
    const MUST_FLAG = [
      "docs/x.md:1:    cp deploy/com.rune.agent-usage-reap.plist ~/Library/LaunchAgents/",
      "docs/x.md:1:    scp rune@h:/x/deploy/com.rune.agent-usage-push.plist ~/Library/LaunchAgents/",
      "docs/x.md:1:    curl -fsSLo ~/Library/LaunchAgents/a.plist https://h/x/deploy/com.rune.agent-usage-push.plist",
      "docs/x.md:1:    wget https://h/deploy/com.rune.agent-usage-push-opencode.plist",
      "docs/x.md:1:    https://raw.githubusercontent.com/o/r/main/deploy/com.rune.agent-usage-reap.plist",
      "docs/x.md:1:Copy deploy/com.rune.agent-usage-push.plist into ~/Library/LaunchAgents.",
      "docs/x.md:1:fetch `deploy/com.rune.agent-usage-reap.plist` from the mini",
    ];
    const MUST_ALLOW = [
      "docs/x.md:1:    cp deploy/rendered/com.rune.agent-usage-reap.plist ~/Library/LaunchAgents/",
      "docs/x.md:1:    scp rune@h:/x/deploy/rendered/com.rune.agent-usage-push.plist ~/Library/LaunchAgents/",
      "docs/x.md:1:    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.agent-usage-reap.plist",
      "src/x.ts:1: * job a human has to install (`deploy/com.rune.agent-usage-reap.plist`)",
      "deploy/com.rune.agent-usage-reap.plist:43:    cp deploy/rendered/com.rune.agent-usage-reap.plist ~/Library/LaunchAgents/",
    ];
    for (const l of MUST_FLAG) expect(copiesTemplate(l), `not flagged: ${l}`).toBe(true);
    for (const l of MUST_ALLOW) expect(copiesTemplate(l), `wrongly flagged: ${l}`).toBe(false);
  });

  test("no tracked line copies or fetches a hand-installed plist's template", () => {
    const r = Bun.spawnSync(["git", "grep", "-n", "-F", "-e", "com.rune.agent-usage-",
      "--", ":(exclude)test/local-env.test.ts"], { cwd: ROOT, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    expect([0, 1], `git grep failed: ${r.stderr.toString()}`).toContain(r.exitCode);
    const lines = r.stdout.toString().split("\n").filter(Boolean);
    // The control: the plists' own headers and the installer carry a RENDERED
    // copy recipe, so the population reaches the lines that matter.
    expect(lines.filter((l) => /\b(cp|scp)\b.*deploy\/rendered\//.test(l)).length,
      "the sweep found no install recipe at all").toBeGreaterThanOrEqual(3);
    const stale = lines.filter(copiesTemplate);
    expect(stale.join("\n"), `lines copying the unrendered template:\n${stale.join("\n")}`).toBe("");
  });

  test("deploy/README.md's table names the placeholder the hand-installed plists carry", () => {
    const rows = read("deploy/README.md").split("\n")
      .filter((l) => HAND_PLISTS.some((p) => l.startsWith("| `" + p + "`")));
    expect(rows.length).toBe(HAND_PLISTS.length);
    for (const p of HAND_PLISTS) {
      const row = rows.find((l) => l.startsWith("| `" + p + "`"))!;
      // The body only: the comment block names placeholders it does not carry.
      const body = read("deploy/" + p).replace(/<!--[\s\S]*?-->/g, "");
      const carried = [...new Set(body.match(/__[A-Z_]+__/g) ?? [])];
      expect(carried.length, p + " carries no placeholder").toBeGreaterThan(0);
      for (const ph of carried) expect(row, p + "'s row does not name " + ph).toContain(ph);
    }
  });

  // The reaper's own header recipe is the one a reader without the installer
  // follows, so it passes the port as the printed copy does.
  // A header URL aimed at the dashboard names the port placeholder, never a
  // literal: a reader who rendered another port must be able to follow it.
  test("every dashboard URL in a hand-installed plist's header names <dashboard-port>", () => {
    let seen = 0;
    for (const p of HAND_PLISTS) {
      const header = read("deploy/" + p).match(/<!--[\s\S]*?-->/)![0];
      for (const url of header.match(/https?:\/\/<[^>]+>(:[^\/\s]*)?/g) ?? []) {
        seen++;
        expect(url, p + ": " + url).toMatch(/:<dashboard-port>$/);
      }
    }
    expect(seen, "no dashboard URL in any header: the sweep reads nothing").toBeGreaterThan(0);
  });

  test("the reaper plist's own recipe passes the dashboard port", () => {
    const header = read("deploy/com.rune.agent-usage-reap.plist").match(/<!--[\s\S]*?-->/)![0];
    const recipe = header.split("\n").filter((l) => l.includes("make render-hand-plists"));
    expect(recipe.length, "no render recipe in the header").toBe(1);
    expect(recipe[0]).toContain("CLAUDE_USAGE_DASHBOARD_PORT=");
    expect(header, "the header still names only the IP placeholder").not.toContain("dashboard-IP placeholder is rendered");
  });

  // The loader owns CLAUDE_USAGE_DASHBOARD_PORT, so the reaper -- the one
  // hand-installed job that talks HTTP to the dashboard -- has to be rendered
  // with it, or a deployment on another port posts every pass to 8787.
  test("make render-hand-plists renders the dashboard port into the reaper, defaulting to 8787", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-port-"));
    try {
      cpSync(join(ROOT, "Makefile"), join(dir, "Makefile"));
      mkdirSync(join(dir, "deploy"));
      for (const p of [...HAND_PLISTS, "local-env.sh"]) cpSync(join(ROOT, "deploy", p), join(dir, "deploy", p));
      const reap = () => readFileSync(join(dir, "deploy/rendered/com.rune.agent-usage-reap.plist"), "utf8");
      const render = (env: Record<string, string>) =>
        Bun.spawnSync(["make", "-C", dir, "render-hand-plists"], { env: cleanEnv(dir, env), stdout: "pipe", stderr: "pipe" });

      const r = render({ CLAUDE_USAGE_DASHBOARD_IP: "10.2.3.4", CLAUDE_USAGE_DASHBOARD_PORT: "9090" });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(reap()).toContain("<string>http://10.2.3.4:9090</string>");

      const r2 = render({ CLAUDE_USAGE_DASHBOARD_IP: "10.2.3.4" });
      expect(r2.exitCode, r2.stderr.toString()).toBe(0);
      expect(reap()).toContain("<string>http://10.2.3.4:8787</string>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the printed reaper recipe passes the port it resolved", () => {
    const dir = deployTree("agent-usage-env-recipe-port-");
    try {
      const r = runInstaller(dir, null, {
        CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7", CLAUDE_USAGE_DASHBOARD_HOSTNAME: "not-this-host",
        CLAUDE_USAGE_DASHBOARD_PORT: "9090",
      });
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("CLAUDE_USAGE_DASHBOARD_IP=10.7.7.7 CLAUDE_USAGE_DASHBOARD_PORT=9090 make render-hand-plists");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the dashboard port", () => {
  // The whole state space of the check: each of the pattern's nine
  // alternatives at both ends, every refused neighbour of the 65535 bound, and
  // shapes the address rule would accept or name -- on each of the three ways a
  // value arrives.
  const ACCEPT = ["1", "9", "10", "99", "100", "999", "1000", "9999", "10000", "59999",
    "60000", "64999", "65000", "65499", "65500", "65529", "65530", "65535"];
  const REFUSE = ["0", "00", "01", "08787", "65536", "65539", "65540", "65599", "65600",
    "65999", "66000", "69999", "70000", "99999", "100000", "abc", "abc:1", "8.8", "80a",
    "8787/", "-1", "+80", "<8787 unless you moved it>"];
  type Source = "file" | "crlfFile" | "env";
  const SOURCES: Source[] = ["file", "crlfFile", "env"];

  function loadPort(port: string, source: Source) {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-env-portval-"));
    try {
      mkdirSync(join(dir, "deploy"));
      cpSync(join(ROOT, "deploy/local-env.sh"), join(dir, "deploy/local-env.sh"));
      if (source !== "env") {
        writeFileSync(join(dir, "deploy/local.env"),
          "CLAUDE_USAGE_DASHBOARD_PORT='" + port + "'" + (source === "crlfFile" ? "\r\n" : "\n"));
      }
      const probe = join(dir, "probe.sh");
      writeFileSync(probe,
        '. "' + join(dir, "deploy/local-env.sh") + '"\n' +
        'agent_usage_load_local_env "' + dir + '" && rc=0 || rc=$?\n' +
        "printf 'rc[%s] port[%s]' \"$rc\" \"${CLAUDE_USAGE_DASHBOARD_PORT-<unset>}\"\n");
      const env = cleanEnv(dir, source === "env" ? { CLAUDE_USAGE_DASHBOARD_PORT: port } : {});
      const r = Bun.spawnSync(["bash", probe], { env, stdout: "pipe", stderr: "pipe" });
      return { out: r.stdout.toString(), err: r.stderr.toString() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const source of SOURCES) {
    for (const bad of REFUSE) {
      test(`refuses ${bad} (${source})`, () => {
        const { out, err } = loadPort(bad, source);
        expect(out, err).toContain("rc[1]");
        // The PORT's rule, never the address rule: "letters, . _ :" are not
        // allowed in a port.
        expect(err, "refused for the wrong reason").toMatch(/CLAUDE_USAGE_DASHBOARD_PORT .*is not a port/);
        expect(err, "a port refusal lists the address characters").not.toContain("Allowed: letters");
      });
    }
    for (const ok of ACCEPT) {
      test(`accepts ${ok} (${source})`, () => {
        const { out, err } = loadPort(ok, source);
        expect(out, err).toContain(`rc[0] port[${ok}]`);
      });
    }
  }
});

describe("each required value is refused on its own", () => {
  // Removing every key at once proves only that SOME key is required: a default
  // reintroduced for one of them stays green because another still refuses.
  // So each required key is withheld alone, with the others supplied.
  const INSTALLER = {
    CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7",
    CLAUDE_USAGE_DASHBOARD_HOSTNAME: "not-this-host",
  };
  for (const missing of Object.keys(INSTALLER)) {
    test(`the installer refuses without ${missing}`, () => {
      const dir = deployTree("agent-usage-env-onekey-");
      try {
        const env: Record<string, string> = { ...INSTALLER };
        delete env[missing];
        const r = runInstaller(dir, null, env);
        expect(r.code, r.out).toBe(1);
        expect(r.err).toContain(missing);
        expect(existsSync(join(dir, "home/.claude"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  const TELEMETRY = {
    CLAUDE_USAGE_DASHBOARD_IP: "10.7.7.7",
    CLAUDE_USAGE_OTEL_HOST_NAME: "from-the-environment",
  };
  for (const missing of Object.keys(TELEMETRY)) {
    test(`the telemetry script refuses without ${missing}`, () => {
      const dir = deployTree("agent-usage-env-tel-onekey-");
      try {
        const env: Record<string, string> = { ...TELEMETRY };
        delete env[missing];
        const r = Bun.spawnSync(["bash", join(dir, "deploy/enable-telemetry-macpro.sh")], {
          env: cleanEnv(dir, { PATH: binWithStubCurl(dir), ...env }),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(r.exitCode, r.stdout.toString()).not.toBe(0);
        expect(r.stderr.toString()).toContain(missing);
        expect(existsSync(join(dir, "home/.claude/settings.json"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
