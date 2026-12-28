// The LIVE panel's DOM: the click contract, the subagent tree and the swap.
//
// The first test in this repo that drives real DOM, and it exists because
// live-nesting PR 2 made the panel's click routing something a reader cannot
// verify by eye: one handler on a block whose contents are replaced wholesale
// every 10s, routing four kinds of target, on a node that may have been created
// back when the session had no children at all. Every regression this file
// guards against is invisible in a screenshot and obvious in a click.
//
// HAPPY-DOM IS REGISTERED HERE, IN THIS FILE, and never as a repo-wide
// `test.preload`. Registration replaces `globalThis.fetch` with the DOM's, and
// four test files in this suite drive real Bun servers over `fetch`
// (server.test.ts alone makes ~50 calls). `afterAll` unregisters so the rest of
// the run gets its own fetch back.
//
// Most of it imports `liveview.ts` rather than `webclient.ts`, because that is
// where the panel lives. The entry point itself is now importable too — see the
// last describe in this file, which pins that: `webclient.ts` used to paint a
// route and install two polling timers by the mere act of being imported, and
// the test process would hang. That work moved into `mount()`.
//
// AND IT IS NO LONGER ONE FILE'S SUITE. The limits cards, the pacing prose and
// the burn-up chart moved to `limitspanel.ts`, and the marks the by-model and
// concurrency charts paint in common to `chartpaint.ts`, so the describes below
// import whichever module owns the thing under test — `limitspanel.ts` for the
// cards and the chart, `chartpaint.ts` for the weekly-budget overlay,
// `webclient.ts` for the by-model panel and the entry point's own state,
// `webshared.ts` for what both sides read. Where a describe straddles the seam
// it takes two bindings, named for their modules.
//
// ONE SERVER-SIDE IMPORT, deliberately: `../src/limits` for `FABLE_MODEL_LIKE`.
// The client may not import that module (it reaches `node:fs` through
// `ratelimits.ts`, and nothing in the browser bundle may), so the Fable prefix
// is spelled twice — and this file is the only place the two spellings can be
// pinned against each other. A test process has no such restriction.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

import {
  liveAgentsExpanded,
  liveAttachUrl,
  liveFoldOpen,
  liveProseFragment,
  liveTreeOpen,
  renderLivePanel,
  setLiveNarration,
  setLiveRepaint,
  swapLivePanel,
  type LimitWindow,
  type Limits,
  type Live,
  type LiveAgentRow,
  type LiveSession,
  type Pace,
  type Projection,
} from "../src/liveview";
import { MD_TABLE } from "../src/format";
// The one server-side value this file pins a client constant against: the Fable
// card filters the shared weekly series by model, and its prefix has to be the
// same claim as the server's SQL `LIKE`. The client cannot import it (this
// module ends up in the browser bundle; `limits.ts` reaches `node:fs`), so the
// test is where the two spellings meet.
import { FABLE_MODEL_LIKE } from "../src/limits";
// No `slotOfWeek` import any more, and its absence is the point: the client used
// to restate the server's hour-of-week indexing and this file pinned the two
// copies together. The payload ships epoch ranges now, so there is no second
// definition to keep in step — and no zone in which the client can disagree.
import type { RecentModelSeries } from "../src/webshared";
import type { TimelineSpan } from "../src/store";
// THE PLAN STRIP'S TEST IMPORTS ITS OWN SERVER-SIDE MACHINERY, and the file's
// "one server-side import" note above is now two: the strip is a JOIN, and a
// renderer test that typed its input by hand would pin nothing about it. See the
// describe at the foot of this file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { LivePlanIndex } from "../src/planlive";
import {
  EXEC,
  seedPlanStore,
  writePlanDir,
} from "./plan-fixture";

beforeAll(() => {
  // A real origin, not `about:blank`: the assertions are all about `location.hash`.
  GlobalRegistrator.register({ url: "http://localhost:8787/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

// --- fixtures ----------------------------------------------------------------

const NOW_ISO = "2026-07-31T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function session(over: Partial<LiveSession> & { sessionId: string }): LiveSession {
  return {
    project: "/Users/rune/source/private/claude-usage",
    projectPending: false,
    title: "a live session",
    model: "Opus 5",
    cwd: null,
    contextPct: null,
    contextTokens: null,
    sessionCostUSD: 1.5,
    sessionDurationMs: 60_000,
    lastHeartbeatIso: NOW_ISO,
    lastHeartbeatAgeSeconds: 1,
    hooksFirstSeenIso: NOW_ISO,
    lastEventIso: NOW_ISO,
    state: "working",
    stateSinceIso: new Date(NOW_MS - 60_000).toISOString(),
    lastAdvancedAtMs: NOW_MS - 5_000,
    lastActiveAtMs: NOW_MS - 5_000,
    burnPerHour: null,
    // THE THREE CAMPAIGN FIELDS, spelled out because the type now REQUIRES them
    // (`| null`, not optional). A fixture that could leave them off is a fixture
    // that can silently measure a payload the server no longer sends.
    said: null,
    toolsSince: null,
    toolsThisTurn: null,
    ...over,
  };
}

function agent(over: Partial<LiveAgentRow> & { agentId: string }): LiveAgentRow {
  return {
    agentType: "opus-finder",
    skill: "fable-orchestrate",
    model: "claude-opus-5",
    state: "running",
    tokens: 1000,
    costUSD: 0.42,
    startedAt: new Date(NOW_MS - 120_000).toISOString(),
    toolName: null,
    toolSummary: null,
    // Required `| null` since PR 4's fix round — see `session` above.
    toolCount: null,
    said: null,
    toolsSince: null,
    ...over,
  };
}

function live(sessions: LiveSession[]): Live {
  return {
    generatedAt: NOW_ISO,
    staleAfterSeconds: 600,
    toldIdleAfterSeconds: 86_400,
    unaliasedHosts: [],
    hosts: [{ host: "mini", sessions, signalLagSeconds: 60, synced: false }],
  };
}

/** Render and mount, the way the overview does on first paint. */
function paint(l: Live): HTMLElement {
  const panel = renderLivePanel(l, null);
  expect(panel).not.toBeNull();
  document.body.replaceChildren(panel!);
  return panel!;
}

/** Re-render and swap, the way the 10s poll does. Returns the panel on screen. */
function poll(current: HTMLElement, l: Live): HTMLElement {
  const next = renderLivePanel(l, null);
  expect(next).not.toBeNull();
  swapLivePanel(current, next!);
  return next!;
}

function block(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.live-row[data-session="${id}"]`);
  expect(node).not.toBeNull();
  return node!;
}

function agentIds(scope: HTMLElement): string[] {
  return [...scope.querySelectorAll<HTMLElement>("[data-agent]")].map((n) => n.dataset.agent!);
}

function click(node: Element): void {
  // CANCELABLE, like a real click. It used to be `{ bubbles: true }` alone, and
  // that is not a detail: `preventDefault()` on a non-cancelable event is a
  // silent no-op, so a test that suppressed a link's default action did not —
  // happy-dom went on to `window.open` the href for real, which is a real
  // network request out of the test process.
  node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

/** The per-session twisty, or null on a block that has no tree to open. */
function twisty(id: string): HTMLElement | null {
  return block(id).querySelector<HTMLElement>("[data-twisty]");
}

beforeEach(() => {
  liveAgentsExpanded.clear();
  liveFoldOpen.clear();
  liveTreeOpen.clear();
  // THE NARRATION PREFERENCE IS MODULE STATE TOO: a case that turns narration
  // off leaves every later case rendering a panel with no sentences on it, which
  // reads as twenty unrelated failures rather than as one. This resets the flag
  // AND the stored value in one call — `setLiveNarration` persists — and it goes
  // through that function rather than touching `localStorage` here, because one
  // describe below deletes the global outright to test a storage-blocked origin.
  setLiveNarration(true);
  setLiveRepaint(() => {});
  location.hash = "";
  document.body.replaceChildren();
});

// --- the click contract ------------------------------------------------------

describe("the live panel's click routing", () => {
  test("(a) a parent row still routes to its own session AFTER a swap", () => {
    const payload = live([session({ sessionId: "s1" })]);
    const first = paint(payload);
    const kept = block("s1");
    const next = poll(first, payload);

    // The point of the swap: the node in the document is the ORIGINAL object,
    // carrying the handler it was born with.
    expect(block("s1")).toBe(kept);
    expect(next.contains(kept)).toBe(true);

    click(kept.querySelector("[data-parent-row]")!);
    expect(location.hash).toBe("#/session/s1");
  });

  test("(b) a child row routes to the AGENT, never to the session", () => {
    const payload = live([
      session({ sessionId: "s1", agents: [agent({ agentId: "ag-7" })] }),
    ]);
    paint(payload);
    const row = document.querySelector<HTMLElement>('[data-agent="ag-7"]')!;

    click(row);
    expect(location.hash).toBe("#/session/s1/agent/ag-7");
    expect(location.hash).not.toBe("#/session/s1");
  });

  test("(d) a session rendered FLAT and then fanned out routes its new children", () => {
    // The regression the whole one-handler rule exists for: `swapLivePanel`
    // copies children and className and nothing else, so a block rendered
    // without agents keeps its original handler forever. If that handler had
    // been the flat "navigate to the session" one, every click on a child row
    // that appeared later would open the parent instead.
    const flat = live([session({ sessionId: "s1" })]);
    const first = paint(flat);
    const born = block("s1");
    expect(agentIds(born)).toEqual([]);

    const grown = live([
      session({
        sessionId: "s1",
        agents: [
          agent({ agentId: "ag-1" }),
          agent({ agentId: "ag-2" }),
          agent({ agentId: "ag-3" }),
        ],
      }),
    ]);
    poll(first, grown);
    expect(block("s1")).toBe(born); // same node, original handler

    click(document.querySelector('[data-agent="ag-2"]')!);
    expect(location.hash).toBe("#/session/s1/agent/ag-2");
  });

  test("a CONTROL nested inside an agent row toggles, and never navigates", () => {
    // The PR 4 footgun, pinned. Every branch of the handler matches with
    // `closest`, so a control drawn INSIDE a row matches the row's selector
    // too — and whichever branch is tested first wins. Controls must therefore
    // be tested before links, at any nesting depth. (PR 4 draws the per-row
    // twisty; the nesting itself is what this test fixes in place.)
    paint(live([session({ sessionId: "s1", agents: [agent({ agentId: "ag-1" })] })]));
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    const control = document.createElement("span");
    control.dataset.more = "";
    row.append(control);

    click(control);
    expect(liveAgentsExpanded.has("s1")).toBe(true);
    expect(location.hash).toBe(""); // NOT the agent's drill-down

    // The row around it still routes to the agent — the ordering fixes the
    // control, it does not disarm the row.
    click(row.querySelector(".live-ktype")!);
    expect(location.hash).toBe("#/session/s1/agent/ag-1");
  });

});

// --- the tree ----------------------------------------------------------------

describe("the subagent tree", () => {
  test("(c) child order is stable across two renders of shuffled input", () => {
    const running = (id: string, minutesAgo: number) =>
      agent({
        agentId: id,
        state: "running",
        startedAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(),
      });
    const done = (id: string, minutesAgo: number) =>
      agent({
        agentId: id,
        state: "just-finished",
        startedAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(),
      });
    // Running before finished, then startedAt, then agentId.
    const expected = ["r-old", "r-new", "d-old", "d-new"];

    const first = paint(
      live([
        session({
          sessionId: "s1",
          agents: [done("d-new", 1), running("r-new", 2), done("d-old", 9), running("r-old", 8)],
        }),
      ]),
    );
    expect(agentIds(block("s1"))).toEqual(expected);

    poll(
      first,
      live([
        session({
          sessionId: "s1",
          agents: [running("r-new", 2), done("d-old", 9), running("r-old", 8), done("d-new", 1)],
        }),
      ]),
    );
    expect(agentIds(block("s1"))).toEqual(expected);
  });

  test("rendering does not reorder the caller's retained payload", () => {
    // `renderLivePanel` used to sort `l.hosts` IN PLACE, writing to the payload
    // webclient.ts holds between polls and hands back to every repaint.
    const payload = live([session({ sessionId: "s1" })]);
    payload.hosts = [
      { host: "mini", sessions: [session({ sessionId: "s1" })], signalLagSeconds: 60, synced: false },
      {
        host: "macpro",
        sessions: [session({ sessionId: "s2" })],
        signalLagSeconds: 60,
        synced: false,
      },
    ];
    const before = payload.hosts.map((h) => h.host);
    paint(payload);
    expect(payload.hosts.map((h) => h.host)).toEqual(before);
    // …while the panel itself is still drawn in host order.
    expect([...document.querySelectorAll(".live-host .pill")].map((n) => n.textContent)).toEqual([
      "macpro",
      "mini",
    ]);
  });

  test("a duplicated session id costs node identity, never a row", () => {
    // A corrupt disk mirror can restore the same session under two host groups
    // (heartbeat.ts restores without deduping). A last-wins keep map plus
    // `replaceWith` — which MOVES a node — silently deleted one of the two.
    const dup = () =>
      live([session({ sessionId: "dup", title: "one" }), session({ sessionId: "dup", title: "two" })]);
    const first = paint(dup());
    expect(first.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);

    const second = poll(first, dup());
    expect(second.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);
    expect(document.querySelectorAll('.live-row[data-session="dup"]').length).toBe(2);
    // Both are still real, clickable blocks.
    for (const b of document.querySelectorAll<HTMLElement>('.live-row[data-session="dup"]')) {
      location.hash = "";
      click(b.querySelector("[data-parent-row]")!);
      expect(location.hash).toBe("#/session/dup");
    }
  });

  test("a prompt-authored tool summary is TEXT, never markup", () => {
    // A `Bash` summary is the command line verbatim — prompt-authored content
    // arriving from another machine. Since PR 4's fix round it reaches the panel
    // only through `title`, which is a PROPERTY assignment and never parsed as
    // markup; the tool NAME still reaches the quiet cell as a text node.
    paint(
      live([
        session({
          sessionId: "s1",
          toolName: "<b>Bash</b>",
          toolSummary: "<img src=x onerror=alert(1)>",
          said: null,
          agents: [
            agent({
              agentId: "ag-1",
              toolName: "Bash",
              toolSummary: "<img src=x onerror=alert(1)>",
            }),
          ],
        }),
      ]),
    );
    const row = document.querySelector<HTMLElement>('[data-agent="ag-1"]')!;
    expect(row.querySelector("img")).toBeNull();
    expect(row.title).toContain("<img src=x onerror=alert(1)>");
    // The main loop's quiet cell prints the NAME, as characters.
    const cell = block("s1").querySelector<HTMLElement>(".live-krow.main .live-tool")!;
    expect(cell.querySelector("b")).toBeNull();
    expect(cell.textContent).toContain("<b>Bash</b>");
  });

});

// --- the rail ----------------------------------------------------------------

describe("the money rail", () => {

  test("a NULL cost with a live burn still shows the burn — in the tooltip", () => {
    // THE REGRESSION THIS FILE MISSED. `sessionCostUSD` is null for a session
    // that has never rendered a status line (`rec.latest?.sessionCostUSD ?? null`
    // in routes.ts) — a hook-born row, the normal state of a session on a mac
    // that has not printed a status line yet. Its burn is DB-derived and can be
    // perfectly live. `railCell` returned early on a null text, BEFORE assigning
    // the tooltip, so both figures live-row v3 moved into that tooltip vanished
    // from the row entirely: an empty cell, and no way to reach either number.
    paint(live([session({ sessionId: "s1", sessionCostUSD: null, burnPerHour: 3.2 })]));
    const cost = block("s1").querySelector<HTMLElement>(".live-cost")!;
    expect(cost.textContent).toBe("—");
    expect(cost.title).toContain("no cost yet");
    expect(cost.title).toContain("$3.20/h measured over the last 15 minutes");
  });

});

// --- the per-session collapse twisty -----------------------------------------

describe("the per-session collapse twisty", () => {
  test("drawing the other subscription's view keeps what was opened in this one", () => {
    liveTreeOpen.set("mine", false);
    const l = live([
      session({ sessionId: "mine", corpus: "claude" }),
      session({ sessionId: "work-1", corpus: "claude-work" }),
    ]);
    expect(renderLivePanel(l, null, false, "claude-work")).not.toBeNull();
    expect(liveTreeOpen.get("mine")).toBe(false);
  });

  const running = (id: string) => agent({ agentId: id, state: "running" });
  const finished = (id: string) => agent({ agentId: id, state: "just-finished" });

  /** A session with one running and two finished agents — the default-open shape. */
  const busy = (agents = [running("r-1"), finished("d-1"), finished("d-2")]) =>
    live([
      session({
        sessionId: "s1",
        toolName: "Bash",
        toolSummary: "bun test",
        toolsThisTurn: 12,
        said: { text: "Fanning out the reviewers.", atIso: NOW_ISO, skipped: [], truncated: false },
        toolsSince: 1,
        agents,
      }),
    ]);

  /**
   * Collapse a fan-out and hand back its chip.
   *
   * The click is CONDITIONAL because the desktop default is not: a fan-out with
   * anything running draws open and has to be closed, one that has entirely
   * returned already draws closed and clicking it would OPEN it — and the chip
   * this returns only exists on a closed block. An unconditional click made
   * every all-finished case in this file dereference a null.
   */
  const collapsedChip = (agents: LiveAgentRow[]): HTMLElement => {
    const first = paint(busy(agents));
    if (twisty("s1")!.dataset.twisty === "open") {
      click(twisty("s1")!);
      poll(first, busy(agents)); // the repaint the toggle asks webclient for
    }
    return block("s1").querySelector<HTMLElement>(".live-agents-sum")!;
  };

  test("an unpriced fan-out draws no cost at all, never a $0.00", () => {
    // Zero is a CLAIM here — "these agents cost nothing" — and the ordinary
    // reading is "nothing has priced them yet": a host between ingests, an agent
    // whose first status line has not landed. Blank is the honest one.
    const chip = collapsedChip([
      { ...running("r-1"), costUSD: 0 },
      { ...finished("d-1"), costUSD: 0 },
    ]);
    expect(chip.querySelector(".live-agents-cost")).toBeNull();
    expect(chip.textContent).toBe("2 agents · 1 running");
  });

  test("…and 'rounds it the way the rail does' means the rail's OWN rounding", () => {
    // THE FIX ROUND'S BUG, and the reason the test above did not catch it: it
    // used 0.005, where `Math.round(x * 100)` and `formatUsd` happen to agree.
    // They do not agree in general. `formatUsd` goes through `toLocaleString`,
    // which rounds the shortest decimal that round-trips ("0.145") half away from
    // zero; `x * 100` rounds the BINARY double, and 0.145 * 100 is
    // 14.499999999999998. Measured on the panel: three agents at 0.145 drew
    // `$0.15` on their rails and `$0.42` on the chip — the exact "the chip
    // disagrees with the rows it folds" defect this whole rule exists to stop,
    // one carry lower.
    //
    // ASSERTED AGAINST THE DRAWN RAILS, not against a literal I computed: the
    // claim is "the chip equals this column", so the column is what it is
    // compared to. The three literals are the carries `x * 100` gets wrong
    // (14.4999… / 100.4999… / 857.4999…).
    for (const [cost, rails, chipText] of [
      [0.145, "$0.15", " · $0.45"],
      [1.005, "$1.01", " · $3.03"],
      [8.575, "$8.58", " · $25.74"],
    ] as const) {
      // RUNNING agents, so the desktop default draws the block OPEN and the rows
      // are on screen to be read; `collapsedChip` then closes it for the chip.
      const agents = [0, 1, 2].map((i) => ({ ...running(`r-${i}`), costUSD: cost }));
      // Open first, and read what the rows themselves say.
      paint(busy(agents));
      const drawn = [...block("s1").querySelectorAll(".live-kcost")].map((n) => n.textContent);
      expect(drawn).toEqual([rails, rails, rails]);
      document.body.replaceChildren();
      liveTreeOpen.clear();
      // …then fold it, and require the chip to be their sum, in cents.
      const chip = collapsedChip(agents);
      expect(chip.querySelector(".live-agents-cost")!.textContent).toBe(chipText);
      document.body.replaceChildren();
      liveTreeOpen.clear();
    }
  });

  test("one non-finite cost costs the chip that agent, not the whole figure", () => {
    // Measured: a single `NaN` poisoned the `reduce`, the `> 0` gate went false,
    // and a real $0.42 DISAPPEARED off the chip rather than being mis-stated.
    // The rest of the fan-out is still true, so the rest of the fan-out is what
    // is drawn.
    const chip = collapsedChip([
      { ...running("r-1"), costUSD: Number.NaN },
      finished("d-1"), // the fixture's own $0.42
    ]);
    expect(chip.textContent).toBe("2 agents · 1 running · $0.42");
  });

  // --- PHONE WIDTH (the phone campaign's PR 4) -----------------------------
  //
  // THE WIDTH IS TWO THINGS, and the fix round is what made that true. The
  // RENDER's width is an ARGUMENT — `renderLivePanel`'s third parameter, read
  // from `matchMedia` at the two call sites in `webclient.ts` and threaded
  // down — so a render is pinned by passing a boolean. The TAP's width is an
  // ENVIRONMENT: `toggleTwisty` calls `phoneViewport()` at the click, because a
  // reader can rotate between the render and the tap and a render-time snapshot
  // writes exactly the pins the exact-undo rule exists to prevent.
  //
  // So these cases set BOTH: `setWidth` drives happy-dom's own viewport (which
  // its `matchMedia` answers against — verified) and the helpers pass the
  // matching boolean. A case that set only one of them would be testing a
  // reader who rotated, which is what the last two cases in this block do ON
  // PURPOSE.
  const setWidth = (px: number): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- happy-dom's own control surface
    (window as unknown as { happyDOM: { setViewport: (v: { width: number }) => void } }).happyDOM.setViewport(
      { width: px },
    );
  };
  const DESKTOP_PX = 1024; // happy-dom's default, restated so the reset is explicit
  afterEach(() => setWidth(DESKTOP_PX));

  // --- THE HOST HEADER'S REAPER REPORT (the phone campaign's PR 5) ----------
  //
  // A HEALTHY REPORT IS A WHOLE WRAPPED LINE of the host header at 393px, and
  // the host header is chrome above the first live row — the one budget this
  // campaign is spending. So on a phone it collapses to a one-word chip whose
  // tap reveals BOTH halves (the counts and the `title` prose a touch screen
  // can never hover for), and everywhere else it is the line it always was.

});

/**
 * THE MARKDOWN RENDERER (live-uniform PR 4).
 *
 * The vocabulary is small and every item in it was chosen from a measurement of
 * what the panel actually draws, so this suite is one row per construct plus the
 * two contracts that make rendering another machine's model output safe: every
 * leaf is a text node, and a link renders as a LABEL and never as an anchor.
 */
describe("the narration renderer", () => {
  /** Render into a detached host and hand back the element for querying. */
  const render = (src: string): HTMLElement => {
    const host = document.createElement("div");
    host.appendChild(liveProseFragment(src));
    return host;
  };

  test("a link renders as a LABEL and never as a link", () => {
    // 13.6% of drawn messages carry `[text](url)`, so leaving the syntax raw is
    // debris — but a panel polling every 10 seconds is not a place for
    // model-authored click targets, on an unauthenticated route carrying another
    // machine's output. The label renders, the URL goes to the tooltip.
    const h = render("See [the plan](https://example.com/x) for the rest.");
    expect(h.querySelector("a")).toBeNull();
    const label = h.querySelector<HTMLElement>(".say-link")!;
    expect(label.textContent).toBe("the plan");
    expect(label.title).toBe("https://example.com/x");
    expect(h.textContent).not.toContain("](");
  });

  test("a table's cells are text nodes too, and a run is scanned ONCE", () => {
    // The file's standing invariant, asserted inside a cell: the table path is
    // new markup and would be the one place a `<script>` could slip through.
    const h = render("| a | b |\n|---|---|\n| <script>x</script> | **bold** |");
    expect(h.querySelector("script")).toBeNull();
    expect(h.querySelector("td")!.textContent).toBe("<script>x</script>");
    expect(h.querySelector("td strong")!.textContent).toBe("bold");

    // ONE ATTEMPT PER RUN, because the run is consumed whether or not it is a
    // grid. What this pins is that a long non-grid pipe block stays LINEAR: the
    // shape it protects against is a fallback that leaves the run unconsumed,
    // where every line in it starts a scan of the rest and a 400-line block
    // costs ~80,000 line tests instead of ~800.
    //
    // COUNTED, NOT TIMED. The first cut asserted wall-clock under 250ms, which
    // is ~70x the gap it was meant to catch (3.5ms quadratic against 1.8ms
    // linear), so it stayed green through the mutation. The count does not.
    const lines = 400;
    const big = Array.from({ length: lines }, (_, i) => `| row ${i} without a delimiter`).join("\n");
    const real = MD_TABLE.test.bind(MD_TABLE);
    let calls = 0;
    MD_TABLE.test = (s: string): boolean => {
      calls++;
      return real(s);
    };
    let wide: HTMLElement;
    try {
      wide = render(big);
    } finally {
      // DELETED, not re-assigned: this is a module-scope object shared with
      // every later test in the file, and assigning `RegExp.prototype.test`
      // back leaves an own property shadowing the prototype's — behaviourally
      // identical today (no `/g`, no `/y`), and a trap the moment either
      // changes.
      delete (MD_TABLE as { test?: unknown }).test;
    }
    expect(calls).toBeLessThan(lines * 4);
    expect(wide.querySelector("table")).toBeNull();
    expect(wide.textContent).toContain("| row 399 without a delimiter");
  });

  test("EVERY LEAF IS A TEXT NODE — model text is never assigned as HTML", () => {
    // The contract that makes this safe at all. The server strips controls and
    // BIDI on the way out; this end is what makes `<script>` render as
    // characters rather than parse.
    const hostile = "<script>alert(1)</script> **<img src=x onerror=y>**";
    const h = render(hostile);
    expect(h.querySelector("script")).toBeNull();
    expect(h.querySelector("img")).toBeNull();
    expect(h.textContent).toContain("<script>alert(1)</script>");
    for (const node of h.querySelectorAll("*")) {
      for (const child of node.childNodes) {
        expect(child.nodeType === 1 || child.nodeType === 3).toBe(true);
      }
    }
  });
});

describe("the attach link", () => {
  // `.invalid` is the RFC 2606 reserved TLD: guaranteed never to resolve, on any
  // network. It used to be the author's real tailnet host, and that is not a
  // cosmetic difference — happy-dom follows an anchor's default action with a
  // real fetch, so the suite was firing requests at a machine that, on the
  // tailnet, is a LIVE WRITABLE ttyd. Off the tailnet it merely filled the run
  // with ECONNREFUSED noise. The navigation is also suppressed outright below.
  const TTYD = "http://ttyd.invalid:7681";

  test("liveAttachUrl: both halves required, trailing slash absorbed, name encoded", () => {
    expect(liveAttachUrl(TTYD, "supa-1a2b")).toBe("http://ttyd.invalid:7681/?arg=supa-1a2b");
    expect(liveAttachUrl(TTYD + "/", "supa-1a2b")).toBe("http://ttyd.invalid:7681/?arg=supa-1a2b");
    expect(liveAttachUrl(null, "supa-1a2b")).toBeNull();
    expect(liveAttachUrl(TTYD, null)).toBeNull();
    expect(liveAttachUrl(undefined, undefined)).toBeNull();
    // The server drops a name like this before it ever reaches a row; the
    // escaping is done where the URL is built anyway, not one process away.
    expect(liveAttachUrl(TTYD, "a b&c=d")).toBe("http://ttyd.invalid:7681/?arg=a%20b%26c%3Dd");
  });

  test("liveAttachUrl refuses a non-http base on its own, whatever the config allows", () => {
    // `parseConfig` refuses these already. That is a rule in another process at
    // another time, and this is the function that actually produces an href, so
    // it does not get to depend on that rule staying as strict as it is today.
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example",
      "/relative",
      "ftp://h:7681",
    ]) {
      expect(liveAttachUrl(bad, "supa-1a2b")).toBeNull();
    }
    // …and an UPPERCASE scheme is not one of them. Schemes are case-insensitive
    // and parseConfig now accepts "HTTP://…", so a bare startsWith("http")
    // would have dropped the link on a correct config.
    expect(liveAttachUrl("HTTP://ttyd.invalid:7681", "supa-1a2b")).toBe(
      "HTTP://ttyd.invalid:7681/?arg=supa-1a2b",
    );
    expect(liveAttachUrl("https://ttyd.invalid", "supa-1a2b")).toBe(
      "https://ttyd.invalid/?arg=supa-1a2b",
    );
  });
});

// --- the entry seam ----------------------------------------------------------

describe("the client's entry seam", () => {
  // The four facts this block exists for:
  //
  //   1. Importing `webclient.ts` is INERT, and SAYS SO. It used to paint a route
  //      and install two polling timers at module scope, which is why the header
  //      of this file used to state the entry point could not be imported at all.
  //      The `#app` guard that replaced the module-scope boot warns when it
  //      declines to boot, so a shell that has lost its root never becomes a
  //      blank page with a clean console.
  //   2. `mount()` is IDEMPOTENT. Nothing inside it can dedupe itself — a second
  //      call would install a second pair of intervals, and `addEventListener`
  //      cannot collapse the hashchange/keydown/visibilitychange handlers either,
  //      because each call hands it a fresh closure.
  //   3. `mount()` WIRES THE LIVE REPAINT. That assertion lives inside the mount
  //      test on purpose: the file-level `beforeEach` above installs a no-op
  //      repaint before every test in this file, which is the very hook `mount()`
  //      overwrites. Asserted in any later test it would be checking the
  //      beforeEach's stub and passing without proving anything.
  //   4. `mount()` boots the dashboard on an origin where `localStorage` THROWS
  //      on every touch — the WRITE path as much as the read one. Three of the
  //      five reads ran at module scope, so on such an origin nothing lost a mere
  //      preference: the module failed to evaluate and the page was blank.
  //      (`pref.ts` owns the guard now.)
  //
  // Everything below runs with storage blocked, the successful renders included:
  // the whole client working through a throwing `localStorage` is the claim.
  //
  // SEVEN of `pref.ts`'s ten call sites execute in here — the three module-scope
  // reads (on import), the calibration fold's read and its `toggle` write, and
  // the timeline effort pref's lazy read and its toggle-click write. Two of those
  // seven carry a failing assertion rather than mere coverage: the calibration
  // read blanks the whole overview when unguarded (renderRoute catches it and
  // paints an error box instead of the page), and the effort write aborts its own
  // click handler before the rebuild, leaving the button's label one press behind.
  // The remaining three sites are `setOverviewWindow`, `setOverviewMetric` and the
  // project page's tab — all writes, all in-memory-first like the two covered here.

  const NOW = "2026-07-31T12:00:00.000Z";
  const PROJECT = "/Users/rune/source/private/claude-usage";
  const SESSION = "sess-entry-seam";
  const zeros = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    costUSD: 0,
    messages: 0,
  };
  const some = { ...zeros, input: 10, output: 5, totalTokens: 15, costUSD: 1.5, messages: 2 };
  const model = { model: "claude-opus-5", totalTokens: 15, costUSD: 1.5, messages: 2, priced: true };

  /** The twelve routes `loadOverview` awaits, plus the live payload riding along. */
  const API: Record<string, unknown> = {
    "/api/summary": {
      host: "mini",
      generatedAt: NOW,
      allTime: some,
      today: some,
      thisWeek: some,
      thisMonth: some,
      unknownModel: [],
    },
    "/api/projects": {
      projects: [
        {
          ...some,
          project: PROJECT,
          lastActivity: NOW,
          sessionCount: 1,
          hosts: ["mini"],
          costThisWeek: 1.5,
        },
      ],
    },
    "/api/models": { models: [model] },
    "/api/agents": { agents: [] },
    "/api/tags": { tags: [] },
    "/api/limits": {
      snapshot: null,
      fable: {
        windowStart: NOW,
        alignedToLimit: false,
        totalTokens: 15,
        totalCostUSD: 1.5,
        fableTokens: 0,
        fableCostUSD: 0,
        tokenShare: 0,
        costShare: 0,
        estimate: null,
        calibration: null,
      },
    },
    // NON-EMPTY on purpose, and it is the difference between this block covering
    // three of the ten `pref.ts` sites and covering seven. `renderFableHistory`
    // returns at its `if (!weeks.length)` guard on an empty payload — one line
    // above the `readPref` that, unguarded, throws out of the overview render and
    // costs the reader the entire page.
    "/api/limits/calibration": {
      weeks: [
        {
          windowStart: NOW,
          resetsAt: null,
          points: [{ at: NOW, spentUSD: 1.5, pct: 3 }],
          fit: { budgetUSD: 50, offsetUSD: 0 },
          fableCostUSD: 1.5,
          fableTokens: 15,
          totalCostUSD: 1.5,
          current: true,
        },
      ],
    },
    "/api/recent": {
      window: { sinceIso: NOW, nowIso: NOW, windowMinutes: 10080 },
      projects: [{ project: PROJECT, tokens: 15, costUSD: 1.5, byModel: [] }],
      models: [{ model: "claude-opus-5", tokens: 15, costUSD: 1.5 }],
    },
    "/api/recent-series": {
      bucketMinutes: 60,
      buckets: [],
      models: [],
      window: "10080",
      windowMinutes: 10080,
      sinceIso: NOW,
      generatedAt: NOW,
    },
    // The weekly by-model series, per provider, with ONE real bucket so the
    // panel renders its caption instead of its empty state. Keyed by the whole
    // query because that is the only thing the provider switch changes about
    // the request — see the stub's own note.
    ...Object.fromEntries(
      ["claude", "opencode"].map((p) => [
        `/api/recent-series?window=weekly&provider=${p}`,
        {
          bucketMinutes: 60,
          buckets: [
            {
              start: NOW,
              models: { "claude-opus-5": { tokens: 15, costUSD: 1.5 } },
              messages: 1,
              input: 15,
              output: 0,
              cacheRead: 0,
            },
          ],
          models: [{ model: "claude-opus-5", tokens: 15, costUSD: 1.5 }],
          window: "weekly",
          windowMinutes: 10080,
          sinceIso: NOW,
          generatedAt: NOW,
        },
      ]),
    ),
    "/api/delegation": { window: "10080", generatedAt: NOW, parents: [] },
    "/api/concurrency": {
      window: "10080",
      windowMinutes: 10080,
      sinceIso: NOW,
      generatedAt: NOW,
      bucketMinutes: 60,
      gapMinutes: 5,
      peak: 0,
      peakAtIso: null,
      spans: 0,
      buckets: [],
    },
    // The session carries a RUNNING subagent so its block has a twisty — which is
    // the gesture that calls the repaint hook, and therefore the only way to tell
    // `mount()`'s wiring apart from the no-op the file's `beforeEach` installs.
    "/api/live": live([
      session({ sessionId: "s1", agents: [agent({ agentId: "ag-1", state: "running" })] }),
    ]),
    // The project page's own route (see the hashchange test below).
    "/api/sessions": { sessions: [] },
    // The PLANS page's route. An EMPTY corpus deliberately: what this file tests
    // is the entry point's wiring — the body class, the subtitle and the two
    // header controls a route that owns its body has to take down — and the page
    // itself is tested against the real rollup payload, built through the ingest
    // tick's own path, in `test/plansview.test.ts`.
    "/api/plans": {
      generatedAt: NOW,
      refreshedAt: NOW,
      refreshMs: 12,
      refreshError: null,
      configured: true,
      since: null,
      maxDays: 3650,
      windowCaveat: "a caveat",
      censusScope: "merge-bearing-legs",
      muninnUrl: null,
      preStandardization: true,
      rulesStandardized: NOW,
      rulesStandardizedDate: "2026-07-30",
      campaignPhraseStandardizedDate: "2026-08-07",
      roundGapMin: 12,
      totals: {
        plans: 0,
        executed: 0,
        backlog: 0,
        legs: 0,
        handovers: 0,
        merges: 0,
        landed: 0,
        mergeUnconfirmed: 0,
        findings: 0,
        costUSD: 0,
        totalTokens: 0,
        unlinkedPrs: 0,
        numberlessMerges: 0,
      },
      unlinkedRepos: [],
      plans: [],
      unplannedCampaigns: [],
    },
    // …and the session drill-down's, for the effort-preference pair.
    "/api/session": {
      meta: { title: "the entry seam", createdAt: NOW },
      project: PROJECT,
      hosts: ["mini"],
      firstActivity: NOW,
      lastActivity: NOW,
      totals: some,
      models: [model],
      hours: [],
      skills: [],
      mcp: [],
      agents: [{ ...some, agentType: "(main session)" }],
    },
    "/api/session-timeline": {
      sessionId: SESSION,
      generatedAt: NOW,
      main: {
        agentId: null,
        agentType: null,
        skill: null,
        model: "claude-opus-5",
        startIso: NOW,
        endIso: NOW,
        costUSD: 1.5,
        totalTokens: 15,
        messages: 2,
        workflowId: null,
      },
      // Empty on purpose: a timeline with subagents fires a second
      // (`/api/session-agent-previews`) fetch this block has no use for.
      agents: [],
    },
    "/api/session-prompts": {
      sessionId: SESSION,
      generatedAt: NOW,
      available: false,
      reason: "no-transcript",
      truncation: { byBytes: false, byCount: false },
      filesMissing: 0,
      prompts: [],
    },
    // A read that SUCCEEDED and named a level: that is what makes the timeline
    // rebuild after first paint and render the effort toggle at all (see
    // `effortChangesTimeline`), and the toggle is the click that reaches the
    // preference WRITE.
    "/api/session-extras": {
      sessionId: SESSION,
      generatedAt: NOW,
      available: true,
      main: { high: 3 },
      agents: {},
      aiTitle: null,
      mainFilesRead: 1,
      mainByBytes: false,
      truncation: { byBytes: false },
      filesMissing: 0,
      filesRead: 1,
    },
    // One agent WITH a feed, so the sheet has both layouts available to pick
    // between — the layout-default test at the foot of this block is the only
    // place in the file where the sheet is opened on a module that was imported
    // while `localStorage` was throwing.
    "/api/session-agent": {
      agentId: "ag-1",
      prompt: "do the thing",
      result: "did the thing",
      toolCounts: { Bash: 2 },
      available: true,
      promptTruncated: false,
      resultTruncated: false,
      steps: [
        { kind: "say", ts: NOW, text: "starting", textChars: 8 },
        { kind: "tool", ts: NOW, tool: "Bash", summary: "ls", input: "{}", durMs: 5 },
        { kind: "tool", ts: NOW, tool: "Bash", summary: "pwd", input: "{}", durMs: 5 },
      ],
      files: [],
      errors: 0,
      thinkTurns: 0,
    },
  };

  let client: typeof import("../src/webclient");
  /** Whatever the module's `#app` guard said on its way past. */
  const warnsAtImport: string[] = [];
  let intervals = 0;
  /** Every request the stub below served — the rotation test asserts it doesn't move. */
  let apiCalls = 0;
  /**
   * ...and the URLs themselves, QUERY INCLUDED, which is the only place the
   * provider switch is visible from outside: the stub answers off the pathname,
   * so two providers get byte-identical payloads and the assertion that the
   * switch did anything at all has to be made on what was ASKED.
   */
  const fetched: string[] = [];
  const realSetInterval = globalThis.setInterval;
  const realFetch = globalThis.fetch;
  // happy-dom installs `localStorage` as an OWN property of `globalThis`, so the
  // override below must be UNDONE with the descriptor rather than deleted:
  // deleting it leaves every later file in this process with a `localStorage`
  // that is a ReferenceError, not a working storage.
  const realLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  // Whatever `setInterval` handed back — a `number` under the DOM lib, a
  // `Timeout` under bun's — narrowed to what `clearInterval` will take.
  const timerIds: Parameters<typeof clearInterval>[0][] = [];
  /** The two polling callbacks `mount()` installs, keyed by their period. */
  const tickFns = new Map<number, () => void>();
  /** The five nodes the shell's HTML provides, retained across the body wipes. */
  const shell: HTMLElement[] = [];

  beforeAll(async () => {
    // A blocked origin: the property ACCESS throws, not just the call — which is
    // what a SecurityError from `localStorage` actually looks like.
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage is blocked for this origin");
      },
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      apiCalls++;
      const url = new URL(String(input), "http://localhost:8787/");
      fetched.push(url.pathname + url.search);
      // QUERY-KEYED FIRST, pathname second. Almost every entry answers off the
      // path alone — the payload is a fixture and the query is noise. The two
      // exceptions are the by-model series under a named provider, which the
      // provider-switch test needs NON-EMPTY on both sides: with no buckets the
      // panel draws its empty state and there is no caption to read.
      const body = API[url.pathname + url.search] ?? API[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
    // Counted, not stubbed: the timers `mount()` installs are the real ones, and
    // they are cleared in `afterAll` so a 10s poll cannot outlive the file.
    globalThis.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      intervals++;
      // KEPT, NOT JUST COUNTED (PR 5 fix round): the 60s tick's own guard list is
      // what stops a background refresh tearing down an open dialog, and the only
      // way to assert a guard is to RUN the callback. Waiting 60s of wall clock
      // for the real timer is not a test; calling the function this hands back is.
      if (typeof fn === "function") tickFns.set(ms ?? 0, fn as () => void);
      const id = realSetInterval(fn, ms, ...rest);
      timerIds.push(id);
      return id;
    }) as typeof globalThis.setInterval;

    // THE IMPORT ITSELF IS THE FIRST ASSERTION: the document is empty here, so
    // the module's browser entry finds no `#app` and boots nothing — loudly.
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnsAtImport.push(args.join(" "));
    try {
      client = await import("../src/webclient");
    } finally {
      console.warn = realWarn;
    }

    for (const [tag, id] of [
      ["div", "sub"],
      ["div", "hwindow"],
      ["div", "hstats"],
      ["div", "refreshDot"],
      ["main", "app"],
    ] as const) {
      const node = document.createElement(tag);
      node.id = id;
      shell.push(node);
    }
  });

  afterAll(() => {
    for (const id of timerIds) clearInterval(id);
    globalThis.setInterval = realSetInterval;
    globalThis.fetch = realFetch;
    // RESTORED, not deleted — see `realLocalStorage`.
    if (realLocalStorage) Object.defineProperty(globalThis, "localStorage", realLocalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  // The outer `beforeEach` empties the body, and these are the very nodes
  // `mount()` bound — so they go back in rather than being rebuilt.
  beforeEach(() => {
    document.body.append(...shell);
  });

  /** Spin the loop until `done()`, or give up after ~1s of ticks. */
  async function settle(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  }

  /**
   * The overview, mounted and painted.
   *
   * EVERY test below starts here rather than leaning on the one before it: with
   * `mount()` idempotent this costs nothing after the first call, and a test that
   * depended on its predecessor's mount failed outright under `bun test -t`.
   */
  async function mounted(): Promise<HTMLElement> {
    client.mount();
    await settle(() => document.querySelector(".layout") !== null);
    return document.getElementById("app")!;
  }

  test("mount() boots and renders the overview with localStorage throwing", async () => {
    expect(() => localStorage.getItem("anything")).toThrow(); // the origin under test
    const app = await mounted();

    expect(app.querySelector(".layout")).not.toBeNull();
    expect(app.textContent).toContain("claude-usage");
    // The live panel came up too, from the payload that rides the overview.
    expect(app.querySelector('.live-row[data-session="s1"]')).not.toBeNull();
    // …and the preferences that could not be read fell back to their defaults:
    // 7d is the window bar's, and it is the active button.
    const active = document.getElementById("hwindow")!.querySelector("button.active");
    expect(active?.textContent).toBe("7d");

    // The two polls are installed by `mount()`, and only by `mount()`.
    expect(intervals).toBe(2);

    // THE LIVE REPAINT IS MOUNT'S, and this is the only place in the file where
    // that can be established: the file-level `beforeEach` puts a no-op back
    // before the next test starts. The subagent is `running`, so its block draws
    // open by default; clicking the twisty asks `liveview.ts` for a repaint, and
    // ONLY a real one takes the row back out of the document. Under the no-op the
    // expansion map flips and the DOM does not move.
    expect(document.querySelector('[data-agent="ag-1"]')).not.toBeNull();
    click(document.querySelector('.live-row[data-session="s1"] [data-twisty]')!);
    expect(document.querySelector('[data-agent="ag-1"]')).toBeNull();

    // THE CALIBRATION FOLD, the pref site that costs the whole page when it is
    // unguarded: `renderFableHistory` reads it while building the panel, inside
    // `renderRoute`'s try — so an unguarded read paints an error box instead of
    // the dashboard, and every assertion above fails with it.
    const fold = app.querySelector<HTMLDetailsElement>("details.panel")!;
    expect(fold.textContent).toContain("Fable weekly calibration history");
    expect(fold.open).toBe(false); // the blocked read fell back to "closed"
    // Its `toggle` listener is the matching WRITE. Executed, not asserted: happy-dom
    // reports a throwing listener the way a browser does — to the console, without
    // propagating — and nothing follows the write inside that handler, so an
    // unguarded `setItem` here costs a console line and nothing observable. The
    // write with teeth is the effort toggle's, further down.
    fold.open = true;
    expect(fold.open).toBe(true);
  });

  // TWO CASES, IN ORDER, AND THE FIRST ONE LEAKS ON PURPOSE. The counter is
  // module state and `bun test` runs every file in one process, so a hold that
  // outlives its case outlives its FILE — and the fixtures that write
  // `document.body.style.overflow` directly (`searchpalette.test.ts`'s
  // `shell()`) put the DOM back without the counter knowing. The pair below is
  // that sequence: hold leaked, property cleared behind it, and then the next
  // dialog to open finds `lockBodyScroll` doing nothing at all.
  describe("a leaked hold cannot disable the lock for the next caller", () => {
    // IN `afterAll`, NOT AT THE END OF CASE TWO. A failing assertion there
    // skips the rest of its body, so a reset written inline is exactly the
    // cleanup that does not run on the day it matters — and the leak this pair
    // creates on purpose would then travel into the sheet cases below.
    afterAll(async () => {
      const shared = await import("../src/webshared");
      shared.resetBodyScrollLockForTest();
      document.body.style.overflow = "";
    });

    test("case one leaks a hold", async () => {
      const shared = await import("../src/webshared");
      shared.resetBodyScrollLockForTest();
      document.body.style.overflow = "";
      shared.lockBodyScroll();
      // ...and no `unlockBodyScroll`. A dialog whose close path throws, or a
      // case that fails an assertion between open and close, ends exactly here.
      expect(shared.bodyScrollLockDepth()).toBe(1);
    });

    test("case two still locks the page", async () => {
      const shared = await import("../src/webshared");
      // The fixture write, verbatim from `searchpalette.test.ts`'s `shell()`.
      // The counter cannot see it, so the depth is still 1 while the page
      // scrolls.
      document.body.style.overflow = "";
      shared.lockBodyScroll();
      // THE ASSERTION: with the assignment inside `if (depth === 0)` this reads
      // "" — the page scrolls behind an open dialog for the rest of the run.
      expect(document.body.style.overflow).toBe("hidden");
    });
  });

  test("the agent sheet boots on the STORY when storage is blocked", async () => {
    // THE ONE PLACE IN THIS FILE WHERE THIS CAN BE ASKED. The sheet's layout
    // choice is read from `pref.ts` at MODULE SCOPE — once, when the module is
    // first evaluated — and this block's `beforeAll` is what evaluates it: it
    // blocks storage and then imports `webclient.ts`, which pulls
    // `agentsheet.ts` in behind it. By the time the sheet's own describe runs,
    // the read has long since happened and cannot be re-run (bun shares one
    // module registry across a file and across the run).
    //
    // So the assertion is the boot itself: with the property access throwing,
    // `readPref` answers null, null is not "log", and the reader gets the
    // Story. An unguarded read here would not have been a preference that
    // failed to load — it would have been the client module failing to
    // evaluate, and a blank page.
    expect(() => localStorage.getItem("agentSheetLayout")).toThrow();
    const sheet = await import("../src/agentsheet");
    await mounted();
    sheet.openAgentSheet(SESSION, {
      agentId: "ag-1",
      agentType: "general-purpose",
      skill: null,
      model: "claude-opus-5",
      startIso: NOW,
      endIso: NOW,
      costUSD: 1.5,
      totalTokens: 15,
      messages: 2,
      workflowId: null,
    });
    try {
      await settle(() => document.querySelector(".agent-detail .story") !== null);
      const node = document.querySelector<HTMLElement>(".agent-sheet")!;
      expect(node.querySelector(".agent-detail")!.classList.contains("story-layout")).toBe(true);
      expect(node.querySelector(".log")).toBeNull();
      const story = node.querySelector<HTMLButtonElement>('.sheet-btn[data-layout="story"]')!;
      const log = node.querySelector<HTMLButtonElement>('.sheet-btn[data-layout="log"]')!;
      expect(story.getAttribute("aria-pressed")).toBe("true");
      expect(log.getAttribute("aria-pressed")).toBe("false");
      // …and the Log is offered rather than dead: this agent HAS a feed, so the
      // blocked origin costs the reader a remembered choice and nothing else.
      expect(log.disabled).toBe(false);
    } finally {
      sheet.closeAgentSheet({ restoreFocus: false });
    }
  });

  // The two Claude subscriptions on one mounted page. Every payload that names an
  // account differs by it: 22% and a 3-bucket week for the personal one, 77% and
  // 7 buckets for the work one, so a mix is visible in what the page draws.
  describe("the two subscriptions never mix on the page", () => {
    const DAY = 86_400;
    const PCT: Record<string, number> = { claude: 22, "claude-work": 77 };
    const WEEK_BUCKETS: Record<string, number> = { claude: 3, "claude-work": 7 };
    let present: string[];
    /** Holds a response back; a rejected promise makes that request fail. */
    let gate: (u: URL, method: string) => Promise<void> | undefined;
    let asked: string[] = [];
    /** What the personal payload suggests about a counter reset, when a test sets it. */
    let reset: unknown = null;
    let outerFetch: typeof globalThis.fetch;

    const limitsOf = (p: string) => {
      const now = Math.floor(Date.now() / 1000);
      const w = {
        usedPercentage: PCT[p], usedPercentageFine: null, resetsAt: now + DAY,
        resetsInSeconds: DAY, windowStartSec: now - 6 * DAY, pace: null,
        estimate: { costBudgetUSD: 10, costRemainingUSD: 5, tokenBudget: 100, tokenRemaining: 50 },
      };
      return {
        ...(API["/api/limits"] as object),
        codex: null, codexFiveHour: null, quietHours: [], opencodeBudget: null,
        weeklyReset: p === "claude" ? reset : null,
        snapshot: {
          host: "macpro", capturedAt: new Date().toISOString(), ageSeconds: 1, stale: false,
          modelId: "m", modelDisplay: "M", fiveHourReported: true, sevenDay: w,
          fiveHour: { ...w, resetsAt: now + 3600, resetsInSeconds: 3600, windowStartSec: now - 4 * 3600 },
        },
      };
    };
    const seriesFor = (u: URL) => {
      const five = u.searchParams.get("window") === "fivehour";
      const start = Date.now() - (five ? 4 * 3_600_000 : 6 * DAY * 1000);
      const n = WEEK_BUCKETS[u.searchParams.get("provider") ?? "claude"] ?? 1;
      return {
        ...(API["/api/recent-series"] as object),
        window: u.searchParams.get("window"),
        sinceIso: new Date(start).toISOString(),
        buckets: Array.from({ length: n }, (_, i) => ({
          start: new Date(start + i * (five ? 0.5 : 12) * 3_600_000).toISOString(),
          models: { "claude-opus-5": { tokens: 10, costUSD: 1 } },
          messages: 1, input: 1, output: 0, cacheRead: 0,
        })),
      };
    };
    const answer = (u: URL): unknown => {
      if (u.pathname === "/api/summary")
        return { ...(API["/api/summary"] as object), providersPresent: present };
      if (u.pathname === "/api/limits") return limitsOf(u.searchParams.get("provider") ?? "claude");
      // The two POSTs answer the personal payload, as the server does.
      if (u.pathname === "/api/limits/calibrate" || u.pathname === "/api/limits/reset")
        return limitsOf("claude");
      if (u.pathname === "/api/recent-series") return seriesFor(u);
      return API[u.pathname];
    };

    const deferred = () => {
      let resolve!: () => void, reject!: (e: Error) => void;
      const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
      promise.catch(() => {});
      return { promise, resolve, reject };
    };
    const viewButton = (label: string) =>
      [...document.querySelectorAll<HTMLElement>("#hwindow .provider-seg button")].find(
        (b) => b.textContent === label,
      );
    const activeView = () =>
      document.querySelector("#hwindow .provider-seg button.active")?.textContent;
    const heading = () => document.querySelector(".limits-panel h2")?.textContent;
    const weeklyCard = () => document.querySelector(".limits-panel .limit-card:last-child")!;
    /** Points in the weekly card's curve, which grow with the series' buckets. */
    const pointsIn = (card: Element) =>
      card.querySelector('path[fill="none"]')!.getAttribute("d")!.split(/[ML]/).length;
    const curvePoints = () => pointsIn(weeklyCard());
    const fiveHourPoints = () => pointsIn(document.querySelector(".limits-panel .limit-card")!);
    const pause = () => new Promise((r) => setTimeout(r, 30));

    async function showView(label: string, title: string): Promise<void> {
      if (activeView() !== label) viewButton(label)!.click();
      await settle(() => activeView() === label && heading() === title);
      expect(heading()).toBe(title);
    }
    const showPersonal = () => showView("Claude Code", "Usage limits");
    const showWork = () => showView("Claude work", "Usage limits · Claude work");

    beforeEach(async () => {
      outerFetch = globalThis.fetch;
      present = ["claude", "claude-work"];
      gate = () => undefined;
      asked = [];
      reset = null;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input), "http://localhost:8787/");
        asked.push(u.pathname + u.search);
        const body = answer(u);
        await gate(u, init?.method ?? "GET");
        return body === undefined
          ? new Response("not found", { status: 404 })
          : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      }) as typeof globalThis.fetch;
      await mounted();
      // A refresh under THIS stub, so the page holds its payloads and its switch.
      tickFns.get(60_000)!();
      await settle(() => viewButton("Claude work") !== undefined);
      await showPersonal();
    });
    afterEach(async () => {
      gate = () => undefined;
      present = ["claude", "claude-work"];
      if (viewButton("Claude Code")) await showPersonal();
      globalThis.fetch = outerFetch;
    });

    /** Type a Desktop reading and press Save. */
    function saveCalibration(): void {
      click(document.querySelector(".cal-open")!);
      const input = document.querySelector<HTMLInputElement>(".cal-input")!;
      input.value = "30";
      input.dispatchEvent(new Event("input"));
      click(document.querySelector(".cal-save")!);
    }

    const metric = (label: string) =>
      [...document.querySelectorAll<HTMLElement>("#hwindow button")].find((b) => b.textContent === label)!;
    /** Repaint from what the page holds, so a payload stored but not drawn shows. */
    async function repaint(): Promise<void> {
      metric("Tokens").click();
      await pause();
      metric("Cost").click();
      await pause();
    }
    const expectWork = (points: number) => {
      expect(heading()).toBe("Usage limits · Claude work");
      expect(weeklyCard().textContent).toContain("77%");
      expect(curvePoints()).toBe(points);
    };

    test("each view asks for, and draws, its own percentages and curves", async () => {
      expect(weeklyCard().textContent).toContain("22%");
      const mine = curvePoints();
      asked = [];
      await showWork();
      expect(weeklyCard().textContent).toContain("77%");
      expect(curvePoints()).toBeGreaterThan(mine);
      expect(asked).toContain("/api/limits?provider=claude-work");
      expect(asked).toContain("/api/recent-series?window=weekly&bucket=60&provider=claude-work");
      const five = asked.filter((u) => /window=(fivehour|300)&/.test(u));
      expect(five).toHaveLength(1);
      expect(five[0]).toEndWith("provider=claude-work");
      // The by-model chart carries this subscription's own weekly share.
      expect(document.querySelector(".layout")!.textContent).toContain("share of the weekly budget");
      const history = [...document.querySelectorAll("details.panel")].map((d) => d.textContent).join();
      expect(history).toContain("calibrate the personal subscription");
    });

    // LIVE ROWS. Each payload is stamped later than the last: the client refuses
    // one older than what it holds.
    const heldLive = API["/api/live"];
    let liveAt = Date.now() + 60_000;
    const serveLive = (...s: LiveSession[]) => {
      API["/api/live"] = { ...live(s), generatedAt: new Date((liveAt += 1000)).toISOString() };
    };
    afterEach(() => {
      API["/api/live"] = heldLive;
    });
    const row = (sessionId: string, corpus?: string) => session({ sessionId, corpus });
    const liveRows = () =>
      [...document.querySelectorAll<HTMLElement>(".live-row[data-session]")].map((r) => r.dataset.session).sort();
    const liveTitle = () => document.querySelector(".live-panel h2")?.textContent;
    /** Run one live poll to the end, whether or not it is allowed to fetch. */
    async function pollLive(): Promise<void> {
      tickFns.get(10_000)!();
      await pause();
    }

    test("each view draws its own live sessions, and the poll keeps them apart", async () => {
      serveLive(row("mine", "claude"), row("old-server"), row("work-1", "claude-work"));
      await pollLive();
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions", ["mine", "old-server"]]);

      await showWork();
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions · Claude work", ["work-1"]]);

      serveLive(row("mine", "claude"), row("work-1", "claude-work"), row("work-2", "claude-work"));
      await pollLive();
      expect(liveRows()).toEqual(["work-1", "work-2"]);

      // No work session left: the panel goes, though a personal one is running.
      serveLive(row("mine", "claude"));
      await pollLive();
      expect([liveTitle(), liveRows()]).toEqual([undefined, []]);
    });

    test("opencode draws no live panel and does not poll for one", async () => {
      present = ["claude", "claude-work", "opencode"];
      // A row the opencode view would draw if nothing but the row filter stopped it.
      serveLive(row("oc", "opencode"));
      tickFns.get(60_000)!();
      await settle(() => viewButton("opencode") !== undefined);
      viewButton("opencode")!.click();
      await settle(() => activeView() === "opencode");
      expect(activeView()).toBe("opencode");
      expect([liveTitle(), liveRows()]).toEqual([undefined, []]);
      asked = [];
      await pollLive();
      expect(asked).toEqual([]);
    });

    test("a live poll during a switch leaves the panel on the view still drawn", async () => {
      serveLive(row("mine", "claude"), row("work-1", "claude-work"));
      await pollLive();
      const slow = deferred();
      gate = (u) => (u.pathname === "/api/summary" ? slow.promise : undefined);
      viewButton("Claude work")!.click();
      await pause();
      serveLive(row("mine", "claude"), row("work-1", "claude-work"));
      asked = [];
      await pollLive();
      expect(asked).toContain("/api/live");
      expect(heading()).toBe("Usage limits");
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions", ["mine"]]);
      slow.resolve();
      await settle(() => heading() === "Usage limits · Claude work");
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions · Claude work", ["work-1"]]);
    });

    test("the live rows keep moving while a switch to opencode loads", async () => {
      present = ["claude", "claude-work", "opencode"];
      tickFns.get(60_000)!();
      await settle(() => viewButton("opencode") !== undefined);
      const slow = deferred();
      gate = (u) => (u.pathname === "/api/summary" ? slow.promise : undefined);
      viewButton("opencode")!.click();
      await pause();
      serveLive(row("mine-3", "claude"));
      await pollLive();
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions", ["mine-3"]]);
      slow.resolve();
      await settle(() => activeView() === "opencode");
      expect([liveTitle(), liveRows()]).toEqual([undefined, []]);
    });

    test("after a switch that never loads, the drawn view's live rows keep moving", async () => {
      serveLive(row("mine", "claude"), row("work-1", "claude-work"));
      await pollLive();
      // The minute refresh supersedes a slow switch and then fails, so nothing
      // redraws the page: it still shows the personal view.
      const slow = deferred();
      let summaries = 0;
      gate = (u) =>
        u.pathname !== "/api/summary" ? undefined
        : ++summaries === 1 ? slow.promise
        : Promise.reject(new Error("down"));
      viewButton("Claude work")!.click();
      await pause();
      tickFns.get(60_000)!();
      await pause();
      slow.resolve();
      await pause();
      expect(heading()).toBe("Usage limits");

      serveLive(row("mine-2", "claude"), row("work-1", "claude-work"));
      await pollLive();
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions", ["mine-2"]]);

      gate = () => undefined;
      tickFns.get(60_000)!();
      await settle(() => heading() === "Usage limits · Claude work");
      expect([liveTitle(), liveRows()]).toEqual(["Live sessions · Claude work", ["work-1"]]);
    });

    test("a host with all three kinds of rows offers all three views", async () => {
      present = ["claude", "claude-work", "opencode"];
      tickFns.get(60_000)!();
      await settle(() => viewButton("opencode") !== undefined);
      const labels = [...document.querySelectorAll("#hwindow .provider-seg button")].map((b) => b.textContent);
      expect(labels).toEqual(["Claude Code", "Claude work", "opencode"]);
    });

    test("the switch keeps this host's views while the next one loads", async () => {
      const slow = deferred();
      gate = (u) => (u.pathname === "/api/summary" ? slow.promise : undefined);
      viewButton("Claude work")!.click();
      await pause();
      // A rotation repaints the bar from what is held, which has no summary now.
      const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM;
      const width = window.innerWidth;
      try {
        dom.setViewport({ width: 500 });
        dom.setViewport({ width });
        const labels = [...document.querySelectorAll("#hwindow .provider-seg button")].map((b) => b.textContent);
        expect(labels).toEqual(["Claude Code", "Claude work"]);
      } finally {
        dom.setViewport({ width });
        slow.resolve();
      }
      await settle(() => heading() === "Usage limits · Claude work");
    });

    /** Hold a submit at its POST, or at the personal curve it refetches after it. */
    const holdSubmit = (held: "post" | "curve", until: Promise<void>) => {
      gate = (u, method) =>
        (held === "post" ? method === "POST" : u.search === "?window=weekly&bucket=60&provider=claude")
          ? until
          : undefined;
    };

    test("a calibration that lands on the work view does not replace its figures", async () => {
      for (const held of ["post", "curve"] as const) {
        const slow = deferred();
        holdSubmit(held, slow.promise);
        saveCalibration();
        await pause();
        await showWork();
        const points = curvePoints();
        slow.resolve();
        await pause();
        await repaint();
        expectWork(points);
        gate = () => undefined;
        await showPersonal();
      }
    });

    test("a calibration landing during a visit to the work view brings no work curve back", async () => {
      const mine = curvePoints();
      const post = deferred();
      gate = (_u, method) => (method === "POST" ? post.promise : undefined);
      saveCalibration();
      await showWork();
      // The POST lands here; any curve fetched for it now would be the work one,
      // still loading when the reader is back on the personal view.
      const curve = deferred();
      gate = (u) => (u.search === "?window=weekly&bucket=60&provider=claude-work" ? curve.promise : undefined);
      post.resolve();
      await pause();
      await showPersonal();
      curve.resolve();
      await pause();
      await repaint();
      expect(heading()).toBe("Usage limits");
      expect(curvePoints()).toBe(mine);
    });

    test("a declared reset that lands on the work view does not replace its figures", async () => {
      const at = new Date(Date.now() - 3_600_000).toISOString();
      reset = { declared: null, suggested: { at, seenAt: at, fromPct: 60, toPct: 22 } };
      tickFns.get(60_000)!();
      const mark = () =>
        [...document.querySelectorAll<HTMLElement>(".reset-note button")].find(
          (b) => b.textContent === "Mark reset",
        );
      await settle(() => mark() !== undefined);
      for (const held of ["post", "curve"] as const) {
        const slow = deferred();
        holdSubmit(held, slow.promise);
        mark()!.click();
        await pause();
        await showWork();
        const points = curvePoints();
        slow.resolve();
        await pause();
        await repaint();
        expectWork(points);
        gate = () => undefined;
        await showPersonal();
        expect(points).toBeGreaterThan(curvePoints());
      }
    });

    test("a batch issued for a view that fell back is dropped when it lands", async () => {
      await showWork();
      // The host stops offering the work view while a refresh for it is in flight.
      const slow = deferred();
      gate = (u) => (u.pathname === "/api/recent" ? slow.promise : undefined);
      tickFns.get(60_000)!();
      await pause();
      present = ["claude"];
      location.hash = `#/project/${encodeURIComponent(PROJECT)}`;
      await settle(() => document.querySelector(".limits-panel") === null);
      await pause();
      gate = () => undefined;
      slow.resolve();
      await pause();
      location.hash = "";
      await settle(() => document.querySelector(".limits-panel") !== null);
      expect(heading()).toBe("Usage limits");
      expect(weeklyCard().textContent).toContain("22%");
      expect(weeklyCard().textContent).not.toContain("77%");
    });

    test("a fallback whose own fetch fails leaves no work figure to repaint", async () => {
      await showWork();
      present = ["claude"];
      // The tick's work batch lands and refutes the view; the personal batch it
      // starts instead fails.
      gate = (u) =>
        u.pathname === "/api/limits" && u.searchParams.get("provider") === "claude"
          ? Promise.reject(new Error("down"))
          : undefined;
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        tickFns.get(60_000)!();
        await settle(() => logged.mock.calls.length > 0);
      } finally {
        logged.mockRestore();
      }
      gate = () => undefined;
      await repaint();
      expect(heading()).toBe("Usage limits");
      expect(weeklyCard().textContent).toContain("22%");
    });

    test("a switch to a view the host no longer has goes back when it cannot load", async () => {
      // The view on screen is personal, so the failure is an ordinary failed switch.
      present = ["claude"];
      gate = (u) => (u.search === "?provider=claude" && u.pathname === "/api/limits" ? Promise.reject(new Error("down")) : undefined);
      viewButton("Claude work")!.click();
      await settle(() => document.getElementById("app")!.textContent!.includes("down"));
      expect(heading()).toBe("Usage limits");
      expect(weeklyCard().textContent).toContain("22%");
    });

    test("a failed switch puts back the curves of the view it returns to", async () => {
      const post = deferred();
      gate = (_u, method) => (method === "POST" ? post.promise : undefined);
      saveCalibration();
      await showWork();
      const workPoints = curvePoints();
      const workFive = fiveHourPoints();
      // Switch back, with the batch and the calibration history held; the saved
      // calibration then lands and writes the personal curves; then the batch fails.
      const summary = deferred();
      const history = deferred();
      gate = (u, method) =>
        method === "POST" ? post.promise
        : u.pathname === "/api/summary" ? summary.promise
        : u.pathname === "/api/limits/calibration" ? history.promise
        : undefined;
      viewButton("Claude Code")!.click();
      await pause();
      post.resolve();
      await pause();
      summary.reject(new Error("down"));
      await settle(() => activeView() === "Claude work");
      await pause();
      expect(heading()).toBe("Usage limits · Claude work");
      expect(weeklyCard().textContent).toContain("77%");
      expect(curvePoints()).toBe(workPoints);
      expect(fiveHourPoints()).toBe(workFive);
      history.resolve();
      gate = () => undefined;
      await showPersonal();
      expect(fiveHourPoints()).toBeLessThan(workFive);
    });
  });
});

// --- the weekly gauge's burn-up chart ----------------------------------------
//
// The chart replaces the weekly card's bar, so its one non-negotiable property
// is that it cannot contradict the number printed above it. It is drawn from
// COST (per-message, with timestamps) while the gauge reads a limit PERCENTAGE
// off the status line — two different currencies — and the only thing keeping
// them honest is the scaling in `whenChart`, which is invisible in a
// screenshot and would stay invisible while drifting. Hence a test that reads
// the curve's head back out of the path data and compares it to the gauge.
describe("whenChart", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const BUCKET_MIN = 180;

  /** A weekly series whose per-bucket costs are exactly `costs`, oldest first. */
  function seriesOf(costs: number[]): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: costs.map((c, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: c * 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  /** The weekly card's own options: the day grid, both extras, no projection. */
  function optsOf(usedPct: number): Parameters<typeof limits.whenChart>[1] {
    return { reset: RESET, usedPct, pace: null, underlay: true, axis: "day" };
  }

  /** The curve is the only stroked, unfilled path; read its last point back. */
  function headPct(node: Node): number {
    const line = (node as HTMLElement).querySelector<SVGPathElement>('path[fill="none"]')!;
    const pts = line.getAttribute("d")!.split(/[ML]/).filter(Boolean);
    const y = Number(pts[pts.length - 1]!.trim().split(/\s+/)[1]);
    const plotH = limits.WHEN_H - limits.WHEN_TOP_PAD;
    return ((limits.WHEN_H - y) / plotH) * 100;
  }

  test("the curve ends on the gauge's percentage, whatever the costs are", () => {
    // Three wildly different SHAPES of the same week. The head of the curve is
    // the gauge's number in all three: that is the invariant the whole design
    // rests on, and the one a drifting cost-per-percent would break first.
    for (const costs of [
      [500, 400, 0, 0, 0, 0, 12, 900], // front-loaded, then a pause, then a spike
      [1, 1, 1, 1, 1, 1, 1, 1], // perfectly even
      [0, 0, 0, 0, 0, 0, 0, 7], // everything in the last bucket
    ]) {
      for (const used of [3, 47, 93, 100]) {
        const drawn = limits.whenChart(seriesOf(costs), optsOf(used))!;
        expect(drawn).not.toBeNull();
        expect(headPct(drawn.node)).toBeCloseTo(used, 5);
      }
    }
  });

  test("falls back to the bar when there is no shape worth drawing", () => {
    // Each of these is a card that must still render — as the plain bar it has
    // always been. A chart is an extra; a gauge that vanishes is a regression.
    expect(limits.whenChart(null, optsOf(50))).toBeNull();
    expect(limits.whenChart(seriesOf([]), optsOf(50))).toBeNull();
    expect(limits.whenChart(seriesOf([0, 0, 0]), optsOf(0))).toBeNull();
    // A reset that has already passed (a stale snapshot the roll-forward has not
    // caught) would put the window's right edge left of its left edge.
    const past = { ...optsOf(50), reset: START - 60_000 };
    expect(limits.whenChart(seriesOf([1, 2, 3]), past)).toBeNull();
  });

  test("the weekday cells are sized to each day's real share of the window", () => {
    // The window is reset-to-reset, so its first and last days are PARTIAL —
    // equal cells drift off the midnight gridlines drawn beside them. The grows
    // are fractions of the window and so must sum to 1, and the two edge days
    // must be strictly smaller than a whole one.
    const node = limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5]), optsOf(60))!.node;
    const cells = [...(node as HTMLElement).querySelectorAll<HTMLElement>(".when-axis span")];
    const grows = cells.map((c) => Number(c.style.flexGrow));
    expect(cells.length).toBeGreaterThanOrEqual(7);
    // 5, not more: the grows round-trip through a CSS string, which serializes
    // to ~1e-6 — a sub-micron error at any width a card has ever had.
    expect(grows.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    const whole = 86_400_000 / (RESET - START);
    expect(grows[0]!).toBeLessThan(whole);
    expect(grows[grows.length - 1]!).toBeLessThan(whole);
    for (const g of grows) expect(g).toBeGreaterThan(0);
  });
});

// Three defects an adversarial review found in the chart above, each of which
// paints OUTSIDE the plot area or mislabels it, and none of which any assertion
// here would have caught. `.when` is `overflow: visible` on purpose (the cap's
// stroke and a modest overrun have to survive), so "outside the box" means
// "over the card", not "clipped".
describe("whenChart edge geometry", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const BUCKET_MIN = 180;

  function chart(opts: {
    startMs: number;
    resetMs: number;
    nowMs: number;
    costs: number[];
    firstBucketMs?: number;
    projected?: number;
  }): HTMLElement {
    const first = opts.firstBucketMs ?? opts.startMs;
    const series = {
      bucketMinutes: BUCKET_MIN,
      buckets: opts.costs.map((c, i) => ({
        start: new Date(first + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((opts.nowMs - opts.startMs) / 60_000),
      sinceIso: new Date(opts.startMs).toISOString(),
      generatedAt: new Date(opts.nowMs).toISOString(),
    };
    return limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: opts.resetMs,
      usedPct: 80,
      pace:
        opts.projected === undefined
          ? null
          : ({ projectedEndPercentage: opts.projected, projection: null } as never),
      underlay: true,
      axis: "day",
    })!.node as HTMLElement;
  }

  test("weekday cells stay on the weekday across a DST transition", () => {
    // Europe/Oslo falls back on 2026-10-25. Stepping the gridlines by a fixed
    // 86_400_000 ms walks off local midnight there and never recovers: the axis
    // came out `… SA SU SU MO …` — a duplicate Sunday, and every later day
    // labelled one weekday early, with the SVG gridlines an hour off to match.
    const start = Date.parse("2026-10-21T10:00:00.000Z");
    const reset = Date.parse("2026-10-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: reset,
      nowMs: Date.parse("2026-10-27T10:00:00.000Z"),
      costs: Array.from({ length: 40 }, () => 5),
    });
    const labels = [...node.querySelectorAll(".when-axis span")].map((c) => c.textContent);
    // Whatever the runner's locale calls them, consecutive cells are distinct
    // days — a repeat is the transition being counted twice.
    for (let i = 1; i < labels.length; i++) expect(labels[i]).not.toBe(labels[i - 1]!);
    // And each cell's tooltip day must match the boundary it was built from.
    const cells = [...node.querySelectorAll<HTMLElement>(".when-axis span")];
    expect(new Set(cells.map((c) => c.title)).size).toBe(cells.length);
  });

  test("a runaway projection is clamped to the top of the box", () => {
    // 260% at the reset is routine on a burst (the flat-bar path clamps to 100).
    // Unclamped it was stroked 8px ABOVE the viewBox — i.e. across the "% used"
    // number, since .when does not clip.
    const start = Date.parse("2026-07-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: Date.parse("2026-08-04T10:00:00.000Z"),
      nowMs: Date.parse("2026-08-01T10:00:00.000Z"),
      costs: [10, 20, 30, 40],
      projected: 260,
    });
    for (const line of node.querySelectorAll<SVGLineElement>("line")) {
      for (const attr of ["y1", "y2"]) {
        expect(Number(line.getAttribute(attr))).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("a first bucket that predates the window start is clipped to the left edge", () => {
    // `recentByModelBuckets` floors bucket starts onto the global bucket grid,
    // so buckets[0].start precedes sinceIso whenever the reset is not on a
    // bucket boundary — which is the LIVE case: sinceIso 10:00Z, first bucket
    // 09:00Z. That column was drawn at a negative x, outside the chart.
    const start = Date.parse("2026-07-28T10:00:00.000Z");
    const node = chart({
      startMs: start,
      resetMs: Date.parse("2026-08-04T10:00:00.000Z"),
      nowMs: Date.parse("2026-08-01T10:00:00.000Z"),
      costs: [10, 20, 30, 40],
      firstBucketMs: start - 60 * 60_000, // the real one-hour underhang
    });
    const rects = [...node.querySelectorAll<SVGRectElement>("rect")];
    expect(rects.length).toBeGreaterThan(0);
    for (const r of rects) {
      expect(Number(r.getAttribute("x"))).toBeGreaterThanOrEqual(0);
      expect(Number(r.getAttribute("width"))).toBeGreaterThan(0);
    }
  });
});

// --- the Fable card's model filter -------------------------------------------
//
// The Fable card draws its curve from the SAME series object the weekly card
// fetched, so the filter is the only thing that makes it a Fable curve at all.
// Every failure mode below is silent: the wrong models are drawn under a Fable
// cap, or nothing is, and the card falls back to a bar with no error anywhere.
describe("whenChart's model filter", () => {
  // Two modules: the chart is the limits panel's, the prefix it is filtered by
  // is the entry point's — `fableCard`, its only caller, stayed there.
  let limits: typeof import("../src/limitspanel");
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
    client = await import("../src/webclient");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const BUCKET_MIN = 180;

  /** A weekly series whose buckets carry an explicit per-model cost split. */
  function mixed(buckets: Array<Record<string, number>>): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: buckets.map((models, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: Object.fromEntries(
          Object.entries(models).map(([m, c]) => [m, { tokens: c * 1000, costUSD: c }]),
        ),
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  function curve(
    series: Parameters<typeof limits.whenChart>[0],
    modelFilter?: string,
  ): string | null {
    const drawn = limits.whenChart(series, { reset: RESET, usedPct: 50, pace: null, modelFilter });
    if (!drawn) return null;
    return (drawn.node as HTMLElement)
      .querySelector<SVGPathElement>('path[fill="none"]')!
      .getAttribute("d");
  }

  // Opus and Fable in the same week, spent at opposite ends of it: the account
  // curve rises early, the Fable curve rises late. If the filter is missing the
  // two are identical, which is exactly the defect this exists to catch.
  const week = [
    { "claude-opus-5": 40, "claude-fable-5": 1 },
    { "claude-opus-5": 40, "claude-fable-5": 1 },
    { "claude-opus-5": 1, "claude-fable-5": 40 },
    { "claude-opus-5": 1, "claude-fable-5": 40 },
  ];

  test("the filtered curve has a different SHAPE from the unfiltered one", () => {
    expect(curve(mixed(week), "claude-fable")).not.toBe(curve(mixed(week)));
  });

  test("it matches as a PREFIX, so dated variants count as the same model", () => {
    // `claude-fable-5-20260812` is the shape the ids actually take, and the
    // server matches the family with `claude-fable%`. A bucket holding both the
    // bare id and a dated one has to draw as ONE curve summing them — an
    // equality test against either id would draw half the spend under a gauge
    // counting all of it.
    // Same per-bucket Fable totals as `week`, but the family is spelled two ways
    // and the ids do not overlap in time — so a filter that catches only one of
    // them draws a visibly different week.
    const split = week.map((b, i) => ({
      "claude-opus-5": b["claude-opus-5"]!,
      [i < 2 ? "claude-fable-5" : "claude-fable-5-20260812"]: b["claude-fable-5"]!,
    }));
    expect(curve(mixed(split), "claude-fable")).toBe(curve(mixed(week), "claude-fable"));
    expect(curve(mixed(split), "claude-fable-5-2")).not.toBe(curve(mixed(split), "claude-fable"));
  });

  test("`fromMs` drops the spend before a Fable-only reset, and only that", () => {
    const from = (fromMs: number) => {
      const drawn = limits.whenChart(mixed(week), {
        reset: RESET,
        usedPct: 50,
        pace: null,
        modelFilter: "claude-fable",
        fromMs,
      })!;
      return (drawn.node as HTMLElement)
        .querySelector<SVGPathElement>('path[fill="none"]')!
        .getAttribute("d");
    };
    // A reset at bucket 2's start draws the week with buckets 0–1's Fable gone…
    const zeroed = week.map((b, i) => (i < 2 ? { ...b, "claude-fable-5": 0 } : b));
    expect(from(START + 2 * BUCKET_MIN * 60_000)).toBe(curve(mixed(zeroed), "claude-fable"));
    // …a reset INSIDE bucket 1 keeps that bucket (hourly granularity)…
    const keep1 = week.map((b, i) => (i < 1 ? { ...b, "claude-fable-5": 0 } : b));
    expect(from(START + 1.5 * BUCKET_MIN * 60_000)).toBe(curve(mixed(keep1), "claude-fable"));
    // …and a start at the series' own start changes nothing.
    expect(from(START)).toBe(curve(mixed(week), "claude-fable"));
    // The even-burn reference starts where the narrowed window does, the
    // window the card's pace notes measure against.
    const fromAt = START + 2 * BUCKET_MIN * 60_000;
    const svg = limits.whenChart(mixed(week), {
      reset: RESET,
      usedPct: 50,
      pace: null,
      modelFilter: "claude-fable",
      fromMs: fromAt,
    })!.node as HTMLElement;
    const line = svg.querySelector<SVGLineElement>('line[stroke-dasharray="3 3"]')!;
    const box = svg.matches("svg.when") ? svg : svg.querySelector("svg.when")!;
    const width = Number(box.getAttribute("viewBox")!.split(" ")[2]);
    const expectX = ((fromAt - START) / (RESET - START)) * width;
    expect(Number(line.getAttribute("x1"))).toBeCloseTo(expectX, 6);
  });

  test("a filter that matches nothing draws no chart at all", () => {
    // The `!(total > 0)` bail. Null is the honest answer — a flat bar beats a
    // curve scaled to a percentage none of the drawn spend belongs to.
    expect(curve(mixed(week), "claude-haiku")).toBeNull();
  });

  test("the filtered curve still ends on the gauge's percentage", () => {
    // The scaling invariant is per-drawing, not per-account: the Fable curve is
    // scaled to the FABLE gauge's number, which is the one printed above it.
    const drawn = limits.whenChart(mixed(week), {
      reset: RESET,
      usedPct: 37,
      pace: null,
      modelFilter: "claude-fable",
    })!;
    const d = (drawn.node as HTMLElement)
      .querySelector<SVGPathElement>('path[fill="none"]')!
      .getAttribute("d")!;
    const last = d.split(/[ML]/).filter(Boolean).pop()!.trim().split(/\s+/);
    const plotH = limits.WHEN_H - limits.WHEN_TOP_PAD;
    expect(((limits.WHEN_H - Number(last[1])) / plotH) * 100).toBeCloseTo(37, 5);
  });

  test("the client's Fable prefix is the server's LIKE pattern", () => {
    // Two spellings of one fact, in two modules that cannot import each other
    // (`limits.ts` reaches `node:fs`). A drift here scales a curve drawn for one
    // set of models to a gauge counting another.
    //
    // The client half lives in `webclient.ts`, not next to the chart: `fableCard`
    // — its only caller — stayed with the entry point's state.
    expect(FABLE_MODEL_LIKE).toBe(client.FABLE_MODEL_PREFIX + "%");
  });
});

// --- the wiring, not the chart ------------------------------------------------
//
// The chart tests above hand `whenChart` a `dark` array directly, which checks
// the drawing and NOTHING about how a payload reaches it. A review proved the
// gap empirically: deleting `dark: l.quietHours` from the weekly card, and
// reverting the series panel to read `projection.dark`, both left the whole
// suite green — the exact regression this change exists to prevent, invisible.
// So these two drive the REAL render functions with a real payload, in the state
// that matters: `projection: null` (the quantisation gate fired) and
// `quietHours` present.
describe("quiet hours reach the charts from the payload", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-03T18:00:00.000Z");
  const HOUR_ = 3_600_000;
  /** A night inside the window, well clear of both ends. */
  const NIGHT: [number, number] = [START + 20 * HOUR_, START + 26 * HOUR_];

  function series(bucketMinutes = 60): RecentModelSeries {
    const n = Math.floor((NOW - START) / (bucketMinutes * 60_000));
    return {
      bucketMinutes,
      buckets: Array.from({ length: n }, (_, i) => ({
        start: new Date(START + i * bucketMinutes * 60_000).toISOString(),
        // Both families in every bucket: the Fable card draws the SAME series
        // through `modelFilter`, so a fixture of pure Opus spend leaves it a
        // zero-cost week and no chart at all to shade.
        models: {
          "claude-opus-5": { tokens: 1000, costUSD: 5 },
          "claude-fable-5": { tokens: 500, costUSD: 1 },
        },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as unknown as RecentModelSeries;
  }

  /** The gated weekly window: a gauge under the floor, and NO projection. */
  function gatedLimits(quietHours?: Array<[number, number]>): Limits {
    const pace = {
      elapsedSeconds: Math.round((NOW - START) / 1000),
      elapsedFraction: (NOW - START) / (RESET - START),
      remainingSeconds: Math.round((RESET - NOW) / 1000),
      avgPctPerHour: 0.05,
      allowancePctPerHour: 5,
      recentPctPerHour: 0.05,
      basis: "recent" as const,
      projectedEndPercentage: 4,
      averageProjectedEndPercentage: 4,
      exhaustsInSeconds: null,
      status: "ok" as const,
      allowanceUSDPerHour: 10,
      recentUSDPerHour: 1,
      allowanceTokensPerHour: null,
      recentTokensPerHour: null,
      projection: null,
    };
    return {
      quietHours,
      snapshot: {
        host: "mini",
        capturedAt: new Date(NOW - 60_000).toISOString(),
        ageSeconds: 60,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 3,
          usedPercentageFine: null,
          resetsAt: Math.round(RESET / 1000),
          resetsInSeconds: Math.round((RESET - NOW) / 1000),
          windowStartSec: Math.round(START / 1000),
          estimate: {
            costBudgetUSD: 1000,
            costRemainingUSD: 970,
            tokenBudget: 1_000_000,
            tokenRemaining: 970_000,
          },
          pace,
        },
      },
      fable: { windowStart: new Date(START).toISOString(), alignedToLimit: true } as Limits["fable"],
    } as Limits;
  }

  /**
   * A projection carrying `dark` — the field an OLDER server shipped the ranges
   * in, and the one every renderer keeps as its fallback.
   *
   * TWO ranges, against `NIGHT`'s one, and both at different hours-of-week from
   * it. Counting is then enough to say WHICH source was read, on both renderers
   * and without pixel arithmetic — and it survives `darkSpansIn`'s weekly
   * tiling, which makes any two ranges an equal number of local days apart
   * indistinguishable on the series grid.
   */
  const OTHER: Array<[number, number]> = [
    [START + 50 * HOUR_, START + 52 * HOUR_],
    [START + 70 * HOUR_, START + 72 * HOUR_],
  ];

  function withProjection(l: Limits, dark: Array<[number, number]>): Limits {
    l.snapshot!.sevenDay!.pace!.projection = {
      points: [
        [NOW, 3],
        [RESET, 40],
      ],
      landing: 40,
      emptyAt: null,
      status: "ok",
      ratePerRunningHour: 12,
      sparePerRunningHour: 8,
      dark,
    } as Projection;
    return l;
  }

  const nights = (node: HTMLElement) =>
    [...node.querySelectorAll<SVGRectElement>("svg.when rect")].filter(
      (r) => r.getAttribute("opacity") === "0.05",
    ).length;
  const bands = (node: HTMLElement) => node.querySelectorAll(".series-dark").length;

  test("the weekly card's counter-reset line: suggested, declared, absent", async () => {
    const note = (l: Limits) =>
      (client.renderLimits(l, series()) as HTMLElement).querySelector<HTMLElement>(".reset-note");
    // An older server ships no block: no line at all.
    expect(note(gatedLimits())).toBeNull();
    const at = new Date(NOW - 12 * HOUR_).toISOString();
    const seenAt = new Date(NOW - 11 * HOUR_).toISOString();
    const suggested = gatedLimits();
    suggested.weeklyReset = {
      declared: null,
      suggested: { at, seenAt, fromPct: 57.99, toPct: 1 },
      fableDeclared: null,
    };
    // A server that predates Fable-only resets ships no `fableDeclared` and
    // ignores `scope`, so a Fable button there would declare an ALL-MODELS
    // reset: it is not offered.
    const legacy = gatedLimits();
    legacy.weeklyReset = { declared: null, suggested: { at, seenAt, fromPct: 57.99, toPct: 1 } };
    expect(
      [...note(legacy)!.querySelectorAll("button.cal-btn")].map((b) => b.textContent),
    ).toEqual(["Mark reset"]);
    const s = note(suggested)!;
    expect(s.textContent).toContain("counter dropped 58% → 1%");
    expect(s.textContent).toContain("a mid-window reset?");
    const btn = s.querySelector<HTMLButtonElement>("button.cal-btn")!;
    expect(btn.textContent).toBe("Mark reset");
    expect(btn.title).toContain(new Date(at).toLocaleString());
    // Without a predecessor run the drop has no "from".
    const orphan = gatedLimits();
    orphan.weeklyReset = { declared: null, suggested: { at, seenAt, fromPct: null, toPct: 1 } };
    expect(note(orphan)!.textContent).toContain("counter dropped to 1%");
    // The click sends the instant the button showed, not an empty body: a
    // second drop landing between render and click must not be confirmed
    // under this one's wording.
    const realFetch = globalThis.fetch;
    const bodies: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/limits/reset")) {
        bodies.push(String(init?.body));
        return new Response(JSON.stringify(suggested), { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;
    try {
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      // The second reading of the same drop: only Fable was reset. Same
      // instant, its own scope — re-rendered, since the first click disabled
      // both buttons.
      const fableBtn = [...note(suggested)!.querySelectorAll<HTMLButtonElement>("button.cal-btn")].find(
        (b) => b.textContent === "Fable reset",
      )!;
      expect(fableBtn.title).toContain("leave the weekly window alone");
      fableBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(bodies).toEqual([
      JSON.stringify({ at, scope: "weekly" }),
      JSON.stringify({ at, scope: "fable" }),
    ]);
    // Declared: the line says so and carries no control.
    const declared = gatedLimits();
    declared.weeklyReset = { declared: { at, declaredAt: at }, suggested: null };
    const dn = note(declared)!;
    expect(dn.textContent).toContain("counters reset");
    expect(dn.textContent).toContain("the window starts there");
    expect(dn.querySelector("button")).toBeNull();
  });

  test("the weekly card shades a gated window from `quietHours`", () => {
    const withRanges = client.renderLimits(gatedLimits([NIGHT]), series()) as HTMLElement;
    // The control is the SAME payload minus the field — which is what the card
    // saw before this change, since the projection it used to read is null here.
    const without = client.renderLimits(gatedLimits(), series()) as HTMLElement;
    expect(nights(withRanges)).toBeGreaterThan(0);
    expect(nights(without)).toBe(0);
    // And no band: the gate withheld the projection, so there is nothing to draw
    // one around. This is the pairing the whole change turns on — shading back,
    // band still gone.
    expect(withRanges.textContent).toContain("hours you rarely work");
    expect(withRanges.textContent).not.toContain("likely range");
  });

  test("the by-model series shades a gated window from `quietHours`", () => {
    const panel = client.renderSeriesPanel(series(), gatedLimits([NIGHT])) as HTMLElement;
    const bare = client.renderSeriesPanel(series(), gatedLimits()) as HTMLElement;
    expect(panel.querySelectorAll(".series-dark").length).toBeGreaterThan(0);
    expect(bare.querySelectorAll(".series-dark").length).toBe(0);
    // The note is a reading of what was drawn, so it moves with the bands.
    expect(panel.querySelector(".series-note")!.textContent).toContain("hours you rarely work");
    expect(bare.querySelector(".series-note")!.textContent).not.toContain("hours you rarely work");
  });

  test("the weekly pace line is Claude's quota, and is not drawn under another provider", () => {
    // THE SECOND HALF OF THE QUOTA GATE, and the one the acceptance test's own
    // window cannot reach. Above a 7-day span there is no weekly BUDGET to
    // overlay (`weeklyBudgetFor` returns null past `WEEK_MINUTES`), so the panel
    // falls through to the burn line and puts `sevenDay.pace`'s allowance on it
    // as a reference — and opencode's "Since reset" IS that span: month-to-date,
    // 44,640 minutes at the end of a long month. Left ungated, a chart of
    // opencode spend carried a line reading "weekly pace $10.00/h" off Claude's
    // account-wide quota.
    // 60-min buckets against a month-wide `windowMinutes`: the two are
    // independent here, and the narrow bucket is deliberate — the night shading
    // asserted at the bottom is off above 12h buckets
    // (`DARK_SHADING_MAX_BUCKET_MINUTES`), and one fixture through all four
    // renders is worth more than realism about a column width nothing under
    // test reads.
    const s = series(60);
    s.windowMinutes = 44_640;
    const label = (n: HTMLElement) => n.querySelector(".series-pace-lbl")?.textContent ?? null;
    const claude = client.renderSeriesPanel(s, gatedLimits(), {
      provider: "claude",
    }) as HTMLElement;
    const opencode = client.renderSeriesPanel(s, gatedLimits(), {
      provider: "opencode",
    }) as HTMLElement;
    expect(label(claude)).toBe("weekly pace $10.00/h");
    expect(claude.querySelector(".series-pace")).not.toBeNull();
    expect(label(opencode)).toBeNull();
    expect(opencode.querySelector(".series-pace")).toBeNull();

    // ...AND THE NIGHT SHADING IS NOT GATED WITH IT, which is the difference
    // between this fix and the one-character version of it (passing `null` for
    // the whole payload at the call site). `quietHours` is four weeks of when
    // this machine is idle — the human's sleep, not a quota — and it reads the
    // same whichever corpus the columns count. Without it a flat overnight
    // stretch of opencode columns reads as a stall.
    const shaded = client.renderSeriesPanel(s, gatedLimits([NIGHT]), {
      provider: "opencode",
    }) as HTMLElement;
    expect(bands(shaded)).toBeGreaterThan(0);
  });

  test("the by-model axis tops out a step above its columns, not a rung above", () => {
    // The RENDERED surface the axis change is for. Nothing else in the suite
    // reads a tick label off a chart, so the whole path from `chartScale` to
    // the axis text was unpinned — a reviewer landed three separate wiring
    // mutations that passed all 2614 tests.
    //
    // $131.47 columns — the real peak week that started this. Rounding the STEP
    // draws $40s to a $160 top; rounding the TOP draws niceMax(131.47) = $150
    // and ticks of $37.50. So this pins the change itself, not merely that some
    // labels appear. (A $32.90 fixture does NOT: 40 is a rung, so both roundings
    // agree there — the first version of this test proved nothing.)
    const s = series();
    for (const b of s.buckets) b.models = { "claude-opus-5": { tokens: 1000, costUSD: 131.47 } };
    const panel = client.renderSeriesPanel(s, gatedLimits()) as HTMLElement;
    const labels = [...panel.querySelectorAll("svg.series-chart text[text-anchor=end]")].map(
      (t) => t.textContent,
    );
    expect(labels).toEqual(["$0.00", "$40.00", "$80.00", "$120.00", "$160.00"]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  // --- the OTHER direction of version skew ----------------------------------
  //
  // A cached `app.js` against a rolled-back server, or a client newer than the
  // payload it is handed: no `quietHours`, but a live projection still carrying
  // `dark`. Both renderers must fall back rather than lose every night — and
  // both must PREFER the top-level field when they have it, or the change is
  // structurally undone while still looking green. The first round pinned this
  // on `whenChart` and left the series panel open: deleting its fallback, and
  // separately inverting its precedence, both passed.
  test("an old payload's `projection.dark` still shades both charts", () => {
    const old = withProjection(gatedLimits(), OTHER);
    expect(nights(client.renderLimits(old, series()) as HTMLElement)).toBe(OTHER.length);
    expect(bands(client.renderSeriesPanel(series(), old) as HTMLElement)).toBe(OTHER.length);
  });

  test("`quietHours` wins over `projection.dark` on both charts", () => {
    // Distinct instants in the two fields, so "which one was read" is a count.
    const both = withProjection(gatedLimits([NIGHT]), OTHER);
    expect(nights(client.renderLimits(both, series()) as HTMLElement)).toBe(1);
    expect(bands(client.renderSeriesPanel(series(), both) as HTMLElement)).toBe(1);
  });

  test("the Fable card reads the shared field too, not its own projection", () => {
    // Latent rather than live — the Fable chart only draws when there is a live
    // weekly window, which is exactly when its own ungated projection carries an
    // identical copy, so today the two sources agree by construction. The wiring
    // is pinned anyway because the comment on it CLAIMS they can never disagree,
    // and an unpinned claim is the kind that quietly stops being true.
    const l = gatedLimits([NIGHT]);
    l.fable = {
      ...l.fable,
      fableCostUSD: 40,
      estimate: {
        budgetUSD: 400,
        source: "config",
        estimatedUsedPercentage: 10,
        estimatedRemainingUSD: 360,
        pace: {
          ...l.snapshot!.sevenDay!.pace!,
          projection: {
            points: [
              [NOW, 10],
              [RESET, 30],
            ],
            landing: 30,
            emptyAt: null,
            status: "ok",
            ratePerRunningHour: 2,
            sparePerRunningHour: 4,
            dark: OTHER,
          } as Projection,
        },
      },
    } as Limits["fable"];
    const cards = [...(client.renderLimits(l, series()) as HTMLElement).querySelectorAll<HTMLElement>(
      ".limit-card",
    )];
    const fable = cards.find((c) => c.textContent?.includes("Fable"))!;
    expect(nights(fable)).toBe(1);
  });

});

// --- the Codex card's switch --------------------------------------------------
//
// Driven through the REAL `renderLimits` rather than through `limitCard`, for
// the reason the describe above exists: the preference is WIRING — three lines
// spread across the head, the card's condition and the grid class — and a test
// that called `limitCard` directly would check a card nobody asked for while
// leaving all three deletable with the suite green.
describe("the Codex · weekly card can be switched off", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });
  /**
   * A WORKING `localStorage`, which no test at this point in the file has: the
   * entry-seam describe above deletes the property in its `afterAll` (see its
   * `realLocalStorage` note — happy-dom installs storage in a `beforeAll`, so
   * the descriptor it captured at collection time was `undefined` and "restore"
   * means "remove"). Every later test runs on a storage-less origin, which the
   * render path survives by design (`pref.ts` swallows it) and which is useless
   * for asserting that a choice was persisted. Installed per test and removed
   * again, so nothing outside this block sees it.
   */
  let stored: Record<string, string>;
  beforeEach(() => {
    stored = {};
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => (Object.hasOwn(stored, k) ? stored[k]! : null),
        setItem: (k: string, v: string) => void (stored[k] = String(v)),
      },
    });
    // Module state, like the narration flag the file-level `beforeEach` resets:
    // a case that leaves the card off makes every later case here render three
    // columns, which reads as unrelated failures rather than as one.
    client.setCodexCard(true);
    // Same argument for the calibration draft: a case that leaves one behind
    // renders the Fable card with its form OPEN, and every later case looking
    // for the "enter Desktop %" link finds nothing.
    client.resetCalibrationDraft();
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
  });
  afterAll(() => {
    client.setCodexCard(true);
  });

  const NOW = Date.parse("2026-08-15T12:00:00.000Z");
  const DAY = 86_400_000;
  const RESET = NOW + 2 * DAY;
  /** A snapshot with a weekly window and no series — the flat-bar path. */
  function limitsWith(codex: Limits["codex"]): Limits {
    return {
      codex,
      snapshot: {
        host: "mini",
        capturedAt: new Date(NOW - 60_000).toISOString(),
        ageSeconds: 60,
        stale: false,
        modelId: "claude-opus-5",
        modelDisplay: "Opus 5",
        fiveHour: null,
        sevenDay: {
          usedPercentage: 40,
          usedPercentageFine: null,
          resetsAt: Math.round(RESET / 1000),
          resetsInSeconds: Math.round((RESET - NOW) / 1000),
          windowStartSec: Math.round((RESET - 7 * DAY) / 1000),
          estimate: null,
          pace: null,
        },
      },
      fable: {
        windowStart: new Date(RESET - 7 * DAY).toISOString(),
        alignedToLimit: true,
      },
    } as unknown as Limits;
  }

  /**
   * The shape the live payload actually has: stale, and days from its reset.
   * `resetsAt` is REAL-CLOCK relative, not NOW-relative: the card reads it
   * against `Date.now()`, and a fixed NOW that has slipped into the past made
   * every case here render the reset card while asserting on "54%".
   */
  const CODEX = {
    capturedAt: new Date(NOW - 4 * DAY).toISOString(),
    ageSeconds: 4 * 86_400,
    stale: true,
    usedPercentage: 54,
    resetsAt: Math.floor(Date.now() / 1000) + 2 * 86_400,
    resetsInSeconds: 2 * 86_400,
    windowMinutes: 7 * 24 * 60,
    planType: "plus",
    model: null,
    tokens: null,
  } as NonNullable<Limits["codex"]>;

  const cardNamed = (panel: HTMLElement, label: string) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-card")].find(
      (c) => c.querySelector(".limit-label")?.textContent === label,
    )!;

  test("exactly at resetsAt the window reads as reset; a millisecond before, as live", () => {
    const resetSec = 1_800_000_000;
    const limits = limitsWith({ ...CODEX, resetsAt: resetSec, resetsInSeconds: 0 });
    const now = spyOn(Date, "now");
    try {
      now.mockReturnValue(resetSec * 1000);
      const at = cardNamed(client.renderLimits(limits, null) as HTMLElement, "Codex · weekly");
      expect(at.querySelector(".limit-reset")!.textContent).toBe("window reset");
      expect(at.querySelector(".limit-pct")!.textContent).toBe("54% last");
      now.mockReturnValue(resetSec * 1000 - 1);
      const before = cardNamed(client.renderLimits(limits, null) as HTMLElement, "Codex · weekly");
      expect(before.querySelector(".limit-reset")!.textContent).toBe("resets now");
      expect(before.querySelector(".limit-pct")!.textContent).toBe("54% used");
    } finally {
      now.mockRestore();
    }
  });

  /**
   * What the 60s overview refresh does to this panel, which is the same rebuild
   * from a different caller: `renderRoute` builds a whole new one and drops it
   * over the one on screen. Driven here rather than through `mount()` because
   * the entry seam's `/api/limits` carries no snapshot and therefore no cards —
   * the tick's own wiring is pinned in that block, on the focus it keeps.
   */
  const backgroundRebuild = (panel: HTMLElement, l: Limits): HTMLElement => {
    // BUILT WHILE THE OLD ONE IS STILL ON SCREEN. That order is the mechanism,
    // not an incidental: the open set is read off the connected panel, so a
    // caller that detached first would carry nothing and this test would be
    // asserting the default.
    const next = client.renderLimits(l, null) as HTMLElement;
    panel.replaceWith(next);
    return next;
  };

  const calInput = (root: ParentNode): HTMLInputElement | null =>
    root.querySelector<HTMLInputElement>(".cal-input");
  const calLink = (root: ParentNode): HTMLElement =>
    [...root.querySelectorAll("a")].find((a) => a.textContent === "enter Desktop %")!;
  const calBtn = (root: ParentNode, text: string): HTMLElement =>
    [...root.querySelectorAll<HTMLButtonElement>("button.cal-btn")].find(
      (b) => b.textContent === text,
    )!;

  test("a save in flight cannot be submitted twice by a rebuild", () => {
    // `save.setAttribute("disabled")` lives on the NODE. A tick inside the one
    // to three seconds of a slow POST handed back a fresh, ENABLED Save with
    // the number still in the box — and a reader who pressed it again wrote two
    // calibration points to the production database from one reading.
    const real = globalThis.fetch;
    let posts = 0;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/limits/calibrate")) {
        posts++;
        return new Promise<Response>(() => {}); // in flight, forever
      }
      return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
    }) as typeof globalThis.fetch;
    try {
      const panel = client.renderLimits(limitsWith(CODEX), null) as HTMLElement;
      document.body.append(panel);
      click(calLink(panel));
      calInput(panel)!.value = "61.5";
      calInput(panel)!.dispatchEvent(new Event("input", { bubbles: true }));
      click(calBtn(panel, "Save"));
      expect(posts).toBe(1);

      // The rebuild that lands mid-flight: the value comes back, and so does
      // the disabled Save — and pressing it anyway is refused by the flag,
      // which is the half that does not depend on the attribute.
      const next = backgroundRebuild(panel, limitsWith(CODEX));
      expect(calInput(next)!.value).toBe("61.5");
      expect(calBtn(next, "Save").hasAttribute("disabled")).toBe(true);
      calBtn(next, "Save").removeAttribute("disabled"); // as a stale rebuild would
      click(calBtn(next, "Save"));
      expect(posts).toBe(1);
    } finally {
      globalThis.fetch = real;
    }
  });

});

// --- the five-hour card's hour grid ------------------------------------------
describe("whenChart's hour grid", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  // A five-hour window that opens ten minutes before a LOCAL hour boundary —
  // built through the local clock rather than from a UTC literal, so the same
  // arithmetic holds in a half-hour zone (Asia/Kolkata is UTC+05:30, where
  // epoch-aligned hours are half past the local hour).
  const anchor = new Date(Date.parse("2026-08-06T09:00:00.000Z"));
  anchor.setMinutes(50, 0, 0);
  const START = anchor.getTime();
  const RESET = START + 5 * HOUR;
  const NOW = START + 3 * HOUR;

  function chart(axis: "day" | "hour"): HTMLElement {
    const series = {
      bucketMinutes: 15,
      buckets: Array.from({ length: 12 }, (_, i) => ({
        start: new Date(START + i * 15 * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "fivehour",
      windowMinutes: 300,
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    };
    return limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: RESET,
      usedPct: 40,
      pace: null,
      axis,
      shading: false,
    })!.node as HTMLElement;
  }

  const cellsOf = (n: HTMLElement) => [...n.querySelectorAll<HTMLElement>(".when-axis span")];

  test("one cell per local hour, each labelled with its own hour", () => {
    const cells = cellsOf(chart("hour"));
    // Opens at :50, so it crosses five local hour boundaries: six cells.
    expect(cells.length).toBe(6);
    const grows = cells.map((c) => Number(c.style.flexGrow));
    expect(grows.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    // Labels are the LOCAL hour of each cell's start, in sequence — computed
    // here the same way the axis computes it, so the assertion holds in any zone
    // (and across the DST hour, where two cells can share a number).
    for (let i = 1; i < cells.length; i++) {
      const at = new Date(START);
      at.setMinutes(0, 0, 0);
      at.setHours(at.getHours() + i);
      expect(cells[i]!.textContent).toBe(String(at.getHours()));
    }
    // Exactly one cell is marked current — the one holding `now`.
    expect(cells.filter((c) => c.className === "when-today").length).toBe(1);
  });

  test("a sliver cell keeps its width and loses its label", () => {
    // `.when-axis span` is overflow:hidden, so a 10-minute cell (3.3% of a
    // 5-hour span) clips `14` to `1` — a DIFFERENT hour, not a missing one.
    const cells = cellsOf(chart("hour"));
    expect(cells[0]!.textContent).toBe("");
    // The cell is still there and still the right width: the labels are what is
    // suppressed, never the geometry the gridlines are aligned to.
    expect(Number(cells[0]!.style.flexGrow)).toBeCloseTo(10 / 300, 5);
    expect(cells[0]!.title).not.toBe("");
    // …and the neighbouring full hour, at 20% of the span, is labelled.
    expect(cells[1]!.textContent).not.toBe("");
    expect(Number(cells[1]!.style.flexGrow)).toBeCloseTo(60 / 300, 5);
  });

  test("the gridlines are drawn on the same boundaries as the cells", () => {
    // Label and gridline locked together is the property the proportional sizing
    // exists for; drawing the cells on hours and the lines on midnights would
    // give this window five labels and no line.
    const node = chart("hour");
    const grid = [...node.querySelectorAll<SVGLineElement>("line")].filter(
      (l) => l.getAttribute("stroke") === "var(--border)",
    );
    expect(grid.length).toBe(cellsOf(node).length - 1);
    // Each line sits on its cell's right edge: the cumulative grow, as a
    // fraction of the 400-unit viewBox.
    const grows = cellsOf(node).map((c) => Number(c.style.flexGrow));
    let acc = 0;
    for (let i = 0; i < grid.length; i++) {
      acc += grows[i]!;
      expect(Number(grid[i]!.getAttribute("x1"))).toBeCloseTo(acc * 400, 3);
    }
  });
});

// --- the axis across a DST fall-back -----------------------------------------
//
// The one hour of the year the hour grid can get wrong, and it gets it wrong
// SILENTLY: one cell twice as wide as its neighbours under a single label.
describe("the hour axis across a DST fall-back", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  // Europe/Oslo falls back on 2026-10-25: 03:00 CEST becomes 02:00 CET, so the
  // local hour "2" happens twice and 00:00Z-01:00Z is the repeat.
  const START = Date.parse("2026-10-24T22:30:00.000Z");
  const RESET = START + 5 * HOUR;
  const NOW = START + 4 * HOUR;

  /**
   * Run `fn` with the process in `tz`, then put the zone back.
   *
   * Restored by NAME rather than by deleting `process.env.TZ`: a delete leaves
   * Bun on whatever zone was last set, so a test that tidied up that way would
   * silently move every later test in this file into Los Angeles. The current
   * zone is read off `Intl` for the same reason — `process.env.TZ` is unset in
   * a normal run, and unset is not a value that can be restored.
   */
  function inZone<T>(tz: string, fn: () => T): T {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      process.env.TZ = zone;
    }
  }

  function axisCells(): Array<{ label: string; grow: number; title: string }> {
    const series = {
      bucketMinutes: 15,
      buckets: Array.from({ length: 16 }, (_, i) => ({
        start: new Date(START + i * 15 * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "fivehour",
      windowMinutes: 300,
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    };
    const node = limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: RESET,
      usedPct: 40,
      pace: null,
      axis: "hour",
      shading: false,
    })!.node as HTMLElement;
    return [...node.querySelectorAll<HTMLElement>(".when-axis span")].map((c) => ({
      label: c.textContent ?? "",
      grow: Number(c.style.flexGrow),
      title: c.title,
    }));
  }

  test("both 02:00 hours get their own cell, and no cell is two hours wide", () => {
    const cells = inZone("Europe/Oslo", axisCells);
    // 22:30Z opens at 00:30 CEST; the window runs to 03:30Z = 04:30 CET. Six
    // cells: the :30 stub, FOUR whole hours, and the closing stub.
    //
    // `setHours(getHours() + 1)` produces five, because it steps 01:00 CEST →
    // 02:00 CEST → 03:00 CET and never lands on 02:00 CET: the two 02:00 hours
    // come back as one cell of 2/5 under a single "2".
    expect(cells.length).toBe(6);
    for (const c of cells.slice(1, -1)) expect(c.grow).toBeCloseTo(1 / 5, 5);
    // Both 02:00s, adjacent and labelled the same — which is what the clock
    // did. Their own hover ranges are what tell them apart.
    expect(cells.map((c) => c.label)).toEqual(["0", "1", "2", "2", "3", "4"]);
    expect(cells[2]!.title).not.toBe(cells[3]!.title);
    // …and the two stubs are half an hour each, so the widths still sum to 1.
    expect(cells.reduce((a, c) => a + c.grow, 0)).toBeCloseTo(1, 5);
  });

});

// --- which axis cell reads as "now" ------------------------------------------
describe("the axis's current cell", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;

  function cells(opts: {
    startMs: number;
    resetMs: number;
    generatedAt: number;
    axis: "day" | "hour";
    bucketMinutes: number;
  }): Array<{ label: string; cls: string; grow: number }> {
    const n = Math.max(1, Math.round((opts.generatedAt - opts.startMs) / (opts.bucketMinutes * 60_000)));
    const series = {
      bucketMinutes: opts.bucketMinutes,
      buckets: Array.from({ length: n }, (_, i) => ({
        start: new Date(opts.startMs + i * opts.bucketMinutes * 60_000).toISOString(),
        models: { "claude-opus-5": { tokens: 1000, costUSD: 5 } },
        messages: 1,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: opts.axis === "hour" ? "fivehour" : "weekly",
      windowMinutes: Math.round((opts.resetMs - opts.startMs) / 60_000),
      sinceIso: new Date(opts.startMs).toISOString(),
      generatedAt: new Date(opts.generatedAt).toISOString(),
    };
    const node = limits.whenChart(series as Parameters<typeof limits.whenChart>[0], {
      reset: opts.resetMs,
      usedPct: 40,
      pace: null,
      axis: opts.axis,
      shading: false,
    })!.node as HTMLElement;
    return [...node.querySelectorAll<HTMLElement>(".when-axis span")].map((c) => ({
      label: c.textContent ?? "",
      cls: c.className,
      grow: Number(c.style.flexGrow),
    }));
  }

  test("the day grid falls back to the cell for `generatedAt`'s own day", () => {
    // `nowMs` is the SERIES' generatedAt, and it is not guaranteed to be inside
    // [start, reset): a series fetched either side of a rollover, or simply a
    // stale one, puts it outside. Containment alone would then bold NOTHING on
    // an axis that has always bolded the day-of-`nowMs` cell — a silent
    // behaviour change, and the rule restored here is the pre-PR one exactly
    // (`d.toDateString() === new Date(nowMs).toDateString()`).
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    // The window opens at NOON, so its first cell is a half day — and a
    // generatedAt an hour before that is on the same local day as that cell
    // while being outside the window.
    const startMs = midnight.getTime() - 5 * 24 * HOUR + 12 * HOUR;
    const resetMs = startMs + 7 * 24 * HOUR;
    const got = cells({ startMs, resetMs, generatedAt: startMs - HOUR, axis: "day", bucketMinutes: 60 });
    expect(got.filter((c) => c.cls.includes("when-today")).length).toBe(1);
    expect(got[0]!.cls).toBe("when-today");
    const day = new Date(startMs - HOUR)
      .toLocaleDateString(undefined, { weekday: "short" })
      .slice(0, 2)
      .toUpperCase();
    expect(got[0]!.label).toBe(day);
  });

});

// --- the two gates on the five-hour series -----------------------------------
describe("the five-hour card's series URL and window match", () => {
  // ONE module: both gates are the limits panel's. The URL builder reads nothing
  // but its argument — the calls below hand it stubs and `null` — so it sits with
  // the window match it pairs with rather than beside the fetch that issues it.
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const HOUR = 3_600_000;
  const FIVE_HOUR_SEC = 5 * 3600;
  // Both carry `provider=claude` since the provider switch landed: the 5-hour
  // card reads a Claude quota whichever corpus the overview is pointed at, so
  // its curve is pinned rather than following the switch.
  const BUCKET = "/api/recent-series?window=fivehour&bucket=15&provider=claude";
  const LADDER = "/api/recent-series?window=fivehour&provider=claude";

  /** A `Limits` stub carrying nothing but the countdown the URL depends on. */
  const withResetIn = (seconds: number) =>
    ({ snapshot: { fiveHour: { resetsInSeconds: seconds } } }) as unknown as Parameters<
      typeof limits.fiveHourSeriesUrl
    >[0];

  test("a window younger than the bucket takes the ladder, not a 400", () => {
    // `/api/recent-series` refuses a bucket wider than the span it resolved, and
    // `?window=fivehour` resolves to the ELAPSED part of the window — under 15
    // minutes for the first quarter-hour after every reset. Measured against a
    // scratch server on a fresh window: `bucket=15` is a 400, the ladder serves
    // 2-minute buckets.
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC))).toBe(LADDER); // 0 min in
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 60))).toBe(LADDER); // 1 min
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 14 * 60))).toBe(LADDER);
  });

  test("from the bucket's own age onward it pins the grid", () => {
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 15 * 60))).toBe(BUCKET);
    expect(limits.fiveHourSeriesUrl(withResetIn(FIVE_HOUR_SEC - 60 * 60))).toBe(BUCKET);
    expect(limits.fiveHourSeriesUrl(withResetIn(30))).toBe(BUCKET);
  });

  test("an unknown window takes the ladder — unknown is not `wide enough`", () => {
    // The very first load, before any `/api/limits` payload has arrived.
    expect(limits.fiveHourSeriesUrl(null)).toBe(LADDER);
    expect(limits.fiveHourSeriesUrl({ snapshot: null } as never)).toBe(LADDER);
  });

  /** A series claiming to be anchored to the window ending at `resetMs`. */
  const seriesFor = (startMs: number, bucketMinutes = 15) =>
    ({
      bucketMinutes,
      sinceIso: new Date(startMs).toISOString(),
    }) as unknown as Parameters<typeof limits.fiveSeriesMatches>[0];

  test("a series from the PREVIOUS window is rejected", () => {
    // The label still says "fivehour", truthfully, about the other window —
    // and drawn against this reset the span is up to 10 h with the curve
    // squashed into the left half of a chart whose axis claims otherwise.
    const resetMs = Date.parse("2026-08-07T15:00:00.000Z");
    const five = { resetsAt: resetMs / 1000 };
    expect(limits.fiveSeriesMatches(seriesFor(resetMs - 5 * HOUR), five)).toBe(true);
    expect(limits.fiveSeriesMatches(seriesFor(resetMs - 10 * HOUR), five)).toBe(false);
    expect(limits.fiveSeriesMatches(seriesFor(resetMs), five)).toBe(false);
  });

  test("the tolerance is one bucket, and it is the SERIES' bucket", () => {
    const resetMs = Date.parse("2026-08-07T15:00:00.000Z");
    const five = { resetsAt: resetMs / 1000 };
    const start = resetMs - 5 * HOUR;
    // Just inside / just outside one 15-minute bucket.
    expect(limits.fiveSeriesMatches(seriesFor(start + 14 * 60_000), five)).toBe(true);
    expect(limits.fiveSeriesMatches(seriesFor(start + 15 * 60_000), five)).toBe(false);
    // The ladder's 2-minute grid tightens it, rather than keeping 15 minutes of
    // slack a 2-minute chart never earned.
    expect(limits.fiveSeriesMatches(seriesFor(start + 14 * 60_000, 2), five)).toBe(false);
    expect(limits.fiveSeriesMatches(seriesFor(start + 60_000, 2), five)).toBe(true);
  });

  test("an unparseable start is a mismatch, not a NaN comparison", () => {
    const five = { resetsAt: Date.parse("2026-08-07T15:00:00.000Z") / 1000 };
    expect(
      limits.fiveSeriesMatches({ bucketMinutes: 15, sinceIso: "nonsense" } as never, five),
    ).toBe(false);
  });
});

// --- the Fable card's offset clamp -------------------------------------------
describe("the Fable card's chart under the calibration offset", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const fable = (fableCostUSD: number, offsetUSD: number | undefined) =>
    ({
      fableCostUSD,
      estimate: offsetUSD === undefined ? null : { offsetUSD, budgetUSD: 1217 },
    }) as unknown as Parameters<typeof limits.fableChartSuppressed>[0];

  test("spend under the offset suppresses the chart", () => {
    // The gauge clamps to 0 there, so the curve would be a flat line along the
    // floor under a projection rising off it — three marks disagreeing about
    // one window. Verified end to end on a scratch server at $337.15 spent
    // against a $500 offset: `~0% used`, flat bar, no `svg.when`.
    expect(limits.fableChartSuppressed(fable(337.15, 500))).toBe(true);
    expect(limits.fableChartSuppressed(fable(500, 500))).toBe(true);
  });

  test("spend past the offset draws it", () => {
    expect(limits.fableChartSuppressed(fable(337.15, 300))).toBe(false);
    expect(limits.fableChartSuppressed(fable(500.01, 500))).toBe(false);
  });

});

// --- the hour-by-hour projection on the weekly card --------------------------
//
// Everything below guards ONE seam: `pace.projection` is present on the weekly
// window and null on the other two, and the card is supposed to read that field
// rather than its own label to decide what to draw and what to say. A rewrite
// that "upgraded" all three cards would pass a screenshot review and print
// dollars-per-running-hour on a five-hour window that has no such model.
describe("the projection's chart, verdict and note lines", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const START = Date.parse("2026-07-28T10:00:00.000Z");
  const RESET = Date.parse("2026-08-04T10:00:00.000Z");
  const NOW = Date.parse("2026-08-01T12:00:00.000Z");
  const HOUR = 3_600_000;
  const BUCKET_MIN = 180;

  function seriesOf(costs: number[]): Parameters<typeof limits.whenChart>[0] {
    return {
      bucketMinutes: BUCKET_MIN,
      buckets: costs.map((c, i) => ({
        start: new Date(START + i * BUCKET_MIN * 60_000).toISOString(),
        models: c > 0 ? { "claude-opus-5": { tokens: 1000, costUSD: c } } : {},
        messages: c > 0 ? 1 : 0,
        input: 0,
        output: 0,
        cacheRead: 0,
      })),
      models: [],
      window: "weekly",
      windowMinutes: Math.round((NOW - START) / 60_000),
      sinceIso: new Date(START).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof limits.whenChart>[0];
  }

  /**
   * A projection shaped the way `project()` guarantees: `points[0]` is the
   * measured percentage at `now`, the path is non-decreasing, and it ends
   * exactly at the reset.
   */
  function projectionOf(over: Partial<Projection> = {}): Projection {
    const points: Array<[number, number]> = [];
    const hours = Math.round((RESET - NOW) / HOUR);
    for (let i = 0; i <= hours; i++) points.push([NOW + i * HOUR, 40 + i * 0.4]);
    return {
      points,
      landing: points[points.length - 1]![1],
      emptyAt: null,
      status: "ok",
      ratePerRunningHour: 12.4,
      sparePerRunningHour: 8.1,
      dark: [],
      ...over,
    };
  }

  function paceOf(projection: Projection | null): Pace {
    return {
      elapsedSeconds: Math.round((NOW - START) / 1000),
      elapsedFraction: (NOW - START) / (RESET - START),
      remainingSeconds: Math.round((RESET - NOW) / 1000),
      avgPctPerHour: 0.5,
      allowancePctPerHour: 0.8,
      recentPctPerHour: 0.7,
      basis: "recent",
      projectedEndPercentage: 92,
      averageProjectedEndPercentage: 71,
      exhaustsInSeconds: null,
      status: "tight",
      allowanceUSDPerHour: 9,
      recentUSDPerHour: 8,
      allowanceTokensPerHour: 1_000_000,
      recentTokensPerHour: 900_000,
      projection,
    };
  }

  function drawnWith(projection: Projection | null, shading = true, band = false) {
    return limits.whenChart(seriesOf([5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5]), {
      reset: RESET,
      usedPct: 40,
      pace: paceOf(projection),
      shading,
      underlay: true,
      band,
    })!;
  }

  function chartWith(projection: Projection | null, shading = true): HTMLElement {
    return drawnWith(projection, shading).node as HTMLElement;
  }

  test("a missing `dark` field is no shading, never a broken overview", () => {
    // Version skew: a cached `app.js` against a rolled-back server. The old code
    // subscripted the field and threw inside `renderLimits`, which does not cost
    // you a card — it costs you the whole overview.
    const stale = { ...projectionOf(), dark: undefined } as unknown as Projection;
    const node = chartWith(stale);
    expect(node.querySelectorAll("rect").length).toBeGreaterThan(0);
    expect(
      [...node.querySelectorAll<SVGRectElement>("rect")].filter(
        (r) => r.getAttribute("opacity") === "0.05",
      ).length,
    ).toBe(0);
    // And the note lines still speak, from the same stale payload.
    expect(limits.paceNotes(paceOf(stale))[0]!.textContent).toContain("while running");
  });

  test("the null-budget window (0% used) still gets today's lines", () => {
    // `estimateLimit` returns null at `usedPercentage: 0`, so there is no
    // budget, no projection, and every $ figure on the block is null. The card
    // must still render both lines rather than printing "≈ $NaN/h".
    const bare: Pace = {
      ...paceOf(null),
      avgPctPerHour: 0,
      recentPctPerHour: null,
      basis: "average",
      projectedEndPercentage: 0,
      averageProjectedEndPercentage: 0,
      status: "ok",
      allowanceUSDPerHour: null,
      recentUSDPerHour: null,
      allowanceTokensPerHour: null,
      recentTokensPerHour: null,
    };
    const [rates, verdict] = limits.paceNotes(bare);
    expect(rates!.textContent).toBe("0%/h avg · 0.8%/h to spare");
    expect(rates!.textContent).not.toContain("NaN");
    expect(verdict!.textContent).toContain("lands ~0% at reset");
  });
});

// --- the subagent drill-down SHEET (agent-sheet PR 2) ------------------------
//
// Everything this block guards is invisible in a screenshot and obvious in a key
// press: an overlay that survives navigation, a body scroll lock that is never
// released, a focus trap that lets Tab escape onto the bars behind the scrim, a
// staleness guard that goes stale on a window drag and strands a cold agent on
// its skeleton forever.
//
// It drives the REAL render (`renderSessionTimeline`) rather than the sheet in
// isolation, because most of what can break lives in the seam between them — the
// rebuild rule, the two teardown paths, the traversal set. `mount()` is
// deliberately NOT used: it belongs to the entry-seam block above, it is
// idempotent (so only one block in this file can own it), and its polling timers
// have no business in a test about a dialog.
describe("the subagent sheet", () => {
  let client: typeof import("../src/webclient");
  let sheet: typeof import("../src/agentsheet");

  const SESSION = "sess-sheet";
  const T0 = Date.parse("2026-07-31T09:00:00.000Z");

  /**
   * EVERY TEST GETS ITS OWN AGENT IDS. The response cache in `agentsheet.ts` is
   * module-level, keyed `<session>:<agent>`, and deliberately has no reset — it
   * mirrors immutable transcript history, so nothing in the app ever needs to
   * clear it. Reusing `a1` across tests therefore served the FIRST test's report
   * to all the others, which is how this counter came to exist.
   */
  let idn = 0;
  const id = (n: number): string => `a${idn}-${n}`;

  /** What `/api/session-agent` answers, per agent id. Set per test. */
  let details: Record<string, unknown> = {};
  /** Agent ids whose response is HELD until the test releases it — the cold path. */
  let held: Record<string, ((v: unknown) => void) | null> = {};
  /** How many `/api/session-agent` requests the stub has answered, per agent id. */
  let fetches: Record<string, number> = {};
  /** …and how many `/api/session-agent-step` ones, which are a different event. */
  let stepFetches: Record<string, number> = {};
  /**
   * The real `fetch`, captured in `beforeAll` and NOT at describe-collection
   * time. Bun collects every `describe` body in this file before a single test
   * runs, and `test/happydom.ts` registers happy-dom's globals somewhere in
   * there — a `const realFetch = globalThis.fetch` at this level can therefore
   * capture whichever `fetch` happened to be installed at collection, and
   * `afterAll` would then restore that one over the registrar's. Captured where
   * it is used, one line above the stub that replaces it, the pair cannot drift.
   */
  let realFetch: typeof globalThis.fetch;
  /**
   * THE ROUTER FROM THE BLOCK ABOVE, HELD OFF.
   *
   * `mount()` is once per process and the entry-seam block owns it, so its
   * `hashchange` → `renderRoute` listener is still on `window` here. Two facts
   * make that fatal for this block: happy-dom fires `hashchange` for
   * `history.pushState` as well as for a hash assignment (browsers do not), and
   * it fires it a TICK LATE — so every `pushSessionHash` this block provokes
   * lands a route render in the middle of the very next `await`, which
   * `resetAgentSelection`s the open sheet away and paints a 404 error box over
   * the page. A capture-phase listener registered later still runs FIRST on the
   * target itself, which is what makes this suppression possible at all.
   *
   * What it does NOT hide: the route transitions this block cares about are
   * driven directly, through the exported `openAgentFromRoute` (the same-session
   * fast path's whole body) and `resetAgentSelection` (the route teardown).
   */
  const holdOffRouter = (e: Event): void => e.stopImmediatePropagation();

  beforeAll(async () => {
    client = await import("../src/webclient");
    sheet = await import("../src/agentsheet");
    window.addEventListener("hashchange", holdOffRouter, true);
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost:8787/");
      const agent = url.searchParams.get("agent") ?? "";
      // `/api/session-agent-step` — one step at full length, served out of the
      // same `details` the list came from, exactly as the real route re-reads
      // the same file. Counted apart: a test about how many times the SHEET
      // fetched must not be moved by a reader opening a call.
      if (url.pathname.endsWith("/session-agent-step")) {
        stepFetches[agent] = (stepFetches[agent] ?? 0) + 1;
        const list = details[agent] as { steps?: unknown[]; filesPrefix?: string } | undefined;
        if (list === undefined) return new Response("not found", { status: 404 });
        const index = Number(url.searchParams.get("step"));
        return new Response(
          JSON.stringify({
            agentId: agent,
            index,
            available: true,
            step: list.steps?.[index] ?? null,
            ...(list.filesPrefix === undefined ? {} : { filesPrefix: list.filesPrefix }),
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      fetches[agent] = (fetches[agent] ?? 0) + 1;
      const body = details[agent];
      if (body === undefined) return new Response("not found", { status: 404 });
      if (Object.hasOwn(held, agent)) {
        await new Promise<void>((r) => {
          held[agent] = r as unknown as (v: unknown) => void;
        });
      }
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    window.removeEventListener("hashchange", holdOffRouter, true);
    sheet.closeAgentSheet({ restoreFocus: false });
    client.resetAgentSelection();
  });

  /** One timeline span; `agentId: null` is a main-loop or unlinked row. */
  function span(agentId: string | null, over: Partial<TimelineSpan> = {}): TimelineSpan {
    return {
      agentId,
      agentType: "general-purpose",
      skill: null,
      model: "claude-opus-5",
      // Long stopped, so `maybeStillRunning` is false unless a test says otherwise.
      startIso: new Date(T0).toISOString(),
      endIso: new Date(T0 + 60_000).toISOString(),
      costUSD: 1.25,
      totalTokens: 1000,
      messages: 7,
      workflowId: null,
      ...over,
    };
  }

  function timeline(agents: TimelineSpan[]): import("../src/webclient").SessionTimeline {
    return {
      sessionId: SESSION,
      generatedAt: new Date(T0).toISOString(),
      main: span(null, { agentType: null }),
      agents,
    };
  }

  function detail(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      agentId: "x",
      prompt: "do the thing",
      result: "did the thing",
      toolCounts: { Bash: 2 },
      available: true,
      promptTruncated: false,
      resultTruncated: false,
      ...over,
    };
  }

  /** Let the microtask queue and the fetch stub settle. */
  async function tick(): Promise<void> {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 1));
  }

  /**
   * A session page with `agents` on its chart, painted into `#app` the way
   * `renderSessionDetail` paints it — the sheet mounts as a CHILD of that node,
   * so the test document has to have one.
   */
  function paintTimeline(agents: TimelineSpan[]): HTMLElement {
    const app = document.createElement("main");
    app.id = "app";
    document.body.append(app);
    app.append(client.renderSessionTimeline(timeline(agents), 900));
    return app;
  }

  function bars(): SVGElement[] {
    return [...document.querySelectorAll<SVGElement>("rect[data-agent-bar]")];
  }
  function barFor(agentId: string): SVGElement {
    const n = bars().find((b) => b.getAttribute("data-agent-bar") === agentId);
    expect(n).toBeDefined();
    return n!;
  }
  function sheetNode(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".agent-sheet");
  }
  /**
   * Put the URL somewhere without spending a history entry — `replaceState`, not
   * `location.hash =`, so the `history.length` assertions below are measuring
   * what the app did and not what the setup did.
   */
  function setHash(h: string): void {
    history.replaceState(null, "", h);
  }

  beforeEach(() => {
    idn++;
    details = {};
    held = {};
    fetches = {};
    stepFetches = {};
    setHash("#");
    // Every test leaves through this door, so a failure mid-test cannot leak a
    // scroll lock or a document key binding into the next one.
    sheet.closeAgentSheet({ restoreFocus: false });
    client.resetAgentSelection();
    document.body.replaceChildren();
  });

  // --- the traversal set ----------------------------------------------------

  test("the J/K set leads with the main loop, then every agent WITH an id", () => {
    // The main-loop span is not in `agents` at all (it is `t.main`), so it is
    // prepended under the sentinel — it is the first row the chart draws and it
    // has a transcript of its own to open. A subagent row with no id has none:
    // no URL, no fetch, nothing to open, so it stays out. The server's start
    // order must survive.
    const t = timeline([span(id(1)), span(null), span(id(2)), span(id(3))]);
    expect(client.timelineAgentOrder(t)).toEqual(["main", id(1), id(2), id(3)]);
  });

  // --- the rebuild rule -----------------------------------------------------

  test("a cold agent's response still lands after a rebuild — the moved staleness guard", async () => {
    // The exact deep-link + extras race. The old guard hung off the per-render
    // detail slot, which the rebuild destroyed; it only self-healed because the
    // rebuild re-issued the fetch. Under the rebuild rule it cannot, so a guard
    // that went stale here would strand this sheet on its skeleton forever.
    details = { [id(1)]: detail({ result: "the late answer" }) };
    held = { [id(1)]: null };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.textContent).toContain("Loading prompt…");

    client.rebuildOpenTimeline();
    await tick();
    expect(sheetNode()!.textContent).toContain("Loading prompt…");

    held[id(1)]!(null); // the response lands, on a chart that has been replaced
    await tick();
    expect(sheetNode()!.textContent).toContain("the late answer");
  });

  // --- what a NON-final answer is worth ------------------------------------

  test("a still-running agent is re-asked on every open — the answer is not pinned", async () => {
    // `available: false` and a null `result` are deliberately NOT cached (see
    // `cacheAgentDetail`), and the paint buffer that holds them for the page's
    // life must not stand in for the fetch: consulting it instead told the
    // reader "Still running — no final report yet" for as long as the tab was
    // open, however long ago the agent actually filed its report.
    const now = Date.now();
    details = { [id(1)]: detail({ result: null }) };
    paintTimeline([
      span(id(1), {
        startIso: new Date(now - 30_000).toISOString(),
        endIso: new Date(now - 5_000).toISOString(),
      }),
    ]);

    click(barFor(id(1)));
    await tick();
    expect(sheetNode()!.querySelector(".agent-empty")!.textContent).toBe(
      "Still running — no final report yet.",
    );
    expect(fetches[id(1)]).toBe(1);

    client.openAgentFromRoute(null);
    expect(sheetNode()).toBeNull();

    // The agent finished while the sheet was shut.
    details[id(1)] = detail({ result: "the report, at last" });
    click(barFor(id(1)));
    await tick();
    expect(fetches[id(1)]).toBe(2);
    expect(sheetNode()!.textContent).toContain("the report, at last");
    expect(sheetNode()!.querySelector(".agent-empty")).toBeNull();

    // …and now that the answer IS final, it is cached: a third open costs
    // nothing, which is what makes the refetch above a policy and not a leak.
    client.openAgentFromRoute(null);
    click(barFor(id(1)));
    await tick();
    expect(fetches[id(1)]).toBe(2);
  });

  // --- the step ribbon ------------------------------------------------------
  //
  // The GEOMETRY is tested where it lives, in `test/ribbon.test.ts`, which needs
  // no DOM. What is here is the half that only a document can answer: how many
  // tick NODES the strip ends up with, what a click on one does to the feed, and
  // that the strip is absent rather than empty when there is nothing to draw.
  //
  // happy-dom lays nothing out, so `ribbonBox()` falls back to the viewport —
  // 1024px, which is a stable width to assert exact counts against.

  function ticks(): HTMLElement[] {
    return [...(sheetNode()?.querySelectorAll<HTMLElement>(".ribbon .tick") ?? [])];
  }
  /** N tool steps, one every `everyMs`, `Bash` unless told otherwise. */
  function steps(n: number, over: (i: number) => Record<string, unknown> = () => ({})) {
    return Array.from({ length: n }, (_, i) => ({
      kind: "tool",
      ts: new Date(T0 + i * 1000).toISOString(),
      tool: "Bash",
      summary: "step " + i,
      input: "{}",
      durMs: 100,
      ...over(i),
    }));
  }
  /** A merged `?steps=1` response. */
  function withSteps(s: unknown[], over: Record<string, unknown> = {}) {
    return detail({
      steps: s,
      files: [],
      errors: 0,
      thinkTurns: 0,
      ...over,
    });
  }

  // --- the cache, with the feed aboard --------------------------------------

  test("a FINAL steps response is cached: re-opening costs no second fetch", async () => {
    details = { [id(1)]: withSteps(steps(4)) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    expect(ticks().length).toBe(4);
    expect(fetches[id(1)]).toBe(1);

    client.openAgentFromRoute(null);
    click(barFor(id(1)));
    await tick();
    // Same predicate as before the feed existed (`available` AND a non-null
    // `result`) — the merged response needed no rule of its own.
    expect(fetches[id(1)]).toBe(1);
    expect(ticks().length).toBe(4);
  });

  // --- the STORY: chapters, folded runs, the rails and the report card -------

  /**
   * A feed shaped like the acceptance agent's (session 6ef8ee8e… / agent
   * a90d49e22f80caafe): 226 steps, 28 narration lines, the second chapter's run
   * 28 calls long, and a last narration that IS the report.
   */
  function storyFeed(report: string) {
    const out: Record<string, unknown>[] = [];
    let at = 0;
    const push = (s: Record<string, unknown>) => out.push({ ts: new Date(T0 + at++ * 500).toISOString(), ...s });
    for (let ch = 0; ch < 27; ch++) {
      push({ kind: "say", text: `## Chapter ${ch + 1}\n\nnow the **plists**.`, textChars: 30 });
      const calls = ch === 1 ? 28 : 2;
      for (let i = 0; i < calls; i++) {
        const tool = ch === 1 ? (i < 21 ? "Bash" : i < 27 ? "Read" : "Write") : "Bash";
        push({
          kind: "tool",
          tool,
          summary: `${tool.toLowerCase()} call ${i}`,
          // 21×400 + 6×200 + 283 = 9,883 ms — the real second chapter's total.
          durMs: ch === 1 ? (i === 27 ? 283 : i < 21 ? 400 : 200) : 10,
          outChars: 120,
          ...(ch === 1 && (i === 3 || i === 9) ? { err: true } : {}),
        });
      }
    }
    push({ kind: "say", text: report, textChars: report.length });
    return out;
  }

  // --- the markdown renderer: NODES, never markup ---------------------------
  //
  // WHAT THE THREE TESTS BELOW ACTUALLY COVER, because an earlier version of
  // this note claimed more than they do:
  //
  //  (a) and (b) are BEHAVIOURAL. They prove the payload reaches the screen as
  //      text and spawns no element — which is the invariant a reader cares
  //      about. They do NOT distinguish this implementation from one that
  //      escaped the same string and assigned it to innerHTML: correct escaping
  //      produces exactly these DOM assertions. That was the overclaim.
  //  (c) is the one that pins the IMPLEMENTATION, by reading the source for an
  //      innerHTML assignment. It is a TRIPWIRE and not an adversary: a
  //      determined `node["inner" + "HTML"] = …`, a `Range.createContextualFragment`
  //      or a `DOMParser` walks straight past its two regexes. It catches the
  //      realistic failure — someone reaching for the fast path in a hurry —
  //      which is the failure that has actually happened in this codebase.
  //
  // Together they are a floor, not a proof. The proof is structural: the parse
  // half emits tokens whose payload is literal text and the render half only
  // ever calls createElement/append.

  test("a payload in a report renders as TEXT, and creates no elements", async () => {
    // (a) Behavioural. See the note above for what this does and does not rule out.
    const payload = 'pwn <img src=x onerror=alert(1)> and <script>alert(1)</script> end';
    details = { [id(1)]: withSteps(storyFeed(payload), { result: payload }) };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const body = sheetNode()!.querySelector<HTMLElement>(".report-card .card-body")!;
    expect(body.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(body.textContent).toContain("<script>alert(1)</script>");
    expect(body.querySelectorAll("script, img").length).toBe(0);
    // Nothing anywhere in the sheet was talked into an element by that text.
    expect(sheetNode()!.querySelectorAll("script, img, iframe, object, embed").length).toBe(0);
  });

  test("the same payload in a NARRATION line is the same non-event", async () => {
    const payload = '<img src=x onerror=alert(1)><script>alert(1)</script>';
    details = {
      [id(1)]: withSteps([
        { kind: "say", ts: new Date(T0).toISOString(), text: payload, textChars: payload.length },
        { kind: "tool", ts: new Date(T0 + 1000).toISOString(), tool: "Bash", summary: payload, durMs: 4 },
      ]),
    };
    paintTimeline([span(id(1))]);
    click(barFor(id(1)));
    await tick();
    const node = sheetNode()!;
    expect(node.querySelector(".chapter-say")!.textContent).toBe(payload);
    expect(node.querySelectorAll("script, img").length).toBe(0);
    // …including the tool summary on the row inside the run.
    click(node.querySelector<HTMLElement>(".run-head")!);
    expect(node.querySelector(".step-what")!.textContent).toBe(payload);
    expect(node.querySelectorAll("script, img").length).toBe(0);
  });

  test("(c, the tripwire) agentsheet.ts assigns innerHTML nowhere", async () => {
    // The one test above that pins the IMPLEMENTATION rather than the behaviour,
    // because (a) and (b) pass for an escape-then-innerHTML renderer too. A
    // tripwire, not an adversary — see the note at the head of this section.
    const src = await Bun.file(new URL("../src/agentsheet.ts", import.meta.url)).text();
    expect(src).not.toMatch(/\binnerHTML\s*[+]?=/);
    expect(src).not.toMatch(/insertAdjacentHTML|outerHTML\s*=|document\.write/);
  });

  // --- what the parser fixes look like on screen ----------------------------

  test("a table cell cannot smuggle markup — the same contract every other block holds", () => {
    const host = document.createElement("div");
    host.append(sheet.renderMarkdown("| a | b |\n|---|---|\n| <script>x</script> | <img onerror=y> |"));
    const tds = [...host.querySelectorAll("td")];
    // Text nodes, and eight characters of `<script>` on screen. Asserted on the
    // TABLE path specifically because it is the newest way into `appendSpans`.
    expect(tds.map((n) => n.textContent)).toEqual(["<script>x</script>", "<img onerror=y>"]);
    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector("img")).toBeNull();
  });

});

// --- The weekly gauge's one-decimal reading ----------------------------------
//
// Printed wherever the payload carries one. The digit is DERIVED
// (`interpolateGaugePct`, weeklygauge.ts) and the integer is reported, so the
// two must never disagree — including about color, which is why the ramp keeps
// reading the integer.
describe("the card's used-% resolution", () => {
  let limits: typeof import("../src/limitspanel");
  beforeAll(async () => {
    limits = await import("../src/limitspanel");
  });

  const win = (usedPercentage: number, usedPercentageFine: number | null): LimitWindow => ({
    usedPercentage,
    usedPercentageFine,
    resetsAt: 0,
    resetsInSeconds: 3600,
    windowStartSec: 0,
    estimate: null,
    pace: null,
  });

  test("ramps on the INTEGER, so color cannot lead the reported gauge", () => {
    // 49.9 is under the warn mark and 50 is not: the card that reports 50 must
    // be amber whatever its decimal says, and the one reporting 49 must not.
    const amber = limits.windowCard("w", win(50, 50.4)).querySelector(".limit-pct") as HTMLElement;
    const plain = limits.windowCard("w", win(49, 49.9)).querySelector(".limit-pct") as HTMLElement;
    expect(amber.style.color).toBe("var(--warn)");
    expect(plain.style.color).toBe("");
  });
});

// THE PLAN STRIP, rendered from the REAL join rather than from a typed-out
// `plan` object.
//
// The rule this campaign works under is "render the real payload and mutate your
// own fix". A `plan: { step: 2, total: 6, … }` literal in a fixture would let
// `planlive.ts` be deleted wholesale with every assertion below still green,
// because nothing in the test would have executed a line of it. So the objects
// under test come out of `LivePlanIndex` over a real store and a real
// mimir-shaped plan directory — the same code path `/api/live` runs — and only
// the surrounding session row (state, cost, model) is fixture.
describe("the live panel's plan strip", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-usage-plan-strip-"));
  let store: SqliteStore;
  let index: LivePlanIndex;
  /** The same index with no muninn base — the strip that has nothing to click. */
  let linkless: LivePlanIndex;

  beforeAll(() => {
    store = new SqliteStore(join(dir, "usage.db"), { host: "mini" });
    seedPlanStore(store);
    const planDir = writePlanDir(dir);
    index = new LivePlanIndex({ planDir, muninnUrl: "http://muninn.test:3010" });
    index.refresh(store);
    linkless = new LivePlanIndex({ planDir });
    linkless.refresh(store);
  });

  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a folded ghost's strip is suppressed by the server, and by the fold here", () => {
    // The server sends `plan: null` for a folded row (same rule as `said`), and
    // the client's fold returns before the strip is appended. Both halves are
    // restated because the two folds run on different clocks; this pins the
    // client's.
    const plan = index.observeLive(store, [EXEC]).strip(store, EXEC);
    expect(plan).not.toBeNull();
    paint(
      live([
        session({
          sessionId: EXEC,
          plan,
          state: "idle",
          stateSinceIso: new Date(NOW_MS - 6 * 3600_000).toISOString(),
          lastActiveAtMs: NOW_MS - 6 * 3600_000,
          sessionDurationMs: 8 * 3600_000,
        }),
      ]),
    );
    expect(document.querySelector(".live-plan")).toBeNull();
  });

});

// The Handoff panel: present only when the session printed a fence, absent —
// with no placeholder — for the great majority that never ran the skill.
describe("the Handoff panel", () => {
  let client: typeof import("../src/webclient");
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  // The transcript is untrusted input and this panel prints it at full width —
  // the one place a `<script>` in a resume prompt would land.
  test("markup in the prompt is text, not DOM", () => {
    const evil = "<img src=x onerror=alert(1)>\n<script>boom()</script>";
    const panel = client.renderHandoffPanel({
      sessionId: "s1",
      generatedAt: "",
      available: true,
      handoff: evil,
    })!;
    const body = panel.querySelector<HTMLElement>(".handoff-body")!;
    expect(body.textContent).toBe(evil);
    expect(body.querySelector("img")).toBeNull();
    expect(body.querySelector("script")).toBeNull();
  });

});

// --- the work subscription's limits panel ------------------------------------

describe("the work view's limits panel", () => {
  let client: typeof import("../src/webclient");
  let panel: typeof import("../src/limitspanel");
  beforeAll(async () => {
    client = await import("../src/webclient");
    panel = await import("../src/limitspanel");
  });

  const now = Math.floor(Date.now() / 1000);
  const win = (pct: number) => ({
    usedPercentage: pct,
    usedPercentageFine: null,
    resetsAt: now + 7200,
    resetsInSeconds: 7200,
    windowStartSec: now - 7200,
    estimate: null,
    pace: null,
  });
  const l = {
    codex: null,
    quietHours: [],
    snapshot: {
      host: "macpro",
      capturedAt: new Date().toISOString(),
      ageSeconds: 1,
      stale: false,
      modelId: "m",
      modelDisplay: "M",
      fiveHourReported: true,
      fiveHour: win(7),
      sevenDay: win(10),
    },
    fable: {
      windowStart: new Date().toISOString(), fableTokens: 5, fableCostUSD: 2, costShare: 0.5,
      tokenShare: 0.5, estimate: null, calibration: null,
    },
  } as unknown as Limits;

  test("draws its real cards, names the account and offers no calibration", () => {
    const work = client.renderLimits(l, null, "claude-work") as HTMLElement;
    expect(work.querySelector("h2")!.textContent).toBe("Usage limits · Claude work");
    expect(work.textContent).toContain("10%");
    expect(work.querySelectorAll(".limit-card-na")).toHaveLength(0);
    expect(work.querySelector(".cal-wrap, .cal-link")).toBeNull();
    // The same payload on the personal view has the control, so the null above
    // is the view's doing and not a selector that matches nothing.
    const personal = client.renderLimits(l, null, "claude") as HTMLElement;
    expect(personal.querySelector("h2")!.textContent).toBe("Usage limits");
    expect(personal.querySelector(".cal-wrap, .cal-link")).not.toBeNull();
  });

  test("with no snapshot it says where the work one comes from", () => {
    const text = (p: "claude" | "claude-work") =>
      (client.renderLimits({ ...l, snapshot: null } as Limits, null, p) as HTMLElement).textContent!;
    expect(text("claude-work")).toContain("work profile");
    expect(text("claude")).not.toContain("work profile");
  });

  test("the 5-hour curve is asked for under the card's own subscription", () => {
    expect(panel.fiveHourSeriesUrl(null, "claude-work")).toContain("provider=claude-work");
    expect(panel.fiveHourSeriesUrl(l, "claude-work")).toContain("provider=claude-work");
    expect(panel.fiveHourSeriesUrl(l)).toEndWith("provider=claude");
  });
});

// --- the opencode monthly budget card ----------------------------------------
//
// Driven through the REAL `renderLimits` for the reason the Codex describe
// above gives: the card is WIRING — a payload field, a slot in the placeholder
// grid, the strip's default-open and the panel's `data-provider` stamp — and a
// test that called `limitCard` directly would leave every one of those
// deletable with the suite green.
describe("the provider switch's other side draws a budget gauge", () => {
  let client: typeof import("../src/webclient");
  // The panel that places the card is `renderLimits`, imported dynamically for
  // the same reason every other describe in this file does: happy-dom is
  // registered here.
  beforeAll(async () => {
    client = await import("../src/webclient");
  });

  const labels = (panel: HTMLElement) =>
    [...panel.querySelectorAll<HTMLElement>(".limit-label")].map((n) => n.textContent);

  // A payload from a server older than the field carries no key at all, which
  // must read as "no budget" and not throw on the way to the placeholder branch.
  test("a payload without the field reads as no budget", () => {
    const l = { codex: null, snapshot: null, fable: {} } as unknown as Limits;
    const panel = client.renderLimits(l, null, "opencode") as HTMLElement;
    expect(labels(panel)[0]).toBe("5-hour session");
  });

});
