# Web dashboard

> Part of the [agent-usage docs](../README.md#documentation). Deeper pages:
> [session drill-down](./session-drilldown.md), [live sessions](./live-sessions.md),
> [rate limits](./rate-limits.md), [JSON API](./api.md).

`serve` starts a dependency-free `Bun.serve` HTTP server: a small JSON API over
the SQLite store plus a single self-contained page (inline CSS; the browser JS
is bundled from `src/webclient.ts` by Bun's own bundler, so it shares the tested
`src/format.ts` helpers). On startup, and then `--interval` minutes after each
ingest RETURNS (a gap, not a period — `src/tickloop.ts`), it runs an incremental
ingest against the same DB, so the dashboard stays current without a separate
cron.

```bash
# Serve data/usage.db on 127.0.0.1:8787, re-ingesting ~/.claude/projects every 5 min
bun run src/main.ts serve

# Custom db / port / host / interval and explicit roots
bun run src/main.ts serve --db /path/to/usage.db --port 9000 \
  --host 0.0.0.0 --interval 10 /path/to/projects

# Loopback + this host's Tailscale address, and NOTHING else — one listener per
# address in the one process. This is the deployed dashboard host's setting.
bun run src/main.ts serve --host 127.0.0.1,<your-tailscale-ip>
```

Defaults: `--port 8787`, `--host 127.0.0.1` (this machine only; name the
Tailscale address to reach it from another one), `--interval 5` minutes **between ticks**, measured from the end of
the previous one (`0` = ingest once, no loop — the *scan* loop; the buffered agent-finish queue keeps a minimal drain timer of its own, or
a `SubagentStop` taken after startup would wait for shutdown to be written).

`--host` takes **one address or a comma-separated list**. A list is how you reach
some networks without reaching all of them: `0.0.0.0` is every interface the
machine has, including the home LAN, and this database is unauthenticated and
holds verbatim prompt text. Blank entries are dropped and duplicates collapsed —
but a value that survives as **nothing** (`""`, `"   "`, `","`) is an **error**,
not a fall back to a default: an empty address binds every interface, and a
silent loopback would hide the bad setting. Omit
`--host` entirely for `127.0.0.1`. The reported `url` names the first address, so
put the one you would open in a browser first. **`--port 0` accepts one address
only** and errors on a list: the
OS assigns a *different* port per listener, so the single port `serve` reports
would be wrong for every address but one.

### The host check

The dashboard has no login, so before any route it checks the name it was asked
under. Without that, a website could point its own name at `127.0.0.1` (DNS
rebinding) and read stored prompts through your browser.

- **`Host`**, on every request: an IP address, a name with no dot (`localhost`,
  `example-mini`), `host.docker.internal`, a name in `--host`, or a name in the
  config's [`allowedHosts`](./cross-machine.md#config). Anything else, a missing
  `Host` included, gets a **403**. The port is ignored, but one above 65535, or
  a name that makes no valid URL, gets a **400**.
- **`Origin`**, on every POST: absent (the capture scripts send none), or the
  same host and port as `Host`. Anything else, `null` included, gets a **403**.

Other dotted names are refused because a website could own them. Names with no
dot are accepted as machine names, but that is an assumption, not proof: a few
top-level domains have addresses of their own, and a hostile network's DNS can
answer for any name.

A dotted name you did not put in `--host` needs an `allowedHosts` entry: this
machine's `*.ts.net` name (also behind `tailscale serve`), or its `.local` name.

**The capture and reaper scripts are checked too.** If a producer's dashboard URL
(`CLAUDE_USAGE_DASHBOARD_IP`, or a `CLAUDE_USAGE_*_URL`) uses a dotted name, its
posts get the 403 and the dashboard never sees them, until that name is in
`allowedHosts` on the dashboard host. The scripts fail quietly by design, so
none of them reports it.

## Auto-start with the first Claude session (SessionStart hook)

For a machine that doesn't want a resident launchd/systemd job,
[`scripts/ensure-serve.sh`](../scripts/ensure-serve.sh) starts the dashboard
lazily: register it as a Claude Code `SessionStart` hook and the server comes up
with the first session of the day. If the port already answers — the launchd
job, a manual run, a previous invocation — the script is a ~10ms probe and
nothing else, so it is safe to register on every machine, including hosts that
also run the launchd job.

**Append it to the `SessionStart` array — do not paste the array whole.** If you
followed the [capture-hook rollout](./live-hooks.md#rollout-registering-the-ten-hook-events), `SessionStart` already holds
`capture-hook-event.sh`, and replacing the array silently ends event capture on
that machine. Both entries live side by side:

```jsonc
// ~/.claude/settings.json — inside the existing "hooks" object
"SessionStart": [
  // ... whatever is already here, e.g. the capture hook:
  { "hooks": [ { "type": "command",
      "command": "CLAUDE_USAGE_EVENT_URL=\"http://localhost:8787/api/event\" '<CHECKOUT>/scripts/capture-hook-event.sh'" } ] },
  // ... plus the auto-starter:
  { "hooks": [ { "type": "command",
      "command": "<ABSOLUTE PATH TO THIS CHECKOUT>/scripts/ensure-serve.sh" } ] }
]
```

It keeps the same exit-code invariant as `capture-hook-event.sh` (always exit 0,
never a byte on stdout/stderr — a `SessionStart` hook's stdout is injected into
the model's context), passes `--config claude-usage.json` iff the file exists,
and never *stops* the server — sessions ending is not a signal the dashboard
should go away. Several sessions starting at once produce one *server*, but not
necessarily one spawn: the pidfile collapses them and the port bind decides,
since a redundant `serve` loses the bind and exits. No exact spawn count is
promised in either direction — see the note in the script for what was measured
and what four attempts to make it exact cost. Logs land outside the repo:
`~/Library/Logs/agent-usage/ensure-serve.{out,err}.log` on macOS,
`${XDG_STATE_HOME:-~/.local/state}/agent-usage/` elsewhere.

The probe is `curl` where there is one (with `--noproxy` and `-q`, or an
`http_proxy` in the environment answers for the loopback, or a `fail` line in
`~/.curlrc` makes a warming-up dashboard look dead — either way the hook stops
working and says nothing) and bash's own `/dev/tcp` where there is not, so a
slim Linux image without curl still auto-starts. It follows `CLAUDE_USAGE_HOST`,
so the address probed and the address bound cannot disagree. The spawn goes
through `setsid` on Linux so the server survives its session's process group
being torn down (macOS has no `setsid`, and `nohup` covers the terminal-close
case there). Tunables via env: `CLAUDE_USAGE_PORT`, `CLAUDE_USAGE_INTERVAL`,
`CLAUDE_USAGE_BUN`, and `CLAUDE_USAGE_HOST` (unset = `127.0.0.1`, the same
loopback default `make install-serve` and `make run` resolve to — this path used
to take serve's own default, then `0.0.0.0`, which published an unauthenticated
dashboard of verbatim prompt text to the whole LAN of anyone who registered the
hook; a dashboard that version started keeps its old bind until it is stopped,
so after upgrading stop the pid in `ensure-serve.pid` once (it is in
`~/Library/Logs/agent-usage` on macOS,
`${XDG_STATE_HOME:-~/.local/state}/agent-usage` elsewhere);
set `0.0.0.0` to widen it deliberately; a comma list is
accepted and normalised **per element** — each is trimmed, blanks are dropped,
and `*` becomes `0.0.0.0`, which is what `Bun.serve` will take — and the probe
then asks the FIRST surviving address, the same one `serve` reports as its url.
A value that survives as nothing — the empty string included, which is why the
guard tests set-ness rather than emptiness — starts no server and leaves a line
in `ensure-serve.guard.log`, rather than falling back to every interface).

The script resolves symlinks to itself, so registering
`~/bin/something -> <checkout>/scripts/ensure-serve.sh` works; if it still ends
up somewhere that is not the checkout it writes one timestamped line to
`ensure-serve.guard.log` and does nothing, rather than failing invisibly. That
third log is truncated on each write and so cannot grow; nothing rotates
`ensure-serve.out.log` or `ensure-serve.err.log`, and a `serve` that loses the
port bind writes about 19 lines of stack trace to the latter.


**Views.** Projects overview (default): a sortable, grouped tree of every
project — last activity (with a green live dot for activity in the last 10
min), cost this week, total cost, a share-of-spend bar, and the host as a pill
on the project name (full path, tokens and session count sit in the row
tooltip). Click any row that is a project for its detail: two tabs, its recent
sessions and a **Stats** tab scoped to the shared activity window (see **Project
page** below).

*Grouping* (`src/group.ts`) is presentation-only — attribution in the DB is
untouched, and every concrete project keeps its own row, path and detail page.
Precise attribution produces ~195 rows, most of them subdirectories of a handful
of repos (and several labelled just `jarvis`), so the table folds them:

1. **Repo root** — a path is charged to the first directory below its containing
   folder, and that folder becomes the top-level group. So
   `~/source/private/muninn/benchmarks/scratch/…` sits under `muninn`, which
   sits under `source/private`. Sub-rows are labelled relative to their repo
   (`bots/jarvis`, `(root)`) so same-named leaves stay distinguishable.
2. **Name buckets** — repos in the same group whose names match a bucket pattern
   (`NAME_BUCKETS`, currently just `jarvis`/`javrvis`) merge into one node, so
   `javrvis`, `javrvis-users-table`, `jarvis-search-dashboard` and
   `presentation-jarvis` read as one `jarvis` line. A bucket that catches only
   one repo is dropped rather than left as a pointless level.

Ephemeral session scratchpads (`/private/tmp/claude-<uid>/…`, the throwaway
worktree/bot dirs a session spins up) are pulled into their own top-level
`scratchpad` group (marked *ephemeral*) ahead of both rules, each row labelled by
its owning repo plus the meaningful tail (`mimir/main-wt/bots/jarvis`) so they
stop scattering as bare `jarvis` leaves. Other paths outside a home dir,
dot-directories and the bare home dir land in an `other` group. Top-level groups
open on first render;
`Expand all` / `Collapse all` toggles the rest (it reads `Collapse all` only when
*every* expandable node is open, not merely when one group is).

A repo row is usually a project in its own right *and* a parent of its
subdirectory projects — `~/source/private/muninn` is both the $8.7k project and
the parent of ~77 benchmark scratch dirs. Such rows do both: the **twisty**
expands, the **rest of the row** opens that project's detail page. Rows with
nothing of their own to link to (groups, name buckets, repos whose root was
never a cwd) toggle wherever you click. Totals on every group row are the
sum of the subtree, and the whole tree reconciles to the flat total. The header bar carries compact week /
month / all-time cost stats (tokens in the tooltip — there is no *today* stat:
it cost 95px of the header's one-line threshold, 1750px with it against 1655px
without, and no other surface on the overview states today's spend since), with a visible warning
banner when the unknown-model (unpriced) bucket is non-empty ([what to do
then](./ingest.md#model-prices-and-new-versions)). Above the tabs, a
**realtime usage-limits** panel spans the full width under the live/by-model
row (the **By model over time** half of that row is the same chart the project
page's *Stats* tab draws, described with it below — including the cumulative
weekly-budget line, which draws *here* and not there): one panel, three columns — the 5-hour gauge, a Fable-5 weekly card, and
the weekly (7-day) card, which gets the widest column because it draws a full
week of buckets. Up to two Codex columns, `Codex · 5-hour session` and
`Codex · weekly`, join them when a local Codex snapshot carries that window,
and the `codex on` / `codex off` switch in the panel's head hides both again
([the Codex cards](./rate-limits.md#the-codex-cards-and-their-switch)). Each keeps its own key (the "where it is heading" mark is
coloured by that window's own usage, so one shared key could only be right
about one of them). Under 560px the columns become rows: the weekly one stays open and
the rest collapse to a number, a 34px spark and a verdict, opening on tap
(or Enter/Space — they are buttons at that width); whatever the reader has
opened survives both the Codex switch's own re-render and the 60 s refresh
(**[The refresh keeps the reader's place](#the-refresh-keeps-the-readers-place)**). The three Claude cards render their gauge
as a
[burn-up chart](./rate-limits.md#when-during-the-week-did-i-spend-it) — the
weekly one on a day grid with a per-bucket underlay, the 5-hour one on an hour
grid, and Fable on the weekly grid narrowed to its own models — and each falls
back to the flat bar when its series or its window is missing. The Codex cards
have no series behind them and always draw the flat bar, or an empty track once
their window has reset. An **Agents** tab
ranks usage by subagent type (general-purpose, Explore, custom agents, …) with
real dollars — like the built-in `/usage` insights' subagent list, but priced,
all-time, and cross-machine; `(main session)` is the non-subagent remainder.

**Pipeline (`#/pipeline`).** The first of the header's two nav links opens the shipping-pipeline
ledger of [`GET /api/pipeline`](./api.md) as a page — `src/pipelineview.ts`, its own
module for the same reason `searchpalette.ts` and `liveview.ts` are. It is the
artifact five pipeline audits produced by hand, live: five standing **compliance
tiles** and the **merges table** with every merge's evidence. The third artifact —
one **card per campaign** — is on the **Plans page** now (a campaign belongs to a
plan, and this page could never say which); what is left here is a one-line
**pointer** carrying the window's campaign-session count and a link to `#/plans`,
so a phone reader who came looking for a card does not find the section simply
gone. It was once this page's *only* route to `#/plans` at ≤560px; it is no
longer, since the header now swaps this page's own self-linking `Pipeline` pill
for a **`Plans`** one at that width (see below) — but the pointer stays, because
it is what names the thing that moved.

*The tiles* are the window's own numbers — merges landed, campaign gate line, **gated
merges**, split check by the 2nd PR, and **silently unreviewed**, which is the alarm the
audits exist to raise (nonzero is a finding: it marks its own tile and every row behind
it in `--danger`).

*Gated merges* is the round-7 R7-4 metric and the one the round-8 target (≥80%) is set
on: a merge counts as gated when a per-merge gate line associates, **or** it is the only
merge of a campaign session that stated a closing gate, **or** a triviality line
associates. It exists because the campaign-gate tile beside it measured a shape the
practice evolved past — the dominant campaign form is now one PR per session, chained by
`/checkpoint-handoff`, and in a single-merge session the per-merge and closing gates are
the same statement, reasonably said once. Over 2026-08-11..25 the two read 5/41 and
55/93. The per-merge counters **stay**: they are the series rounds 5–7 are compared on,
and a metric that changes definition and name in the same round cannot be compared to its
own history. It is a count and never a percentage — two of its three shapes rest on
`gate-campaign`/`gate-closing`, the kinds condition (2) below excludes.

The tiles are deliberately **not moved by the filters below them**, and the note under
them says so: the split-check number is counted over *sessions* and over each session's
whole merge history, which no client-side filter over one window's rows can reconstruct.

*Percentages are display-gated, on three conditions — and today most tiles are still
counts.* (1) The **flag**: while `precisionBarMet` is false in the payload
(`PIPELINE_PRECISION_BAR_MET`, `src/pipeline-ledger.ts`) every coverage tile reads
`n/of`. A percentage is a claim about a denominator, and until gate-event precision is
measured against the ≥95% bar the honest reading is a count of a stated population —
one a reader can check row by row in the table underneath. (2) The **population**: each
tile names the gate kind its numerator is counted over, and `coverageBig` renders a
percentage only when that kind is in `PRECISION_BEARING_GATE_KINDS` — a *strict subset*
holding the four kinds a precision run actually covered (`gate-review-floor`,
`gate-split-check`, `triviality`, `ceremony-check`; 37 hand-classified events on
**2026-08-07**, 100% strict, which is why the flag is now `true`). `ci-paused` is out
because it is a *session* fact never associated with a merge, and pooling its 12 events
in took the 49-event number to 93.8%; `gate-campaign` and `gate-closing` are out for the
opposite reason — **no measured population**, which is not the same as no population:
zero events corpus-wide when this was written, 12 and 18 on 2026-08-25, and nobody has
hand-classified them, so "100% of nothing" has only become "100% of something nobody
counted". That keeps the **campaign-gate tile — and the gated tile — a count**
until a future PR samples a real population — and when this was written (2026-08-25)
that tile read `0/96`, which was a measurement of the **extractor**, not of the
pipeline: 96 campaign merges had landed and the compressed-phrase anchor matched none of
them, because almost all of them predated the phrase (on 2026-09-05 the default window
reads `2/32`). Whether the marker should also recognise the phrase's earlier wordings, and how
long a stated gate line should persist across a campaign's merges, is open and
deliberately **out of scope here** — widening the anchor to every shape a gate line has
ever had cannot tell a compliant campaign from a narrated one. (3) The **window**: a tile whose rule has a
standardization date shows a count while the window reaches back past it (campaign gate
→ `campaignPhraseStandardized`, split check → `rulesStandardized`), with a
`no data before …` caveat under the number — neither does on a default 14-day window
that opens after both dates. The campaign tile's phrase caveat is the one place the two
surfaces still differ: the report drops it (below) because that row is a count on every
window, the tile still prints it — a follow-up, not a PR5 change. The
constant's own header in `pipeline-ledger.ts` is the one canonical account of all of
this; every other surface points at it. Percentages are **floored, never rounded**
(`Math.round` prints 100% at 199/200), and the alarm is a **count under every flag**.
All three conditions bind `usage report --pipeline` as well: the Share cells of its
compliance table's **gate rows** come from the same `coverageBig` / `coverageCount`
helpers as the tiles, over the same kinds and — through the shared
`coverageWindowGates` — the same window boundaries. The campaign-gate row and the gated
row therefore print `n/of` exactly as their tiles do. The table's other rows are not in
that agreement and are not meant to be: the state rows (`...landed` and the two
unconfirmed ones) and `Reviewed` / `Unreviewed` divide through a local `pct`, no
precision bar applying to any of them, and the `Merges landed` tile beside them is a
bare count with no Share cell of its own.
The **alarm** matches in the only way that matters and not in shape: neither surface may
divide it, but the tile has one number slot and prints the bare integer while the table
has a Share column and prints `n/of` in it. The report divided every row by hand until
PR5 and printed `9%` and `59%` beside tiles reading `3/33` and `56/94` (measured
2026-09-05 on the default 14-day window) — one measure, one window, two answers, in the
artifact an audit round is written from; on `--since 2026-06-07` its floor row read `18%`
over 746 landed merges most of which predate the rule, beside a split-check row that
degraded to a count on the same window. Where the window is what degraded a row, the
report now prints a **`No data, not 0%`** line under the table, naming `2026-07-30` and
the three rows that boundary degrades (review floor, its stated-triviality exemption,
split check) — the tiles' `no data before …` caveat in the artifact's own shape. Only
that one boundary is named: the campaign-gate row is a count on every window because its
gate KIND has no measured precision population, so a caveat naming it would promise a
later window that turns it into a share.

*The table* is one row per merge, newest first, with the gate cells carrying the
**signed distance** that won each association (`yes (-30s)` — negative means the line
was stated before the merge, the mandated shape) and the line itself in the cell's
tooltip, so a reader can disagree with one row without re-deriving the ledger. Rows
open the session they were merged from. **Window** (7/14/30/90 d, remembered) is a
refetch — the route does the windowing, and `indexInSession` and the split-check
denominator are computed from each session's whole history server-side. **Host, repo
and mode** are client-side; all three are offered from the window's own rows, and repo
labels that collide (`private/muninn` vs `acme/muninn`) take a parent segment so two
options are never one word. They narrow **which rows the table shows and nothing else**
— including the pointer's campaign count, which is the payload's and stays put, because
the cards it points at live on a page with its own (wider) window. An empty result says
the filters are why and offers **Clear filters**, and a filter the next window has never
heard of is dropped rather than left narrowing the page from a control that shows
nothing set.

*Which clock each surface speaks.* The page reads in **local** time like every other
date on this dashboard (the merges table's When column, the campaign cards wherever they
are drawn, the `Since` date under the tiles); `usage report --pipeline` prints **UTC**, because it is an audit
artifact that gets pasted between machines. The same merge therefore reads `23:43` on
the page and `21:43` in the report, so every local timestamp on the page carries the UTC
instant in its tooltip.

*Two window-level caveats* ride under the tiles when they apply: `preStandardization`
(the window reaches past the day the gate phrases were standardized) and
**`markersVersionCaveat`** — one sentence, the server's own, when some rows in the
window were extracted by an older marker version. A half-extracted table renders
byte-identically to a rebuilt one, which is the whole reason the stamp is read and
shown; the fix it names is `make rebuild-pipeline`.

**Plans (`#/plans`).** The header's **`▤`** pill opens it at desktop width. At
≤560px that pill is hidden everywhere **except on the ledger**, where it replaces
that page's own self-linking `Pipeline` pill and renders as the word **`Plans`** —
measured, because it is priced against the word it displaces (53px against 67px)
rather than added to a fitted header. So on a phone the plans page is one tap from
the ledger and two from the overview, which keeps its two pills unchanged. It opens
[`GET /api/plans`](./api.md) as a page — `src/plansview.ts`, its own module on the
same terms as `pipelineview.ts` (it imports nothing from `webclient.ts`, so it is
DOM-tested against the real payload in `test/plansview.test.ts`). **One row per
mimir plan file**, the unit work is actually planned in, including the 36 plans
nothing has executed yet: the pipeline page can say "session 6df781f2 landed five
PRs", and this one says *which plan* they belonged to.

*A row* is identity on the left (status dot, title, description, slug, repos, the
plan's slate size, how long ago, the mimir reader link), the **leg timeline** in the
middle, and six metrics on the right — PRs landed, max review rounds, findings,
rework, cost, active hours. The **rounds cell says three things at once**. `4 +10` — the
corpus's worst row, `muninn-share-summary` — is a worst merge of four rounds and ten
*extra* review waves across the plan besides: `reworkRounds`, the sum of (rounds − 1)
over its merges. Between them sits the mark that says where the big number came from
when it did not come from a stated label — `~` for the clustering *estimate*, `?` for
reviewed-but-unnamed, as in `2~ +1` on the arch-review row — the same marks the merges
table prints inside the row, on the cell the ordering below ranks. One PR reviewed four
times and four PRs reviewed twice read identically as a bare "4", and they are not the
same problem. The second number and the mark are hidden from the accessibility tree and
the cell carries the whole thing in words instead (`4 rounds, 10 extra review waves`,
`an estimated 2 rounds, …`), because read out as glyphs `2~+1` is a sum and a tilde.
That label only lands because the cell takes `role="img"` alongside it: a bare `<div>`
maps to `generic`, and ARIA *prohibits* naming that role, so the label is an attribute
an AT may drop. **The role is not enough on its own, and the spec is misleading here:**
ARIA calls an `img`'s children presentational, but Chromium does not prune them —
measured over CDP, `role="img"` around a bare text node still exposes `StaticText "2~"`,
and only wrapping the value in an `aria-hidden` span too gives the empty child list a
real `<img alt>` has. So a labelled cell hides *every* glyph and the label is all that
is left to announce. Both ride with the label and only with it: a plain `4` stays a
plain div with a bare text node, since hiding that would take the number away from a
listener and put nothing in its place.

The **rework cell** is the same question asked of the money: what this plan's
review-and-fix dispatches cost per dollar of build dispatch — `5.5×` — read from each
subagent's Task label rather than its agent type, because `general-purpose` was the
implementer, the reviewer and the scout depending on the month (`src/rework.ts`, whose
header carries the classifier's hand-checked accuracy). It has **six faces, each a
different claim** (counts re-derived over the served payload 2026-08-18, 185 rows):

| cell | when | rows |
|---|---|---|
| `5.5×` | at least **$10** of labelled build spend to divide by | 54 |
| `<0.1×` | a real ratio under a tenth — never a broken-looking `0.0×` | 1 |
| `$61.00` | rework, but no denominator: the building carried no label, or under $10 of it did | 59 |
| `0×` | **typed** dispatches were read and **none** was review or fix | 4 |
| `—` | nothing was dispatched at all, or only unlabelled dispatches were | 29 |
| `—` | a backlog row, like every other cell on it | 38 |

**The cell and the order gate on TYPED dispatch**, not on dispatch — the five classes a
label actually placed, `dispatchedUSD` minus the unlabelled residual. `src/rework.ts`
measures that residual as holding builds and reviews alike ($1,256 over 894 dispatches,
each identifiable only to a reader who knows the campaign), so `0×` on a row whose only
dispatches are unlabelled would assert "this plan did not rework" exactly where the
classifier cannot tell. Six of the ten rows that printed `0×` before this rule were that
row — `huginn-employer-wiki-followup-2026-05` is $33.33 unlabelled and $0 of anything else —
and they now print `—` and sort off the ladder with the rest of the unknowns. *The bar
in the opened row keeps the wider gate*: it shows money rather than a claim about money,
and unlabelled money is money, so a row whose cell says `—` still gets a one-slice bar.

The `$10` floor is measured rather than chosen: `muninn-architecture-review-2026-06` has
**$9.12 of rework against $0.23** of anything a label calls building, and a floorless
reading printed **~40×** — the largest number on the page, on a plan that barely built.
Two states in the code no corpus row reaches today: at least $10 of build *and* zero
rework, and a rework under half a cent (which would otherwise print `<0.1×` with a
denominator and `$0.00` without one). Both print `0×`, never `0.0×`. **The main loop is
on neither side of the ratio** — it plans, applies fixes itself and writes prose in one
undifferentiated stream, and it is the largest single slice of the money on these
sessions — so it is carried as its own number and shown on the bar below. The cell turns
warn-coloured at 2× **on the tenth it prints** — a raw 1.96 prints `2.0×` and is hot; a
raw 1.94 prints `1.9×` and is not — which is the same `isHotRework` the `2× rework
spend` chip selects on, so the coloured rows and the selected rows cannot come apart.

Clicking the row opens the detail in place: the **legs** table (one
row per session, with the handover or the parallel note on its own annotated row, and
each leg's title a link to that session's drill-down — reachable only through the
campaign card before, so a plan that ran no campaign named its sessions and offered no
way in), the **merges** table (PR, subject, leg, rounds, findings, flags — a merge that
took two rounds or more carries the same warn ink its tick has on the axis, so the row
that ranks a plan on its worst merge also says *which* merge), the plan's **slate**
beside what landed, the **build vs. rework bar**, the **dispatch census**, which covers
the plan's merge-bearing legs only and says so in its heading, and — on a plan worked by
a campaign — the **campaign card** of each such leg.

*The bar is the arithmetic behind the cell*: one stacked bar of the plan's whole spend,
every class at full width, with the two slices nobody may fold into the ratio drawn
just as wide as the rest — `unlabelled` (dispatched, but the label does not say what
for) and `main loop`. Both are the same neutral ink, the unlabelled one hatched and
lighter, because neither is a category; drawing them short, or leaving them off, would
make the bar agree with the ratio by omission. **The hatch is theme-aware**: white
stripes lift the slice off a dark track and bury it on a light one (measured flat vs.
striped against the bar's own track — dark 1.775 → 2.223, light 1.558 → **1.275**), so
the light theme redraws the same texture in black at .28, which puts it back above the
flat ink at 1.748. A **segment's tooltip is dollars of
dollars, never the share its width already draws** — this page renders no percentage it
derives, tooltips included — and the sentence under the legend states the ratio's own
denominator in one of three forms: the quotient with both dollar figures, "against
$5.00 of labelled build spend — under the $10 floor", or "no dispatch here was labelled
as building". There is no bar under a row that dispatched
nothing — but there *is* one under a row whose dispatches were all unlabelled, whose
cell says `—`: the bar's gate is `dispatchedUSD` and the cell's is `hasTypedDispatch`,
because a bar may show unlabelled money and a cell may not make a claim out of it. A bar
of one main-loop segment is not a breakdown of anything, which is what the wider gate
still excludes.

Rows are ordered
most-recently-worked first with the backlog in its own tier at the bottom, ordered by
the plan file's mtime — the only "recent" a plan nothing has run has.

*The sort row* sits under the filter bar in the same chip vocabulary, and answers the
other half of the question the chips ask: they choose **which** rows are shown, it
chooses **what order** they are shown in, and the two are independent. Six orders —
`recent` (the default), `review rounds`, `rework spend`, `findings`, `cost`,
`active time` — every one
of them highest-first and tie-broken by recency, so the second-order arrangement is
the one the reader already knows. `review rounds` ranks on the pair the rounds cell
prints, worst merge first and the extra waves second (`maxRounds * 100 + reworkRounds`;
measured on the corpus 2026-08-17, the largest `reworkRounds` is 10 against a largest
`maxRounds` of 4, so the second term cannot overflow the first). `rework spend` ranks on
the **money, not the ratio** — $2 of rework against $1 of build is 2× and $600 against
$400 is 1.5×, and the reader pressing it is looking for where the money went; the ratio
is what the cell says. Its three tiers come from the same `hasTypedDispatch` call the cell
gates on, so a row whose cell prints `0×` ranks 0 and a row printing `—` is off the
ladder — the cell and the order cannot disagree about a row. Measured on the served
payload 2026-08-18: 118 rows ranked (descending, recomputed from the payload and equal
to the DOM order), 4 of them at 0, then 67 unrankable. **A row the chosen
number cannot speak for sorts to the bottom, not to zero** — "this plan reworked a
lot", "it did not" and "we cannot tell" are three tiers, so a plan that merged and had
nothing found ranks above the backlog rows, which have nothing to have found. Pressing
a chip **moves the existing rows** rather than rebuilding them, so a row the reader
opened stays open and no timeline is re-measured, and it **replaces** the history entry
rather than pushing one: Back on this page already means "leave the filtered view".
The order rides in the hash next to the chips (`#/plans?f=…&sort=rounds`), the default
writes no `sort` param at all — so every link saved before this control existed still
means what it meant — and an unknown key falls back to `recent` rather than blanking
the page. The **first `sort=` with a value** decides, valid or not (a bare `sort` with
no value is skipped), so a duplicated param cannot resolve two ways depending on whether
the first one is spelled right; pressing `recent` on such a hash rewrites it, which is
the only way a reader can get rid of a param the page is already ignoring. The six chips
are `aria-pressed` buttons inside a `role="group" aria-label="sort"`, exactly one of them
pressed — **not** a `radiogroup`:
that role promises the group is one tab stop with Left/Right moving and selecting
inside it, and this row does not implement a roving tabindex, so announcing it would
be a keyboard contract the page cannot honour. The single choice is carried by the
group's name plus the one pressed chip instead. It inherits the caveat
the rounds cell carries: ordering by review rounds ranks partly on how well a session
labelled itself, and the `~` on a row says which.

*The timeline is the load-bearing visual*, and its three rules are geometry rather
than decoration:

- **A parallel leg drops to a second lane.** Two overlapping bars on one lane read as
  one longer session, which is the misreading the row exists to prevent. Lanes are
  packed greedily — "is this row free?" — so a leg that starts after everything ended
  goes back to lane 1; three simultaneous legs still land in lane 2 (there is no third
  lane, and the caption's `N parallel` count is what stays exact).
- **A handover is a dotted rule spanning the gap**, from the last end to the next
  start, so its width *is* the wait. A tick at the boundary was invisible at row scale
  and said nothing about how long the work sat.
- **Every leg has a floor width** (`PLAN_LEG_MIN_PCT`, 1.6% of the span). A 25-minute
  planning leg beside a six-hour build leg is 3% of the axis; the floor keeps it
  countable, and the bar still *starts* where the session did — with one exception, and
  it has to be written down because it is what the other two rules point at: a floored
  bar whose leg ends at the **axis end** is moved inward by up to its own floor width,
  or it would overhang the track (eight corpus bars). Everything that points at a bar
  points at its **drawn** start, and the lanes are packed on the **drawn** intervals
  rather than on the times — otherwise the floor seats two sequential legs in one lane
  as two overlapping boxes, which it did for six corpus legs.
- **A handover rule has a floor too** (`PLAN_HANDOVER_MIN_PCT`, 0.6%), and it widens
  *leftward* so the arrowhead stays on the bar. 40 of 101 rules drew under a pixel
  before it and the shortest rounded to 0.00px — a handover the caption counted and
  the axis did not show. The tooltip carries the real gap either way.

Merge ticks sit above the track, and the **one red mark** is a silently-unreviewed
merge. **A merge that came back is a taller tick**, in two steps and no more — two
rounds, and three-or-more. Every tick's *bottom* edge sits at 11px, and the taller ones
grow **upward** into the air above it: downward is the leg's own bar, which the first
cut of these steps overpainted by 3–7px on 40 corpus marks. There are 12px of clear air
above the track (which starts at 12px); the ladder uses 11 of them and leaves the
twelfth as the gap that keeps a full-height mark off the bar. The steps are **3px** —
plain 5px, two rounds 8px, three or more 11px. An earlier cut spent the same 11px in
2px steps off a 7px plain mark, and 2px on a 3px-wide mark is not a difference the eye
resolves in a 14px strip: it halved the discrimination between "came back once" and
"came back more", which is the whole reason the rungs exist. The height comes off the
plain mark because it only says "a merge happened", and there are far more of those
than of everything else on the axis. The geometry is guarded declaration-level in
`test/styles.test.ts` — every tick rule's `top + height`, and that the three rungs
strictly increase — because nothing else in the repo can see it: `tsc` reads the sheet
as a string and happy-dom computes no layout, so `top: 2px; height: 18px` painted
straight through the leg bar with the whole suite green. Two steps because that is what the
corpus can support: of 398 merges measured 2026-08-17, five took four rounds and two
took three, so a per-round scale would be drawn for seven marks. The taller ticks are
`--warn` and not red — needing a second round is the process working — and **the alarm
outranks both**, whatever a silently-unreviewed merge's round count says: it shares the
top rung, so what makes it dominant besides colour is *width*, 4px against every other
tick's 3px, and the three-class override has to restate that geometry or the rounds
rule beside it wins on source order. On the real corpus, 295 legs draw 42 second-lane
bars (33 rows carry one), 110 handover rules and 398 ticks — of which 33 are two-round
marks and 7 are three-or-more (counted off the rendered page 2026-08-17; it read 277 /
36 / 101 / 393 when this page shipped). Three legs on two rows are still painted over
by a same-lane neighbour, and that is the two-lane bound rather than the floor: those
rows run three and four sessions at once.

*Shared sessions are marked.* 39 merge-bearing corpus sessions reference two or more
plans at the path threshold and the join gives each session to exactly one plan (the
argmax), so a row fed by such a session carries a **`N shared sessions`** pill naming
the others in its tooltip, and the leg's bar is hatched. It is a count of legs, never
a fraction of the cost — the join does not know how the hours split. 54 of 177 rows
carry it today. (The payload key is `otherPlans` / `otherPlanLegs`: the
no-percentages guard walks every key against `/…|share|…/i`, and loosening a guard
against fraction-shaped keys to admit a list of names is the worse trade.)

*The campaign cards live here.* They were the Pipeline page's third artifact until they
folded into this one: a campaign **is** a session and a session **is** a leg, so a card
now hangs off the leg that ran it (`PlanLeg.campaign` in the payload) and is drawn in
that plan row's disclosure. A card carries PRs landed, reviewed / floor stated / split
check / closing gate, the findings across the reviews, the session's tokens and cost,
and the **dispatch census by agent type** (`opus-implementer ×8 · claude-opus-5 · 199M ·
$127.22`) joined from the same attribution the Agents tab reads. There is **no effort
column and cannot be one**: per-dispatch effort is never persisted, so it stays a
drill-down fact read from the transcript. A card whose merges predate the day the
compressed campaign line was standardized (`preStandardPhrase` on the card,
`campaignPhraseStandardizedDate` on the payload) reads its closing gate as **`no data`**
rather than "not stated" in danger ink, and says on the card why — those campaigns wrote
`**Pre-merge gate**` / `Landing gate:`, so a zero there is an absent *channel*, not an
absent statement. The long-form floor count is still printed. **Floor stated** on a card
counts the same four forms the window's own number does — long form, compressed
campaign line, a single-merge campaign session's combined closing gate, (since
markers v12) an ENUMERATING closing gate that names this PR and a mechanism for it, or
(since markers v36) a closing gate on this PR's own merge or compose command that names
this PR alone and a mechanism for it, in a session of any shape (grocerybot #22, #24, #25) —
from one shared predicate (`reviewFloorStated` in `src/pipeline-ledger.ts`). Until PR5 the card
kept its own copy that dropped the third, so five PR-per-session campaigns read
`Floor stated 0/1` while the compliance tile counted those same merges as stated. A
multi-merge session reads `N/N` when its closing gate enumerates each PR with a
mechanism, and `0/N` when one closing gate covers them all without saying which is
which — that line cannot say which of its merges it covers. A stated triviality — standalone, or
opening a campaign gate (`campaign gate PR 4/4: review skipped: …`, markers v30) — is
counted as the floor's *exemption* instead, in its own **Review skipped** stat
(`reviewFloorSkipped`), drawn only when non-zero. The merge's floor cell reads `skip` for
a standalone triviality (the report: `— + skip`, or `yes + skip` beside a floor line) and
`campaign (δ) + skip` for the campaign-gate form, after `yes (δ)` when a floor line is
also stated. A card carries **no
"whole-session numbers" note at all** any more: that sentence existed for the Pipeline
page's host/repo/mode filters, which narrowed the table under a card without narrowing
the card, and that page draws no cards now. Here a card sits under the plan row whose
leg **is** its session, so nothing can narrow it — the flag and its branch are gone
rather than passed `false`. It renders from one function (`src/campaigncard.ts`, shared by
the leg cards and the unplanned section; `#/pipeline` links to `#/plans` instead of
drawing any) and keeps its `.pipe-camp` class — which is not decoration, it is what the phone sheet's full-bleed exclusion names.

*...and **Unplanned campaigns (N)** below the rows is what keeps the fold honest.* Not
every campaign has a plan: the join attributes a session by path references or by title,
and 12 of the corpus's 94 campaign sessions clear neither (measured 2026-08-15; all of
them ran 2026-07-07 → 07-25, before the campaign phrase existed, so every one renders
its campaign-line gates as `no data`). Folding the cards under plan rows without this
section would have deleted those 12 surfaces outright, so the section is the acceptance
test made visible: **82 cards under rows + 12 unplanned = the ledger's 94**. The split
is made on **consumption**, not attribution — the section holds every card no rendered
leg picked up, which also catches a session attributed by title whose usage rows have
not synced yet (it has no leg to hang on), so the two lists partition the ledger's
campaigns by construction and not by luck. It is
rendered whether or not it has entries — "every campaign the ledger sees is claimed by a
plan" is a real answer, and a section that vanishes cannot be told apart from one that
was never built. **The facet chips do not narrow it** (a campaign with no plan row is
not a plan row) and neither do the tiles, and the section says both out loud rather than
leaving the reader to infer it from a count that never moves. **`?since` does** narrow
it, on the card's own clock rather than a plan row's (a row also counts usage activity,
and a leg card rides its row): a card is kept when its **last merge** landed at
or after the window opened, and a kept card is shown whole — its counts are the session's
entire campaign history, never the window's slice. On the corpus, `?since` at 14 days
leaves 0, at 30 days 6 and at 90 days all 12.

*No data is not a violation.* A plan whose merges **all** predate the gate-phrase
standardization (`preStandard` on the row) renders its review evidence as **no data**
— in the pill, in the merge table's flag, and on the timeline, where the tick stays
green. That last one is not a detail: the first cut of this page drew **73 red ticks**
across rows whose own prose said "no data".

*The page shows the whole corpus, and its note says only that.* The client fetches
`/api/plans` with no query, so the note under the tiles describes what is on screen —
every plan file, each row's counts being that plan's whole history — and no longer
prints the route's `?since` caveat or branches on a window the reader cannot set. The
parameter is real and stays documented in [`api.md`](./api.md); if a window control is
ever added here, the sentence comes back with it.

*Facets, with live counts, in the URL.* A chip bar above the tiles narrows the list:
**OR within a group, AND across groups** — two chips in one group are two answers to the
same question ("shipped + blocked" returns both), two chips in different groups are two
questions. Six groups on the real corpus: **status**, **repo** and **host** take their
values from the data, while **shape**, **review** and **activity** are fixed predicates —
"2+ handovers" is a question, not a value. A fixed chip no plan in the whole corpus
satisfies is *dropped* rather than shown dead.

Being data-derived means **no unreachable row** for `status` and `host` only: every value
the corpus writes gets a chip, so a new `plan_status` can never be a row no chip reaches.
**`repo` is capped at eight** — the ledger names 14 repo keys and a phone cannot hold that
row — and the cap has a cost that is stated rather than softened: 4 merge-bearing rows are
reachable by no repo chip. The eight are the repos appearing on the most **plan rows**,
which is the number the chip itself shows; ranking them by merge *events* (which is what
this did first) sorted the bar by a quantity it does not print, so a chip reading 1 could
sit above a chip reading 2.

The **review** chips carry the page's own no-data gate, in all four places it applies.
`silently unreviewed` skips `preStandard` rows; `review — no data` is the pre-standard
rows carrying a merge with no review evidence — not every pre-standard row, which was 78
of them against the 39 that have anything missing; and `no empirical pass` is
post-standardization rows only, which leaves it matching nothing on today's corpus, so the
bar drops it. The two `rounds` chips count **stated** rounds only — merges whose count
comes from the orchestrator's own round labels — because the clustered `~` estimate has
never been checked against a hand count and a filter chip would imply a precision it does
not have (it returned 22 rows for "2+ rounds", 11 of them on the estimate alone). Beside
them, **`2× rework spend`** asks the same question of the money — rows whose dispatched
review-and-fix spend is at least twice their dispatched build spend, the reading the
rework cell colours warn — and it selects **~20** of the 185 corpus rows (20 on
2026-08-18; the number moves hourly, and this campaign's own plan row crossed 2× while
the PR was under review). They are not the same rows as the count chips: a plan can pass
every merge in one round and still have spent three dollars reviewing per dollar
building. Only a row with at least $10 of labelled build spend can qualify, so
`muninn-architecture-review-2026-06`'s $9.12 of rework against $0.23 of build — a
floorless ~40× — is not in it.

Each chip carries the count of rows **it** would leave *given the other groups'
selection* — its own group is deliberately left out of that base, or every unpressed chip
beside a pressed one would read 0 while pressing it showed rows. What the number promises
depends on where it sits, and the chip's tooltip says both halves: in a group with nothing
pressed it is the list a click lands on, while in a group that already has one pressed it
is an *alternative* — chips inside a group are OR'd, so clicking `blocked` (6) beside a
pressed `shipped` (110) leaves **116**, not 6. A chip whose live count
is 0 is dimmed and disabled while unpressed (pressing it could only empty the list) and
never while pressed (that is the state a reader has to be able to click out of). The
eight tiles and the `Showing N of M plans` line **sum the rows on screen**; with nothing
pressed they equal the payload's own totals, which `test/plansview.test.ts` pins against
the server's sums.

The selection is mirrored into the hash as **`#/plans?f=<key>[,<key>…]`**, keys being
`<group>:<value>`, each percent-encoded and the list sorted — so the same view is the
same link, and a repo key containing a slash or a comma cannot forge a second key. The
parser is hand-written rather than `URLSearchParams` (which decodes before the split, so
an encoded comma inside a key would come back as a separator) and drops an unreadable
token instead of throwing on the page's render path. A chip click uses `pushState`, never
`location.hash =`: assignment would re-run the router over a page that has already
applied the change, while Back/Forward arrive as real navigations and the page re-seeds
its selection from the URL. **One entry per filtering episode**, not one per toggle:
entering a filtered view from an unfiltered one pushes and every toggle after that
(clearing included) *replaces*, so Back leaves the page in one press after toggles (two
after a clear, whose replace leaves a duplicate entry) instead of replaying the
toggles one at a time — and each replay is a re-render that closes every row the reader
had opened. A key no chip offers is ignored rather than matching nothing — saved links
outlive the chip list — and it does not count as a filtered state either, so `?f=garbage`
offers no clear button and the next real press still pushes. Rows are **hidden, not
rebuilt**, so filtering keeps an opened row open and does not repaint 177 timelines.

On a phone each group becomes one horizontally scrolling line (measured at 360px on the
real corpus: the wrapped bar is 391px tall and pushes the first plan row to 1052px, one
line per group is 183px and 844px, and the page's own `scrollWidth` stays at 360 — the
two bar heights were measured at 31 chips; it is **33 over 6 groups** on 2026-08-18,
status 7, shape 7, review 5, activity 4, repo 8, host 2, and the one-line bar is still
183px with the first row still at 844px). Each group's sideways offset is carried across the bar's
rebuild by group key — the rebuild hands back a node scrolled to 0, and the focus restore
that used to hide that is not something a touch tap triggers. The **clear** button's row is
always in the bar and only sometimes holds the button, so pressing the first chip does not
move the page under the cursor doing the pressing (bar height 183px either way, measured).

*The sixth metric cell costs the phone one wrapped line per row and nothing above the
fold.* The metric block is `flex-wrap: wrap` with `min-width: 52px` cells and a 12px
gap, and at 360px it is 310px wide — so five cells (318.5px natural, the cost cell
running 62.5px on a four-figure sum) **already** wrapped on 62 of 185 rows before this
cell existed. Measured over CDP at 360px, five cells against six, **matched by slug over
all 185 rows**: the first plan row still starts at **844px**, 62 row headers are
unchanged to the hundredth of a pixel, and the other 123 — the ones still on one line —
each grow by exactly **48.75px** as their metric block goes 36.8px → 85.5px. That is the
whole page delta and it reconciles to the pixel: 123 × 48.75 = 5,996.25 ≈ the 5,996px integer scroll delta, and the page goes
64,885px → 70,881px (+9.2%). `scrollWidth` stays 360 = `innerWidth` in both — no
horizontal scroll. The wrap it produces is 4 cells over 2 rather than the 4-over-1 the
widest rows already had. (An earlier draft read "the row header is still 388px tall in
both" — that compared the *first* row of each page, and the first row is not the same
plan on both, so it was 361.5 against 388.0. Per-slug is the comparison that means
anything.)

*A tooltip on every derived number, from one glossary.* `planGlossary()` in
`src/plansview.ts` is the single source for what each number means, and every site that
shows one carries both the definition and a **visible affordance** (`.pl-def` — a dotted
underline and a help cursor; the timeline's 3px marks carry the cursor and their own
tooltips, and the caption underneath is where those counts are pointable; a facet chip is
a button, so it keeps its pointer cursor and the underline goes on the count inside it).
It exists
because **`findings` reads as "defects in the code" and is not**: it is what the reviewers
*said*, summed across a fan-out, not deduped and not adjudicated, so it grows with the
width of the fan-out as much as with the state of the code — and a 0 means "found little
**or** did not say". The `rounds` definition says the `~` variant is an *estimate* from
clustering verdict times and has never been checked against a hand count, and `?` is a
floor of one. Where a site has something specific of its own (the shared pill's other
plans, a rounds cell's source) it keeps it *above* the definition. Two definitions quote
the payload's own constants — the clustering gap and the standardization date — rather
than hard-coding them. Counts only, never a share: the one exception the corpus produces
is a percentage inside a plan author's own `description`, rendered verbatim.

*It asserts nothing the row does not carry.* The slate strip fills its tiles from the
**count** of landed merges and only names a merge per tile where the pairing is
provable (ordinals exactly 1..n and no more merges than steps) — two corpus plans
number their slates from 2, and 16 landed more merges than they have steps. A plan
nothing has executed renders **—** for cost and hours as it already did for PRs, rounds
and findings, rather than a measured `$0.00`. The merges table's `subject` column
appears only when some merge in the table has one (71% of corpus merges do not). And
`plans/index.md`, the directory's own generated contents page, is not a plan: it is
excluded in `src/plandir.ts`, where it used to render as a permanently-backlogged row
and add one to two tiles.

**Home (H).** Every subpage carries a **`⌂`** pill in the header, and bare **`H`** does
the same thing from any subpage where the reader is not typing. Both go to the overview
in one move — which is the point: `.back` on each page is a **one-step-up** link (an
agent sheet closes to its session, a session goes to its *project*, a project to all
projects), so the front page was two or three Escapes away from a drilled-in agent, and a
phone, which has no Escape at all, had no way home but the browser's own Back. The route
change tears an open agent sheet down on its way past (`resetAgentSelection`), so one key
is enough from the deepest page there is. Not ⌘H — that is *hide the window* on macOS.
Two things it deliberately is **not**: on the overview itself `H` is a no-op (the hash is
already empty, so nothing even fires) — the overview's own modes, an expanded panel and
the phone's window picker, are Escape's and their own ✕'s; and on a phone with an agent
sheet open the sheet is **modal**, the header is `inert` behind it, so the reader closes
the sheet first and *then* taps home. Two gestures there, one everywhere else.

The pill is **absent on the overview**, by the `route-overview` class `renderRoute` writes
on `<body>`: a control offering to take the reader where they already are is noise, and
its presence is the page's own answer to "how do I get out of here". (An unrecognized
hash — `#/nope` — renders the overview and so also drops the pill, while the URL keeps
saying `#/nope`. `H` still works there, because that hash does change.)

It is a **house and nothing else at every width**, and that is a measurement rather than a
taste. The pill joins a group that already wraps to a second header line when it runs out
of room, so widening it moves that wrap *right*. Swept at 1px resolution on the running
page, with the discarded variants rebuilt as real DOM: the session and pipeline headers
stay one line at every desktop width with or without it, and the **project page** — the
one that still carries the eleven-stop window scale — is the binding case. The width at
which its header first fits on **one** line is **1303** with no pill, **1354** with the
house alone, **1378** with a bare `H` key cap beside it, and **1417** with the word
`Home`. So the house costs a 40px header line over 1303–1353 (51px of width) and the word
would have cost it over 1303–1416 (114px) — through 1366 and 1400, which are ordinary
laptop widths. **Re-swept when the plans pill was added** (2026-08-15, same rig, same
page, both discarded variants rebuilt as real DOM): with the plans link *removed* the
project header is one line from **1354** — the rig reproducing the figure above — from
**1409** with the `▤` glyph, and from **1427** with the word `Plans`. The glyph costs
55px of threshold against the word's 73, i.e. a second 40px header line between 1354 and
1408 on the project page and nothing anywhere else; that is the same price the house was
accepted at, in the same shape. The cheaper alternative — folding both nav links into
one segmented pill — is a change to a shipped control and is not made here.
So the name and the shortcut live in `aria-label` and `title`,
where they cost no layout. The phone block therefore has **nothing to say about this
control** — there is no word to take away, which is what keeps a rule in that block from
ever switching off the only way home a phone has — and it is 31×25px to the thumb, the
box the Search pill beside it already has.

**Search (⌘K).** A type-ahead palette over the `GET /api/search` route below —
`src/searchpalette.ts`, its own module for the same reason `agentsheet.ts` and
`liveview.ts` are — opened from the header button, from **⌘K/Ctrl-K**, or from a
bare **`/`** anywhere the reader is not already typing. Results are **one row per
session**: project, host pill, when it last matched, the server's `snippet()` of
the best-ranked line and that session's hit count, ordered by bm25. **Chips**
narrow by `kind` (typed prompts / model prose / tool paths), by project and by
host, and are derived from the results rather than from a full project list —
this dashboard knows ~90 projects and a given search concerns four of them.

A **sort** row sits above them — *best match* (bm25, the default) and *newest*
(`latestMatch` descending, `sort=recent` on the route). It is a sort and not a
facet in four visible ways: it never changes which sessions the query can match,
an empty answer under it is *not* blamed on filters (no "clear filters" undo for
something the reader did not do), **it never changes the chip row**, and it is
the one piece of palette state **persisted across reloads**
(`localStorage: searchSort`) — the chips are per-question and survive only a
close. Because it persists, the status line spells the order out
(`… · newest first · …`): the reader who meets a newest-first list is often not
the one who chose it. The order applies to the folded sessions, so on a capped
(`approximate`) answer it means *newest within the 500-row candidate window* —
the status line says "took the newest 500" there rather than "ranked".

The chip row costs a second request under a non-default sort, for the same reason
it does under a narrowing facet: a response carries the top 30 sessions, so a
pool derived from a newest-first answer is derived from a *different* 30 — on the
live corpus `hardening` offered eight project chips ranked and four by date, and
the host row can disappear entirely (it is drawn only when the pool holds more
than one host). So the pool keeps its own canonical-order request — roughly one per
settled query, since it does not dedupe against the rows' in-flight set and can
duplicate a rows request for the same URL — and a `sort`-carrying answer never
feeds it.

Two consequences of the persistence, stated because neither is obvious: the
preference is written when the chip is clicked, not when the answer arrives, so a
sort switch whose request fails still changes what the *next* page load searches
(the rows on screen stay ranked and say so); and the order is spelled out only
once an answer with sessions is on screen, since both the status line and the
chip row are painted from an answer — an empty result, or the moment ⌘K opens,
names no order. A failed *pool* refresh keeps the chips it had, exactly as it did
before this sort existed; they are stale until the next keystroke.

The field debounces **100 ms** and refuses to send anything under the API's 3-character
floor, so a request whose only answer is `reason` is never made. Measured in
headless Chrome against the live corpus (521 MB DB, 265k indexed rows): last
keystroke to painted rows **115–143 ms**, of which the debounce is 100.

Three behaviours are contract, not polish, and are covered in
`test/searchpalette.test.ts` because none of them shows up in a screenshot:

* **The rows never blank mid-word.** A request in flight touches nothing on
  screen; the list is replaced only by an answer. The obvious "clear, then fetch"
  spelling flashes empty for every keystroke, which on this corpus is 8–35 ms —
  long enough to read as *no results* and stop typing.
* **An answer is accepted only if it is still wanted.** Request identity is the
  request URL, compared against what the field and the chips ask for *at the
  moment the response arrives* — not a sequence number, which answers "is this
  newer?" when the question is "is this what we are waiting for?". A 3-character
  prefix answers in ~8 ms and a long two-word query in ~35, so answers really do
  arrive out of order; and a reader who deletes a character or toggles a chip
  back off has gone *back* to a state whose answer a newer response would
  silently overwrite (field reading `har` over rows reading `hard`, or a project
  filter applied with every chip reading `aria-pressed="false"`).
* **Snippets are text, never markup.** The `\u0002`/`\u0003` marks are split
  client-side into text nodes and `<mark>` elements. Transcript text is copied
  verbatim into the index and contains `<script>`, so nothing on this path may
  reach `innerHTML`.

A session with **`exists: false`** — in the text index, no rows in `messages` —
renders as a non-navigable row carrying a *no usage data* pill instead of a link
into a drill-down that would have nothing to show; clicking one says so in the
status line rather than doing nothing. The chips follow the query even while one
of them is narrowing (the pool is refreshed from an unfiltered request of its
own), the selected chip stays on the row when the new query's pool has never
heard of it, and an empty answer under a filter says *with the active filters*
and offers a **Clear filters** button — "no sessions match X" is a false
statement when a project chip is hiding forty of them.

The palette is the **top layer** of the page and its keys are bound on
`document` in the **capture** phase. Both are about the two dialogs it can open
over: an expanded panel (`z-index` 100) and the agent sheet (200/201, its Escape
and Tab on `document` in the *bubble* phase, registered first). Without capture,
one **Esc** closed the palette *and* the thing underneath it, and two focus traps
fought over **Tab**; the palette claims only the keys it handles, so ⌘K still
reaches the window binding that re-focuses the field. Only a **navigation**
closes the palette — background rerenders (the 60 s refresh, a window toggle)
leave it alone.

The three dialogs that stop the page scrolling behind them — the window picker,
this palette and the agent sheet — share **one depth counter** in
`src/webshared.ts`, because **only the first locker knows the page's own
`overflow`**. Each used to save and restore its own copy of it, so the palette
opened over the picker captured the picker's `"hidden"` and wrote it back on its
own close: picker → ⌘K → rotate → Esc left the page unscrollable with no dialog
on screen until a reload. The first `lockBodyScroll()` saves the outer value, the
last `unlockBodyScroll()` puts it back, and the ones in between only count.

### The refresh keeps the reader's place

The 60 s overview tick ends in `renderRoute`, which rebuilds every panel — so
until this, the minute took three things the reader had done and nothing had
recorded anywhere but the DOM. Measured at 393×852 over CDP, across one tick:
open limit cards `["5-hour session", "Weekly · all models"]` → `["Weekly · all
models"]`, the 5-hour row's `aria-expanded` `true` → `false`, and
`document.activeElement` from `.limits-toggle` to `<body>` (a keyboard reader's
next press does nothing, and the way back is ~28 tab stops from the top).

**All three are carried across the rebuild; none of them is guarded against.**
That is the design decision, and it was made twice. A guard — "skip the tick
while the reader is mid-interaction" — is what every existing entry in that
list is, and it is the wrong shape here: the drag and picker guards all clear
themselves in seconds, while an open form or a focused control can be held for
as long as the reader likes. The first round guarded on the calibration form and
a review measured the cost: **0 requests in 205 s**, with nothing on the page to
say the dashboard had stopped. A carry cannot starve.

- **Open cards.** `renderLimits` reads the open set off the `.limits-panel`
  currently on screen (`carriedOpenCards`) and re-applies it by card label; the
  weekly-open default is now only the first paint's. Both callers get it — the
  route render and the Codex switch, whose hand-rolled version this replaced.
  A panel with **no cards in it** (the no-snapshot sentence) is not a previous
  panel: treating its empty set as an answer left the whole strip collapsed on
  the first paint after a snapshot arrived.
- **Focus.** `captureFocus`/`restoreFocus` (in `webshared.ts`, because
  `chartwidth.ts` needs them too) key a focused element by tag + class + label +
  position. No one field is enough: the Codex switch **relabels itself** on the
  press that rebuilds it, and the window scale's eleven stops carry **no class**,
  so position alone drifts to a neighbouring control whenever anything earlier
  on the page gains a classless button. An unambiguous label wins; position is
  the fallback, and it is refused two ways — when the peer count changed, and
  when the captured node is still there and still focused (a repaint that took
  nothing gives nothing back). The peer scan is `*`-wide rather than by tag name, because
  a tag name is not always a valid selector — a prefixed one (`x:widget`) makes
  `querySelectorAll` throw *inside a repaint*. (The case worry that first
  justified this was measured and is unfounded: Chrome matches `foreignObject`
  either way.) ~0.5 ms over ~3,800 elements, and only when something is focused.
- **A half-typed calibration.** `calDraft` carries three things, because a
  rebuild takes whatever lives on the nodes: the **value**, the **error** (a
  rejected number handed back with its complaint deleted reads exactly like one
  not yet submitted), and whether a save is **in flight** (the disabled Save
  lived on the node, so a tick inside a slow POST handed back an enabled one —
  one reader intent, two calibration points in the production database). The
  marker, not the attribute, is what refuses the second submit — and a keystroke
  does not clear it, or one typed character mid-POST re-arms Enter and the two
  points land anyway. It is an **id** rather than a boolean because two POSTs
  can be open at once (Cancel clears the marker, so a reader who decides a slow
  save has hung and starts another has two): with a boolean the abandoned
  request's rejection answered for the live one — the new reading was written
  to the database, and the reader was told it had failed, with Save re-enabled
  for a third. `paintDraft` writes to whichever error span and Save
  button are *on the page*, since a rejection can land after the rebuild that
  detached the originals; and the failure path writes nothing at all if the
  reader has since dismissed the form or typed a newer reading, which otherwise
  resurrected a cancelled form or replaced a number nobody had retyped. Cleared by
  Cancel, Escape, a save that lands — and by **leaving the overview**, which the
  DOM-only form got for free and module state has to pay back: without it a
  thumb brushing the calibration opener on a phone arms a form that reopens on
  every later visit for the life of the tab.

**Three call sites, because three things replace a panel.** `renderRoute`
brackets `setWindowBar` + `app.replaceChildren`; the **Codex switch** brackets
its own in-place re-render (it is the control whose press *is* the rebuild, and
the relabel `codex on` → `codex off` is why the key cannot be the label alone);
and `replaceChartPanel` (`chartwidth.ts`) brackets its swap, because the first
observer callback after insertion is undebounced and fires *after* the route's
restore — traced at 1440×900, the by-model panel's Expand button was restored
and then thrown away there.

**The live panel is excluded at the source, not per caller.** Its rows carry
label-identical controls (`▸`, `❯_`, `▾ more`) in an order that changes on every
poll, so both branches of the key answer with a neighbour — and on that panel a
neighbour is a *different session*: Enter opens its subagent tree, or attaches
to its terminal. It happened four times across three review rounds, twice after
a fix that measured as complete. Two of those were the same defect through the
second door: `repaintLive` stopped calling the pair, and the 60 s route render
went on rebuilding the same panel by another path.

So the panel is marked `data-focus-owner` and `captureFocus` declines the whole
subtree — one condition, every caller, every timer. `swapLivePanel` keeps its
own carry, which keys on `data-session` and on the reaper chip's host and is the
only identity that survives the re-sort; the narration toggle, which
`swapLivePanel` does not carry, keeps the behaviour it has always had and loses
focus on the poll. (So does a twisty on the **minute**, for a reason worth
knowing: the 60 s route render does not go through `swapLivePanel` at all, so
its session-keyed carry covers the five 10 s polls in between and not the
rebuild at the end. That is `main`'s behaviour too, not something this branch
changed.) A control that opens the wrong session is worse than one that
loses focus. What that toggle needs is a row identity of the kind
`swapLivePanel` has, not a weaker general key.

Acceptance is a 70-second CDP run across a real tick: open cards,
`aria-expanded` and `activeElement` unchanged, the typed calibration still
there, requests still going out and the old nodes proven detached — a fix that
merely stopped refreshing has to fail it.

**Recent usage by project & model.** Directly under the usage-limits card, a
near-realtime panel shows *which project* is burning tokens/cost right now and
*on which model* — one stacked bar per project (bar length ∝ the project's total,
segments colored by model), sorted biggest-first, click-through to the project
detail. This is the project dimension the OpenTelemetry
metrics lack, so it complements rather than duplicates
[the live time-series view](./otel-grafana.md). A window toggle (**Since reset**
default / **1h** / **24h** / **7d**) and a Cost/Tokens toggle sit in the header
— at **≤ 560px** both are behind a chip that opens a picker instead, see
[Phone layout](#phone-layout-portrait--560px); a
shared color legend maps segments to models (how each color is picked: below).
**Since reset** spans usage since the last weekly limit reset — the same window as the *Weekly · all models* gauge (the
server resolves the reset instant from the rate-limit snapshot, falling back to a
trailing 7 days when none is available), so the panel lines up with what the gauge
is measuring. Under the **opencode** side of the provider switch it means a
different span — see [The provider switch](#the-provider-switch) below. The ephemeral session scratchpads (see the Projects tree) fold into a
single **scratchpad** bar here rather than scattering as many near-identical rows.
Freshness is bounded by ingest cadence: the dashboard's
`serve` job re-ingests **1 minute after each tick ends** (`--interval 1` in
`deploy/com.rune.agent-usage-serve.plist`), so local-host activity lags ~1 min
plus the tick's own duration (2.07 s on a quiet box);
remote-host (Mac Pro) rows arrive only via the ~10-min push/sync job, so remote
activity can lag up to ~10 min. The panel labels this honestly. Changing the
interval takes effect only after `make install` (re-renders the LaunchAgent), not
`make restart`. `install` reaches `install-serve`, and `deploy` runs the suite
and a smoke poll before doing the same — so both render the bind address, and on
**this deployment's** dashboard host both need
`SERVE_HOST=127.0.0.1,<your-tailscale-ip>` to keep the mac pro reaching it — set once
in a gitignored `local.mk` (`SERVE_HOST ?= …`), which the mini carries. On a host
that serves only itself the default is what you want; see the warning at the top
of the README before widening it.

**Project page.** Clicking a project opens two tabs, and which one you were on
is remembered: **Sessions** (default) and **Stats**. Sessions is a filter box
over day-grouped rows, one row per session: a
two-line title, a meta line (`11:10–14:33 · 23h ago · mini · 239.1M tokens` —
carrying the date on both ends when the session crossed midnight, so `22:05–12:58`
beside `62.9 h` isn't a riddle), then cost, duration and messages as a value plus
a bar. The two encodings answer two different questions on purpose. The **bar is
relative** — this session's share of the list, scaled to the 95th percentile and
pinned above it, because one resumed session spanning 213 h against a 23 h
runner-up would otherwise squash every other duration bar to a stub. Where p95
*collapses onto the bottom of the list* the bar falls back to the maximum
instead: a bot project whose sessions are 95% one-message pings has a p95 of 1,
and scaling to that painted all 200 bars full. The **colour and weight are
absolute** — ≥$50 / ≥4 h / ≥500 messages is the emphasis tier, ≥$10 / ≥90 min /
≥150 messages is normal ink, below that muted — so a 900-message session does not
stop looking big because a bigger one happens to be listed beside it.

Every number on the tab is scoped to what it actually describes, because the page
loads only the newest 200 sessions of a project that may have thousands: the tab
badge is the project's **real** session count, the toolbar says how much of it is
loaded, day headings say `matching` when a filter is narrowing them, and the
oldest heading is marked `(partial day)` when the list runs out mid-day rather
than reporting a truncated slice as that day's total. The filter is remembered
across tab flips but cleared when you open a different project. Each row's title
is upgraded in place from `/api/session-titles` a beat after first paint — once
per project, into height the row has already reserved, so the list doesn't reflow
under the cursor. Rows are focusable and open on Enter.

**Stats** is the front page's own window and Cost/Tokens selection, applied to
one project: the same `Since reset · 1h · 3h · 6h · 12h · 24h · 7d · 30d · 3m ·
6m · 1y` bar stays in the header — at **≤ 560px** it is the same chip and picker
the overview gets, minus the all-projects total, see
[Phone layout](#phone-layout-portrait--560px) — driving three panels that are all
about the same span — **Activity** (the window's cost and tokens, the models that ran, and
their split as one stacked bar), the front page's stacked **by model over time**
chart scoped to this project (server-chosen bucket size, stated under it), and a
**Model split** ranked by whichever metric is selected.

*The x-axis speaks one of two vocabularies*, on this chart and on the overview's
"Agents working at once" beside it — they share the bucket ladder, so they always
agree. On the **24h, 3d and 7d** windows (30- and 60-min buckets) it is a **day
grid**: a rule at each local midnight, the weekday over the columns it owns, and
an hour tick every six hours on a second line. Every one of those is chosen from
the column's **local calendar position**, not from a clock reading — the grid is
floored from the epoch, so outside an integer-offset zone no column ever starts
on a local `:00`, and a label sits on the first column to reach its boundary
(within one bucket of it). Every other window keeps the five `HH:MM` quartile
labels, including a 1h window that happens to straddle midnight: two weekday
names on a one-hour chart say less than the five timestamps they would replace.

*The line over the columns* — on **the overview's copy of this chart**, which is
the only place it draws; this project-scoped one never does (below) — is the
**cumulative share of the weekly budget**, restarting at each weekly reset, on a
fixed 0-100% right axis, with the **even-burn diagonal** it would follow if the
week were spent at a constant rate and the region above that diagonal shaded. On
a window shorter than a week it does not start at zero: it starts where the week
already stood when the window opened (`offset = gauge% − in-window spend ÷ budget
× 100`, clamped ≥ 0), so its right-hand end reads the **same integer the WEEKLY ·
ALL MODELS gauge shows** — *unless* in-window spend already exceeds the gauge,
where that clamp binds and the line reads high rather than dipping below the
axis. Both figures are measured over the week's **effective** start, which
`/api/limits` ships as `sevenDay.windowStartSec` precisely so the line cannot
re-derive a wider one (an out-of-band reset clamps the start forward without
moving `resetsAt`). After a confirmed Fable-only reset the line drops by the
Fable spend `sevenDay.fableDiscard` says the counter discarded, in the column
holding the Fable instant, so its end lands on the gauge. Before that column it
is spend ÷ the reduced budget, not the counter's reading at the time: it can
stand above or below it, and the hover readout prints values over 100. The full argument for the anchor — why it lands, why the
level is **never re-derived from spend** while the gauge is available, and what
the clamp costs — is written once, in `weekSegments`' docblock (`src/series.ts`);
everything else points there.

A ≤7d window that **straddles a reset** is split into segments; the line drops to
0 at the seam, and only the current week's segment is anchored. An older week's
`used %` was never recorded anywhere, so a segment the window opens *into* is
rebased to 0 and drawn de-emphasised with **no diagonal and no shading** — a
rebased curve cannot be judged against an absolute position in the week. One that
opens exactly *on* a week's start is not rebased and keeps both. Cost divides by
`costBudgetUSD` and Tokens by `tokenBudget`, never one by the other.

**Three states fall back to the old `$/h` (or `tok/h`) burn line** and its weekly
pace reference, all of them ordinary: a window **wider than a week** (the line
would be four sawteeth with one anchor), a week whose `usedPercentage` is still
0 (`estimateLimit` returns no budget to divide by), and **this project-scoped
copy of the chart**, which is passed no limits at all — an account-wide gauge
says nothing about one project's series, and anchoring one project's columns to
it would have the line claim that project alone had consumed the whole week.

*Four window stats sit in the panel head*, right-aligned beside the title —
`$3.68/h now · 99.99% cache · 1% output · 3.0 msgs/min`, each with its own tooltip.
They were a four-tile row under the chart until it cost more height than it was
worth (83 px of tiles plus their margin, against a 220 px chart), so the panel's
content went 454 px → 378 px when they moved up. The strip shrinks rather than
wraps, so its **last** stat is the one that gets ellipsised between ~1101 and
~1300 px — which is why the now-rate leads and `msgs/min` trails: a clipped
`3.1 msgs/mi…` is visibly unfinished, where a clipped `$12.8…` reads as a
complete dollar figure. All four average over the **settled** columns only —
never the still-filling tail, never a partial oldest bucket. The **now-rate** is
the spend over a fixed trailing
**3 hours**, not over the last settled bucket: since the ≤7d rung became hourly
that bucket is one hour of wall clock, and replaying every hour of a real week
the two forms disagree by ≥3x on 24 of the 126 hours that were burning at all —
**≥ $1/h over the trailing three**, the threshold the comparison was measured at
— worst case $0.00/h against $37.96/h. A bucket wider than three hours — the 30d
and longer windows — keeps the last settled bucket, since there is nothing
narrower to average.

*Hovering the plot* moves a crosshair to the column under the pointer and writes
that column into **one reserved line above the chart**: bucket time, its cost,
its share, the running total, the level the cumulative line is at there, and the
per-model split. The share is *of the week* only where that column's own week
has an absolute level — the anchored current week — and *of the window*
otherwise, including the rebased older segment a 7-day window straddling a reset
shows on its left; it and the `week at N%` clause appear and disappear together.
Both denominators are the **settled** ones the four header stats use, so a
column's share does not shrink as the still-filling tail lands and the running
total never counts a dropped partial oldest bucket. Hovering *that* bucket —
drawn and hoverable, but counted in no stat — gets its own value and no derived
figures at all: `$100.00 · partial oldest bucket`, rather than a share of a
denominator it is not in. The line is reserved and single-line on purpose — the
chart must not reflow under the pointer. The per-column `<title>` tooltips
survive for the wide-bucket windows, but at 169 hourly columns a ~4 px hover
target is not a control anyone can use, which is what the readout is for.

*The pale vertical bands are the hours you rarely work* — the same top-level
`quietHours` ranges the limit cards' burn-up charts shade (falling back to
`projection.dark`, their identical in-projection copy, on a payload from an older
server), so a flat stretch of columns reads as a night rather than as a stall.
Reading the top-level field is what keeps the bands drawn through the first two
days of a quiet week, when the projection itself is withheld — see
[rate-limits.md](./rate-limits.md#the-first-day-why-a-young-weekly-curve-waits-for-10-). Those ranges only ever span
the **current weekly limit window** (that is the window the burn-up chart draws),
while this grid is a trailing window ending now, so the pattern — 168 hour-of-week
flags, and periodic by construction — is **tiled by whole weeks** to cover the
whole visible grid before being clipped to it. Without the tiling the older third
of a 7-day chart went unshaded while identical later nights were banded. The one
known imprecision: an exact 168 h shift drifts by an hour across a DST boundary
inside the grid. On at the hourly rung and below, off at the 30d window's daily
buckets and above, where a night is a fraction of one column. The project page's
Stats tab has **no** bands at all — it is passed no limits (`lim: null`), so
there is no payload to read them from. Two different marks, two different
words, and they never trade: columns are **shaded** because nobody was working,
and **faded** because their rows have not all landed yet.

A window picked here is
the window on the front page and vice versa (one `overviewWindow` key), but a
click here only refetches this project — the overview's four all-projects panels
are not on screen, and the Sessions tab keeps its filter text and scroll position
through it. The all-time daily cost and token charts are **gone**: under a
6-hour window a bar per day of the project's whole history answered a question
the control above it wasn't asking. That also retires the page's
`/api/usage?project=` fetch, which had no other client. The model split now
comes from the same window-scoped `/api/recent` response as the panels above it
rather than from `/api/models` — `store.modelSplit()` has no time bound at all,
so that route could not honour a window. Two of its columns don't survive the
move: `messages` (which nothing rendered) and `priced` (inferred here — tokens
in the window with no cost at all means no pricing entry, still flagged
`(unpriced)`).

**Model colors** (this legend, the waterfall and every model swatch). A model's
*family* fixes the hue (opus blue, sonnet green, haiku purple, fable orange,
mythos pink) and its *version* fixes the lightness, so the newest version of a
family keeps that family's color and superseded ones step darker (`opus-4-6` is
a darker blue than `opus-5`). A date suffix or a context-variant bracket never changes the color —
`claude-opus-5[1m]` and `claude-opus-5` are the same blue. A version the table
doesn't know yet renders as a washed-out member of its family rather than
borrowing a neighbour's shade: **a washed-out swatch means that version is
missing from its family's ladder in `src/format.ts` — add it there** (newest
first). All un-laddered versions of one family share that single washout shade,
so until they are added two unknown versions of a family look identical.


## The provider switch

A segmented control in the header — **Claude Code | Claude work | opencode**, each
drawn only where the database holds its rows — sitting after
the Cost/Tokens toggle at desktop widths, and inside the window picker's sheet on
a phone (the header's second line has ~34px of slack at 360px; see [Phone
layout](#phone-layout-portrait--560px)). It is an **overview** control: no other
route draws it.

**It re-points the data. It is not a filter and it does not restyle anything.**
The panel set and the layout do not move, the stylesheet gained one widened
selector and one wrap rule for it (it reuses `.seg`), and no panel is added or removed on either side except the
one named below. What changes is which rows every panel counts: the client
appends `?provider=` to eleven endpoints (see [the JSON API](./api.md)) and
re-fetches the whole overview batch, not just the four windowed panels — the
header totals, the project list, the model split and the agent/tag rollups all
move together or the page would show two corpora side by side.

**It costs the header bar a row between 561px and 900px.** The bar is the
"Activity window" label, the eleven-stop scale, Cost/Tokens, the switch and the
window total, and the switch is 144px of that: measured on the running page it
takes the bar's narrowest width from 816px to 877px, which with the header's own
padding is 901px of content in a viewport that may be 800. So `.window-bar`
wraps at `max-width: 900px` — bounded at the top because above the band the
scale tightens instead, and wrapping there would cost 13px of header height
(measured at 1000px: 59px wrapped against 46px shrunk) to fix an overflow that is
not there. With all three views drawn the page needs 962px, so that case wraps
up to 990px instead. At and below 560px the bar is a chip and a sheet and none of this
applies; the phone header is unchanged at 90px.

**It is only offered where there is a second corpus.** `/api/summary` reports
`providersPresent` — which providers this database actually holds rows for,
minus any `hiddenProviders` hides, a fact about the machine rather than about
the request — and the switch is drawn
only when it names something other than `claude`, in the header bar and in the
phone sheet alike. On a host that holds only Claude rows the control was one click to an all-zero
dashboard that survived a reload with nothing on the page saying why. (The
dashboard host used to be such a host permanently — opencode was macpro-local
by ruling. RULING RETRACTED (PR: session provenance, 2026-09-15): a `.backup`
snapshot of the opencode database IS now pushed to the dashboard host by
`deploy/com.rune.agent-usage-push-opencode.plist`, and `config.opencodeDb`'s
object form `{ path, host }` is what files its rows under the machine that RAN
opencode rather than the one ingesting them. So the switch is drawn there
once that key is set.)
A stored `overviewProvider` naming a corpus this
machine does not hold falls back to `claude` and reloads, once, when the batch
that can refute it lands — which is the only moment it can be refuted, since the
batch is issued under that preference. **The project page asks the same question
before it fetches anything**, and pays one `/api/summary` for it: it loads no
summary of its own, and a deep link or a reload on `#/project/…` under a stale
preference is exactly where an all-zero page has no control on it to undo the
preference. That request is skipped entirely while the preference is `claude`.
A client that finds no `providersPresent`
at all (a cached `app.js` against an older server) assumes both are available:
hiding the control on a host that does have two corpora is the worse failure.

**Claude work is the second Claude subscription**, the rows of an
[`accountRoots`](./cross-machine.md#config) tree. Unlike opencode it has a Claude
quota, so the Usage limits panel (headed `Usage limits · Claude work`) draws real
5-hour and weekly cards, with that subscription's own percentages, reset
instants, spend and pace, and "Since reset" starts at its own weekly reset.
Four things belong to the personal subscription and are left out: the Fable
budget and its calibration (the slot shows measured spend with no gauge), the
"Mark reset" control, the Codex cards, and Live sessions, whose rows carry no
account yet. Plans, the pipeline ledger, a session's drill-down and search
always count both subscriptions, whichever view is on.

When that happens to a view already on screen, the page is replaced at once by a
line naming the view that went away, until the personal batch lands. If that
batch fails it is tried once more and then reported as an error, and the next
60 s refresh recovers.

**A host can hide a corpus it holds.** `config.hiddenProviders` (for example
`["opencode"]`; see [cross-machine config](./cross-machine.md#config)) drops
those providers from `providersPresent`, so the switch does not offer them (and is
not drawn when only `claude` is left), and a stored
`opencode` preference falls back to `claude` exactly as on a host without the
rows. Only the offer moves: ingest keeps writing the rows, the opencode
drill-down still opens, and a direct `?provider=opencode` request still answers
the opencode corpus.

**The state is a sticky preference, not a URL.** `overviewProvider` in
`localStorage`, read and written through `src/pref.ts` exactly as
`overviewWindow` and `overviewMetric` are. It is the same kind of choice as
those two — how you read this dashboard, not what a link is about — and every
route on this page is `#/project/…`-shaped, so a provider in the hash would make
two spellings of every one of them. An unknown stored value falls back to
`claude` rather than putting the page into a state that 400s every request.

**Three surfaces read differently under opencode, and only three:**

- **Live sessions is suppressed** — absent, not empty. The heartbeat registry and
  hook capture behind `/api/live` are Claude Code's own instrumentation and
  record no provider, so left in place the panel would show *Claude* sessions
  live on a page whose every other number is about a different corpus. The
  layout already knows this shape: it is what the overview looks like on a
  machine where every session has gone stale.
- **The Claude quota surfaces read `n/a`**, keeping their slots and their names:
  the Usage limits cards, and the **Fable weekly calibration history** below
  them, whose body empties while the panel stays in the panel set (under Claude
  work too). See [rate
  limits](./rate-limits.md#the-provider-switch-and-the-limits-route).
  Where the config names `opencodeMonthlyBudgetUSD`, the **`Fable 5 weekly`**
  slot is the exception: it holds a `Copilot · monthly` gauge of list-price
  spend since the 1st against that allowance ([the Copilot monthly
  card](./rate-limits.md#the-copilot-monthly-card)). Fable's is the slot that
  gives way because it is an *estimated* gauge of one Claude model's separate
  cap; the two real quota windows stay, and reporting them as absent is a fact
  worth drawing. The panel set does not change either way — the opencode panel
  is three cards with or without a budget, as the Claude panel is three (four
  or five with Codex, one per Codex window).
  The same rule reaches the **by model over time** chart, which is fed by that
  payload too: under opencode it draws neither the cumulative "share of the
  weekly budget" overlay with its dotted even-burn companion (≤7-day spans) nor
  the "weekly pace $X/h" reference line (wider ones), and its hover readout
  quotes no share of a week. The night shading is NOT part of that: `quietHours`
  is four weeks of when this machine is idle rather than a quota, so it reads the
  same whichever corpus the columns count.
- **Search stays Claude-blind.** `message_text` has **no provider column** and
  `src/search.ts` has no predicate to add one to, so the palette returns Claude
  sessions whichever way the switch is set. Deliberate and out of scope here:
  giving that table a provider means an FTS migration and a second writer, not a
  query change.

**"Since reset" spans month-to-date under opencode.** The button keeps one label
under both providers — three phone-width measurements in `src/styles.ts` are
taken against that exact string — so the reset it means is named in words where
there is room: the by-model chart's caption reads *"Since the 1st of the month,
local — this subscription's reset"* against Claude's *"Since the weekly limit
reset the status line reports"*, and the panel headings say *"Since the monthly
reset"* against *"Since the weekly reset"*. The span itself is local midnight on
the 1st (`monthStartInstant`), computed from the calendar and reading no
rate-limit snapshot.

**Project pages follow the preference, but do not carry the control.** The switch
renders only in the overview's header bar, and clicking through to a project does
not offer it — but the project page's own fetches (`/api/recent`,
`/api/recent-series`, `/api/sessions`, `/api/session-titles`, the `/api/projects`
cold-entry fallback) all send the active provider. The title upgrade is on that
list for a reason of its own: it upgrades the rows `/api/sessions` just listed
and picks its top-N with the same call, so the two have to agree about the
provider or the titles land on sessions the list never showed. Its client-side
memo — the one that fires it at most once per project — is keyed by the provider
as well, or a flip and a return to the same project would skip the fetch for the
life of the tab. Two reasons, and the second is a bug the
alternative would have introduced: the two pages share `overviewWindow`'s header
bar, so a Claude-scoped project page under a header reading "Since reset" over a
month-to-date span would be two pages disagreeing about what is on screen; and
`renderDetail` reads its session counts out of the `projects` list the *overview*
loaded, which a Claude-only refetch would clobber. The drill-down's Claude-only
surfaces (transcripts, prompts, tools, agent steps) are unchanged and simply have
nothing to show for an opencode session, exactly as the session-route rule
already ruled.

**`/api/sessions` is the one route whose no-param default is not `claude`.** It
stays provider-blind when nobody asks, because it is where every drill-down is
reached from; the client always asks. That is what fixes the ranked list which
used to put another provider's notional dollars at the top of a page pointed at
this one.

## Draggable column split (`src/split.ts`)

The overview's top row — LIVE beside **By model over time** — has a divider you can
drag: **drag** to change the ratio, **double-click** to go back to 50/50, or focus it
and use **← / →** (2% a press). The fraction is stored in `localStorage` under
`splitRowTop` through `pref.ts`, so it survives a reload and a restart.

- **Stops at 25/75.** Both panels stay usable at either end, and a value stored
  under wider stops is re-clamped when it is read, not just when it is written.
- **The row keeps its `1fr 1fr` rule.** The ratio is applied as two custom
  properties (`--split-a` / `--split-b`) read only by a rule inside the
  `min-width: 1101px` query, so the stacked phone layout ignores it entirely —
  an inline `grid-template-columns` would have beaten that media query.
- **The divider IS the gap:** it is a real 16px grid column and the row's `gap`
  goes to 0, so the 16px rhythm is unchanged either way. That also keeps the
  chart's pre-insertion width estimate exact — see `gaps` in `chartWidth`.
- **One panel, no divider.** When nothing is beating there is no live panel, the
  row collapses to a single column, and `repaintLive` attaches/detaches the
  divider as the panel comes and goes.
- Expect the shrinking side's chart to hit `CHART_MIN_WIDTH` (720) and scale down
  rather than relayout — the same thing a narrow window has always done. At the
  0.75 stop on a 1600px window the chart is drawn at 720 and scaled to ~0.49, so
  its axis labels land around 6px. No stop avoids that (720 + 720 needs a
  ~1550px page before the split even starts); double-click is what makes a stop
  you dragged to and did not like recoverable.
- The 60s overview refresh is **skipped while a divider is being dragged**: it
  ends in a `renderRoute` that would replace the element holding pointer capture,
  which snaps the row back mid-drag and loses the gesture (`isSplitDragging`).

The pref key is passed in, so the other 50/50 row (`.row2`, Recent usage beside
Delegation) can adopt the divider without inheriting this one's ratio — but it
needs a **CSS rule too**: the three-column template is `.row-top.is-split`, and a
handle in a row with no matching rule wraps onto an implicit second grid row.

`test/split.test.ts` covers the clamp, a junk or hostile stored value, idempotent
attach and complete detach — the parts that are invisible on screen. The drag
itself is checked by driving headless Chrome over CDP; see the PR for what was
measured.


## The top row has a draggable height, and the chart fills it (`src/rowheight.ts`)

On the desktop layout `.row-top` is **460px tall by default** — a `min-height`
on the row and a `max-height` on the live panel, both reading
`var(--row-top-h, 460px)` inside the `min-width: 1101px` query. The pair is what
makes 460 a number the chart can be sized against: the floor stops the row
shrinking below it, the cap stops LIVE stretching it above. It is a floor rather
than a fixed height on purpose — at a narrow split the text around the chart
takes 244–331px and the chart cannot go below its own 220 floor, so a panel
needing 464–551px would have hung out of a fixed 460px row and over the limits
block. As a minimum, the row grows those few px instead.

LIVE scrolls inside its share; **By model over time** *fills* its share — the
chart takes the row height less the panel's chrome, **306px** at the default row
against the 220px it used to be fixed at.

**The row's bottom edge is a divider you can drag** — the horizontal twin of the
column split, and the same shape: **drag** to resize, **double-click** back to
460, or focus it and use **↑ / ↓** (20px a press). Stored in `localStorage` under
`rowTopHeight` through `pref.ts`.

- **Stops at 380 / 900px.** The floor is not a taste figure:
  `CHART_FILL_MIN_HEIGHT` (220) plus `SERIES_PANEL_CHROME_HEIGHT` (154) is 374,
  and under that the by-model panel cannot hold its own contents — the chart has
  nothing left to give back, so the overflow spills past the panel's border. The
  ceiling is about the rest of the page: this row decides where the limits block
  starts.
- **Both panels grow.** Dragging down buys LIVE more sessions before it scrolls
  *and* a taller chart, up to `CHART_FILL_MAX_HEIGHT` (640, reached at a 794px
  row); past that the drag is buying LIVE alone.
- **The divider sits AFTER the row, not in it.** Inside a two-column grid it
  would be a third item — an implicit second grid row, 16px of handle under LIVE
  and nothing under the chart. It replaces the row's 16px bottom margin
  (`.row-top.is-row-sized { margin-bottom: 0 }`), so the page's rhythm is the
  same either way.
- **`fillTo` is a function, not a number, and it reads the LAID-OUT height.** The
  observer asks at every measurement: baked in at build time, the first rebuild
  after a drag would put the chart back at the row's old height. It calls
  `rowHeightNow` (the inline custom property, written on every pointermove) and
  not `readRowHeight` (`localStorage`, written once at `pointerup`) — asked the
  stored value mid-drag, the observer was told nothing had changed and
  *cancelled* the relayout it had queued, and a 900→380 drag ended with a 640px
  chart in a 380px row.
- **The drag tells the chart; no observer can.** `applyRowHeight` calls
  `refitFillingCharts`, and this is the one mechanism here that took three tries.
  The panel is fitted so its chrome plus its chart come to exactly the row's
  height, and the row is a `min-height` whose tallest child is that panel — so a
  drag to a SHORTER row moves no box at all, and a `ResizeObserver` on the panel,
  on the row, or on both, never fires. Measured: every shrinking drag was a no-op
  on screen until the next 60s refresh rebuilt the page and it jumped by the
  whole accumulated delta. The trigger for a fill is not "a box moved" but "the
  target moved", and only the drag knows that. Each panel still debounces, so a
  gesture is one rebuild.
- **`CHART_HEIGHT_EPSILON` is 2, not 8**, and tighter than the width's for a
  reason that only exists on this axis: the row cannot move unless the chart
  follows, so a drag the chart declines is a drag that does nothing at all. At 8,
  nudging the divider 5px moved the stored height and the ARIA value and left the
  row where it was.
- The 60s refresh is **skipped while either divider is being dragged**
  (`isRowResizing`, beside `isSplitDragging`): it ends in a `renderRoute` that
  would replace the element holding pointer capture.
- Nothing of this below 1101px — the handle is `display: none`, no rule reads
  `--row-top-h`, and the row's own margin comes back.

- **The estimate comes first, the measurement corrects it.** `seriesChartHeight`
  subtracts `SERIES_PANEL_CHROME_HEIGHT` (154: border, padding, head, legend,
  reserved readout, caption and their margins, measured over CDP) from the row
  height, before the panel exists to be measured. After insertion
  `chartFillHeight` measures the real chrome and redraws once if the text wrapped
  differently — at 1280px the caption takes a third line and the chart comes back
  at ~290 instead of 306. Same estimate-then-correct contract as `chartWidth`,
  and the same idempotence argument: the chrome does not depend on the chart, so
  the second measurement returns the height already drawn and the observer stops.
- **The viewBox is divided by the scale the browser renders at.** A chart is laid
  out at `chartWidth()`, which floors at `CHART_MIN_WIDTH` (720), so in a
  narrower column the SVG is a 720-unit viewBox held to `max-width: 100%` and
  `height: auto` shrinks its *height* by the same factor. Without the division,
  asking for the 306 that fits gives the reader 278px of chart at 1440 and 206 at
  1101 — 28px and 100px of the fill unspent, on the widths most likely to be
  used. `chartFillHeight` reads the factor off the page (`rendered / drawnAt`),
  which is width-only and so survives the rebuild.
- **`CHART_FILL_MAX_HEIGHT` (640) is in RENDERED pixels**, applied before that
  division; `clampChartHeight`'s own ceiling is four times it, the viewBox needed
  to render 640 at the smallest scale the layout can produce (~0.25). Applied to
  the viewBox instead, the cap bit at `640 × scale` on screen: measured, a 1101px
  window with the split at its clamp drew a 200px chart and left 48.8px of the
  panel empty at the *default* row height.
- **Two models of "available height" were wrong before this one.**
  `clientHeight - scrollHeight` is never positive (the spec floors `scrollHeight`
  at `clientHeight`), and `offsetHeight - chartHeight` reads the grid's *stretch*
  as chrome exactly when the panel has room to grow. What works is summing the
  other children's boxes and margins — see `panelChromeHeight`.
- **The chart is `display: block`.** An inline SVG sits on a text baseline, which
  put ~5px of nothing under the plot and 5px the child-sum arithmetic could not
  see; the panel's measured box is now what its children add up to, to within the
  pixel `clampChartHeight`'s floor gives up (it floors rather than rounds, so a
  fitted panel can never come out taller than the row).
- **Only where something is holding the panel open.** Below 1100px the row is a
  stack of two content-sized panels and the chart keeps its natural 220px; the
  project page's Stats tab is the same. Expanded (`.panel-expanded`, `position:
  fixed; inset: 16px`) fills to the viewport, where `CHART_FILL_MAX_HEIGHT` (640)
  is what decides — **and on a display taller than ~830px it leaves the rest of
  the expanded panel blank** (92px at 1440×900, 632px at 2560×1440). That is the
  ceiling doing what it says rather than a defect, and it is still strictly
  better than the 220-in-a-968px-box it replaced; raising it is a separate
  question about how tall a bar chart stays readable. That question is asked of
  `matchMedia`, the way
  `phoneViewport` asks it, and not of `clientWidth`: media queries measure the
  viewport *with* a classic scrollbar and `clientWidth` measures it without, and
  every width in the ~15px between them (1101–1115) laid out in two columns while
  the JS called it stacked — the chart left at 220 in a 460px row, on every
  machine that shows classic scrollbars.
- **What the floor cost:** a quiet afternoon's row used to be 420px and is now
  460 unless dragged. The chart spends the 40. The row had already reached 460
  whenever LIVE had anything to say, since that was the live panel's own cap.

`test/chartheight.test.ts` covers the fill arithmetic and the settling;
`test/rowheight.test.ts` covers the clamp, a junk or hostile stored height,
idempotent attach, `rowHeightNow` vs the stored value, and — with a stubbed
`ResizeObserver` so the registration path is reachable at all — that applying a
height re-fits the chart. That last one is the test the blocker above went
through a full review without, so it is the one to keep honest.
Both files' numbers came from CDP measurements of the running dashboard, and only
loading the page checks those; the drag gesture itself is likewise driven in
headless Chrome, see the PR.

**The acceptance to run after touching any of this** is dead space, not panel
height: sum the panel's non-chart children, subtract them and the chart's
*rendered* height from the panel's box, and the remainder should be under a
pixel. A harness that compares the panel to the row instead reports a perfect fit
while the chart renders 100px short — that is how the downscale above survived
the first round of measurement.


## Phone layout (portrait, ≤ 560px)

The dashboard is built for a laptop and has one phone-shaped reader: an iPhone in
portrait, 393 CSS px. Measured there in headless Chrome before any of this:

| | `/` at 393px, before |
|---|---|
| document width | **748px** in a 393px viewport — the page scrolled sideways |
| `.live-rail` | **329px**, in a row whose content box is **311px** |
| `.live-main` (twisty, dot, project, title, model, age) | **width 0** |
| `.live-marks` (what the session is doing) | **width 0** |

Read that `311px` as **a row's content box**, measured inside the row's own
padding — it is not the same box as the `343px` and `369px` further down, which
are `.live-row`'s **text column** (its `clientWidth`, the width every line of a
block is drawn in). The chain at 393px today, measured: `.live-row` **369** →
`.live-parent`'s content **357** → a subagent row's content **337**.

That is the whole bug: the rail's four fixed tracks (`12ch 11ch 13ch 8ch`) were
wider than a phone, so flexbox paid them first and crushed both other cells to
nothing. A live row rendered as four money columns and no session identity. The
sideways scroll was the same arithmetic elsewhere — `.tabs`
(`width: fit-content`, 423px), the activity-window scale (723px, **pre-campaign**
— that control is a chip and a picker at this width now, and the scale itself
measured 475px in a 367px box by the time PR 5 replaced it), the four header
totals.

The fix is one `@media (max-width: 560px)` block at the end of the sheet in
`src/styles.ts`. On a phone the live row stops being one flex line and becomes
three: **identity and money** (dot, project, age, `% ctx`, cost) / **title** /
**what it is doing**. The rail stays a grid — the money still reads straight down
the panel on the subagent rows, which is the whole point of it — but its track
becomes a fraction of the phone's width instead of a character count.

**The money was a fourth line until the phone campaign's PR 3**, and it was the
cheapest ~21.5px on the panel: a full-width right-aligned strip carrying one
number, on every row. `.live-rail` is now the second item on line 1 (`order: 2`, `flex:
0 0 auto`, `width: auto`) and the cost lands one gap right of the `% ctx` the age
already carries — `idle 28m · 67% ctx  $81.98`. **Two declarations move it**,
both on `.live-rail`: the `order`, which has to sit **below `.live-marks`'s 3**
(`liveRow` appends that cell unconditionally, so at `order: 4` an empty marks
cell still stood between main and the money), and the `flex`/`width` pair that
sizes the grid to the figure. A third change was needed and left nothing behind:
`.live-main`'s phone override had to stop being `flex: 1 1 100%`, because a
wrapping flex container breaks lines by *hypothetical* size and at `100%` main
claims the line whatever the rail's order is — what stands in its place is the
**desktop rule's own `1 1 0%`, restated**, so deleting that fragment would change
nothing. Measured over the harness's six-row corpus at 393px: 1351px of row →
1222px, i.e. 129px off six rows (~21.5px a row), no new defects. The price is on
the title: main grows into 293–310px instead of the full 357px, and 2 of the 6
corpus titles that fitted before now ellipsise (4 of 6 with a four-digit cost).
**Subagent rails keep their own full-width line** (`.live-krow .live-rail`), so
the alignment invariant — a child's cost in the same track as its parent's —
still has a column to be read down.

Since live-row v3 PR 4 there is a **fourth** line under most rows: the
**sentence** (`.live-say` — what that session, loop or subagent last said), which
is a line of its own at *every* width rather than something this block creates
(the one exception is the attention-message trade below, which is this block's).
All the phone query does to it is re-cut the indents to the **36px** column
everything else here uses (it was 20px until PR 4 widened the twisty; see below).
It stays **clamped to the reader's chosen depth** — the same `liveSayLines`
preference the panel uses at every width (default 8 rendered lines), with no
phone-specific override, since a width that silently used a different depth would
make the head's own label wrong on the device it matters most on. It was a
two-line clamp against a 240-char cap until live-uniform PR 4 raised the cap to
1000 and made the depth a preference. It is still turned off wholesale by the
panel head's **narration** toggle for a reader who wants one line per row.

**Where an attention message is drawn it takes that line and the sentence gives
way** — a trade, not a saving. What a stopped session needs from a phone is the
thing it is asking you to approve, not what it was thinking one tool call
earlier, and the two were costing three lines between them. The rule is
`.live-row:has(.live-attn-msg) .live-kid:has(> .live-krow.main) >
.live-say { display: none }`: `:has` because the message is on the parent line
and the sentence is two levels down a sibling subtree, and scoped to the
`main loop` row's kid because a blocked session's **subagents** are different
actors whose sentences its prompt says nothing about. **The gate is the message
cell, not the red dot** — `attentionMessage` is a designed nullable, so a
dot-gated rule hid the sentence on blocked rows with nothing to replace it (see
*The sentence line* in [live-sessions.md](./live-sessions.md)). Measured: the
corpus's blocked row 194px → 172px with the money moved → **138px** with the
sentence given up, and 154.8px on the same row with the message nulled, where
the sentence correctly stays.

**And an empty `.live-marks` is not a line.** `liveRow` appends that cell
unconditionally; with nothing in it the box is 0px tall but still a full-width
flex line charged the row's 2px `row-gap`. `.live-marks:empty { display: none }`
— the same move `.live-main .live-title:empty` already makes one rule up — takes
**8px** off the corpus, which has nothing to qualify on 4 of its 6 rows. The
panel's six rows: 1351px → 1222px with the money moved → 1188px with the
sentence traded → **1180px**.

### A fan-out defaults CLOSED here (phone campaign PR 4)

Every other rule in this section is CSS. This one cannot be: hiding the agent
rows with `display: none` would leave the twisty saying "open" and the reader
with no gesture that changes anything. So `renderLivePanel(l, lim, narrow)`
takes the width as a **parameter**, `webclient.ts` reads `PHONE_MEDIA`
(`webshared.ts` — the sheet's own query as a string, pinned against the
stylesheet by `test/stylesheet.test.ts`) at both of its call sites (the route
render and `repaintLive`, which is the 10s poll — one of the two alone would let
every fan-out spring open by itself ten seconds later), and `liveRow` threads it
into `liveTreeDefaultOpen`. The **click handler** reads the width again at the
tap, so a rotation between a render and a tap cannot write a pin; and `mount()`
repaints the panel on a `PHONE_MEDIA` change, so a rotation does not leave a
desktop-shaped panel on a phone until the next successful poll. See
[live-sessions.md](./live-sessions.md) for the mechanism, the two halves of the
default, the keyboard route, and what a phone tap pins.

**What a folded block puts on screen is the chip** —
`●●○ 3 agents · 2 running · $16.81`, on the parent line: one pip per agent
(accent for running, `--muted` for returned, and none at all above the 6-row
cap), the words, and the hidden rows' own costs summed in whole cents. That chip
is **not** a phone feature. It is drawn on any collapsed block at any width —
which on a desktop is the ordinary sight for a fan-out that has entirely
returned, since that is the desktop default. What PR 4 changed is how *often* a
phone sees it, which is the reason it now says three things instead of one.

Measured at 393×852 over the harness's six-row corpus, against the same corpus
before this PR:

| | before | after |
|---|---|---|
| panel, six rows summed | 1180px | **817px** |
| tallest row (the open 3-agent fan-out) | 362px | **161px** |
| rows fully visible, unscrolled | 2 | 2 |
| rows in one 752px screen, scrolled | 3 | **5** |
| defects, all five arms | 3/1/1/0/0 | 3/1/1/0/0 |

**"Rows at rest" did not move, and it is not the rows' fault.** Three rows need
454px below the chrome and the panel starts at **y=315** on this corpus, which
leaves 437px — short by 17. The row heights above are already under what fits;
what is over is the chrome, of which the page `<header>` alone is **212px**.
That is *The header is a chip and two lines* below, which spent it and turned
"2 at rest" into **3**.

**The twisty widens to 28px** at this width, with an **asymmetric** vertical
padding/margin pair — 8px up (the row's own padding band at this width) and 1px
down (the `row-gap` before the wrapped title's line): measured tap box
**28 × 30px**, against 12 × 31 before. Symmetric 8px claimed 37px and 9px of it
navigated instead of toggling, because `.live-main` wraps here and the
overhanging box fell into the title's line — swept with `elementFromPoint`, dy
0–28 toggled and dy 29–41 navigated. It is the only way to reach a session's
subagents here now, and a 12px column on a device with no pointer is not one —
which is also why it is a `role="button"` with `tabindex`, `aria-expanded` and
an Enter/Space handler rather than a bare span — plus a `:focus-visible` ring, a
repeat guard on a held Space, and focus that is carried across the panel's own
repaints. See `docs/live-sessions.md` for the three measurements behind those.
The 44px guideline is met on neither axis and cannot be on the horizontal —
44px is 11% of a 393px screen spent before the state dot on every row. Every
indent in this block is re-derived from the new column and moves 20 → **36px**
(`.live-marks`, `.live-main .live-title`, `.live-kid`), which costs a subagent
row's content box 337 → **321px** and adds no new wrap to the corpus.

**And the tree rail goes**: `.live-kid::before` / `::after` (the vertical at
`left: 13px` and its elbow) are `content: none` here. They drew containment
across ~30px of a 393px screen for a relation the panel already states twice —
the one indent step this block keeps, and the child row's own dot and type
colour. The rules are untouched above 560px.

**The rail is one track now** (live-row v3, see *The money rail* in
[live-sessions.md](./live-sessions.md)): 83.1px, which a phone could afford. That
does **not** retire this block, and the arithmetic says why — `.live-main`'s own
floor is **402.2px** (twisty 12 + dot 8 + a 12ch title 90.7 + the model pill at
its 20ch ceiling 124.6 + `working 46m` 68.3 + `100% ctx` 50.6 + six 8px gaps)
against a **357px** row at 393px of screen — full-bleed (below) widened it from
331, and the floor still overruns it by 45px. (Since PR 4 widened the twisty the
phone's own floor is **418.2px**, 61px of overrun — the conclusion, harder.) The
identity cell still does not fit
on one line, so the stacking is still what makes the panel readable there. What the
cut changed here is only the phone rail's own track list, which shrank with the
desktop's: `test/stylesheet.test.ts` now asserts the two declare the **same
number of tracks**, whatever that number is, rather than pinning either to four.

Two decisions worth knowing:

- **The project name stops shrinking and the title gets its own line.** On the
  desktop sheet `.live-proj` deliberately has no floor, because there the *title*
  is the scarce one. On a phone that inverts: rows rendered as `claud…` and
  `claude-…`, two sessions indistinguishable on the one panel whose job is to
  tell them apart.
- **The attention message wraps instead of ellipsising** — still the only string
  on this panel allowed to run long, sentence line included. It is the hook's own words about what a session is
  blocked on, and clipped to `Claude needs your permission…` it costs the trip to
  the laptop the phone was meant to save.

**Landscape (852px) and every desktop width are untouched** — by this whole
block, the full-bleed rules of the next subsection included — and that is
verified rather than asserted: when this block landed, a live row at 852px and
1440px measured cells `178/235/329` and `594/408/329` with `flex-wrap: nowrap`
and the rail's four fixed tracks — the same as the sheet without this block. At
393px the same row measured `331/331/331`, `wrap`, and four fractional tracks.

Those `329`s are **history now**: live-row v3 cut the rail to one 12ch track, so
the third number is `83` at every desktop width and the 246px it freed went to
`.live-main`. The property the measurement was making — *this block changes
nothing above 560px* — is unchanged, and the current numbers for it are whatever
`scripts/measure-live-row.ts` prints (it reports `main` and `rail` per row at
three panel widths, a 560px viewport, and a 393x852 phone).

### The header is a chip and two lines (phone campaign PR 5)

The page `<header>` was **212px of an 852px screen** — a quarter of the device
spent above the panel the phone is opened for — and the chrome above the first
live row was **315px**, which is why *A fan-out defaults CLOSED here* could shrink
every row and still leave only two of them visible at rest. Measured at 393×852
over the harness's corpus, before and after:

| | before | after |
|---|---|---|
| page `<header>` | 212px | **90px** |
| chrome above row 1 (`.live-row` at y=) | 315px | **179px** |
| rows fully visible, unscrolled | 2 | **3** |
| rows in one 752px screen, scrolled | 5 | 5 |
| defects, all five arms | 3/1/1/0/0 | 3/1/1/0/0 |
| desktop `<header>` (1440px) | 118px | 118px |

Three lines became two, by three cuts:

- **The app's own name goes** (42px, plus the header's 8px row gap). The page is
  the only thing on a phone's screen; nothing on it is asking which app this is,
  and `.sub` ("who and when") is a caption on a name that is no longer there —
  **on the overview**; on the other three routes `#sub` is the page's own
  identity and stays, see *What the fix round changed* below.
  Both are **CSS-hidden, not removed** — `#sub` stays in the shell that
  `test/webclient.test.ts` binds out of, the project page still writes the
  project name into it, and every desktop width still shows both lines. The
  wrapper carries a class (`.htitle`) that exists only so one rule can take the
  group away; hiding `h1` and `.sub` separately leaves the empty wrapper holding
  the row gap.
- **The eleven-stop window scale becomes a chip and a picker**, below.
- **The right-hand group dissolves** — `.header-right { display: contents }`, so
  the totals, the two pills and the refresh dot become direct children of the
  header's own flex. That is what lets the chip share a line with the pills:
  `.hstats` is `width: 100%` (it must be — the totals at 28px of gap wrapped
  3 + 1 and spent a whole line on ALL TIME, which is why they are a fixed N-up
  grid here), so inside the group the pills could
  never share the totals' line and the chip outside it could never share the
  pills'. `order: 1` on the totals and `order: 2` on the other four then put the
  money on the first line — what a glance is for — and everything else on the
  second. **The refresh dot needs the `order` too**: at the default `0` an 8px
  invisible dot starts a line of its own above the totals.

**The scale is a chip that opens a sheet.** Eleven stops in a row is a toolbar,
and at 393px it was **475px of content in a 367px box** — seven of its options
(`3m`, `6m`, `1y` entirely; `30d` ending 7px short) reachable only by a blind
sideways swipe past a right-edge fade. Eleven options is a *menu*: the chip names
the selected window (`7d ▾`) and opens a bottom sheet whose rows are the stops in
their long form (`Last 24 hours` — a row has the width for it, and a menu that
says `24h` is a toolbar with more padding), with the **Cost/Tokens** toggle under
a second heading. The trailing **window total** stays in the header beside the
chip: it is money, and money is what a glance is for.

- **A `matchMedia` branch, not a second copy hidden in CSS** —
  `renderWindowBar` asks `phoneViewport()` (`webshared.ts`, the same question
  `renderLivePanel` asks and the one `test/stylesheet.test.ts` pins against the
  sheet's own query). At desktop widths the eleven buttons, their handlers and
  the sheet's whole DOM do not exist rather than existing and being painted away.
- **Which puts an obligation on the crossing**, discharged by the `PHONE_MEDIA`
  listener `mount()` already installs for the live panel: it repaints the window
  bar too, so a rotation cannot leave a chip on a desktop or a scale on a phone.
  `setWindowBar` is what makes that possible — the route's choice (bar with the
  all-projects total / bar without it / no bar at all) is remembered rather than
  living only in the DOM it produced. It is also the one place the picker is
  guaranteed to come down, so a route change cannot strand a sheet over a page
  whose chip is gone.
- **The rows are a `.seg`**, so `button.active` means on this control what it
  means on the desktop scale, the tab strip and the metric toggle — the sheet
  inherits the page's "this one is on" rather than inventing a second one.
- **The chip is a real `<button>`**: focusable, Enter and Space activate it
  natively (and Space on *keyup*, so a held key cannot repeat the toggle — the
  live panel's twisty needs `role`, `tabindex` and an `ev.repeat` guard for
  exactly that reason, being a span inside a row whose clicks are delegated).
  The sheet opens with focus on the current choice, closes on Escape (stopping
  the event, so the window-level Escape does not also collapse an expanded
  panel), on the scrim, and on any pick — **on the click**, not when the four
  fetches land, which on a cold window is a second later.
- **The sheet mounts on `document.body`**, not inside `#hwindow`: it is
  `position: fixed` and has no business being laid out inside a header that is
  itself reflowing, and as a descendant of `.window-bar` it would inherit this
  block's `.seg` scroll box and its right-edge fade — a fade over the last
  window in the list, promising a twelfth.

**The chip lands on two routes**, which is where `renderWindowBar` is mounted
from: the overview (with the total) and the **project page** (without it — that
total sums *all* projects and is null outright on a deep link, so a figure there
would be a wrong number). The session and pipeline pages clear the header bar and
always did; the picker is not on them.

**And the host header becomes a one-line section label.** It was 35px — two
wrapped lines — per host: the host pill, the `synced host — costs up to ~3 min
behind` caveat that qualifies the money under it, and the **reaper report**
(`reaper 47s ago · 3 checked · 0 reaped`). The first two stay; the report
collapses to the word **`reaper`**, and tapping it reveals both its counts and
the prose that lives in its `title` — which on a touch screen was unreachable,
since `title` is a hover affordance. **A warn report keeps its line** (`no
reaper`, `reaper stale`, a refused valve): that is the one state the note exists
to surface, and hiding it behind a tap would hide the only report worth the
pixels. The open state is module state (`liveReaperOpen`, keyed by host and
pruned against every payload) rather than a flag on the node, because the panel
is rebuilt and swapped every 10 s — a DOM flag closes the report under the
reader within one poll. **Re-measured in the fix round, and the first record of
it here was wrong**: rendering each header both ways on the running page at
393×852 gives `macpro` (pill + `synced host` caveat + report) **35px as a line
and 20.5px as a chip**, and `mini` (pill + report, no caveat) **20.5px either
way** — the second host never wrapped, so the saving is **~14px in total, on one
host**, not "the same again on the second". The chip is also a real tap target
(34 × 26.5px measured, against a 34 × 17 text box) and keeps its keyboard focus
across the panel's 10 s swap — both in
[live-sessions.md](./live-sessions.md#rollout-forwarding-and-the-reaper).

**What went with the scale**: the `.window-bar .seg:first-of-type` right-edge
fade, whose subject is no longer on the page at this width — `.tabs` (421px of
content in a 367px box, `MCP` entirely off) is the only overflowing scroll box
left and now stands alone in that rule. `.seg`'s own scroll rules stay: the
pipeline page's window segment is still one at this width, and so is the picker's
list.

#### What the fix round changed

**A detail route keeps its subtitle.** Hiding `.htitle` outright took `#sub`
with it, and `#sub` is not one caption: it is the overview's
`mini · updated 2m ago` on one route and the **page's own identity** on the other
three — `claude-usage · mini` on a session, the project path on a project page,
`shipping pipeline` on the ledger. On the session page that string is the **only
place the host is printed** (`d.hosts` has no second display site on that page),
and mini vs macpro is an invariant this dashboard is built around. So the phone
block hides the `h1` at every width and the whole group only under
`body.route-overview`, a class `renderRoute` writes on every entry. **Accepted
with it**: the overview's `updated <relative>` stamp goes with the app's name at
this width — the refresh dot in the corner is the live half of the same fact.
The session header measures 49px, the project page's 83px (its subtitle is the
full project path, as on the desktop).

**The refresh dot and the word `Search` leave the second line.** The dot is 8px
of invisible furniture plus a 14px column gap, and the header's second line —
chip + window total + Pipeline + Search — had no slack: with the chip reading
**`Since reset`** (the widest label, and the *default* window) the dot wrapped to
a third line. Two structural fixes rather than tuning: the dot is
`position: absolute` in the header's own padding band (`header` gains
`position: relative`), and the pill's caption is dropped at this width beside the
`⌘K` cap that already goes — 46px of a 76px pill, on a control whose magnifier
says the same thing (the button carries its own `aria-label`, so the accessible
name does not go with the text). Measured on the running page, chrome above the
first live row, **gate ≤ 200**:

| chip label | 360px | 375px | 393px |
|---|---|---|---|
| `7d` before | 179 | 179 | 179 |
| `Since reset` before | **215** | **215** | 195 |
| `7d` after | **179** | **179** | **179** |
| `Since reset` after | **179** | **179** | **179** |

(The header itself is 90px in all six. At 360 with `Since reset` the second line
now ends 28px inside the content edge, which is the slack a four-digit total
needs.)

**Chrome above row 1 is corpus- and width-dependent**, and every number in this
section is the 393px phone arm against the harness's fixed corpus. The panel's
own summary line and the first host header both wrap with what is running, and
with how wide the screen is: the same harness run reports **160px** on its 560px
*viewport* arm and **179px** on the phone, from one payload. (Driven against the
live payload at 393px this round it also read 179 — but that is this minute's
sessions, which is exactly why `scripts/measure-live-row.ts` injects a corpus.)
Compare like with like: same arm, same corpus.

**The picker survives the page's own refreshes.** The 60s overview tick and the
`visibilitychange` handler both end in `renderRoute` → `setWindowBar`, which is
the one place the picker is guaranteed to come down — so an open sheet vanished
on the minute, mid-choice. `isWindowPickerOpen()` now sits beside
`isSearchPaletteOpen()` and `isSplitDragging()` in both guard lists.

**And it behaves like a modal.** `aria-modal="true"` is an announcement, not an
enforcement: the page behind the scrim is marked `inert` level by level up to
`<body>` — `agentsheet.ts`'s mechanism, including its carve-out for the search
palette, which ⌘K can put *above* this sheet — and every close path clears it
(scrim, Escape, the ✕, a pick, a rotation, a route change). A **✕ in the first
heading** (44 × 44px) is the visible way out: on a 393×420 split-screen viewport
the sheet's 82vh cap leaves a **76px** strip of scrim, which was the whole of the
touch dismiss. A **pick** now leaves focus on the chip that *replaced* the one it
went through (the rebuild destroys the original, and a destroyed element takes
focus to `<body>`; Escape always restored it and a pick did not). The chip's
`title` is gone in favour of `aria-label="Activity window: 7d"`, rebuilt with the
chip: `title` is a hover affordance and this control exists only where nothing
hovers — the same argument the reaper chip's own tap is built on. And the sheet
is **598px** of content, not the ~520 first recorded here, so its 82vh cap binds
below ~730 CSS px of viewport rather than only in landscape.

**Not done, with a reason**: arrow-key navigation inside the sheet. Tab reaches
every row, the sheet traps focus, and nothing on this page claims arrow-key list
navigation — the search palette's ↑↓ is its own contract and says so in its
footer. Adding a second, undocumented one here would be a keyboard vocabulary
with one speaker.

### Every panel is full-bleed on the phone

The live panel got here first and still goes furthest, so it is described
first; the rule that took the rest of the page with it is below, under *It used
to be only this panel*.

The frame costs more than the frame is worth on this one panel. At 393px,
`main`'s 12px each side, `.panel`'s 12px each side and the panel's 1px border
are **50px** of the screen: measured, `.live-row`'s text column was **343px**
inside a 393px viewport. The live panel takes it back — it spans the glass
edge to edge, with no side border and no corner radius — and the 12px goes back
on the panel's own children. Measured after: `.live-row` clientWidth **369px**,
document still 393px.

That is **+26px, not the 24px the inset hands back**, and the difference is
worth being exact about. `main`'s 24px is a trade — the panel's negative margin
spends it and the children's margin buys the same 24px back — so what is
actually gained is the panel's *own* frame: 24px of side padding plus 2px of
side border. The panel head still starts at **x=12**; a row's text starts at
**x=18** (`.live-parent`'s own 6px of padding inside the 12px inset), its state
dot at **x=54** and its project name at **x=70**. (Those two were 38 and 54
until the phone campaign's PR 4 widened the twisty column from 12px to 28px;
everything to the right of the control moved with it, together and by the same
16px. The *relations* are what these numbers are about, and none of them moved.)

The panel keeps its **1px top and bottom borders, now running the full width of
the glass**, and that is intended rather than left over: they are what closes the
band top and bottom once the side border and the radius are gone.

**It used to be only this panel, and it is not any more.** The original
argument was that the live panel earns the bleed because it is the panel a
phone is opened for, and that the cards below it read as a second layer — a
band you scan and cards you stop at. On the phone that reading did not survive
contact: the cards below read as a *narrower page*, not as a different kind of
thing. So since 2026-08-13 every panel bleeds, by one companion rule in the
same block:

```css
main .panel:not(.live-panel):not(.pipe-camp):not(.panel-expanded) {
  margin-inline: -12px; border-inline: 0; border-radius: 0;
}
```

Measured at 393px, before and after: every panel's head sat at **x=25** and its
box ran **12..381** (369px wide); now it is **x=12** and **0..393**, which is
the live panel's own column exactly. `document.scrollWidth` stays 393. The
by-model legend, which wrapped to two lines, fits on one.

Three things that rule does *not* do, each for its own reason:

- **It keeps `padding-inline`.** The live panel drops its padding and hands the
  12px back on its children (below) because it needs the row separator to reach
  the glass; nothing else here has rows, so the plain padding is the same inset
  with no per-child list to maintain.
- **It excludes `.pipe-camp`**, the campaign cards — on the **Plans page** since
  they folded into it (under a plan row, and in the Unplanned campaigns section);
  on the Pipeline page before that. Those are a *list of items* where the box is
  the item boundary rather than page furniture. The Pipeline page's stand-in
  **pointer line** is a plain `.panel` and so bleeds, as the old empty state did:
  giving it `.pipe-camp` for symmetry was tried and reverted, because that class
  means "a campaign card is on the page".
- **It excludes `.panel-expanded`**, which is `position: fixed; inset: 16px`
  over a backdrop. Margins on a fixed box feed its inset equation, so a bleed
  there moves the modal off its inset instead of widening anything.

**The exclusions are also what wins the cascade, and `main ` is not.** `:not()`
carries its argument's specificity, so the three of them alone are (0,4,0) —
already past `.row-top > .panel, .row2 > .panel { margin: 0 }` (0,2,0) higher
in the sheet, which a bare `.panel` (0,1,0) would lose to silently on exactly
the two panels the overview cares most about. Measured, not argued: with
`main ` stripped the rule still resolves `margin-inline` to `-12px`. `main ` is
**scope** — every `.panel` today is inside `<main id="app">`, and the search
palette and the agent sheet mount on `<body>` and render none, so it keeps the
bleed off the first one that does. `test/stylesheet.test.ts` asserts the arm
verbatim, and separately enumerates **every arm of every rule in the phone
block that sets a negative *inline* margin** — three rules, four arms, sorted
and whitespace-normalised. Each of those words was bought with a green suite
and a reviewer walking through the hole: a hinted lookup enforces uniqueness
only within its own hint (a fourth bleed rule got past it); a version reading
each rule's *first* arm let `.pipe-camp, .card` be bled from a second arm of a
third rule; and matching the declaration *text* missed `margin: 0 -12px`, the
older and likelier spelling, while flagging `margin: -12px 0`, which is a
vertical pull-up and no bleed at all. The guard now unpacks the shorthand by
position and asks only whether an inline side is negative. Two limits it still
has, written down rather than papered over: a margin reached through a custom
property is invisible to it, and so is a bleed added to the 820px or 1100px
media block, which would apply on a phone — the extractor takes the
`@media (max-width: 560px)` header verbatim.

**Two things it deliberately leaves inset, and one it does not reach.** The
session page's opening-prompt box and its stat tiles, the pipeline's summary
tiles and the project page's session rows are `.card`/`.opening`/`.srow`, never
`.panel` — cards in a list, by the same argument as `.pipe-camp`, so those
pages read as bled sections *containing* inset cards. The project page has no
`.panel` at all, so this rule is vacuous there. What it does reach by an added
rule is `details.stats-fold > summary`: it is not a panel, but it is the
session page's heading *for* panels, and its `border-top` is the rule line that
stands in for the card it does not draw — left inset it drew a hairline
`12..381` straight above a panel running `0..393`.

Three things follow, and are the price:

- **Rows separate with a hairline, which this block has to draw itself.** The
  base sheet declares no separator at all — `.live-row`'s only declaration is a
  border-radius, and on a desktop it is the panel's card plus the hover fill
  that tell one row from the next. So the phone block adds
  `border-top: 1px solid var(--border)` between **consecutive rows**, between the
  **last row and the idle fold** that follows it, and between the fold's own
  **ghost rows** — the seams inside one list. Not under a `.live-host` header,
  which announces the list below it. The hairlines and the `.live-parent` hover
  background are inset 12px with the rows rather than running to the glass.
  Its three arms carry the **same two parents** as the matched pair below, for
  the same reason: the hairline is what the dropped card leaves behind, so a
  panel that never full-bled would otherwise get a card *with* hairlines in it.
- **The attach chip is gone at this width**
  (`.live-panel .live-attach { display: none }` — scoped to the panel it is
  drawn in, not the page). It opens a `ttyd` terminal (live-attach Tier 1) — a
  full-screen desktop terminal emulator on a 393px screen with no keyboard worth
  the name — so the control cannot do the thing it offers, and a control that
  fails when pressed costs the line it sits on *and* the press. The desktop chip
  is untouched.
- **No `env(safe-area-inset-*)`.** It resolves to 0 without `viewport-fit=cover`
  in the meta tag, which the dashboard does not carry, and the left/right insets
  only fire in landscape — which is above this breakpoint and still the known
  gap below.

Two selector facts that a refactor can undo silently, so they are written down.
The full-bleed rule is `.row-top > .panel.live-panel, .layout > .panel.live-panel`
— **(0,3,0), both parents named**. A bare `.live-panel` is (0,1,0) and loses to
`.row-top > .panel { margin: 0 }` (0,2,0) higher in the sheet, silently, with no
guard in the repo able to see it; (0,2,0) would merely tie and win on source
order. The `.layout > ` arm is **belt and braces, not a live path**: `refreshLive`
returns early on `location.hash`, and the only route that repaints this panel —
the overview — always builds a `.row-top` and appends the panel to it, so
`repaintLive`'s `?? layout` fallback host is unreachable today. It is named so
the pair cannot half-fire if that stops being true. The quoted rule's own
`.row2 > ` arm is deliberately **not** copied: the live panel does not mount in
`.row2`, and a third parent would be a claim about a mount point nothing makes.

And the inset is `margin-inline` on **direct children**, under the **same two
parents** (`.row-top > .panel.live-panel > .panel-head`, `> .live-host`,
`> .live-row`, `> .live-fold`, `> .muted`, and the `.layout > ` copy of all five
— exactly what `renderLivePanel` appends). Margin because `.live-row` has no
padding of its own and `clientWidth` includes padding, so a padding inset would
leave the harness reading 393px at any inset value. The child combinator because
`.live-row` occurs *inside* `details.live-fold` too, and a descendant selector
insets the fold's ghosts a second time (verified on the page: ghosts at
`l=24, w=345` instead of `l=12, w=369`). The two parents because the two rules
are a **matched pair** — one takes 12px off each side, the other puts it back —
and a pair whose halves have different mount conditions can half-fire, leaving a
never-full-bled panel's children inset 12px inside 12px.
`test/stylesheet.test.ts` finds all three rules by **declaration** first, not by
selector: the substitution that breaks this silently is `margin-inline` →
`padding-inline`, and both selectors survive it. (Since every panel bleeds, the
negative-margin declaration no longer picks out one rule on its own, so that
lookup carries a selector hint as well — on the compound `.panel.live-panel`,
which the companion rule cannot contain because it spells the exclusion
`.panel:not(.live-panel)`. Not on which arm comes first: the assertion that
follows sorts the arms, so an order hint would fail on a reorder it permits.) What it then asserts is the
**whole arm**, comma-split and whitespace-normalised — `includes` let a
mutation pass delete both panel-level hairline arms (the fold-ghost arm
contains the same text) and rename `.live-panel` to `.live-panelz`, with the
suite green both times.

### Known gap: landscape and the 561–747px band

Untouched — the claim two subsections up, about the whole `@media` block — is
not the same as fine. **iPhone 15 landscape is 852px, and there the
project name is gone.** Measured against the acceptance corpus at 852px:
`.live-proj` is **width 0** on two rows of three and 11.2px on the third, and
`.live-title` is cut to its 12ch floor (90.7px). `.live-main` gets 178px, and the
twisty (12) + dot (8) + title floor (90.7) + age + four 8px gaps already exceed
it — so the project, which alone has no floor, absorbs the whole squeeze. It is
the same defect as portrait's, one step less severe: portrait loses the entire
identity cell, landscape loses the project half of it.

**That paragraph is a measurement from before live-row v3**, like the `329`s
above, and both terms of it moved: the rail no longer takes 329px of the 852
(so `.live-main` gets far more than 178), and the floor it is compared against
gained the `% ctx` term and rose to 402.2px. It is kept as the record of *why*
landscape was called a known gap; the current numbers at any width are whatever
`scripts/measure-live-row.ts` prints, and 852px is not one of the widths it
runs. **The phone arm's `852` is a height, not a width** — 393x852 is portrait,
which is the case this block already covers; landscape 852px is still unmeasured
and this gap is still open.

**And below 393px the phone block's own savings thin out.** 393 is the width
every number in this section is measured at, and it is the design point rather
than the floor: re-measured at 320px against the pre-PR block, the per-row
saving spreads from the full **23.5px** (two rows keep it) down to **6px** on
the worst pair (73.5 vs 79.5, against 56 vs 79.5 at 393px). Line 1 no longer
fits the cost beside the age on those rows, so the age + `% ctx` strip wraps to
its own line and takes back most of what the money rail gave up. **Nothing
inverts** — the panel total still falls, 1428.6px → 1319.8px, roughly 64% of
the 171px that 393px saves. Measured and accepted, the same way landscape is:
stated rather than tuned for.

**561–747px has the original bug in full.** At 700px the document is 747px wide
in a 700px viewport (so it scrolls sideways) and `.live-main` is 73px; at 561px
`.live-main` is 0. A half-width laptop window or an iPhone SE in landscape (667)
lands in that band.

**And there is now a third member of this family: the split.** Since #111/#112
the live panel is one column of a draggable row, so "panel width" and "window
width" have come apart — a 1600px window at the default 50/50 split gives the
panel ~768px. `.live-main`'s floor needs **~762px of panel** (the arithmetic is
in the `.live-main` note in `src/server.ts`, stated against the panel's width),
so a laptop window at the default split clears it by ~6px and dragging the
divider left walks under. It did *not* clear it while the marks cap was 31 %
(that cap was derived at a 780px panel — half the window, with the page padding
and the split handle not subtracted — and sat above its own ceiling at 768px);
re-deriving at the real 768 gave 30 %, which is what the sheet carries. A panel
that overflows the 460px row and draws a *classic* scrollbar spends
those 6px and more, which is stated in the sheet and not corrected for. A px
floor on the live column was
considered for live-row v3 and **refused**: `clampSplit` is width-unaware by
construction, the handle publishes `aria-valuemin` as a compile-time constant,
and a 560px floor at a 1280px window would cap the *chart* under
`CHART_MIN_WIDTH` (720) — `split.ts`'s own named failure mode. Below the floor
the row clips its identity cell from the right, which is the designed failure
rather than an overlap, and double-click resets the split.

Neither is a missing rule — both are a decision about where the breakpoint goes.
Raising it from 560 to ~900 would cover portrait, landscape and the band in one
move, at the cost of putting the stacked layout on any desktop window under
900px. That is a real trade (the panel documents 1100px as its designed floor,
so 900–1100 is already tight but functional), and it was left for the reader
rather than taken silently: portrait was the stated priority and landscape was
reported as usable.

### Working on this sheet

**It has no compiler.** The whole stylesheet is a template literal; `tsc` sees a
string and the suite never renders it, so a malformed rule ships green. This
block was written twice because an orphaned comment tail silently deleted an
entire rule while `tsc` and 1600 tests stayed green — the symptom looked like a
flexbox subtlety and was debugged as one.

`test/stylesheet.test.ts` guards the structural half: comment delimiters and
braces balance, the load-bearing selectors resolve to real rules, no nested
`@media` widens the block back out, and the phone rail still declares **as many
tracks as the desktop rail does** (read out of the sheet, not written down
twice). It is a guard, not acceptance.

Acceptance for the live row itself is `scripts/measure-live-row.ts`: headless
Chrome over CDP against the **running** dashboard, a fixed **eight-session** corpus
injected by shimming `fetch` for `/api/live`, and a per-cell
`scrollWidth > clientWidth` check at three panel widths (560/780/1006, pinned by
writing the `splitRowTop` pref), a 560px viewport (where the split is inert
and the phone block is what is under test), and a **393x852 phone** — an iPhone
14 Pro, `deviceScaleFactor: 3` and `mobile: true`, the only arm that emulates a
device. It counts *defects* — a starved
identity cell, a clipped project name, clipped prose — on **every** `.live-krow`
in the panel, parent lines and subagent rows alike, and does not count an
ellipsis on the title, which is the row's designed elastic cell.

Every arm also reports the panel's **heights**, which is what the `<= 560px`
block is actually judged on and what no clip verdict can show: the page
`<header>`'s height, the document y of the first `.live-row`, each block's height
keyed by its `data-session`, `.live-row`'s own `clientWidth` — *the text column*,
which is a different box from the `.live-parent`/`.live-krow` width in the clip
table beside it — and the block list's extent, printed as **two** numbers because
they answer different questions: the blocks' heights **added** (what the "six
rows under 1000px" target is stated against) and the **span** from the first
row's top to the last row's bottom (larger by exactly the gaps between blocks).
Neither is total scroll, which also includes the chrome above row 1.

**Rows-per-screen is printed only where the viewport is the scroll box** — the
560px viewport arm and the phone: how many blocks fit a phone's 752 visible CSS
px (852 less Safari's bars, and conservative, since those bars collapse on
scroll), at rest and as the best scrollable run of consecutive rows. The panel
arms get no such count, and the reason is worth knowing: they run at 1600x1000,
where the row is 460px tall and `.row-top .live-panel` is `max-height: 100%;
overflow-y: auto` — the panel scrolls inside its own box, so a count against a
752px phone screen would be against neither that screen nor that box.

`--phone` runs the 393px arm alone — the other four arms and the 1600x1000 probe
that solves the split fraction for them are all skipped; without it every arm
runs, because the phone numbers only mean something read against the panel
widths.

**The 560px-viewport run's `0` is weak evidence and should be read as such.**
Down there the phone block wraps `.live-main`, gives the title its own line and
uncaps the project — so two of the three defects it counts are *structurally*
unreachable, and only prose clipping can register at all. A phone regression of
the kind that actually happens (a figure orphaned onto its own line, a row grown
two lines taller) is invisible to it. The 393px arm now measures the second of
those — a row's height is a number there, keyed by session — but not the first:
an orphaned figure costs no pixels the harness can name. Loading the page at
393px is still what covers that, and it is where the orphaned `% ctx` this
harness scored 0 on was found.

Neither is a substitute for the last one. **Acceptance is loading the page and
looking** — a measured `scrollWidth` says a cell fits, not that the row reads.
The awkward part is that the row
worth looking at — one blocked on a permission prompt, with a long project name
and a long title — is rarely in the live corpus when you want it, and live state
is in-memory, so a second server on another port starts with an empty panel.
`scripts/seed-live-fixture.ts` posts it through the real ingresses:

```bash
bun run src/main.ts serve --db /tmp/scratch.db --port 8788 --interval 0
bun run scripts/seed-live-fixture.ts --base http://127.0.0.1:8788
```

The script **refuses** any non-loopback host, port 8787, or a bare port — a
mistyped port would not just add fake rows to the real dashboard, it would take
the `/api/attention` → `applyDerived` → `notifyCommand` path and could push a
real notification about a session that does not exist.

It **cannot seed subagents**: the panel reads a session's agents from the DB
(`store.liveSessionAgents`), not from any ingress.

It **cannot seed a sentence** either (live-row v3 PR 4). `.live-say` is fed by
`said`, which comes from the `message_text` table for a session's own loop and
from a tail read of `agent-<id>.jsonl` for a subagent — neither of them
reachable from a heartbeat. Every seeded row renders `said: null` at every
width; that is a valid panel, not a regression.

For either, drive `/api/live` from the browser instead. The geometry harness
will hand you its own corpus in the exact wire shape — fanned-out sessions,
sentences on all three actor kinds, and a 240-char cap-length one:

```bash
bun run scripts/measure-live-row.ts --dump-fixture /tmp/live.json
```

Wrap `fetch` and return that as the `/api/live` response — `renderLivePanel`
builds the tree from whatever it is handed — and the picture then describes the
same panel the harness's numbers do.

When measuring, **assert the page is ready before trusting a number**: against a
500MB DB the first paint takes ~14s, and a page still showing "Loading…" reports
zero overflow very convincingly.
