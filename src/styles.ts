// The dashboard stylesheet, lifted verbatim out of `server.ts`'s INDEX_HTML
// template literal on 2026-08-09. The FILE is 4,773 lines (`wc -l
// src/styles.ts`, 2026-09-06); the template LITERAL is 4,747 of them, source
// lines 26-4772 — the other 26 are this 24-line header plus the lines opening
// and closing the literal. Two numbers, because one was being quoted for both.
// `server.ts` was 3,776 lines before the move and under 1,000 immediately
// after, so three quarters of that module was CSS. It is static: no `${}`, no
// CSS nesting, one flat list of rules.
//
// THE SHEET STILL HAS NO COMPILER. `tsc` sees a string here exactly as it saw
// one before the move; what changed is that the string now has a file of its
// own, which `test/styles.test.ts` runs through Bun's CSS parser and walks
// structurally. That guard catches the failures the type-checker cannot see —
// a brace that is missing (the build fails, or at EOF only the count notices)
// and, harder, a brace that is merely in the WRONG PLACE, which balances and
// silently re-scopes the rules it now encloses.
//
// KEEP THE INDENTATION AT TWO SPACES PER LEVEL. It is load-bearing: every other
// check reads the braces, so the indentation is the only record of where a rule
// was MEANT to sit, and it is what fails when a `}` moves.
//
// `test/stylesheet.test.ts` keeps the older content guards, which still read the
// sheet back out of INDEX_HTML — deliberately, since they and
// `test/server.test.ts` are the only cover on the interpolation.
export const stylesheet = `
  :root {
    color-scheme: dark light;
    --bg: #0e1116; --panel: #171b22; --panel2: #1e242d; --border: #2a323d;
    --fg: #e6edf3; --muted: #8b949e; --accent: #4c9aff; --accent2: #7ee787;
    --warn: #f0a35e; --danger: #f85149;
    --warn-bg: #3a2a12; --warn-fg: #ffcf99;
    /* STEP-KIND palette (the agent sheet's ribbon and step rows). Deliberately
       NOT the model palette the timeline draws bars with: this one answers "what
       kind of work", and one page where the same hue means "opus" in one chart
       and "bash" in another is worse than either chart being wrong alone.
       Ported from the campaign's prototype, deleted once the sheet landed.

       CONTRAST IS PART OF THE PALETTE, not a review note on it: a tick's colour
       is the only encoding of "what kind of work" it carries, so a swatch a
       reader cannot separate from the strip behind it is a chart with a missing
       category. Measured against --panel on 2026-08-04 (dark #171b22, light
       #f6f8fa): say 6.06/4.88, bash 6.85/4.74, read 9.75/4.63, edit 11.24/4.77,
       err 5.15/5.03 — and --k-other, the one exception in BOTH themes at 3.80
       dark and 2.85 light, which is the only value that moved. Light takes the
       theme's own --muted (#656d76, 4.93); dark is lifted to #7d868f (4.67),
       short of its --muted so "other" still reads as the quietest kind. */
    --k-say: #4c9aff; --k-bash: #bc8cff; --k-read: #56d4dd;
    --k-edit: #7ee787; --k-other: #7d868f; --k-err: #f85149;
    /* THE PLAN TIMELINE's four inks (#/plans). Named for this page's meanings
       rather than reused from the step palette above — the note there is that
       one hue may not mean two things on one page, and the way to keep that
       true is a name per meaning. The VALUES are three the sheet already
       carries (--accent, --k-bash, --accent2) in both themes, so the contrast
       they were measured at is the contrast here; only the names are new. A
       plan's legs share a hue and differ in weight, because they are one body
       of work — the handover rule and the merge tick carry the other two. */
    --plan-build: #4c9aff; --plan-plan: #bc8cff;
    --plan-hand: #bc8cff; --plan-tick: #7ee787;
    /* Inks the plan page needed that no other surface has a name for, all
       measured with the WCAG formula against the surface each one is actually
       painted on (2026-08-15).

       --status-proposed is the backlog's dot. It clears the 3:1 a non-text mark
       owes its background — 8.13 dark / 3.16 light against --panel — but THAT
       WAS NEVER THE QUESTION THIS COLOUR HAS TO ANSWER: the dot's job is to
       separate "not started yet" from "will not be", so the comparison that
       decides it is proposed against SUPERSEDED, and those two greys measure
       1.45 dark / 1.56 light against each other. Nothing legible.
       THE GREYS CANNOT FIX IT, which is why the fix is a shape (see
       .pl-status-superseded). Widening the pair means moving one of them, and
       in the light theme both directions are shut: lighter drops proposed under
       the 3:1 floor it is already within 0.16 of, and darker walks it into
       --muted. Going the other way — a darker superseded, which light has room
       for — buys 2.5:1 by making "will not happen" the LOUDEST dot on the row,
       since dark ink is what loud means on a light panel. So the second channel
       is fill-vs-ring, which costs no contrast and reads the same in both
       themes, and these two greys are left as the quiet pair they should be.

       --accent-pill is --accent as INK ON --panel2, the one place this sheet
       puts the accent in small text on its second surface: 5.48 dark / 5.12
       light, where plain --accent measured 4.45 light and missed the 4.5 floor
       the rest of the sheet is held to. Dark needs no change and says so by
       repeating the value.

       ...AND FOUR MORE OF EXACTLY THAT, because --accent was not the only token
       that misses the floor once it is 11px text on --panel2. Measured on
       --panel2 before this block existed: --muted 4.4999, --accent2 4.36,
       --warn 4.17, --plan-plan 4.33 — all light, all under 4.5, and 4.4999 is
       the one that says how this is missed (it rounds to "4.5" in any report
       that prints two digits). Dark passes on all four (5.07 / 10.16 / 7.51 /
       6.19) and repeats its value, as --accent-pill does.
       THEY ARE SEPARATE TOKENS RATHER THAN A NUDGE TO THE FOUR BASE ONES
       because each base token is spoken for: --plan-plan is documented as being
       the same value as --k-bash, light --k-other as being the same value as
       --muted, and both are identities a 2% darkening would quietly break. The
       light values below are the smallest darkening of each hue that clears the
       floor — 4.57 / 4.53 / 4.54 / 4.54 — so the pills keep their colours and
       gain the contrast. */
    --status-proposed: #a9b3bf; --accent-pill: #4c9aff;
    --muted-pill: #8b949e; --accent2-pill: #7ee787;
    --warn-pill: #f0a35e; --plan-plan-pill: #bc8cff;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff; --panel: #f6f8fa; --panel2: #eaeef2; --border: #d0d7de;
      --fg: #1f2328; --muted: #656d76; --accent: #0969da; --accent2: #1a7f37;
      --warn: #9a6700; --danger: #cf222e;
      --warn-bg: #fff8c5; --warn-fg: #7d4e00;
      --k-say: #0969da; --k-bash: #8250df; --k-read: #1b7c83;
      --k-edit: #1a7f37; --k-other: #656d76; --k-err: #cf222e;
      --plan-build: #0969da; --plan-plan: #8250df;
      --plan-hand: #8250df; --plan-tick: #1a7f37;
      --status-proposed: #848d97; --accent-pill: #0860c8;
      --muted-pill: #646c75; --accent2-pill: #197c36;
      --warn-pill: #926200; --plan-plan-pill: #7e4ed8;
    }
  }
  * { box-sizing: border-box; }
  /* Reserve the scrollbar's column whether or not one is showing. The drill-down
     sheet locks the page with overflow:hidden on the body while it is up, which
     takes the vertical scrollbar away — on a classic-scrollbar platform (any
     mouse on macOS, and Windows/Linux always) that hands ~15px back to the
     layout, so the whole page behind the scrim jumps sideways on every open and
     back on every close. "stable" costs the same gutter at all times and nothing
     moves. Overlay-scrollbar setups (a trackpad Mac) never had the shift and are
     unaffected: their scrollbar takes no layout space to reserve. */
  html { scrollbar-gutter: stable; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  a { color: var(--accent); text-decoration: none; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px 24px; flex-wrap: wrap; padding: 12px 24px;
    border-bottom: 1px solid var(--border); background: var(--panel);
  }
  h1 { font-size: 16px; margin: 0; font-weight: 650; }
  .sub { color: var(--muted); font-size: 12px; }
  /* Groups the totals and refresh dot as one unit against the header's right
     edge, with the window toggle as its own child in between title and totals
     — header's space-between then puts the toggle at the midpoint and this
     group flush against the true right edge. */
  .header-right { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
  .hstats { display: flex; gap: 28px; font-variant-numeric: tabular-nums; }
  .hstat .label { color: var(--muted); font-size: 10px; text-transform: uppercase;
    letter-spacing: .06em; }
  .hstat .val { font-size: 16px; font-weight: 650; }
  .hstat.dim .val { color: var(--muted); }
  main { padding: 16px 24px 48px; }
  .cards { display: flex; flex-wrap: wrap; gap: 12px; margin: 16px 0 8px; }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 12px 16px; min-width: 150px; flex: 1;
  }
  .card .label { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; }
  .card .big { font-size: 22px; font-weight: 650; margin-top: 4px; }
  .card .small { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .warn {
    background: var(--warn-bg); border: 1px solid var(--warn); color: var(--warn-fg);
    border-radius: 8px; padding: 10px 14px; margin: 12px 0; font-size: 13px;
  }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; cursor: pointer; user-select: none; white-space: nowrap; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  th .arrow { opacity: .5; font-size: 9px; }
  tbody tr { cursor: pointer; }
  tbody tr:hover { background: var(--panel2); }
  .muted { color: var(--muted); }
  .pill { display: inline-block; background: var(--panel2); border: 1px solid var(--border);
    border-radius: 999px; padding: 1px 8px; font-size: 11px; color: var(--muted); }
  .back { display: inline-block; margin-bottom: 8px; cursor: pointer; }
  .panel { background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 16px; margin: 16px 0; }
  /* The stats-fold summary is a panel heading that happens not to live inside a
     .panel (see details.stats-fold below), so it rides along here rather than
     re-typing the same five declarations. */
  .panel h2, details.stats-fold > summary h2 { font-size: 13px; margin: 0 0 12px;
    color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  /* Full-screen toggle for the four window-driven panels (by-model chart,
     Recent usage, Delegation, Agents working at once) — see addExpandToggle()
     in webclient.ts. The
     button lives in each panel's flex head (space-between already pushes it
     to the right); expanding just repositions the panel itself over a
     backdrop, no separate modal markup. */
  .expand-btn { background: var(--panel2); border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 3px 8px; font-size: 11px;
    cursor: pointer; white-space: nowrap; }
  /* :hover lives in the shared small-button rule further down (with .show-more
     and .copy-btn) — all three lit the same two properties. */
  .panel-expanded { position: fixed; inset: 16px; z-index: 100; overflow: auto;
    box-shadow: 0 20px 60px rgba(0, 0, 0, .5); }
  .panel-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, .5); z-index: 99; }
  /* Collapsible sections with a hand-drawn twisty (the native marker can't be
     styled consistently): the calibration-history panels (a <details> reusing
     .panel) and the session page's Session stats fold, which wears the same
     twisty and heading but no panel box. Shared here; what stats-fold does
     DIFFERENTLY is the short block further down. */
  details.panel > summary,
  details.stats-fold > summary { cursor: pointer; display: flex; align-items: baseline;
    gap: 10px; list-style: none; }
  details.panel > summary::-webkit-details-marker,
  details.stats-fold > summary::-webkit-details-marker { display: none; }
  details.panel > summary::before,
  details.stats-fold > summary::before { content: "▸"; color: var(--muted);
    font-size: 13px; line-height: 1; }
  details.panel[open] > summary::before,
  details.stats-fold[open] > summary::before { content: "▾"; }
  details.panel > summary h2,
  details.stats-fold > summary h2 { margin: 0; }
  details.panel > summary .muted,
  details.stats-fold > summary .muted { font-size: 12px; }
  details.panel[open] > summary { margin-bottom: 12px; }
  details.panel > summary:hover h2,
  details.stats-fold > summary:hover h2 { color: var(--fg); }
  /* Session stats: the reference panels at the foot of the session page (model
     split, hourly cost, tools, agent/skill/MCP usage) folded behind one heading.
     The reasoning lives with the code that builds it — see the block comment
     above the Session stats fold in renderSessionDetail (src/webclient.ts).
     Layout-wise all that means here: no panel box of its own (its children are
     already .panel boxes) and no horizontal padding, so a chart inside the fold
     is laid out at exactly the width it would have had unfolded (chartWidth). */
  details.stats-fold { margin: 16px 0; }
  /* A rule line and some air stand in for the box it does not draw. */
  details.stats-fold > summary { padding: 10px 0; border-top: 1px solid var(--border); }
  /* The first panel already carries .panel's 16px top margin; halve the gap so
     the heading reads as attached to what it opened. Matched by POSITION, not by
     element type — the panel right after the summary is the one that means. */
  details.stats-fold > summary + .panel { margin-top: 8px; }
  /* Session Prompts panel: one collapsible row per typed prompt. Deliberately
     NOT details.panel — that class paints full panel chrome (background,
     border, padding, margin), which would nest a panel box per prompt inside
     the Prompts panel. This is a bare divider row inside the existing panel. */
  details.prompt-row { border-top: 1px solid var(--border); padding: 7px 0; }
  details.prompt-row:first-of-type { border-top: none; padding-top: 0; }
  details.prompt-row > summary { cursor: pointer; display: flex; align-items: baseline;
    gap: 8px; list-style: none; }
  details.prompt-row > summary::-webkit-details-marker { display: none; }
  details.prompt-row > summary::before { content: "▸"; color: var(--muted);
    font-size: 11px; line-height: 1.4; }
  details.prompt-row[open] > summary::before { content: "▾"; }
  details.prompt-row > summary:hover .prompt-preview { color: var(--accent); }
  .prompt-time { color: var(--muted); font-size: 11px; white-space: nowrap;
    font-variant-numeric: tabular-nums; flex-shrink: 0; }
  /* min-width:0 is what makes the ellipsis work at all: a flex item's default
     min-width:auto refuses to shrink below its content, so a nowrap preview
     would overflow the panel and give the whole page a horizontal scrollbar
     instead of being cut with "…". */
  .prompt-preview { color: var(--fg); flex: 1; min-width: 0; overflow: hidden;
    white-space: nowrap; text-overflow: ellipsis; }
  /* The one place the raw prompt shows in full: newlines preserved, mono, and
     scrollable so a 100k-char paste can't own the page. */
  .prompt-body { white-space: pre-wrap; overflow-wrap: anywhere;
    font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--panel2); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 12px; margin: 6px 0 0 18px; max-height: 60vh; overflow: auto; }
  .prompt-cut { font-size: 11px; margin: 4px 0 0 18px; }
  /* The handoff panel. Its head is the shared .panel-head, whose space-between
     puts the copy button opposite the h2 — and which zeroes the 12px .panel h2
     bottom margin, so the subtitle hugs the heading (wanted: they are a pair)
     and the 12px before the body is made up by these two rules instead. The
     body is a .prompt-body that drops the row indent — there is no twisty to
     line up under here, the same adjustment .agent-block makes. */
  .handoff-sub { margin-bottom: 2px; }
  .handoff-runs { margin-bottom: 2px; }
  /* Global --accent ink: on --panel it clears the floor in both themes
     (6.06 dark / 4.88 light), unlike a.pl-session's --panel2. */
  .handoff-run:hover { text-decoration: underline; }
  .handoff-body { margin: 10px 0 0; }
  /* The model's reply. Same box as .prompt-body so long answers stay
     scrollable, plus an accent bar down the left so the eye can tell at a
     glance which half of the row is the question and which is the answer. */
  .prompt-reply-label { font-size: 10px; letter-spacing: .08em;
    text-transform: uppercase; margin: 8px 0 0 18px; }
  .prompt-reply { border-left: 3px solid var(--accent); margin-top: 3px;
    max-height: 40vh; }
  /* Right-aligned per-prompt cost chip. flex-shrink:0 keeps it whole — the
     .prompt-preview next to it is the flex item that gives way (min-width:0). */
  .prompt-cost { color: var(--fg); font-size: 11px; white-space: nowrap;
    font-variant-numeric: tabular-nums; flex-shrink: 0; margin-left: auto; }
  /* The main/agents breakdown, shown only when the row is expanded. Indented to
     the .prompt-body column so it reads as part of the opened row. */
  .prompt-cost-split { font-size: 11px; margin: 4px 0 0 18px; }
  /* The pre-first-prompt row has no twisty and no <summary>, so it lays its own
     children out with the same flex rules the summary line uses. The rules
     above are all qualified by a details. prefix, so it inherits no row chrome
     and restates its own padding. */
  .prompt-row.prompt-pre { display: flex; align-items: baseline; gap: 8px;
    padding: 0 0 7px 0; }
  /* The :first-of-type rule above drops the divider on the first details
     sibling, and :first-of-type counts types separately — so it still fires
     when this row precedes it. Put the divider back, or the rows run together. */
  .prompt-pre + details.prompt-row { border-top: 1px solid var(--border);
    padding-top: 7px; }
  /* .muted is declared far above, so a bare class="prompt-cost muted" loses the
     specificity tie to .prompt-cost's own color. Restate both secondary cases
     AFTER the base rules: the "—" placeholder chip, and the synthetic
     before-first-prompt row's preview text. */
  .prompt-cost.muted { color: var(--muted); }
  .prompt-pre .prompt-preview { color: var(--muted); }
  /* Session H1. A SHORT headline now — Claude Code's own ai-title, or the first
     line of the opening prompt — with the prompt itself demoted to the card
     below, so it no longer needs the three-line clamp and click-to-expand the
     full-first-prompt H1 had. overflow-wrap because an ai-title is short but a
     prompt's first line can be one unbroken path or URL. */
  h1.session-headline { font-size: 20px; line-height: 1.3; margin: 4px 0 0;
    letter-spacing: -.01em; overflow-wrap: anywhere; }
  /* "from first prompt": which of the two the headline is. Baseline-aligned
     rather than inline so a wrapped headline doesn't drag it out of line. */
  h1.session-headline .pill { margin-left: 8px; vertical-align: middle;
    font-weight: 400; letter-spacing: 0; }
  /* The opening prompt, demoted out of the H1 into its own bordered card: three
     mono lines by default, the whole thing on Show all. Same read as a Prompts
     row — which is exactly why the panel below leaves its first row COLLAPSED
     while this card is on screen (see renderPromptsPanel). */
  .opening { background: var(--panel); border: 1px solid var(--border);
    border-radius: 10px; padding: 10px 14px; margin: 12px 0 0; }
  .opening-head { display: flex; align-items: baseline; justify-content: space-between;
    gap: 10px; margin-bottom: 6px; }
  .opening-label { color: var(--muted); font-size: 10px; letter-spacing: .07em;
    text-transform: uppercase; }
  .opening-body { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--fg);
    font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .opening-body.clamped { display: -webkit-box; -webkit-box-orient: vertical;
    -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  /* Unclamped, a 100k-char paste would own the page — scroll it inside the card,
     the same bound .prompt-body uses. */
  .opening-body:not(.clamped) { max-height: 60vh; overflow: auto; }
  .opening-foot { margin-top: 6px; display: flex; gap: 10px; align-items: baseline; }
  /* Right edge of the card, opposite "Show all". auto REPLACES .copy-btn's own
     6px margin rather than adding to it, and once it has absorbed the free
     space the row's 10px gap is not what positions this button either. (0,2,0),
     so unlike its sibling above it would have won at any source position — the
     two new button rules reach the same place by different routes, which is
     what made the sibling's failure easy to miss.) */
  .opening-foot .copy-btn { margin-left: auto; }
  /* The chip sits in .opening-head's own flex row, where the .prompt-row rule's
     margin-left:auto is redundant — space-between already places it. */
  .opening-head .prompt-cost { margin-left: 0; }
  svg text { fill: var(--muted); font-size: 10px; }
  .bar { fill: var(--accent); }
  .bar:hover { fill: var(--accent2); }
  .gridline { stroke: var(--border); stroke-width: 1; }
  /* Session-waterfall (PR 4): gutter labels in the foreground color for
     readability, cost labels muted, the main-loop row bolder than subagents. */
  .tl-label { fill: var(--fg); }
  .tl-main { font-weight: 650; }
  .tl-cost { fill: var(--muted); }
  /* Drill-down v2 PR 4 — the gutter reads "gp · opus-5 · med": the abbreviated
     agent type is the row's identity and keeps the foreground ink above, and
     everything after it sits in one muted <tspan> so the eye can run down the
     column of types without the models competing for it. */
  .tl-dim { fill: var(--muted); }
  /* …but a hovered, in-window or selected row is lit WHOLE: the tspan's own fill
     would otherwise beat the parent's, leaving half a highlighted label muted.
     Two different mechanisms decide between the three, and NOT source order
     alone:
       - hover is (0,3,1) because :hover counts as a class, so it outranks the
         other two (0,2,1) rules however they are ordered. That is the behaviour
         we want — the row under the pointer answers the pointer, even when it is
         also the open row — and it is not something the ordering could achieve.
       - between the two equal ones, the later .tl-selected wins, so a bar that
         is both open and inside the selected prompt's window reads as OPEN. That
         is the same precedence rect.tl-selected.tl-in-prompt states below, where
         the rects need an explicit rule to say it. */
  text.tl-click:hover .tl-dim { fill: var(--accent); opacity: .75; }
  text.tl-in-prompt .tl-dim { fill: var(--accent); opacity: .6; }
  text.tl-selected .tl-dim { fill: var(--accent); opacity: .75; }
  /* The task snippet trailing each subagent's cost: dimmer than the cost, and
     never a pointer target — the bar and gutter label are the row's controls,
     and a third hit area with different hover behaviour reads as a bug. */
  .tl-task { fill: var(--muted); opacity: .72; pointer-events: none; }
  .tl-track { stroke: var(--border); stroke-width: 1; opacity: .4; }
  /* A subagent bar/label is a control: it opens that agent's prompt + report. */
  .tl-click { cursor: pointer; }
  rect.tl-click:hover { stroke: var(--fg); stroke-width: 1; }
  text.tl-click:hover { fill: var(--accent); }
  .tl-click:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The selected bar keeps a visible ring while its panel is open. */
  rect.tl-selected { stroke: var(--accent); stroke-width: 2; }
  text.tl-selected { fill: var(--accent); font-weight: 650; }
  /* Timeline ↔ prompts linking: the band is the clicked prompt's cost window,
     drawn under the bars (document order in the SVG), and the agent bars
     launched inside that window get a dimmer ring than the .tl-selected one —
     "in this prompt's window" must not be mistaken for "this is the open bar".
     Everything here tints the theme's own --accent (opacity on the SVG,
     color-mix on the HTML rows), so both themes work off one declaration. */
  .tl-band { fill: var(--accent); opacity: .1; pointer-events: none; }
  rect.tl-in-prompt { stroke: var(--accent); stroke-width: 1.5; stroke-opacity: .65; }
  text.tl-in-prompt { fill: var(--accent); }
  /* …and the ring of the OPEN bar still wins where a bar is both. */
  rect.tl-selected.tl-in-prompt { stroke-width: 2; stroke-opacity: 1; }
  /* The timeline's head line ("29 agents · all general-purpose · all medium
     effort") and its effort toggle, in the panel head's own flex row —
     .panel-head's space-between already pushes this pair to the right.
     The gap below the head has to be restored here: the .panel-head h2 rule
     further down zeroes the 12px .panel h2 bottom margin (equal specificity,
     later in this sheet), and the chart follows with no margin of its own. */
  .tl-head { margin-bottom: 12px; }
  .tl-head-right { display: flex; gap: 8px; align-items: baseline; }
  .tl-summary { color: var(--muted); font-size: 12px; }
  .tl-effort-toggle { background: none; border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 1px 6px; font: inherit;
    font-size: 11px; cursor: pointer; white-space: nowrap; }
  /* Legend under the chart, drawn ONLY when the session mixes agent types (a
     single-type session gets the statement once in the head instead). */
  .tl-legend { color: var(--muted); font-size: 11px; margin-top: 6px; }
  /* The prompt row's "band this window" toggle: a quiet glyph in the summary,
     lit while it owns the band. */
  .prompt-locate { background: none; border: none; color: var(--muted); padding: 0 2px;
    font: inherit; font-size: 11px; line-height: 1; cursor: pointer; flex-shrink: 0; }
  .prompt-locate:hover { color: var(--accent); }
  .prompt-locate[aria-pressed="true"] { color: var(--accent); }
  /* The row's copy button: a .copy-btn that keeps its box but hides the border
     until it is hovered or has just copied, so a 500-row panel is not 500
     outlined pills. flex-shrink:0 because the summary is a flex row whose only
     item allowed to give way is .prompt-preview (min-width:0).

     TWO CLASSES IN THE SELECTOR, and it is not decoration. .prompt-copy alone
     is (0,1,0) and so is the base .copy-btn rule — which sits ~630 lines
     LOWER in this flat sheet, so it wins on source order, and its border
     SHORTHAND re-sets the border-color this rule is trying to clear. Written
     the short way, every declaration here but flex-shrink was inert and the
     panel drew the exact 500 outlined pills the paragraph above says it does
     not. Nothing in the three stylesheet guards can see that: the braces
     balance, the sheet stays flat, the selector survives Bun's parser, and the
     rule count is right. It took loading the page.

     At (0,2,0) it now beats the base rule while still LOSING, correctly, to the
     two equal-specificity rules below it in source order — .copy-btn:hover and
     .copy-btn.copied — which is exactly the wanted behaviour: invisible border
     at rest, accent border on hover and after a copy. */
  .copy-btn.prompt-copy { border-color: transparent; padding: 1px 4px; flex-shrink: 0; }
  .prompt-row.prompt-located { background: color-mix(in srgb, var(--accent) 8%, transparent); }
  /* Bar → prompt: a one-shot flash on the owning row, so it is already marked
     when the user scrolls down to it (the page does NOT scroll for this — see
     applyAgent). Motion-free fallback: the row still gets the tint below. */
  .prompt-row.prompt-flash { animation: prompt-flash 1.2s ease-out 1; }
  @keyframes prompt-flash {
    from { background: color-mix(in srgb, var(--accent) 28%, transparent); }
    to { background: transparent; }
  }
  @media (prefers-reduced-motion: reduce) {
    .prompt-row.prompt-flash { animation: none;
      background: color-mix(in srgb, var(--accent) 12%, transparent); }
    /* The live panel's breathing dots used to be cancelled here too, and never
       were: the rules that start them sit LATER in this same sheet at equal
       specificity, so they won every time. The override now lives directly
       below them — see the end of the live-panel block. */
  }
  /* --- The subagent drill-down SHEET (src/agentsheet.ts) -------------------
     A full-screen overlay, not a panel under the chart: a 200-message agent's
     report has nothing to do with the waterfall's width, and the inline slot it
     replaced pushed the rest of the page down by hundreds of px on every click.
     Both halves are FIXED and mounted inside #app, so the page behind them does
     not move and a route change disposes them with everything else. */
  .agent-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .62);
    z-index: 200; }
  /* Three rows: head, ribbon, body. The ribbon's row is auto-sized and its slot is
     EMPTY for an agent with no steps, which collapses it to nothing — no border,
     no gap, nothing that reads as a chart that failed to draw. */
  .agent-sheet { position: fixed; inset: 2.2vh 2.2vw; z-index: 201;
    display: grid; grid-template-rows: auto auto minmax(0, 1fr);
    background: var(--bg); border: 1px solid var(--border); border-radius: 12px;
    overflow: hidden; box-shadow: 0 24px 70px rgba(0, 0, 0, .55); }
  /* The live region (agentsheet.ts sheetStatus). Absolutely positioned so it
     takes no grid row, and clipped rather than display:none — a hidden live
     region is not announced at all, which is the one thing it exists to do. */
  .sheet-status { position: absolute; width: 1px; height: 1px; overflow: hidden;
    clip-path: inset(50%); white-space: nowrap; }
  /* The dialog takes focus on open (tabindex="-1"); a focus ring around the
     whole viewport-sized box says nothing and looks like a rendering fault. */
  .agent-sheet:focus { outline: none; }
  .sheet-head { display: flex; align-items: flex-start; gap: 14px;
    padding: 12px 16px 10px; border-bottom: 1px solid var(--border);
    background: var(--panel); }
  .sheet-title { flex: 1; min-width: 0; }
  /* One visual row, TWO nodes: an <h2> holding the agent's identity (the dialog's
     heading and what aria-labelledby names) and, beside it, anything that must
     NOT be part of the dialog's accessible name — today the error pill, which
     arrives with the detail and would otherwise rename the dialog mid-read,
     duplicating what the live region has just announced. Both are flex children
     of the same wrapper, so nothing about the look moves.
     The h2's own margin, weight and size are restated because every CHILD sets
     its own size and an h2's 0.83em margins would push the stat strip down for
     nothing. */
  .sheet-title-row, .sheet-heading { display: flex; align-items: baseline; gap: 8px;
    flex-wrap: wrap; margin: 0; font-size: 13px; font-weight: 400; }
  .sheet-title-row .agent-type { font-size: 15px; }
  /* Facts the timeline span already carries, so a deep-linked sheet has them
     before its own fetch lands. Wraps rather than scrolls: a narrow window gets
     two rows of stats, not a clipped one. */
  .sheet-stats { display: flex; gap: 20px; flex-wrap: wrap; margin-top: 7px; }
  .sheet-stat .k { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .sheet-stat .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .sheet-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .sheet-btn { font: inherit; font-size: 11.5px; line-height: 1; padding: 6px 10px;
    border-radius: 6px; cursor: pointer; background: var(--panel2);
    border: 1px solid var(--border); color: var(--fg); }
  /* :hover folded into the shared small-button rule further down, with
     .show-more, .copy-btn and .expand-btn — this one lit border-color alone
     while every other small outline button on the page also lifts its text to
     --fg, so the sheet's buttons were the only ones that half-responded. */
  /* The selected layout. Same treatment as .tab.active — a filled --border chip
     in foreground ink — and NOT the accent fill it replaced: white-on-accent was
     the one hardcoded colour left in the sheet, and in the dark theme it
     measured 2.85:1 against #4c9aff, under the 4.5:1 floor for 11.5px text. */
  .sheet-btn.on { background: var(--border); border-color: var(--border);
    color: var(--fg); font-weight: 600; }
  /* Both layouts, for an agent whose feed could not be read (or one still
     loading): there is nothing to lay out either way. Rendered rather than
     hidden so the pair still reads as a choice that exists, and clearly dead so
     it is not a broken one.
     aria-disabled AND NOT disabled, because the reason is in the title and
     a disabled button is not focusable — so the one sentence explaining why
     the control is dead was reachable with a pointer and by no other means.
     agentsheet.ts's handler no-ops on the same attribute. The :disabled half
     stays: nothing sets it today, and a rule that only half-covers the state
     would be worse than either. */
  .sheet-btn:disabled, .sheet-btn[aria-disabled="true"] { opacity: .45; cursor: default; }
  .sheet-x { font-size: 15px; padding: 4px 9px; }
  /* Errors, as the one thing in this header a reader might act on. Not a stat:
     four errors among 198 tool calls is invisible as the fourth number in a
     strip of eight. The border is mixed toward --border so the pill does not
     read as a solid red block at 10.5px in either theme. */
  .pill-err { color: var(--danger);
    border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); }
  /* --- The step RIBBON (src/ribbon.ts does the geometry) -------------------
     One tick per step across the sheet's full width: the whole answer to "226
     steps and I can see no trace of them". Colour is work kind, height is
     duration (sqrt-scaled), and T re-spaces the same ticks by real time so the
     idle gaps show. */
  .ribbon-wrap { padding: 8px 16px 9px; border-bottom: 1px solid var(--border);
    background: var(--panel); }
  .ribbon-top { display: flex; align-items: center; gap: 10px; margin-bottom: 5px;
    font-size: 11px; color: var(--muted); flex-wrap: wrap; }
  .ribbon-legend { display: flex; gap: 12px; font-size: 10.5px; margin-left: auto; }
  .ribbon-legend i { display: inline-block; width: 8px; height: 8px;
    border-radius: 2px; margin-right: 4px; }
  /* Row 4 of the empty-state table, in the legend's place: a narration-only
     agent's ribbon can only ever be one colour, so six swatches would be six
     promises it cannot keep. */
  .ribbon-none { margin-left: auto; font-style: italic; }
  .ribbon { position: relative; height: 34px; display: flex; align-items: flex-end;
    gap: 1px; overflow: hidden; }
  /* Time mode positions every tick absolutely, so the flex row goes away. */
  .ribbon.ribbon-time { display: block; }
  /* max-width keeps a 12-step agent from rendering as a row of 100px slabs, and
     keeps ribbon LENGTH comparable between agents — a short agent's ribbon
     visibly stops short of a long one's instead of both filling the width.
     min-width is the floor the bucketing in ribbon.ts is computed against. */
  .tick { flex: 1 1 0; min-width: 2px; max-width: 12px; border-radius: 1px 1px 0 0;
    opacity: .82; cursor: pointer; }
  .ribbon.ribbon-time .tick { position: absolute; bottom: 0; }
  .tick:hover, .tick.sel { opacity: 1; outline: 1px solid var(--fg); }
  /* The step-kind palette, shared by the ticks, the legend swatches and the
     dots on the step rows — one class, so a tick and its row cannot disagree. */
  .k-say { background: var(--k-say); }
  .k-bash { background: var(--k-bash); }
  .k-read { background: var(--k-read); }
  .k-edit { background: var(--k-edit); }
  .k-other { background: var(--k-other); }
  .k-err { background: var(--k-err); }
  /* --- The STORY: chapters, folded runs, two rails (src/agentsheet.ts) -----
     Three columns inside the sheet's one BODY scroll container. The rails are
     STICKY, and they are also scrollers in their own right: sticky +
     align-self:start pins them while the feed travels, and a 78-chapter outline
     or a 40-file list is taller than the viewport, so each gets its own
     max-height + overflow-y rather than being clipped by the sticky box. Two
     bounded rail scrollers beside the body's, and no third: nothing INSIDE the
     feed scrolls VERTICALLY (the one exception is a fetched call's output,
     .step-expand .md-pre and .step-expand .md-tablewrap, which can be 100k
     characters on its own). A markdown table's wrapper scrolls HORIZONTALLY
     wherever it appears, which is a different axis and does not move the
     reader's place in the feed. */
  .agent-detail.story-layout { max-width: 1500px; }
  .story { display: grid; grid-template-columns: 190px minmax(0, 1fr) 270px;
    gap: 0 24px; }
  /* An agent whose only narration IS its report folds to zero chapters and gets
     no outline node at all — so the column it would have sat in must go too, or
     the feed starts 214px in from nothing. */
  .story.story-solo { grid-template-columns: minmax(0, 1fr) 270px; }
  .story-outline, .story-rail { position: sticky; top: 0; align-self: start;
    max-height: calc(100vh - 240px); overflow-y: auto; }
  .story-outline { border-right: 1px solid var(--border); padding-right: 8px; }
  .out-more { font-size: 11px; padding: 5px 8px; }
  .story-feed { min-width: 0; }
  .story-lbl { margin-top: 20px; }
  .out-item { display: block; width: 100%; text-align: left; padding: 4px 8px 4px 7px;
    font: inherit; font-size: 11.5px; line-height: 1.35; color: var(--muted);
    background: none; border: 0; border-left: 2px solid transparent; cursor: pointer; }
  .out-item:hover { color: var(--fg); background: var(--panel); }
  .out-item.on { color: var(--fg); background: var(--panel);
    border-left-color: var(--accent); }
  .out-item .n { font-variant-numeric: tabular-nums; margin-right: 6px; }
  /* scroll-margin, because the outline scrolls INTO the body's scrollport and
     a chapter landing flush against the top edge reads as clipped. */
  .chapter { margin-bottom: 20px; scroll-margin-top: 8px; }
  .chapter-say { border-left: 2px solid var(--k-say); padding-left: 12px; }
  /* The 15.3% of agents that call a tool before they say anything: the run below
     belongs to no narration, and an unlabelled run under the previous chapter's
     prose would read as if it did. */
  .chapter-lead { border-left: 2px solid var(--border); padding-left: 12px;
    font-size: 10.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .run { border: 1px solid var(--border); border-radius: 8px; background: var(--panel);
    margin-top: 9px; overflow: hidden; }
  .run-head { display: flex; align-items: center; gap: 9px; width: 100%;
    padding: 6px 10px; background: none; border: 0; color: var(--fg); font: inherit;
    font-size: 12px; text-align: left; cursor: pointer; }
  .run-head:hover { background: var(--panel2); }
  .run-head .chev { color: var(--muted); width: 9px; flex-shrink: 0; }
  .run-chip { flex: 1; min-width: 0; color: var(--muted); overflow-wrap: anywhere; }
  .run-errs { color: var(--danger); }
  /* Tool time, and it carries a title saying so: it sits inches from .run-t,
     which is a WALL-CLOCK offset, and nothing else on the row distinguishes
     them. A dotted underline is the affordance that there is something to hover. */
  .run-dur { text-decoration: underline dotted; text-underline-offset: 3px;
    text-decoration-color: var(--border); }
  .run-t { color: var(--muted); font-size: 11px; flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* The run's texture at a glance, in the ribbon's palette — so a folded run
     still shows whether it was eight reads or eight failures. Past 60 calls the
     marks BUCKET (agentsheet.ts, on ribbon.ts's 'representative'), so the strip
     is the same width for a 2-call run and a 198-call one. */
  .swatches { display: flex; gap: 2px; flex-shrink: 0; }
  .swatches i { width: 4px; height: 13px; border-radius: 1px; }
  .run-steps:not(:empty) { border-top: 1px solid var(--border); }
  /* A step row is a BUTTON (it opens the call), so every inherited button look
     has to be undone before it can look like a row. */
  .step-row { display: flex; align-items: baseline; gap: 8px; width: 100%;
    padding: 3px 10px; background: none; border: 0; color: var(--fg); font: inherit;
    font-size: 12.5px; line-height: 1.45; text-align: left; cursor: pointer; }
  .step-row:hover { background: var(--panel2); }
  .step-dot { width: 7px; height: 7px; border-radius: 2px; flex-shrink: 0;
    align-self: center; }
  .step-t { color: var(--muted); font-size: 11px; flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .step-tool { font-size: 11px; flex-shrink: 0; }
  /* ONE LINE, clipped: a tool summary is often a whole shell command, and a run
     of 28 wrapped ones is a wall. The full text is one click away. */
  .step-what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .step-r { color: var(--muted); font-size: 10.5px; flex-shrink: 0;
    font-variant-numeric: tabular-nums; }
  .step-row.step-err { background: color-mix(in srgb, var(--danger) 9%, transparent); }
  .step-flag { color: var(--danger); font-size: 10px; text-transform: uppercase;
    letter-spacing: .04em; flex-shrink: 0; }
  /* The open call: input and result at full length, indented under their row. */
  .step-expand { padding: 4px 12px 12px 34px; background: var(--panel2); }
  .step-lbl { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); margin: 8px 0 4px; }
  .step-lbl-err { color: var(--danger); }
  .step-lbl-n::before { content: " · "; }
  .step-path { font-size: 10.5px; margin-top: 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* The ONE exception to "the body is the only scroller": a fetched call carries
     up to 100k chars of input and 100k of result, and letting a single grep dump
     push 30 screens between two step rows loses the run entirely. Bounded here
     and nowhere else — the report card's own fences flow with the body.
     THE TABLE WRAPPER IS ON THIS RULE FOR THE SAME REASON AND BY A DIFFERENT
     ROUTE: a pipe run used to be a 'pre.md-pre' and so was clamped by this
     selector for free. As a real table it is a 'div.md-tablewrap' with no
     'md-pre' anywhere on it, and a 60-row table in an expanded Log step
     measured 1720px unbounded where the same rows as a 'pre' measured 320px. */
  .step-expand .md-pre, .step-expand .md-tablewrap { max-height: 320px; overflow-y: auto; }
  /* The report card: pinned at the top of the feed, clamped by HEIGHT rather
     than by characters — cutting rendered markdown at 2,000 source chars cuts
     inside fenced blocks, and a fence that never closes swallows the rest. */
  .card { border: 1px solid var(--border); border-radius: 9px; background: var(--panel);
    overflow: hidden; }
  .card-head { display: flex; align-items: center; justify-content: space-between;
    gap: 8px; padding: 7px 12px; border-bottom: 1px solid var(--border);
    background: var(--panel2); }
  .card-head .agent-block-label { margin-bottom: 0; }
  .card-head .show-more { margin-top: 0; }
  .card-body { padding: 11px 14px; }
  /* --- The MAIN LOOP's prompt chapters (agentsheet.ts renderPromptHead) ------
     The main row's story is cut at every typed prompt, and a prompt boundary
     outranks the narration boundaries under it: a chapter heading is a 2px
     --k-say rule beside prose, and a whole run of those can sit inside ONE
     prompt window. So this is the only thing in the feed with a filled box and
     an accent edge. */
  .prompt-chapter { margin: 26px 0 4px; padding: 9px 12px; border-radius: 9px;
    border: 1px solid var(--border); border-left: 3px solid var(--accent);
    background: var(--panel2); scroll-margin-top: 8px; }
  .story-feed > .prompt-chapter:first-child { margin-top: 0; }
  .pc-meta { display: flex; align-items: center; gap: 8px; font-size: 11px;
    color: var(--muted); margin-bottom: 6px; }
  .pc-meta .pill { margin: 0; }
  .pc-n { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--fg); }
  .pc-t { font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  /* Pushed to the far end, where the stat strip and the prompts panel both put
     money — and absent entirely when the cost could not be attributed. */
  .pc-cost { margin-left: auto; font-variant-numeric: tabular-nums; }
  /* The prompt AS TYPED: monospace and pre-wrap, because it is the reader's own
     text and its line breaks are part of what they wrote. */
  .pc-text { font-size: 12.5px; line-height: 1.5; white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .pc-more { font-size: 11px; margin-top: 4px; }
  /* The window's whole run, summed — same words a .run-chip uses, one level up,
     so .run-errs and .run-dur inside it keep their treatment. */
  .pc-chip { display: block; margin-top: 7px; font-size: 11.5px; color: var(--muted);
    overflow-wrap: anywhere; }
  /* A prompt typed after a byte-cut feed's last step: in the chip's slot. */
  .pc-unread { margin-top: 7px; font-size: 11.5px; font-style: italic; }
  /* The main loop's answer, closing the chapter — a .card with the report card's
     own .card-head bar and no expand button in it (the reply is capped at 4k on
     the wire, so there is nothing to expand to). */
  .reply-card { margin: 10px 0 6px; }
  /* The reply's own 4k cut. NOT .prompt-cut: that one carries the Prompts
     panel's 18px twisty indent, which inside the sheet pushed this line out
     from under the prose it is about. */
  .pc-cut { font-size: 11px; margin-top: 4px; }
  /* THE USUAL CASE, and the reason the card above is usually absent: the reply
     IS the window's last narration chapter, so that chapter wears the label
     instead of the prose being printed twice.
     WEIGHT AND NOT COLOUR, which was the first attempt: --k-say and --accent are
     the same hex in BOTH themes (#0969da light, #4c9aff dark), so recolouring
     this edge was a rule that rendered nothing while claiming the chapter looked
     different. The label above it is the affordance; the heavier rule is what
     makes a window's closing beat findable while scrolling past it. */
  .chapter-reply > .chapter-say { border-left-width: 4px; padding-left: 10px; }
  .pc-reply-lbl { margin-bottom: 4px; padding-left: 14px; }
  .card-body.clamped { max-height: 300px; overflow: hidden; position: relative; }
  .card-body.clamped::after { content: ""; position: absolute; left: 0; right: 0;
    bottom: 0; height: 56px; pointer-events: none;
    background: linear-gradient(transparent, var(--panel)); }
  /* --- Rendered markdown (agentsheet.ts renderMarkdown — NODES, never HTML) */
  /* 'anywhere' and not 'break-word', the same choice .step-what makes: agent
     prose is full of unbroken absolute paths, and a 228-char one inside a code
     span (the real report of agent a5e50c2c) drew a 1358px line in a 789px card
     whose .card overflow is hidden — so the tail was not scrollable, it was
     GONE. 'anywhere' also shrinks min-content, which is what keeps the grid
     column from being pushed wide by a single path. */
  .md { font-size: 13.5px; line-height: 1.6; overflow-wrap: anywhere; }
  .md p { margin: 0 0 9px; }
  .md p:last-child, .md .md-list:last-child, .md .md-pre:last-child,
    .md .md-tablewrap:last-child { margin-bottom: 0; }
  /* #-###### land as h3-h6 (the sheet's own h2 is the dialog's heading), so the
     sizes are restated here rather than inherited from the document's scale.
     FOUR DISTINCT SIZES: every level below ## used to render as one h5, which
     flattened a report's whole structure into a single weight. */
  .md .md-h { font-weight: 650; margin: 13px 0 5px; }
  .md h3.md-h { font-size: 15px; }
  .md h4.md-h { font-size: 13.5px; }
  .md h5.md-h { font-size: 12.5px; }
  .md h6.md-h { font-size: 11.5px; color: var(--muted);
    text-transform: uppercase; letter-spacing: .05em; }
  .md .md-h:first-child { margin-top: 0; }
  .md .md-list { margin: 0 0 9px; padding-left: 20px; }
  .md li { margin: 2px 0; }
  .md em { font-style: italic; }
  /* A thematic break inside a card that is already bordered — a hairline and a
     lot of air, not a second border. */
  .md .md-hr { border: 0; border-top: 1px solid var(--border); margin: 14px 0; }
  .md code, .step-expand code { background: var(--panel2); padding: 1px 4px;
    border-radius: 3px; font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .md a { color: var(--accent); }
  .md-pre { position: relative; margin: 0 0 9px; padding: 9px 11px; background: var(--bg);
    border: 1px solid var(--border); border-radius: 6px; white-space: pre-wrap;
    overflow-wrap: anywhere; font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo,
    Consolas, monospace; }
  /* The fence's info string, printed from the attribute the renderer set. CSS
     'content' renders TEXT — there is no markup path here either — and this is
     what keeps a fence's info string from being the one character run in a report that
     silently disappears. */
  .md-pre[data-lang]::before { content: attr(data-lang); position: absolute;
    top: 0; right: 0; padding: 1px 7px; font-size: 9.5px; letter-spacing: .04em;
    color: var(--muted); background: var(--panel2);
    border-radius: 0 5px 0 5px; pointer-events: none; }
  .md-pre[data-lang] { padding-top: 15px; }
  /* A pipe run that is NOT a table (no delimiter row), held preformatted so its
     columns still line up. Not a code block: no fence, no background, just the
     monospace and the line breaks that make it readable at all. */
  .md-pipes { background: none; border-style: dashed; overflow-x: auto;
    white-space: pre; overflow-wrap: normal; }
  /* A real pipe table. THE WRAPPER SCROLLS, NOT THE TABLE: a table's own
     'overflow' is ignored (it is not a block container), so the scroller has to
     be a box around it — without one, a wide table pushed the report card's
     grid column wide instead of scrolling, and the card's own 'overflow:
     hidden' then clipped the right-hand columns away. */
  .md-tablewrap { overflow-x: auto; margin: 0 0 9px; }
  /* EVERY DECLARATION HERE UNDOES A BASE RULE, and each one was visible on the
     page rather than deducible from this file — the dashboard's own data tables
     own bare 'table', 'th', 'td' and 'tbody tr' selectors (see the top of this
     sheet), and a markdown table is not one of those. In particular:
       * 'width: auto' against 'table { width: 100% }'. The base rule pins the
         table to its container, so it can never overflow and the wrapper's
         scroller can never fire; cells compress and prose wraps instead. With
         'auto' a small table stays small, a prose table fills and wraps, and
         one whose min-content genuinely exceeds the card overflows into the
         scroller — which is the behaviour the wrapper exists for.
       * 'margin: 0' against 'table { margin-top: 8px }', which stacked on top
         of the wrapper's own bottom margin. */
  .md .md-table { border-collapse: collapse; font-size: 12px; width: auto; margin: 0; }
  /* 'normal', against the '.md' default of 'anywhere': inside a cell, breaking
     mid-word to satisfy a narrow column makes a table that is technically
     narrower and unreadable. The wrapper above is what handles the width. */
  .md .md-th, .md .md-td { border: 1px solid var(--border); padding: 4px 9px;
    text-align: left; vertical-align: top; overflow-wrap: normal; }
  /* 'text-transform: none' and 'color: inherit' undo the base 'th' rule, and
     they are CORRECTNESS rather than taste: this cell holds the model's own
     words, and the base rule renders 'Mutation' as 'MUTATION' — which also
     mangles the identifiers and code spans that agent tables put in a header.
     The sheet prints prose as written; that is the whole contract of the
     markdown renderer feeding it. */
  /* 'user-select: auto' is on this list for the same reason as the rest, and it
     is the one whose absence is invisible until someone copies: the base rule
     turns selection off so a sortable data-table header does not select on
     drag, and with it inherited, selecting a report's table and pasting it gave
     the body rows with NO column names. */
  .md .md-th { font-weight: 650; background: var(--panel2); white-space: nowrap;
    color: inherit; font-size: 12px; text-transform: none; letter-spacing: normal;
    user-select: auto; }
  /* NOT A CONTROL. The base 'th' and 'tbody tr' rules give a pointer cursor and
     a hover highlight because the dashboard's tables are sortable and their
     rows navigate; a table inside a report is text, and both promise a click
     that does nothing. Same fix, and the same reason, as '.pipe-table th'. */
  .md .md-th, .md .md-table tbody tr { cursor: default; }
  .md .md-table tbody tr:hover { background: none; }
  /* The delimiter row's colons, as classes rather than inline styles — the
     renderer sets no 'style' attribute anywhere, and this keeps it that way. */
  .md .md-al-c { text-align: center; }
  .md .md-al-r { text-align: right; }
  /* Past MD_PARSE_MAX the tail is printed rather than parsed. Same treatment as
     .md-pipes above: the text is all there, it simply has no markup applied. */
  .md-tail { background: none; border-style: dashed; }
  .md pre code, .md-pre code { background: none; padding: 0; }
  /* --- The right rail's standing facts ------------------------------------ */
  .rail-block { margin-bottom: 18px; }
  .rail-block .agent-tools { margin-top: 0; }
  .rail-none { font-style: italic; margin-top: 0; font-size: 12px; }
  .rail-sub { color: var(--muted); font-size: 11px; margin-bottom: 5px; }
  .rail-files { font-size: 11.5px; }
  .file-row { display: flex; gap: 8px; align-items: baseline; padding: 1px 0; }
  .file-p { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .file-c { color: var(--muted); flex-shrink: 0; font-variant-numeric: tabular-nums; }
  /* Tick → the story. The page does not scroll for this (the body does), so the
     flash lands on what the reader is being taken to: a step row, the chapter a
     narration tick belongs to, or the report card for the one narration the fold
     drops (the trailing chapter that IS the report). */
  .step-row.step-flash, .chapter.step-flash, .report-card.step-flash {
    animation: step-flash 1.2s ease-out 1; }
  @keyframes step-flash {
    from { background: color-mix(in srgb, var(--accent) 30%, transparent); }
    to { background: transparent; }
  }
  /* Directly below the rule it cancels — equal specificity, so source order is
     what decides (the prompt-row flash learned this the hard way).
     The highlight it leaves behind is PERMANENT on purpose: with no animation to
     say "this one", a reader who asked for no motion still needs a durable "you
     are here" on what the tick took them to. It clears when the next tick is
     clicked (revealStep drops .step-flash from everything else). */
  @media (prefers-reduced-motion: reduce) {
    .step-row.step-flash, .chapter.step-flash, .report-card.step-flash {
      animation: none; background: color-mix(in srgb, var(--accent) 14%, transparent); }
  }
  /* ONE COLUMN under 1100px, where 190 + 270 of rail leaves the feed 500px and a
     28-call chip wraps to three lines. The outline goes rather than stacking: 27
     chapter links above the report would bury the thing the sheet opened for,
     and every one of them is a heading the reader can simply scroll to. The
     RAIL stays, under the feed, because its counts are findable nowhere else. */
  @media (max-width: 1100px) {
    .story { grid-template-columns: minmax(0, 1fr); }
    .story-outline { display: none; }
    .story-rail { position: static; max-height: none; overflow: visible;
      border-top: 1px solid var(--border); padding-top: 14px; margin-top: 18px; }
  }
  /* --- The LOG: one flat filterable list, the report sticky beside it -------
     The second layout (agentsheet.ts renderLog), chosen by the Story/Log pair in
     the header and remembered through pref.ts. Two columns inside the same body
     scroller the Story uses: the list travels and the side column is PINNED,
     because the report is the question every row is being read against and 226
     rows would take it off screen after the first one. The side column scrolls
     in its own right for the same reason the Story's rails do — a report plus a
     40-file rail plus a delegation prompt is taller than the viewport. */
  .agent-detail.log-layout { max-width: 1500px; }
  .log { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 0 24px; }
  .log-list { min-width: 0; }
  /* THE SIDE COLUMN IS FIRST IN THE DOM, and order is what puts it second on
     screen here. Reading order and focus order are the document's, not the
     grid's (WCAG 1.3.2 / 2.4.3): with the list first in the DOM the report's own
     expand button was focus stop 233 of 236 — a keyboard reader Tabbed through
     226 step rows to reach the thing the sheet was opened for. Under 1100px the
     override goes and the two agree again, with the report on top, which is the
     order the Story already reads in. */
  .log-side { position: sticky; top: 0; align-self: start; order: 1;
    max-height: calc(100vh - 240px); overflow-y: auto;
    border-left: 1px solid var(--border); padding-left: 16px; }
  /* Scoped to the rail rather than to the column (it was .log-side .rail-block,
     which named a class that had no rule anywhere while a test pinned it): the
     only rail blocks in the side column are the ones inside .log-rail, so the
     two selectors match the same nodes and this one says which node it means. */
  .log-rail .rail-block { margin-top: 18px; }
  /* The response gave up on previews partway (STEP_TEXT_BUDGET) — ONE sentence,
     one class, both layouts (agentsheet.ts PREVIEWS_CUT). */
  .previews-cut { font-size: 11.5px; margin-top: 8px; }
  /* The chips travel with the list rather than scrolling off it: which filter is
     in force is the whole explanation for a list that is four rows long, and
     scrolling to row 200 must not take it away. The background is the sheet's
     own --bg so rows pass UNDER the row instead of through it.
     The -16px/16px pair is the body's own padding, paid back: a sticky child
     pins to the scroller's CONTENT box, so at top 0 that 16px stayed above the
     chips and rows scrolled through the sliver (measured, 2026-08-04). */
  .log-filters { position: sticky; top: -16px; z-index: 1; display: flex; gap: 6px;
    flex-wrap: wrap; align-items: center; background: var(--bg);
    padding: 16px 0 8px; }
  /* A chip is a flex row of LABEL + count so the label can ellipsize on its own:
     an MCP server names its own tools, and the widest in this corpus
     (mcp__claude-in-chrome__read_console_messages, 41 chars) drew a 260px chip
     that pushed the count out of a 350px strip. The full name stays in title.
     The label colour is mixed toward --fg rather than left at --muted: at 11px
     the floor is 4.5:1 and plain --muted measured 5.07:1 dark but 4.50:1 light,
     which is the line itself. The mix moves in the RIGHT direction in both
     themes at once (lighter on dark, darker on light) — 5.98:1 and 5.31:1,
     measured 2026-08-04 against --panel2. */
  .log-chip { font: inherit; font-size: 11px; line-height: 1; padding: 5px 9px;
    border-radius: 6px; cursor: pointer; background: var(--panel2);
    border: 1px solid var(--border); flex-shrink: 0;
    color: color-mix(in srgb, var(--muted) 85%, var(--fg));
    display: inline-flex; align-items: baseline; max-width: 190px; }
  .log-chip .l { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The live filter, in the same filled --border chip the layout buttons and the
     page's tabs use — one look for "this is the one that is on". */
  .log-chip.on { background: var(--border); color: var(--fg); font-weight: 600; }
  /* NO OPACITY. .8 over the label put the count at 3.78:1 dark and 3.12:1
     light — the count is the number the chip exists to state, and it was the
     only text in the row under the floor. It inherits the label's colour now,
     which is measured above. */
  .log-chip .n { margin-left: 5px; font-variant-numeric: tabular-nums; }
  .log-hint { font-size: 11px; margin-left: 4px; }
  /* The chips and the rows are controls inside a dialog that manages focus, and
     they were the two left on the UA ring while .srow and .tl-click carry the
     accent one. Same ring, so "where am I" looks the same everywhere. */
  .log-chip:focus-visible, .step-row:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The chip row is STICKY, so a row Shift+Tabbed back to lands underneath it
     unless the focus scroll is told to clear it. MEASURED, not derived: the
     top:-16px pays back the body's own padding, so the row pins FLUSH with the
     scrollport top and its whole 47px overhangs (2026-08-04, 1440px, Chromium —
     rows 105-107 were fully obscured, and a 38px margin still left 9px of the
     row underneath). 52 is that 47 plus five of air. ONE VALUE COVERS BOTH
     WIDTHS: under 560px the strip stops wrapping (below), so the row is 43px
     there — shorter, not taller, measured at 390px. */
  .log-list .step-row { scroll-margin-top: 52px; }
  /* A narration row. The agent's own voice, in the ribbon's say colour and in the
     BODY font — a sentence set in the same monospace as a shell command reads as
     one, and the Log is the only place the two kinds share a list. */
  .step-row.step-say .step-say-what { font-family: inherit; color: var(--k-say); }
  /* ONE COLUMN under 1100px, on the Story's own breakpoint — and the side column
     drops back to its DOM position, which is first. In the Story the report is
     already at the top of the feed and the rail is a footnote; in the Log the
     report lives in that column, and stacking it after the list would bury the
     thing the sheet was opened for under every step of the run. */
  @media (max-width: 1100px) {
    .log { grid-template-columns: minmax(0, 1fr); }
    .log-side { order: 0; position: static; max-height: none; overflow: visible;
      border-left: 0; padding-left: 0; border-bottom: 1px solid var(--border);
      padding-bottom: 16px; margin-bottom: 16px; }
  }
  /* THE SHEET'S PRIMARY SCROLL CONTAINER — the head stays put above it, and the
     body's own scrollTop is what a "show more" restores. Focusable
     (tabindex="0" in agentsheet.ts) because a scroll container that is not
     focused is a scroll container the keyboard cannot drive.
     ONE STATED EXCEPTION, and it is the STICKY columns: .story-outline,
     .story-rail and .log-side are pinned beside a feed that travels, which means
     they cannot be scrolled BY the body — and each can be taller than the
     viewport (a 78-chapter outline; a report + 40-file rail + a delegation
     prompt at 3,245px inside a 660px port). Pinned and unscrollable is content
     that cannot be reached at all, so each carries its own max-height +
     overflow-y, .log-side is focusable on the same argument as this node, and
     paintBody saves and restores its scrollTop alongside this one. */
  .sheet-body { overflow-y: auto; padding: 16px 22px 40px; }
  /* Everything that is NOT one of those columns must not scroll on its own.
     .prompt-body caps at 60vh with its own scrollbar for the prompts panel,
     where it is one row among many in a scrolling page; in here that made a
     25,700-char report a 540px porthole inside a 770px box that had nothing to
     scroll, and every "show more" reset the INNER scroller, losing the reader's
     place. (The other exception is a fetched call's output, .step-expand
     .md-pre and .step-expand .md-tablewrap, which can be 100k characters on
     its own.) */
  .sheet-body .prompt-body { max-height: none; overflow: visible; }
  /* Centred, not left-pinned: the sheet is 95vw, so at 1500px the 900px column
     sat against the left edge under 511px of dead margin. */
  .agent-detail { max-width: 900px; margin-inline: auto; }
  /* Nothing-to-show copy: the reason a prompt or a report is missing. Sits at
     body font size rather than in fine print — when it is all there is, it is
     the answer, not a footnote. */
  .agent-empty { color: var(--muted); margin-top: 8px; }
  .agent-type { color: var(--fg); font-weight: 650; }
  .agent-tools { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .agent-block { margin-top: 8px; }
  .agent-block-label { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .04em; margin-bottom: 3px; }
  /* How much of a clamped block is still hidden, in its caption — "show more"
     alone doesn't say whether that is two lines or forty. Lower case against
     the upper-case label it sits beside. */
  .agent-block-more { text-transform: none; letter-spacing: 0; opacity: .8; }
  .agent-block-more::before { content: " · "; }
  /* The .prompt-body inside a detail block already has its own left margin for
     the prompt-row twisty; there is no twisty here, so drop it. */
  .agent-block .prompt-body { margin-left: 0; }
  /* Same story for the "N more chars" note: its 18px indent is the prompt-row
     twisty's, and there is no twisty in this panel. */
  .agent-detail .prompt-cut { margin-left: 0; }
  /* NARROW WINDOWS: give the head back to the body. The stat strip wraps (see
     .sheet-stats), and on a phone-width viewport five stats at a 20px gap wrap
     to five stacked rows — measured at 390px, a 382px head inside a 765px sheet,
     so HALF the overlay was chrome and the report the reader opened got the
     rest. Tighter gaps and label/value on one line put it back to ~200px without
     dropping a single number. */
  @media (max-width: 560px) {
    .sheet-head { padding: 10px 12px 8px; gap: 6px; flex-wrap: wrap; }
    /* The five buttons are 213px wide and never shrink, so at 390px they left
       the title column 126px: the title wrapped to three lines and every stat
       took a row of its own. On their own row (and above, where a sheet's close
       control belongs on a phone) the title and stats get the full width. */
    .sheet-actions { order: -1; width: 100%; justify-content: flex-end; }
    /* Label and value on one line rather than stacked, at a tighter gap: five
       stats then fit two rows instead of five. Nothing is dropped — every
       number the wide layout states is still stated. */
    .sheet-stats { gap: 3px 14px; margin-top: 4px; }
    .sheet-stat { display: flex; align-items: baseline; gap: 5px; }
    .sheet-stat .v { font-size: 12.5px; }
    /* The ribbon gives up height too, and the legend goes: six swatches at
       390px wrap to three rows of chrome above a 24px chart. The caption stays
       — it is the line that says whether a tick is one step or three. */
    .ribbon-wrap { padding: 6px 10px 7px; }
    .ribbon { height: 22px; }
    .ribbon-legend { display: none; }
    /* The body's 22px side padding is 11% of a 390px sheet. The story needs it
       back: a step row is a five-column flex line and the expansion under it is
       already indented 34px. */
    .sheet-body { padding: 12px 10px 30px; }
    .step-expand { padding-left: 14px; }
    /* …which is the padding the chip row pays back, so it moves with it.
       ONE LINE THAT SCROLLS SIDEWAYS, rather than a wrapping block. The row is
       sticky, so whatever it costs it costs on every screen of the list: at
       390px the 7-chip acceptance agent wrapped to 3 lines (113px, 16% of the
       scrollport) and a 14-tool agent to 6 (36%). One strip is 47px whatever the
       agent, and the chips past the edge are a swipe away instead of a wall.
       The hint goes — it is advice, and it was the widest item in the strip. */
    .log-filters { top: -12px; padding-top: 12px;
      flex-wrap: nowrap; overflow-x: auto; }
    .log-hint { display: none; }
  }
  .show-more { background: none; border: 1px solid var(--border); color: var(--muted);
    border-radius: 6px; padding: 2px 9px; font: inherit; font-size: 11px; cursor: pointer;
    margin-top: 6px; }
  /* Session id + resume-command copy button in the drill-down meta line. */
  .session-id { font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .copy-btn { background: none; border: 1px solid var(--border); color: var(--muted);
    border-radius: 6px; padding: 1px 6px; margin-left: 6px; font: inherit; font-size: 11px;
    cursor: pointer; vertical-align: baseline; }
  /* One hover treatment for every small outline button. Must stay ABOVE
     .copy-btn.copied: equal specificity, so source order decides whether
     hovering a just-copied button drops it back out of the accent colour. */
  .expand-btn:hover, .show-more:hover, .copy-btn:hover, .tl-effort-toggle:hover,
  .log-chip:hover, .sheet-btn:hover:not(:disabled):not([aria-disabled="true"]) {
    color: var(--fg); border-color: var(--accent); }
  .copy-btn.copied { color: var(--accent); border-color: var(--accent); }
  .split-row { display: flex; align-items: center; gap: 10px; margin: 6px 0; }
  .split-bar { height: 10px; border-radius: 3px; background: var(--accent); }
  .loading { color: var(--muted); padding: 24px 0; }
  .tabs { display: flex; gap: 2px; margin: 20px 0 0; background: var(--panel);
    border: 1px solid var(--border); border-radius: 8px; padding: 3px;
    width: fit-content; }
  .tab { padding: 5px 14px; cursor: pointer; color: var(--muted);
    border-radius: 6px; font-size: 13px; }
  .tab:hover { color: var(--fg); }
  .tab.active { background: var(--border); color: var(--fg); font-weight: 600; }
  .tab .tab-count { font-size: 11px; opacity: .7; margin-left: 6px;
    font-variant-numeric: tabular-nums; }

  /* --- project page: the Sessions tab's list -------------------------------
     One row per session: a two-line-clamped title over a meta line, then three
     measures (cost, duration, messages) as value + bar. The two encodings answer
     two questions and must not be collapsed into one: the BAR is relative (share
     of the list, scaled to p95 by percentile()), while the colour and weight are
     ABSOLUTE tiers (magnitudeTier()), so a big session reads big whatever else
     is listed beside it. */
  .list-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    margin: 14px 0 6px; }
  .list-toolbar input { background: var(--panel); border: 1px solid var(--border);
    color: var(--fg); border-radius: 7px; padding: 5px 10px; font: inherit;
    font-size: 13px; min-width: 260px; }
  .list-toolbar input:focus { outline: none; border-color: var(--accent); }
  .day-head { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .06em; margin: 18px 0 6px; display: flex; gap: 10px;
    align-items: baseline; }
  .day-head .day-tot { font-variant-numeric: tabular-nums; opacity: .8; }
  /* The oldest heading when the list is truncated — that day's rows are the
     newest slice of it, not the day. Flagged, not merely dimmed. */
  .day-head .day-partial { font-style: italic; opacity: .75; cursor: help; }
  .srow { display: flex; align-items: center; gap: 20px; padding: 9px 12px;
    border: 1px solid var(--border); border-radius: 9px; background: var(--panel);
    margin-bottom: 6px; cursor: pointer; }
  .srow:hover { border-color: var(--accent); }
  .srow-main { flex: 1; min-width: 0; }
  .srow:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .srow-title { color: var(--fg); font-size: 13.5px; line-height: 1.45;
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    line-clamp: 2; overflow: hidden;
    /* Both lines of the clamp are reserved whether or not the title fills them:
       the post-paint upgrade from /api/session-titles lengthens most titles
       (measured: 185 of 200 muninn rows gain a second line), and without the
       reservation that reflows the entire list under the reader's cursor. */
    min-height: 2.9em; }
  /* A row with no stored title falls back to its 8-char id — a placeholder, and
     dimmed like every other placeholder. Needs the compound selector: the bare
     .muted rule is earlier in this sheet and .srow-title would win the tie. */
  .srow-title.muted { color: var(--muted); }
  .srow-meta { color: var(--muted); font-size: 11.5px; margin-top: 3px;
    font-variant-numeric: tabular-nums; }
  .srow-metrics { width: 300px; flex-shrink: 0; display: grid;
    grid-template-columns: 74px 1fr; gap: 3px 8px; align-items: center; }
  .srow-val { text-align: right; font-size: 12px; font-variant-numeric: tabular-nums;
    color: var(--muted); white-space: nowrap; }
  .srow-track { height: 7px; border-radius: 3px; background: var(--panel2);
    overflow: hidden; }
  .srow-fill { height: 100%; border-radius: 3px; background: var(--muted); opacity: .55; }
  /* Weight as well as colour on the tiers, so the emphasis survives a
     colour-blind reader and a greyscale print. */
  .srow-val.tier-mid { color: var(--fg); }
  .srow-track.tier-mid .srow-fill { background: var(--accent); opacity: .8; }
  .srow-val.tier-high { color: var(--warn); font-weight: 650; }
  .srow-track.tier-high .srow-fill { background: var(--warn); opacity: 1; }
  /* Under ~820px the metrics column would squeeze the title to a few
     characters; drop it under the title instead, full width. */
  @media (max-width: 820px) {
    .srow { flex-direction: column; align-items: stretch; gap: 8px; }
    .srow-metrics { width: auto; }
  }
  .seg { display: flex; gap: 2px; background: var(--panel2); border: 1px solid var(--border);
    border-radius: 7px; padding: 2px; }
  .seg button { background: none; border: 0; color: var(--muted); border-radius: 5px;
    padding: 2px 10px; cursor: pointer; font: inherit; font-size: 12px; }
  .seg button:hover { color: var(--fg); }
  .seg button.active { background: var(--border); color: var(--fg); }
  .ubar-row { display: flex; align-items: center; gap: 10px; margin: 5px 0; cursor: pointer; }
  .ubar-row:hover .ubar-label { color: var(--fg); }
  .ubar-label { width: 180px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 13px; }
  .ubar-track { flex: 1; background: var(--panel2); border-radius: 4px; overflow: hidden; }
  .ubar-fill { height: 16px; background: var(--accent); border-radius: 4px; }
  .ubar-row:hover .ubar-fill { background: var(--accent2); }
  .ubar-val { width: 92px; text-align: right; font-variant-numeric: tabular-nums;
    font-size: 13px; }
  /* Two children, never three: the Codex switch sits inside the meta line
     (renderLimits), and its look is .limits-toggle, grouped with the live
     panel's narration toggle below. */
  .limits-head { display: flex; justify-content: space-between; align-items: baseline;
    gap: 12px; flex-wrap: wrap; margin: 0 0 8px; }
  .limits-head h2 { font-size: 13px; margin: 0; color: var(--muted);
    text-transform: uppercase; letter-spacing: .04em; font-weight: 600; }
  .badge { display: inline-block; border-radius: 999px; padding: 1px 8px;
    font-size: 11px; border: 1px solid var(--border); color: var(--muted); }
  .badge.stale { background: var(--warn-bg); border-color: var(--warn); color: var(--warn-fg); }
  .badge.est { border-style: dashed; }
  /* The grid itself. There is no free-standing variant to be a base for:
     limitCard() is reached only from renderLimits, which always renders inside
     .limits-panel, so the card's own box (background, border, radius) is
     declared once down there rather than here and overridden there. */
  .limit-cards { display: grid; margin: 0 0 8px; }
  .limit-top { display: flex; justify-content: space-between; align-items: baseline;
    gap: 8px; }
  .limit-label { font-size: 12px; color: var(--muted); text-transform: uppercase;
    letter-spacing: .05em; }
  .limit-reset { font-size: 11px; color: var(--muted); white-space: nowrap; }
  .limit-pct { font-size: 26px; font-weight: 700; margin: 6px 0 8px;
    font-variant-numeric: tabular-nums; }
  .limit-pct .unit { font-size: 14px; color: var(--muted); font-weight: 400; }
  .limit-pct.small { font-size: 22px; }
  .limit-track { height: 8px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; position: relative; }
  .limit-fill { height: 100%; border-radius: 3px; transition: width .3s ease; }
  /* Where the current burn rate lands at the reset: a ghost segment growing out
     of the fill, so the bar shows heading-for, not just used-so-far. */
  .limit-proj { position: absolute; top: 0; bottom: 0; opacity: .3;
    transition: width .3s ease; }
  /* The cap the projection runs into when it reaches 100%. */
  .limit-wall { position: absolute; top: -2px; bottom: -2px; right: 0; width: 3px;
    background: var(--danger); border-radius: 1px; }
  /* The ON-TRACK mark: how far into the window we are, i.e. where the fill
     would sit under a perfectly even burn. Outlined so it stays legible over
     the fill and the projection alike. */
  .limit-tick { position: absolute; top: -2px; bottom: -2px; width: 2px;
    margin-left: -1px; background: var(--fg); opacity: .85; border-radius: 1px;
    box-shadow: 0 0 0 1px var(--panel); }
  /* A card's burn-up chart, which stands in for .limit-track on all three.
     Stretched to the card (preserveAspectRatio: none), so its height is fixed
     here and its width is whatever the grid gives it — no measuring pass. */
  .when { display: block; width: 100%; overflow: visible; }
  .when-wrap { margin-top: 1px; }
  /* Weekday / hour ticks. Each cell's flex-grow is set inline to that period's
     real share of the window (whenAxis in limitspanel.ts) — the window is
     reset-to-reset, so its first and last cells are PARTIAL and equal cells
     would drift off the gridlines. basis:0 so grow alone decides the widths. */
  .when-axis { display: flex; color: var(--muted); font-size: 9.5px;
    letter-spacing: .04em; margin-top: 1px; }
  .when-axis span { flex-basis: 0; min-width: 0; text-align: center;
    overflow: hidden; }
  .when-axis .when-today { color: var(--fg); }
  /* The current cell when it is too narrow to carry its label (whenAxis blanks
     those — a two-digit hour in a box narrower than itself is clipped on both
     sides). .when-today is a text COLOUR and so draws nothing at all on an
     empty cell; this gives it a mark instead. align-self keeps it a 2px rule on
     the labels' baseline rather than a full-height block, which at 17px wide
     read as a blob beside the letterforms next to it. */
  .when-axis .when-tick { align-self: flex-end; height: 2px;
    background: var(--fg); opacity: .75; border-radius: 1px; }
  .pace-pill { display: inline-block; border-radius: 999px; padding: 0 7px;
    border: 1px solid var(--border); font-size: 10px; letter-spacing: .02em; }
  .pace-pill.ok { color: var(--accent2); border-color: var(--accent2); }
  .pace-pill.tight { color: var(--warn-fg); border-color: var(--warn);
    background: var(--warn-bg); }
  .pace-pill.over { color: var(--danger); border-color: var(--danger); }
  .limit-note { color: var(--muted); font-size: 11px; margin-top: 8px;
    font-variant-numeric: tabular-nums; }
  /* .cal-open, not a descendant selector: after the calibration control moved
     to the corner there is no anchor left in a .limit-note at all, so the old
     .limit-note a matched nothing. The class is on the opener in BOTH card
     shapes, so it carries the cursor for the plain link too. */
  .cal-open { cursor: pointer; }
  /* The Fable card's corner: the calibration control, where a note line under
     the pace verdict used to carry it. WRAPS rather than overflows —
     .limit-reset is nowrap for the one-word corners of the other cards, and
     this one holds a form (input + two buttons) wider than the badge it
     replaces. */
  .cal-wrap { display: flex; flex-wrap: wrap; align-items: baseline;
    justify-content: flex-end; gap: 4px 6px; white-space: normal; }
  /* The error takes its OWN line whenever it has one to show. It used to share
     the control row and wrap only when it did not fit, which re-laid that row
     out underneath the reader: appearing at 1440px it widened .cal-wrap to the
     full 275px and slid Save 94px to the right — out from under the cursor that
     had just pressed it, on the one path a mistyped number takes you down
     twice. A full-basis line puts it below instead: measured at 1440 and 390,
     Save sits at the same x with the message up as without it. What it still
     costs is height — .limit-top 23 -> 43 while the message stands, and all
     four cards 313 -> 333 together, so the boxes stay level but this card's
     gauge sits 20px lower than its neighbours' until the number is fixed.

     :empty is load-bearing, not tidiness. The span is always in the DOM (see
     paintDraft, which writes into whichever one is on the page), so a bare
     flex-basis gave the ordinary no-error form a second flex line and cost 4px
     on EVERY open — measured: .limit-top 23 -> 27, cards 313 -> 317. */
  .cal-err:empty { display: none; }
  .cal-err { flex-basis: 100%; text-align: right; }
  /* The weekly card's counter-reset line (webclient.ts resetNotice): a note
     with a confirm button in it, sized to the note's 11px rather than the
     corner form's. No rule for the .cal-err beside it: the global .cal-err
     declarations (flex-basis, text-align) are both inert on an inline span
     inside a block .limit-note, so there is nothing to override. */
  .reset-note .cal-btn { font-size: 11px; padding: 1px 6px; }
  /* The badge IS the opener on the estimate card (see fableCard), so it needs
     to answer a hover like one. The dashed border it already carries is what
     says "estimated"; brightening the text is the whole hover state. */
  a.badge.cal-open:hover { color: var(--fg); border-color: var(--fg); }
  /* An OPEN form takes the whole header row, and must be PINNED to the end of
     it. Measured at 1440px with the Codex card on: the corner has 160.9px and
     the form is 181.4, so the label has to go or the header wraps to two lines
     and the card grows 26px (339 against 313) while the form stands. But
     .limit-top is space-between, and hiding the label leaves one flex item,
     which space-between puts at flex-START — so the first version of this rule
     opened the form 205px to the LEFT of the badge that had just been clicked
     (badge x=595.5, input x=390.2). justify-content here is the whole fix; the
     one on .cal-wrap cannot do it, since that box is content-sized.

     Two honest costs. The row still grows 2px on open (21 -> 23, all four cards
     311 -> 313) — one line, not a motionless one. And the rule is unconditional
     above the phone breakpoint while the crowding is not: at 1600px the label
     fits beside the form and is hidden anyway, so that card loses its title for
     nothing. Conditioning it would need a width nobody has measured a card
     against; this is the cheaper wrong. */
  .limit-top:has(.cal-input) { justify-content: flex-end; }
  .limit-top:has(.cal-input) .limit-label { display: none; }
  .cal-input { width: 56px; background: var(--panel2); color: var(--fg);
    border: 1px solid var(--border); border-radius: 5px; padding: 2px 6px;
    font: inherit; }
  .cal-btn { background: var(--panel2); color: var(--fg); border: 1px solid var(--border);
    border-radius: 5px; padding: 2px 8px; cursor: pointer; font: inherit; }
  .cal-btn:hover { background: var(--border); }
  .cal-btn[disabled] { opacity: .5; cursor: default; }
  .recent-head { display: flex; justify-content: space-between; align-items: center;
    gap: 12px; flex-wrap: wrap; margin-bottom: 4px; }
  .recent-note { color: var(--muted); font-size: 12px; margin: 0 0 12px; }
  .recent-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0 0 14px; }
  .recent-legend-row { display: flex; align-items: center; gap: 6px; font-size: 12px;
    color: var(--muted); }
  .recent-swatch { width: 10px; height: 10px; border-radius: 2px; flex: none; }
  .pm-row { display: flex; align-items: center; gap: 10px; margin: 6px 0; cursor: pointer; }
  .pm-row:hover .pm-label { color: var(--fg); }
  .pm-label { width: 180px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 13px; }
  .pm-track { flex: 1; height: 16px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; }
  .pm-fill { height: 100%; display: flex; border-radius: 4px; overflow: hidden; }
  .pm-seg { height: 100%; }
  .pm-val { width: 92px; text-align: right; font-variant-numeric: tabular-nums;
    font-size: 13px; }
  .live { color: var(--accent2); }
  .share-track { height: 8px; background: var(--panel2); border-radius: 4px;
    overflow: hidden; min-width: 110px; }
  .share-fill { height: 100%; background: var(--accent); border-radius: 4px; }
  /* Grouped Projects tree */
  .panel-head { display: flex; justify-content: space-between; align-items: baseline; }
  .panel-head h2 { margin: 0; }
  .linkbtn { background: none; border: 0; color: var(--muted); cursor: pointer;
    font: inherit; font-size: 12px; padding: 0; }
  .linkbtn:hover { color: var(--accent); }
  .twisty { display: inline-block; width: 16px; margin-left: -4px;
    color: var(--muted); font-size: 13px; line-height: 1; cursor: pointer; }
  .twisty.empty { visibility: hidden; cursor: default; }
  /* Layout 1C — one full-width column: the usage-limit cards in full, the
     by-model series chart as a full-width hero, a Recent/Delegation 50/50 row,
     then the tabs. Panels stack in DOM flow (their own 16px margins make the
     gaps). The main element is uncapped, so this fills the whole page width. */
  .layout { display: block; }
  /* The shared "Activity window" control lives in the header bar (see #hwindow),
     one toggle driving the by-model chart, Recent usage, and Delegation together
     — no dedicated row, so the four panels fit above the fold. */
  .hwindow { display: flex; align-items: center; gap: 10px; }
  /* Small dot in the header that pulses while a background refetch is in
     flight; invisible (but layout-reserving) otherwise so nothing shifts. */
  .refresh-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .refresh-dot.active { opacity: 1; animation: refresh-pulse 1s ease-in-out infinite; }
  @keyframes refresh-pulse {
    0%, 100% { opacity: 0.35; transform: scale(0.85); }
    50% { opacity: 1; transform: scale(1); }
  }
  .window-bar { display: flex; align-items: center; gap: 10px; }
  /* THE BAND WHERE THE BAR NO LONGER FITS, and it is the provider switch that
     took it there. MEASURED on the running page at 700/800/880/900/1000: the bar
     is 877px at its narrowest with the switch and 816 without (the switch is
     144px, and the eleven-stop scale shrinks to a floor before that), so the
     PAGE gained a horizontal scrollbar — document scrollWidth 901 against an
     800/880/900px client, equal to the client with the switch hidden. 901 is
     that 877 plus the header's own 24px of padding, which is why the query ends
     at 900: at 901px of viewport and up there is nothing to wrap.
     BOUNDED AT THE TOP rather than declared on the base rule, because wrapping
     and shrinking are alternatives here, not a fallback: with "wrap" the scale
     moves to a second row instead of tightening, which above the band costs 13px
     of header height (measured at 1000px: 59px tall wrapped, 46 shrunk) to fix
     an overflow that is not there. Below 560px the phone block re-declares this
     with its own gap and a chip instead of a scale.
     A THIRD VIEW moves the edge: with "Claude work" beside the other two the
     page is 962px wide at its narrowest (measured, a four-digit total), and a
     six-digit total adds ~15px. The two-view edge above still holds. */
  @media (max-width: 900px) {
    .window-bar { flex-wrap: wrap; }
  }
  @media (max-width: 990px) {
    .window-bar:has(.provider-seg button:nth-child(3)) { flex-wrap: wrap; }
  }
  .window-bar-label { font-size: 12px; color: var(--muted); text-transform: uppercase;
    letter-spacing: .04em; font-weight: 600; }
  .window-bar-total { font-size: 14px; font-weight: 650; font-variant-numeric: tabular-nums; }
  /* --- THE PHONE'S WINDOW CONTROL: a chip, and the sheet it opens -----------
     NOT IN THE PHONE BLOCK AT THE FOOT OF THIS SHEET, and that is deliberate
     rather than an oversight: the chip and the sheet are RENDERED only at
     phone width ("renderWindowBar" branches on "phoneViewport()", the same
     "matchMedia" question the block below asks in CSS), so gating their looks
     on the media query as well would be the same condition spelled twice —
     and the second copy is the one that drifts. What IS in that block is the
     header's own arrangement, which applies to markup the desktop also has.

     ELEVEN STOPS IS A MENU, NOT A TOOLBAR at 393px: the eleven-button scale
     measured 475px of content in a 367px box, so seven of its stops were
     reachable only by a blind sideways swipe. The chip says which window is
     on and opens a bottom sheet with the stops as rows a thumb can hit. */
  .window-chip {
    display: flex; align-items: center; gap: 6px; white-space: nowrap;
    background: var(--panel2); border: 1px solid var(--border); color: var(--fg);
    border-radius: 999px; padding: 3px 10px; font: inherit; font-size: 12px;
    font-weight: 600; cursor: pointer;
  }
  .window-chip:hover { border-color: var(--accent); }
  /* The same ring the live panel's twisty carries, at the POSITIVE offset that
     control cannot use (it sits in a box that clips; this one does not). */
  .window-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .window-chip-caret { color: var(--muted); font-size: 10px; }
  /* Over the expanded panel (100) and under the agent sheet (200) and the
     search palette (210) — ⌘K can be pressed with this open, and the palette
     is then the thing on top. */
  .wpick-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .5); z-index: 150; }
  /* A BOTTOM SHEET, because the control that opens it is at the top of a screen
     held at the bottom: rows within a thumb's reach beat rows under the chip.
     It caps at 82vh and scrolls inside itself.
     RE-MEASURED IN THE FIX ROUND, and the number it replaces was ~15% low:
     eleven rows plus the two headings and the metric toggle is 598px on the
     running page (natural 597, rendered 598.3 at 393x852), not the ~520 first
     recorded here. The clause that hung off that figure is re-derived from the
     real one rather than left standing: 598.3 is 82% of 730, so the CAP BINDS
     ON ANY VIEWPORT SHORTER THAN ~730 CSS px — which is not "a small phone in
     landscape" but every phone in landscape, an iPhone SE in portrait (667),
     and a split-screen window (measured at 393x420: the sheet renders 344px,
     scrolls inside itself, and leaves a 76px strip of scrim). At 852 it does
     not bind: 82vh is 699. */
  .wpick {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 151;
    max-height: 82vh; overflow-y: auto; padding: 14px 12px 22px;
    background: var(--panel); border-top: 1px solid var(--border);
    border-radius: 14px 14px 0 0; box-shadow: 0 -12px 40px rgba(0, 0, 0, .45);
  }
  .wpick-head { color: var(--muted); font-size: 11px; text-transform: uppercase;
    letter-spacing: .06em; font-weight: 600; margin: 0 0 6px; }
  /* THE FIRST HEADING CARRIES THE WAY OUT. Escape needs a keyboard and the scrim
     needs somewhere to tap that the sheet is not covering — on a 393x420
     split-screen viewport the sheet's 82vh cap leaves a 76px strip, which was
     the whole of the dismiss target. The ✕ is 44px square (the guideline this
     sheet's own rows are sized against) and the negative margin is what stops a
     44px control from costing the sheet 44px of height: in a flex row an item's
     outer size is its MARGIN box, so -6px a side means the heading row is 32px
     and the button overhangs 6px each way.
     RE-CUT IN THE FINAL ROUND, FROM +-16px, AND THE NUMBER IS A CLEARANCE. At
     -16 the margin box was 12px, the row stayed as short as its 16.5px text —
     and the button's own box ran 13.7px past the row, 4.7px INTO the first
     window in the list (measured at 393x852: ✕ 255-299, "Since the weekly
     reset" from 294.3). The list is painted after the heading, so the row won
     the overlap and the bottom 4.7px of the ✕ was dead — a 44px target that
     answers on 39. There are only 9px under the row to overhang into (6px of
     heading margin + the ".seg"'s own 3px inset), so the overhang has to be
     small: at -6 the ✕ spans 262.8-306.8 and the first row starts at 309.8, 3px
     clear, with the glyph still centred on the heading beside it (which is what
     "align-items: center" promises and an asymmetric cut would break). It costs
     the sheet 15.5px; see the height note above. */
  .wpick-head-row { display: flex; align-items: center; justify-content: space-between; }
  .wpick-close {
    background: none; border: 0; color: var(--muted); cursor: pointer;
    font: inherit; font-size: 15px; line-height: 1;
    width: 44px; height: 44px; margin: -6px -12px -6px 0;
  }
  .wpick-close:hover { color: var(--fg); }
  .wpick-close:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  /* Every heading after the first needs air above it; the first must not have
     any, or the sheet opens with a gap over its own title. ".seg" rather than
     ".wpick-list" since the provider switch joined the sheet: there are now two
     such headings ("Show" over the metric toggle, "Data" over the provider
     switch) and the second follows a ".seg" that is not the window list. The
     list is itself a ".seg", so the original case is unchanged. */
  .seg + .wpick-head { margin-top: 16px; }
  /* THE ROWS ARE A ".seg", on purpose: "button.active" is the page's own
     "this one is on" (the desktop scale, the tab strip, the metric toggle all
     read that way, and so do the tests), so the picker inherits the state
     styling rather than inventing a second vocabulary for the same fact. What
     it changes is the axis and the hit area. */
  .wpick-list { flex-direction: column; align-items: stretch; gap: 1px; }
  .wpick-list button { text-align: left; padding: 10px; font-size: 13.5px; }
  .wpick-list button.active { font-weight: 650; }
  .wpick-metric button { padding: 8px 14px; font-size: 13px; }
  /* Recent usage + Delegation share one row and match heights: align-items
     stretch grows the shorter card to the taller. Collapses to a stack when the
     two would get too narrow side by side. gap:16px (not "0 16px") so the
     stacked mobile fallback keeps the same 16px rhythm vertically too, instead
     of the panels touching. Its own margin-bottom is the ONLY vertical space
     down to the tabs section below — the .panel children have their margin
     zeroed (see below) so nothing stacks on top of it. */
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
    align-items: stretch; margin-bottom: 16px; }
  @media (max-width: 1100px) { .row2 { grid-template-columns: 1fr; } }
  /* Top row (layout 1D): LIVE beside the by-model chart, equal height. Same
     gap/margin-bottom rationale as .row2 above — one 16px rhythm for every gap
     in the overview, horizontal or vertical, top-of-page or between rows. */
  .row-top { display: grid; grid-template-columns: 1fr 1fr; gap: 16px;
    align-items: stretch; margin-bottom: 16px; }
  /* A FLOOR AND A CAP THAT ARE THE SAME NUMBER, which is what this rule and the
     live panel's "max-height" below add up to, and it replaced the plain
     "min-height: 420px" that stood here.
     The floor's original job was to stop a quiet afternoon (one session and a
     subagent is ~325px) from shrinking the by-model chart beside it. It now also
     has to be a number the chart can be sized against BEFORE it is inserted
     ("chartFillHeight", chartwidth.ts, can only correct an estimate, not invent
     one): against a floor alone the estimate is a guess about how much live text
     there happens to be this minute — wrong on every quiet day, and wrong is a
     rebuild of the panel on every render and every 60s refresh. Capping the live
     panel at the same variable makes the row 460 in every state that matters,
     so the estimate is arithmetic.

     STILL A FLOOR RATHER THAN A HEIGHT, and that is the difference between a
     tight fit and an overlap. A definite height cannot be exceeded, only
     overflowed: at a narrow split the text around the chart takes 244-331px,
     the chart cannot go under its own 220 floor, and a panel needing 464-551px
     would have hung out of a 460px row and over the limits block. As a minimum,
     the row simply grows those few px on the rare states that need it.

     WHAT IT COSTS: a quiet afternoon's row is 460 rather than 420, +40px on
     everything below. The chart spends all 40. Not applied to the stacked
     layout, where neither panel is holding the other up. */
  @media (min-width: 1101px) { .row-top { min-height: var(--row-top-h, 460px); } }
  /* No live panel (nothing beating, or it hasn't arrived yet — repaintLive
     prepends into this row): the chart is the ONLY child and takes the whole
     row rather than sitting in half of one beside a gap. :has() so the row
     corrects itself the moment the panel is inserted or removed, without a
     re-render. */
  .row-top:has(> :only-child) { grid-template-columns: 1fr; }
  /* The one cost of pairing two variable-height panels: a burst of sessions
     would otherwise stretch the row — and with it the chart — to whatever LIVE
     is that minute. It scrolls inside itself instead. It only applies where the
     pairing exists: on a narrow screen the row is a stack and the panel is free
     to be as tall as it likes.

     STILL 460 AFTER THE RENDERER (live-uniform PR 4), AND THE PROMISE THIS CAP
     USED TO CARRY IS RETIRED RATHER THAN RESTATED. It read "generous enough that
     the common 2-4 sessions never reach it". That is no longer true and cannot
     be made true at any cap worth paying for, so it goes.

     MEASURED, this branch, real sentences from the drawn corpus at the default
     depth of 8, 1600x1000 desktop:

         sessions      1     2     3     4     6     8
         panel       418   490   563   637  1050  1331
                    fits  SCROLL ...

     The panel scrolls at TWO. The campaign's plan predicted exactly this ("three
     sessions at the default then exceed the cap on their own, so the panel's
     ordinary state becomes a scroll box") and required this constant to be
     decided rather than defaulted. The decision is: ACCEPT THE SCROLLER.

     WHY NOT RAISE IT. Holding four sessions needs ~640px, +180px on the row that
     sets where everything below it starts — a permanent cost to every reader at
     every moment, to buy the minority of minutes when four sessions are live AND
     all of them are talking. The reader who wants the old density has a better
     lever than a constant: the depth switch in the panel head goes to 2.

     WHAT THE RENDERER DID *NOT* COST, measured as an A/B so it is a comparison
     rather than an assertion — one fixture of identical ONE-LINE sentences,
     driven against the shipped build on :8787 and this branch on :8798:

         sessions      1     2     3     4     5     6     7     8
         before      418   418   418   463   560   657   753   850
         after       418   418   418   418   445   519   592   666

     Per line of text the rows got SHORTER, and the mechanism is this rule's own
     predecessor: under "-webkit-line-clamp: 2" on a "-webkit-box" a one-line
     sentence still occupied two lines of height — 42px per ".live-say" before
     against 19px after. So the scrolling above is bought by sentences that are
     genuinely longer now, not by the renderer wasting space.

     ON THE TWO FIGURES THAT LOOK LIKE THEY DISAGREE: 418 is the panel's
     clientHeight and 420 its border-box — the 2px is this panel's own border, so
     a row held open to 420px reports 418 of usable content. At the cap the same
     2px makes it 458 against 460.

     THE CAP IS NOW THE SAME VARIABLE THE ROW'S FLOOR READS rather than a second
     spelling of 460, so the drag that moves "--row-top-h" moves this with it and
     there is no number to keep in sync. It is the CAP half of the pair described
     up at ".row-top": the floor stops the row shrinking below 460 and this stops
     LIVE stretching it above — a length rather than a percentage, because the
     row's height is no longer definite and a percentage of an indefinite height
     computes to "none", which is the cap not existing at all. */
  .row-top .live-panel { max-height: var(--row-top-h, 460px); overflow-y: auto; }
  @media (max-width: 1100px) {
    .row-top { grid-template-columns: 1fr; }
    .row-top .live-panel { max-height: none; overflow-y: visible; }
    /* Stacked: there is no ratio to drag, and the handle would be a 16px sliver
       between two full-width panels. The custom properties set on the row by
       split.ts are simply never read down here. */
    .split-handle { display: none; }
    /* Nor a height: down here the row is two content-sized panels, one above the
       other, and "--row-top-h" is not read by any rule. Hidden rather than
       removed, so a window dragged back over the breakpoint has its divider
       again without waiting for a render. Its 16px goes back to being the row's
       own margin, which the rule below only zeroes in the desktop query. */
    .row-handle { display: none; }
  }
  /* THE DRAGGABLE SPLIT (split.ts). The divider is a real grid item in a third,
     fixed-width column, so the row's gap goes to 0 and the handle IS the gap —
     one 16px rhythm either way. Only inside the desktop query: the fractions are
     custom properties precisely so the stacked layout above can ignore them,
     which an inline grid-template-columns could not have allowed. The fallbacks
     make the rule correct on its own if a class is ever set without them. */
  @media (min-width: 1101px) {
    /* The 16px is SPLIT_HANDLE_PX in split.ts and CHART_COLUMN_GAP in
       chartwidth.ts — three spellings that must agree, because the handle
       REPLACES the row's gap (hence gap:0) and the chart's width estimate is
       only unchanged while it costs exactly what that gap did. The sheet is a
       template literal but is written as literal CSS, so this one stays a
       number and the other two carry the pointer back here. */
    .row-top.is-split { gap: 0;
      grid-template-columns: var(--split-a, 1fr) 16px var(--split-b, 1fr); }
  }
  /* The hit area is the whole 16px column; the visible line is 2px in the middle
     of it, so the divider reads as the gap it replaced until you approach it. */
  .split-handle { cursor: col-resize; position: relative; align-self: stretch;
    touch-action: none; }
  .split-handle::before { content: ""; position: absolute; top: 0; bottom: 0;
    left: 50%; width: 2px; transform: translateX(-50%); border-radius: 1px;
    background: transparent; transition: background .12s ease; }
  .split-handle:hover::before { background: var(--border); }
  .split-handle.dragging::before { background: var(--accent); }
  /* KEYBOARD FOCUS GETS THE ACCENT RING, like every other operable focusable in
     this sheet (.tl-click, .srow). It cannot be the hover treatment: --border on
     --bg is 1.46:1, under the 3:1 a focus indicator owes, and it is the same
     colour as the two panel borders 8px either side — measured, it read as a
     third decorative line rather than as focus. */
  .split-handle:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  .split-handle:focus-visible::before { background: var(--accent); }
  /* THE DRAGGABLE ROW HEIGHT (rowheight.ts), the same divider turned 90 degrees:
     it sits AFTER the row rather than inside it, spans the page, and REPLACES
     the row's 16px bottom margin — so the rhythm between the top row and the
     limits block is 16px whether the divider is there or not. The 16 is
     ROW_HANDLE_PX in rowheight.ts, which carries the pointer back here.
     Only in the desktop query, because that is where the row has a height at
     all; below 1101px the handle is hidden above and the margin comes back. */
  @media (min-width: 1101px) {
    .row-top.is-row-sized { margin-bottom: 0; }
    /* AND THE PANEL BELOW GIVES UP ITS OWN TOP MARGIN, which is not a second
       helping of the same rule. Those two 16s used to COLLAPSE into one gap;
       the handle between them is a box, and a box between two margins stops
       them collapsing — measured 32px of gap under the row, where every other
       gap on this page is 16. */
    .row-handle + .panel { margin-top: 0; }
  }
  /* Same treatment as .split-handle, on the other axis: the hit area is the
     whole 16px band, the visible line is 2px through the middle of it, and the
     line only appears on approach so the divider reads as the gap it replaced. */
  .row-handle { height: 16px; cursor: row-resize; position: relative;
    touch-action: none; }
  .row-handle::before { content: ""; position: absolute; left: 0; right: 0;
    top: 50%; height: 2px; transform: translateY(-50%); border-radius: 1px;
    background: transparent; transition: background .12s ease; }
  .row-handle:hover::before { background: var(--border); }
  .row-handle.dragging::before { background: var(--accent); }
  .row-handle:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  .row-handle:focus-visible::before { background: var(--accent); }
  /* THE LIMITS BLOCK (layout 1D): one panel, three or four columns, full width under
     the top row. Three readings from one snapshot, so one border and one
     heading — see renderLimits in webclient.ts, which also documents why the
     three chart KEYS did not merge with them.
     The third column is wider: 5-hour and Codex are flat gauges, Fable draws
     no underlay, while weekly carries up to 169 hourly buckets of a full week
     and is the one that reads worse narrow. */
  .limits-panel .limit-cards { grid-template-columns: 1fr 1fr 1.35fr;
    gap: 0; margin: 0; }
  .limits-panel.has-codex .limit-cards {
    grid-template-columns: 1fr 1fr 1.35fr 1fr;
  }
  .limits-panel.has-codex-both .limit-cards {
    grid-template-columns: 1fr 1fr 1.35fr 1fr 1fr;
  }
  /* Under opencode the wide third column has nothing to be wide FOR: no card on
     that side draws a chart, so the 1.35fr held an n/a placeholder while the
     one card with content sat in a 1fr beside it. Measured at 1400px before
     this rule: the gauge got ~400px and wrapped its notes, with ~940px of blank
     placeholder next to it. Equal thirds instead.
     NOTE the attribute selector out-specifies the plain .limits-panel rules in
     the two media queries below, so it is repeated in both -- without that it
     would hold three columns onto a 1100px screen and one column onto a phone. */
  .limits-panel[data-provider="opencode"] .limit-cards {
    grid-template-columns: 1fr 1fr 1fr;
  }
  /* A card here is a COLUMN, not a box: no border of its own, no background,
     just a rule between it and the next. This is the ONLY place a .limit-card
     is styled — see .limit-cards above for why there is no base variant. */
  .limits-panel .limit-card { padding: 2px 0 0; }
  .limits-panel .limit-card + .limit-card { border-left: 1px solid var(--border);
    padding-left: 18px; margin-left: 18px; }
  .limits-panel .limit-chev { display: none; }
  @media (max-width: 1100px) {
    .limits-panel .limit-cards,
    .limits-panel[data-provider="opencode"] .limit-cards,
    .limits-panel.has-codex .limit-cards { grid-template-columns: 1fr 1fr; }
    /* Two columns: the divider belongs to the second of each PAIR, and the
       cards on the second row need a rule above them instead. */
    .limits-panel .limit-card:nth-child(odd) { border-left: 0; padding-left: 0;
      margin-left: 0; }
    .limits-panel .limit-card:nth-child(n+3) { border-top: 1px solid var(--border);
      padding-top: 14px; margin-top: 14px; }
  }
  /* THE PHONE STRIP. One column, and each card collapses to the line you came
     for: its number, its curve as a 34px spark, and its verdict. Everything
     else — the key, the estimate line, the rate line — opens on tap
     (the data-open attribute, set by the one delegated listener in
     renderLimits).
     Three full cards is ~1050px on a 393pt screen, which puts the third one
     two screens down; this is ~380px for all three. */
  @media (max-width: 560px) {
    .limits-panel .limit-cards,
    .limits-panel[data-provider="opencode"] .limit-cards,
    .limits-panel.has-codex .limit-cards { grid-template-columns: 1fr; }
    /* A FIXED first column, not auto: each card is its own grid, so an auto
       column is sized by that card's own number and "15% used" / "~17% used" /
       "45% used" start their sparks at three different x positions. Measured in
       the page at 393px (20px/700 + a 10px unit, tabular-nums), widest first:
       "~100% used" 87.2px on the Fable card, "99.9% used" 80.3px, "94% used"
       61.4px. So 88px, and the binding case is the Fable card's "~", not the
       decimal — the 84 this replaces did not fit "~100% used" either.
       "99.9% used" is the widest the weekly card's one-decimal reading can
       reach BECAUSE interpolateGaugePct returns null at a reported 100 rather
       than clamping there; if that ever becomes a clamp, the string is
       "100.0% used" at 93.2px and this column is 5px short.
       A Codex card past its reset reads "100% last" at 68.2px (measured at
       360px); its first wording, "100% before reset", was 109.6px. */
    .limits-panel .limit-card { display: grid;
      grid-template-columns: 88px 1fr 14px; column-gap: 10px;
      row-gap: 2px; align-items: center; cursor: pointer; }
    /* Both halves of the divider swap direction here, and they have to be set
       on the SAME selector that set them: the sibling-combinator rule above is
       more specific than a plain .limit-card, so resetting border-left there
       left the middle card indented under its own vertical rule. */
    .limits-panel .limit-card + .limit-card { border-left: 0; padding-left: 0;
      margin-left: 0; border-top: 1px solid var(--border);
      padding-top: 12px; margin-top: 12px; }
    .limits-panel .limit-top { grid-column: 1 / -1; }
    .limits-panel .limit-pct { grid-column: 1; margin: 2px 0; font-size: 20px;
      white-space: nowrap; }
    .limits-panel .limit-pct .unit { font-size: 10px; }
    /* .when-wrap, not .when: whenChart returns the WRAPPER (the svg plus the
       HTML axis row under it), and that wrapper is the card's child. Placing
       the svg would have placed nothing and left the wrapper to auto-flow. */
    .limits-panel .when-wrap, .limits-panel .limit-track { grid-column: 2; }
    .limits-panel .recent-legend, .limits-panel .limit-note { grid-column: 1 / -1; }
    .limits-panel .limit-chev { display: block; grid-column: 3; grid-row: 2;
      color: var(--muted); font-size: 11px; text-align: center;
      transition: transform .15s ease; }
    .limits-panel .limit-card[data-open] .limit-chev { transform: rotate(180deg); }
    /* Collapsed: the verdict line survives (it is the reading), the rest waits.
       :has() rather than a class on the note, because paceNotes builds that
       line in two different shapes and the pill is what both of them carry. */
    .limits-panel .limit-card:not([data-open]) .recent-legend,
    .limits-panel .limit-card:not([data-open]) .limit-note:not(:has(.pace-pill)):not(.reset-note)
      { display: none; }
    /* The spark. .when carries its own height attribute and draws with
       preserveAspectRatio:none, so a CSS height just squashes the curve — which
       is what a spark IS. The axis is not inside it (it is the sibling HTML row
       of the same wrapper), so it does not squash with it: eight day letters
       under a 34px trace is a chart pretending to be readable, and it goes. */
    .limits-panel .limit-card:not([data-open]) .when { height: 34px; }
    .limits-panel .limit-card:not([data-open]) .when-axis { display: none; }
    /* The label stays while the calibration form is open here, unlike on the
       desktop columns (see the rule this undoes): a stacked card is 366px at
       390px of viewport, and label (106.3) + gap (8) + form (181.4) is 295.7,
       so the row holds both. Measured one line at 390, 375, 360 and 320 — but
       320 is a 296px card, i.e. it clears by 0.3px, which is luck rather than
       design: anything added to the form wraps the label there and costs ~17px
       of card height while the form stands. It is worth more here than the
       space is — collapsed, the label is the only thing naming the row the
       reader is typing into.

       BOTH halves of the desktop rule have to come back, not just the display:
       with the label restored there are two flex items again, and the pinning
       that keeps the form under the badge on a narrow column would instead pull
       the label away from the card's left edge and bunch the pair on the right.
       space-between is what the header uses in every other state. */
    .limits-panel .limit-top:has(.cal-input) { justify-content: space-between; }
    .limits-panel .limit-top:has(.cal-input) .limit-label { display: block; }
  }
  /* Grid items' own margins don't collapse with the row or with each other, so
     the .panel default margin (16px 0, meant for standalone block-flow
     stacking elsewhere on the page) would double up with the gap/margin-bottom
     above. Zero it here — row-top's and row2's own 16px handle all spacing for
     these two rows, matching main's 16px top padding above them. */
  /* min-width:0 is insurance for the charts inside these tracks: a grid item's
     automatic minimum size is its CONTENT's min-content width, so an engine that
     doesn't fold the SVG's percentage max-width into intrinsic sizing would let
     a wide chart push its own column past 1fr and the whole page into horizontal
     scroll. The charts lay themselves out to fit (see chartWidth in
     chartwidth.ts), so this should never bind — it just makes "should" not the
     only thing standing between the page and a scrollbar. */
  .row-top > .panel, .row2 > .panel { margin: 0; min-width: 0; }
  .series-head { display: flex; justify-content: space-between; align-items: center;
    gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  /* The by-model panel's four window stats, as ONE line in the head instead of
     a four-tile row under the chart. margin-left:auto pins them to the right of
     the flex row whatever else is in it, so they sit beside the title with the
     Expand button still last.
     THE STRIP SHRINKS, IT DOES NOT WRAP. The head wraps, and a 303px strip no
     longer fits beside the title somewhere under a 668px panel — so it dropped
     to a second line and took the head from 22px to 49.5px at every viewport
     from ~1101 to ~1350px (measured: 518-568px of panel). TWO declarations are
     needed and neither alone is enough. min-width:0 + ellipsis let the strip
     shrink past its content once it is on the line; but flex LINE-BREAKING is
     decided on the hypothetical main size, BEFORE any shrinking, so on its own
     it changes nothing — measured, still 49.5px. flex-wrap:nowrap on a head
     that HAS a strip is what keeps them on one line; the title and the Expand
     button cannot shrink below their own content, so the squeeze lands on the
     strip's tail, which is the part that matters least. Scoped with :has() so
     the concurrency panel's head — same class, title and button only — keeps
     the wrapping it has always had.
     The title is pinned at flex:none in the same breath, and measurement is why:
     with only the nowrap it stopped WRAPPING and started SHRINKING instead —
     "By model over time" squeezed to 135px and broke over two lines, which is
     the same 39px head by another route. Nothing else in the head can give, so
     the strip is the only thing that shrinks, which is the intent. */
  .series-head:has(.series-stats) { flex-wrap: nowrap; }
  .series-head:has(.series-stats) > h2 { flex: none; }
  .series-stats { margin-left: auto; color: var(--muted); font-size: 11px;
    font-variant-numeric: tabular-nums; min-width: 0; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; }
  .series-stat { cursor: help; white-space: nowrap; }
  /* The hover readout: ONE reserved line above the chart (min-height, so an
     empty one still holds its space and the chart never moves under the
     pointer), single-line and ellipsised rather than wrapping — a two-line
     readout would reflow the panel on every column. */
  .series-readout { color: var(--muted); font-size: 11px; margin: 0 0 2px;
    min-height: 15px; line-height: 15px; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
  .series-note { color: var(--muted); font-size: 11px; margin: 8px 0 0; }
  /* THE CHART IS A BLOCK, and this is arithmetic rather than taste: an SVG is
     inline by default, so it sits on a text baseline and the line box around it
     is ~5px taller than the chart — 5px of nothing under every plot, and 5px
     that "chartFillHeight" (chartwidth.ts) cannot see, because it adds up the
     children's own boxes and the gap belongs to the line box between them. With
     the gap gone the panel's measured height is what its children add up to, to
     within the pixel the fill's own floor gives up, which is what lets the row
     hold a panel of the height it asked for. */
  .series-chart { display: block; }
  /* Trailing region where remote-host rows are still arriving (see PR 1). */
  .series-fresh { fill: var(--muted); opacity: .1; }
  /* The hours this account normally does not work, from the weekly
     projection's own model — same mark and same weight as the limit cards'
     burn-up charts, so "night" looks like night on every chart on the page.
     THE .05 IS A SECOND COPY of DARK_OPACITY (webclient.ts), which the
     burn-up charts set as an attribute. It cannot be interpolated in — this
     sheet is a template literal with no import of that module — so the two are
     kept in step by hand: change one, change the other in the same sitting. */
  .series-dark { fill: var(--fg); opacity: .05; pointer-events: none; }
  /* The hover surface and the crosshair it drives. A transparent fill is
     PAINTED, which is what makes the empty plot hit-testable at all (fill:none
     is not); the crosshair itself must never take a hover, or it would swallow
     the very column it is marking.
     NO opacity declaration here, deliberately: the crosshair is shown and
     hidden by its own presentation ATTRIBUTE, and a CSS declaration outranks a
     presentation attribute — an opacity rule in here would pin the line
     permanently visible at whatever this file says. */
  .series-hit { fill: transparent; }
  .series-cross { stroke: var(--fg); stroke-width: 1; pointer-events: none; }
  /* PR 2 burn-rate overlay: a smoothed $/h (or tokens/h) line drawn over the
     stacked columns on its own right-hand axis, plus a dotted pace reference. */
  .series-burn { fill: none; stroke: var(--fg); stroke-width: 1.6;
    stroke-linejoin: round; stroke-linecap: round; opacity: .85; }
  /* The still-filling tail of the burn line: dimmed + dashed, matching the
     freshness shading, since its trailing value is depressed while rows land. */
  .series-burn-filling { opacity: .3; stroke-dasharray: 3 3; }
  .series-pace { stroke: var(--fg); stroke-width: 1; stroke-dasharray: 3 3; opacity: .55; }
  .series-axis-r { fill: var(--muted); font-size: 9px; }
  /* Day furniture on a fine grid (bucket ≤ 60 min): a midnight rule, the
     weekday over each day's columns, and hour ticks on a second line. */
  .series-daysep { stroke: var(--border); stroke-width: 1; }
  .series-dayname { fill: var(--muted); font-size: 10px; font-weight: 600; }
  .series-hourtick { fill: var(--muted); font-size: 9px; }
  .series-pace-lbl { fill: var(--muted); font-size: 9px; }
  /* The cumulative weekly-budget overlay that replaces the burn line on any
     window the weekly gauge can anchor (see drawWeeklyPctOverlay): the line
     itself, the even-burn diagonal it is judged against, the shading between
     them, and the dashed rule where a weekly reset falls inside the window. */
  .series-cum { fill: none; stroke: var(--fg); stroke-width: 1.7;
    stroke-linejoin: round; stroke-linecap: round; opacity: .9; }
  .series-cum-filling { opacity: .3; stroke-dasharray: 3 3; }
  .series-even { stroke: var(--fg); stroke-width: 1; stroke-dasharray: 3 3; opacity: .45; }
  /* The only text on either chart drawn INSIDE the plot rather than in a
     margin, so it needs the panel colour knocked out behind it — over a run of
     stacked columns the bare glyphs are unreadable. */
  .series-even-lbl { fill: var(--muted); font-size: 9.5px;
    stroke: var(--panel); stroke-width: 3.5px; paint-order: stroke; }
  /* Time spent ahead of an even burn — the only mark on the chart that is a
     judgment, hence the danger hue, kept faint enough to read the columns
     through. */
  .series-ahead { fill: var(--danger); opacity: .14; stroke: none; }
  .series-seam { stroke: var(--warn); stroke-width: 1; stroke-dasharray: 2 3; opacity: .75; }
  /* The overlay sits ON TOP of the columns, whose <title> tooltips are the only
     way to read a bucket's per-model split — so none of its marks may swallow a
     hover. The shading is the one that would hurt: it covers whole runs of the
     plot, and it is the mark carrying the least information. */
  .series-cum, .series-even, .series-even-lbl, .series-ahead, .series-seam {
    pointer-events: none; }
  /* The stat tiles under the chart reuse the .card system but sit tighter.
     auto-fit: one 4-across row in the wide main column, 2×2 on small screens. */
  .stat-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 8px; margin-top: 10px; }
  .stat-row .card { min-width: 0; padding: 8px 10px; }
  .stat-row .card .big { font-size: 16px; }
  /* Per-parent one-line takeaway under each delegation bar (own vs delegated). */
  .deleg-take { font-size: 11px; margin: 2px 0 12px 0; }
  /* The delegation bars carry no click-through, so drop renderRecent's hover cue. */
  .deleg-panel .pm-row:hover .pm-label { color: var(--muted); }
  tbody tr.group-row { font-weight: 600; }
  tbody tr.group-row .twisty { color: var(--fg); }
  /* Hover last, and at least as specific as the group-row rule above —
     otherwise an equal-specificity tie leaves group twisties with no hover. */
  .twisty:hover, tbody tr.group-row .twisty:hover { color: var(--accent); }
  .pill.count { font-variant-numeric: tabular-nums; }
  /* LIVE panel (live-agents PR 2): one row per beating session, grouped by
     host, above everything else on the overview. Rows are dense on purpose —
     six open sessions across two machines have to fit without pushing the
     usage limits below the fold. */
  .live-panel { margin-top: 0; }
  .live-host { display: flex; align-items: baseline; gap: 8px; margin: 10px 0 4px; }
  /* The first host header sits right under the panel heading, so it needs no
     top gap. NOT :first-of-type — the panel head is the first div in here, so
     that never matched a .live-host at all. */
  .live-panel .panel-head + .live-host { margin-top: 0; }
  /* The reaper note: muted and easy to ignore while the sweep is healthy, which
     is nearly always. It carries no background in that state on purpose — a
     host header is not a place for a chip that reads as a status every time you
     glance at the panel. The warn variant is the exception it exists for. */
  .live-reaper { font-size: 11px; color: var(--muted); cursor: help;
    font-variant-numeric: tabular-nums; }
  /* NOT the shared .warn class (no backticks in here — this whole sheet is a
     template literal): that one is a block banner (12px margins, its
     own padding and font size) and reusing it inline shoved the host header
     around. Own modifier, pill-shaped, same palette. */
  .live-reaper.alarm { color: var(--warn-fg); background: var(--warn-bg);
    border: 1px solid var(--warn); border-radius: 999px; padding: 1px 7px; }
  /* THE PHONE'S REAPER CHIP AND THE LINE IT OPENS (phone campaign PR 5). A
     healthy report is a whole wrapped line of the host header at 393px, and the
     header is chrome above the first live row — so at that width the report
     collapses to the word, and the tap reveals what a phone could never hover
     for. Rendered only when "renderLivePanel" was called narrow, which is why
     the looks are here and not in the media block: one condition, asked once,
     in the renderer. "cursor: help" on the base rule is a hover cue on a
     control that is now tapped, so it is overridden back to a pointer. */
  /* THE PAIR IS THE TWISTY'S IDIOM, at this control's own numbers: the chip's
     text box is 34 x 17px, which is under the 24px WCAG 2.2 floor on the short
     axis, on a control that exists only on the device with no pointer. 5px of
     vertical padding takes the hit box to 34 x 26.5 and the negative margin hands
     the height straight back, so the host header stays the 21px line this PR cut
     it to — in a flex row the item's outer size is its MARGIN box.
     VERTICAL ONLY, and that is the twisty's bad-band lesson applied rather than
     restated: horizontal padding here would overhang into the 8px gap between
     this chip and the "synced host" caveat before it, and a hit box that reaches
     past its own text is how a control starts answering for its neighbour. The
     width is already over the floor, so there is nothing to buy. */
  .live-reaper-tap { background: none; border: 0; font: inherit; font-size: 11px;
    padding: 5px 0; margin: -5px 0; cursor: pointer; text-decoration: underline dotted;
    text-underline-offset: 3px; }
  .live-reaper-tap:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* A CLASS AND NOT THE "hidden" ATTRIBUTE, deliberately: "[hidden]"'s
     "display: none" comes from the UA sheet, so any class rule here that set a
     display would silently outrank it and the "closed" report would be open. */
  .live-reaper-full { display: none; }
  .live-reaper-full.open { display: block; color: var(--muted); font-size: 11.5px;
    line-height: 1.45; margin: 0 0 6px; }
  /* THE FAMILY BLOCK (live-nesting PR 2). A session and everything it delegated
     to is ONE node: .live-row still carries data-session — it is what
     swapLivePanel keeps across the 10s poll, and what the single click handler
     is bound to — but it is now a block container rather than the flex row
     itself. The session's own line is .live-parent inside it, with one
     .live-krow per subagent under that. */
  .live-row { border-radius: 6px; }
  /* Hover, the pointer and the title highlight belong to the ROWS, never to the
     block: hovering a child must not light the parent's title, and the gap
     between a block's rows is not a click target. PR 4's twisty sits INSIDE a
     row and therefore inherits this pointer — it is a control, not a link, and
     the cursor does not say so; its own hover colour and glyph do. */
  .live-parent, .live-krow { display: flex; align-items: baseline; gap: 8px;
    padding: 5px 6px; border-radius: 6px; cursor: pointer; }
  .live-parent:hover, .live-krow:hover { background: var(--panel2); }
  .live-parent:hover .live-title { color: var(--accent); }
  /* THE TWISTY (live-nesting PR 4): the per-session control that opens and
     closes the tree. Same glyphs as the idle fold's summary marker one level
     up — the same gesture should not look like a different one.

     A FIXED WIDTH, so ▸ and ▾ (which are not the same advance) cannot shift the
     dot and the project name half a pixel sideways on every toggle. Measured
     across a toggle at 1440px: the dot, the project name and the title hold
     their x to the pixel (0.00px of shift), because the glyph is centred inside
     a 12px box rather than sizing it. "flex: 0 0 auto" because ".live-main"
     clips: a control that shrank away on a narrow window would leave a
     collapsed block with no way to open it.

     IT OWNS THE FULL HEIGHT OF THE ROW, and that is the whole point of the
     negative margins. The glyph's own box is 15px inside a 32.5px row, so a
     press aimed at the twisty and landing 6px high used to miss the control,
     hit "[data-parent-row]" and NAVIGATE — a mis-click on a 12px target cost
     the reader the page they were on. "align-self: stretch" takes the height of
     ".live-main"'s content box (22.5px); the 5px padding then extends the box
     over the row's own padding band and the matching negative margin keeps that
     extension out of the layout, so the hit box is the row's full 32.5px while
     the row's height and every other cell's position are unchanged. It is not
     clipped away because ".live-main" clips to its PADDING box, which is what
     the mirrored "margin/padding" pair on that rule widens to the same 32.5px.
     Horizontal geometry is untouched by all of this: the padding is vertical
     only, so the 12px column the floor arithmetic below counts stays 12px.

     The cursor is the ROW's — ".live-parent" sets pointer on everything in it,
     and this control cannot be told from a link by the cursor. What tells them
     apart is the hover colour (the row lights its title, the twisty lights
     itself) and the glyph, which says "there is something folded here" in the
     same voice the idle fold uses. Restated locally so the control keeps a
     pointer if the row ever stops being a link. */
  .live-twisty { flex: 0 0 auto; width: 12px; font-size: 10px;
    align-self: stretch; display: flex; align-items: center; justify-content: center;
    padding: 5px 0; margin: -5px 0;
    color: var(--muted); cursor: pointer; user-select: none; }
  .live-twisty:hover { color: var(--fg); }
  /* THE KEYBOARD'S HALF OF THE HOVER ABOVE. "role=button" + "tabindex=0" made
     this focusable (see liveTwisty), and a focusable element with no ring is a
     control a keyboard reader can reach and cannot find — on a panel that
     repaints every 10s, "where am I" is asked constantly. The same ring every
     other scripted control on this page carries: ".tl-click", ".log-chip" /
     ".step-row" and ".split-handle" are all "2px solid var(--accent)".

     INSET, THOUGH — "outline-offset: -1px", which is ".split-handle"'s number
     rather than the other three's "1px", and it is measured rather than
     preferred. This control sits at the LEFT EDGE and the TOP EDGE of
     ".live-main", which clips ("overflow: hidden", and the phone block's
     mirrored padding/margin pair makes the clip exactly this element's box). At
     "+1px" the ring is drawn outside that box on both of those sides and is
     CUT: photographed at 393x852 in both themes, two of its four edges survived
     — the right and the bottom — which reads as a stray elbow rather than as
     focus. Inset by 1px the whole ring is inside the element and inside the
     clip, at both widths. ".split-handle" went negative for the same kind of
     reason (its own box is 3px wide). */
  .live-twisty:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  /* THE EMPTY SLOT: the same column on a session with no tree to open, which is
     what gives every parent row in this panel one left edge. It inherits the
     12px, the "flex: 0 0 auto" and the height-owning padding/margin pair above
     and overrides only what makes the base rule a CONTROL — it holds space and
     nothing else. See "liveTwistySlot" for why the column is unconditional.

     THE SAME IDIOM THE PROJECTS TREE ALREADY USES, down to the class suffix:
     ".twisty.empty" above, whose own comment says the slot exists "so labels
     line up whether or not a row can expand". That is this rule's argument too,
     and the two should be read together. They differ in one deliberate way —
     that one keeps an empty glyph node and hides it ("visibility: hidden"),
     this one emits no glyph at all, which keeps the character out of the text
     and accessibility trees rather than only off the screen.

     "pointer-events: none" hands a click in this column back to the row, which
     is a link; without it the slot would be a 12px dead zone at the start of
     every treeless row, and the base rule's hover would light a glyph that
     isn't there. NO "cursor" here on purpose: pointer-events makes this element
     unhittable, so its own cursor can never resolve — the row's pointer is what
     shows, which is what a link row should show. A "cursor: default" beside
     that would read as a deliberate "not a control" and be inert. */
  .live-twisty.empty { pointer-events: none; }
  /* THREE CELLS on the parent line (live-nesting PR 3), and only the first
     grows: who the row is, what qualifies it, and the numbers.

     WHO ACTUALLY WINS THE WIDTH, stated as the machine resolves it rather than
     as the intent. ".live-rail" is "flex: 0 0 auto" and settles first: it never
     grows and never shrinks. ".live-marks" has an AUTO basis, so it claims its
     full content width out of what is left BEFORE ".live-main" — whose basis is
     0 — sees a pixel. Main is therefore not the elastic winner by construction;
     it is the residue. Measured: a row carrying a long attention message gave
     the title 90px and the marks 703px.
     "max-width: 30%" is what makes the intended order true. Marks may claim its
     content up to about a third of the row and no further, so main's share is
     bounded BELOW instead of being whatever the marks left over.

     The number is the narrowest supported window's arithmetic rather than a
     round one, and it is now ONE floor, because every parent row carries the
     twisty's 12px column — the control on a block with a tree, an inert slot of
     the same width on one without. It was two (294/309 flat, 314/329 nesting)
     while the column was conditional; the nesting pair was the binding one, so
     making the column unconditional does not move which case decides the cap.
     It does spend the flat row's slack, and that mattered — see the age below.

     Main has a hard FLOOR: the twisty column (12), the dot (8), a 12ch title
     (90.7), the model pill at its own ceiling (124.6), the age, "% ctx" and six
     8px gaps, with ".live-proj" contributing 0 because it can shrink away.

     THE AGE IS THE TERM THIS COMMENT ONCE GOT WRONG, and the gutter is what
     exposed it. It was written as "39-53, it is a variable string", which is
     "idle 7m" (37.9) and a little headroom — but the string this cell actually
     holds at its widest is "working 46m", measured 68.3px in this stack's
     -apple-system at 11px.

     THE UNIT IT GOT WRONG NEXT WAS THE WINDOW, and #111/#112 exposed that one.
     This arithmetic used to read "at 1100px this row has ~1006px of content",
     which was true while the panel WAS the page. The live panel is now one
     column of a draggable two-column row, so the width that decides everything
     below is the PANEL's, and dragging moves it without touching the window.
     Every figure here is stated against P, the panel element's own border-box
     width:

       row content = P − 34 (the panel's 16px padding and 1px border, twice)
                       − 12 (".live-parent"'s own 6px padding, twice)

     AND THE UNIT IT GOT WRONG AFTER THAT WAS P ITSELF, which is the correction
     this paragraph exists to carry. The first cut of this block wrote "a 1600px
     window at the default 50/50 split gives it ~780px" — half the window, with
     nothing taken off it. The live column is

       P = 0.5·(W − 64)

     the page's own 24px padding twice and the handle's 16px column (the same
     arithmetic split.ts states as CHART_COLUMN_GAP / SPLIT_HANDLE_PX), so a
     1600px window gives 768px and NOT 780. The derivation below then used 780
     to justify a cap, and 768 forty lines further down to describe the failure —
     the same block disagreeing with itself. It is 768 everywhere now, and the
     cap moved because of it.

     ONE APPROXIMATION IS ACCEPTED HERE AND IS NAMED RATHER THAN LEFT SILENT:
     ".row-top .live-panel" is "max-height: var(--row-top-h, 460px); overflow-y:
     auto", so a panel with more rows than fit draws a scrollbar (and a reader
     who has DRAGGED the row taller postpones that, without changing any of the
     width arithmetic here) — and a CLASSIC (non-overlay)
     scrollbar takes ~15px out of P before any of this arithmetic sees it. That
     is ~10px of main's share at the cap below, which is more than the ~4px of
     slack the cap leaves: on a machine set to "always show scrollbars", a full
     panel starts clipping ~20px of window earlier than the floor below says.
     Not corrected for, deliberately — the width is an OS setting (macOS default
     is overlay, which takes 0), it applies only while the panel overflows, and
     the failure it brings forward is a clip rather than an overlap.

     THE CTX TERM IS NEW, AND IT RAISES THIS FLOOR (live-row v3). "% ctx" left
     the rail for the age it qualifies, which costs main "100% ctx" (50.6px at
     11px) plus one more 8px gap — a real cost to the cell this whole change is
     feeding, paid deliberately: the rail gives back 8ch and a gap for it, and
     the figure is finally beside the thing it describes. So the floor is

       12 + 8 + 90.7 + 124.6 + 68.3 + 50.6 + 48 = 402.2

     The model pill is IN it: v3 drops that pill only while the tree is open, and
     a collapsed or treeless row — which keeps it — is the binding case. The
     attach chip is not, on the same footing as before: it is drawn only for a
     zmx session on a host with a ttyd.

     THE RAIL IS 83.1px NOW, not 329 — one 12ch track (see ".live-rail" below).
     With the marks at a cap of C, main survives while

       (1 − C)·(P − 46) − (83.1 + 16) >= 402.2

     the 16 being the row's two 8px cell gaps.

     WHICH IS WHERE 30% COMES FROM, RE-DERIVED RATHER THAN RE-COMMENTED. The old
     number was a function of the 329px rail and the old floor, and this change
     moved both, so it had to be worked again rather than inherited. Solving for
     the panel this layout must hold at — 768px, the live column of a 1600px
     window at the default split, whose row content is 722:

       C <= 1 − (402.2 + 99.1) / 722 = 0.306

     THIS IS THE STEP THAT SHIPPED WRONG. It was solved at 780 (row content 734)
     and gave 0.317, so the sheet carried "max-width: 31%" — a cap ABOVE its own
     ceiling at the default split, i.e. a rule that failed the case it was
     derived for. At the real 768 the ceiling is 30.6%.

     30% keeps 4.1px of slack under it (0.70·722 = 505.4 against a 501.3 floor).
     That is thinner than the ~5px the 1100px derivation left and it is what the
     equation supports; the next round number down would cost the tool tail ~7px
     at every width to buy main pixels it does not need. It is not loosened,
     because the marks cell is what clips the tail. Two more points on the same
     curve, P = 46 + 501.3/(1 − C): 40% needs 881.5px of panel, 32% needs 783.2.
     (Those two read "902px" and "773px" before this round — arithmetic written
     into a comment without being run. 773 is the 31% figure below, copied one
     line up.)

     THE PANEL FLOOR THIS IMPLIES IS ~762px, and it is DOCUMENTATION rather than
     a stop: 0.70·(P − 46) >= 501.3 gives P >= 762.1. A px floor on this column
     was considered and refused — the split's stops are fractions (SPLIT_MIN /
     SPLIT_MAX in src/split.ts) and width-unaware by construction, and a 560px
     floor at a 1280px window would cap the CHART under CHART_MIN_WIDTH (720),
     which is split.ts's own named failure mode. Below ~762px of panel this row
     clips its identity cell from the right, which is the designed failure: a
     cell may cut its own content, it may never draw on the cell beside it.

     "flex-basis: 0" on main, NOT "auto", and it is why the row cannot push
     itself wider than the panel. With an auto basis a long title makes the
     row's hypothetical width exceed the panel, which puts every cell into the
     SHRINK phase — and shrink factors scale by basis, so a zero-basis main
     absorbs none of it while ".live-marks" (auto basis, shrink 1) takes all of
     it. From a zero basis there is no shrink phase at all while the marks and
     the rail fit.

     "overflow: hidden" ON BOTH, and main's is the one that was missing. Main's
     children have floors of their own — a 12ch title minimum, a nowrap age and
     model pill — so below a certain width main's CONTENT stops fitting main's
     box, and with no clip it spilled straight out and painted over its
     neighbours: 77px of overlap at 1280px on a realistic row, 257px at 1100px,
     with "working 4m" rendered on top of "· inferred". The cap keeps that width
     off the supported range; the clip is what makes the failure BELOW it a clip
     rather than an overlap, and the age is what it eats.

     WHERE "below" IS has been wrong here twice, and both corrections are the
     same lesson. It first read ~868px, from the 39-53 age; with the real 68.3px
     age and the 329px rail it was ~1092px of WINDOW — i.e. the panel was
     clipping at the width it claimed to support, which is the clip that was
     actually found at 1100px. It is now ~762px of PANEL (the derivation above),
     because the rail lost 246px and the identity cell gained the ctx figure.
     The window that produces a 762px panel at the default 50/50 split is
     ~1589px wide (P = 0.5·(W − 64), above). So a 1600px laptop window — 768px of
     panel — clears the floor by ~6px, and it did NOT under the 31% cap this
     block shipped with: the same window was ~5px under. That is the honest
     reading: the floor is real, it is close, and the split can walk under it on
     purpose — every stop left of the default is under it, and the scrollbar
     named at the top of this block eats the 6px on its own.
     Clipping is the right failure for what the marks carry — a tool summary is
     120 characters of someone else's command line — and both cells clip from the
     RIGHT, which is why the append order inside each is a priority order (see
     liveRow).

     THE MIRRORED "padding/margin" PAIR is not spacing — it is what lets the
     twisty own the full height of the row. Main's box is 10px shorter than the
     row it sits in (the row's own vertical padding), and a cell that clips
     cannot hand a child a hit box taller than what it clips to. The padding
     grows main's PADDING BOX — the clip rectangle — to the row's full height,
     and the negative margin takes those same 10px back out of the layout, so
     nothing moves and no row gets taller. Vertical only: the horizontal clip,
     which is the part the arithmetic above is about, is untouched. */
  .live-main { display: flex; align-items: baseline; gap: 8px;
    flex: 1 1 0%; min-width: 0; overflow: hidden;
    padding: 5px 0; margin: -5px 0; }
  .live-marks { display: flex; align-items: baseline; gap: 8px;
    flex: 0 1 auto; min-width: 0; max-width: 30%; overflow: hidden; }
  /* The state dot: green and breathing while the session is working, a flat
     amber while it is idle. The pulse is the one animation on the page that
     means something — it is the only signal that this panel is live rather
     than another snapshot. */
  .live-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted);
    flex: 0 0 auto; align-self: center; }
  .live-dot.working { background: var(--accent2); animation: live-pulse 1.6s ease-in-out infinite; }
  .live-dot.idle { background: var(--warn); opacity: .65; }
  /* Red, at full opacity, and pulsing SLOWER than a working session's dot: this
     row is not busy, it is stopped and waiting for you, and a faster pulse
     would read as more of the same activity rather than as a demand. */
  .live-dot.needs-attention { background: var(--danger);
    animation: live-pulse 2.4s ease-in-out infinite; }
  @keyframes live-pulse {
    0%, 100% { opacity: .45; transform: scale(.8); }
    50% { opacity: 1; transform: scale(1); }
  }
  /* THE PROJECT NAME: capped, AND allowed to give way. It used to be nowrap
     "flex: 0 0 auto" with no ceiling at all — unbounded, unshrinkable width
     taken straight off the title beside it, and
     "acme-billing-reconciliation-v2", a stand-in for a real 30-character
     project name, measured 205px, more than the title's
     whole 12ch floor.
     The ceiling alone was not the fix: 20ch resolves against this cell's
     inherited 14px, which is 186.6px, so it cut that 205px name by 18px and left
     the row's floor exactly where it was. The SHRINK is what actually bounds
     it — with "min-width: 0" (flex items default to a min-content floor, which
     for nowrap text is the whole string) this cell can be squeezed to nothing,
     which is what takes it out of the row's hard minimum altogether.
     It shrinks WITH the title, not after it — flexbox distributes the squeeze
     in proportion to each item's content width, and there is no ordering to ask
     for. Measured on a row carrying both a 30-character project and a
     100-character title: at 1440px the title is 480px and this cell 182px; at
     1100px, 234px and 89px. What IS ordered is where each one stops — the title
     has a 12ch floor and this cell has none, so past the point where the title
     can give no more (~900px window) every further pixel comes out of here,
     down to zero.
     The ceiling stays anyway, for the opposite case — a wide window, where
     nothing shrinks and a long name would simply take the width. liveRow puts
     the untruncated path in the cell's tooltip, so neither cut loses anything. */
  .live-proj { font-weight: 600; white-space: nowrap; flex: 0 1 auto;
    min-width: 0; max-width: 20ch; overflow: hidden; text-overflow: ellipsis; }
  /* THE PROJECT, ONCE PER RUN OF CONSECUTIVE ROWS (live-row v3). Under "mini"
     three rows in a row read "claude-usage", at up to 20ch each, in the cell
     this whole change is trying to feed — it is the group's label, repeated per
     row. liveRow decides WHICH rows repeat (consecutive only, and never on a row
     whose title is also blank); this rule is what a repeat looks like.

     A CAP RATHER THAN "display: none", so the cell stays a flex item: the row
     keeps both of its 8px gaps and the title starts at the same x it would if
     the name were merely short. The text stays in the DOM too, which is what
     lets the phone block below take it back — a decision that has to be made per
     WIDTH, because down there the project IS the identity (the title moves to
     its own line and the model pill is hidden outright). "max-width: 0" and the
     inherited "overflow: hidden" mean nothing paints and no ellipsis is drawn:
     an ellipsis here would say "there is a name and you cannot read it", which
     is the opposite of what a suppressed repeat means. */
  .live-proj.repeat { max-width: 0; }
  /* Everything on the parent line that is a PILL is a fixed column now, and may
     not wrap: "Opus 5 (1M context)" breaking over two lines is what made the
     shipped row twice as tall as it needed to be, and a skill pill beside it
     would do it again. Written on ".pill" inside the row rather than on the
     model alone so the next pill added here inherits the rule instead of
     re-discovering the bug. */
  .live-parent .pill { white-space: nowrap; flex: 0 0 auto; }
  /* The ceiling on the model label. 20ch fits the longest one this dashboard
     actually renders ("Opus 5 (1M context)", 19) in full and ellipsises
     anything beyond it; the full string is in the pill's tooltip either way. */
  .live-model { max-width: 20ch; overflow: hidden; text-overflow: ellipsis; }
  /* THE ELASTIC CELL, as of live-nesting PR 3 — the one thing on the parent line
     that takes the leftover width, because it is the one thing that says which
     session this is. It used to lose that contest to whatever else the row was
     carrying (agent chips before the tree, the money chips after it), so a
     60-character title rendered as 30 next to a "$0.00" at full width.
     Ellipsis, not overflow: a long title must be CUT, not push the rail off the
     panel (see the .prompt-preview note above). The floor is a readable MINIMUM
     rather than 0 — everything beside it is nowrap, so a zero-width title was a
     real outcome, and a row with no title at all is not identifiable.

     "flex-basis: 0", NOT "auto", AND IT IS WHAT SAVES THE PROJECT NAME
     (live-row v3). "clau…" on the cell beside this one is not a width problem,
     it is a SHRINK-ORDER one: with an auto basis, a 47-character title makes
     this flex line's hypothetical width exceed ".live-main"'s box, every
     shrinkable child then gives up width in proportion to its basis, and
     ".live-proj" — which is "flex: 0 1 auto" with "min-width: 0", i.e. the row's
     ONLY identity and the one cell with no floor — is cut at the same moment the
     title is. From a zero basis this cell claims only LEFTOVER space, so a long
     title can no longer push the line into overflow at all: the project keeps
     its content width up to its own 20ch ceiling and this cell keeps its 12ch
     floor. It is the same argument ".live-main" itself already wins against
     ".live-marks" one level up, applied one level in.
     THE FIX THAT WAS TRIED FIRST AND REFUTED, kept here because it is the
     tempting one: a "min-width: 9ch" floor on ".live-proj". A floor does not
     create room, it only moves the cut — with the project unable to shrink,
     main's content overflows main's own box instead, and main clips from the
     right with NO ellipsis. The row trades a soft "clau…" for "working 1h 2m"
     sliced mid-glyph, which is exactly the failure the arithmetic block above
     exists to prevent. Measured in the prototype's rig: 10 -> 11 defects at a
     780px panel. */
  .live-title { flex: 1 1 0%; min-width: 12ch; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; color: var(--muted); font-size: 12px; }
  /* "% ctx" BESIDE THE AGE (live-row v3): the one figure that left the rail for
     ".live-main" rather than for a tooltip. It is not money — it qualifies the
     session's STATE, which is what "working 10m" says one gap to its left — and
     down in the rail it was read against three costs it has nothing to do with.
     "flex: 0 0 auto" and nowrap like every other trailing cell here: a nowrap
     cell allowed to shrink does not get shorter, it overflows, and main's clip
     is what must cut it. It costs main 50.6px at its widest ("100% ctx") and is
     counted in the floor above. */
  .live-ctx { font-size: 11px; white-space: nowrap; color: var(--muted);
    flex: 0 0 auto; font-variant-numeric: tabular-nums; opacity: .8; }
  .live-age { font-size: 11px; white-space: nowrap; color: var(--muted); flex: 0 0 auto; }
  /* THE AGE AND ITS "% ctx" AS ONE ITEM. On this sheet the wrapper is a no-op by
     construction: same 8px gap as ".live-main"'s own, baseline alignment like
     everything else on the line, and "flex: 0 0 auto" — two nowrap children that
     neither grow nor shrink measure the same wrapped as they did loose, so the
     floor arithmetic above is untouched (68.3 + 8 + 50.6, exactly as counted).
     It exists for the PHONE block, where ".live-main" wraps and the two were
     being split across two lines — "% ctx" orphaned on a line of its own with
     nothing beside it to say what it qualifies. Flex breaks lines by ITEM, so
     the only way to keep two things together across a wrap is to make them one.
     See "the live panel's row" in the 560px block. */
  .live-when { display: flex; align-items: baseline; gap: 8px; flex: 0 0 auto; }
  /* THE ATTACH LINK (live-attach Tier 1): opens this session's terminal in the
     host's ttyd, in a new tab. Drawn as an outlined chip rather than an
     underlined link so it reads as an action; muted until hover, because most
     rows on this panel are not the one you came to attach to.

     "flex: 0 0 auto" — the shrink half is what earns its place: its neighbours
     here are elastic (the title has a 12ch floor, the project cell shrinks to
     nothing) and a chip that shrank with them would read as "att" and then as
     nothing. But shrink was never the failure mode this rule was blamed for.
     ".live-main" clips from the right exactly as ".live-marks" does, so a chip
     appended LAST vanished out of the cell's right edge whatever its flex said.
     That is fixed in the DOM and not here — liveRow emits the chip between the
     title and the trailing model/age, so the clip eats those instead, and that
     comment carries the arithmetic. Measured in headless Chrome against this
     stylesheet and a real renderLivePanel row (widest case): whole down to
     690px of window, against 860px when it was appended last.

     IT IS A GLYPH NOW, NOT THE WORD (live-row v3): "❯_" rather than "attach",
     ~26px against ~60px, which is the cheapest width this row has to give. The
     chip is a CONTROL and controls are recognised by shape; the sentence it used
     to spell is the link's "aria-label" and its tooltip, so nothing is lost to a
     reader who cannot see it (see liveRow). The padding tightens to 7px and the
     font goes up a point, because a two-character glyph in an 8px-padded pill
     reads as a chip with something missing rather than as a button. */
  .live-attach { flex: 0 0 auto; font-size: 12px; line-height: 1.2; white-space: nowrap;
    border: 1px solid var(--border); border-radius: 999px; padding: 0 7px;
    color: var(--muted); text-decoration: none; }
  .live-attach:hover { color: var(--accent2); border-color: var(--accent2); }
  .live-age.working { color: var(--accent2); }
  /* The one label on the page allowed to shout. It carries the age of a prompt
     nobody has answered, which is the only number here with a person waiting
     behind it. */
  .live-age.needs-attention { color: var(--danger); font-weight: 600; }
  /* The two quiet sentences a row can carry next to its age, sharing one rule
     because they are the same thing typographically and clip for the same
     reason — the dot, the title and the age must survive at any width, and
     these are what gives way first. The zero min-width is what makes the
     ellipsis work at all inside a flex row.
     .live-attn-msg is the hook's own words: enough to know WHICH permission
     without switching terminals. .live-tool was THE TOOL TAIL (PR 8) —
     "Bash bun test" — and live-row v3 PR 4 took that cell off every row: the
     uniform sentence line owns the second line and the tool name is a tooltip
     clause now. WHAT IS LEFT OF THE CLASS is the "main loop" row's quiet cell
     below, which shares this rule because it clips for the same reason the
     hook message does. Its two children (.live-tool-name, .live-tool-arg) went
     with the function that emitted them. */
  .live-attn-msg, .live-tool { font-size: 11px; color: var(--muted); flex: 0 1 auto;
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The main-loop row's placeholder while the session's own loop is between
     tool calls. The row itself is FIXED once a session fans out (an appearing
     and disappearing first child shifted every agent row under it), so what
     varies is this one cell — and it varies quietly. NOT DIMMED WHEN THE LOOP
     IS ON A TOOL: see the ".busy" modifier below. */
  .live-tool.idle { opacity: .5; }
  /* The same cell on a loop that IS mid-call. It says which tool rather than
     "between tool calls", and it is not dimmed — a busy loop whispering is the
     one thing this cell must not do. Overrides the .idle opacity above by
     coming after it at equal specificity. */
  .live-tool.idle.busy { opacity: .78; }
  /* THE SENTENCE LINE (live-row v3 PR 4): what the session, its main loop or one
     of its subagents last SAID, on a line of its own under the row it belongs to.

     IT IS NO LONGER ".live-tool.said". That was a modifier on the tool-tail cell,
     which meant the sentence shared a flex line with the model, the chips and the
     rail — and being the only elastic cell there, it was the one that gave way.
     A sentence is the one thing on this panel worth reading in full; it now owns
     a line, and nothing else is allowed on that line.

     THE 26px PARENT-LEVEL INDENT IS A STATED FALLBACK, NOT A LIVE CASE: since
     live-uniform (PR #130) NO sentence renders at parent level. Every
     non-folded session draws a ".live-kids" block, so the session's own words
     go on its "main loop" row inside a ".live-kid" and hit the child rule below;
     a folded ghost draws no sentence at all. The value is kept rather than
     deleted because it is the base of the cascade the child rule overrides, and
     because a ".live-say" that ever lands outside a ".live-kid" again should
     land under the dot rather than at 0. THE ARITHMETIC, for that case: 6px of
     row padding + the 12px twisty column + the 8px gap = the STATE DOT's own x —
     under the row's identity rather than under its title, whose x moves with the
     project name's length and would make the indent jitter from row to row.

     A CHILD'S SENTENCE — i.e. every sentence on the panel — ADDS 14px INSIDE
     ".live-kid"'s own 36px, i.e. 50px, and that is deliberately NOT 26px. One x
     per nesting level: the sentence of the "main loop" row and of each subagent
     sits right of where the session's identity is, so the tree still reads as a
     tree when every row is talking.

     NOT HELD TO ONE LINE, and this is the one place the sentence departs from
     every other prose cell on the panel. Those are all one clipped line because
     they SHARE a line with the money rail; this one owns its line, and a
     sentence you cannot finish reading is the feature not happening.

     THE CLAMP IS NOT HERE ANY MORE (live-uniform PR 4). It was
     "-webkit-line-clamp: 2" on this rule, co-designed with a 240-char server cap
     that was worth about two rendered lines. Both numbers moved together: the
     cap is 1000 and the depth is a reader preference (default 8) applied to
     ".live-say-clip" — see that rule below for why a line-clamp could not
     survive the sentence becoming a block of paragraphs, lists and code. This
     element is now the clip's container and owns only the indent, the colour and
     the hover.

     A row whose sentence grows shifts the rows below it — the same class of
     reflow as a row appearing, which the block-identity swap already makes safe
     (a straddling click is dropped, never misrouted). Nothing here reserves the
     space against it: reserving the full depth for every row would multiply the
     panel's height to protect against a reflow a 10 s poll causes anyway.

     "overflow-wrap: anywhere" for the reason the deleted narration log needed it:
     2.8% of the corpus's prose lines carry a token wider than this column (a
     path, a URL), and without it that token does not wrap — it overflows, and an
     overflowing line is a horizontal scrollbar on the whole page. Same pair as
     ".prompt-body", ".pc-text", ".md" and ".opening-body".

     BRIGHTER THAN A TOOL TAIL and dimmer than a title: it is the model's own
     words, the one thing on the row a reader is meant to read, but it sits one
     line under a session title in --fg and matching that made the second line
     compete with the first. The cursor is a pointer because the line is a link —
     it carries its owner's routing attribute and navigates like the row above it.

     NO "min-width: 0" HERE, and its absence is the correction rather than an
     omission. That declaration is copied around this sheet from the cells that
     need it (".live-attn-msg", ".live-tool"), where it is what lets a FLEX ITEM
     ellipsise below its content width. This line is not a flex item: ".live-row"
     and ".live-kid" are ordinary blocks, so the line already fills its
     container and the declaration did nothing at all. An inert declaration
     carrying a comment about work it is not doing is worse than none. */
  .live-say { padding: 0 6px 2px 26px; margin-top: -1px; font-size: 11.5px;
    line-height: 1.45; color: var(--fg); opacity: .92; cursor: pointer;
    overflow-wrap: anywhere; }
  .live-kid > .live-say { padding-left: 14px; }
  .live-say:hover { background: var(--panel2); }
  /* THE CLAMP MOVED OFF ".live-say" AND ONTO THE CLIP (live-uniform PR 4), and
     the mechanism changed with it. The old rule was the "-webkit-box" triple
     this sheet uses twice elsewhere, which clamps LINES of an inline formatting
     context — correct for a text node and useless the moment the sentence became
     a block of paragraphs, lists and <pre>: "-webkit-box" makes block children
     into box items, so a two-paragraph sentence clamped to eight "lines" would
     have shown eight PARAGRAPHS.

     SO THE CLAMP IS A HEIGHT, in the unit a line is worth here: "--say-lines"
     times "1.45em". The em is the clip's own font-size (11.5px), so the two
     numbers cannot drift apart the way a hard-coded px height would. The custom
     property is set by "liveSentence", which is also what decides whether the
     class goes on at all — the sheet owns the arithmetic, the client owns the
     depth.

     THE FADE IS A MASK, NOT A GRADIENT OVERLAY. An ::after with a background
     gradient would need the panel's background colour to fade INTO, which is
     "--panel" normally and "--panel2" while the row is hovered — two colours,
     one of which changes on a pseudo-class the fade cannot see. A mask fades to
     transparent instead, so it is right on both backgrounds and on whatever the
     next theme makes them. The last line is the only one masked: the stop is
     placed at "1.45em" from the bottom, one line's worth.

     "overflow: hidden" AND NOT "auto" ON THIS AXIS: a clipped sentence must not
     grow its own VERTICAL scrollbar. The panel is already a scroll container
     (the 460px cap below) and a second, nested, 8-line scroller inside each row
     is exactly the shape the fold control exists to avoid. A fenced block inside
     the clip DOES take "overflow-x: auto" (see ".live-say-clip pre"), and that
     is not this rule contradicting itself: code is the one content here that
     must not be re-wrapped, so the horizontal scroller is the alternative to
     breaking the lines it is showing. */
  .live-say-clip.clamped { max-height: calc(var(--say-lines, 8) * 1.45em);
    overflow: hidden;
    -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 1.45em), transparent);
    mask-image: linear-gradient(to bottom, #000 calc(100% - 1.45em), transparent); }
  /* THE BLOCK ELEMENTS THE RENDERER EMITS. Margins are collapsed to near-zero
     on purpose: this is a row on a panel, not an article, and a browser's
     default 1em paragraph margin would make a three-paragraph sentence twice
     the height of its own text. */
  .live-say-clip p { margin: 0; }
  .live-say-clip p + p, .live-say-clip ul, .live-say-clip pre,
  .live-say-clip .say-tablewrap, .live-say-clip .say-h { margin: 3px 0 0; }
  .live-say-clip ul { padding-left: 14px; }
  .live-say-clip li { margin: 0; }
  /* A HEADING IS A WEIGHT, NOT A SIZE. Six heading sizes inside an eight-line
     row is the markdown pretending the row is a page; what the reader needs is
     "this line introduces the rest", which weight says in the space available.

     WEIGHT AND NOTHING ELSE, and the two declarations that used to sit beside it
     were both inert: "color: var(--fg)" is what ".live-say" already sets, and
     "opacity: 1" cannot escape ".live-say"'s own ".92" — an ancestor's opacity
     composites the whole subtree, so a child cannot be brighter than its parent.
     They were removed rather than explained, on this sheet's own rule 60 lines
     up: an inert declaration carrying a comment about work it is not doing is
     worse than none. */
  .live-say-clip .say-h { font-weight: 600; }
  /* THE MONO STACK IS SPELLED OUT, not "var(--mono)", because THIS SHEET HAS NO
     SUCH TOKEN — it writes the stack literally in all twelve places that need it
     (".prompt-body", ".opening-body", ".run-t", ".step-t", ".step-what",
     ".step-path", ".pc-n/.pc-t", ".pc-text", ".md code", ".md-pre", ".file-p",
     ".session-id").

     WHAT AN UNDEFINED var() ACTUALLY DOES, stated correctly because the first
     version of this warning got it wrong AND the rule 26 lines below it then
     fell into the trap anyway: a var() naming a property nothing defines is
     invalid at computed-value time, and "font-family" is INHERITED — so it does
     not fall back to the initial value, it silently takes the PARENT's. Here
     that is ".live-say"'s proportional stack, which looks like ordinary prose
     rather than like the broken serif the old note predicted. It fails in the
     direction nobody notices, which is why it is worth a paragraph. */
  .live-say-clip code { font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--panel2); border-radius: 3px; padding: 0 3px; }
  .live-say-clip pre { font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    line-height: 1.45; background: var(--panel2); border-radius: 4px;
    padding: 4px 6px; margin-bottom: 0; overflow-x: auto; white-space: pre; }
  /* AN UNTERMINATED FENCE IS A TRUNCATED ONE, said in the margin rather than by
     inventing a closing fence the model never wrote. The border is on the side
     the text runs out of, and it is the accent so it reads as "there is more"
     rather than as an error. (This comment named the fence with three backticks
     once. THIS SHEET IS ONE TEMPLATE LITERAL: three backticks end it, and the
     file stops being CSS from that character on.) */
  .live-say-clip pre.cut { border-bottom: 2px solid var(--accent); }
  .live-say-clip hr { border: 0; border-top: 1px solid var(--border);
    margin: 4px 0; }
  /* A NARRATED TABLE. The wrapper scrolls, the table does not stretch: "width:
     auto" keeps a two-column grid two columns wide instead of spreading it
     across a panel row, and the horizontal scroller is the same exception
     ".live-say-clip pre" takes — a clipped sentence must not grow a VERTICAL
     scrollbar, but content that cannot be re-wrapped has to stay reachable.

     SMALLER THAN THE SHEET'S OWN TABLE (11px against 12px) and tighter in the
     cells, for the same reason the margins above are near-zero: this is one row
     of a panel that draws several at once, not a report. */
  /* A pipe run that is NOT a table, held preformatted so its columns still line
     up — the panel's version of ".md-pipes", and the same reasoning: it is not
     code, so it loses the fence's background and says so with a dashed border
     instead. It inherits everything else from ".live-say-clip pre" above. */
  .live-say-clip pre.say-pipes { background: none;
    border: 1px dashed var(--border); overflow-wrap: normal; }
  /* WITH ONE CAVEAT WHILE THE SENTENCE IS CLAMPED: the scrollbar sits at the
     bottom of the wrapper, and ".live-say-clip.clamped" cuts in height — so on
     a table taller than the depth the bar itself is below the cut. Shift-scroll
     still reaches the overflow, and "▾ more" lifts the clamp and brings the bar
     back; what is lost until then is the visible affordance, not the content. */
  .live-say-clip .say-tablewrap { overflow-x: auto; }
  /* "max-content" AND NOT THE SHEET'S "auto", and the difference is the panel's
     width rather than a change of mind. "auto" beats the base "table { width:
     100% }" and is enough in the sheet's wide card; in a 313px sentence column
     it lets the table squeeze BELOW its natural width — the browser spends the
     last 12.7px hyphen-breaking one cell, and that row grows from 21.2px to
     37.4px, so the reader gets a band of empty table whose cause is off-screen
     to the right. "max-content" pins the natural width and lets the wrapper
     scroll instead. A narrow table is still not stretched — not because
     max-content is clamped to the container (it is NOT; that is
     "fit-content()", and if it were, the 474px-in-313px scroller this rule
     exists for could not happen), but because a narrow table's natural width is
     simply smaller than the column. */
  .live-say-clip .say-table { border-collapse: collapse; font-size: 11px;
    width: max-content; margin: 0; }
  /* 'overflow-wrap: normal' AGAINST '.live-say''s 'anywhere', and on this panel
     it is the difference between a table and a puzzle: the sentence line breaks
     mid-word on purpose (a 200-char path with no space in it would otherwise
     push the row), and inherited into a cell that rule broke "69,326" across
     two lines as "69,32 / 6". A number cut mid-digit is worse than a scrollbar.
     The widths this was measured at are stated once, where they are produced:
     the fixture comment in scripts/measure-live-row.ts. */
  .live-say-clip .say-th, .live-say-clip .say-td { border: 1px solid var(--border);
    padding: 2px 6px; text-align: left; vertical-align: top;
    overflow-wrap: normal; }
  /* THE BASE 'th' RULE IS UNDONE HERE, the same four declarations the sheet's
     own '.md-th' undoes and for the same reason: this cell holds the model's
     own words. The base rule is for the dashboard's SORTABLE tables — it
     uppercases, tints, letter-spaces and makes the header unselectable — and it
     rendered a narrated "Area" as "AREA" and a header's code span with it.

     NO 'font-size' CANCEL, and that is luck rather than design: the base 'th'
     is 11px, which is what '.say-table' sets anyway. The sheet's own '.md-th'
     DOES re-declare it, because that table is 12px. Move this one off 11px and
     the header silently stays behind. */
  .live-say-clip .say-th { font-weight: 600; background: var(--panel2);
    white-space: nowrap; color: inherit; text-transform: none;
    letter-spacing: normal; user-select: auto; }
  /* NOT A CONTROL, exactly as in the sheet: the base rules give 'th' a pointer
     cursor and 'tbody tr' a hover highlight because those tables sort and
     navigate. This one is text inside a sentence. */
  .live-say-clip .say-th, .live-say-clip .say-table tbody tr { cursor: default; }
  .live-say-clip .say-table tbody tr:hover { background: none; }
  .live-say-clip .say-al-c { text-align: center; }
  .live-say-clip .say-al-r { text-align: right; }
  /* A LINK'S LABEL, WHICH IS NOT A LINK. 13.6% of drawn messages carry
     "[text](url)", so leaving the syntax raw is debris — but a panel polling
     every 10 seconds is not a place for model-authored click targets. The label
     is underlined so the reader can see it WAS one, dotted so it does not
     promise a click, and the URL is in the title. */
  .live-say-clip .say-link { text-decoration: underline dotted;
    text-underline-offset: 2px; }
  /* THE DROPPED PAYLOAD, as a chip in front of the sentence it was hiding — or
     as the whole row, when the turn had no prose at all (18.0% of what this
     panel draws). Monospace because it is a size and a language, not prose. */
  .say-blob { font-size: 10px; color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--panel2); border: 1px solid var(--border);
    border-radius: 3px; padding: 0 4px; margin-right: 5px;
    white-space: nowrap; }
  /* THE FOLD CONTROL. A button because it does something and a keyboard has to
     reach it; styled as the quietest thing on the row because it is an
     affordance rather than content. It exists only on rows that actually
     overflow — "measureLiveClamps" builds it — so it is never a control that
     reveals nothing. */
  .live-say-more { display: block; margin-top: 1px; padding: 0;
    background: none; border: 0; font: inherit; font-size: 10.5px;
    color: var(--muted); cursor: pointer; }
  .live-say-more:hover { color: var(--fg); }
  /* "probably finished" is a HINT and is styled like one: no colour of its own,
     no weight, and gone from the row after a few minutes. */
  /* The honesty markers (live-agents v2 PR 6): "inferred" and "no hooks".
     Deliberately the quietest thing on the row — they qualify the dot, they are
     not a fourth state, and a row that is merely inferred is still usually
     right. Same weight as the "probably finished" hint next to them. */
  .live-infer { font-size: 11px; color: var(--muted); white-space: nowrap;
    flex: 0 0 auto; }
  .live-finished { font-size: 11px; color: var(--muted); white-space: nowrap;
    opacity: .8; }
  /* THE RAIL (live-nesting PR 3, cut to ONE TRACK by live-row v3). The session's
     cost lands in the same column on EVERY row of this panel — a session's own
     line and each of its subagents' — so the money reads straight down the page
     instead of starting at a different x on every line. It replaced a flex tail
     of chips whose position depended on what else the row happened to carry.

     WHY IT IS ONE TRACK AND NOT FOUR. "12ch 11ch 13ch 8ch" plus three 8px gaps
     measures 329px. In the panel's original full-width life that was 30% of the
     row; since the split landed (#111/#112) the live panel is one column of two,
     so at a 1600px window the same rail is ~46% of a 722px row — which is what
     started rendering the project name as "clau…". (722 is the row's content
     width inside the 768px panel that window's default split gives: P − 46, per
     the ".live-main" note above. This read "~44% of a ~754px row" and was half
     the window with nothing taken off it.) Cutting to the cost alone
     measures 83.1px and hands 246px straight back to ".live-main", the residue
     cell every other change in live-row v3 is feeding.
     NOTHING WAS DELETED TO GET IT. "% ctx" moved beside the age it qualifies
     (".live-ctx" above); burn and "% by reset" moved into this cell's TOOLTIP
     and are summed once in the panel head, which is the only place their sum
     means anything — the 5-hour bucket is account-wide, so four rows each
     showing their own share were four numbers a reader had to add up first.

     STILL A GRID WITH ONE TRACK, rather than a flex child, and that is the
     invariant surviving rather than a leftover: #62's rule is "a child row fills
     exactly the cost cell", so the cost's x must be a TRACK's x and not the
     content width of whatever row it sits on. liveRail pads every rail to the
     full track list for the same reason.

     FIXED "ch" TRACKS, never "auto". An auto track sizes to its own row's
     content, which is exactly the ragged edge this exists to remove: a parent's
     "$12.44" and a child's "$0.42" would size two different columns and stop
     lining up.

     THE TRACKS ARE SIZED IN THIS ELEMENT'S "ch", BUT THE COST IS NOT DRAWN IN
     IT, and the first cut of this rail got that wrong. A track's "ch" resolves
     against the GRID CONTAINER's font — 11px here — while ".live-cost" below
     renders at 13px/650, so the widest figure on the row was measured in the
     narrowest font on it. Measured in headless Chrome at this stack's
     "-apple-system" (1ch = 6.92px here):

       cost   "$1,234.56"  at 13px/650 = 68.6px  -> the old 8ch (55.4px) SPILLED
              "$12,345.67" at 13px/650 = 77.2px  -> 12ch (83.1px), +5.9px slack
              "$1,234.56"  at 11px/500 = 57.1px  (a child's) -> +26.0px

     The three tracks that are gone were sized the same way, and the numbers are
     kept because they are what the tooltip and the panel head now carry, and
     what a future cell here would be sized against:
       burn   "$124.52/h"    = 55.3px, "$1,234.56/h" = 65.6px -> 11ch (76.1px)
       reset  "100% by reset" = 76.9px -> 13ch (90.0px). The widest slack on the
              rail, deliberately: the projection is UNCAPPED, so this is the one
              cell whose content had no ceiling this sheet could state.
       ctx    "100% ctx" = 50.6px -> 8ch (55.4px), and 100% is the maximum. It is
              this figure, at this size, that ".live-main"'s floor now carries.

     The slack is not padding for its own sake. "ch" is the advance of "0" in
     the PROPORTIONAL face, and these cells render with "font-variant-numeric:
     tabular-nums", whose digit advance is not obliged to match it (they agree
     in this stack and do not in every fallback); the same figures cost up to 6px
     more in a Verdana/Tahoma-class fallback than in the system face. Every track
     above therefore clears its widest REACHABLE content by at least ~5px in the
     face this measurement used, and the fallbacks land inside that.

     "white-space: nowrap" on EVERY cell, not just the cost (the selector is the
     universal child, so it keeps holding as the track list changes). A grid cell
     is a block box: an over-long figure in one that is allowed to wrap does not
     overflow, it BREAKS — "$1,234." over "56" — and takes the whole row to two
     lines. Clipping past a fixed track is the failure this rail wants; a doubled
     row height is not.

     "margin-left: auto" rather than a grow on the cell before it. It is a no-op
     on the parent line, where ".live-main" already absorbs every pixel of free
     space with its flex-grow — it is load-bearing on ".live-krow": a subagent
     row with no tool tail (a finished one has none) has nothing elastic in
     front of the rail at all, and without the auto margin its rail would sit
     wherever its age happened to end. Written on ".live-rail" itself so both
     kinds of row get it from one rule. */
  .live-rail { display: grid; grid-template-columns: 12ch; gap: 8px;
    flex: 0 0 auto; margin-left: auto; font-size: 11px; color: var(--muted);
    font-variant-numeric: tabular-nums; text-align: right; align-items: baseline; }
  .live-rail > * { white-space: nowrap; }
  .live-rail .live-cost { font-size: 13px; font-weight: 650; color: var(--fg); }
  /* A session that has cost nothing yet should not be the loudest figure in its
     own column. */
  .live-rail .live-cost.zero { font-weight: 400; color: var(--muted); }
  /* THE TREE (live-nesting PR 2), which replaced the agent CHIPS. Four nowrap
     pills of type · model · cost grew without bound along the row, so they were
     capped at four and clipped at 46ch — and they still took the width the
     title needed, cutting a 60-character title to 30. One indented row per
     subagent instead, drawn with a ├/└ gutter so a fan-out of six reads as one
     family rather than six loose rows.

     THE INDENT IS 36px, AND THE NUMBER IS AN ALIGNMENT RATHER THAN A TASTE.
     A child row's dot lands at 41 + 36 + 6 = 83px, which is exactly where the
     parent line's own project name starts — so a subagent hangs under the first
     character of the name of the session that launched it, the way a tree is
     normally read. It was 24px, which put the child dot at 71 against a parent
     dot at 67: a 4px step, and once the twisty's column went onto every parent
     row (making the panel's left edge uniform) that step was the WEAKEST
     containment signal on the panel — 4px carrying real nesting while a phantom
     20px had, until then, been carrying none. The connector below did the work
     the indent should have been doing.

     THE VERTICAL RULE DOES NOT MOVE WITH IT. "left: 13px" puts the 1px rule at
     x=54.0-55.0 against a twisty box of 47-59, so it sits about 1.5px right of
     that control's exact centre (53) rather than on it — near enough to read as
     descending from the twisty, which is the point, and left alone because
     "left" is also the origin the tick and the last-child elbow height are
     measured from. Deepening the indent by moving the rule instead would have
     kept the elbow short and broken even that approximate alignment, so the
     tick widens: 21px carries it from the rule to 8px short of the child's dot
     — near enough to the 9px the 8px tick left at the 24px indent that the
     elbow reads the same, though it is not the identical gap. */
  .live-kids { margin: 0 0 2px; }
  .live-kid { position: relative; padding-left: 36px; }
  .live-kid::before { content: ""; position: absolute; left: 13px; top: 0; bottom: 0;
    width: 1px; background: var(--border); }
  .live-kid:last-child::before { bottom: auto; height: 13px; }
  .live-kid::after { content: ""; position: absolute; left: 13px; top: 13px; width: 21px;
    height: 1px; background: var(--border); }
  /* NO CONNECTOR ON A SOLO BLOCK (live-uniform PR 2). Every non-folded session
     now draws a ".live-kids" holding its "main loop" row, including one that
     delegated to nothing — and on that block the twisty is ".live-twisty.empty",
     an inert slot. The rule above descends from left:13px, i.e. from the twisty,
     so on a session with no control there it would be an elbow hanging off
     nothing.

     KEYED ON THE MARKER CLASS, NOT ON CHILD COUNT, and that distinction is the
     whole reason the class exists: a COLLAPSED block with agents also renders
     exactly one ".live-kid", and there the connector is correct — it descends
     from a real twisty and says the row belongs to the session above it.

     THE 36px INDENT STAYS. It is what puts a solo session's model, count and
     sentence at the same x as a delegating session's, which is the alignment
     this shape exists for; only the two pseudo-elements go. */
  .live-kids.solo > .live-kid::before,
  .live-kids.solo > .live-kid::after { content: none; }
  /* THE PLAN STRIP (plan-overview PR 2): which plan this session is executing,
     which review round it is in, and which leg of how many.

     A SIBLING OF ".live-parent", not a cell inside it, and not a ".live-kid".
     The rows inside ".live-kids" are about ACTORS — the main loop, then each
     subagent — while this is a fact about the SESSION, so it sits between the
     session's own line and its loop's.

     26px, WHICH IS THE STATE DOT'S x, and it is the same arithmetic
     ".live-say"'s parent-level fallback states: 6px of row padding + the 12px
     twisty column + the 8px gap. This line is a sibling of the row, so its
     padding is measured from the block's edge — the mistake that rule records
     (measuring a sibling's indent off a CHILD's number) is the one thing to
     avoid here. Under the row's identity rather than under its title, whose x
     moves with the project name.

     ONE LINE AT EVERY WIDTH, and the ellipsis falls on the NAME. The
     coordinates are the whole point of the strip and they are short and fixed
     ("PR 2 of 6 · round 2 · leg 3 of 3", ~196px at 11px); the slug is the long,
     compressible half, and a reader who needs it in full has the tooltip and the
     link. Hence "flex: 0 1 auto" + "min-width: 0" on the name (the pair that
     lets a flex item ellipsise below its content width) against
     "flex: 0 0 auto" on the coordinates.

     MUTED, and quieter than the sentence one line below it. This is provenance,
     not narration: it says which slot of a plan the reader is looking at, and it
     must not compete with the words the session is saying. The name brightens to
     the accent only on hover, and only when it is a link. */
  .live-plan { display: flex; align-items: baseline; gap: 6px;
    padding: 0 6px 2px 26px; margin-top: -1px; font-size: 11px; line-height: 1.4;
    color: var(--muted); }
  .live-plan-name { flex: 0 1 auto; min-width: 0; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; font-weight: 600;
    color: var(--muted); text-decoration: none; }
  a.live-plan-name:hover { color: var(--accent); text-decoration: underline; }
  /* The separator is the coordinates' own, not a text node between two cells: a
     strip whose name has ellipsised must still read as one phrase, and a middle
     dot in the flex gap would be a third item to size. */
  .live-plan-coord { flex: 0 0 auto; white-space: nowrap; }
  .live-plan-coord::before { content: "· "; }
  /* Tighter than the parent line it hangs under: six of these must not cost
     more vertical space than the sessions above them. */
  .live-krow { padding: 2px 6px; }
  /* A running agent carries the same accent as a working session — it is often
     the reason the parent reads working at all — with its own small dot; one
     that just returned dims to the muted palette and stops breathing. Two
     weights of the same row, never two competing traffic lights. */
  .live-kdot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto;
    align-self: center; background: var(--accent2);
    animation: live-pulse 1.6s ease-in-out infinite; }
  .live-kdot.done { background: var(--muted); animation: none; opacity: .6; }
  .live-kdot.main { background: var(--accent); animation: none; }
  /* The agent's type is its NAME at this indent — same weight as a project name
     on the parent row, because it answers the same question. */
  .live-ktype { font-size: 12px; font-weight: 600; white-space: nowrap; color: var(--accent2); }
  .live-krow.done .live-ktype { color: var(--muted); font-weight: 500; }
  .live-krow.main .live-ktype { color: var(--accent); }
  /* An agent whose type isn't known YET (its transcript isn't ingested). It must
     read as provisional, and the .muted class cannot do it: that rule sits
     earlier in this sheet and loses to .live-ktype's own colour on specificity
     alone, so the placeholder would render as a fully resolved type. */
  .live-ktype.untyped { color: var(--muted); font-weight: 500; font-style: italic; }
  .live-kmodel, .live-kage { font-size: 11px; color: var(--muted); white-space: nowrap; }
  /* THE LAUNCH LABEL (live-nesting PR 5): what the caller asked this agent to
     do, right after its type — quieter than the type (it qualifies it, it does
     not replace it) and, since live-row v3 PR 4 took the tool tail off this row,
     THE ONLY SHRINKABLE CELL ON IT. Nowrap plus a zero min-width is what makes
     the ellipsis work inside a flex row at all; without it a long label does not
     shorten, it overflows, and an overflowing child row is a horizontal
     scrollbar on the whole page. */
  .live-kdesc { font-size: 11px; color: var(--muted); flex: 0 1 auto; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The three nowrap cells hold their width; the LAUNCH LABEL is what gives way
     on a narrow window. A nowrap cell allowed to shrink does not get shorter, it
     overflows — and an overflowing row is a horizontal scrollbar on the whole
     page, which is the failure mode this row has the most ways to reach. */
  .live-ktype, .live-kmodel, .live-kage { flex: 0 0 auto; }
  /* THE ELASTIC CELL, and since live-row v3 PR 4 it exists on exactly ONE kind
     of row: the "main loop" row's quiet cell (".live-tool idle", drawn only when
     that row has no sentence). The tool tail is gone from every row, so what
     used to be a two-cell shrink CONTEST on an agent row is now a single
     shrinkable label there and a single elastic cell here.
     THE 1000 IS KEPT AND IS NO LONGER LOPSIDED AGAINST ANYTHING. It was tuned
     when this cell shared agent rows with ".live-kdesc": two cells both carrying
     "flex-shrink: 1" do not take turns — flexbox splits the missing pixels in
     proportion to their base widths, so at shrink 1 (measured at 1100px, a
     64-char label beside a 115-char tail) the tail came out at 272px against a
     label-less sibling's 425px while the label itself was cut to 145px of the
     326px it wanted: both unreadable. At 1000 the wide cell absorbed 99.95% of
     every missing pixel and the label stayed whole. That contest no longer
     happens, and the number stays because this cell is still the one thing on a
     "main loop" row that may give way — its neighbours are nowrap chips, and
     without an elastic member a sentence-less row is three fixed cells and a
     fixed rail with nothing to absorb a narrow panel. The cell keeps its own
     ellipsis and its own tooltip, so nothing it drops is unrecoverable. */
  .live-krow .live-tool { flex: 1 1000 auto; }
  /* A subagent's cost shares its parent's column (it is the same rail) and is
     one voice quieter: it is a PART of the figure on the line above it, not a
     competing total. */
  .live-rail .live-cost.live-kcost { font-size: 11px; font-weight: 500;
    color: var(--muted); }
  /* And a child at zero is muted the same way its parent is. The rule needs its
     own selector rather than leaning on ".live-cost.zero" above: that one has
     the same specificity as ".live-cost.live-kcost" and loses to it on source
     order, so a "$0.00" subagent kept the full child weight while a "$0.00"
     session went quiet — the same figure, in the same column, at two
     emphases. */
  .live-rail .live-cost.live-kcost.zero { font-weight: 400; }
  .live-kmore { font-size: 11px; color: var(--muted); }
  .live-kmore:hover { color: var(--fg); }
  /* THE COLLAPSED BLOCK'S CHIP (live-nesting PR 4): "3 agents · 2 running",
     the whole family as a count on the session's own line. It lives in
     ".live-marks" — it qualifies the row, it is not a number — and it is
     "flex: 0 0 auto" for the same reason every nowrap cell in that row is: a
     nowrap chip allowed to shrink does not get shorter, it overflows, and the
     marks cell's job is to CLIP the thing after it instead.
     TWO VOICES, and the running count picks between them: "--accent2" (the
     working dot's own green, as an outline and a text colour rather than the
     dot's fill) while anything is still running, because the chip is standing
     in for rows that are doing something and should read as live; the
     border/muted pair once nothing is. Collapsed is the DEFAULT for a fan-out
     that has entirely returned, so most of these chips are history — and
     history drawn in the live colour would make every collapsed block look
     busy. Not a ".pill": it borrows the pill's
     shape but carries its own colour, and ".pill"'s panel background would make
     a status chip look like the model label two cells to its left. */
  .live-agents-sum { flex: 0 0 auto; font-size: 11px; white-space: nowrap;
    border: 1px solid var(--accent2); border-radius: 999px; padding: 0 8px;
    color: var(--accent2); }
  .live-agents-sum.idle { border-color: var(--border); color: var(--muted); }
  /* THE PIPS (phone campaign PR 4): the running split as a shape, ahead of the
     words that say it in numbers. One dot per agent — accent while it runs, the
     muted grey once it has returned — so "2 of 3 still going" is read rather
     than subtracted. Drawn only up to LIVE_AGENT_ROW_MAX; see liveAgentsSummary,
     which is where the cap and the aria-hidden are argued.
     THE RETURNED DOT IS --muted, NOT --border, and this is the fix round
     correcting a real defect rather than a preference. A pip is a NON-TEXT
     graphic carrying information, so WCAG 1.4.11's floor is 3:1 against what it
     sits on — and --border on --panel measures 1.33:1 in dark and 1.36:1 in
     light. Below that floor "●●○" degrades to "●●": the returned dot vanishes
     and the chip reads as a SMALLER fan-out than it is, which is the exact lie
     the LIVE_AGENT_ROW_MAX cap exists to prevent one screen down. --muted
     measures 5.61:1 dark and 4.93:1 light on the same ground, and it is the
     colour this chip already speaks in when nothing is running
     (".live-agents-sum.idle" one line up), so the returned dot and the returned
     chip are now one voice rather than two greys. --border stays what it is
     everywhere else: a HAIRLINE, seen against nothing and carrying no fact.
     AN INLINE-FLEX WRAPPER, because this chip is a nowrap text box and the dots
     are its only non-text children: without a flex context of their own an
     empty span has no box at all, and the 3px gap would be whatever the font's
     word spacing happened to be. The pips are the one thing in this panel drawn
     as pure geometry, so they carry their own size rather than inheriting a
     font's.
     "translateY(-1px)" rather than "vertical-align": the chip's line is laid out
     on the baseline (.live-marks is align-items: baseline) and a 5px dot sitting
     ON the baseline reads as sinking below the text beside it. Measured against
     the 11px chip text: -1px puts the dots' centres on the x-height's middle. */
  .live-agents-pips { display: inline-flex; align-items: center; gap: 3px;
    margin-right: 6px; transform: translateY(-1px); }
  .live-pip { width: 5px; height: 5px; border-radius: 50%; flex: 0 0 auto;
    background: var(--accent2); }
  .live-pip.done { background: var(--muted); }
  /* THE DELEGATED COST, on the same chip: what the rows behind the twisty cost,
     added. Tabular figures because the chip is read down a column of collapsed
     blocks on a phone, where a proportional "1" makes two $11.xx rows look like
     different lengths of number. It keeps the chip's own colour — it is part of
     the same statement, not a second one — so there is no colour rule here. */
  .live-agents-cost { font-variant-numeric: tabular-nums; }
  /* HOW MUCH AN ACTOR HAS DONE, as its row's chip: "12 tools" — and, on a
     delegating main loop, "waiting on 4" beside it.
     ON MORE THAN ONE KIND OF ROW SINCE live-row v3 PR 2, and this comment used
     to say the opposite ("emitted only on a .live-krow.main"), which is why the
     filing is restated rather than left: the count is now the panel's ONE shape
     for "this actor's current stretch of work", drawn on the "main loop" row
     (its current prompt) and on every ".live-krow" agent row (that agent's calls
     since it was first seen). It stays filed HERE, in the ".live-krow" section,
     because both of those are child rows — not up beside ".live-say", which is
     a line of its own under the row rather than a cell on it.
     Same pill as ".live-agents-sum" directly above — same 11px, same 0 8px, same
     999px radius — because the two are the only chips on this panel and two
     rhythms on one row would read as two kinds of thing. The POLARITY IS
     INVERTED between them and that is not an oversight: agents-sum is
     accent-by-default and muted by ".idle", because a fan-out chip that is
     usually history should go quiet when nothing is running; this one is
     muted-by-default and accented by ".wait", because a count of tool calls is
     bookkeeping and only the claim "it is waiting on live subagents" earns the
     working dot's green.
     "flex: 0 0 auto" for the reason every nowrap cell on this row is: a nowrap
     chip allowed to shrink does not get shorter, it overflows, and what is meant
     to give way is the shrinkable cell beside it. WHICH ONE, in the order this
     row already ships: on a "main loop" row the ".live-tool idle" cell (the
     row's one elastic member — the sentence left this line entirely in PR 4 and
     is ".live-say" one line down); on an agent row ".live-kdesc", the launch
     label, which since PR 4 took the tool tail off that row is the only
     shrinkable cell left on it. The label is tooltipped and recoverable at any
     width, while a half-drawn number is not.
     THE COUNT IS EMITTED BEFORE THE ELASTIC CELL, not after (live-uniform
     PR #130 fix round), and that is a UNIFORMITY rule rather than a shrink one.
     "flex: 1 1000 auto" GROWS as well as shrinks: with the quiet cell ahead of
     it the chip was pushed to the panel's right edge on a sentence-less row and
     sat right after the model on a sentence-bearing one — the same chip at two
     x, one line apart, decided by whether the loop had spoken. Emitted first,
     its x is pinned by the nowrap cells before it in both shapes. The ≤560px
     block has always rendered it this way (".live-krow .live-tool" is
     "order: 3"; the chips are order 0), so the desktop DOM now matches it.
     BOTH CHIPS ON ONE ROW IS THE ORDINARY SHAPE of a delegating main loop
     ("12 tools · waiting on 4"), and NEITHER of them clips: they are the only
     two nowrap chips on that line and the elastic cell beside them absorbs the
     shrink. On a PARENT line only the count can appear — a wait belongs to a
     "main loop" row, and a row that has one has no count of its own — and there
     it sits in ".live-marks", which clips from the right in the order liveRow
     documents (attention message, then the agents summary, then the count). */
  .live-since { flex: 0 0 auto; font-size: 11px; white-space: nowrap;
    border: 1px solid var(--border); border-radius: 999px; padding: 0 8px;
    color: var(--muted); }
  .live-since.wait { border-color: var(--accent2); color: var(--accent2); }
  /* THE NARRATION TOGGLE, in the live panel's head (live-row v3 PR 4): the one
     control on this panel that is not on a row.
     A BUTTON RESET TO A LABEL, not a pill. The head already carries two chips
     (the summed burn and the "% by reset") and a third bordered thing there
     would read as a fourth figure rather than as a switch. It borrows the
     head's own 12px muted voice and earns its affordance from the pointer and
     the hover, which is the same trick ".live-kmore" uses one panel down.
     The dotted underline is what separates it from the two figures beside it at
     a glance: those are values, this is a verb.
     ".limits-toggle" — the Codex card's on/off switch in the limits head — is
     the same control in another panel's head, so it is GROUPED here rather than
     given four declarations of its own two hundred lines up: two copies of one
     look are two things to keep in step, and the sheet has no compiler to catch
     them drifting. */
  .live-narr-toggle, .limits-toggle { font: inherit; font-size: 12px; color: var(--muted);
    background: none; border: 0; padding: 0; cursor: pointer;
    border-bottom: 1px dotted var(--border); }
  .live-narr-toggle:hover, .limits-toggle:hover { color: var(--fg);
    border-bottom-color: var(--fg); }
  /* Context nearly full — compaction is imminent, which changes what the
     session will cost and how it behaves. Same palette as the warn banner. */
  .warn-pill { background: var(--warn-bg); border-color: var(--warn); color: var(--warn-fg); }
  /* The idle fold: most beating sessions are days-old ghosts (their status line
     re-renders forever), so they collapse into one line per host. */
  details.live-fold > summary { cursor: pointer; list-style: none; color: var(--muted);
    font-size: 12px; padding: 4px 6px; }
  details.live-fold > summary::-webkit-details-marker { display: none; }
  details.live-fold > summary::before { content: "▸ "; }
  details.live-fold[open] > summary::before { content: "▾ "; }
  details.live-fold > summary:hover { color: var(--fg); }
  /* --- THE SEARCH PALETTE (searchpalette.ts) --------------------------------
     The ⌘K type-ahead over /api/search: a header button, a scrim, and a
     centred dialog holding the field, the facet chips, one status line and the
     result rows.

     DELIBERATELY WITHOUT AN ANIMATION, which is why it can sit above the
     reduced-motion block below instead of having to be threaded after it: the
     one moving part a palette usually has is a busy shimmer, and this one says
     "in flight" with a colour on the field's underline (.sp-busy) instead.
     Nothing here starts an animation, so nothing here needs to be exempted from
     one. */
  /* THE HEADER'S TWO PILLS SHARE ONE RULE, and they have to: they are the two
     things in this header that go somewhere, so a second shape for the same kind
     of control would read as a second kind. .hnav is now THREE links, not the
     one this note was written for — the house, Pipeline, and the plan
     overview's glyph — and it used to re-declare all seven of these
     declarations plus a byte-identical :hover, which is two places to change a
     border radius. It keeps only its delta, beside its own section. */
  .search-open, .hnav {
    display: flex; align-items: center; gap: 6px;
    background: var(--panel2); border: 1px solid var(--border); color: var(--muted);
    border-radius: 999px; padding: 4px 10px; font: inherit; font-size: 12px;
    cursor: pointer; white-space: nowrap;
  }
  .search-open:hover, .hnav:hover { color: var(--fg); border-color: var(--accent); }
  .search-open-icon, .hhome-icon, .hplans-icon { font-size: 15px; line-height: 1; }
  /* The plans pill's WORD, which only the phone block turns on (see the swap in
     it). Off here rather than on-and-hidden-there because a desktop header that
     briefly painted "▤ Plans" before the sheet loaded would be the one width
     regression this pill was measured to avoid. */
  .hplans-word { display: none; }
  /* The shortcut hint reads as a KEY CAP, not as a second word in the label. */
  .search-open-kbd {
    font-size: 10px; border: 1px solid var(--border); border-radius: 4px;
    padding: 0 4px; color: var(--muted); background: var(--bg);
  }
  /* AND THE HOME PILL IS NOT ON THE PAGE IT LEADS TO. The class is the route —
     "renderRoute"'s "route-overview" toggle, the same one the phone block reads
     for the caption — so a control that says "go back" is absent exactly where
     there is nothing to go back from, and its presence is the page's own answer
     to "how do I get out of here".
     THE ONE RULE THE PILL HAS. It is a house and nothing else at every width
     (server.ts's own note carries the sweep that decided that), so there is no
     label to hide, no cap to drop, and nothing for the phone block to say about
     it — it takes its whole shape from ".search-open, .hnav" above. */
  body.route-overview .hhome { display: none; }
  /* THE TOP LAYER OF THE PAGE, and it has to be: ⌘K opens over whatever is
     already up, and the two things that can be are .panel-expanded (100) with
     its backdrop (99) and the AGENT SHEET (.agent-scrim 200 / .agent-sheet 201,
     ~1300 lines up). At the sheet's own numbers the palette drew UNDER the sheet
     it was opened over — same stacking context, equal z-index, and the sheet is
     later in the document. 210/211 keeps the pair's shape and puts it above. */
  .sp-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .55); z-index: 210; }
  .sp-palette {
    position: fixed; z-index: 211; left: 50%; transform: translateX(-50%);
    top: 8vh; width: min(760px, 94vw); max-height: 80vh;
    display: flex; flex-direction: column;
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    box-shadow: 0 24px 70px rgba(0, 0, 0, .55); overflow: hidden;
  }
  .sp-head-row { display: flex; align-items: center; gap: 8px; padding: 12px 14px 10px; }
  .sp-input {
    flex: 1 1 auto; min-width: 0; background: var(--bg); color: var(--fg);
    border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 8px;
    padding: 8px 12px; font: inherit; font-size: 15px; outline: none;
  }
  .sp-input:focus { border-color: var(--accent); }
  /* ONE CLEAR AFFORDANCE, not two. type=search is kept for its semantics, but
     WebKit/Blink draw a native ✕ inside the field — eight pixels from the
     palette's own ✕, which closes the dialog rather than clearing the query.
     Two identical glyphs that do different things is a coin flip.
     (No backticks in this sheet: it is a template literal with no compiler.) */
  .sp-input::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
  /* IN FLIGHT, said without moving anything: the field's underline goes to the
     accent while a request is out. The result rows below are untouched — that
     is the whole point of the non-blanking rule in runSearch(). */
  .sp-busy .sp-input { border-bottom-color: var(--accent2); }
  .sp-close {
    flex: 0 0 auto; background: var(--panel2); border: 1px solid var(--border);
    color: var(--muted); border-radius: 6px; padding: 4px 9px; font-size: 12px;
    cursor: pointer;
  }
  .sp-close:hover { color: var(--fg); }
  .sp-facets { padding: 0 14px 6px; display: flex; flex-direction: column; gap: 4px; }
  .sp-facet-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .sp-facet-label {
    color: var(--muted); font-size: 10px; text-transform: uppercase;
    letter-spacing: .06em; width: 52px; flex: 0 0 auto;
  }
  .sp-chip {
    background: var(--panel2); border: 1px solid var(--border); color: var(--muted);
    border-radius: 999px; padding: 2px 9px; font: inherit; font-size: 11px;
    cursor: pointer; white-space: nowrap; max-width: 220px; overflow: hidden;
    text-overflow: ellipsis;
  }
  .sp-chip:hover { color: var(--fg); }
  .sp-chip-on { border-color: var(--accent); color: var(--accent); background: var(--bg); }
  .sp-status { padding: 2px 14px 8px; color: var(--muted); font-size: 11px; min-height: 16px; }
  .sp-status-warn { color: var(--warn); }
  .sp-results-wrap { overflow-y: auto; border-top: 1px solid var(--border); }
  /* The query is quoted back into this line, and a query can be one unbroken
     200-character token (a pasted path, a hash). Without the wrap it overflowed
     a 758px box to 1415px and was clipped on BOTH sides — the reader could not
     see what was searched OR the "clear filters" button after it. */
  .sp-empty { padding: 22px 16px; color: var(--muted); font-size: 13px; text-align: center;
    overflow-wrap: anywhere; }
  /* A row is an <a> (navigable) or a <div> (exists:false) — the same box either
     way, so the list does not visibly change shape around one that cannot be
     opened. What separates them is the cursor, the hover and the "no usage
     data" pill. */
  .sp-row {
    display: block; padding: 9px 14px; border-bottom: 1px solid var(--border);
    color: var(--fg); text-decoration: none; cursor: pointer;
  }
  .sp-row:hover, .sp-row-sel { background: var(--panel2); }
  .sp-row-sel { box-shadow: inset 3px 0 0 var(--accent); }
  .sp-row-dead { cursor: default; }
  .sp-row-dead:hover { background: none; }
  .sp-row-dead .sp-project, .sp-row-dead .sp-snip { color: var(--muted); }
  .sp-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .sp-project { font-weight: 600; font-size: 13px; }
  .sp-host { flex: 0 0 auto; }
  .sp-date { color: var(--muted); font-size: 11px; }
  /* Pushed to the right edge of the row's head — it is the row's measure, not
     part of its title. */
  .sp-hits { margin-left: auto; color: var(--muted); font-size: 11px;
    font-variant-numeric: tabular-nums; }
  .sp-nodata { border-color: var(--warn); color: var(--warn); }
  /* One line of transcript, clipped. The <mark> inside it is the only thing on
     this page drawn from message text, and it arrives as TEXT NODES — see
     snippetSegments(). */
  .sp-snip {
    margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 1.45;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .sp-mark { background: none; color: var(--accent2); font-weight: 650; }
  .sp-snip-date { margin-top: 2px; color: var(--muted); font-size: 10px; opacity: .8; }
  .sp-foot {
    padding: 7px 14px; border-top: 1px solid var(--border); background: var(--panel2);
    color: var(--muted); font-size: 11px;
  }
  /* On a phone-width window the palette is the whole screen: a 94vw dialog with
     an 8vh gap above it wastes the only two dimensions there are. */
  @media (max-width: 560px) {
    .sp-palette { top: 0; width: 100vw; max-height: 100vh; height: 100%; border-radius: 0; }
    .search-open-kbd { display: none; }
    /* AND THE WORD GOES WITH THE KEY CAP (phone campaign PR 5 fix round). The
       header's second line is chip + window total + Pipeline + Search, and it
       is the widest window label that decides whether that fits: measured at
       360px with "Since reset" it ran 17.3px past the content edge and took a
       THIRD header line — 126px of header and 215px of chrome above the first
       live row, against a 200px gate. The word is 46px of a 76px pill and the
       magnifier says the same thing; dropping it leaves ~34px of slack at 360,
       which is what a four-digit total needs to stay on the line too. The
       button keeps its own "aria-label" (server.ts), so the name does not
       depend on the pill's text or on a "title" nothing can hover. */
    .search-open-label { display: none; }
    /* AND THE PLANS PILL COMES OFF THE PHONE ALTOGETHER — the one control in
       this header that a phone cannot afford. Measured on the running dashboard
       with the WIDEST window label ("Since reset" — the widest, NOT the default:
       loadOverviewWindow starts at 7d and only a stored preference reaches
       this label, so the measurement is the worst case rather than the common
       one), on the overview, where the header's second line is chip + total +
       Pipeline + Plans + Search: 123px of header at 360 AND at 375 against 90
       without it, i.e. the pill costs a whole third line on the two commonest
       phones (393 fit either way). It is a subpage entry point, not a way OUT of
       one — the house pill below is the control a reader can be stranded
       without. THE COST IS STATED RATHER THAN SOFTENED: at <= 560px the only
       in-app link to "#/plans" left is the Pipeline page's campaign pointer
       (".pipe-camp-link", which exists because the cards moved there), so from
       anywhere else reaching the page means typing or bookmarking the URL.
       (AMENDED: that last sentence is no longer true ON THE LEDGER, which now
       swaps its own self-linking pill for this one — see the rule below. It
       still holds everywhere else at this width, which is why the rule here is
       unchanged.)
       THE ALTERNATIVE WAS MEASURED AND REJECTED: dropping the header's own
       column gap from 14px to 6px at this width also fits, with every pill kept
       at full size — but by 2px, which the next digit on the window total takes
       back, and 8px is the padding that keeps a 25px-tall pill a tap target. */
    .hplans { display: none; }
    /* ...EXCEPT ON THE LEDGER, WHERE THE PILL BESIDE IT IS A SELF-LINK. The rule
       above prices the plans pill as an ADDITION and rejects it — right on every
       route but one: "#/pipeline" renders a "Pipeline" pill pointing at the page
       already on screen, so its only link to ANOTHER page does nothing. (The
       house still works — measured 31px here — so this is a wasted control, not
       a stranded reader.) A swap is not an addition: measured on the running
       dashboard, that header is 49px (one line) at 360/375/393/430 before and
       after, and the pill goes 67px -> 53px. It gets NARROWER. The word beats
       the glyph here (53 vs 35) because it is priced against "Pipeline" rather
       than against nothing, which is what chose the glyph on the desktop. The
       OVERVIEW still gets none: re-measured at the widest window label, a third
       pill takes it 90px -> 123px at 360 AND 375.
       DESKTOP KEEPS ITS SELF-LINK ON PURPOSE — there both pills render, so the
       dead one is a redundancy. A different, smaller defect.
       AND THIS HALF IS JS-GATED WHERE THE PILL IT REPLACES IS NOT: the shell is
       static and the hash never reaches the server, so until "/app.js" boots (or
       for good, if it never does) the ledger paints the dead self-link. The
       house pill was deliberately built to survive that; this one cannot without
       server-side routing.
       "body." prefixed to match ".route-overview"'s two rules, which the guards
       in test/stylesheet.test.ts match by that exact shape. */
    body.route-pipeline .hpipe { display: none; }
    body.route-pipeline .hplans { display: flex; }
    body.route-pipeline .hplans-icon { display: none; }
    /* "block", not "inline": the parent is a flex container, so a flex item's
       display is blockified whatever this says. Stating the value the browser
       actually computes keeps the sheet an honest record — it has no compiler to
       correct one that lies. */
    body.route-pipeline .hplans-word { display: block; }
    /* AND THE HOME PILL NEEDS NO RULE HERE, which is the whole reason it is the
       house alone at every width (see the shell's own note in server.ts): there
       is no word to take away and no cap to hide, so the control a phone reader
       depends on cannot be switched off by a rule in this block. Measured on the
       running page: 31x25px — the Search pill's own box beside it, and over the
       24px short-axis floor the sheet's other phone-only tap target is built to
       (see ".live-reaper-tap") — and it costs the header 0px on every subpage at
       360 and at 393. */
  }

  /* --- THE PIPELINE PAGE (#/pipeline, src/pipelineview.ts) -------------------
     The header's only NAV LINK takes the search button's pill wholesale (see
     ".search-open, .hnav" above). Its whole delta is that it is an <a> and not a
     <button>: an anchor is not a flex container by default and carries the base
     "a" colour, both of which the shared rule already sets. The base "a" rule
     covers the underline, and "font: inherit" carries body's 1.5 line-height to
     the <button> so the two pills are the same height. NOTHING IS LEFT to
     declare here at desktop width; the phone block at the foot of this sheet is
     where .hnav gets its one rule of its own. */
  .pipe-h1 { font-size: 20px; margin: 4px 0 0; }
  /* The window segment and the three filter selects on one line: the window is
     a REFETCH and the selects narrow what came back, so they sit together but
     with the gap that says they are two different kinds of control. */
  .pipe-controls { display: flex; align-items: center; gap: 18px; flex-wrap: wrap;
    margin: 12px 0 0; }
  .pipe-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pipe-filters select {
    background: var(--panel); border: 1px solid var(--border); color: var(--fg);
    border-radius: 6px; padding: 4px 8px; font: inherit; font-size: 12px;
  }
  .pipe-filters select:focus { outline: none; border-color: var(--accent); }
  .pipe-note { font-size: 11.5px; margin: 10px 0 0; max-width: 90ch; }
  .pipe-note-line { margin-top: 5px; }
  /* The alarm, in both places it appears: the tile and the rows behind it. The
     tile keeps the panel background and spends the danger colour on the number
     — a filled red card in a dark sheet reads as an error state of the PAGE,
     which is not what a nonzero count means. */
  .pipe-alarm { color: var(--danger); }
  .pipe-alarm-card { border-color: var(--danger); }
  /* A row whose merge has no session cannot be opened, so it does not claim it
     can. "tbody tr" sets the pointer for every table on this dashboard; this
     needs the tbody in front of it to outrank that rather than to be scoped. */
  tbody tr.pipe-row-dead { cursor: default; }
  tbody tr.pipe-alarm-row td:first-child { box-shadow: inset 2px 0 0 var(--danger); }
  /* The merges table is the widest thing on the page (nine columns, two of them
     quoted evidence), so it scrolls INSIDE its panel rather than making the
     document scroll sideways. */
  .pipe-scroll { overflow-x: auto; }
  .pipe-table { font-size: 12.5px; }
  /* Not sortable — the base th rule's pointer cursor promises a control that is
     not there. The order is merge order, newest first, and it is the order the
     ledger's own report uses. */
  .pipe-table th { cursor: default; }
  .pipe-table td { vertical-align: top; }
  .pipe-when { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .pipe-reviews { font-size: 11.5px; }
  .pipe-empty { padding: 6px 0 2px; }
  /* A page-level section heading, on BOTH pages. ".pl-h2" is the plans page's
     and differs only in its top margin (28px, the air a page break wants next
     to a row list) — declared together because the two surfaces show the same
     kind of thing and must not look like two, which is the same argument that
     keeps a card's ".pipe-camp" class across both. */
  .pipe-section, .pl-h2 { font-size: 13px; margin: 24px 0 0; color: var(--muted);
    text-transform: uppercase; letter-spacing: .04em; }
  /* Where the cards went. NO RULE, deliberately: it is an ordinary in-flow link
     inside the panel, so it takes the base "a" colour and wraps with the
     sentence in front of it rather than being a button-shaped thing on its own
     line. It had "color: var(--accent)" (what "a" already gives it — the
     element rule beats the parent ".muted" colour it would otherwise inherit)
     and "white-space: nowrap", which contradicted the wrap this comment asks
     for and, once the link text grew to name both places a card can be, pushed
     the panel past a 393px viewport. The class stays on the element as this
     page's only route to "#/plans" at <=560px, which the tests pin. */
  .pipe-camp-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap;
    margin-bottom: 10px; }
  .pipe-camp-title { font-size: 14px; font-weight: 650; cursor: pointer;
    overflow: hidden; text-overflow: ellipsis; max-width: 60ch; white-space: nowrap; }
  /* Same k/v strip as the agent sheet's, re-declared rather than borrowed: the
     sheet's is scoped to a fixed-position dialog and picks up its 560px block. */
  .pipe-stats { display: flex; gap: 20px 22px; flex-wrap: wrap; }
  .pipe-stat .k { font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); }
  .pipe-stat .v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .pipe-census-head { font-size: 10px; text-transform: uppercase; letter-spacing: .06em;
    margin: 14px 0 4px; }
  /* Five tracks: type, count, model, tokens, cost. All five are BOUNDED rather
     than fractional, so the census reads as one compact block on the left of a
     wide card — a fractional first track pushed the money to the right edge of a
     1440px panel with 700px of nothing in between (measured, 2026-08-07). The
     numbers still line up down the card the way the live panel's rail does. */
  .pipe-census-row { display: grid;
    grid-template-columns: minmax(0, 22ch) 4ch minmax(0, 18ch) 9ch 9ch;
    gap: 10px; align-items: baseline; padding: 2px 0; font-size: 12px; }
  .pipe-census-type, .pipe-census-model { overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; }
  .pipe-census-n, .pipe-census-num { text-align: right;
    font-variant-numeric: tabular-nums; }
  .pipe-census-n { color: var(--muted); }
  @media (max-width: 560px) {
    /* The model column is the one of the five a phone can lose: the type names
       the row and the two money columns are the news. */
    .pipe-census-row { grid-template-columns: minmax(0, 1fr) 4ch 8ch 9ch; }
    .pipe-census-model { display: none; }
    .pipe-controls { gap: 10px; }
  }

  /* --- THE PLANS PAGE (#/plans, src/plansview.ts) ---------------------------
     One row per mimir plan file: identity on the left, the LEG TIMELINE in the
     middle, six metrics on the right, and the detail tables underneath when a
     row is opened. Every class here is prefixed ".pl-" so nothing in this
     section can reach a rule the overview or the pipeline page owns — the two
     pages share a header and nothing else.

     THE TIMELINE IS THE LOAD-BEARING VISUAL and its three rules are geometry,
     not decoration (src/plansview.ts carries the argument for each): a parallel
     leg drops to a second LANE, a handover is a dotted rule spanning the whole
     GAP, and every bar has a floor width so a 25-minute leg beside a six-hour
     one stays countable. */
  .pl-h1 { font-size: 20px; margin: 4px 0 0; }
  .pl-tiles { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0 0; }
  .pl-tile {
    background: var(--panel2); border: 1px solid var(--border); border-radius: 8px;
    padding: 6px 12px; min-width: 92px;
  }
  .pl-tile-l { color: var(--muted); font-size: 9.5px; text-transform: uppercase;
    letter-spacing: .05em; }
  .pl-tile-v { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .pl-note-box { font-size: 11.5px; margin: 10px 0 0; max-width: 100ch; color: var(--muted); }
  .pl-note-line { margin-top: 5px; }
  .pl-dim { opacity: .75; }
  .pl-caveat {
    margin-top: 6px; padding: 6px 9px; border-radius: 6px;
    background: var(--warn-bg); color: var(--warn-fg);
  }
  /* How many rows the chips left. Its own line rather than a tile: it is a fact
     about the CONTROL, not one of the eight numbers about the corpus, and a
     ninth tile would have read as one of them. */
  .pl-showing { font-size: 11.5px; color: var(--muted); margin: 8px 0 0; }

  /* --- THE FACET CHIPS ------------------------------------------------------
     One row per group, wrapping — and under 560px each group becomes one
     horizontally scrolling line instead, in the block at the end of this
     section.

     THAT BLOCK IS NOT A FOURTH WIDTH. 560px is the phone breakpoint this sheet
     already has, and this is its sixth block; the width list the round-trip
     guard pins is unchanged, which is what test/stylesheet.test.ts's 5 -> 6
     count is saying. A breakpoint of the BAR's own is what was rejected:
     "when do the chips stop fitting" depends on how many the corpus wrote, so
     there is no width at which it has one answer.

     THE INK IS .log-chip's, deliberately the same declaration rather than a new
     token: --muted alone measures 4.50:1 on --panel2 in light, which IS the
     floor, and the mix moves the right way in both themes at once (5.98:1 dark,
     5.30:1 light — recomputed by test/stylesheet.test.ts, which now walks this
     mix as well as the pill tokens). The pressed chip is the filled --border
     the layout buttons, the page tabs and .log-chip.on already use — one look
     for "this is the one that is on", at 10.96:1 dark / 10.88:1 light. */
  .pl-facets { display: flex; flex-direction: column; gap: 6px; margin: 12px 0 0; }
  .pl-fgroup { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
  .pl-fgroup-l {
    font-size: 9.5px; text-transform: uppercase; letter-spacing: .05em;
    color: var(--muted); min-width: 52px;
  }
  .pl-chip {
    font: inherit; font-size: 11px; line-height: 1; padding: 4px 9px;
    border-radius: 999px; cursor: pointer; background: var(--panel2);
    border: 1px solid var(--border); flex-shrink: 0;
    color: color-mix(in srgb, var(--muted) 85%, var(--fg));
    display: inline-flex; align-items: baseline; gap: 5px;
  }
  /* The accent border is the LIGHT theme's half of "this one is on": the filled
     --border reads as a clear press on dark, and at #d0d7de against a #eaeef2
     chip it is a shade. The same accent ring .pl-plan.pl-open already uses on
     this page, so "selected" looks like one thing. */
  .pl-chip.pl-on {
    background: var(--border); border-color: var(--accent); color: var(--fg); font-weight: 600;
  }
  /* NO OPACITY on the count — the same finding .log-chip carries: .8 over this
     ink puts it under the floor, and the count is the number the chip exists to
     state. It inherits the label's colour, which is measured above. */
  .pl-chip-n { font-variant-numeric: tabular-nums; }
  /* A chip whose live count is 0 UNDER THE CURRENT SELECTION. Dimmed rather
     than hidden: the zero is news about the selection, and a bar whose chips
     came and went as others were pressed would be unreadable.

     IT IS UNDER THE 4.5 FLOOR AND THAT IS DELIBERATE, one rule under a comment
     rejecting .8 for taking the count under it — the difference being that this
     chip is DISABLED. WCAG 1.4.3 exempts text that is part of an inactive
     control from the contrast minimum, and the exemption is the whole point of
     the state: a disabled control has to be visibly unavailable, which is a
     legibility claim about the OTHER chips. Measured with the guard in
     test/stylesheet.test.ts, which recomputes the composite rather than trusting
     this line: 2.22:1 dark / 1.86:1 light. Opacity fades the box's background
     with its text, so no value reaches 4.5 anyway (.7 is still 2.85 in light) —
     the guard holds this between a measured 1.75 floor and the resting ratio
     instead. */
  .pl-chip-empty { opacity: .45; cursor: default; }
  /* The clear button's row. It is ALWAYS in the bar and only sometimes holds
     the button, so pressing the first chip does not push the whole list down —
     21px is the chip's own box, measured on the page (11px line-height, 4px
     padding and a 1px border on each side). */
  .pl-fclear { display: flex; min-height: 21px; }
  .pl-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* THE SORT ROW. Its own bar under the filter bar rather than a seventh group
     inside it: the groups above are AND-ed predicates over which rows are shown
     and this one is not a predicate at all, so sitting inside that stack would
     make it read as one more way to narrow the list. The gap is what says the
     two are different questions; the shared chip vocabulary is what says they
     belong to each other. The negative margin pulls it under the filter bar's
     own reserved clear row instead of adding a second gap.

     ONE DECLARATION AND NO CLASS OF ITS OWN on the chips inside it: a sort chip
     is a .pl-chip and nothing about it renders differently, since the only
     difference — no count element — is an absence. The prototype carried
     .pl-chip-sort { font-variant-numeric: normal } and a .pl-sortgroup class
     with no rule at all; tabular figures are set on .pl-chip-n here, never
     inherited by a chip, so that declaration changed nothing. */
  .pl-sortbar { margin-top: -4px; }
  /* ON A PHONE EACH GROUP IS ONE SCROLLING LINE, not several wrapped ones.
     Re-measured at 360px on the real corpus after the clear row was reserved
     (33 chips over 6 groups on 2026-08-18, the bar's own height read off the page): wrapped
     it is 391px and the first plan row starts at 1052px — a reader who came to
     look at plans gets a screen and a half of controls first. One line per
     group is 183px and the first row starts at 844px, and the group with more
     chips than the width says so by cutting one in half at the edge. The page
     itself still never scrolls sideways (scrollWidth 360 = innerWidth 360): the
     overflow is inside each group's own box, the same thing .pl-sect does for a
     wide table. */
  @media (max-width: 560px) {
    .pl-fgroup { flex-wrap: nowrap; overflow-x: auto; }
    .pl-fgroup-l { position: sticky; left: 0; background: var(--bg); z-index: 1; }
  }
  /* A filtered-out row. Written out even though the UA sheet already does it:
     the rule is one "display: flex" on .pl-plan away from silently doing
     nothing, and what it would leave behind is a filter that filters nothing. */
  .pl-plan[hidden] { display: none; }

  /* --- THE GLOSSARY AFFORDANCE ---------------------------------------------
     A tooltip nobody knows is there explains nothing. Every derived number on
     this page carries its definition (src/plansview.ts, planGlossary) and this
     is what says so: a dotted underline and a help cursor.

     TEXT-DECORATION RATHER THAN A BORDER, because half these sites are table
     cells and headings where a border-bottom would fight the table's own rules.
     On the two BLOCK sites — a tile and a row metric — the block takes the
     cursor and its LABEL takes the underline, since underlining a whole tile
     would put a line under the number too. */
  .pl-def {
    cursor: help; text-decoration: underline dotted; text-underline-offset: 3px;
    text-decoration-thickness: 1px;
  }
  .pl-tile.pl-def, .pl-m.pl-def { text-decoration: none; }
  .pl-tile.pl-def .pl-tile-l, .pl-m.pl-def .pl-m-l {
    text-decoration: underline dotted; text-underline-offset: 2px;
  }
  /* A CHIP IS THE THIRD BLOCK SITE, and the one that also opts out of the help
     CURSOR: it is a button, and a cursor saying "hover me for an explanation"
     over a control whose click filters the page would be a lie about what the
     click does. The pointer stays, and the mark goes on the count — which is
     the derived number the definition is about. */
  .pl-chip.pl-def { text-decoration: none; cursor: pointer; }
  .pl-chip.pl-def .pl-chip-n {
    text-decoration: underline dotted; text-underline-offset: 2px;
  }
  /* ...and the disabled chip takes its cursor back, since the rule above it
     matches at the same specificity and would otherwise offer a pointer over a
     control that cannot be pressed. */
  .pl-chip.pl-chip-empty { cursor: default; }
  /* The timeline's own marks are 3-14px boxes: they carry the same tooltips and
     cannot wear an underline, so the cursor is the whole affordance there. The
     caption underneath is where those counts are pointable and defined. */
  .pl-tl-leg, .pl-tl-hand, .pl-tl-tick { cursor: help; }

  .pl-rows { display: flex; flex-direction: column; gap: 8px; margin: 14px 0 0; }
  .pl-plan {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    overflow: hidden;
  }
  .pl-plan.pl-open { border-color: var(--accent); }
  /* A plan nothing has executed is still a ROW — the backlog is half of what
     this page answers — but it is not the news, so it recedes rather than
     disappearing. */
  .pl-backlog { opacity: .72; }
  /* Three tracks: identity, timeline, metrics. The timeline's is BOUNDED at both
     ends — under ~200px the bars stop being separable, over ~320px the metrics
     drift off the right edge of a wide window. Under 1100px the row stacks,
     which is where the timeline gets the full width instead. */
  .pl-head {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(200px, 320px) auto;
    gap: 14px; align-items: center; padding: 10px 12px; cursor: pointer;
  }
  .pl-head:hover { background: var(--panel2); }
  .pl-ident { min-width: 0; }
  .pl-title { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap;
    font-size: 13.5px; font-weight: 600; }
  .pl-dot { width: 8px; height: 8px; border-radius: 50%; flex: none;
    background: var(--muted); }
  /* ONE RULE PER VALUE THE CORPUS ACTUALLY WRITES, and "proposed" is the one
     that was missing: 45 of 177 rows carry it — the whole backlog story — and
     they drew the anonymous fallback dot, identical to "superseded" and to a
     plan with no plan_status at all. Its grey is LIGHTER than --muted on
     purpose — proposed is work that has not started — but a lighter grey is
     only HALF the separation from "will not be", and the shipped half: the two
     greys measure 1.45:1 apart. The ring on superseded is the other half; the
     token block's note has the numbers and why no grey can replace it.
     (There was also a ".pl-status-inflight" here, spelled
     without the hyphen, matching nothing: every corpus row spells it
     "in-flight", and the class comes from plan_status lowercased with
     everything outside [a-z-] stripped, so the two can never both occur.) */
  .pl-status-shipped { background: var(--accent2); }
  .pl-status-in-flight { background: var(--accent); }
  .pl-status-proposed { background: var(--status-proposed); }
  .pl-status-ready { background: var(--warn); }
  .pl-status-blocked { background: var(--danger); }
  /* SUPERSEDED IS THE ONE THAT IS NOT A FILL, and the ring is doing real work
     rather than decorating: it is the only channel that separates it from the
     other two quiet greys in BOTH themes. Filled, it was --muted against
     proposed's --status-proposed at 1.45 dark / 1.56 light, and identical to
     the anonymous fallback below — three meanings, one dot. The token block
     above has the measurements and why no pair of greys can fix it.
     "box-shadow: inset", not a border: the dot is 8px and the ring must not
     change that, and an inset shadow cannot interact with box-sizing the way a
     border can. 1.5px of ring leaves a 5px hole, which is legible at this size.
     THE OTHER TWO STATES STAY FILLED so the ring means one thing. */
  .pl-status-superseded {
    background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted);
  }
  /* NO plan_status AT ALL — an EXPLICIT rule, not the fallback it inherits.
     .pl-dot own --muted was the fallback, so "no status was written" and
     "superseded" painted the same dot and only the "title" told them apart; now
     the ring above does. Written out even though it duplicates the fallback,
     because a state that renders correctly by accident is one edit from not:
     the corpus has no row in it today (all 177 carry a plan_status), which is
     exactly the kind of case that regresses unseen. */
  .pl-status-none { background: var(--muted); }
  /* Two lines and then an ellipsis: the descriptions in the corpus run to a
     paragraph, and a row whose height is set by its prose is a list that cannot
     be scanned. */
  .pl-desc {
    color: var(--muted); font-size: 12px; margin-top: 2px;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    line-clamp: 2; overflow: hidden;
  }
  .pl-meta { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; align-items: center; }
  .pl-pill {
    display: inline-flex; align-items: center; gap: 4px;
    background: var(--panel2); border: 1px solid var(--border);
    border-radius: 999px; padding: 1px 8px; font-size: 11px; color: var(--muted-pill);
    white-space: nowrap;
  }
  /* THE BORDER KEEPS THE SEMANTIC TOKEN, THE INK TAKES THE PILL ONE. A 1px rule
     is a non-text mark and owes 3:1; the 11px word inside it owes 4.5:1 and was
     the half that missed, in light, on all four of these (see the token block).
     Splitting them is what --accent-pill already does one line down, and it is
     why the hues on this row still read as the same four colours. --pl-bad keeps
     --danger for both: 4.66 dark / 4.59 light, the one that already cleared. */
  .pl-pill.pl-ok { border-color: var(--accent2); color: var(--accent2-pill); }
  .pl-pill.pl-warn { border-color: var(--warn); color: var(--warn-pill); }
  .pl-pill.pl-bad { border-color: var(--danger); color: var(--danger); }
  .pl-pill.pl-info { border-color: var(--accent); color: var(--accent-pill); }
  .pl-pill.pl-violet { border-color: var(--plan-plan); color: var(--plan-plan-pill); }
  .pl-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  /* A SLUG PILL IS RECOVERABLE AT PHONE WIDTH. The longest corpus slug measured
     355.8px in a 360px viewport and simply ran off the row: no ellipsis (a flex
     container is not a block container, so "text-overflow" did nothing on the
     base pill), and no title to fall back on. Inline-block gets the ellipsis;
     the painter supplies the title. Both the meta row's slug and the foot's
     relPath take it — they are the same pill. */
  .pl-pill.pl-mono {
    display: inline-block; max-width: 100%; overflow: hidden;
    text-overflow: ellipsis; vertical-align: bottom;
  }
  .pl-metrics {
    display: flex; gap: 12px; justify-content: flex-end; flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
  }
  .pl-m { text-align: right; min-width: 52px; }
  .pl-m-v { font-size: 15px; font-weight: 600; }
  .pl-m-l { font-size: 9.5px; color: var(--muted); text-transform: uppercase;
    letter-spacing: .04em; }
  .pl-m.pl-hot .pl-m-v { color: var(--warn); }
  /* The second number on a metric cell or tile: the rounds cell's extra waves
     (+6), or a findings count's verdict-missing reviews. SMALLER AND MUTED so
     the cell still reads as one figure at a glance: the pair is "4, and there
     were 6 more waves besides", not two equal numbers competing for the eye.
     It stays muted under .pl-hot too — the heat belongs to the worst merge,
     which is what the big number says. */
  .pl-m-sup {
    font-size: 10px; font-weight: 600; color: var(--muted); margin-left: 3px;
    vertical-align: 1px;
  }
  /* A number in an opened row's table that the row header called out — today
     just the rounds cell of a merge that came back. Weight AND colour, because
     the tables in a disclosure are dense and colour alone at .pl-table's 11.5px
     is a hint. It marks the FIRST step of the axis's two-step ladder (>= 2,
     where a tick turns warn); the axis takes a second step at >= 3 that this
     does not, so a 3-round merge is marked here exactly as a 2-round one is. */
  .pl-hot-n { color: var(--warn); font-weight: 600; }

  /* --- BUILD VS. REWORK, in the opened row ---------------------------------
     One stacked bar of this plan's whole spend. The colours are the page's
     existing vocabulary and not a new palette: build takes the leg colour
     (--plan-build, the same blue a build leg is drawn in on the axis above),
     review and fix take the two warn/danger inks the rounds numbers already
     use, and plan review takes the handover violet — a plan review IS the
     purple half of this page, the design work rather than the diff work. The
     two segments that may never be folded into the ratio are deliberately
     COLOURLESS — one --muted at two opacities, since both are absences and only
     one of them was even dispatched.

     THE PROTOTYPE PAINTED THE UNLABELLED SLICE --border2, WHICH THIS SHEET DOES
     NOT DEFINE. Rendered as --border it is 1.21:1 against the bar's own --panel2
     (computed on the token values, dark; 1.25 light) and the slice was
     INVISIBLE: on claude-usage-drilldown-layout-v2, $87.66 of unlabelled spend
     — 27% of the bar's width — read as empty track beside the main loop's grey.
     Drawing it at full width is the whole point, so it has to be seen. It is the
     SAME ink as the main loop at a lower opacity (1.78:1 dark / 1.56 light
     against the track, against the main loop's 2.51 / 2.08) plus the hatch this
     sheet already uses for "this bar carries a second fact" — texture rather
     than a hue, because unlabelled is not a category either.

     THE GEOMETRY, one line each. 12px of height shows about 1.7 vertical repeats of
     the 2px/5px hatch (its 135° period is ~7px tall) and still reads as a rule under the heading rather than as a
     chart. The margin is 6px top and bottom, the sheet's block rhythm — it
     shipped 6px 0 5px and the 5 was never tuned, so it is a 6. The legend's
     4px/14px is a tight gap between wrapped lines and a wide one between
     keys, so a wrapped legend reads as rows and not as a grid. The swatch is
     9px against 10.5px text — under the cap height, so it reads as a key and
     not as a bullet. */
  .pl-rw-bar {
    display: flex; height: 12px; border-radius: 3px; overflow: hidden;
    background: var(--panel2); margin: 6px 0;
  }
  /* THE 2px FLOOR IS A LIE THE BAR TELLS ON PURPOSE: a share under 2px of the
     bar's width draws AT 2px, so a $0.20 slice of a $900 plan is visible and
     slightly over-wide. The widths still sum to 100%, so flex shrinks EVERY
     segment a hair to absorb the extra (measured at 360px: 111.34px → 110.83px
     on the largest slice; nothing is clipped). */
  .pl-rw-seg { min-width: 2px; cursor: help; }
  .pl-rw-build { background: var(--plan-build); }
  .pl-rw-review { background: var(--warn); }
  .pl-rw-fix { background: var(--danger); }
  .pl-rw-planrev { background: var(--plan-hand); }
  .pl-rw-scout { background: var(--plan-tick); }
  .pl-rw-untyped {
    background-color: var(--muted); opacity: .35;
    background-image: repeating-linear-gradient(135deg,
      rgba(255, 255, 255, .38) 0 2px, rgba(255, 255, 255, 0) 2px 5px);
  }
  /* THE HATCH SWAPS SIDES WITH THE THEME, because one hatch is not theme-aware
     — white stripes lift a slice off a dark track and BURY it on a light one.
     Measured over CDP against the bar's own track, flat vs. striped: dark
     1.775 -> 2.223, light 1.558 -> 1.275. The light hatch was taking the slice
     BELOW the flat ink it is there to make visible, and the 9px legend swatch
     with it. Black at .28 restores the direction: light 1.558 -> 1.748, on the
     bar and on the swatch alike (one rule, both nodes). */
  @media (prefers-color-scheme: light) {
    .pl-rw-untyped {
      background-image: repeating-linear-gradient(135deg,
        rgba(0, 0, 0, .28) 0 2px, rgba(0, 0, 0, 0) 2px 5px);
    }
  }
  .pl-rw-main { background: var(--muted); opacity: .55; }
  .pl-rw-legend {
    display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 10.5px;
    color: var(--muted);
  }
  .pl-rw-key { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .pl-rw-sw { width: 9px; height: 9px; border-radius: 2px; flex: none; }
  .pl-rw-note { font-size: 11px; color: var(--muted); margin-top: 6px; max-width: 90ch; }

  /* THE TIMELINE BOX. 52px is not a taste: lane 2 ends at 35px and the caption
     sits on the bottom edge, so a shorter box puts the caption's text through
     the parallel lane. */
  .pl-tl { position: relative; height: 52px; }
  .pl-tl-track {
    position: absolute; left: 0; right: 0; top: 12px; height: 14px;
    background: var(--panel2); border-radius: 4px;
  }
  .pl-tl-leg {
    position: absolute; top: 12px; height: 14px; border-radius: 4px;
    background: var(--plan-build); min-width: 3px;
    box-shadow: 0 0 0 1px var(--panel);
  }
  .pl-tl-leg.pl-role-plan { background: var(--plan-plan); }
  /* A READ leg is the same body of work, quieter — and the legs table says the
     same thing in the way a pill can: the DEFAULT (muted) pill rather than the
     violet one, because opacity on a border-and-text pill drops it under the
     4.5:1 floor the rest of this sheet is measured against. The two encodings
     have to agree; they disagreed for a whole PR. */
  .pl-tl-leg.pl-role-read { background: var(--plan-plan); opacity: .55; }
  /* A shared session's bar is HATCHED rather than recoloured: the hue already
     carries the leg's role, and the marker has to be readable beside it without
     taking that away. */
  .pl-tl-leg.pl-shared {
    background-image: repeating-linear-gradient(135deg,
      rgba(255, 255, 255, .38) 0 2px, rgba(255, 255, 255, 0) 2px 5px);
  }
  /* The parallel lane. Thinner as well as lower, so the two lanes are separable
     at a glance and the row does not read as two equal tracks. */
  .pl-tl-leg.pl-lane2 { top: 28px; height: 7px; }
  /* THE HANDOVER: a dotted rule spanning the gap, at bar height, with a small
     arrowhead at the end it resumed in. A tick at the boundary was invisible at
     row scale — and the gap is the thing worth seeing. */
  .pl-tl-hand {
    position: absolute; top: 18px; height: 0;
    border-top: 2px dotted var(--plan-hand); opacity: .9;
  }
  .pl-tl-hand::after {
    content: ""; position: absolute; right: -1px; top: -3px;
    border-left: 5px solid var(--plan-hand); border-top: 4px solid transparent;
    border-bottom: 4px solid transparent;
  }
  /* THE TICK LADDER — every mark's BOTTOM EDGE sits at 11px and the taller ones
     grow UPWARD from it. There are 12px of clear air above the track (which
     starts at 12px and runs to 26px); the ladder uses 11 of them and leaves the
     twelfth as the gap that keeps a full-height mark off the bar. Downward is
     not available: a tick that grows down paints over the leg bar it belongs
     to, which the first cut of the rounds steps did for 3-7px on 40 corpus
     marks.

     3px STEPS, plain 5 / two rounds 8 / three or more 11. The first cut spent
     the same 11px in 2px steps off a 7px plain mark, and 2px on a 3px-wide mark
     is not a difference the eye resolves in a 14px strip — it halved the
     discrimination between "came back once" and "came back more", which is the
     whole reason the rungs exist. Widening the steps costs the plain mark
     height it does not need: it says "a merge happened", and there are far more
     of them than of everything else on this axis. */
  .pl-tl-tick {
    position: absolute; top: 6px; width: 3px; height: 5px;
    background: var(--plan-tick); border-radius: 1px;
  }
  /* The alarm mark, and the only red on this row: a merge that landed with no
     review evidence and no stated floor. It shares the top of the ladder with a
     three-round mark — there is no room above 0 for a rung of its own — so the
     dimension that makes it dominant besides colour is WIDTH: 4px against the
     3px every other tick is drawn at, on the tallest body available. */
  .pl-tl-tick.pl-alarm { background: var(--danger); height: 11px; top: 0; width: 4px; }
  /* A MERGE THAT CAME BACK. Two steps only — see the tick loop in plansview.ts,
     where the count that justifies two rather than four is measured. They grow
     upward off the shared bottom edge, so the marks read as a bar chart of
     depth: taller is more rework, and no head sits below another's foot. Warn,
     not danger: needing a second round is the process working, and the red on
     this row is reserved for the merge that skipped review entirely. Width is
     left alone at 3px — it is the alarm's dimension. */
  .pl-tl-tick.pl-rounds2 { top: 3px; height: 8px; background: var(--warn); }
  .pl-tl-tick.pl-rounds3 { top: 0; height: 11px; background: var(--warn); }
  /* The alarm outranks both, and has to RESTATE THE GEOMETRY to do it: this rule
     ties the two above on specificity and wins only by sitting later, so a
     property it leaves out is taken from them. Colour alone left an alarming
     two-round merge 3px wide — the one mark on this axis that must be found
     first, drawn at every other mark's width. */
  .pl-tl-tick.pl-alarm.pl-rounds2, .pl-tl-tick.pl-alarm.pl-rounds3 {
    top: 0; height: 11px; width: 4px; background: var(--danger);
  }
  .pl-tl-cap {
    position: absolute; bottom: 0; left: 0; right: 0;
    font-size: 9.5px; color: var(--muted); display: flex;
    justify-content: space-between; gap: 6px;
  }

  /* --- the opened row -------------------------------------------------- */
  .pl-body { border-top: 1px solid var(--border); padding: 12px; background: var(--panel2); }
  /* The plan's own status_note, which runs to a paragraph on a shipped
     campaign: quieter than the tables under it, because it is context and they
     are the record. */
  .pl-note-block { font-size: 12px; color: var(--muted); margin: 0 0 10px;
    max-width: 110ch; }
  .pl-cols2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; }
  .pl-sect > h3 {
    font-size: 10px; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted); margin: 0 0 6px; font-weight: 600;
  }
  /* Wide content scrolls inside its own box; the page must never scroll
     sideways. */
  .pl-sect { overflow-x: auto; }
  .pl-table { border-collapse: collapse; width: 100%; font-size: 11.5px; min-width: 320px; }
  .pl-table th {
    text-align: left; font-weight: 600; color: var(--muted); font-size: 10px;
    text-transform: uppercase; letter-spacing: .04em; padding: 3px 6px;
    border-bottom: 1px solid var(--border);
  }
  .pl-table td { padding: 4px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
  .pl-table tr:last-child td { border-bottom: none; }
  .pl-table td.pl-r, .pl-table th.pl-r { text-align: right; font-variant-numeric: tabular-nums; }
  .pl-trunc { max-width: 34ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* A leg's title opens its session, and it says so by being accent ink — the
     first cut declared 'inherit' to keep the table quiet and read as unclickable
     text to the person who asked for the link.
     --accent-pill, NOT --accent, and it is the token's own reason: this is 11.5px
     text on --panel2, where plain --accent misses the 4.5 floor: #0969da on
     #eaeef2 is 4.4529, recomputed from the two hexes the rendered page reports
     (dark is the same value either way). The global anchor rule would otherwise
     supply --accent here, which is how the merges table's PR anchors sit at
     that same 4.4529 —
     theirs is a pre-existing miss this does not widen to the legs table's main
     text column. --accent-pill's contrast is already walked by
     test/stylesheet.test.ts's ink floor, so this rides that guard. */
  a.pl-session { color: var(--accent-pill); }
  a.pl-session:hover { text-decoration: underline; }
  /* The join between two legs gets its own row rather than a cell: it is what
     the page exists to make visible. */
  .pl-note-row td { border-top: 1px dashed var(--border); }
  .pl-note { font-size: 10.5px; color: var(--warn); padding: 2px 6px 4px; }
  .pl-note-par { color: var(--plan-plan); }
  .pl-empty { color: var(--muted); padding: 14px; text-align: center; }
  .pl-steps { display: flex; gap: 3px; flex-wrap: wrap; }
  .pl-step {
    min-width: 26px; height: 20px; border-radius: 4px; border: 1px solid var(--border);
    background: var(--panel); color: var(--muted);
    display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-variant-numeric: tabular-nums;
  }
  .pl-step-done { background: var(--accent2); border-color: var(--accent2); color: var(--bg); }
  .pl-census { display: flex; gap: 6px; flex-wrap: wrap; }
  .pl-foot { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  /* ONE WIDTH, AND IT IS THE SHEET'S EXISTING ONE (test/stylesheet.test.ts
     pins the max-width list). 1100 is where the overview's top row already
     stops being two columns, so this page's row and its two detail columns
     collapse on the same crossing rather than introducing a third and a fourth
     layout band nobody has looked at. Stacked, the timeline gets the row's full
     width — more axis, not less, so none of the three rules above change. */
  @media (max-width: 1100px) {
    .pl-head { grid-template-columns: minmax(0, 1fr); }
    .pl-metrics { justify-content: flex-start; }
    .pl-cols2 { grid-template-columns: 1fr; }
  }

  /* --- the unplanned campaigns, below the rows -------------------------- */
  /* The heading of a SECTION rather than of a panel, so it does not take the
     ".panel h2" rule above (13px, margin 0 0 12px) — this one has no box around
     it and needs the air a page-level break wants. Everything else about it is
     ".pipe-section"'s and is declared WITH it above; only the top margin
     differs, 28px against 24px, because this one breaks a list of rows rather
     than following a table. The cards themselves are ".panel .pipe-camp" and
     bring their own 16px margins, so this block sets no gap — and ".pl-unplanned"
     needs no rule of its own: it had "margin-top: 4px", which collapsed under
     the heading's own 28px and moved nothing. */
  .pl-h2 { margin-top: 28px; }

  /* ========================================================================
     THE PHONE LAYOUT (portrait). One block rather than a rule tucked beside
     each subject, because unlike the four other 560px blocks in this sheet
     (.sheet-stats, .limits-panel, .sp-palette and .pipe-census-row above — each
     a local tweak to one component) this one is a different ARRANGEMENT of the
     live panel, and it is only legible read end to end.

     IT SITS LAST ON PURPOSE. Everything here overrides a base rule declared
     above it at equal specificity, so source order is what makes it win. The
     only thing after it is the reduced-motion block, which must stay last for
     its own documented reason.

     WHAT IT IS FOR, measured in headless Chrome at 393x852 (iPhone 15,
     portrait) against the real dashboard on 2026-08-05:

       * The document was 748px wide in a 393px viewport — the page scrolled
         sideways and every panel was half off-screen.
       * On a live row, .live-rail alone measured 329px inside a row whose
         content box is 311px — a PRE-FULL-BLEED box, like every figure in this
         section: the frame rules below have since moved 26px of panel padding
         and border into the row, and the same box measures 337px now (the
         chain at 393px today is .live-row 369 -> .live-parent 357 -> a subagent
         row 337). Both other cells were therefore squeezed to
         WIDTH 0: .live-main (twisty, dot, project, title, model, age — which
         session this is) and .live-marks (what it is doing). The row rendered
         as four money columns and nothing else.

     The rail is not at fault. Its fixed tracks are what let the money be read
     straight down the panel, and that is worth more than it costs at every width
     this panel was designed for. 12ch + 11ch + 13ch + 8ch was simply more than a
     393px phone has, so on a phone the row stops being one line.

     THE ONE-TRACK RAIL DOES NOT RETIRE THIS BLOCK (live-row v3). The rail is
     83.1px now, which a phone can afford — but ".live-main"'s own floor is
     402.2px (see its note above) against a 357px row — the full-bleed frame
     below widened it from 331, and the floor still overruns it by 45px — so the
     identity cell still does not fit on one line at 393px and this stacking is
     still what puts the
     project, the title and the money on lines a phone can read. What the cut
     changes here is only the rail's own track list, below.
     (THE FLOOR IS BIGGER IN HERE SINCE PR 4, not smaller: the twisty's column is
     28px at this width rather than 12, so the phone's own floor is 418.2px
     against the same 357px row — 61px of overrun. The conclusion is the one
     above, harder.)

     LANDSCAPE IS NOT FIXED BY THIS BLOCK, AND IS NOT FINE. 560px was chosen as
     the portrait breakpoint the sheet already had, which leaves iPhone 15
     landscape (852px) on the desktop layout. Measured there against this same
     corpus: .live-main is 178px, and after the twisty (12), the dot (8), the
     title's 12ch floor (90.7) and the age, .live-proj is squeezed to
     WIDTH 0 on two rows of three and 11.2px on the third — the project name is
     gone entirely, and the title is cut to its floor. That is the same defect
     as portrait's, one step less severe: portrait loses the whole identity
     cell, landscape loses only the project half of it.
     It is left alone on purpose, not because it works: the reader asked for
     portrait first and reported landscape as usable, and widening this block to
     cover 852 would put the stacked layout on any desktop window under 900px
     too. See "Known gap" in docs/dashboard.md — the fix is a decision about
     breakpoints, not a missing rule. The 561-747px band has the ORIGINAL bug in
     full (at 700px the document is 747px wide and .live-main is 73px).

     THIS SHEET HAS NO COMPILER (see the repo CLAUDE.md, and test/stylesheet.
     test.ts, which exists because an orphaned comment tail in this block's
     prototype silently deleted a whole rule while tsc and 1600 tests stayed
     green). After touching anything below, load the page on a phone and look.
     ======================================================================== */
  @media (max-width: 560px) {
    /* 24px of side padding on a 393px screen is 12% of the viewport spent on
       nothing. The clip is a guard, not a fix: with everything below in place
       the document measures exactly 393px with no uncontained overflow, and
       this only catches a future row whose content is wider than anything in
       the corpus today. */
    body { overflow-x: hidden; }
    /* "justify-content: flex-start" UNDOES THE BASE RULE'S "space-between",
       and it is the other half of dissolving ".header-right" below: with the
       group gone, its four children are the header's own flex items, and
       space-between spread the chip, the two pills and the refresh dot evenly
       across 369px — four unrelated things rather than one group. Left-packed
       at a 14px gap is the grouping the box used to provide. It matters most on
       the routes with NO totals row (session, pipeline), where that line is all
       the header has. */
    header { padding: 10px 12px; gap: 8px 14px; justify-content: flex-start; }
    main { padding: 12px 12px 48px; }
    .panel { padding: 12px; overflow-x: auto; }

    /* THE HEADER IS WHAT STANDS BETWEEN THE READER AND THE LIVE PANEL, and on
       a phone that is most of the complaint: with only the padding fixed, the
       first live row began 690px down an 852px screen. So the header keeps
       what a glance needs (the totals, the window's money) and sheds what
       only a sit-down session uses — the "activity window" caption above a
       control whose own buttons say what it is.

       THE HEADER IS THREE LINES OF 212px, AND THIS TAKES IT TO TWO OF 90
       (measured, 393x852, the corpus scripts/measure-live-row.ts injects; the
       first record here said 89 and the harness says 90).
       Three cuts, in the order they pay:

         * THE APP'S OWN NAME GOES (42px + its 8px row gap). The page is the
           only thing on a phone's screen; nothing on it is asking which app
           this is. ".sub" goes with it ON THE OVERVIEW ONLY — see the rule
           below, which is the fix round's correction — and both are HIDDEN
           rather than removed, so "#sub" is still in the shell every desktop
           width and test/webclient.test.ts read it out of.
         * THE ELEVEN-STOP SCALE BECOMES A CHIP (62px -> 26px), which is a
           render-time branch and not a rule in here: see ".window-chip" and
           ".wpick" above, and "renderWindowBar" in webclient.ts. (26, not the
           28 first recorded: the chip's border box measures 26px at both
           labels, re-measured on the running page.)
         * AND THE GROUP AROUND THE RIGHT-HAND FURNITURE DISSOLVES, below.

       WHY "display: contents" EARNS ITS KEEP. ".header-right" exists to hold
       the totals and the two pills against the header's right edge, which at
       this width is a group of one line's worth of things spread over two:
       ".hstats" is "width: 100%" (it must be — see the N-up grid below), so
       the pills can never share its line, and the chip outside the group can
       never share the pills'. Dissolving the box makes all four direct
       children of "header"'s own flex, where "order" puts the totals on their
       own line and the chip beside the pills on the next — one line saved
       (26px + 8px of gap), and the group's "gap: 20px" gives way to the
       header's own 8px/14px, which is what this width wants anyway. */
    .htitle h1 { display: none; }
    /* AND THE CAPTION GOES ONLY ON THE OVERVIEW — the fix round's correction,
       and the reason the rule above names the "h1" rather than the group.
       "#sub" is not one caption. It is the overview's "mini · updated 2m ago",
       which is the stamp this block is happy to spend (the refresh dot stays,
       and it is the live half of the same fact); on the other three routes it is
       the PAGE'S OWN IDENTITY — "claude-usage · mini" on a session, the project
       name on a project page, "shipping pipeline" on the ledger. Hiding the
       group everywhere took the session page's HOST off the phone entirely:
       "d.hosts" has no second display site anywhere on that page (grepped), and
       mini vs macpro is an invariant this dashboard is built around.
       THE CLASS IS THE ROUTE, written by "renderRoute" on every entry (see its
       "route-overview" toggle) — one class for four routes, because the question
       is "is this the front page" and not "which page is this". */
    body.route-overview .htitle { display: none; }
    .header-right { display: contents; }
    /* THE TOTALS LEAD, and everything else follows on one line after them:
       money is what a glance is for, so it gets the line the thumb does not
       have to scroll to. ".hstats" is "width: 100%", so it takes a row of its
       own and pushes every higher "order" onto the next — which is the whole
       ordering rule now that the group box is gone. Equal "order" on the other
       three keeps them in document order: chip, Pipeline, Search. (It was four
       until the fix round took the refresh dot out of the flow entirely, below —
       "order" on an absolutely positioned box does nothing, and a declaration
       that does nothing is worse than no declaration.)
       (It used to be ".hnav, .search-open { order: 2 }" for a narrower reason:
       inside the group, ".hnav" at the default 0 sat AHEAD of the totals and
       ".search-open" at 2 sat behind them — one pill on each side — and that
       cost 38px. Same fix, one level up.) */
    .hstats { order: 1; }
    .hwindow, .hnav, .search-open { order: 2; }
    /* AND THE REFRESH DOT LEAVES THE FLOW ALTOGETHER — the fix round's second
       correction, and it is worth 15-20px of the A1 gate. As a flex item the dot
       is 8px of content plus the header's 14px column gap, and line 2 has no
       slack to give: with the chip reading "Since reset" (the widest label the
       control has, and the DEFAULT window) the dot wrapped to a third line.
       MEASURED on the running page before this rule, chrome above row 1 against
       a gate of 200: 215px at 360 and at 375, 195 at 393 — the design point
       squeaked through and the two commoner phones did not.
       ABSOLUTE, IN THE HEADER'S OWN PADDING BAND, which is the one place on this
       header that never holds anything: the top-left 12px is the title's (hidden
       here) and everything else starts below the 10px padding-top. It cannot
       collide with the totals grid under it (which starts at y=10) or with the
       chip's line, at any label, on any route — including the ones that clear
       ".hstats" and have only one line. "header { position: relative }" is what
       it resolves against; without that it would anchor to the viewport and
       scroll away from the page it reports on. */
    header { position: relative; }
    .refresh-dot { position: absolute; top: 3px; right: 12px; }
    /* AND AN EMPTY ONE IS NOT A FLEX ITEM. The session and pipeline routes
       clear both of these ("setWindowBar(null)" and "hstats.replaceChildren()"),
       and ".hstats" is "width: 100%" — so an empty one still claims a whole
       flex line, of height 0 and a row gap, with the empty ".hwindow" pushing
       the two pills a gap further right on the line below. Both are the header's
       own children here, so they say so themselves. */
    .hwindow:empty, .hstats:empty { display: none; }
    /* The totals as an N-up grid, not a wrapping flex row: at 28px of gap the
       four they used to be wrapped 3 + 1, spending a whole line on ALL TIME.
       THREE COLUMNS SINCE "TODAY" LEFT THE ROW (webclient.ts's "renderHeader"
       says why — it cost 95px of the desktop header's one-line threshold): a
       fourth track here would be an empty column holding a third of the width
       away from the three that are left. The count is pinned against the
       rendered stat list in TEST/WEBCLIENT.TEST.TS — not in this sheet's own
       tests, which read braces rather than values and stay green either way. */
    .hstats {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 4px 8px; width: 100%;
    }
    .hstat .val { font-size: 13px; }
    .hstat .label { font-size: 9px; }
    /* A BELT ON THE CAPTION, not the thing that hides it: at this width
       "renderWindowBar" never builds a ".window-bar-label" at all. It is kept
       for the one frame in which that is not true — a window dragged across
       560px paints CSS first and re-renders on the "PHONE_MEDIA" listener — and
       for a bar rendered wide and read narrow. */
    .window-bar-label { display: none; }
    /* The chip and its total are a pair, not a row: no "width: 100%" here (that
       is what made the scale take a line of its own), so ".hwindow" shrinks to
       the chip and shares the pills' line. */
    .window-bar { flex-wrap: wrap; gap: 6px 10px; }

    /* THE TAB STRIP SCROLLS IN ITS OWN BOX rather than wrapping: its stops are
       an ordered set (Projects … MCP) and a set broken over rows reads as
       several groups. It needs "width: auto" as well as the overflow, because
       its base rule is "width: fit-content": such a box sizes to its children
       and never notices the parent it is overflowing, so it has to be told to
       take the width it is given before it can be told to scroll inside it.
       ".seg" is here for the same reason and a different control — the header's
       eleven-stop scale was the original subject and is now a chip, but the
       pipeline page's own window segment is still a ".seg" at this width, as is
       the picker's list of stops. */
    .seg { overflow-x: auto; max-width: 100%; }
    .seg button { flex: 0 0 auto; }
    .tabs { width: auto; max-width: 100%; overflow-x: auto; }
    .tab { flex: 0 0 auto; }
    .seg, .tabs { scrollbar-width: none; -webkit-overflow-scrolling: touch; }
    .seg::-webkit-scrollbar, .tabs::-webkit-scrollbar { display: none; }
    /* AND A FADE AT ITS RIGHT EDGE, because a scroll box with no scrollbar and
       no half-visible item is indistinguishable from a complete one. Measured
       at 393px: the tab strip is 421px of content in a 367px box (MCP entirely
       off). Overlay scrollbars on iOS appear only DURING a scroll, so without
       this the only way to discover the rest is a blind sideways swipe on
       something that looks finished.

       ONLY WHERE THE CONTENT ACTUALLY OVERFLOWS. CSS cannot ask "are you
       scrollable", and an earlier version masked every ".seg" — which put a
       fade over the word "Tokens" in the two-button Cost/Tokens control
       (112px of content in a 112px box). A fade there is a worse bug than the
       one it fixes: it promises content that does not exist. The window scale
       used to be the other arm of this rule and is not on the page at this
       width any more, which is why ".tabs" now stands alone. */
    .tabs {
      -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
      mask-image: linear-gradient(to right, #000 calc(100% - 22px), transparent);
    }

    /* ------------------------------------------- every OTHER panel's frame --
       THE LIVE PANEL'S BLEED, TAKEN FOR THE REST OF THE PAGE. Measured at
       393px: a card's content column runs 25..368 — 343px — where a live row
       runs 12..381. The panel escapes main's padding with a negative margin
       and drops its own side border, keeping its 12px of padding as the
       inset, and the column becomes 369: +26, which is main's 24 freed by the
       negative margin plus the 2px of border. Nothing is traded here — the
       panel's own padding stays, which is what makes this rule two
       declarations shorter than the live panel's pair below. The
       background and the top and bottom hairlines stay, so consecutive panels
       still read as separate bands.

       A DESCENDANT SELECTOR, NOT A PARENT LIST: panels mount under six
       different boxes today (".layout", ".row-top", ".row2", the overview
       body's wrapper, "details.stats-fold", "main" itself — read off the
       running page at 393px), and a list of six is what the seventh renderer
       is not added to.

       WHAT WINS THE CASCADE IS THE EXCLUSIONS, NOT "main". ":not()" carries
       its argument's specificity, so the three of them alone are (0,4,0) —
       already past ".row-top > .panel, .row2 > .panel { margin: 0 }" (0,2,0)
       above, which a bare ".panel" (0,1,0) would lose to silently. Verified
       against a browser rather than argued: with "main " stripped the rule
       still resolves margin-inline to -12px. "main " is SCOPE — every .panel
       today is inside <main id="app">, and the palette and the agent sheet
       that mount on <body> render none, so this keeps the bleed off the first
       one that does.
         * ".live-panel" is DEFENSIVE, not load-bearing today: its own pair
           below declares the same three values, so removing this would change
           nothing rendered. It is here so a future third mount parent cannot
           give that panel this rule's bleed without its children's inset —
           the half-fire the pair guards against.
         * ".pipe-camp" is a campaign CARD in a list, where the box is the item
           boundary rather than page furniture.
         * ".panel-expanded" is "position: fixed; inset: 16px" over a backdrop,
           and margins on a fixed box feed its inset equation — bleeding it
           would move the modal off its inset, not widen the page.

       ONE THING A FUTURE ROW LAYOUT CAN BREAK: a bled panel is 393 wide
       inside a ".row-top" of 369, so the row measures 12px of overflow it
       does not paint (both axes compute "visible" today, is-row-sized
       included). An "overflow: hidden" or "auto" added to ".row-top" or
       ".layout" would clip that 12px off every panel's right edge. */
    main .panel:not(.live-panel):not(.pipe-camp):not(.panel-expanded) {
      margin-inline: -12px; border-inline: 0; border-radius: 0;
    }
    /* AND THE STATS FOLD'S SUMMARY GOES WITH THEM. It is not a ".panel" — it
       is the session page's heading for the panels inside the fold, and a
       rule line plus some air is what stands in for the box it does not draw
       (see "details.stats-fold > summary" above). Left inset it drew a
       hairline 12..381 directly above a panel running 0..393, which reads as
       a card edge that gave up halfway. Margin out, padding back, so the
       hairline reaches the glass and the words do not move. */
    details.stats-fold > summary { margin-inline: -12px; padding-inline: 12px; }

    /* ----------------------------------------------- the live panel's frame --
       FULL BLEED, AND FURTHER THAN THE RULE ABOVE GOES — that one bleeds the
       frame, this one also hands the inset to the panel's own children, which
       is what a row separator reaching the glass needs. Measured at 393px:
       main's 12px each side, the panel's 12px each side and its 1px border
       are 50px of
       screen spent on frame, and ".live-row"'s text column is 343px inside a
       393px viewport. The reasoning, the prices and the acceptance numbers are
       in docs/dashboard.md; what is here is what a reader of the RULES needs.

       (0,3,0), BOTH PARENTS NAMED, and that is not decoration. On the overview
       the panel is a direct child of ".row-top", where
       ".row-top > .panel, .row2 > .panel { margin: 0 … }" already declares
       margin at (0,2,0) — a bare ".live-panel" is (0,1,0), LOSES silently, and
       no guard in this repo can see it; (0,2,0) would merely tie and win on
       source order.
       ".layout > " IS BELT AND BRACES, NOT A LIVE PATH: repaintLive's
       "?? layout" host is unreachable today (refreshLive returns early on
       "location.hash", and the overview always builds a ".row-top"). It is
       named so the pair below cannot half-fire if that changes. The quoted
       rule's OWN ".row2 > " arm is deliberately NOT copied — this panel does
       not mount there, and a third parent would be a claim nothing makes.

       THE TRADE: the ".live-parent" hover background is inset 12px with the
       rows rather than running to the glass, and losing the card is what makes
       the row separator below necessary. */
    .row-top > .panel.live-panel, .layout > .panel.live-panel {
      margin-inline: -12px; border-inline: 0; border-radius: 0; padding-inline: 0;
    }
    /* AND THE 12px GOES BACK ON THE PANEL'S REAL CHILDREN — exactly what
       renderLivePanel appends — as MARGIN, through the CHILD combinator, under
       the SAME TWO PARENTS. All three are load-bearing.

       THE LIST GREW BY ONE IN PR 5 and the photograph is why: the tapped-open
       reaper report is a panel child like the rest, and while it was missing
       from here it ran to the glass under a host header inset 12px. A child
       appended by that renderer and not named here is a line against the edge,
       every time.

       MARGIN, because this layout is accepted against ".live-row"'s
       clientWidth, which INCLUDES padding while ".live-row" has none of its
       own: a padding inset would leave the harness reading 393px at every inset
       value and the gated number could never move. As margin it measures true —
       343px -> 369px, which is +26 and NOT the 24px this rule hands back.
       Main's 24px is a trade (the negative margin spends it, this buys it
       back); the gain is the panel's OWN frame, 24px of padding + 2px of
       border.

       CHILD COMBINATOR, because ".live-row" also occurs INSIDE
       "details.live-fold" — the fold's ghosts — and a descendant selector
       insets those a second time, 12px inside a fold already inset 12px. It is
       also what keeps ".muted" (the empty-group and unmapped-sender notes) from
       reaching a ".muted" on any other panel.

       SAME TWO PARENTS as its partner, which is why this list is twelve arms
       and not six: the two rules are a MATCHED PAIR, and a bare
       ".live-panel > " arm would inset the children of a panel that never
       full-bled. (It said "ten and not five" until a review counted them: the
       list grew by one child in PR 5 — the reaper report, named above — and
       the count sentence did not grow with it.) */
    .row-top > .panel.live-panel > .panel-head,
    .row-top > .panel.live-panel > .live-host,
    .row-top > .panel.live-panel > .live-reaper-full,
    .row-top > .panel.live-panel > .live-row,
    .row-top > .panel.live-panel > .live-fold,
    .row-top > .panel.live-panel > .muted,
    .layout > .panel.live-panel > .panel-head,
    .layout > .panel.live-panel > .live-host,
    .layout > .panel.live-panel > .live-reaper-full,
    .layout > .panel.live-panel > .live-row,
    .layout > .panel.live-panel > .live-fold,
    .layout > .panel.live-panel > .muted { margin-inline: 12px; }

    /* THE ROW SEPARATOR, DECLARED HERE BECAUSE NOTHING ELSE DECLARES ONE.
       ".live-row"'s only base declaration is a border-radius; on a desktop the
       panel's card plus the hover fill is what tells one row from the next, and
       full bleed takes the card away. Without this the rows separate by hover
       alone — which a phone has no pointer for, and which in light theme is
       barely a tint. Between consecutive rows and between the last row and the
       fold (the seams INSIDE one list), never under a ".live-host" header,
       which announces the list below it; the fold's own ghosts get it too.
       AND THE ROW'S 6px RADIUS GOES WITH IT, which is not tidying. That radius
       shapes NOTHING on any other screen — ".live-row" has no background, no
       border and no clip — but give the box a top border and it wakes up:
       Chrome curls the hairline down 6px at each end and the seam reads as the
       top of a card that is not there. Seen on the page before this was here.
       SAME TWO PARENTS AS THE PAIR ABOVE, for the pair's own reason. This rule
       is the third member of a set with ONE mount condition: the hairline is
       what the dropped card leaves behind, so it must fire exactly where the
       card is dropped. Under a bare ".live-panel" it would also fire on a panel
       that never full-bled, and the look it draws there is the one this whole
       block removes — a card WITH row hairlines inside it. The arms are
       otherwise unchanged; the parents are the only thing added. */
    .row-top > .panel.live-panel > .live-row + .live-row,
    .row-top > .panel.live-panel > .live-row + .live-fold,
    .row-top > .panel.live-panel .live-fold > .live-row + .live-row,
    .layout > .panel.live-panel > .live-row + .live-row,
    .layout > .panel.live-panel > .live-row + .live-fold,
    .layout > .panel.live-panel .live-fold > .live-row + .live-row {
      border-top: 1px solid var(--border); border-radius: 0;
    }

    /* The attach chip opens a ttyd terminal, which a 393px screen cannot use —
       docs/dashboard.md carries the argument. Scoped rather than bare: the chip
       is only drawn in here, so a page-wide selector claimed more than it meant. */
    .live-panel .live-attach { display: none; }

    /* ------------------------------------------------- the live panel's row --
       Three lines, in the order the questions get asked:
         line 1   which session is this, how long it has been like that, and
                  what it has cost
         line 2   what is it called
         line 3   what is it doing
       .live-parent already lays its three cells out with flex, so giving it
       "flex-wrap: wrap" and ".live-marks" — the one cell that is still
       full-width — a 100% basis is the whole mechanism. ".live-main" keeps the
       desktop's own 0% basis and GROWS into what is left of line 1; the rail
       settles beside it at its content width.
       (A row can be two lines when it has nothing to say on line 3 — an idle
       session with no tool tail and no markers. ".live-marks:empty" below is
       what stops that costing anything.)

       IT WAS FOUR LINES UNTIL THE MONEY JOINED LINE 1. This is the one full
       telling of that move; the ".live-main" and ".live-rail" rules below point
       back here rather than repeat it. The fourth line was the rail on a line
       of its own: one figure, right-aligned, on the least urgent thing a live
       panel says.
       TWO DECLARATIONS MOVE IT, both on ".live-rail". (1) "order: 2", which
       must sit at or above main's 0 and strictly BELOW ".live-marks"'s 3 —
       liveRow appends marks unconditionally, so at "order: 4" the rail was
       separated from main by a full-width cell even on rows with nothing in it.
       (2) "flex: 0 0 auto" with "width: auto", which sizes the grid to the
       figure (38.6-55.7px measured across the corpus) instead of to the screen.
       A THIRD CHANGE WAS NEEDED AND LEFT NOTHING BEHIND: main's phone override
       had to stop being "flex: 1 1 100%", because a wrapping flex container
       breaks lines by HYPOTHETICAL size and at 100% main claims the line
       whatever the rail's order is. What stands in its place is the desktop's
       own "1 1 0%" written out again — see that rule's own note.
       MEASURED at 393px over the harness's six-row corpus
       (scripts/measure-live-row.ts --phone): 1351px of row became 1222px,
       i.e. 129px off six rows, ~21.5px a row.
       THE PRICE IS A RAGGED RIGHT EDGE on the longest project, recorded rather
       than tuned away. On "acme-billing-reconciliation-v2", a stand-in for a
       real 30-character project name, the age + "% ctx"
       pair was already wrapping to its own line before this change, so line 1
       now ends with the cost at x=375 and the when-strip one line below it ends
       at x=328. Accepted: the alternative is the rail's own line back.
       AND 393 IS THE DESIGN POINT, not the floor. Measuring this block against
       its pre-PR self at 320px, the per-row return spreads: two rows keep the
       full 23.5px, the rest thin to 4-11.5px, and the worst pair drop to 6px
       (73.5 vs 79.5) because line 1 no longer fits the cost beside the age and
       the when-strip wraps to a line of its own, taking back most of what the
       rail gave up. Nothing inverts — the panel total still falls, 1428.6 ->
       1319.8, roughly 64% of the 171px that 393 saves. Measured, accepted, not
       tuned for; see the known-gap note in docs/dashboard.md.

       THE PADDING IS SPLIT because these two rows are not the same size of
       thing. A parent gets 8px, which is what keeps the shortest row past a
       44px touch target without a min-height — an earlier cut of this block
       carried "min-height: 44px" and it was INERT. THE FIGURE IT WAS INERT
       AGAINST WAS 80px, from a four-row corpus that no longer exists, and this
       block has since taken two lines off the row: re-measured at 393px on the
       harness's six rows, the shortest ".live-parent" is 56px (the quiet idle
       rows; the blocked one, which wraps an attention message, is 109.5). So
       the margin over 44px is 12px rather than 36 — and the 8px is now LOAD
       BEARING rather than merely sufficient: 56 less its own 16px of vertical
       padding is a 40px content box, which is under the target on its own.
       A subagent row
       keeps a tighter 4px: its base is 2px (see .live-krow above), and sharing
       the parent's selector silently gave it 8px — 12px taller per row, which
       across the twelve subagents a fanned-out session can draw is ~144px of
       scroll spent on padding, on the most vertically constrained device there
       is. 4px is still double the base, which the wrapped rows need. */
    .live-parent, .live-krow { flex-wrap: wrap; row-gap: 2px; }
    .live-parent { padding: 8px 6px; }
    .live-krow { padding: 4px 6px; }

    /* .live-main WRAPS TOO, and stacking the three cells was not enough
       without it: the identity cell still had to fit the project AND the title
       on one 357px line. The title is elastic and the project shrinks to
       nothing — deliberately, see the .live-proj note above, because on a
       desktop the TITLE is the scarce one. On a phone that inverts, and rows
       rendered as "claud…" and "claude-…": two different sessions,
       indistinguishable, on the one panel whose job is to tell them apart.
       The project is the identity here — it is short, it is the folder you
       would attach to, and there are rarely more than a handful on screen. The
       title is prose, and prose can have a line of its own.

       AND ITS BASIS IS 0% RATHER THAN 100%, which is where the money's line
       went — see the row header above for the move. Say plainly what this
       declaration is, though: "1 1 0%" is THE DESKTOP RULE'S OWN VALUE, written
       out again, so deleting this fragment would change nothing. The phone
       override it replaces ("1 1 100%") is what had to go, and it is spelled
       out here because that is what a reader of this block will come looking
       for.
       THE PRICE IS PAID BY THE TITLE, and it is measured rather than guessed.
       Main no longer gets the whole 357px line: at 393px it grows into
       293.3-310.4px, and 2 of the corpus's 6 titles that fitted before now
       ellipsise. A four-digit cost widens the rail to 68.6px and narrows main to
       280.4px, and it is 4 of 6. (Those two counts are OF THE CORPUS AS IT WAS
       — six sessions; it has eight now, and the counts were not re-measured
       when it grew. The pixel figures beside them are properties of the layout
       and do not depend on it.) An accepted trade — a truncated title is the
       designed elastic behaviour of that cell (the harness reports it and never
       counts it as a defect), ~21.5px of height on every row is not.
       AND ITS OWN "padding/margin" PAIR IS RE-CUT to this block's 8px row
       padding, from the desktop's 5px. Nothing to do with the wrap above: main
       clips, so the pair is what the twisty's hit box below is allowed to grow
       into, and at 5px it stopped 3px short of the row's padding band on each
       side. Vertical only, negative margin cancels it, no row gets taller —
       measured, the six-row corpus is 817px before and after. */
    .live-main { flex: 1 1 0%; min-width: 0; flex-wrap: wrap; row-gap: 1px;
      padding: 8px 0; margin: -8px 0; }
    /* AND THIS RULE ALSO UNDOES THE PROJECT-ONCE SUPPRESSION, which is not a
       side effect — it is the reason ".live-proj.repeat" is a cap in the desktop
       sheet rather than blanked text in liveRow. Same specificity as
       ".live-proj.repeat" and later in source, so the name comes back on every
       row here. On a desktop the repeat is 20ch of noise in a starved cell; on a
       phone it is the only thing on line 1 that says which session this is, and
       the two answers have to be allowed to differ. */
    .live-main .live-proj { flex: 0 1 auto; max-width: 100%; }
    .live-main .live-title { flex: 1 1 100%; min-width: 0; order: 2; padding-left: 36px; }
    /* An UNTITLED session's title cell is emitted empty, to hold the desktop's
       trailing column (see liveRow). Here that cell is a whole line, so an
       empty one is a blank line per row on the panel with the least vertical
       room there is. */
    .live-main .live-title:empty { display: none; }
    /* Everything that is not the project or the title stays on line 1, and the
       age carries its "% ctx" with it: the two are ONE flex item here
       (".live-when" — see its rule on the desktop sheet), ordered last and
       pushed right by the auto margin, so line 1 ends "working 10m · 75% ctx".
       IT USED TO BE ORDERED AFTER THE ATTACH CHIP, which shared this selector.
       The chip is display:none at this width (see the frame section above), so
       ".live-when" is the only order-1 item left and the shared selector would
       now be a rule about a box that is not rendered.
       THEY HAVE TO BE ONE ITEM. As two, this line's own wrap split them: a long
       project ("acme-billing-reconciliation-v2", a stand-in for a real
       30-character project name, is 205px of the 357px line the
       full-bleed frame leaves, and was 205 of 331 when this was written) left
       no room for both, and flex breaks lines by item — so the age stayed put
       and "% ctx" wrapped alone onto a line between the project and the title.
       An orphaned percentage says nothing on its own; ordering cannot fix it,
       because the two were never adjacent across the break. Grouped, the pair
       moves down together and stays right-aligned on its own line. */
    .live-main .live-when { order: 1; margin-left: auto; }
    /* The model is a fact the drill-down carries, and on a phone it costs a
       fifth of the identity line to say the same thing on every row. */
    .live-main .live-model { display: none; }

    /* THE TWISTY GETS A REAL TAP TARGET (phone campaign PR 4), and the whole of
       the change is this one width. Since that PR a fan-out DEFAULTS CLOSED at
       this breakpoint (liveTreeDefaultOpen), so this control is the only way to
       see a session's subagents on a phone — a 12px column, on the device with
       no pointer and no hover, is not a control a thumb can hit.
       28px, NOT A 44px ::after SLUG. The desktop rule's own note explains why
       the slug cannot work here: the height trick works because the vertical
       padding/margin pair grows ".live-main"'s PADDING box, which is what main
       clips to — "horizontal geometry is untouched by all of this". A
       horizontal overhang has no such pair to grow into and dies at main's
       edge, so the column itself is what has to widen.
       THE EFFECTIVE TARGET IS 28 x 30px, MEASURED (393px, the harness's corpus,
       the 3-agent fan-out). Not the row's full height, and the desktop rule's
       "it owns the full height of the row" does not survive the trip in here —
       stated because believing it is how a 28px column gets called a 44px
       target. ".live-main" WRAPS at this width, and "align-self: stretch"
       stretches an item to its own flex LINE, so the twisty owns line 1's band
       (21px) and not the row's three lines (76.5px on that row).
       THE PAIR IS ASYMMETRIC — 8px UP, 1px DOWN — AND THAT IS THE FIX ROUND'S
       CORRECTION. It shipped as a symmetric "8px 0 / -8px 0", a 28 x 37px box,
       and 9px of that height WAS A LIE: the bottom overhang reached past line
       1's band into the WRAPPED LINE BELOW, where ".live-main .live-title" is a
       later sibling in the same stacking context and wins the hit test. Swept
       with elementFromPoint down the column at 393px: a tap toggled to dy=28
       and NAVIGATED from dy=29 to dy=41 — a control whose bottom quarter
       silently did the opposite of what it said. Upward there is nothing to
       collide with (the row's own 8px padding band), so that half keeps the
       full 8px; downward the box now stops at 1px, which is exactly
       ".live-main"'s row-gap, i.e. the last pixel before the title's box
       begins. 8 + 21 + 1 = 30, and every pixel of it toggles.
       NOT SOLVED WITH A z-index, deliberately. Lifting the twisty over the
       title would give the control an 8px-tall invisible bar lying across the
       title's own tap area on every wrapped row — the title is the thing a
       reader aims at to open a session, and a control that steals its top edge
       is the same defect pointing the other way. The honest box is the small
       one.
       ".live-main" TAKES THE 8px PAIR for the reason its own note gives: it
       CLIPS, and a cell cannot hand a child a hit box taller than what it clips
       to. The 8px there is the ROW'S vertical padding at this width
       (".live-parent" is 8px here where the desktop is 5) — at the inherited
       5px the twisty stopped 3px inside the row's padding band.
       Against a 44px guideline this is short on one axis and short on the other
       (28 x 30 = 840px, against 12 x 31 = 372 before, and against the 1036 the
       symmetric pair claimed). 44px of WIDTH is 11% of a 393px screen spent
       before the state dot on every row, which is the trade this panel cannot
       make; 44px of HEIGHT is not this block's to give either, since the row's
       own wrapped lines decide it and the line below belongs to the title.
       THE EMPTY SLOT INHERITS IT, deliberately: ".live-twisty.empty" overrides
       only "pointer-events", so a session with no tree keeps the same column and
       the panel keeps ONE left edge. That is the same argument liveTwistySlot
       carries at 12px, at a different number.
       AND IT MOVES EVERY INDENT IN THIS BLOCK BY 16px — see the three rules
       below, whose arithmetic is re-derived from this width rather than
       shifted.
       AND THE GLYPH GOES UP TO 13px from the base rule's 10. A 10px ▸ centred
       in a 28px box, in --muted, on a screen read at arm's length, is a smudge
       that happens to be the only control on the panel — and PR 4 made it the
       only way to reach a session's subagents here. Sized to the row's own
       12-13px voice rather than made a button: it is still the same glyph the
       idle fold uses one level up, which is the whole of its vocabulary. */
    .live-twisty { width: 28px; font-size: 13px; padding: 8px 0 1px; margin: -8px 0 -1px; }

    /* The 36px indents below clear the TWISTY COLUMN — its 28px box plus the
       row's 8px gap. RE-MEASURED at 393px after the twisty widened above, on
       the harness's corpus: the twisty's box runs x=18 to x=46, the dot sits at
       x=54, and every indented line starts at x=54 — level with the dot, and
       16px short of the project name at x=70. The relations are what these
       rules are about and none of them moved: the previous record was 18 / 38 /
       38 / 54 at a 12px twisty (and 31 / 51 / 51 / 67 before the panel went full
       bleed, which moved every absolute x 13px left).
       Level with the DOT and not with the project on purpose: the project is
       the only variable-width thing on line 1, so indenting to it would give
       the panel a left edge that moved from row to row.
       THE PRICE IS 16px OF EVERY TEXT COLUMN, and it was measured rather than
       waved through: the subagent/main-loop row's content box goes 337 -> 321px
       at 393px. No row in the corpus gains a wrap from it — the delegating main
       loop on the widest model already wrapped its second chip (by 5.5px, now
       by 21.3) and the short-model one still ends 47.2px inside the edge,
       against 63 before. The full per-cell record for that row lives ONCE, on
       ".live-kmodel"'s max-width note below, which is where the wrap is argued;
       these three figures are the summary. */
    .live-marks { flex: 1 1 100%; max-width: 100%; min-width: 0; order: 3;
      padding-left: 36px; flex-wrap: wrap; row-gap: 1px; }
    /* AND AN EMPTY ONE IS NOT A LINE, the same argument ".live-main
       .live-title:empty" makes one screen up. liveRow appends this cell
       unconditionally; with nothing in it the box is 0px tall, but it is still a
       full-width flex line and the row's 2px "row-gap" is charged for it.
       Measured on the harness's corpus at 393px: 4 of the 6 rows have nothing to
       qualify (no compaction, no honesty marker, no agents summary, no attention
       message), so this is 8px of the panel. */
    .live-marks:empty { display: none; }
    .live-tool { max-width: 100%; }

    /* THE RAIL keeps being a grid — the money still reads straight down the
       panel, which is the whole point of it — but its track becomes a fraction
       of the phone's width instead of a character count. It DECLARES ITS OWN
       TRACK LIST rather than inheriting the desktop's: the base rule sizes in
       "ch" against a viewport this block exists because the "ch"s did not fit.

       ONE TRACK NOW, and the block shrank with the desktop rail rather than
       ahead of it (live-row v3). It was four fractions —
       "1fr 1fr 1.15fr .6fr" — for cost / burn / % by reset / ctx; three of those
       cells no longer exist on any row, and four tracks under a one-cell rail
       would draw the cost at a quarter width against the left edge of a phone
       row that has nothing else on its line. The invariant is unchanged and is
       the reason this is still a grid: a subagent's cost lands in the same track
       as its parent's.

       AND IT IS NO LONGER A LINE OF ITS OWN: "order: 2" with "flex: 0 0 auto;
       width: auto" makes it the second item on line 1, at its content width, so
       the cost lands one 8px gap right of the "% ctx" the age already carries.
       The move, the trap in its ordering and the measurement are told once, in
       this block's row header above. (The 20px indent went with the line — it
       lined a standalone rail up with ".live-marks", and there is no rail line
       to indent now.)

       THE TRACK LIST STAYS, and it is not vestigial under an auto width: the
       one "minmax(0, 1fr)" track resolves to the cost's max-content here, and
       it is what test/stylesheet.test.ts's rail-parity guard reads — the phone
       rail must declare the same number of tracks the desktop rail does,
       every one of them "minmax(0,". The alignment invariant it protects still
       binds on the SUBAGENT rails, which keep their own full-width line (see
       ".live-krow .live-rail" at the end of this block) and therefore still
       read down a shared column. */
    .live-rail {
      order: 2; flex: 0 0 auto; width: auto;
      grid-template-columns: minmax(0, 1fr);
      gap: 6px; font-size: 11px;
    }
    .live-rail > * { overflow: hidden; text-overflow: ellipsis; }
    .live-rail .live-cost { font-size: 13px; }

    /* THE ATTENTION MESSAGE IS THE REASON TO READ THIS PANEL ON A PHONE, so it
       is the one string here allowed to WRAP rather than ellipsise. It is the
       hook's own words — "Claude needs your permission to use Bash (rm -rf
       node_modules)" — and it shares .live-marks with the compacting chip and
       the honesty markers, which on a 357px line (331 when this was measured,
       before the full-bleed frame) left it as "Claude needs your permission…":
       the half that says something is wrong, without the half
       that says what. A clipped tool tail costs a detail; a clipped permission
       prompt costs the trip to the laptop the phone was meant to save. */
    .live-attn-msg {
      flex: 1 1 100%; max-width: 100%;
      white-space: normal; overflow: visible; text-overflow: clip;
    }
    /* AND WHEN IT IS DRAWN IT TAKES THE SENTENCE'S LINE. A TRADE, NOT A SAVING:
       the message wraps to a line of its own (the rule above), and the session's
       own sentence — one or two lines of what it was thinking a tool call
       earlier — gives that line back. What a stopped session needs from a phone
       is the thing it is asking you to approve; "Clearing the stale build cache
       before re-running the rounding suite." is the reason a permission prompt
       exists, not the prompt. Measured at 393px on the harness's blocked row,
       which was the corpus's second-tallest: 172px -> 138px.
       THE GATE IS ".live-attn-msg", NOT THE RED DOT, and that is the whole
       correctness of this rule rather than a nicety. "attentionMessage" is a
       DESIGNED NULLABLE (see LiveSessionState in src/livestate.ts — the capture
       hook and the heartbeat mirror both post attention stamps with no message),
       and liveview only appends the cell "if (state === needs-attention &&
       s.attentionMessage)". Gated on the dot, this rule fired on a blocked row
       with nothing to replace the sentence: a red row saying neither what it
       last thought nor what it is asking for. Gated on the cell, the trade is
       exact by construction — the sentence gives way only to a message that is
       actually on the page. ":has" on ".live-row" is safe as the parent's own
       state here too, because ".live-attn-msg" is emitted in ONE place, the
       session line's ".live-marks"; no subagent row can produce one.
       ONLY THE SESSION'S OWN LOOP. ".live-kid:has(> .live-krow.main)" is the
       "main loop" row's kid and nothing else: a blocked session can still have
       agents running under it, and each of those rows is a DIFFERENT actor
       whose sentence the parent's prompt says nothing about.
       ":has" IS WHAT MAKES IT CSS: the message is on the parent line and the
       sentence is two levels down a sibling subtree, so nothing else reaches
       from one to the other short of a state class emitted on every block by
       liveRow, for a rule that exists at one width. */
    .live-row:has(.live-attn-msg) .live-kid:has(> .live-krow.main) > .live-say {
      display: none;
    }

    /* The subagent rows. 36px is the SAME COLUMN the two indents above use —
       the twisty's 28px box plus the row's 8px gap — so a child row's text
       starts level with its parent's state dot, which is the relation this
       panel keeps at every width. It is arithmetically the desktop's own 36px
       and is restated rather than deleted: the two numbers agree by coincidence
       now (desktop: 6 + 12 + 8 = 26 for the dot, 36 for the kid, i.e. the child
       sits 16px PAST the dot) and a future twisty width moves this one and not
       that one.
       IT WAS 20px UNTIL PR 4, against a 12px twisty — the same derivation at the
       old width, where the child's text landed at 26px and the parent's dot did
       too.

       AND THE TREE RAIL IS GONE AT THIS WIDTH (phone campaign PR 4). The
       vertical at left:13px and its elbow drew containment across ~30px of a
       393px screen — on a panel where the SAME fact is already stated twice
       over: by the one indent step this rule keeps, and by the child row's own
       dot and type colour (.live-kdot / .live-ktype, accent2 against the
       parent's accent). Three tellings of one relation is two too many where
       every pixel of the text column is contested, and the rail is the one that
       costs a drawn line at the left edge of every row.
       "content: none" ON BOTH, not "display: none" on one: the pair is a rule
       and an elbow (::before and ::after), and the elbow's own width override
       that used to live here went with them. The base rules are unchanged and
       still draw on every screen over 560px; ".live-kids.solo" still suppresses
       them there, which this makes redundant AT THIS WIDTH ONLY — that rule is
       about a block with no twisty, and this one is about a screen. */
    .live-kid { padding-left: 36px; }
    .live-kid::before, .live-kid::after { content: none; }
    /* THE PLAN STRIP'S INDENT IS RE-CUT HERE, and it is the override the
       ".live-say" note below says would have to come back for a parent-level
       line: this block's twisty column is 28px rather than 12, so a SIBLING of
       ".live-parent" lands at 6 + 28 + 8 = 42px to sit under the state dot.
       ".live-say" needs no such rule because nothing renders it at parent level;
       this line is rendered there on every screen.
       STILL ONE LINE. At 360px that leaves ~318px against ~196px of
       coordinates, so the slug ellipsises to roughly 14 characters and the
       reader keeps the whole of "PR 2 of 6 · round 2 · leg 3 of 3" — which is
       the half a phone is looking at the panel for. */
    .live-plan { padding-left: 42px; }
    .live-kdesc { flex: 1 1 100%; order: 2; padding-left: 14px; }
    /* THE SENTENCE LINE ON A PHONE — and the parent-level indent is NOT re-cut,
       which is doubly true now. Since live-uniform (PR #130) no sentence renders
       at parent level at all: a session's own words sit on its "main loop" row
       inside ".live-kid", so the only rule that fires here is the child one
       below. What follows is the record of why there is no phone override, kept
       because the desktop declaration it argues about is still in the sheet as
       the same fallback.
       It shipped as "padding-left: 20px" on the argument that 20px is "the
       column everything else in this block uses", and that argument compares two
       lengths measured from different origins: ".live-marks" is a CHILD of
       ".live-parent", so its padding sits inside the row's own 6px and lands
       6px further right than the number says. (".live-rail" carried the same
       20px when it was a line of its own; it is inline on line 1 now and
       declares no padding at all.)
       ".live-say" is a SIBLING of the row, so its padding is
       measured from the block's edge: the same 20px put the sentence at 20px,
       i.e. 6px LEFT of the dot it was supposed to line up under, and the panel
       got a left edge that stepped outward on the one line that is prose.
       THE DESKTOP FALLBACK IS NOT RE-CUT BECAUSE NOTHING RENDERS IT, which is
       the argument that survives PR 4 — the earlier one ("the twisty column is
       26px at every width, so the desktop value is already the phone value")
       does NOT: this block's twisty is 28px now, so a parent-level sentence
       would want 6 + 28 + 8 = 42px here against the desktop's 26. There is no
       such sentence to want it. If one is ever emitted at parent level again,
       this is the override that has to come back, at 42px.
       THE CHILD'S 14px IS KEPT — and it is the LIVE rule, not the fallback — and
       is right for the same arithmetic done
       correctly: ".live-kid > .live-say" is a child of ".live-kid" (36px at both
       widths since PR 4), so it lands at 50px against a child dot at 36+6=42 —
       8px right of its own dot, the same relation the desktop has at the same
       two numbers. One x per nesting level, on a phone too.
       THE DEPTH CLAMP IS THE SAME HERE, and it binds harder than anywhere else:
       a phone is where a sentence is most expensive in rows and where the same
       text wraps to the most lines. It used to be a two-line clamp chosen for
       this width (240 chars was ~4 lines at 393px); since live-uniform PR 4 the
       cap is 1000 and the clamp is the reader's own depth (default 8), applied
       by ".live-say-clip.clamped" with no phone-specific override — the depth is
       a preference, and a width that silently used a different one would make
       the head's own label wrong on the device it matters most on. Unclamped
       prose about what a session is doing would cost the panel with the least
       vertical room there is every row it has — the one string allowed to run
       long here is ".live-attn-msg", because a clipped permission prompt costs
       the trip to the laptop the phone was meant to save.
       AND ON A BLOCKED ROW THE MAIN-LOOP COPY OF THIS LINE IS SUPPRESSED — see
       the ".live-row:has(.live-attn-msg)" rule above. Only that copy: subagent
       sentences on the same blocked row still draw, and still clamp here. */
    .live-kid > .live-say { padding-left: 14px; }
    /* THE MODEL IS WHAT GIVES WAY ON LINE 1, and without this cap nothing
       does. Every order-0 cell on this row inherits "flex: 0 0 auto" with
       nowrap, so line 1 has no elastic member at all and the only way to make
       room is to cap one of them.
       LINE 1 NO LONGER FITS EVERYTHING ON THE WIDEST MODEL, and the rule is kept
       for what it still buys rather than for the premise it was written on. That
       premise — "three order-0 cells, 31px of slack, one chip" — was measured
       before live-row v3 PR 2, which put four nowrap cells and a prose twisty on
       a delegating "main loop" row.
       RE-MEASURED ON THE REAL PAGE AT 393px, PR 4 fix round, with the harness's
       own corpus (bun run scripts/measure-live-row.ts --dump-fixture, then
       drive /api/live with it). ONE RECORD PER ROW: the previous one here
       (337px box, a 5.5px wrap, 63px of slack on the short model) was taken
       before this campaign widened the twisty, and the ".live-marks" rule above
       already carries the after — these are the same measurements, in full.
       The row's content box runs x=54 to x=375 (321px), and on the widest model
       ("Opus 5 (1M context)") the cells are "main loop" 57.3 ending at 125.3,
       the model 106.6 ending at 240, and "12 tools" 58.8 ending at 306.8 —
       68.2px short of the edge, of which the 8px gap leaves 60.2 for a
       "waiting on 2" that wants 81.5. IT STILL WRAPS, by 21.3px, and the row
       goes 28.5px -> 49px. (It was 5.5px against the same 81.5 before the
       twisty took 16px off this box, so the wrap the panel already had got
       four times deeper — the wrap itself is not new.)
       ON THE SHORT MODEL IT STILL FITS: "Fable 5" is 38.2px, so the same row
       ends with "waiting on 2" at x=327.8 against 375 — 47.2px to spare, one
       line, 28.5px. So the wrap is a property of the long model label, not of
       the two chips, at this width as at the last one.
       THE WRAP IS ACCEPTED, not tuned away, and the fix round re-swept the cap
       on the real row rather than reasoning from the old sweep — which is just
       as well, because the old sweep's conclusion INVERTED. At 337px, 30%
       (101.1px) put both chips on line 1; at 321px, 30% is 96.3px, "12 tools"
       ends at 296.4 and the second chip is STILL on line 2 (row 49px,
       unchanged). Cutting the model no longer buys the line at all here — it
       only cuts the model, which is the cell that tells a Fable loop over Opus
       finders apart. Nothing overflows and nothing is unreadable: the document
       stays 393px wide (measured, not assumed), both chips render whole, and
       the wrapped chip is directly under the count it belongs beside. Agent rows absorb their own
       chip on line 1 without wrapping at the same width — the roomiest in the
       corpus is "opus-finder / opus-5 / running 5m / 9 tools" ending at x=~297
       with ~78px to spare, and the TIGHTEST is "opus-implementer / opus-5 /
       running 23m / 41 tools", which ends at x=~348 with ~27px left. It fits,
       and it is one wider type name from not fitting — the failure there is the
       same accepted wrap.
       ROUNDED ON PURPOSE, these two. They are sums of the corpus's own strings
       rather than properties of the sheet, and the age is the part of that
       corpus that moves: it is rendered from a fixed offset (scripts/
       measure-live-row.ts dates each agent "N ms ago"), so a retuned offset
       rewrites the string and every x after it. This very row has already moved
       for that reason — the previous record had it flush against the content
       edge with nothing left, of which 26px is this panel's new width and the
       rest is a shorter age string in the corpus since. A tenth of a pixel here
       is precision the corpus does not have.
       WHAT THE CAP STILL BUYS IS HEADROOM, AND SINCE PR 4 IT BUYS A LINE AGAIN.
       Re-measured at 393px with a longer name ("Claude Opus 5 (1M context)
       preview", 190.4px natural): the cap ellipsises it to 128.4px, "12 tools"
       ends at 328.5 and the row is unchanged at 49px. With "max-width: none"
       the model renders whole at 190.4 and BOTH chips drop to line 2 ("12
       tools" restarting at x=54) — 61.6px of headroom is what the cap is
       spending to keep the count beside the model.
       THIS IS THE THIRD READING OF THAT COUNTERFACTUAL AND IT HAS MOVED TWICE,
       which is why it is re-swept rather than inherited: on the 311px row it
       dropped both chips to line 2; full bleed (337px) turned that into a half-
       pixel near miss ("12 tools" at 374.5 against 375); the twisty's 16px has
       put it back to two chips on line 2. Nothing about the cap changed — the
       box either side of it did, twice.
       AND NO CAP VALUE BUYS THE SECOND CHIP A LINE at this width, which is a
       stronger statement than the previous record's (it had 30% winning the
       line by 0.3px). At 321px, 30% leaves the chip on line 2 outright. So the
       reason not to cut the model is the plain one again: it cuts the model on
       every phone row and buys nothing.
       At the shipped name the cap does not bind at all (40% of the 321px
       content box is 128.4px, the model is 106.6px) — it binds only on the long
       names, which is what a max-width is for.
       IT IS A MAX-WIDTH AND NOT A SHRINK FACTOR, which is the whole reason this
       rule looks the way it does: a wrapping flex container WRAPS BEFORE IT
       SHRINKS — line breaking uses each item's hypothetical size, so
       "flex-shrink: 1" on the model is inert here (measured: chip still on
       line 2 at 393). "flex: 1 1 0" does put the chip on line 1, by making the
       model's hypothetical size zero, but then flex-grow inflates the cell to
       fill the line and the chip detaches to the right edge on EVERY row,
       including the short-model ones that never had a problem (measured: model
       box 107px -> 399px at 560). A max-width binds only on the rows that
       overflow: measured, "Opus 5 (1M context)" renders whole and untouched at
       both widths, and only the longer name ellipsises, at 134.8px on a 393
       screen and not at all on a 560 one (40% of that row's 504px content box
       is 201.6, over the 190.4 the label wants). The percentage resolves
       against the
       row's own content box, so the cap loosens exactly as the screen widens.
       The model is the right cell to cut: the type names the row, the chips are
       eight and twelve characters and are this row's news, and the model is the
       one cell here the drill-down also carries. Scoped to ".live-krow" because the
       parent row's model is hidden outright at this width. */
    .live-krow .live-kmodel { min-width: 0; max-width: 40%;
      overflow: hidden; text-overflow: ellipsis; }
    .live-krow .live-tool { flex: 1 1 100%; order: 3; padding-left: 14px; }
    .live-krow .live-rail { order: 4; flex: 1 1 100%; width: 100%; padding-left: 14px; }
  }
  /* REDUCED MOTION, and it has to be HERE — after every rule above that starts
     an animation. The sheet's other reduced-motion block sits ~350 lines up,
     which is where this pair used to live: same specificity, earlier in source
     order, so .live-dot.working's own animation declaration simply overrode it
     and the dots pulsed for everyone. Unnoticed while it was two dots per panel; a
     fanned-out session now draws one per subagent on top of its own.
     The colour alone still separates working from idle, so dropping the pulse
     costs nothing but the motion. */
  @media (prefers-reduced-motion: reduce) {
    .live-dot.working, .live-dot.needs-attention, .live-kdot { animation: none; }
  }
`;
