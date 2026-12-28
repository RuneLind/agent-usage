# Live-session rollout: hooks, forwarding and the pid reaper

> Part of the [agent-usage docs](../README.md#documentation). What the panel
> does with these events is [live-sessions.md](./live-sessions.md).

Do this on **every machine** whose sessions should appear in the LIVE panel,
including the dashboard host — the capture scripts are what produce the signal.

## Setup, in order

1. **Run the installer** (host-agnostic; it picks `localhost` on the dashboard
   host and the dashboard's Tailscale IP elsewhere):

   ```bash
   bash deploy/install-capture-scripts.sh
   ```

   **Which machine "the dashboard host" is, is a default in that script**
   (`example-mini`), and a deployment with other names has to say so. A host
   whose `hostname -s` does not match is treated as push-only and has its
   heartbeats aimed at the configured Tailscale IP — so on a machine that is
   in fact serving itself, the install prints its usual success and the LIVE
   panel then stays empty:

   ```bash
   CLAUDE_USAGE_DASHBOARD_HOSTNAME="$(hostname -s)" \
     bash deploy/install-capture-scripts.sh              # serves itself

   CLAUDE_USAGE_DASHBOARD_HOSTNAME=my-mini CLAUDE_USAGE_DASHBOARD_IP=100.x.y.z \
     bash deploy/install-capture-scripts.sh              # push-only source
   ```

   `CLAUDE_USAGE_DASHBOARD_PORT` aims the captures at a dashboard that is
   **already** on another port. It does not move the server. Moving that takes
   five edits this variable cannot reach:

   | where | what |
   |---|---|
   | `Makefile` `run` | `--port 8787` |
   | `Makefile` `SMOKE_URL` | `http://127.0.0.1:8787/api/summary` |
   | `deploy/com.rune.agent-usage-serve.plist` | `<string>8787</string>` |
   | `src/main.ts` | `const DEFAULT_PORT = 8787` — what a bare `serve` uses |
   | `scripts/ensure-serve.sh` | `PORT="${CLAUDE_USAGE_PORT:-8787}"` |

   Those are the five that decide where it binds — `make deploy`'s closing
   `http://localhost:8787/` and a never-reached default in `src/server.ts` also
   say 8787, so grep before you trust any list. The last row bites hardest and
   is why one is worth naming at all: `ensure-serve.sh` both **probes and
   spawns**, so a dashboard
   moved in the first three only would leave every new session's `SessionStart`
   hook finding nothing on 8787 and starting a *second* server there against the
   same database. Setting the variable on a host that serves itself is likewise
   the silent failure this whole step is about, pointed the other way. Step 5
   below is what catches a wrong guess either way.

   It wires the two **status-line** captures — `capture-session-heartbeat.sh`
   (the row's cost cell and its tooltip, and the `% ctx` beside the age) and
   `capture-ratelimits.sh` (the 5h/weekly gauges) — and symlinks
   `capture-needs-attention.sh` without registering it.
   The `~/.claude/*.sh` captures are always symlinks into this checkout, so it
   has to outlive the install. Details of what it touches:
   [live-sessions.md](./live-sessions.md#live-sessions) step 2.

2. **Paste the two hook blocks** it prints into `~/.claude/settings.json` —
   [the Notification hook](#rollout-registering-the-notification-hook) (the red
   dot) and [the ten hook events](#rollout-registering-the-ten-hook-events)
   (working/idle, the tool tail, tombstones). **Merge into an existing `"hooks"`
   object; never replace one** — the same array usually also holds
   [the dashboard auto-starter](./dashboard.md#auto-start-with-the-first-claude-session-sessionstart-hook).

3. **Alias the host** on the dashboard host: add its `hostname -s` to
   `hostAliases` in `claude-usage.json` and restart, or its sessions group under
   a raw hostname of their own (`/api/live`'s `unaliasedHosts`, plus a startup
   warning). See [cross-machine.md](./cross-machine.md#config).

4. **On a push-only host only**, install the reaper job
   (`deploy/com.rune.agent-usage-reap.plist`) — the dashboard host sweeps
   in-process and needs nothing. See
   [The pid reaper](#the-pid-reaper-sessions-that-die-without-saying-so) for
   what it does and [`deploy/README.md`](../deploy/README.md) for the per-host
   table.

5. **Verify**, from the dashboard host:

   ```bash
   # armed sessions: hooksFirstSeenIso non-null, inferred false
   curl -s localhost:8787/api/live | jq '.hosts[].sessions[] | {sessionId, state, hooksFirstSeenIso, inferred}'
   # the sweep is reporting: lastReaperIso non-null
   curl -s localhost:8787/api/live | jq '.hosts[] | {host, lastReaperIso, reaperExamined, reaperReaped}'
   ```

   A host that never got step 2 is not broken — its sessions fall back to the
   inference layer and the panel marks them `· no hooks` — but its idle sessions
   vanish after 15 minutes.

Step 6 is optional: [forwarding the two attention-worthy events](#forwarding-the-two-events-notifycommand)
off the page.

## Forwarding the two events (`notifyCommand`)

The panel is a page you have to be looking at. The two attention-worthy states —
a session [waiting for a human](./live-sessions.md#needs-attention-the-red-dot)
and one that has [probably finished](./live-sessions.md#probably-finished) — are
worth knowing about when you are *not*, so an optional config field forwards
them:

```json
"notifyCommand": ["/opt/homebrew/bin/terminal-notifier", "-title", "Claude", "-message", "check the dashboard"]
```

```json
"notifyCommand": ["/usr/bin/curl", "-sS", "-X", "POST", "-d@-", "https://ntfy.sh/my-private-topic"]
```

**Absent by default — nothing is forwarded unless you set it.** When set, the
server runs the command on two transitions (a stamp being set, and a done-hint
being armed) with a one-line JSON payload on **stdin**:

```json
{"event":"needs-attention","host":"macpro","sessionId":"7f1c…","project":"/Users/rune/source/private/claude-usage","title":"live agents pr4","message":"Claude needs your permission to use Bash","at":"2026-07-28T18:22:04.881Z"}
```

Four properties, each a way this could otherwise hurt the thing it observes:

- **An argv array, run with no shell.** The payload goes in on stdin, so there is
  no string for a session title to be interpolated into — a session named
  `; rm -rf ~` is a seven-character title and nothing else. A string field would
  need `sh -c` to be useful, and `sh -c` would make every session name on the
  machine a command injection. This is why the config validates the field
  eagerly at load rather than at the first prompt at 2 am.
- **Never on the request path.** The child is spawned and forgotten; nothing
  awaits it, and a missing binary or a non-zero exit is logged and swallowed
  (and a spawn that never happened costs no rate-limit slot, so a transient
  failure doesn't also suppress the next event). A wedged child gets SIGTERM at
  10 s and SIGKILL a second later — a kill the child can decline is not a bound.
- **Rate-limited per session per event** (one every 3 minutes,
  `NOTIFY_MIN_INTERVAL_MS`), on top of the state machine only firing on
  transitions. The failure mode it prevents is a phone that buzzes twelve times
  in a minute, which is how a useful notification becomes one you turn off.
- **Fired from every fold path**, not just the poll — a notification you only get
  while looking at the page is not a notification.

The `ntfy` example above is the whole integration: `-d@-` posts stdin as the
message body. For a friendlier phone notification, pipe it through `jq` in a
two-line wrapper script and point `notifyCommand` at that.

## Rollout: registering the Notification hook

The hook is **not** installed automatically. `~/.claude/settings.json` is
user-owned and shared with every other tool that writes it, so
`deploy/install-capture-scripts.sh` symlinks the capture script and then
**prints** the snippet — with this machine's absolute path and URL already
filled in — for you to paste:

```json
{
  "hooks": {
    "Notification": [
      {
        "matcher": "permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog",
        "hooks": [
          {
            "type": "command",
            "command": "CLAUDE_USAGE_ATTENTION_URL=\"http://<your-tailscale-ip>:8787/api/attention\" \"/Users/rune/source/private/claude-usage/scripts/capture-needs-attention.sh\""
          }
        ]
      }
    ]
  }
}
```

Merge it into an existing `"hooks"` block rather than replacing one — and keep
the matcher as printed (see above; `"*"` also subscribes to `agent_completed`).
The script path is single-quoted inside the command string, because Claude Code
runs a hook command through a shell and a checkout path containing `$` or a
backtick would otherwise expand there. On the dashboard host the URL is
`http://localhost:8787/api/attention`.

Claude Code re-reads `settings.json` per session, so **open a new session** to
arm it. Then trigger a permission prompt **and leave it unanswered for at least
6 seconds** — the CLI does not raise the notification until then, so a tester
who approves immediately sees nothing and concludes the wiring is broken.
Confirm with:

```bash
curl -s localhost:8787/api/live | jq '.hosts[].sessions[] | select(.state=="needs-attention") | {sessionId, attentionMessage}'
```

Unlike the status-line captures, this one is *not* backgrounded and does not need
to be: a hook does not run in the prompt's render path, and by definition it
fires at a moment when the CLI is already waiting for a human. `--max-time 1` is
the entire latency budget.

## Rollout: registering the ten hook events

Same rule, same reason: the installer symlinks `scripts/capture-hook-event.sh`
and **prints** the block, with this machine's absolute path and URL substituted,
for you to merge into `"hooks"` yourself. It registers ten events —
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `Stop`, `SubagentStop`, `SessionEnd`, `PreCompact`,
`PostCompact` — each with an empty `"matcher"` (only the tool hooks take one at
all, and `""` there means *every* tool, which the in-tool set requires: a set
that misses one tool's arms never empties).

**`PreToolUse` now has a second consumer**, and the split matters when reading
the transition table. The **tool tail** and the **in-tool set** are written from
`PreToolUse` *and* both `PostToolUse` variants — the tail overwrites and the set
is keyed by `tool_use_id`, so both are idempotent under that pair. The
`toolsSince` **ring** (see [the subagent tree](./live-sessions.md#the-subagent-tree))
is not: it appends, so it is fed from the `PreToolUse` branch **alone**, and the
branch is the whole dedupe. Appending it beside the tail counted +14 for a run
of 7 calls. The same `""` matcher is what the ring needs too — a count that
misses one tool's calls is a lower bound that drifts by tool type rather than by
loss.

`PermissionDenied` is deliberately **not** registered: it was registered on both
machines during the probe and fired zero times on either, across two deliberate
denials. It does not exist in Claude Code 2.1.220. A denied tool call's dangling
arm is cleared by the next `UserPromptSubmit` — a denied turn was measured ending
with no `Stop` at all — or by the ten-minute decay.

> **The capture script always exits 0, and never writes a byte to stdout or
> stderr.** This is not hygiene. A `PreToolUse` hook that exits 2 *blocks the
> user's tool call*, and during the probe a hook that exited non-zero blocked
> every tool in every session on the machine — including the tool call needed to
> remove it. `trap 'exit 0' EXIT`, `exec >/dev/null 2>&1`, and a test file whose
> only job is to assert both halves under a malformed payload, a missing `jq`,
> and an unreachable server.

Claude Code **hot-reloads** `settings.json` into running sessions (measured: a
session started eight minutes before the paste began emitting immediately), so
this arms sessions that are already open as well as future ones. An unpasted host
is not broken — its sessions fall back to the inference layer and the panel marks
them `· no hooks` — but its idle sessions still vanish at 15 minutes. Confirm:

```bash
curl -s localhost:8787/api/live | jq '.hosts[].sessions[] | {sessionId, state, hooksFirstSeenIso, inferred}'
```

## A second profile: the work subscription

A Claude Code profile with its own config directory (`CLAUDE_CONFIG_DIR`, here
`~/.claude-work`) reads its own `settings.json` and status line, so nothing above
reaches it. The installer only knows `~/.claude`; wire the profile by hand, with
`CLAUDE_USAGE_ACCOUNT=work` on the heartbeat and event commands.

Two things have to be in place on the dashboard first:

- **A server that knows the label.** An older one ignores it and lists the
  sessions as personal.
- **The profile's transcripts**, through an [`accountRoots`](./cross-machine.md#config)
  entry. Work sessions are only listed in the **Claude work** view, and the switch
  offers that view once the database holds work rows and `hiddenProviders` does not
  hide it. Until then a labelled session is on `/api/live` and in no view.

In the profile's own status line, after `input=$(cat)`:

```bash
printf '%s' "$input" | CLAUDE_USAGE_ACCOUNT=work CLAUDE_USAGE_HEARTBEAT_URL="http://<dashboard>:8787/api/heartbeat" "/ABS/PATH/scripts/capture-session-heartbeat.sh" >/dev/null 2>&1 &
```

Its `settings.json` needs the ten event hooks and the `Notification` one. This
writes a copy with them added after the hooks already there. Run it once, since a
second run adds them again. `umask` keeps the copy private, since the file can hold
tokens:

```bash
SETTINGS="$HOME/.claude-work/settings.json"
BASE="http://<dashboard>:8787"
SCRIPTS="/ABS/PATH/scripts"
(umask 077 && jq --arg ev "CLAUDE_USAGE_ACCOUNT=work CLAUDE_USAGE_EVENT_URL=\"$BASE/api/event\" '$SCRIPTS/capture-hook-event.sh'" \
   --arg attn "CLAUDE_USAGE_ATTENTION_URL=\"$BASE/api/attention\" '$SCRIPTS/capture-needs-attention.sh'" '
  def hook($matcher; $command): [{matcher: $matcher, hooks: [{type: "command", command: $command}]}];
  reduce ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
          "Stop", "SubagentStop", "SessionEnd", "PreCompact", "PostCompact") as $name
    (.; .hooks[$name] += hook(""; $ev))
  | .hooks.Notification += hook("permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog"; $attn)
' "$SETTINGS" > "$SETTINGS.new")
```

Compare the two files, then move the copy into place. Running sessions pick it up
at once. The `Notification` command needs no label: a stamp only marks a row the
other two already created.

- **No label means personal.** The server accepts `work` and `personal`, and
  reads anything else as no label.
- **A label sticks.** An unlabelled signal never clears it, so one line wired
  without the variable cannot move a work session to the personal view.
- **Both profiles share one session registry and one reaper.** The registry is
  keyed by session id, and the reaper judges by process id, `claude` process name
  and start time, none of which depend on the profile. A second registry would
  need a second reaper, and the dashboard keeps one report per host.

## What the event actually carries

The rollout sections above say *which* events are registered. This one is the
**inbound contract**: what `capture-hook-event.sh` puts on the wire, what it
refuses to, and where each field lands. (The *outbound* side — every field of
`/api/live` — is documented in
[live-sessions.md](./live-sessions.md#live-subagents-agents).) It is written down
because the contract otherwise exists only in the capture script's own comments,
and a reader who needs one field has to read 400 lines of bash to find it.

The script **builds** its own object from a dozen scalars. It never forwards the
CLI's hook input.

| field | on which events | what it is, and where it lands |
|---|---|---|
| `sessionId` | all | the CLI's `session_id`. Validated against the same charset and 128-char bound on both ends; a leading dot is refused, because this id becomes a **file name** in the host-local registry |
| `event` | all | the hook name, from a sender-side allow-list of the ten registered events |
| `host` | all | `hostname -s`. Must stay `mini`/`macpro` — see the repo `CLAUDE.md` |
| `toolName` | the three tool events | `Bash`, `Read`… → the row's tool tail |
| `toolSummary` | the three tool events | **one scalar** out of `tool_input`, capped at 120 chars, tried in order `description`, `command`, `file_path`, `pattern`, `url`, `query`. `description` is first so a `Bash` row reads the model's own summary instead of raw shell (~1 call in 6 still falls through to the command) |
| `toolUseId` | the three tool events | the CLI's `tool_use_id` → keys the in-tool set, and gates both counters: the main-loop `toolsSince` ring and the per-agent `agentToolCount`. A **presence** gate in both, never an identity one — a re-delivered `PreToolUse` bearing an id already counted increments again (see the ring's own note below) |
| **`agentId`** | **every event a subagent raises** | the subagent's own id. **This is the field most worth knowing about**: a subagent's tool hooks carry the *parent's* `session_id` but their own `agent_id`, so subagent tool calls are fully attributable without any transcript read. It keys the per-agent tool tail (`agentTool`) **and the per-agent tool count (`agentToolCount`)** — what an agent is on, and how much it has done |
| **`agentType`** | same | `opus-finder`, `code-reviewer`… An empty `agentType` on a `SubagentStop` is Claude Code's internal title agent and is dropped at ingress |
| `agentTranscriptPath` | `SubagentStop` **only** | corroboration for a `console.warn` cross-check, never the source of truth — ~8% of agents write to a flat project-level path it yields nothing from |
| `sessionTitle`, `model`, `cwd` | all | capped at 200/128/512 chars |
| `entrypoint` | all | `$CLAUDE_CODE_ENTRYPOINT`, the **only** reliable way to tell `claude -p` from an interactive TUI. Keeps headless invocations off the panel |
| `pid` | all | the claude pid, verified by `comm` before it is recorded → the reaper's input |
| `capturedAt` | all | **milliseconds, the sender's clock** (`perl -MTime::HiRes`; BSD `date` has no `%N`). Orders transitions within a session; the server's own clock still governs staleness |

**What is never forwarded, and why it matters when you are looking for data that
"should be there":** the user's `prompt`, the whole `tool_input` object, the
`tool_response`, `last_assistant_message`, and `PostCompact`'s `compact_summary`
(measured at 9,758 bytes). So the model's prose reaches this dashboard **only**
through ingested transcripts, never through hooks — which is why the live panel's
narration is a DB read and why a subagent's prose needs a transcript tail read.

Two size guards ride along: every free-text field is capped in **characters** by
the sender, and then the assembled body is measured in **bytes** and spent down
in two rounds if it nears the 4 KB ingress limit — a body whose per-field caps
all passed still measured 4,976 bytes when every field was 3-byte CJK, and a 413
loses the whole event rather than a label.

### Where the tool events go, in one line each

`PreToolUse` and both `PostToolUse` variants write the **tool tail** (idempotent:
the tail overwrites, the in-tool set is keyed by `tool_use_id`). The
**`toolsSince` ring** appends and is therefore fed from `PreToolUse` *alone* —
appending beside the tail measured +14 for a run of 7 calls. And the ring is
gated `!ev.agentId`: **subagent tool events arrive and are deliberately dropped
from it**, because a subagent's hooks carry the parent's `session_id` and would
otherwise count the fan-out's `Read` calls as the main loop's own.

**Per-agent counting is its own plumbing** (live-row v3 PR 2) and not that guard
inverted, which is what this page used to claim. `agentToolCount` is a third map
beside `agentSeen` and `agentTool`, keyed by `agent_id`, holding
`{ n, lastAtMs, ring }` per agent; it is bumped from a `PreToolUse` branch of its
own, gated on `agent_id` (charset-validated), `tool_use_id` **and** `tool_name` —
the tail's evidence standard, so the chip and the cell beside it describe the
same calls. It is served as each agent row's `toolCount` on `/api/live`, stripped
from the disk mirror, bounded at 32 agents per session, and aged out **on read**
at 30 minutes by a filter over a copy (the stored entry survives, because one
dropped and re-created would restart at 1).

**What the `PreToolUse`-only branch dedupes, exactly:** Pre against Post — one
call, up to three events, one increment. **Not** a re-delivered `PreToolUse`
carrying a `tool_use_id` already counted, which increments a second time, because
both counters gate on that id being *present* rather than on its identity. Both
numbers are drawn as lower bounds ("at least N") and this is the one direction in
which they can read high. Dedupe by identity was priced and declined in both
places: it means keeping a set of ids per session and per agent, unbounded on the
busiest axis there is, to correct a miscount on a number nothing reads as exact.

## The pid reaper: sessions that die without saying so

Told state has one hole, and the probe measured it on both machines: **`kill -9`
emits no `SessionEnd` at all**, and Ctrl-C twice emits nothing either (the
process survives it). Without something watching, a crashed session sits on the
LIVE panel as a healthy idle row for the whole told-idle bound — which is why
that bound was held at 90 minutes until this landed, and why it is 24 hours now
**on a host whose sweep is actually reporting**. Reaper coverage is per machine,
so the bound is too: a host with no reaper report in the last ~10 minutes keeps
the 90-minute bound, and the panel reports the bound each host is living under
(`hosts[].toldIdleAfterSeconds`). Reports are held in memory and not mirrored, so
for the first ~10 minutes after a restart every host is *lent* the covered bound:
otherwise the first `/api/live` poll — which runs milliseconds after the mirror
is reloaded and long before any sweep has reported — would evict on the
90-minute bound exactly the long-idle rows the mirror exists to preserve, on
every `make restart`.

Every hook event writes a tiny file naming the claude pid that owns the session:

```
~/.local/state/agent-usage/sessions/<sessionId>
  pid=43437                          $CLAUDE_PID, verified `comm == claude`
  start=Fri Jul  3 22:26:02 2026     ps -o lstart= — the pid-reuse guard
  boot=1783110258                    kern.boottime's sec — the reboot guard
```

`SessionEnd` deletes the entry, a successful reap deletes it, and an age sweep at
36 h backstops the leaks. It is deliberately **not** under `$TMPDIR`: macOS
clears per-user temp dirs on reboot, so a registry there would be empty exactly
when it matters most — the sweep would examine nothing, report a clean pass, and
leave a screenful of pre-reboot sessions on the panel. It is keyed by **session
id, never by pid**: `/clear` mints a new session id on the same claude process
(both ids measured on pid 43437), so a pid names no single session.

Every 60 s — in-process on the dashboard host, under launchd
(`deploy/com.rune.agent-usage-reap.plist`) on a push-only one — the sweep judges
each entry and POSTs `gone` for the dead — **one batched `ps` and one `pgrep`
per pass**, off the event loop, never one probe per entry. A pid is dead if its
boot generation is stale (after a reboot every recorded pid is a coincidence —
though a stale-boot verdict is cross-checked against the pid first, because
`kern.boottime` is derived and a clock correction across sleep/wake can look like
a reboot), if no such process exists, or if the process that *does* exist is not
`claude` or is a claude with a **different start time** — the same number, a
different process. A probe that could not be *run* answers **unknown**, which is
never dead: those entries are kept and counted, so a host whose `ps` is broken
reaps nothing rather than everything.

> **The >50% safety valve.** A pass that would mark more than half of this host's
> current-boot claude **processes** gone is refused outright. Its one exemption is
> a *verified* empty `pgrep -x claude` — it ran and exited 1 (terminal app quit,
> `kill -9` sweep, neither of which changes `kern.boottime`); a `pgrep` that
> could not be run exempts nothing. The reboot cohort is **not** an exemption
> from this test: those entries reap unconditionally on their own evidence, and
> the current-boot ratio test runs regardless, so one leftover pre-reboot entry
> can no longer disable the valve for the rest of the day.
>
> The denominator is **the distinct pids of current-boot registry entries** — not
> live pids, and (since 2026-08-05) not entries. Live pids would give an all-dead
> pass, the one most worth refusing, an empty denominator that no ratio test can
> catch. Entries would count *session ids*, and pid → session id is many-to-one:
> `/clear` mints a new id on the same process, so one terminal closing retires
> every id that process accumulated. Measured on the mini: pid 6966 held 3 of the
> host's 4 entries, so its ordinary exit scored 75%, was refused, and the three
> corpses then sat in the denominator re-refusing every later pass until the 36 h
> registry backstop. By pid it is 1 of 2, which passes — while a *real* wipe,
> being distinct processes, still scores exactly as it did. A pid that has a
> **live** current-boot entry is kept out of the numerator even when an older
> entry recorded the same number before it was recycled: that pid demonstrably
> has a running `claude` on it, so it is not evidence of a death, and counting it
> as one wedged the pass forever exactly as the entry count did. Logout is not a
> valve case; it arrives as `SessionEnd{reason: "logout"}` on the ordinary event
> path.
>
> `scripts/reap-sessions.sh` implements the **same** valve for push-only hosts,
> where it is the only reaper there is; `test/reap-sessions.test.ts` drives the
> real script against these cases so the two copies cannot drift.
>
> **The server has its own bound**, because the valve above runs on the *sender*
> and is therefore advisory: `Reaped` is refused (200, `outcome: "refused"`) once
> a host has tombstoned more than about half its live rows inside a 60 s window,
> a `Reaped` whose host does not match the record's is refused outright, and a
> `Reaped` for an already-tombstoned record is a no-op that does **not** re-stamp
> the tombstone. That window is a **rate** limit, not a ceiling: a sender that
> keeps retrying still converges on a full wipe over two or three windows (half
> the rows, then half the rest). What *stops* a wrong wipe is the sender's valve,
> the host match, the never-creates/never-arms rules and the 15 s revival grace
> that lets a wrongly reaped live session return on its own next heartbeat; the
> window's job is to keep one broken sweep from blanking a panel between two
> polls, and to leave a `refused` line in the log while it does.

A `gone` for a session the dashboard has never heard of is a 200 no-op. The
registry entry is deleted only when the response says the session was actually
**tombstoned** — a 200 alone is not enough, since `stale` (a later event
outranked the reap) and `refused` are also 200s and leaving on those would throw
away the only thing that could ever notice the session again. So a dashboard
that was asleep for one tick, or a reap the server declined, is simply retried on
the next pass. Check that the sweep is alive at all:

```bash
curl -s localhost:8787/api/live | jq '.hosts[] | {host, lastReaperIso, reaperExamined, reaperReaped, reaperRefused}'
```

`lastReaperIso: null` means no pass has ever reported — on a push-only host, that
is the launchd job not installed or not running. A pass that examined sessions
and reaped none is the healthy steady state, and it looks different.

