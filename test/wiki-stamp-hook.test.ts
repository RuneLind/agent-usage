// `scripts/wiki-stamp-hook.sh` — the Claude Code `PostToolUse` side.
//
// Two things are under test here that no unit test can see: what the `awk`
// extractor pulls out of a REAL payload (fixtures captured from Claude Code
// 2.1.272 — see test/fixtures/wiki-stamp/README.md), and what the gate costs on
// the tool path, where it runs on every Write and Edit on the machine.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cleanupTempDirs, realTool, tempDir } from "./capture-env.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "wiki-stamp-hook.sh");
const FIXTURES = join(import.meta.dir, "fixtures", "wiki-stamp");

const PAYLOADS = readFileSync(join(FIXTURES, "posttooluse-payloads.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Record<string, any>);

const [WRITE_PAYLOAD, EDIT_PAYLOAD, DECOY_PAYLOAD] = PAYLOADS;

/** The session id every fixture payload carries, and the ref it must become. */
const FIXTURE_SID = "9f1c2d34-5e6a-47b8-9c0d-1e2f3a4b5c6d";
const FIXTURE_REF = `claude-code:${FIXTURE_SID}`;

afterAll(cleanupTempDirs);

/**
 * A bin dir holding exactly the userland this hook needs.
 *
 * NOT `posixBinWithout` from the shared rig: that one is built for the three
 * capture scripts and spells a different tool set — it has jq and curl and no
 * `awk`, and it has no notion of a run WITHOUT bun, which is the case this hook
 * has to be measured on. Its guard is kept, though: a tool that silently fails
 * to resolve would build a PATH identical to the ordinary one and make the
 * absence tests vacuously green.
 */
function binWith(opts: { jq?: boolean; bun?: string | false; trace?: string }): string {
  const bin = tempDir("cu-wikistamp-bin-");
  const tools = ["bash", "cat", "awk", "date", "dirname", "mkdir", "rm", "sleep"];
  if (opts.jq !== false) tools.push("jq");
  const place = (real: string, t: string) =>
    opts.trace && t !== "bash" ? traceShim(real, t, join(bin, t), opts.trace) : symlinkSync(real, join(bin, t));
  for (const t of tools) {
    const real = realTool(t);
    expect(real, `${t} must be on this host's PATH for the fake bin to be honest`).toBeTruthy();
    place(real!, t);
  }
  if (opts.bun === false) {
    expect(Bun.which("bun")).toBeTruthy();
  } else if (typeof opts.bun === "string") {
    place(opts.bun, "bun");
  } else {
    place(Bun.which("bun")!, "bun");
  }
  return bin;
}

/**
 * A tool that logs `<name>\t<stdout kind>\t<stdin bytes>` and then runs the real
 * one. The stdout kind tells the hook's two `cat`s apart — `$(cat)` (the slow
 * path, a pipe) from the EXIT trap's drain (`/dev/null`). Only `awk`'s and
 * `cat`'s stdin is counted, since counting means reading it: `cat`'s count is
 * what shows the drain received the unread rest, rather than the shell reading
 * it first with a builtin.
 */
function traceShim(real: string, name: string, at: string, log: string): void {
  const [wc, mktemp, rm] = ["wc", "mktemp", "rm"].map((t) => realTool(t)!);
  const q = JSON.stringify;
  const counted = name === "awk" || name === "cat"
    ? `t=$(${q(mktemp)}); ${q(realTool("cat")!)} > "$t"; n=$(${q(wc)} -c < "$t"); n=\${n//[[:space:]]/}\n` +
      `printf '%s\t%s\t%s\n' ${q(name)} "$o" "$n" >> ${q(log)}\n${q(real)} "$@" < "$t"; rc=$?; ${q(rm)} -f "$t"; exit $rc\n`
    : `printf '%s\t%s\t-\n' ${q(name)} "$o" >> ${q(log)}\nexec ${q(real)} "$@"\n`;
  writeFileSync(
    at,
    `#!/bin/bash\nif [ -p /dev/stdout ]; then o=pipe; elif [ -c /dev/stdout ]; then o=dev; else o=file; fi\n${counted}`,
  );
  chmodSync(at, 0o755);
}

/** The trace `binWith({ trace })` wrote, one `[name, stdout, stdinBytes]` per exec. */
function readTrace(log: string): string[][] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
}

/**
 * A `bun` that records its argv instead of running anything. It is what makes
 * "the extractor read `tool_input.file_path`" observable: the hook's whole
 * output is the argument vector it hands the CLI.
 */
function recordingBun(): { path: string; log: string; calls: () => string[][] } {
  const dir = tempDir("cu-wikistamp-fakebun-");
  const log = join(dir, "calls.txt");
  const path = join(dir, "bun");
  writeFileSync(path, `#!/bin/bash\nprintf '%s\\t' "$@" >> ${JSON.stringify(log)}\nprintf '\\n' >> ${JSON.stringify(log)}\nexit 0\n`);
  chmodSync(path, 0o755);
  return {
    path,
    log,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => l.split("\t").filter((s) => s !== ""))
        : [],
  };
}

type HookRun = { code: number; stdout: string; stderr: string };

async function runHook(
  payload: unknown,
  env: Record<string, string>,
  bin: string,
): Promise<HookRun> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
    env: { PATH: bin, HOME: env.WIKI_STAMP_STATE_DIR ?? "/nonexistent", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

/** A payload with the fixture's shape but a path of our choosing. */
function payloadFor(base: Record<string, any>, file: string): Record<string, any> {
  const p = structuredClone(base);
  p.tool_input.file_path = file;
  p.tool_response.filePath = file;
  return p;
}

describe("the awk extractor, on real captured payloads", () => {
  test("reads tool_input.file_path out of a Write and an Edit", async () => {
    for (const payload of [WRITE_PAYLOAD, EDIT_PAYLOAD]) {
      const fake = recordingBun();
      const bin = binWith({ bun: fake.path });
      const root = "/nonexistent-wiki-root";
      const out = await runHook(payload, { WIKI_STAMP_ROOTS: root }, bin);
      expect(out.code).toBe(0);
      expect(fake.calls()).toHaveLength(1);
      const argv = fake.calls()[0]!;
      expect(argv.slice(1)).toEqual([
        "--session",
        FIXTURE_REF,
        "--file",
        payload.tool_input.file_path,
      ]);
      // The camelCase `filePath` in `tool_response` is the same string here, so
      // pin the KEY rather than the value: the payload must carry BOTH
      // spellings, or this test proves nothing about which one was read.
      const raw = JSON.stringify(payload);
      expect(raw).toContain('"file_path"');
      expect(raw).toContain('"filePath"');
    }
  });

  test("it is tool_input.file_path, not tool_response.filePath", async () => {
    // In both captured payloads the two keys hold the SAME string, so the test
    // above cannot tell them apart — an extractor keyed on `filePath` would
    // pass it. This one makes them differ: `tool_response.filePath` names a
    // page that must never be stamped.
    const payload = payloadFor(WRITE_PAYLOAD, "/nonexistent-wiki-root/a/real.md");
    payload.tool_response.filePath = "/nonexistent-wiki-root/a/response-only.md";
    const fake = recordingBun();
    const bin = binWith({ bun: fake.path });
    await runHook(payload, { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" }, bin);
    expect(fake.calls()[0]!.slice(4)).toEqual(["/nonexistent-wiki-root/a/real.md"]);
  });

  test("a decoy \"file_path\" inside the written CONTENT loses even when it comes FIRST", async () => {
    // WHY THIS IS SAFE, and it is not the reason the first version of this test
    // claimed. The extractor takes the first occurrence of the literal
    // `"file_path"` in the payload — and a `"file_path"` that is INSIDE a JSON
    // string is spelled `\"file_path\"` in the payload text, which that literal
    // never matches. So it is JSON escaping that protects the gate, not key
    // order: this fixture puts `content` BEFORE `file_path` inside `tool_input`
    // and the real page still wins. (The earlier claim — "safe because
    // `file_path` precedes `content`" — passed with the keys reordered, which
    // is what makes it a decoy rather than a property.)
    expect(Object.keys(DECOY_PAYLOAD.tool_input)).toEqual(["content", "file_path"]);
    expect(DECOY_PAYLOAD.tool_input.content).toContain('"file_path"');
    const raw = JSON.stringify(DECOY_PAYLOAD);
    expect(raw).toContain('\\"file_path\\"');
    expect(raw.indexOf('\\"file_path\\"')).toBeLessThan(raw.indexOf('"file_path":'));

    const fake = recordingBun();
    const bin = binWith({ bun: fake.path });
    await runHook(DECOY_PAYLOAD, { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" }, bin);
    expect(fake.calls()[0]!.slice(4)).toEqual([DECOY_PAYLOAD.tool_input.file_path]);
    expect(fake.calls()[0]!.join(" ")).not.toContain("decoy-not-the-page");
  });
});

describe("the gate, before anything is spawned", () => {
  const cases: [string, string][] = [
    ["an .html page inside a root", "/nonexistent-wiki-root/blogs/x.html"],
    ["a source file in another repo", "/nonexistent-repo/src/server.ts"],
    ["a markdown page outside every root", "/nonexistent-home/notes.md"],
    ["a sibling of a root whose name merely starts with it", "/nonexistent-wiki-root-scratch/p.md"],
  ];
  for (const [label, file] of cases) {
    test(`${label} never starts bun`, async () => {
      const fake = recordingBun();
      const bin = binWith({ bun: fake.path });
      const out = await runHook(
        payloadFor(WRITE_PAYLOAD, file),
        { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root:/nonexistent-kode-wiki" },
        bin,
      );
      expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(fake.calls()).toEqual([]);
    });
  }

  test("with WIKI_STAMP_ROOTS unset the hook is inert", async () => {
    const fake = recordingBun();
    const bin = binWith({ bun: fake.path });
    const out = await runHook(WRITE_PAYLOAD, {}, bin);
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(fake.calls()).toEqual([]);
  });

  test("a path carrying a quote or a backslash is refused rather than mis-unescaped", async () => {
    for (const file of [
      '/nonexistent-wiki-root/pro"ject/p.md',
      "/nonexistent-wiki-root/pro\\ject/p.md",
    ]) {
      const fake = recordingBun();
      const bin = binWith({ bun: fake.path });
      const out = await runHook(payloadFor(WRITE_PAYLOAD, file), {
        WIKI_STAMP_ROOTS: "/nonexistent-wiki-root",
      }, bin);
      expect(out.code).toBe(0);
      expect(fake.calls()).toEqual([]);
    }
  });

  test("the second root of the list is matched too", async () => {
    const fake = recordingBun();
    const bin = binWith({ bun: fake.path });
    await runHook(
      payloadFor(WRITE_PAYLOAD, "/nonexistent-kode-wiki/a/b.md"),
      { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root:/nonexistent-kode-wiki/" },
      bin,
    );
    expect(fake.calls()[0]!.slice(4)).toEqual(["/nonexistent-kode-wiki/a/b.md"]);
  });
});

describe("the exit-code invariant", () => {
  const malformed: [string, string][] = [
    ["empty stdin", ""],
    ["not JSON at all", "this is not json"],
    ["truncated JSON", '{"session_id": "abc", "tool_input": {"file_path": '],
    ["JSON with no tool_input", '{"session_id":"abc","hook_event_name":"PostToolUse"}'],
    ["a file_path that is not a string", '{"session_id":"abc","tool_input":{"file_path":42}}'],
    ["a payload with no session_id", '{"tool_input":{"file_path":"/nonexistent-wiki-root/a.md"}}'],
    ["a session_id with a shell metacharacter", '{"session_id":"a;rm -rf /","tool_input":{"file_path":"/nonexistent-wiki-root/a.md"}}'],
  ];
  for (const [label, body] of malformed) {
    test(`exit 0 and total silence on ${label}`, async () => {
      const fake = recordingBun();
      const bin = binWith({ bun: fake.path });
      const out = await runHook(body, { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" }, bin);
      expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(fake.calls()).toEqual([]);
    });
  }

  test("no jq on PATH changes nothing — this hook never uses it", async () => {
    // capture-hook-event.sh exits 0 doing nothing without jq. This one must
    // still stamp, because its whole gate is awk and shell.
    const root = tempDir("cu-wikistamp-nojq-");
    const state = tempDir("cu-wikistamp-nojq-state-");
    const page = join(root, "page.md");
    writeFileSync(page, "# Page\n");
    const bin = binWith({ jq: false });
    expect(existsSync(join(bin, "jq"))).toBe(false);
    const out = await runHook(payloadFor(WRITE_PAYLOAD, page), {
      WIKI_STAMP_ROOTS: root,
      WIKI_STAMP_STATE_DIR: state,
    }, bin);
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(page, "utf8")).toBe(`---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`);
  });

  test("no bun on PATH: exit 0, nothing written, and the skip is RECORDED", async () => {
    const root = tempDir("cu-wikistamp-nobun-");
    const state = tempDir("cu-wikistamp-nobun-state-");
    const page = join(root, "page.md");
    writeFileSync(page, "# Page\n");
    const bin = binWith({ bun: false });
    expect(existsSync(join(bin, "bun"))).toBe(false);
    const out = await runHook(payloadFor(WRITE_PAYLOAD, page), {
      WIKI_STAMP_ROOTS: root,
      WIKI_STAMP_STATE_DIR: state,
    }, bin);
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(page, "utf8")).toBe("# Page\n");
    const lines = readFileSync(join(state, "wiki-stamp-skipped.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, string>);
    expect(lines).toEqual([
      { at: expect.any(String), session: FIXTURE_REF, path: page, reason: "missing-bun" },
    ]);
  });
});

describe("end to end, with the real CLI", () => {
  test("a Write then an Edit in one session leaves ONE id on the page", async () => {
    const root = tempDir("cu-wikistamp-e2e-");
    const state = tempDir("cu-wikistamp-e2e-state-");
    mkdirSync(join(root, "projects"), { recursive: true });
    const page = join(root, "projects", "page.md");
    writeFileSync(page, "# Page\n\nbody\n");
    const bin = binWith({});
    const env = { WIKI_STAMP_ROOTS: root, WIKI_STAMP_STATE_DIR: state };

    await runHook(payloadFor(WRITE_PAYLOAD, page), env, bin);
    const afterWrite = readFileSync(page, "utf8");
    expect(afterWrite).toBe(`---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n\nbody\n`);

    await runHook(payloadFor(EDIT_PAYLOAD, page), env, bin);
    expect(readFileSync(page, "utf8")).toBe(afterWrite);
    expect(existsSync(join(state, "wiki-stamp-skipped.jsonl"))).toBe(false);
  });
});

describe("the cost on the tool path", () => {
  // Structural, not timed: the millisecond budgets these replace (20 ms no-op,
  // 150 ms stamp) failed on shared CI runners. A trace records one thing:
  // each exec of a shimmed file in the fake `bin` (every `binWith` tool except
  // `bash`). The tests pin that sequence exactly, so adding or removing a
  // shimmed exec (say `dirname` -> `${self%/*}`) fails. Everything else the
  // hook does is unseen. The 4 MiB
  // test below bounds the one builtin cost that matters, reading the payload,
  // through the drain's byte count. The ms figures live in the banner of
  // `scripts/wiki-stamp-hook.sh` as measurements; nothing asserts them.

  test("the no-op path execs one awk and nothing else", async () => {
    const trace = join(tempDir("cu-wikistamp-trace-"), "trace.tsv");
    const bin = binWith({ trace });
    const payload = payloadFor(WRITE_PAYLOAD, "/nonexistent-repo/src/server.ts");
    const out = await runHook(payload, { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" }, bin);
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readTrace(trace).map(([name]) => name)).toEqual(["awk"]);
  });

  test("an uncontended stamp execs two awks, one dirname and one bun", async () => {
    const root = tempDir("cu-wikistamp-budget-");
    const state = tempDir("cu-wikistamp-budget-state-");
    const trace = join(tempDir("cu-wikistamp-trace-"), "trace.tsv");
    const page = join(root, "p.md");
    writeFileSync(page, "# Page\n");
    await runHook(payloadFor(WRITE_PAYLOAD, page), { WIKI_STAMP_ROOTS: root, WIKI_STAMP_STATE_DIR: state }, binWith({ trace }));
    expect(readFileSync(page, "utf8")).toContain("sessions: [");
    expect(readTrace(trace).map(([name]) => name)).toEqual(["awk", "awk", "dirname", "bun"]);
  });
});

describe("the gate is a SUPERSET of the CLI's, never stricter", () => {
  test("the extension gate is case-insensitive, like the CLI's", async () => {
    // The shell listed `*.md|*.mdx|*.MD|*.MDX`, so `Page.Md` — one file on a
    // case-insensitive disk — was dropped before anything could record it.
    const root = tempDir("cu-wikistamp-case-");
    const state = tempDir("cu-wikistamp-case-state-");
    for (const name of ["a.Md", "b.mDx", "c.MD", "d.md"]) {
      const page = join(root, name);
      writeFileSync(page, "# Page\n");
      const out = await runHook(payloadFor(WRITE_PAYLOAD, page), {
        WIKI_STAMP_ROOTS: root,
        WIKI_STAMP_STATE_DIR: state,
      }, binWith({}));
      expect({ name, ...out }).toEqual({ name, code: 0, stdout: "", stderr: "" });
      expect({ name, text: readFileSync(page, "utf8") }).toEqual({
        name,
        text: `---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`,
      });
    }
  });

  test("the six skip-list pages never start bun, whatever their case", async () => {
    // A cost filter, not the rule: `index.md` and `log.md` are the two
    // most-written files in either wiki and each paid a bun start to be told no.
    const root = tempDir("cu-wikistamp-skip-");
    for (const rel of [
      "index.md",
      "log.md",
      "plans/index.md",
      "archive/INDEX.md",
      "overview.md",
      "CLAUDE.md",
      "Index.md",
      "LOG.MD",
      "Archive/Index.md",
    ]) {
      const fake = recordingBun();
      const out = await runHook(
        payloadFor(WRITE_PAYLOAD, join(root, rel)),
        { WIKI_STAMP_ROOTS: root },
        binWith({ bun: fake.path }),
      );
      expect({ rel, ...out }).toEqual({ rel, code: 0, stdout: "", stderr: "" });
      expect({ rel, calls: fake.calls() }).toEqual({ rel, calls: [] });
    }
  });

  test("a page a skip-list name merely starts with is still stamped", async () => {
    const root = tempDir("cu-wikistamp-noskip-");
    const fake = recordingBun();
    const page = join(root, "projects", "index.md");
    await runHook(payloadFor(WRITE_PAYLOAD, page), { WIKI_STAMP_ROOTS: root }, binWith({ bun: fake.path }));
    expect(fake.calls()[0]!.slice(4)).toEqual([page]);
  });
});

describe("root normalization matches parseRoots", () => {
  test("a trailing `//` or a leading space does not silently disable stamping", async () => {
    const root = tempDir("cu-wikistamp-norm-");
    const page = join(root, "p.md");
    for (const spelling of [`${root}//`, ` ${root}`, `${root}/ `, `${root}///`]) {
      const fake = recordingBun();
      const out = await runHook(
        payloadFor(WRITE_PAYLOAD, page),
        { WIKI_STAMP_ROOTS: spelling },
        binWith({ bun: fake.path }),
      );
      expect({ spelling, ...out }).toEqual({ spelling, code: 0, stdout: "", stderr: "" });
      expect({ spelling, argv: fake.calls()[0]?.slice(4) }).toEqual({ spelling, argv: [page] });
    }
  });

  test("`/` as a root is IGNORED rather than making the whole disk a wiki", async () => {
    // `${root%/}` turned `/` into the empty string, and `case "$fp" in ""/*)`
    // is `/*` — which matches every absolute path on the machine.
    //
    // NO SINGLE-POINT MUTATION KILLS THIS, and that is the property rather than
    // a hole: a root of `/` is refused outright AND the `case` pattern appends
    // a `/`, so a surviving `/` root would glob `//*` and match nothing. Either
    // guard alone suffices; removing BOTH does kill it (recorded as a double
    // mutant in the PR body). `/tmp/..` is the case that proves the root loop
    // normalises BEFORE it resolves — `cd -P -- /tmp/..` is `/private`.
    const other = tempDir("cu-wikistamp-slash-");
    const page = join(other, "not-a-wiki-page.md");
    writeFileSync(page, "# Page\n");
    // `/tmp/..` is here because the root loop RESOLVES: it collapses to `/`,
    // which must be refused after resolution as well as before it.
    for (const roots of ["/", "//", "/:", " / ", "/tmp/.."]) {
      const fake = recordingBun();
      const out = await runHook(
        payloadFor(WRITE_PAYLOAD, page),
        { WIKI_STAMP_ROOTS: roots },
        binWith({ bun: fake.path }),
      );
      expect({ roots, ...out }).toEqual({ roots, code: 0, stdout: "", stderr: "" });
      expect({ roots, calls: fake.calls() }).toEqual({ roots, calls: [] });
      expect(readFileSync(page, "utf8")).toBe("# Page\n");
    }
  });
});

describe("a root the CLI accepts is never DROPPED here", () => {
  // The gate must stay a SUPERSET of the CLI's, and the CLI resolves: it
  // `realpath`s every root and the file's directory. A purely textual prefix
  // test here therefore drops — UNRECORDED, which is the direction the banner
  // forbids — exactly the roots the CLI would have accepted: one reached
  // through a symlink, and one spelled with `//` or `..`.
  //
  // Every path below is built from a `realpathSync`ed temp dir, so the test
  // does not depend on whether this host's $TMPDIR happens to sit behind a
  // symlink of its own.

  /** A canonical root dir, plus a page in it. */
  function canonicalRoot(prefix: string): { root: string; page: string; state: string } {
    const root = realpathSync(tempDir(prefix));
    const state = realpathSync(tempDir(`${prefix}state-`));
    const page = join(root, "p.md");
    writeFileSync(page, "# Page\n");
    return { root, page, state };
  }

  async function stamps(roots: string, file: string, state: string): Promise<string> {
    const out = await runHook(
      payloadFor(WRITE_PAYLOAD, file),
      { WIKI_STAMP_ROOTS: roots, WIKI_STAMP_STATE_DIR: state },
      binWith({}),
    );
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    return readFileSync(file, "utf8");
  }

  test("a root spelled through a SYMLINK still matches the page's real path", async () => {
    const { root, page, state } = canonicalRoot("cu-wikistamp-symroot-");
    const linkDir = realpathSync(tempDir("cu-wikistamp-symlink-"));
    const linked = join(linkDir, "wiki");
    symlinkSync(root, linked);
    expect(realpathSync(linked)).toBe(root);
    // The two spellings share no prefix, so a textual test cannot connect them.
    expect(page.startsWith(`${linked}/`)).toBe(false);
    expect(await stamps(linked, page, state)).toBe(
      `---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`,
    );
  });

  test("a page reached through a symlinked ROOT is stamped too", async () => {
    // The mirror image: the root is spelled canonically and the payload's path
    // goes through the link. This one the raw prefix test already caught only
    // when the spellings matched — here they do not.
    const { root, state } = canonicalRoot("cu-wikistamp-symroot2-");
    const linkDir = realpathSync(tempDir("cu-wikistamp-symlink2-"));
    const linked = join(linkDir, "wiki");
    symlinkSync(root, linked);
    const viaLink = join(linked, "p.md");
    expect(await stamps(root, viaLink, state)).toBe(
      `---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`,
    );
  });

  test("a root carrying an INTERIOR `//` still matches", async () => {
    // `parseRoots` collapses repeated separators; the shell only stripped
    // TRAILING slashes, so `/a//b` matched nothing at all.
    const { root, page, state } = canonicalRoot("cu-wikistamp-dslash-");
    const slashed = root.replace(/\/([^/]+)$/, "//$1");
    expect(slashed).not.toBe(root);
    expect(await stamps(slashed, page, state)).toBe(
      `---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`,
    );
  });

  test("a root carrying a `..` still matches", async () => {
    const { root, page, state } = canonicalRoot("cu-wikistamp-dotdot-");
    mkdirSync(join(root, "sub"), { recursive: true });
    // Spelled, not `join`ed: node's `join` would collapse the `..` itself and
    // hand the shell a root that never had one.
    const dotted = `${root}/sub/..`;
    expect(await stamps(dotted, page, state)).toBe(
      `---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`,
    );
  });

  test("resolution does not make an UNRELATED page stampable", async () => {
    // The superset rule cuts one way only. A root that resolves must not start
    // matching pages outside it — including the sibling whose name merely
    // begins with the root's.
    const { root, state } = canonicalRoot("cu-wikistamp-resolve-neg-");
    const outside = realpathSync(tempDir("cu-wikistamp-resolve-out-"));
    const page = join(outside, "p.md");
    writeFileSync(page, "# Page\n");
    const fake = recordingBun();
    const out = await runHook(
      payloadFor(WRITE_PAYLOAD, page),
      { WIKI_STAMP_ROOTS: `${root}/sub/..`, WIKI_STAMP_STATE_DIR: state },
      binWith({ bun: fake.path }),
    );
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(fake.calls()).toEqual([]);
    expect(readFileSync(page, "utf8")).toBe("# Page\n");
  });

  test("with NESTED roots the inner wiki's index.md never starts bun", async () => {
    // The longest match has to win here as it does in the CLI: first-match-wins
    // classifies `<outer>/inner/index.md` against the OUTER root, whose skip
    // list does not name `inner/index.md` — so the hook spends a bun start on
    // the single most-written file of the inner wiki, on every edit of it.
    const { root: outer, state } = canonicalRoot("cu-wikistamp-nested-");
    const inner = join(outer, "inner");
    mkdirSync(inner, { recursive: true });
    const idx = join(inner, "index.md");
    writeFileSync(idx, "# Index\n");
    const fake = recordingBun();
    const out = await runHook(
      payloadFor(WRITE_PAYLOAD, idx),
      { WIKI_STAMP_ROOTS: `${outer}:${inner}`, WIKI_STAMP_STATE_DIR: state },
      binWith({ bun: fake.path }),
    );
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(fake.calls()).toEqual([]);
    expect(readFileSync(idx, "utf8")).toBe("# Index\n");

    // And the ordinary inner page still is stamped, so the case above is the
    // skip list talking and not a nested root being dropped whole.
    const ordinary = join(inner, "page.md");
    writeFileSync(ordinary, "# Page\n");
    const fake2 = recordingBun();
    await runHook(
      payloadFor(WRITE_PAYLOAD, ordinary),
      { WIKI_STAMP_ROOTS: `${outer}:${inner}`, WIKI_STAMP_STATE_DIR: state },
      binWith({ bun: fake2.path }),
    );
    expect(fake2.calls()[0]?.slice(4)).toEqual([ordinary]);
  });
});

describe("the session id", () => {
  function sidPayload(sid: string, file: string): Record<string, any> {
    const p = payloadFor(WRITE_PAYLOAD, file);
    p.session_id = sid;
    return p;
  }

  function records(state: string): Record<string, string>[] {
    const f = join(state, "wiki-stamp-skipped.jsonl");
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, string>);
  }

  test("an id longer than the CLI accepts is REFUSED, not truncated and stamped", async () => {
    // The extractor's budget was 128 — the CLI's own limit — so a longer id was
    // cut to 128 and stamped, attributing the page to a session that never was.
    const root = tempDir("cu-wikistamp-longsid-");
    const state = tempDir("cu-wikistamp-longsid-state-");
    const page = join(root, "p.md");
    writeFileSync(page, "# Page\n");
    const fake = recordingBun();
    const long = "a".repeat(200);
    const out = await runHook(sidPayload(long, page), {
      WIKI_STAMP_ROOTS: root,
      WIKI_STAMP_STATE_DIR: state,
    }, binWith({ bun: fake.path }));
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(fake.calls()).toEqual([]);
    expect(records(state)).toEqual([
      { at: expect.any(String), path: page, reason: "bad-session" },
    ]);
  });

  test("an id of exactly 128 characters is still stamped", async () => {
    const root = tempDir("cu-wikistamp-128-");
    const state = tempDir("cu-wikistamp-128-state-");
    const page = join(root, "p.md");
    writeFileSync(page, "# Page\n");
    const fake = recordingBun();
    const sid = "a".repeat(128);
    await runHook(sidPayload(sid, page), {
      WIKI_STAMP_ROOTS: root,
      WIKI_STAMP_STATE_DIR: state,
    }, binWith({ bun: fake.path }));
    expect(fake.calls()[0]!.slice(1, 3)).toEqual(["--session", `claude-code:${sid}`]);
    expect(records(state)).toEqual([]);
  });

  test("a bad charset and a missing id are RECORDED, not dropped in silence", async () => {
    const root = tempDir("cu-wikistamp-sid-");
    const page = join(root, "p.md");
    writeFileSync(page, "# Page\n");
    for (const [label, payload] of [
      ["charset", sidPayload("a;rm -rf /", page)],
      ["missing", (() => { const p = payloadFor(WRITE_PAYLOAD, page); delete p.session_id; return p; })()],
    ] as [string, Record<string, any>][]) {
      const state = tempDir("cu-wikistamp-sid-state-");
      const fake = recordingBun();
      const out = await runHook(payload, {
        WIKI_STAMP_ROOTS: root,
        WIKI_STAMP_STATE_DIR: state,
      }, binWith({ bun: fake.path }));
      expect({ label, ...out }).toEqual({ label, code: 0, stdout: "", stderr: "" });
      expect({ label, calls: fake.calls() }).toEqual({ label, calls: [] });
      expect({ label, records: records(state) }).toEqual({
        label,
        records: [
          {
            at: expect.any(String),
            path: page,
            reason: label === "charset" ? "bad-session" : "no-session",
          },
        ],
      });
      // The untrusted id itself never reaches the record — it would have to be
      // JSON-escaped in shell to do so safely.
      expect(readFileSync(join(state, "wiki-stamp-skipped.jsonl"), "utf8")).not.toContain("rm -rf");
    }
  });
});

describe("the cost of a large payload", () => {
  /** A `PostToolUse` payload of roughly `bytes`, with the keys in `order`. */
  function bigPayload(file: string, bytes: number, contentFirst: boolean): string {
    const base = structuredClone(WRITE_PAYLOAD);
    const content = "x".repeat(bytes);
    const toolInput = contentFirst
      ? { content, file_path: file }
      : { file_path: file, content };
    return JSON.stringify({ ...base, tool_input: toolInput, tool_response: { filePath: file } });
  }

  test("a 4 MiB no-op payload never reads past the prefix: awk sees 8 KiB and cat only drains", async () => {
    // `input="$(cat)"` plus an awk pass over the whole payload measured 199 ms
    // on 4 MiB — paid on EVERY Write in every repo, wiki or not. The EXIT
    // trap's drain runs `cat` either way, so what tells the paths apart is
    // where `cat` writes: `/dev/null` (drain) or a pipe (`$(cat)`). The drain's
    // byte count closes the other hole: a builtin read of the rest (`read -d ""`,
    // over a second on 4 MiB) execs nothing, so only an EMPTY drain gives it away. The
    // payload is ASCII and bash reads a pipe byte by byte for `read -n`, so the
    // split is exact: the 8 KiB prefix plus everything else, to the byte.
    const trace = join(tempDir("cu-wikistamp-trace-"), "trace.tsv");
    const payload = bigPayload("/nonexistent-repo/src/server.ts", 4 * 1024 * 1024, false);
    const out = await runHook(payload, { WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" }, binWith({ trace }));
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readTrace(trace)).toEqual([
      ["awk", "pipe", "8192"],
      ["cat", "dev", String(Buffer.byteLength(payload) - 8192)],
    ]);
  });

  test("a large payload does not break the WRITER's pipe", async () => {
    // The hook reads a prefix and may exit without touching the rest, so the
    // parent — Claude Code — is left writing into a pipe nobody is reading.
    // Measured with the drain removed: `EPIPE: broken pipe` on the parent's
    // `stdin.write`. `runHook` above hands stdin as one buffer and never sees
    // that, so this case writes it the way a hook's parent does.
    const bin = binWith({});
    const payload = bigPayload("/nonexistent-repo/src/server.ts", 3 * 1024 * 1024, false);
    const proc = Bun.spawn({
      cmd: ["/bin/bash", SCRIPT],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: bin, HOME: "/nonexistent", WIKI_STAMP_ROOTS: "/nonexistent-wiki-root" },
    });
    let writeError: string | null = null;
    try {
      proc.stdin.write(payload);
      await proc.stdin.end();
    } catch (e) {
      writeError = String(e);
    }
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect({ writeError, code: await proc.exited, stdout, stderr }).toEqual({
      writeError: null,
      code: 0,
      stdout: "",
      stderr: "",
    });
  });

  test("a 4 MiB payload whose file_path follows the content still stamps", async () => {
    // The prefix read cannot see this one, so the hook reads the rest and
    // retries. Correctness, not speed: this path is allowed to be slow.
    const root = tempDir("cu-wikistamp-big-");
    const state = tempDir("cu-wikistamp-big-state-");
    const page = join(root, "big.md");
    writeFileSync(page, "# Page\n");
    const out = await runHook(
      bigPayload(page, 4 * 1024 * 1024, true),
      { WIKI_STAMP_ROOTS: root, WIKI_STAMP_STATE_DIR: state },
      binWith({}),
    );
    expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(page, "utf8")).toBe(`---\nsessions: [${FIXTURE_REF}]\n---\n# Page\n`);
  });
});
