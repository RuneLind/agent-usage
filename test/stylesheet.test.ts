import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { INDEX_HTML } from "../src/server";

/**
 * THE STYLESHEET HAS NO COMPILER. It is a 4,747-line template literal inside a
 * 4,773-line file (`wc -l src/styles.ts`, 2026-09-06), since
 * 2026-08-09 in `src/styles.ts`: `tsc` sees a string and the full suite never
 * renders it, so a malformed rule ships green. That is not hypothetical — the
 * repo's CLAUDE.md records a stylesheet break on 2026-07-31 that `tsc` and 1115
 * tests could not see, and the phone-layout block below was written twice
 * because an orphaned comment tail silently deleted an entire rule while the
 * suite stayed green.
 *
 * IT STILL READS THE SHEET OUT OF `INDEX_HTML`, NOT OUT OF `styles.ts`, AND
 * THAT IS DELIBERATE — it was not repointed when the sheet moved. The division
 * of labour with test/styles.test.ts is:
 *   - test/styles.test.ts imports the MODULE. It guards the sheet's own
 *     structure (braces, flatness, indentation-vs-brace-depth, selector
 *     survival through Bun's CSS parser) and needs nothing but the string.
 *   - this file, and test/server.test.ts, read the sheet AS SERVED. They are
 *     the only coverage of the INTERPOLATION — that
 *     `<style>${stylesheet}</style>` still puts the whole sheet on the page,
 *     with both tags, and that the rules the page depends on survive the trip
 *     through `server.ts`.
 * Repointing either of them at `styles.ts` would delete that coverage, so the
 * `INDEX_HTML` import above stays.
 *
 * These are structural guards, deliberately cheap and deliberately not a
 * substitute for loading the page. They check the two things that have actually
 * gone wrong here: comment delimiters that do not balance (which swallows
 * whatever rule follows), and braces that do not balance (which swallows the
 * rest of the sheet).
 *
 * WHAT THEY DO NOT CATCH, established by mutating the sheet and re-running:
 * a dropped semicolon (which kills the two declarations either side of it) and
 * a misspelled property (`flex-warp`) both pass all of these. CSS ignores a bad
 * declaration silently and so, necessarily, does any guard that is not a full
 * parser plus a renderer. Loading the page is what covers those.
 */
const STYLE = (() => {
  const open = INDEX_HTML.indexOf("<style>");
  const close = INDEX_HTML.indexOf("</style>", open);
  if (open < 0 || close < 0) throw new Error("no <style> block in INDEX_HTML");
  return INDEX_HTML.slice(open + "<style>".length, close);
})();

/** The sheet with comments stripped the way a CSS parser strips them. */
const RULES = STYLE.replace(/\/\*[\s\S]*?\*\//g, "");

function lineOf(index: number): number {
  return STYLE.slice(0, index).split("\n").length;
}

describe("the dashboard stylesheet", () => {
  test("comment delimiters balance, so no rule is swallowed", () => {
    // Walked rather than counted: `/*` inside an open comment is not a nested
    // open, and a stray `*/` outside one is the exact failure this guards.
    let i = 0;
    let open = -1;
    const strays: number[] = [];
    while (i < STYLE.length - 1) {
      const two = STYLE.slice(i, i + 2);
      if (open < 0 && two === "/*") {
        open = i;
        i += 2;
        continue;
      }
      if (open < 0 && two === "*/") strays.push(i);
      if (open >= 0 && two === "*/") {
        open = -1;
        i += 2;
        continue;
      }
      i++;
    }
    expect(strays.map(lineOf)).toEqual([]);
    expect(open >= 0 ? `unclosed comment opened at line ${lineOf(open)}` : "balanced").toBe(
      "balanced",
    );
  });

  test("braces balance, so no block runs past its end", () => {
    let depth = 0;
    let firstNegative = -1;
    for (let i = 0; i < RULES.length; i++) {
      if (RULES[i] === "{") depth++;
      else if (RULES[i] === "}") {
        depth--;
        if (depth < 0 && firstNegative < 0) firstNegative = i;
      }
    }
    expect(firstNegative < 0 ? "no unmatched close" : `unmatched } near ${firstNegative}`).toBe(
      "no unmatched close",
    );
    expect(depth).toBe(0);
  });

});

describe("the phone layout (portrait, <= 560px)", () => {
  /** Every `@media (max-width: 560px)` block body, in source order. */
  const phoneBlocks = (() => {
    const out: string[] = [];
    const marker = "@media (max-width: 560px)";
    let from = 0;
    for (;;) {
      const at = RULES.indexOf(marker, from);
      if (at < 0) break;
      let i = RULES.indexOf("{", at);
      let depth = 0;
      const start = i;
      for (; i < RULES.length; i++) {
        if (RULES[i] === "{") depth++;
        else if (RULES[i] === "}" && --depth === 0) break;
      }
      out.push(RULES.slice(start + 1, i));
      from = i;
    }
    return out;
  })();

  test("560px is the one phone breakpoint, not a drifting family of them", () => {
    // Six blocks share it today (.sheet-stats, .limits-panel, .sp-palette, the
    // Pipeline page's census grid, the Plans page's facet chips, and the layout
    // above). A seventh written at 600 or 480 would put two phone layouts in
    // play at widths between them, which is the kind of thing only a real
    // device catches — so the count is allowed to grow at THIS width and the
    // width list is not.
    //
    // THE OTHER FOUR ARE NOT PHONE WIDTHS and each is one rule's own
    // measurement: 1100 is where the layout's rows stack, 820 is where a session
    // row's metrics drop under its title, and 900 is where the header's window
    // bar starts to wrap (the provider switch is 144px and takes the bar past
    // the viewport below 901, and 990 is the same bar with a third view in the
    // switch — see the rule's own comment). The list is what
    // stops a fourth phone breakpoint appearing beside 560; a width added here
    // has to come with a measurement in the sheet, which is the whole check.
    const widths = [...RULES.matchAll(/@media\s*\(max-width:\s*(\d+)px\)/g)].map((m) => m[1]);
    expect([...new Set(widths)].sort()).toEqual(["1100", "560", "820", "900", "990"]);
    expect(phoneBlocks.length).toBe(6);
  });

  test("the JS half of the breakpoint is the sheet's own query, character for character", () => {
    // `PHONE_MEDIA` in src/webshared.ts is what `renderLimits`, both
    // `renderLivePanel` call sites and the twisty's tap-time default all ask
    // `matchMedia`. Its comment has always CLAIMED to be "the JS half" of the
    // rule the test above enforces, and until this fix round nothing tied the
    // two together: retuning the sheet to 600px would have left the script
    // folding fan-outs at 560 and the CSS laying them out at 600, with a 40px
    // band where the panel is drawn one way and behaves the other. That band is
    // exactly the sort of thing only a real device finds.
    //
    // THE SOURCE IS READ AS TEXT, not imported. `webshared.ts` is a browser
    // module; importing it into a test that has no DOM registered is a cost
    // this guard does not need to pay, and the failure it is written against is
    // a LITERAL drifting from a literal.
    const src = readFileSync(new URL("../src/webshared.ts", import.meta.url), "utf8");
    const decl = /const PHONE_MEDIA = "([^"]+)"/.exec(src);
    expect(decl).not.toBeNull();
    const query = decl![1]!;
    // The same shape the block-finder at the top of this describe uses, so the
    // two cannot agree with each other while disagreeing with the sheet.
    expect(RULES).toContain(`@media ${query}`);
    // ONE ASSERTION, ON PURPOSE (fix round). This used to end with a second one —
    // that `query`'s width is in the set of `max-width` widths the sheet
    // declares — under the claim that it stopped the guard being satisfied by
    // adding a SECOND phone query. It could not: the `toContain` above already
    // puts that exact query in the sheet, and the width regex below it matches
    // the very string `toContain` just found, so the set membership was true
    // whenever the line before it passed. THE TEST THAT ACTUALLY CARRIES THE
    // ONE-BREAKPOINT RULE is "560px is the one phone breakpoint, not a drifting
    // family of them" above, which pins the whole width list by equality — a
    // second phone query at 600px fails there, and only there.
  });
});

describe("the plan pill inks clear the text contrast floor in BOTH themes", () => {
  // WHY THIS IS A TEST AND NOT A COMMENT. The sheet's contrast claims have been
  // measured by hand and written down beside the value, and a hand measurement
  // is checked exactly once — the review that produced this suite found the read
  // pill's own comment asserting it cleared 4.5 while it measured 4.4999 on
  // --panel2, which is the number that rounds to "4.5" in any report that prints
  // two digits. Four inks were under the floor in the light theme; the tokens
  // that fixed them are new, so this walks the served sheet and recomputes.
  //
  // ONLY THE FOUR PILL INKS, and only against --panel2, which is the surface
  // `.pl-pill` paints itself. Generalising to every token/surface pair would
  // score pairs the sheet never puts together.
  const token = (name: string, theme: "dark" | "light"): string => {
    // The light theme redefines its tokens inside the prefers-color-scheme
    // block, so "last definition wins" is the dark value for `dark` and the
    // light one for `light`.
    const all = [...STYLE.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "gi"))].map(
      (m) => m[1]!.toLowerCase(),
    );
    if (all.length < 2) throw new Error(`--${name} is not defined in both themes`);
    return theme === "dark" ? all[0]! : all.at(-1)!;
  };
  const luminance = (hex: string): number => {
    const chan = (i: number): number => {
      const s = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * chan(0) + 0.7152 * chan(1) + 0.0722 * chan(2);
  };
  const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  test("the formula agrees with a known pair before it is trusted on the sheet", () => {
    // Black on white is 21:1 exactly, and a mid grey on white is 4.6:1 — without
    // this leg a broken luminance function passes everything below.
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 6);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });

  test("every ink `.pl-pill` uses is at least 4.5:1 on --panel2", () => {
    // COLLECTED, NOT ASSERTED ONE BY ONE, and compared BEFORE any rounding —
    // this assertion was itself written wrong first: `toFixed(3)` on both sides
    // printed 4.4999 as "4.500" and passed the exact value that started this,
    // which is the same rounding that put the wrong claim in the sheet.
    const inks = ["muted-pill", "accent2-pill", "warn-pill", "plan-plan-pill", "accent-pill", "danger"];
    const under: string[] = [];
    for (const theme of ["dark", "light"] as const) {
      const bg = token("panel2", theme);
      for (const ink of inks) {
        const ratio = contrast(token(ink, theme), bg);
        if (ratio < 4.5) under.push(`${theme} --${ink} on --panel2 is ${ratio.toFixed(4)}:1`);
      }
    }
    expect(under).toEqual([]);
  });

  /** `color-mix(in srgb, a <pa>%, b)` — the one function the sheet's inks use. */
  const mix = (a: string, b: string, pa: number): string => {
    const chan = (hex: string, i: number): number => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    return (
      "#" +
      [0, 1, 2]
        .map((i) => Math.round(chan(a, i) * pa + chan(b, i) * (1 - pa)).toString(16).padStart(2, "0"))
        .join("")
    );
  };

  test("the plans page's FACET CHIP clears the floor pressed and unpressed", () => {
    // The chips are the one new ink the plans page adds, and they are not a
    // token — `.pl-chip` states `color-mix(in srgb, var(--muted) 85%, var(--fg))`
    // inline, which the token walk above cannot see. That mix is not decoration:
    // plain --muted measures exactly 4.500:1 on --panel2 in light, which is the
    // floor itself and not a margin, so the chip label would have been the one
    // piece of text on the bar sitting on the line. Recomputed here rather than
    // asserted from a comment, for the reason this whole describe exists.
    //
    // BOTH STATES, because they are two different pairs: unpressed is the mix on
    // --panel2, pressed is --fg on the filled --border. A guard that only knew
    // the resting state would miss a pressed chip going unreadable, which is the
    // state the reader is looking AT when they are using the control.
    const declared = /\.pl-chip \{[^}]*color: color-mix\(in srgb, var\(--muted\) (\d+)%, var\(--fg\)\)/s.exec(
      STYLE,
    );
    expect(declared).not.toBeNull();
    const share = Number(declared![1]) / 100;
    // THE PRESSED PAIR IS PARSED TOO, and that is the fix round's correction:
    // this leg used to hard-code `--fg on --border` from the comment beside the
    // rule, so changing what `.pl-chip.pl-on` actually paints — either half of
    // it — left the guard passing on a colour it had never seen. Both halves
    // now come out of the rule's own declarations, like the resting one.
    const on = /\.pl-chip\.pl-on \{([^}]*)\}/s.exec(STYLE);
    expect(on).not.toBeNull();
    const decl = (body: string, prop: string): string => {
      const m = new RegExp(`(?:^|;)\\s*${prop}:\\s*var\\(--([a-z0-9-]+)\\)`, "i").exec(body);
      if (!m) throw new Error(`.pl-chip.pl-on declares no var() ${prop}`);
      return m[1]!;
    };
    const onInk = decl(on![1]!, "color");
    const onBg = decl(on![1]!, "background");
    const under: string[] = [];
    for (const theme of ["dark", "light"] as const) {
      const rest = contrast(mix(token("muted", theme), token("fg", theme), share), token("panel2", theme));
      const pressed = contrast(token(onInk, theme), token(onBg, theme));
      if (rest < 4.5) under.push(`${theme} chip label is ${rest.toFixed(4)}:1 on --panel2`);
      if (pressed < 4.5) under.push(`${theme} pressed chip is ${pressed.toFixed(4)}:1 on --${onBg}`);
    }
    expect(under).toEqual([]);
    // ...and the mix is really doing the work: --muted alone does NOT clear the
    // floor in light. Without this leg the test passes with the mix deleted.
    expect(contrast(token("muted", "light"), token("panel2", "light"))).toBeLessThan(4.5);
  });

});

