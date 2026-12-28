// PR 4's proof that the provider switch is a real dimension of every OVERVIEW
// ROUTE — the HTTP half of what `test/provider-scope.test.ts` proved of the
// store.
//
// The store's own tests can only show that a method scopes when it is told to.
// What decides whether a reader ever sees the other corpus is whether the eleven
// overview endpoints PARSE, VALIDATE and THREAD `?provider=`, and there is no
// way to see that except through the server: a route that parses the param and
// then forgets to pass it type-checks, passes every store test, and answers
// Claude's numbers under an opencode heading. One such defect was in this PR's
// own first draft (`agentTypeTotals`'s provider is its THIRD argument and it was
// passed as the second, i.e. as a session id), and it was `test/server.test.ts`
// that caught it — which is exactly why this file asks over HTTP too.
//
// Every host label is `mini`/`macpro` (the two `messages.host` must stay, see
// CLAUDE.md) and every path is synthetic.
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RunningServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { resolveWindow } from "../src/limits";
import { monthStartInstant, todayStr } from "../src/format";
import { PROVIDER_ERROR, PROVIDERS } from "../src/providers";

const CLAUDE_MODEL = "claude-opus-4-8";
const OPENCODE_MODEL = "gpt-5-codex";
const CLAUDE_PROJECT = "/srv/example/alpha";
const OPENCODE_PROJECT = "/srv/example/beta";

let dir: string;
let store: SqliteStore;
let running: RunningServer;
let base: string;

/** Insert a row of ANY provider by raw SQL — `upsert` pins `claude`. */
function rawInsert(r: {
  messageId: string;
  timestamp: string;
  localDate: string;
  model: string;
  provider: string;
  project: string;
  sessionId: string;
  input: number;
  output: number;
  agentId: string | null;
  /** A REAL path, for the one row whose transcript `/api/session-titles` reads. */
  sourceFile?: string;
}): void {
  store.db
    .query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id, corpus)
       VALUES (?, '', ?, ?, ?, ?, 'mini', ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    )
    .run(
      r.messageId,
      r.timestamp,
      r.localDate,
      r.model,
      r.provider,
      r.project,
      r.sessionId,
      r.sourceFile ?? `/srv/example/${r.provider}/transcript.jsonl`,
      r.input,
      r.output,
      r.agentId,
      r.provider,
    );
}

/**
 * TODAY'S ROWS, deliberately.
 *
 * Six of the eleven routes fold a window that ends at `now` — `/api/recent`,
 * `/api/recent-series`, `/api/delegation`, `/api/concurrency` on their `?window`
 * and `/api/summary` on today/this week/this month. A fixture pinned to a fixed
 * calendar date falls out of every one of those the day after it is written, and
 * an endpoint that returns `{}` for both providers "passes" a difference test by
 * being uniformly empty. So the rows are placed relative to the clock the server
 * will read.
 *
 * The two providers are given DIFFERENT token counts on purpose: every assertion
 * below is "these two answers are not the same object", and identical fixtures
 * would make a route that ignores the parameter indistinguishable from one that
 * honours it.
 */
/** Every row `seed` wrote, so the summary assertions can derive their own truth. */
const seeded: { provider: string; localDate: string; tokens: number }[] = [];

/** Every token this fixture wrote for one provider — the tests' own truth. */
const tokensOf = (provider: string) =>
  seeded.filter((r) => r.provider === provider).reduce((n, r) => n + r.tokens, 0);

function seed(): void {
  const now = Date.now();
  const at = (minsAgo: number) => new Date(now - minsAgo * 60_000);
  const iso = (d: Date) => d.toISOString();
  const local = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  for (const [i, mins] of [5, 12, 20].entries()) {
    const d = at(mins);
    rawInsert({
      messageId: `cl-${i}`,
      timestamp: iso(d),
      localDate: local(d),
      model: CLAUDE_MODEL,
      provider: "claude",
      project: CLAUDE_PROJECT,
      sessionId: "claude-session-1",
      input: 100,
      output: 20,
      agentId: null,
    });
    seeded.push({ provider: "claude", localDate: local(d), tokens: 120 });
  }
  // ONE SKILL TAG PER PROVIDER, so `/api/tags` has something to differ ABOUT.
  // Two empty lists differ only by their clock, and a route that ignored the
  // parameter would pass a difference test on them (measured — it did, before
  // these two rows existed).
  for (const [messageId, name] of [
    ["cl-0", "commit"],
    ["oc-0", "oc-skill"],
  ]) {
    store.db
      .query(
        `INSERT INTO message_tags (message_id, request_id, kind, name)
         VALUES (?, '', 'skill', ?)`,
      )
      .run(messageId!, name!);
  }
  for (const [i, mins] of [7, 15].entries()) {
    const d = at(mins);
    rawInsert({
      messageId: `oc-${i}`,
      timestamp: iso(d),
      localDate: local(d),
      model: OPENCODE_MODEL,
      provider: "opencode",
      project: OPENCODE_PROJECT,
      sessionId: "opencode-session-1",
      input: 9_000,
      output: 4_000,
      agentId: null,
    });
    seeded.push({ provider: "opencode", localDate: local(d), tokens: 13_000 });
  }
}

/**
 * A MIXED PROJECT: one Claude session with a real transcript on disk, one
 * opencode session with none. The fixture `/api/session-titles` needs, and the
 * mixing is the point — the title upgrade re-reads the first typed line off a
 * CLAUDE transcript (`sessionTranscriptFilesByStart` is Claude-only in SQL), so
 * "which sessions did the route pick" is answerable from the outside only when
 * the two providers share a project and exactly one of them has a file.
 *
 * ITS OWN PROJECT, not the opencode one: `/metrics` is Claude-only and asserted
 * to name no opencode project, so a Claude row in `beta` would have made that
 * guard fail for a reason that has nothing to do with it.
 */
const MIXED_PROJECT = "/srv/example/gamma";
const TITLED_SESSION = "claude-session-in-mixed-project";
const OC_TITLED_SESSION = "opencode-session-in-mixed-project";
const LONG_TITLE =
  "a first prompt long enough to be worth upgrading, which is the whole point of the head scan";

function seedMixed(): void {
  const file = join(dir, "titled.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      type: "user",
      sessionId: TITLED_SESSION,
      message: { role: "user", content: LONG_TITLE },
    }) + "\n",
  );
  const local = (x: Date) =>
    `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  // THE OPENCODE SESSION IS THE NEWER ONE, and that ordering is load-bearing
  // rather than incidental: `store.sessions` sorts by last activity and THEN
  // truncates, so a blind top-N of one row is the opencode session — which is
  // what makes "the provider reached the list call" observable at all. With the
  // two stamped the same instant the order is unspecified and the assertion that
  // depends on it passed against a route that dropped the parameter (measured).
  const d = new Date(Date.now() - 30 * 60_000);
  const ocD = new Date(Date.now() - 10 * 60_000);
  const localDate = local(d);
  rawInsert({
    messageId: "cl-titled",
    timestamp: d.toISOString(),
    localDate,
    model: CLAUDE_MODEL,
    provider: "claude",
    project: MIXED_PROJECT,
    sessionId: TITLED_SESSION,
    input: 1,
    output: 1,
    agentId: null,
    sourceFile: file,
  });
  seeded.push({ provider: "claude", localDate, tokens: 2 });
  rawInsert({
    messageId: "oc-titled",
    timestamp: ocD.toISOString(),
    localDate: local(ocD),
    model: OPENCODE_MODEL,
    provider: "opencode",
    project: MIXED_PROJECT,
    sessionId: OC_TITLED_SESSION,
    input: 5,
    output: 5,
    agentId: null,
  });
  seeded.push({ provider: "opencode", localDate: local(ocD), tokens: 10 });
  // The SHORT stored titles the upgrade exists to replace.
  for (const id of [TITLED_SESSION, OC_TITLED_SESSION]) {
    store.db
      .query(`INSERT INTO session_meta (session_id, title, created_at) VALUES (?, ?, ?)`)
      .run(id, "a first prompt long enough", d.toISOString());
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-provider-switch-"));
  store = new SqliteStore(join(dir, "srv.db"), { host: "mini" });
  seed();
  seedMixed();
  running = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterAll(() => {
  running.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

/**
 * EVERY CLOCK FIELD THESE PAYLOADS CARRY, dropped recursively before any two
 * bodies are compared.
 *
 * Both comparisons below would otherwise be tests of the wall clock rather than
 * of the parameter: two requests a millisecond apart differ on `generatedAt` —
 * which makes the "these differ" loop pass against a server that ignores
 * `?provider=` entirely (measured: it did) — and on `sinceIso`/`nowIso`, which
 * makes the "no param equals claude" loop fail against a server that is
 * perfectly correct (measured: it did, on a 1 ms `sinceIso`).
 */
function unclocked(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(unclocked);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => !["generatedAt", "sinceIso", "nowIso"].includes(k))
        .map(([k, x]) => [k, unclocked(x)]),
    );
  }
  return v;
}
const shape = (b: Record<string, unknown>) => JSON.stringify(unclocked(b));

/**
 * THE ELEVEN, each with the query it needs to be a non-empty answer, ending in
 * the separator `provider=` gets appended after.
 *
 * `?window=1440` on the four windowed routes rather than the default 60
 * minutes: the fixture's rows are minutes old, which the default covers, but a
 * day-wide window is what keeps this list from becoming a test of the fixture's
 * placement.
 */
const OVERVIEW_ROUTES = [
  "/api/summary?",
  "/api/projects?",
  "/api/usage?",
  // The SAME route's other branch. It reads its own `provider` into an options
  // FIELD rather than a positional argument, so it is a separate threading site
  // and a mutation sweep found it unpinned while the day branch was covered.
  "/api/usage?bucket=hour&hours=24&",
  "/api/models?",
  "/api/agents?",
  "/api/tags?kind=skill&",
  "/api/recent?window=1440&",
  "/api/recent-series?window=1440&",
  "/api/delegation?window=1440&",
  "/api/concurrency?window=1440&",
  "/api/sessions?",
] as const;

test("every overview route takes a provider, and the two answers differ", async () => {
  for (const route of OVERVIEW_ROUTES) {
    const claude = await get(`${route}provider=claude`);
    const opencode = await get(`${route}provider=opencode`);
    expect(claude.status).toBe(200);
    expect(opencode.status).toBe(200);
    expect([route, shape(claude.body) === shape(opencode.body)]).toEqual([route, false]);
  }
});

test("no `provider=` is Claude — except on the session list, which stays blind", async () => {
  for (const route of OVERVIEW_ROUTES) {
    const bare = await get(route.replace(/[?&]$/, "").replace(/&$/, ""));
    const claude = await get(`${route}provider=claude`);
    if (route === "/api/sessions?") {
      // THE ONE ASYMMETRY, and it is a ruling rather than an oversight: the
      // session list is where every drill-down is reached from, so an absent
      // param keeps PR 1's provider-blind answer — both providers' sessions,
      // still reachable. The switch scopes it by asking explicitly.
      const ids = (b: Record<string, unknown>) =>
        (b.sessions as { sessionId: string }[]).map((s) => s.sessionId).sort();
      expect(ids(bare.body)).toEqual([
        "claude-session-1",
        TITLED_SESSION,
        "opencode-session-1",
        OC_TITLED_SESSION,
      ].sort());
      expect(ids(claude.body)).toEqual(["claude-session-1", TITLED_SESSION].sort());
      expect(ids((await get(`${route}provider=opencode`)).body)).toEqual(
        ["opencode-session-1", OC_TITLED_SESSION].sort(),
      );
      continue;
    }
    expect([route, shape(bare.body)]).toEqual([route, shape(claude.body)]);
  }
});

test("the provider is validated before a route's own params, on every route", async () => {
  // UNIFORMITY, and `/api/tags` was the one route that had it the other way
  // round: it checked `kind` first, so a client sending two bad params got a
  // different error here than one route over — the kind of asymmetry nobody
  // notices until it is the thing being debugged.
  const both = await get("/api/tags?kind=bogus&provider=bogus");
  expect(both.status).toBe(400);
  expect(both.body.error).toBe(PROVIDER_ERROR);
  // ...and each param still answers for itself when it is the only bad one.
  expect((await get("/api/tags?kind=bogus&provider=claude")).body.error).toContain("kind");
  expect((await get("/api/tags?kind=skill&provider=bogus")).body.error).toBe(PROVIDER_ERROR);
});

test("a provider outside the vocabulary is a 400, and so is an empty one", async () => {
  // Including the session list: only its DEFAULT differs, never its vocabulary.
  for (const route of ["/api/summary?", "/api/sessions?"]) {
    for (const bad of ["postgres", ""]) {
      const r = await get(`${route}provider=${encodeURIComponent(bad)}`);
      expect([route, bad, r.status]).toEqual([route, bad, 400]);
      expect(r.body.error).toBe(`provider must be one of ${PROVIDERS.join(", ")}`);
    }
  }
});

test("`window=weekly` is a MONTH-to-date span under opencode, and a week under Claude", async () => {
  // ACCEPTANCE ITEM 9 at the source. The `weekly` token names the header's
  // "Since reset" CONTROL, and the two providers do not share a reset: Claude's
  // comes off the status-line snapshot, and the subscription behind opencode's
  // rows resets on the 1st.
  const now = new Date();
  const claude = resolveWindow("weekly", now, [], undefined, "claude");
  const opencode = resolveWindow("weekly", now, [], undefined, "opencode");
  expect(opencode.sinceIso).toBe(monthStartInstant(now).toISOString());
  expect(opencode.sinceIso).not.toBe(claude.sinceIso);
  // The LABEL is unchanged either way: it is the token a caller re-requests to
  // get the same span, and the client compares it verbatim. Which reset it was
  // is named in words on the chart caption instead.
  expect(opencode.label).toBe("weekly");
  expect(claude.label).toBe("weekly");
  // The default argument is Claude's, so every pre-switch caller is untouched.
  expect(resolveWindow("weekly", now, [], undefined)).toEqual(claude);
  // ...and a minutes window is a rolling span under both — the month rule
  // belongs to the reset token alone.
  expect(resolveWindow("1440", now, [], undefined, "opencode")).toEqual(
    resolveWindow("1440", now, [], undefined, "claude"),
  );
});

test("the opencode weekly window reads no rate-limit snapshot", async () => {
  // A snapshot dir that WOULD change the answer if it were read: `resolveWindow`
  // hands `weekly` to `weeklyWindowFor`, which anchors on the snapshot. Pointing
  // both calls at the same non-existent directory proves nothing, so the check
  // is that the opencode answer is the calendar's regardless of what Claude's
  // does with the same dirs.
  const now = new Date();
  const withDirs = resolveWindow("weekly", now, [join(dir, "ratelimits")], undefined, "opencode");
  const withNone = resolveWindow("weekly", now, [], undefined, "opencode");
  expect(withDirs).toEqual(withNone);
  expect(withDirs.sinceIso).toBe(monthStartInstant(now).toISOString());
});

test("the opencode month window's grid starts ON the 1st, and Claude's still floors to the epoch", async () => {
  // THE BUCKET ORIGIN, which is where a correct span still drew the wrong axis.
  // Both grids floor a bucket index from the UNIX EPOCH (`recentByModelBuckets`,
  // `concurrencyBuckets`), and that origin only ever agreed with the window
  // because every window before this one was either a rolling span or a
  // snapshot reset — neither of which is read as a calendar. The opencode month
  // starts at LOCAL midnight on the 1st and spans past 7 days, which puts it on
  // the 1440-minute rung: floored from the epoch, the first column started up to
  // 23 hours BEFORE the window (measured on this machine: `sinceIso`
  // 2026-07-31T22:00Z, first bucket 2026-07-31T00:00Z) and every day column
  // after it was offset by the same amount — so a row stamped local 2026-05-01
  // was drawn in a column labelled 2026-04-30.
  // A REAL ZONE **AND A FROZEN MID-MONTH CLOCK**, both set for the length of
  // this test, and neither is enough on its own:
  //
  //   * THE ZONE. Whatever zone the machine is in is the zone the routes read
  //     (the server takes the clock in-process), and at UTC local midnight IS
  //     the epoch grid's midnight, where this whole defect is invisible — the
  //     first version of this test passed against the unfixed server for that
  //     reason alone. Europe/Oslo is the machine's own zone and the one the
  //     defect was measured in.
  //   * THE DATE. `seriesBucketMinutes` only reaches the 1440-minute rung above
  //     a 7-day span, so for the first week of every month the month-to-date
  //     window is bucketed at 60 minutes or less — and local midnight in a
  //     whole-hour zone sits exactly on every one of those grids, so the
  //     unfixed epoch origin gives the same first column as the fixed one.
  //     Run on the 1st, the assertions below cannot fail whatever the server
  //     does (measured: reverting `bucketOriginIso` in `limits.ts` left this
  //     test green). `2026-08-20` is 20 days in, which puts the window on the
  //     day rung — asserted outright below, since THAT is the precondition,
  //     not the modulo.
  //
  // RESTORED BY NAME off `Intl`, not by remembering `process.env.TZ`: that var
  // is unset in a normal run and unset is not a value that can be put back (a
  // `delete` leaves bun on whichever zone was last set — measured), and by the
  // time this file runs another suite may already have set one. Same helper
  // shape as `inZone` in `test/webclient.test.ts`, for the same reason. The
  // clock is put back with a bare `setSystemTime()`, which is bun's own "use
  // the real one again" — every later test in this file is written against the
  // fixture's `Date.now()`-relative rows.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offsetBefore = new Date().getTimezoneOffset();
  process.env.TZ = "Europe/Oslo";
  setSystemTime(new Date("2026-08-20T09:00:00.000Z"));
  try {
    // CEST, i.e. the skew is live. Read off the FROZEN date rather than the
    // real one, so this is a fact about 20 August and not about the month the
    // suite happens to run in — Oslo is +1 from November to March.
    expect(new Date().getTimezoneOffset()).toBe(-120);
    for (const path of ["/api/recent-series", "/api/concurrency"]) {
      const { body } = await get(`${path}?window=weekly&provider=opencode`);
      const since = Date.parse(String(body.sinceIso));
      const buckets = body.buckets as { start: string }[];
      expect(buckets.length).toBeGreaterThan(0);
      // THE PRECONDITION THAT ACTUALLY BITES: the day rung. On any finer rung
      // the two origins agree in this zone and nothing below can fail.
      expect(body.bucketMinutes).toBe(1440);
      // ...and the window itself is local midnight on the 1st, which is not on
      // the epoch's day grid here.
      expect(since % 86_400_000).not.toBe(0);
      // The column the caption promises: "Since the 1st of the month".
      expect(buckets[0]!.start).toBe(String(body.sinceIso));
      // ...and nothing before the window it is a window of.
      for (const b of buckets) expect(Date.parse(b.start)).toBeGreaterThanOrEqual(since);
    }
  } finally {
    setSystemTime();
    process.env.TZ = zone;
  }
  expect(new Date().getTimezoneOffset()).toBe(offsetBefore);

  // ...AND THE CLAUDE ARM IS UNTOUCHED, which is the constraint the fix is
  // bounded by: its grids stay floored from the epoch, so every saved URL and
  // Grafana panel keeps the columns it had. A rolling window's first bucket is
  // therefore normally BEFORE `sinceIso` — the partial edge the client's own
  // `firstBucketPartial` exists to drop — and that is the shape asserted here.
  for (const [path, bucketMin] of [
    ["/api/recent-series", 30],
    ["/api/concurrency", 30],
  ] as const) {
    const { body } = await get(`${path}?window=1440&provider=claude`);
    const since = Date.parse(String(body.sinceIso));
    const buckets = body.buckets as { start: string }[];
    expect(body.bucketMinutes).toBe(bucketMin);
    const step = bucketMin * 60_000;
    expect(Date.parse(buckets[0]!.start)).toBe(Math.floor(since / step) * step);
  }
});

test("the guarded surfaces do not move when opencode rows are present", async () => {
  // ACCEPTANCE ITEM 3, at the HTTP layer: `/metrics` and `/api/limits` are
  // Claude-only unconditionally, and neither takes a provider. The fixture holds
  // opencode rows with ~65x the tokens of the Claude ones, so a leak into either
  // would be unmissable.
  // DERIVED FROM THE FIXTURE, not a literal: `seeded` is what that array is for,
  // and a literal here goes stale the moment a row is added for another test —
  // which is exactly how this line broke when the mixed project arrived.
  const claudeTokens = tokensOf("claude");
  const metrics = await fetch(`${base}/metrics`).then((r) => r.text());
  const totalLine = metrics
    .split("\n")
    .find((l) => l.startsWith("claudeusage_tokens_total{") && l.includes(CLAUDE_MODEL));
  expect(totalLine).toBeDefined();
  // Every token line names a Claude model; not one names the opencode one.
  expect(metrics).not.toContain(OPENCODE_MODEL);
  expect(metrics).not.toContain(OPENCODE_PROJECT);
  // The summary's Claude arm equals the fixture's Claude tokens exactly — which
  // is the same number `/metrics` is built from.
  const summary = await get("/api/summary?provider=claude");
  expect((summary.body.allTime as { totalTokens: number }).totalTokens).toBe(claudeTokens);
  // ...and `/api/limits` refuses the parameter's vocabulary rather than
  // honouring it: it never learned about `provider`, so an opencode request is
  // simply the same Claude-only payload.
  const bare = await get("/api/limits");
  const asked = await get("/api/limits?provider=opencode");
  expect(asked.status).toBe(200);
  expect(JSON.stringify(bare.body.fable)).toBe(JSON.stringify(asked.body.fable));
});

test("/api/session-titles is scoped like the list it upgrades, not blind", async () => {
  // THE PAIRED ROUTE. `/api/sessions` is what the project page lists and
  // `/api/session-titles` is what upgrades those rows' titles in place, and the
  // two pick their top-N with the SAME call — so a provider on one and not the
  // other is two different top-Ns, and a title that lands on a row that is not
  // there. Measured against the live database before this: 6 of 6 opencode
  // sessions of one project were absent from the blind title set, and the
  // server head-scanned up to 200 unrelated Claude transcripts to build it.
  //
  // The fixture's mixed project holds one session of each provider, and only
  // the Claude one has a transcript on disk — so the titles map names exactly
  // which sessions the route asked for.
  const q = `project=${encodeURIComponent(MIXED_PROJECT)}&limit=50`;

  const claude = await get(`/api/session-titles?${q}&provider=claude`);
  expect(Object.keys(claude.body.titles as object)).toEqual([TITLED_SESSION]);
  expect((claude.body.titles as Record<string, string>)[TITLED_SESSION]).toBe(LONG_TITLE);

  // ...and under opencode, NOTHING — not the Claude session's first prompt.
  // opencode rows carry no Claude transcript (`sessionTranscriptFilesByStart` is
  // Claude-only in SQL), so there is nothing to upgrade and the route says so
  // rather than answering with the other corpus's prose.
  //
  // COUNTED, NOT JUST COMPARED. Once the list is scoped, an EMPTY map is what
  // the scanning path would return too — every opencode session resolves no
  // file — so the response alone cannot tell "answered early" from "scanned 200
  // sessions to find nothing". The route decides it early on purpose (that is
  // the cost, not the answer), and a counter is the only place that decision is
  // visible. Restored on the way out; this store is shared with every test in
  // this file.
  const realFiles = store.sessionTranscriptFilesByStart.bind(store);
  let scans = 0;
  store.sessionTranscriptFilesByStart = ((id: string) => {
    scans++;
    return realFiles(id);
  }) as SqliteStore["sessionTranscriptFilesByStart"];
  let opencode: Awaited<ReturnType<typeof get>>;
  let claudeScans = 0;
  try {
    opencode = await get(`/api/session-titles?${q}&provider=opencode`);
    expect(scans).toBe(0);
    // The control: the same request under Claude DOES scan, so the zero above is
    // the early return and not a counter that was never wired up.
    await get(`/api/session-titles?${q}&provider=claude`);
    claudeScans = scans;
  } finally {
    store.sessionTranscriptFilesByStart = realFiles;
  }
  expect(claudeScans).toBeGreaterThan(0);
  expect(opencode.body.titles).toEqual({});

  // ...AND THE SCOPE IS ON THE LIST ITSELF, not only on the early return above.
  // With the top-N truncated, a blind list spends its rows on whichever sessions
  // rank highest by spend — here the opencode one — and the Claude session is
  // never scanned at all, which is the shape measured against the live database
  // (6 of 6 opencode sessions of one project missing from the blind set, while
  // the server head-scanned unrelated Claude transcripts to fill it).
  const one = await get(`/api/session-titles?${q.replace("limit=50", "limit=1")}&provider=claude`);
  expect(Object.keys(one.body.titles as object)).toEqual([TITLED_SESSION]);

  // The no-param default stays BLIND, exactly as `/api/sessions`' does — the two
  // must agree about the default as well as about the parameter.
  const blind = await get(`/api/session-titles?${q}`);
  expect(Object.keys(blind.body.titles as object)).toEqual([TITLED_SESSION]);

  // ...and the vocabulary is the same closed one, with the same 400.
  expect((await get(`/api/session-titles?${q}&provider=nope`)).status).toBe(400);
  expect((await get(`/api/session-titles?${q}&provider=`)).status).toBe(400);
});

test("`/api/agents` gets the provider in the PROVIDER slot, not the session one", async () => {
  // The regression this PR shipped in its first draft: `agentTypeTotals(sinceIso,
  // sessionId, provider)` was called `(sinceIso, provider)`, so `"claude"` bound
  // to `m.session_id` and the route answered an empty list for BOTH providers —
  // which the difference test above cannot see, since two empty lists differ
  // only by the clock. Asserted on CONTENT, not on inequality.
  const claude = await get("/api/agents?provider=claude");
  const rows = claude.body.agents as { agentType: string; totalTokens: number }[];
  expect(rows.map((r) => r.agentType)).toContain("(main session)");
  expect(rows.reduce((n, r) => n + r.totalTokens, 0)).toBe(tokensOf("claude"));
  const opencode = await get("/api/agents?provider=opencode");
  const ocRows = opencode.body.agents as { totalTokens: number }[];
  expect(ocRows.reduce((n, r) => n + r.totalTokens, 0)).toBe(tokensOf("opencode"));
  // ...and the two are different numbers, so neither assertion above could be
  // satisfied by a route that answered the other corpus.
  expect(tokensOf("claude")).not.toBe(tokensOf("opencode"));
});

test("/api/summary reports which corpora the machine holds, the same on both arms", async () => {
  // The field the dashboard decides whether to OFFER the switch on. It is a fact
  // about the DATABASE, not about the provider asked for — a request scoped to
  // one corpus still has to be able to say the other exists, or a stored
  // preference for a corpus that is gone could never be refuted (the batch is
  // issued under that preference).
  const claude = await get("/api/summary?provider=claude");
  const opencode = await get("/api/summary?provider=opencode");
  const bare = await get("/api/summary");
  expect(claude.body.providersPresent).toEqual(["claude", "opencode"]);
  expect(opencode.body.providersPresent).toEqual(["claude", "opencode"]);
  expect(bare.body.providersPresent).toEqual(["claude", "opencode"]);
  // The three equalities above are the whole check, and they already pin the
  // vocabulary ORDER — `PROVIDERS` is `["claude", "opencode"]`, so a route
  // answering the reverse fails every one of them. A fourth line asserting
  // "...and not the reverse" used to stand here; it could not fail after them,
  // and a test that cannot fail is a claim, not a guard. A store holding one
  // corpus is `test/store.test.ts`'s case, where the absent arm is the point.
});

test("/api/summary re-points EVERY field, not just the ones a diff would notice", async () => {
  // A body-level "these two differ" check is satisfied by ONE field moving, and
  // this payload has five. A mutation sweep proved it: dropping the provider
  // from `grandTotals`, `totalsForDate` and `unknownModelTokens` each left the
  // difference test green, because `thisWeek` and `thisMonth` still differed.
  // So each field is asserted against the fixture's own rows.
  const total = (p: string) =>
    seeded.filter((r) => r.provider === p).reduce((n, r) => n + r.tokens, 0);
  const today = (p: string) =>
    seeded
      .filter((r) => r.provider === p && r.localDate === todayStr())
      .reduce((n, r) => n + r.tokens, 0);
  for (const p of PROVIDERS) {
    const body = (await get(`/api/summary?provider=${p}`)).body;
    expect((body.allTime as { totalTokens: number }).totalTokens).toBe(total(p));
    expect((body.today as { totalTokens: number }).totalTokens).toBe(today(p));
  }
  // The unknown-model bucket is an INGEST-HEALTH read and it is parameterised
  // too: `gpt-5-codex` has no price row, `claude-opus-4-8` does, so the two
  // providers' buckets are different lists rather than different numbers.
  const names = (b: Record<string, unknown>) =>
    (b.unknownModel as { model: string }[]).map((m) => m.model);
  expect(names((await get("/api/summary?provider=opencode")).body)).toEqual([OPENCODE_MODEL]);
  expect(names((await get("/api/summary?provider=claude")).body)).toEqual([]);
});

test("`hiddenProviders` drops a provider from providersPresent and from nothing else", async () => {
  // Same store as every test above (it holds both corpora), served by a second
  // server whose config hides opencode — the mini's deployment.
  const hidden = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
    hiddenProviders: ["opencode"],
  });
  try {
    const at = (path: string) =>
      fetch(`http://127.0.0.1:${hidden.port}${path}`).then(
        async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }),
      );
    expect((await at("/api/summary")).body.providersPresent).toEqual(["claude"]);
    // A direct `?provider=opencode` read still answers the opencode corpus.
    const oc = await at("/api/summary?provider=opencode");
    expect(oc.status).toBe(200);
    expect(oc.body.providersPresent).toEqual(["claude"]);
    expect((oc.body.allTime as { totalTokens: number }).totalTokens).toBe(tokensOf("opencode"));
  } finally {
    hidden.stop();
  }
});

