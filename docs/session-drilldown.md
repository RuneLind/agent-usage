# Session drill-down and the agent sheet

> Part of the [agent-usage docs](../README.md#documentation). Reached from the
> [web dashboard](./dashboard.md); the routes behind it are in [api.md](./api.md).

Clicking a session opens its detail page: a
cost/tokens/duration stat row (the cost card splits main loop vs delegated
agents), the per-session waterfall, a **Handoff prompt** panel when the session
checkpointed (see below — absent on most sessions), then a **Prompts** panel
with every typed prompt of that session — one collapsible row each, summary line = timestamp + the
first ~100 characters, expanded body = the full text with its newlines intact
(slash-command turns read as typed, `/commit and push`).

Everything else the page knows — **model split**, **hourly cost**, the main
loop's **tool histogram**, and usage **by agent type / during skill turns / by
MCP server** — sits at the foot of the page behind one collapsed **Session
stats** fold: reference material you look up once you already know which session
you are in, kept out from between the reader and the end of the page. Its summary
line names what is inside (`model split · hourly cost · tools · …`) so you can
tell whether it is worth opening. It is collapsed on every entry and the state is
not remembered across visits. Why a fold rather than a tab strip, and why it is
not a `details.panel`, is argued once in the block comment above the Session
stats section in `renderSessionDetail` (`src/webclient.ts`) — that comment is the
home for the reasoning; this paragraph only says what you get.

The fold also pays for itself: the tool histogram is its own streaming pass over
the ~100 MB transcripts, and it is fetched **only when the fold is first
opened** — a session whose stats nobody looks at never pays for that read at all.
A fetch that fails is not terminal: the Tools panel shows the error with a
**Retry** button rather than staying dead until a page reload. Success is still
once per page view (reopening the fold does not refetch).

Of the six panels only the two tag ones actually drop out — a session with no
skill turns has no *Usage during skill turns* panel, and one with no MCP calls
has no *Usage by MCP server*. The other four are always there: any session the
page will render at all has at least one message, hence at least one hour bucket
for **Hourly cost** and at least the `(main session)` bucket for **Usage by agent
type**. The trade-off of hiding all six: content inside a closed `<details>` is
not printed, and — outside Chrome's find-in-page auto-expansion — is not
reachable with Ctrl+F.

The page title is a **headline**, in this order: the session's `/rename` name when
the server picked it as the display name (`meta.renamed`; a folder name like
`muninn` never is, see [api](api.md#session-names)) — the user's own choice, so
the ai-title never replaces it; else Claude Code's own `aiTitle` for
the session (from `/api/session-extras`, fetched a beat after first paint and
swapped in place — the ~100 MB read must not delay the page); else the first
non-empty line of the opening prompt, marked with a `from first prompt` pill so
you know which of the two you are reading; else the 120-char stored title; else
the session id. That prompt-path headline is the first non-empty line of the RAW
text of the very prompt the card below renders — the SAME object, so the pill is
literally true rather than approximately so, and a session that opens with a
slash command says so up here with the same `/command` pill its Prompts row
carries. A cut headline keeps the whole line in its `title`.

A **peer prompt** — a message another Claude session sent into this one
(`kind: "peer"`, sender in `from`) — is a prompt like a typed one: it opens a
Prompts row, chapters the agent sheet and can be the opening prompt, labelled
`from <name>` where a slash command says `/command` (the opening card reads
`Opening prompt · from <name>`). A session launched that way may have no typed
turn at all. A subagent hand-back arrives in the same `origin.kind` but is not a
prompt. A peer ping mid-turn opens its own prompt bucket, so the reply and cost
that follow it are counted under it.

The opening prompt
itself sits under the H1 in its own card — three mono lines, Show all / Collapse
(shown only once the clamp is actually hiding something, measured after layout),
its character count and the cost of the work that followed it — instead of being
the H1, which used to be a three-line wall of text. That card is only shown when
the payload can honestly say WHICH prompt opened the session: an incomplete list
(`byBytes`, `byCount`, `filesMissing`) makes `prompts[0]` merely the oldest
surviving prompt, so the card is dropped and the title falls back. The Prompts panel's first row opens by default UNLESS that
card is already showing it — otherwise the same paragraph appeared twice on one
screen. Nothing is ever cut silently. A prompt the server could not read whole
says so under its body and in the card's own character count — "cut by a read
limit", naming no number, because the flag has two causes (the 100k-char cap,
and an opencode byte squeeze that stopped inside the prompt's own message) and
the payload never says which. And a list that is
incomplete (transcript over the byte budget, more than 500 prompts, missing
transcript files) carries a banner at the top of the panel saying which. When the
transcript has aged out or the session only ever had machine-injected turns, the
panel says exactly that and the page falls back to the stored title. The prompt
fetch is panel-scoped — its failure never takes the detail page down. Note that
this puts raw prompt prose on screen, not only in the API response — see the
[privacy note](./api.md#privacy-note).

**Every prompt with text has a copy button** — one at the right edge of the
Prompts row's summary line, one on the opening-prompt card — and what it copies is the RAW
transcript string the route served: tabs, newlines, trailing spaces, all of it.
Formatting fidelity is the whole point (a resume prompt or a pasted stack trace
that comes back reflowed is worse than no button), so it copies `prompt.text`
rather than anything read back out of the DOM. It works over plain http on the
tailnet, which is not a secure context: `copyText` tries `navigator.clipboard`
and falls back to a hidden textarea + `execCommand("copy")` when that is absent
or rejects. A prompt the server could not read whole **still copies**, and says so
in the button's own label (`copied (cut) ✓`) rather than being disabled — a dead
button would leave the reader with select-all-inside-a-scrollbox as their only
route to text the page is already holding, and the row already prints the cut
under its body. In a row's `<summary>` the click both `preventDefault`s and
`stopPropagation`s, so copying never toggles the `<details>` you were reading —
the same contract the ◎ locate button holds.

**The Handoff panel.** A session that ran `/checkpoint-handoff` gets one more panel, between the
waterfall and the Prompts: **Handoff prompt**, the resume prompt for the next
session, verbatim, with a copy button.

**Why the page carries it at all.** The skill used to `pbcopy` that prompt, and
the clipboard is a single slot the next copy silently overwrites — a handoff lost
that way is noticed a session later, if at all. Since 2026-08-25 the skill prints
it in its closing prose inside a fenced block whose info string is exactly
`handoff`, and this panel reads it back: the drill-down keeps every session's
handoff, so handoffs get **history** instead of one overwritable slot.

**The info string is a versioned contract** with the skill
(`claude-skills: skills/checkpoint-handoff/SKILL.md`), the same discipline the
gate phrases hold with `src/pipeline-markers.ts` — change the fence shape in both
places in the same sitting or the panel silently stops finding handoffs. The
scanner and the reasoning behind each of its refusals live in
`collectSessionHandoff` / `extractHandoffFence` (`src/transcripts.ts`); what
matters here is that a message which merely QUOTES the fence — as the skill file
does, and as every brief about this feature does — must not mint a handoff, so
the match is on fence STRUCTURE in assistant prose (a `handoff` fence nested
inside an outer ```` ```` ```` block is content, not an opener) and the newest
fence wins.

**The panel says who ran it.** Under the "printed …" line sits one more: `run <time> on
<host>`, one link per session whose typed prompt opens with this handoff (the first 200
characters, both sides trimmed — an edited tail still matches), oldest first, or `not run
yet` when no transcript on this dashboard shows one. The join is the prompt text itself,
since a handoff crosses sessions by paste and carries no id (`handoffRuns`, `src/store.ts`;
the `ranBy` field of `/api/session-handoff`). A handoff pasted twice lists both runs; a
paste reworded inside its first 200 characters is missed and reads "not run yet" (measured
1 of 37 runs, 2026-09-03 — the tradeoff is written on `handoffRuns`).

**A handoff can be stale, and the panel says so.** The scan reads each
transcript file from its back under a window; if a file NEWER than the one that
answered was cut short or had aged off disk, a later checkpoint could be sitting
in the part nobody read. The envelope carries that as `truncation.byBytes` /
`filesMissing` on the success branch too, and the panel prints a warning line
above the prompt when either is set. It is rare (0.03% of sessions here) and it
is the one thing this panel must never get wrong: a previous phase's resume
prompt, presented as the current one, is exactly the failure the clipboard used
to cause.

**No fence means no panel** — not a placeholder, not an empty box. Most sessions
never run the skill, and a panel that appears on all of them to say nothing is
noise. A REJECTED fetch is different and does get the usual panel-scoped error
box: that is a route failure, not a session without a handoff. Like the prompts,
this puts raw prose on screen — see the
[privacy note](./api.md#privacy-note).

**opencode sessions get the panel too**, in the same envelope. The route reads
opencode's database instead of a transcript (`readOpencodeHandoffParts`,
`opencodeHandoff` in `src/opencode-drilldown.ts`): only the assistant `text`
parts of messages that contain the fence prefilter, joined per message and
passed to `extractHandoffFence`, newest message first. Compaction summaries
(`summary: true` / `mode: "compaction"`) are skipped, since one can restate the
fence after the checkpoint. It skips the drill-down's
16 MiB part budget, which cuts the newest parts first — where a checkpoint lives —
so `truncation.byBytes` is always false here. `ranBy` lists Claude sessions only:
`message_text` holds no opencode prompts, so a handoff pasted into opencode shows
no run.

Each subagent bar carries the task it was given, after its cost label (or before
the bar, when a bar late in the session leaves no room after it) — see
`/api/session-agent-previews`. The **main-loop bar carries none** — it was not
delegated, so there is no task line to preview. Clicking a bar opens that agent
in a full-screen
**sheet** over the page: a header stating what the run cost, how long it took,
which model it ran at and what it did — `180 messages · 226 steps · 198 tool
calls · 27 files · 24 min · $16.29`, with a red `4 tool errors` pill when any
tool result came back flagged — then the run itself, in one of **two layouts**:
the **Story** (the agent's run as chapters, between an outline on the left and
its standing facts on the right) or the **Log** (every step as one flat,
filterable list with the report pinned beside it). The header's `Story` / `Log`
pair switches between them and the choice is remembered — see **The layout
choice** below. Neither is unconditional: they are the body of an agent that has
a readable feed, and an agent without one (its steps unrecoverable, or none in
the file) gets the plain
**Result / Prompt pair** instead — the report first and the delegation prompt
second, each clamped with the hidden character count in its caption, with the
tool histogram above them and whichever of the five empty-state sentences
applies. The step and file counts are stated only when the feed was actually
readable: an agent whose steps could not be recovered gets no count rather than a
`0`, though its tool-call total survives (read from the *parent's* transcript). A
**reasoning-
effort pill** joins that header once `/api/session-extras` has landed and has
something to say about *that* agent — it is fetched after first paint, so a
sheet opened from a deep link routinely opens without one and gains it a beat
later; an agent the payload cannot account for never gets one at all, which is
deliberate (no pill beats a wrong pill). It is an overlay rather than a panel
under the chart because a 200-message agent's report has nothing to do with the
waterfall's width, and the inline panel it replaced pushed the rest of the page
down by hundreds of pixels on every click. The page behind it does not move or
scroll while it is open.

**The MAIN-LOOP row opens the same sheet.** It is the biggest row on most charts
and used to be the only one that did nothing when clicked; it now opens on
`/api/session-agent?agent=main`, which reads the session's own transcripts rather
than an `agent-<id>.jsonl`. The header is headed `main loop` (never
`unknown agent` — it has no agent type and never will), takes its effort pill
from `main` in `/api/session-extras` rather than from `agents`, and carries the
same eight stats. Four things are deliberately different from a subagent's:
there is **no delegation prompt block** (it was not delegated, so `prompt: null`
is the design and not a failure to report), **no report card** while the story is
prompt-chaptered (the last chapter's reply *is* that text, and printing both read
as the session repeating itself), the Log's block is headed **`Final reply`**
rather than `Final report` (it answered you; it filed nothing for anyone), and
clicking it does not flash a prompt row — its span starts when the session starts,
so every open would have pointed at prompt 1. Its URL tail is the sentinel:
`#/session/<id>/agent/main`. Its response is also **never cached as final**: a
subagent's `agent-<id>.jsonl` stops being written when it returns, but
`agent=main` reads a transcript that is still growing for the session you are
working in, so it is re-asked on every open like a still-running agent.

**Its story is chaptered by TYPED PROMPT.** Every prompt `/api/session-prompts`
returns opens a chapter — slash commands included, since `/checkpoint-handoff` is
as much a thing you asked for as a sentence is. A chapter heading states its
number, the clock time (with its date, the same way the stat strip above it spells
one — two prompts a day apart both reading `14:07` were the reason), the prompt as
you typed it (monospace, clamped, with the hidden character count under it —
counted against what is actually on screen, and naming the server's own 100k cut
too when there was one) and what the **main loop** spent on the work that followed.
That last number is `mainUSD` and excludes the subagents the prompt launched,
which is why it is smaller than the Prompts panel's chip for the same prompt; the
number says so on hover. Under the heading come that window's ordinary narration
chapters and folded runs, closed by the main loop's sign-off.

**The sign-off is normally the last chapter, not a card.** `reply` on the wire is
the last assistant prose before the next prompt — which is the same message the
fold already made that window's closing narration chapter out of, byte for byte
on every session this was measured over. So the chapter carries a small `Reply`
label and an accent edge, and no card is printed: one copy of the prose, marked as
the answer. A **reply card** appears only when it adds something — when the
closing narration was dropped by the response's text budget, or when the reply
genuinely differs from it. A reply the wire cut at 4k is a *prefix* of the same
prose, so the fuller narration is what stays. Every half is conditional on the
payload rather than assumed: a window whose cost could not be attributed shows
**no money at all** (never `$0.00`, which would state a fact nobody measured), and
a prompt that produced no prose gets neither card nor label. An **empty chapter is
a real shape** — a bare
`/reload-skills` emits no step at all and renders as its heading and nothing
else, keeping its outline entry. The chapters themselves are the same narration
fold every subagent gets; the prompt layer groups them, and the left rail is
built over that layer, so it reads `11 chapters` for eleven prompts rather than
`70 chapters` for the narration underneath. Each entry scrolls to the prompt
heading itself, not to a chapter index — an empty window has no chapter of its
own to scroll to.

**A cut feed says where it stops.** When the main-loop read runs out of its
kept-bytes budget (`truncation.byBytes`, see [api.md](./api.md)), the note at
the top names the last step's time. The prompt window that holds that step ends
with *partly read — the feed stops inside this turn*, and its reply card is
hidden. Every later prompt keeps its heading but shows *not read — the feed
stops before this prompt* instead of steps or a reply: the prompts come from a
read of the whole file, the steps do not, so an unmarked heading there would
read as a turn that did no work.

The fold runs **per prompt window and is concatenated**, which is not an
implementation detail: a turn ends with the main loop speaking and the next
prompt arrives after that, so one fold over the whole feed gives the previous
chapter the *next* prompt's opening tool calls (measured on session 92757cdc:
five calls between 12:47:36 and 12:48:14 belong to `/checkpoint-handoff` and land
under the sign-off above it). A slash command emits no step, so nothing in the
feed marks the seam by itself. Step indices are unaffected — every chapter
carries its index into the whole `steps[]`, which is still the number the ribbon
ticks and `/api/session-agent-step` use. When the prompt list **cannot be
trusted** (unavailable, more than 500 prompts, a byte-cut list, a missing
transcript file, costs the route refused to bucket) the sheet falls back to the
plain narration fold — report card and all — with one line above the feed saying
so, because a chaptering that is missing a prompt does not lose that chapter, it
merges it into the one before and mis-attributes every step inside. A main-loop
read that hit its byte budget says so in the same slot: what is on screen is a
chronological prefix of the session.

Two shapes that look like that fallback and are **not** it. A session with no
typed prompt at all (`reason: "no-prompts"` — 4.9% of this corpus, bot-driven work
whose every turn was machine-injected) had a read that *succeeded*; there is
simply nothing to cut a story at, so it folds by narration and says nothing.
And a prompt with **no usable timestamp** takes the empty window rather than its
predecessor's steps: the dated prompt before it keeps the work that ran while it
was the only prompt anyone could date, which is exactly how the server buckets
the same stretch of cost.

**The Story** is that body. The **report card** is pinned at the top, clamped to
300px with a fade and an `expand` — clamped by HEIGHT and not by characters,
because cutting rendered markdown at N source characters cuts inside fenced
blocks (a report short enough to fit loses the clamp and the button entirely,
measured after paint). Under it, **one chapter per narration line**: what the
agent said, then the tool calls it made next folded into a single chip —
`28 calls · Bash×21, Read×6, Write×1 · 9.9s · 2 errors` (the duration is summed
TOOL time, titled as such so it cannot be read as the wall-clock offset beside
it), with a swatch strip in the ribbon's palette so a folded run still shows
whether it was eight reads or eight failures. Past 60 calls those marks BUCKET on
the ribbon's own rule — an error wins its bucket — rather than stopping at 60,
because a clipped strip hid the 100th call's failure in the chip built to show
it. Opening a run lists its calls; opening a call fetches it at full length
(`/api/session-agent-step`) and shows the verbatim input and result. A collapsed
run holds no nodes at all, so a 226-step agent is never 226 tab stops.
Two chapter rules, both measured: an agent that calls a tool BEFORE it says
anything opens with a headless `opening moves` chapter (1,299 of the 8,471 agents
on this box do — 15.3%, censused 2026-08-04), and the trailing chapter is
DROPPED when it *is* the final report — compared on a 200-character prefix
because the two fields are capped independently, and dropped on sight when the
response budget kept only its character count (97% of long agents end in
narration, so that ghost chapter was the common case, not the corner). Printing
both made a two-chapter reviewer read as if it had repeated itself. An agent
whose ONLY narration is its report therefore folds to zero chapters, and renders
with neither an outline nor a "What it did" heading. The **left rail** is the
chapter outline (click to scroll), capped at 40 entries with a `+N more below`
for the same reason the runs collapse — a 78-chapter agent must not be 78 tab
stops; the **right rail** carries the tool histogram, the single `⋯ thought ×N`
pill counting the run's thinking blocks — one pill and never a row per block,
since this route serves no thinking prose to put on one — and the files touched
with their `w/e/r` counts, the first 40 with a `+N more` for the rest, under an
`all under src/` subheading when the server cut a common directory off them
(`filesPrefix`). Paths are cut from the FRONT (the file name is what tells two of
them apart) to a width measured against the rail *and* its ops column. Both rail
blocks are LABELLED when empty (`this agent called no tools`, `no files touched`)
rather than dropped, since a rail that disappears reads as one that broke. Under
1100px the layout is one column, the outline goes (27 chapter links above the
report would bury the thing the sheet was opened for) and the rail moves under
the feed.

**The Log** is the other layout, and it answers the other question: not "what was
this run about" but "what exactly did it do, in order". Every step is a row —
offset into the run, tool, summary, duration, output size — with the 28 things
the agent *said* as rows too, in the ribbon's narration colour and in the body
font (in the Story those are chapter headings, and the last of them is folded
into the report card). Nothing is collapsed: a 226-step agent is 226 rows.
Clicking one opens the same expansion the Story's rows do — the full input and
result from `/api/session-agent-step`, or the narration at full length rendered
as markdown — and it is literally the same node, carrying the same `data-step`
index, so the ribbon's ticks reach both layouts. **Filter chips** sit above the
list with live counts over the whole feed: `everything`, `narration`, one per
TOOL (`Bash 102`, `Read 30`, `Skill 2` — the verbatim name the right rail's
histogram uses), a combined `edit/write` (Edit and Write are one question, "where
did this change the tree", so they get no chips of their own — `NotebookEdit`
counts there *and* keeps its own chip, because the ribbon paints it in the edit
colour and a chip that meant something narrower than the colour it names sent a
reader clicking three edit-coloured ticks to two rows) and `errors`. **A
chip that would match nothing is not rendered at all** — a dead `errors 0` on the
96% of agents that had none would make its presence meaningless on the ones that
did. They are not capped either: censused over all 8,613 agent transcripts on
this box, the median agent produces 2 tool chips, p99 is 6 and the widest in the
corpus is 14, which wraps rather than walls — under 560px it stops wrapping and
becomes a one-line strip that scrolls sideways, since a sticky row costs its
height on every screen of the list and a 14-tool agent was spending 36% of a
390px scrollport on it. Each chip announces as `Bash, 73 steps` rather than the
run-on `Bash73` its two text nodes computed to, the row itself is a named group,
and a press is spoken (`4 of 226 steps · errors`) — including the involuntary
drop back to `everything` a ribbon tick causes. The chip row is sticky, because
which filter is in force is the whole explanation for a list that is four rows
long; the rows carry a `scroll-margin-top` sized to it, so a row Shift+Tabbed
back to is never underneath it. Clicking a ribbon tick while a filter is hiding
its step **drops the filter back to `everything`** and reveals the row: a tick is
the reader pointing at that step, which outranks a chip they pressed earlier, and
it is the one move that cannot fail whatever the step is. The **report card** is
in the sticky right column rather than at the top of the list — the list is the
thing being scrolled here, and a report that left the screen after the first row
would leave every later row with nothing to be read against — with the tool
histogram, the files touched and the delegation prompt under it. That column is
FIRST in the document and moved right by CSS, so reading and focus order put the
report before the 226 rows in every layout (it used to be focus stop 233 of 236);
under 1100px the CSS override goes and it simply stacks on top. It is the sheet's
one nested scroller — sticky content taller than the viewport cannot be scrolled
by the body — so it is a tab stop of its own, and its scroll position survives a
"show more" the way the body's does. The filter resets per agent (the chips are
built from that agent's own steps); the layout does not.

**The layout choice** persists through `pref.ts` — the app's only sanctioned
`localStorage` path — and deliberately **not** through the URL. The hash carries
which AGENT is open, because that is what a shared link is about; how you like to
read one is about you, so a link a colleague pastes opens on *your* layout rather
than re-deciding it for you. A reader with no stored preference, and a reader
whose browser refuses storage entirely, both get the Story: `readPref` answers
`null` for a miss and for a blocked origin alike, and `null` is not `log`. A
blocked origin costs the memory of the choice across a reload and nothing else —
the switch still works and the page honours it for its own lifetime. Both buttons
go dead for an agent with no readable feed, on the same predicate the ribbon
draws on: there is nothing to lay out either way, and a control that visibly does
nothing when pressed is worse than one that says why. Dead means `aria-disabled`
and not `disabled` — the reason is in the tooltip, and a `disabled` button cannot
be focused to read one — and while they are dead neither claims to be pressed,
since neither layout is what is on screen. The reason is the honest one for the
case: *loading the feed…* before the response lands, *couldn't load this agent's
feed* when the fetch failed, and only *no steps to lay out for this agent* once
the transcript has actually said so.

Narration lines and the report card are rendered **markdown** — headings (four
levels, four sizes), bold and italics (with markdown's tight-flanking rule, so
`2 ** 3 ** 4` is arithmetic), inline code, fenced code with its info string kept,
bullet and numbered lists that count from their own first number, links, pipe
tables, and `---` rules. Single newlines inside a paragraph are KEPT as line
breaks rather than folded into
spaces, because a bare list of file paths is the commonest shape in this corpus
and markdown's own rule collapses it onto one line. There is no markdown-to-HTML
step anywhere in this app and there must not be: transcript prose is untrusted,
and the standing invariant is that it never touches `innerHTML`. The parser
(`parseMarkdown` in `src/format.ts`, DOM-free and unit-tested) turns prose into a
token array whose payload is always literal text; the renderer (`renderMarkdown`
in `src/agentsheet.ts`) turns tokens into elements and TEXT NODES. `<script>` in
a report therefore arrives on screen as the eight characters someone typed. Only
`http:`/`https:` are ever recognised as links, so a `javascript:` URL in prose
stays prose. Every arm of the inline scanner is LINEAR — the link arm's class
excluding `[` is what took a 100k-bracket report from a 5.4-second frozen tab to
2.9 ms — and past 20,000 characters the renderer stops parsing and prints the
tail verbatim, so a 100k report is bounded work on the main thread and still
loses not one character.

**A pipe table becomes a real table** — cells inline-parsed like any other
prose, so code spans, bold and links work inside them, and the delimiter row's
colons set per-column alignment. The *grid* half of that parse
(`parseTableText`) is shared with the live panel's narration renderer, which
draws tables too but with its own, smaller inline vocabulary and its own copy
of the CSS cancellations below. **The parsing rules in the rest of this section
are the shared half** and hold on both pages; the rendering ones do not.
What makes it a table is that delimiter row,
with a column count matching the header's: both are GFM's rules, and both are
what keeps the pipe-prefixed prose that is *not* tabular (an ASCII diagram, a
pasted shell pipeline) out of a bogus one-column table — such a run keeps the
preformatted rendering tables used to get. A short row is padded to the header's
width, since a ragged `<tr>` silently shifts every column under it. The split is
on unescaped `|` and happens *before* any inline parse, which is GFM's rule and
deliberately not code-span-aware: a cell holding one unbalanced backtick would
otherwise swallow the rest of the line.

**Nothing is ever deleted to make a row fit**, and this is the one place the
parser departs from GFM on purpose. GFM drops a long row's excess cells; here
the excess is not noise, because that code-span-blind split means a cell holding
`` `a|b` `` over-splits and the "excess" is real report text. So a row that
overflows *lossily* sends the whole run back to preformatted — measured over the
real corpus (1,701 transcript files; 526 unique pipe runs in agent prose, of
which 522 become grids), 4 distinct runs take that path, every one from a
code-span pipe, and each would otherwise have lost characters **and** shifted
its remaining cells under the wrong headers — a count that grows with the
corpus rather than a constant. A trailing *empty* overflow cell
still truncates, because dropping `""` deletes nothing. A run is also left
preformatted past a 4,096-cell budget: `MD_PARSE_MAX` bounds characters, but
padding rows to the header's width makes cell count `columns × rows`, which is
quadratic — a 20,000-character report can ask for 7M cells and 381 ms in the
parser alone. The budget is 13.6× the largest real table in the corpus (widest 9
columns, biggest 300 cells).

Note that the sheet's own data tables own the bare `table`/`th`/`td`/`tbody tr`
selectors, so the markdown table's rules exist largely to *cancel* them — the
header prints the model's own case rather than the data tables' caps and stays
selectable (the base rule's `user-select: none` dropped the header row out of
anything you copied), the table sizes to its content so a wide one can actually
scroll in its wrapper, and neither the header nor a row claims with a cursor to
be a control it is not. `test/stylesheet.test.ts` pins each of those. They are
easy to miss because they are not written in the table's own rules at all —
they arrive from bare-element selectors elsewhere in the sheet, which no
structural guard can see and only loading the page catches.

**The ribbon** is the strip under that header: one tick per step across the
sheet's full width, coloured by what KIND of work it was (narration, bash,
read/search, edit/write, other — an error overriding all of them) and as tall as
the step took, `sqrt`-scaled so one four-minute step does not flatten the rest.
It is deliberately not the model palette the waterfall uses: two charts on one
page must not mean different things by the same colour. Clicking a tick reveals
that step where it lives in the layout below — in the Story, opening the run it
is folded into when it is a tool call, landing on the chapter itself when it is a
narration line, and on the report card for the one narration the fold drops; in
the Log, on its own row, dropping a filter that would have hidden it. `T` re-spaces the same ticks by REAL
TIME, which is where the idle gaps show. When there are more steps than the strip
has pixels the ticks BUCKET rather than clip — the caption says `1 tick = 3
steps` (`up to 3` when the last bucket is short of that), and the tick heights
scale to whatever height the strip actually has, so the phone layout's shorter
strip encodes the same durations rather than clipping them. A bucket takes the
colour of its error, or failing that of its
longest step; in time mode the ticks are merged until no two overlap instead,
because clock positions cluster wherever index buckets would not. An agent that
called no tools keeps its ticks and loses its legend to `this agent called no
tools` (its right rail says the same thing); an agent with no steps at all — or
one whose steps are on screen only as a "no steps to show" sentence — gets no
strip, rather than a strip of ticks that have nothing to reveal. The spacing choice persists across sheets and reloads;
`T`, like `J` and `K`, is the bare key only, so `Cmd`/`Ctrl`/`Alt` combinations
still belong to the browser.

`Esc` or the scrim closes it. `J` and `K` walk to the next and previous agent in
start order, wrapping; each step fetches that agent's detail and its step feed on
ONE request (`/api/session-agent?…&steps=1` — an agent that
filed a report is cached, the 30 most recently fetched of them, oldest evicted
first; one that is still running or whose transcript could not be read is
re-asked every time you open it, because either answer can change). The bound is
not decoration: a merged response now carries the step feed too, and the largest
on this box is 271 KB. The **arrow keys are not** those bindings — with
focus in the report, `↑`/`↓`, `PageUp`/`PageDown`, `Home`/`End` and `Space`
scroll it, which is the only way to read a 25,000-character report from the
keyboard; the sheet body is the one scroll container in the overlay. The
traversal set **leads with the main loop** (as `main`, the same sentinel the URL
carries) and continues with every subagent that HAS an agent id, in start order —
the order the chart draws them. A subagent row can carry a null id (no
transcript, no URL, nothing to open) and is dropped from the set. Two consequences
of the main loop joining the set are intended rather than incidental: `J`/`K` are
**live on a session with a single subagent** (there are two destinations now, not
one), and the main loop is the **first tab stop** among the bars. Both say the
same thing — the main loop leads the set, because it is the first row the chart
draws and the one holding most of the session's spend.

The open agent is recorded in the URL: `#/session/<sessionId>/agent/<agentId>` is
a shareable link straight to one agent's report, and Back/Forward within a
session moves the selection instead of rebuilding the page. A whole drill-down
costs ONE history entry, not one per bar, however many agents you walk through.
An id that names no agent of the session closes the sheet and drops the
`/agent/<id>` tail from the URL rather than leaving a link that reproduces the
dead end. `agent/main` is the main-loop row and is never capped out. Charts cap
at 40 agent rows (the costliest kept) with a
`show all N agents` button for the rest; a deep link — or a `J` step — to a
capped-out agent drops the cap by itself.

**Timeline gutter.** Each row's label reads `gp · opus-5 · med` — the abbreviated
agent type in foreground ink, the model and (when it is worth printing) the row's
reasoning effort muted beside it. Abbreviations are **derived per session**, not
tabled: initials of a multi-word name (`general-purpose` → `gp`,
`claude-code-guide` → `ccg`), the first three letters of a single word (`Explore`
→ `exp`), a `/` kept as structure with each side abbreviated (`plugin/reviewer` →
`plu/rev`), a numeric suffix on collision (`git-push` → `gp2` in a session that
also ran `general-purpose`), and a hard 8-character cap, since a twelve-word
agent type would otherwise initial to a label wider than the gutter. Only a
session that **mixes** types gets the `gp = general-purpose` legend under the
chart; one that does not gets the statement once in the panel head instead:
`29 agents · all general-purpose · all medium effort`. Effort follows the same
rule — printed per row only when the head cannot state it once (the session
mixes levels, or part of the read failed), otherwise stated once up there — with
an `auto | always | off` toggle **beside the summary when there is something for
it to reveal**: a level on some row, or a row that will print `—`. A session
whose payload has not landed, whose read failed outright, or where every row read
through naming no effort has no toggle, because no mode would change what is on
screen. The choice persists in `localStorage`, and the whole line is capped to
what the 190px gutter can print (the model gives up characters first — the effort
segment is the honesty contract and never gets cut).

**A failed effort read says so, and there are four ways it fails** — silence in
any of them would be indistinguishable from "this session ran at no effort",
which is what silence MEANS here. Session-wide, in the panel head: an incomplete
main read (`effortUnavailable`, `main` omitted) says `effort unknown — transcript
only partly read`; `available: false` or a **rejected fetch** says `effort unknown
— no transcript read`. Per row: an agent absent from the payload's `agents` map
(its own transcript was unreadable) renders `gp · opus-5 · —` and says why in its
tooltip, and it **does not vote** on whether the session mixes levels — one
aged-out `agent-<id>.jsonl` out of 363 must not be able to turn a uniform session
into a mixed one. It does, though, make the session's read `partial`: a row the
payload cannot account for is an incomplete read whatever the envelope said about
itself, so the head stops claiming `all medium effort` and the `—` shows in
`auto` without the reader having to ask for it. (In `off` it is hidden like any
other segment, and under a session-wide `no transcript read` the head carries the
loss instead of forty identical dashes.) Every one of those decisions is a pure
function of the payload **and the rows the chart is drawing** in `src/format.ts`
(`effortVerdict`, `timelineHeadSummary`, `showEffortToggle`, `agentTypeAbbrevs`,
…) rather than in the renderer, because `webclient.ts` is DOM-bound and never
imported by the test suite. Before the payload lands the gutter simply has no
effort segment and no tooltip line — a request still in flight is not a failure;
the rebuild its arrival triggers is a full rebuild, never a patch into a
laid-out SVG.

**Chart geometry.** The page has no max-width, so every chart is *laid out* at
the width it actually has rather than drawn at a fixed size and stretched:
`chartWidth()` (`src/chartwidth.ts`) is the one source of that width, the viewBox
and the SVG's px width are the same number, and 10px axis text therefore renders
at 10px at every window size. Panels are built detached (a single
`app.replaceChildren` inserts them), where `clientWidth` is 0, so the first paint
estimates from the viewport minus the page's known chrome — halved, for a panel
that sits in one of the 50/50 rows — and a per-panel `ResizeObserver` re-lays the
chart out at the real measurement, immediately for that first correction and
debounced ~150ms for real resizes. Below 720px of usable width the older
behaviour still applies: the chart is drawn at 720 and scaled down to fit, rather
than laid out into a plot too narrow to hold its own gutters. A relayout REPLACES
the panel, so the timeline's rebuild path re-applies everything it paints
imperatively (the open agent and which of its blocks were expanded, the prompt
band, the in-window rings, the task snippets) and deliberately does not touch the
40-row cap. The daily/hourly bar chart caps its per-bucket *step* as well as its
bar width, so a 90-day chart fills the page while a short one stays at its 320px
floor instead of spreading four bars across the window.


## opencode sessions

The drill-down has **two transcript sources**, and which one answers is decided
per session rather than per host. Claude sessions are read from their JSONL
transcripts exactly as everything above describes; a session whose usage rows all
came from opencode is read from **opencode's own `part` table**
(`src/opencode-drilldown.ts`, through the same read-only opener the ingest uses).
Before this existed such a session opened on totals and a `no main transcript
recorded` envelope on every panel — the rows were there, the story was not.

**Which source, and why the dispatch is where it is.** A session is served from
opencode's database only when all three hold: `sessionTranscriptFiles` found no
Claude main-loop file, this host has `config.opencodeDb` set, and the session's
rows are *exactly* opencode's (`SqliteStore.sessionProviders` returning
`["opencode"]`, not merely containing it). The mini has no `opencodeDb`, so
nothing about its dashboard changes; a Claude session never reaches the second
reader at all, and its four responses are byte-identical with the feature on
(pinned in `test/opencode-drilldown-routes.test.ts`, and measured over 20 real
sessions × 6 routes). The one shape that separates the first condition from the
third is a session carrying a Claude **subagent** row under an opencode id: its
main-loop file list is empty, so only the provider check can refuse it — and it
does, because painting one corpus's prose over the other's numbers is worse than
saying nothing.

**What maps onto what.** The envelopes are the ones the client already renders —
nothing about the browser code knows there are two sources.

| opencode `part` | drill-down |
| --- | --- |
| a user message's `text` parts | one `SessionPrompt`, its parts joined with a blank line — **one prompt per message**, not per part, since an attachment or a pasted block is filed as its own part of the same thing the user pressed enter on |
| a user message's `subtask` part | a `kind: "command"` prompt rendered as **typed** (`/review`), not as the expanded template the part also carries |
| an assistant `text` part | a `say` step in the feed; the LAST one before the next user message is that prompt's `reply`, and the last of the session is the feed's `result` |
| a `tool` part | a `tool` step — call and result in one row, since opencode stores `state.input` and `state.output` together. An **errored** call carries `state.error` and no output, so that is what lands in `out` (with `err: true`); duration comes from `state.time` |
| a `reasoning` part | counted into `thinkTurns`, never rendered — the same rule the Claude feed follows |
| `step-start` / `step-finish` | nothing. They are API-turn boundaries; two blank rows is not a feed. `AgentStep.outTok` / `costUSD` are left unset with them, because no client renders those fields — the sheet's cost comes off the timeline span |
| `patch`, `compaction`, `file` | nothing to render as a step |
| a **child** session's parts | nothing, in the main loop. An opencode subagent is a separate `session` row, so `part.session_id = <root>` is this schema's spelling of `agent_id IS NULL`. Its *dollars* still reach the session — the ingest files a child's rows under the root — so a delegated run shows up in the prompt's `agentsUSD` / `agentRuns` while its steps stay out of the main-loop feed |
| a **fork's** copies of another session's messages | nothing: prompts, steps, tools, files and the handoff are the fork's own turns, as a Claude fork's replayed parent lines are left out. A copy is a message created before its session ([the ingest's rule](./ingest.md#fork-copies)); its usage row is not stored, so its prompt would read $0.00. The original session shows the turn. Copied parts cost nothing against the budget below, and are still fetched |

**A merge row can disagree with `/api/pipeline` (markers v35, ruling E5).**
The merge rows a session shows come from `/api/merges`, which answers by the
STORED repo key. A composition keyed to its cwd that the ledger moved to the
PR that landed with its subject (skattehendelser #125–#127, composed from
meadow-api-claude) reads `merged` under that repo in `/api/pipeline`, and
here under the cwd's repo, unconfirmed. The ledger's move is the right
answer; see [the E5 move](./ingest.md#e5-a-cwd-keyed-composition-moves-to-its-landed-pr).

Tool summaries have their own table (`opencodeToolSummary`) rather than reusing
`toolSummary`: opencode spells every tool name and input key differently
(`bash`/`read`/`edit` against `Bash`/`Read`/`Edit`, `filePath` against
`file_path`), so routed through the Claude table every step would fall to its
default branch and render 90 characters of JSON.

**Budget.** One request reads at most 16 MiB of `part.data` for one session —
the same figure `MAIN_LOOP_BYTE_BUDGET` gives a Claude feed, and a guard rather
than a routine cut: the whole live `part` table is 65.8 MB and its largest single
session 6.1 MB. It BOUNDS the read rather than describing it: the query is
stepped and the walk breaks at the cap, so the rows past it are never fetched.
It is spent **oldest-first**, so a squeeze leaves a PREFIX of the session, and a
squeezed read withholds rather than understates — no tool histogram, no
per-prompt cost, and the prompt the cut landed inside is flagged `truncated`.
The *count* cap (`PROMPT_LIST_MAX`, 500) sheds from the other end — the newest
prompts win, as on the Claude side — because history shed off the FRONT is
reported as `preFirstPrompt` where the client renders it, while history shed off
the back would silently inflate the last prompt's cost bucket.

**What deliberately still degrades.** Two panels keep the envelope they served
before, and the reason is that the concept does not map rather than that the work
was skipped. (The Handoff panel used to be a third; `/checkpoint-handoff` runs in
opencode too, so it is served now — see the Handoff panel above.)

- **Extras** (`/api/session-extras`) — `aiTitle` is Claude Code's own
  `type:"ai-title"` line and the effort mix is its per-turn `effort` field.
  Neither exists in opencode's schema. The drill-down therefore titles an
  opencode session from its first prompt (or the stored title, which the ingest
  writes from opencode's own `session.title`), and the timeline gutter says
  `effort unknown — no transcript read`.
- **Per-subagent sheets** (`/api/session-agent` for a real agent id,
  `/api/session-agent-previews`) — a child session's parts are readable, but
  the store's `agent_id` for an opencode row is the child's session id and the
  agent routes resolve an agent through `sessionAgentSourceFile`, which is a
  FILE. Wiring that is a separate change; the main loop is what this one serves.
  Such a bar's sheet answers a graceful `available: false` with
  `reason: "opencode-agent-not-served"` — **not** a 404, which is what it used to
  be: 25 of 78 live opencode sessions draw a subagent bar, and every one of them
  opened an error dialog for a bar the page itself had drawn. The route still
  404s an agent id the session does not hold, which is a different question
  (`SqliteStore.sessionHasAgent`, provider-blind, is the one that decides).
