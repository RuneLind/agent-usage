#!/bin/bash
# Tell the agent-usage dashboard what THIS session just did.
#
# One script for the whole hook registration set — `SessionStart`,
# `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`,
# `SubagentStop`, `SessionEnd`, `PreCompact`, `PostCompact` — all POSTing a
# ~350 byte object to /api/event. `hooks.Notification` keeps its own script
# (capture-needs-attention.sh) and its own endpoint.
#
# WHY: the status-line heartbeat is a REPAINT SIDE EFFECT, not a heartbeat. The
# PR 0h probe measured zero status-line renders across a 21-minute idle window on
# the mac pro, so "is a heartbeat arriving" cannot answer "is this session still
# open", and the dashboard had to INFER working/idle from counters moving between
# beats. Hook events fire regardless of terminal visibility, so the dashboard is
# TOLD instead: `UserPromptSubmit` means working, `Stop` means idle, and a
# `PreToolUse` with no `PostToolUse` yet means a tool call is still running —
# which is what holds a 20-minute Bash call `working` while it emits nothing.
#
# ############################################################################
# # THE EXIT-CODE INVARIANT. THIS SCRIPT MUST ALWAYS EXIT 0.                 #
# ############################################################################
#
# A `PreToolUse` hook that exits 2 BLOCKS the tool call, and other non-zero
# exits surface as errors. This is not theory: during PR 0h a hook that exited
# non-zero blocked EVERY TOOL IN EVERY SESSION on the machine — including the
# tool call needed to remove it — because settings.json is host-global and the
# matcher is `*`. Recovery required a shell outside the agent.
#
# So: `trap 'exit 0' EXIT` (which overrides the status `set -e` would otherwise
# hand back), plus `exec >/dev/null 2>&1` on line one of the body so nothing can
# reach stdout or stderr — a hook that PRINTS on `PreToolUse` is also a hook that
# talks to the model. There is a test for the exit status under a malformed
# payload, a missing jq, and an unreachable server; treat it as load-bearing.
#
# WHAT IS NEVER FORWARDED. The CLI's hook input carries the user's `prompt`, the
# tool's `tool_input` and `tool_response`, `last_assistant_message`, and — on
# `PostCompact` — a `compact_summary` measured at 9,758 bytes. None of it goes on
# the wire: this builds its OWN object from a dozen scalar fields. The dashboard
# has no use for the content and every reason not to hold it.
#
# The ONE thing taken out of `tool_input` (PR 8) is a single scalar — the
# command, the file path, the pattern — capped at 120 characters, so the panel
# can say `Bash: bun test` instead of `Bash`. The object itself still never
# leaves the machine: not the file contents of a `Write`, not the patch of an
# `Edit`, not the prompt of a `Task`.
#
# NO CONTENT THROTTLING, EVER. Every event is sent. The server's in-tool set is
# keyed by `tool_use_id`, so it is only correct if arms and clears arrive in
# pairs; any client-side dropping scheme (name floors, count heuristics) corrupts
# membership under parallel tool calls — the set gains id A, loses id E, never
# empties, and the decay stays suspended on a session that finished ten minutes
# ago. The bound is the server's per-host token bucket, sized well above the
# measured peak (6 events/s), with the clearing events exempt from shedding.
#
# THE WATERMARK is `capturedAt` in MILLISECONDS, from `perl -MTime::HiRes` — BSD
# `date` has no `%N`. It orders transitions within a session (every POST is
# fire-and-forget, so a turn's events race); the server's own clock still governs
# staleness and eviction. There is deliberately NO `seq` counter: a per-session
# counter file is a read-modify-write race under parallel hook processes, and
# ties at equal `capturedAt` fall back to server receive order.
#
# `CLAUDE_USAGE_ACCOUNT=work` in the hook command files the session under the
# work subscription. Unset means personal. See docs/live-hooks.md.
#
# WIRE IT INTO ~/.claude/settings.json — hooks config is yours, so the installer
# PRINTS the block rather than editing the file. Run
# `bash deploy/install-capture-scripts.sh` to get it with this machine's absolute
# path and URL already filled in.
#
# Fails quietly by design: with no jq, no curl, no session_id, or an unreachable
# dashboard, it exits 0 having done nothing.
set -euo pipefail
# Before anything else, and before anything can fail: a non-zero exit from this
# script is a host-wide outage (see the banner above).
trap 'exit 0' EXIT
# Nothing this script says is for the model, the transcript, or the user. An
# unredirected `jq` parse error on stdout would be indistinguishable from a hook
# deliberately injecting context.
exec >/dev/null 2>&1

URL="${CLAUDE_USAGE_EVENT_URL:-http://127.0.0.1:8787/api/event}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
command -v curl >/dev/null 2>&1 || exit 0

input="$(cat)"

sid="$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null || true)"
[ -n "$sid" ] || exit 0
# The same charset the server validates against, and the same id space (one
# CLI): it is a map key there and a path component in PR 7's registry here.
case "$sid" in
  *[!A-Za-z0-9._-]*) exit 0 ;;
  # A LEADING DOT is refused on top of the charset, because the charset alone
  # permits `.` and `..`: this id becomes a FILE NAME in the PR 7 registry, and
  # `..` there would name the parent directory. It also keeps a session id from
  # colliding with the `.<sid>.<pid>` temp files the registry write uses.
  .*) exit 0 ;;
esac
# ...and the same LENGTH bound the server's `SESSION_ID_RE` carries. An id past
# it would be refused there after being sent, and would be a path component here
# in the meantime.
[ "${#sid}" -le 128 ] || exit 0

evt="$(printf '%s' "$input" | jq -r '.hook_event_name // empty' 2>/dev/null || true)"
# An allow-list, not a charset check: the server refuses an unknown event name
# anyway (it would have no idea whether it meant "started" or "ended"), so
# sending one is pure waste on the tool path.
case "$evt" in
  SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|PostToolUseFailure) ;;
  Stop|SubagentStop|SessionEnd|PreCompact|PostCompact) ;;
  *) exit 0 ;;
esac

# Milliseconds. `perl -MTime::HiRes` because BSD `date` has no `%N` and a
# whole-second watermark cannot order two `PreToolUse` that the mac pro probe
# measured arriving at the SAME millisecond, let alone within one second of each
# other. If perl is missing the field is omitted entirely and the server falls
# back to receive order, which is the documented tie-break.
now_ms="$(perl -MTime::HiRes -e 'printf("%.0f", Time::HiRes::time()*1000)' 2>/dev/null || true)"
case "$now_ms" in ''|*[!0-9]*) now_ms="" ;; esac

# `CLAUDE_CODE_ENTRYPOINT` is the ONLY reliable way to tell `claude -p` from an
# interactive TUI — nothing in any hook payload distinguishes them (PR 0h (g),
# confirmed on both hosts). The server uses it to keep headless invocations off
# the panel AND out of the store's per-host session ceiling, which matters:
# 95 of 127 sessions on a sampled mac pro day were headless.
entrypoint="${CLAUDE_CODE_ENTRYPOINT:-}"

# ---------------------------------------------------------------------------
# THE CLAUDE PID (PR 7) — what the reaper needs in order to notice a crash.
#
# `$CLAUDE_PID` is exported into every hook process and equals the claude pid on
# both machines (measured; the presumption that `$PPID` is a wrapper shell
# turned out to be wrong on this hardware — the wrapping shell
# EXECs the script rather than forking). So: trust `$CLAUDE_PID`, but VERIFY
# `comm` before recording it, and keep an ancestor walk as the fallback. The
# verification is not ceremony — a future registration with a pipe or a trailing
# `&` would keep a shell alive and make `$PPID` wrong, and a `CLAUDE_PID` that a
# future CLI stops exporting would otherwise be recorded as an empty string and
# quietly disable the reaper for that host.
#
# ONE `ps` ON THE FIRST EVENT OF A SESSION, AND NONE AFTER THAT. The `ps` does
# double duty: `lstart` is the process START TIME, which is the pid-reuse guard
# the registry entry carries. Field order is `lstart` first because `comm` can
# contain spaces while `lstart` is exactly five whitespace-separated fields.
# `LC_ALL=C` because `lstart`'s month and weekday names are locale-dependent and
# the reaper compares its own reading against this one.
#
# THE STEADY-STATE FAST PATH. This script runs SYNCHRONOUSLY ON THE TOOL PATH —
# PR 0h measured a sleeping `PreToolUse` hook adding its whole duration to every
# tool call — and every event was re-deriving facts that cannot change: one `ps`
# to verify the pid, one `sysctl` for the boot generation, plus `mkdir`, a temp
# write and a `mv`, six processes' worth, on every `PreToolUse` of every session
# on the machine. All of it to write the same three lines the file already
# contains. So: if the entry exists and already names `$CLAUDE_PID`, the facts
# are read back from it with the shell (no fork at all) and the file is `touch`ed
# to refresh the age sweep's clock. Full verification runs on the first event of
# a session and whenever the pid does not match — which is exactly when the facts
# could actually have changed.
# ---------------------------------------------------------------------------
# `${HOME:-}` rather than `$HOME`: this is now read BEFORE the POST is built, and
# `set -u` on an environment with no HOME (a hook process launched from a
# stripped env, and every test harness that spawns this script) would abort the
# script before the event it exists to send. An empty HOME yields an unwritable
# path, which the registry section below already degrades on.
REG_DIR="${CLAUDE_USAGE_REGISTRY_DIR:-${HOME:-}/.local/state/agent-usage/sessions}"
REG_FILE="${REG_DIR}/${sid}"

# `ps` for one pid: echoes "<lstart>|<comm basename>", or nothing.
pid_facts() {
  LC_ALL=C ps -o lstart=,comm= -p "$1" 2>/dev/null | awk '
    NF >= 6 {
      ls = $1 " " $2 " " $3 " " $4 " " $5
      c = $6
      for (i = 7; i <= NF; i++) c = c " " $i
      n = split(c, parts, "/")
      print ls "|" parts[n]
      exit
    }' || true
  # `|| true` is load-bearing, not tidiness: `set -o pipefail` makes this
  # pipeline inherit `ps`'s exit status, and `ps` exits non-zero for a pid that
  # does not exist — which is the ORDINARY case here (a stale `$CLAUDE_PID`, or
  # the top of the ancestor walk). Under `set -e` that status would propagate out
  # of the command substitution and fire the EXIT trap, so the script would
  # silently stop before the POST it exists to send.
}

pid=""
start=""
boot=""
cached=0
cand="${CLAUDE_PID:-}"
case "$cand" in ''|*[!0-9]*) cand="" ;; esac

# The fast path: an existing entry that already names this pid. Read with the
# shell's own `read`, so it costs nothing at all.
#
# WHAT IT TRUSTS, precisely: that `$CLAUDE_PID` matching the pid the entry was
# written about means it is still the same process. The way that could be false
# is a pid recycled onto a NEW claude that resumed the SAME session id — a
# combination that requires the number to come back around within the entry's
# lifetime; the first event of every session, and every pid change, still pays
# for full verification.
if [ -n "$cand" ] && [ -r "$REG_FILE" ]; then
  c_pid=""; c_start=""; c_boot=""
  # `|| [ -n "$line" ]` so a final line with no trailing newline is still read.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      pid=*) c_pid="${line#pid=}" ;;
      start=*) c_start="${line#start=}" ;;
      boot=*) c_boot="${line#boot=}" ;;
    esac
  done <"$REG_FILE" 2>/dev/null
  if [ "$c_pid" = "$cand" ]; then
    pid="$cand"
    start="$c_start"
    boot="$c_boot"
    cached=1
  fi
fi

if [ "$cached" = 0 ] && [ -n "$cand" ]; then
  facts="$(pid_facts "$cand")" || facts=""
  case "$facts" in
    *'|claude') pid="$cand"; start="${facts%|*}" ;;
  esac
fi
if [ "$cached" = 0 ] && [ -z "$pid" ]; then
  # FALLBACK ONLY: walk ancestors until something is `claude`. Depth-bounded —
  # an unbounded walk on a host where nothing is ever `claude` would run one `ps`
  # per level of the process tree, synchronously, on every tool call.
  walk="$PPID"
  depth=0
  while [ -n "$walk" ] && [ "$walk" -gt 1 ] 2>/dev/null && [ "$depth" -lt 6 ]; do
    facts="$(pid_facts "$walk")" || facts=""
    case "$facts" in
      *'|claude') pid="$walk"; start="${facts%|*}"; break ;;
    esac
    walk="$(ps -o ppid= -p "$walk" 2>/dev/null | tr -d ' ' || true)"
    depth=$((depth + 1))
  done
fi

# The payload is BUILT, never forwarded: `prompt`, `tool_input`, `tool_response`,
# `last_assistant_message` and `compact_summary` are all absent by construction.
# Every field is optional to the server, so a CLI that renames or drops one
# degrades to a null rather than to a rejected event.
#
# EVERY FREE-TEXT FIELD IS CAPPED HERE, at the same lengths the server's parser
# caps them to. Selecting scalar fields is not by itself a size bound: a session
# named with a pasted paragraph produced a 5,000-character `session_title` and a
# 5.3 KB body, which the 4 KB ingress refused outright — and the event it
# refused was the `SessionStart`, so the session got no title, no model and no
# row until its next prompt. Capping in the sender means the truncation costs a
# few characters of a label instead of a whole event.
body="$(printf '%s' "$input" | jq -c \
  --arg host "$HOST" \
  --arg event "$evt" \
  --arg entrypoint "$entrypoint" \
  --arg pid "$pid" \
  --arg account "${CLAUDE_USAGE_ACCOUNT:-}" \
  --arg at "$now_ms" '
  def cap($n): if type == "string" then .[0:$n] else null end;
  {
    host: $host,
    sessionId: (.session_id // ""),
    event: $event,
    source: (.source | cap(32)),
    reason: (.reason | cap(32)),
    toolName: (.tool_name | cap(64)),
    # ONE SCALAR OUT OF tool_input, NEVER tool_input ITSELF. The object holds a
    # whole file on a Write, a multi-KB patch on an Edit and the prompt text on
    # a Task; what the panel needs is the one field that says WHICH call this
    # is — the command, the path, the pattern. First alternative that is a
    # string wins, and it is cut to 120 chars HERE as well as on the server, so
    # an oversize one costs a few characters of a label rather than the whole
    # event (see the cap note above).
    #
    # DESCRIPTION FIRST, and it changes exactly one tool in practice. Bash is
    # the only input carrying BOTH a command and a description, so it was the
    # only one reaching the tail as raw shell — an observed row spent its whole
    # cell on `curl -s "http://127.0.0.1:8787/api/live" -o /tmp/live.json -w
    # "http %{ht`, clipped mid-format-string. The description is the model own
    # one-line summary of that call ("Measure /api/live payload composition"),
    # which is what the reader wanted the cell to say. MEASURED, and the first
    # measurement was too small to be worth anything: 157 of 157 across four
    # recent transcripts said "always", while the whole corpus modified since
    # 2026-08-05 says 5,406 of 6,470 — so about ONE BASH CALL IN SIX still has
    # no description and still falls back to the command below. The fallback is
    # not a formality; it is the shape of the tail one row in six.
    # Every other tool is unmoved — Read/Write/Edit have no description (still
    # file_path), Grep/Glob use pattern, WebSearch query, and Task already fell
    # through to description because it has none of the others.
    #
    # NOTE, and it cost four red tests: this jq program is inside a SINGLE
    # QUOTED shell string, so an apostrophe anywhere in these comments ends the
    # program mid-word and the script silently posts nothing at all.
    #
    # AND NEVER INDEXED WITHOUT AN OBJECT CHECK. `.tool_input.command` is a hard
    # jq ERROR when tool_input is a string, an array or a number — jq exits 5,
    # the whole program produces nothing, `body` comes back empty and the script
    # exits WITHOUT POSTING AT ALL. A lost PreToolUse or PostToolUse is not a
    # missing label, it is a corrupted in-tool set: an arm with no clear pins a
    # finished session working for the full age bound, and a clear with no arm
    # is how the set stops converging. `objects` makes a non-object tool_input
    # cost exactly the tail and nothing else.
    toolSummary: (if $event == "PreToolUse" or $event == "PostToolUse"
                     or $event == "PostToolUseFailure"
                  then (((.tool_input | objects) // {}) as $ti
                        | [$ti.description, $ti.command, $ti.file_path,
                           $ti.pattern, $ti.url,
                           $ti.query]
                          | map(select(type == "string")) | first | cap(120))
                  # Gated on the event, not merely on the field being present:
                  # only the three tool hooks are documented to carry
                  # tool_input, and reading it off anything else would be this
                  # script guessing at a payload shape it has not measured.
                  else null end),
    toolUseId: (.tool_use_id | cap(128)),
    agentId: (.agent_id | cap(128)),
    agentType: (.agent_type | cap(64)),
    # `SubagentStop` only — GATED, not merely described as such — and
    # CORROBORATION ONLY: the agent id PR 8 files a finish under is `agent_id`
    # above. ~8% of agents write to a flat project-level path this yields
    # nothing from, which is exactly why it is not the source. Its whole job is
    # a console.warn cross-check, so it is capped at 256 rather than 512: the
    # body has a hard 4 KB ingress limit, every cap here is a CHARACTER count,
    # and a payload of two-byte characters doubles the lot. Paying 512 of that
    # budget for a diagnostic would be the field most likely to push a
    # legitimate SessionStart over the edge.
    agentTranscriptPath: (if $event == "SubagentStop"
                          then (.agent_transcript_path | cap(256))
                          else null end),
    sessionTitle: (.session_title | cap(200)),
    model: (.model | cap(128)),
    cwd: (.cwd | cap(512)),
    # Capped like everything else: it is an ENVIRONMENT VARIABLE, so it is the
    # one field here whose length no CLI payload bounds. All the server does
    # with it is compare it to `sdk-cli`.
    entrypoint: (if $entrypoint == "" then null else ($entrypoint | .[0:32]) end),
    pid: (if $pid == "" then null else ($pid | tonumber) end),
    capturedAt: (if $at == "" then null else ($at | tonumber) end)
  }
  + (if $account == "" then {} else { account: $account[0:16] } end)' 2>/dev/null || true)"
[ -n "$body" ] || exit 0

# ---------------------------------------------------------------------------
# THE BYTE GUARD — because every cap above counts CHARACTERS and the ingress
# counts BYTES.
#
# `jq`s `.[0:n]` slices codepoints. The 4 KB `EVENT_MAX_BYTES` limit is bytes,
# and UTF-8 spends up to 4 of them per codepoint: a body whose caps are all
# respected still measured 4,976 bytes when every field was 3-byte CJK, which
# the ingress answers 413 to — and a 413 is not a truncated label, it is the
# WHOLE EVENT lost. Tightening the individual caps to their 4x worst case would
# have made a Latin-1 `session_title` unreadably short to pay for a payload
# almost nobody sends, so the tightening is conditional instead: measure the
# assembled body, and only when it is genuinely near the limit spend the
# free-text fields down.
#
# 3,800 leaves ~300 bytes of headroom under the 4,096 the server enforces.
# `wc -c` is bytes; `${#body}` would be characters again and defeat the point.
event_body_bytes() { printf '%s' "$1" | wc -c | tr -d ' '; }
if [ "$(event_body_bytes "$body")" -gt 3800 ]; then
  # Round one: the free text, hard. These are labels — a shortened one still
  # says which session and which tool, which is all the panel reads them for.
  shrunk="$(printf '%s' "$body" | jq -c '
    def cut($n): if type == "string" then .[0:$n] else . end;
    .toolSummary = (.toolSummary | cut(40))
    | .sessionTitle = (.sessionTitle | cut(60))
    | .cwd = (.cwd | cut(160))
    | .agentTranscriptPath = (.agentTranscriptPath | cut(80))
  ' 2>/dev/null || true)"
  [ -n "$shrunk" ] && body="$shrunk"
fi
if [ "$(event_body_bytes "$body")" -gt 3800 ]; then
  # Round two: drop the free text entirely. What is left is identity — host,
  # session, event, ids, model — which at 4 bytes per character cannot reach
  # the limit, so this branch always converges. An event with no title beats no
  # event at all: the title arrives with the next one, an in-tool arm that is
  # never cleared does not.
  shrunk="$(printf '%s' "$body" | jq -c '
    .toolSummary = null | .sessionTitle = null | .agentTranscriptPath = null
    | .cwd = (if (.cwd | type) == "string" then (.cwd | .[0:64]) else null end)
  ' 2>/dev/null || true)"
  [ -n "$shrunk" ] && body="$shrunk"
fi

# BACKGROUNDED, unlike capture-needs-attention.sh, because hooks are SYNCHRONOUS
# ON THE TOOL PATH: PR 0h proved it by making a `PreToolUse` hook sleep 2 and
# watching the Pre->Post gap grow from ~60 ms to ~2.45 s. The dashboard is often
# asleep, so an un-backgrounded curl would put its timeout on every tool call.
# `--max-time 1` bounds the child, and stdout/stderr are already /dev/null (see
# the `exec` above), so nothing inherits an open pipe that would keep the CLI
# waiting for this child to finish.
curl -s -o /dev/null --max-time 1 \
  -X POST -H 'content-type: application/json' \
  --data-binary "$body" "$URL" >/dev/null 2>&1 &

# ---------------------------------------------------------------------------
# THE HOST-LOCAL SESSION REGISTRY (PR 7) — the reaper's whole input.
#
# One file per session naming the claude pid that owns it, refreshed on EVERY
# event (so a session already open when the hooks were pasted registers on its
# next one) and deleted on `SessionEnd`. `scripts/reap-sessions.sh` — or the
# dashboard host's in-process sweep — reads it every 60 s and tells the server
# `gone` about the pids that no longer exist. Without it, a `kill -9`'d session
# is invisible: PR 0h measured that it emits no `SessionEnd` at all on either
# machine, and neither does Ctrl-C twice.
#
# NOT UNDER `$TMPDIR`, deliberately: macOS clears per-user temp dirs on reboot,
# so a registry there would be EMPTY exactly when it matters most — the sweep
# would examine nothing, report a clean pass, and leave a screenful of
# pre-reboot sessions on the panel. `~/.local/state` survives the reboot, which
# is what gives the boot-generation field below anything to compare against.
#
# The entry is keyed by SESSION ID, never by pid: `/clear` mints a new session id
# on the SAME claude process (both ids measured on pid 43437), so pid is
# many-to-one over sessions and could not name an entry.
#
# `boot` is `kern.boottime`'s `sec` field. The reaper compares it with a few
# seconds of tolerance and ignores `usec`, which jitters across sleep/wake — a
# changed boot generation makes an entry reap unconditionally, outside the >50%
# safety valve, so a false one is expensive. (The reaper cross-checks a stale
# boot verdict against the pid before honouring it, for exactly that reason.)
# ---------------------------------------------------------------------------
if [ "$evt" = "SessionEnd" ]; then
  # ONLY THE GONE REASONS DELETE THE ENTRY. `SessionEnd` is not one event: PR 6
  # tombstones the record for `clear`, `logout`, `prompt_input_exit` and `other`,
  # and deliberately does NOT for `resume` or `bypass_permissions_disabled` —
  # those sessions are still running, and the process is still there. Deleting on
  # them un-registered a LIVE session from the reaper's only input, which is the
  # one way to make a crash permanently invisible: nothing would re-register it
  # until its next hook event, and a session killed before that never has one.
  # An unknown/absent reason is treated as non-gone, which errs towards keeping
  # an entry the age sweep will clean up anyway.
  reason="$(printf '%s' "$input" | jq -r '.reason // empty' 2>/dev/null || true)"
  case "$reason" in
    clear|logout|prompt_input_exit|other)
      # The session said goodbye, so there is nothing for the reaper to notice.
      # The other deleter is a successful reap; the age sweep backstops both.
      rm -f "$REG_FILE" 2>/dev/null || true
      ;;
  esac
elif [ "$cached" = 1 ]; then
  # The entry is already correct in every field. All that is left is the age
  # sweep's clock — one process instead of six.
  touch "$REG_FILE" 2>/dev/null || true
elif [ -n "$pid" ]; then
  boot="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*[^a-z]sec *= *\([0-9]*\).*/\1/p' || true)"
  if mkdir -p "$REG_DIR" 2>/dev/null; then
    # Written to a temp file and moved into place: the sweep reads this
    # directory concurrently, and a half-written entry is one whose `pid` line
    # may be missing — which the reader would treat as a malformed entry and
    # skip, silently un-registering a live session until its next event.
    tmp="${REG_DIR}/.${sid}.$$"
    {
      printf 'pid=%s\n' "$pid"
      printf 'start=%s\n' "$start"
      printf 'boot=%s\n' "$boot"
    } >"$tmp" 2>/dev/null && mv -f "$tmp" "${REG_DIR}/${sid}" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  fi
fi

exit 0
