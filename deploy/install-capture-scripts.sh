#!/usr/bin/env bash
#
# Wire agent-usage's status-line capture scripts into ~/.claude/statusline.sh.
# HOST-AGNOSTIC — run this on EVERY machine that should feed the dashboard,
# including the dashboard host itself.
#
#   bash deploy/install-capture-scripts.sh
#
# ON A HOST THAT IS NOT THIS DEPLOYMENT'S, say which machine serves the
# dashboard — see the CLAUDE_USAGE_DASHBOARD_* block below the header. The
# value comes from deploy/local.env, and a mismatch fails silently.
#
# WHAT IT WIRES
#   1. capture-ratelimits.sh      -> the account's 5h / weekly usage-limit
#      percentages, which exist ONLY in the status-line blob and never in the
#      transcripts. Feeds the dashboard's Usage-limits gauges.
#   2. capture-session-heartbeat.sh -> a ~300 byte live heartbeat per open
#      session, every ~10s. Feeds the LIVE panel (`/api/live`).
#
# WHAT IT ONLY PRINTS
#   3. capture-needs-attention.sh -> a stamp saying this session is blocked
#      waiting for a human. It is driven by the `Notification` HOOK, not by the
#      status line, and hooks live in ~/.claude/settings.json — a file the user
#      owns, that other tools also write, and that is not ours to rewrite behind
#      their back. So the script is INSTALLED (symlinked) like the others and the
#      registration snippet is PRINTED, with this machine's paths and URL already
#      filled in, for you to paste. Nothing here edits settings.json.
#
# WHY THIS IS ITS OWN SCRIPT: this wiring used to live inside
# enable-telemetry-macpro.sh, which is Mac-Pro-specific by construction (it also
# merges an OTLP env block pointed at the mini). The mini needs the capture
# wiring too, and it needs different transport settings, so the shared part moved
# here and that script now calls into it.
#
# PER-HOST TRANSPORT (the only thing that differs between machines):
#   * The DASHBOARD HOST serves itself — rate-limit snapshots go to the repo's
#     own data/ratelimits/, heartbeats to localhost.
#   * A PUSH-ONLY machine (the Mac Pro: MDM forbids inbound ssh) can't be
#     served from, so its rate-limit snapshot rides the existing transcript rsync
#     via a dir inside ~/.claude/projects/, and its heartbeats POST outbound over
#     Tailscale to the mini. Heartbeats deliberately do NOT ride the rsync: a file
#     rewritten every 10s would keep the push job's idle guard from ever firing.
#
# ALWAYS SYMLINKS, NEVER COPIES: ~/.claude/<script>.sh is a symlink into this
# checkout, so `git pull` updates the captures. That means THE CHECKOUT MUST
# OUTLIVE THE INSTALL — running this from a throwaway clone leaves dangling
# symlinks and a status line that emits an error per render. There is no copy
# fallback; a machine with no persistent checkout is not installable this way.
#
# The status-line wire lines call the CHECKOUT paths directly (not the ~/.claude
# links), so the scripts' own $0-derived repo root is right even before their
# symlink-resolving loops get a say.
#
# A SECOND PROFILE (another Claude subscription, with its own config dir):
#
#   bash deploy/install-capture-scripts.sh --work-profile ~/.claude-work
#
# wires the rate-limit capture alone into THAT profile's status line, writing
# into THAT profile's projects/ dir on every host, the dashboard host included:
# any other dir is the personal account's, and its limit cards would then show
# the work account. It refuses a status line that is shared with, or copied
# from, the personal profile for the same reason. No heartbeat and no hooks: the
# LIVE panel cannot label a session's subscription yet.
#
# Idempotent — safe to re-run. Each wire line has its OWN guard, so adding the
# heartbeat to a machine that already had the rate-limit capture works.
set -euo pipefail

WORK_PROFILE=""
if [ $# -gt 0 ]; then
  if [ "$1" != "--work-profile" ] || [ $# -ne 2 ] || [ ! -d "$2" ]; then
    echo "ERROR: usage: $0 [--work-profile <existing config dir, e.g. ~/.claude-work>]" >&2
    exit 1
  fi
  WORK_PROFILE="$(cd "$2" && pwd)"
  if [ "$WORK_PROFILE" -ef "$HOME/.claude" ]; then
    echo "ERROR: $2 is the personal profile; run this without --work-profile for it." >&2
    exit 1
  fi
fi

# WHICH MACHINE SERVES THE DASHBOARD. There is NO default: the values come
# from deploy/local.env (gitignored; copy deploy/local.env.example) or from the
# environment, and nothing here can infer them.
#
# Getting it wrong is SILENT, which is why these are overridable rather than
# merely documented. The branch below compares `hostname -s` against
# DASHBOARD_HOSTNAME; a machine that does not match is treated as push-only and
# has its heartbeats aimed at MINI_TS_IP. On a host that is in fact serving
# itself, the install then reports four "Linked" lines and two "Wired" lines,
# exits 0, and the LIVE panel stays empty forever, because every beat went to an
# address on someone else's tailnet.
#
#   CLAUDE_USAGE_DASHBOARD_HOSTNAME="$(hostname -s)" \
#     bash deploy/install-capture-scripts.sh          # this machine serves itself
#
#   CLAUDE_USAGE_DASHBOARD_HOSTNAME=my-mini CLAUDE_USAGE_DASHBOARD_IP=100.x.y.z \
#     bash deploy/install-capture-scripts.sh          # a push-only source machine
#
# THE PORT IS A CLIENT-SIDE KNOB ONLY — it says where the dashboard already is,
# it does not put it there. The serving side hardcodes 8787 in five places this
# script renders none of: `make run`, the Makefile's SMOKE_URL, the serve plist,
# DEFAULT_PORT in src/main.ts, and CLAUDE_USAGE_PORT's default in
# scripts/ensure-serve.sh. So on a host serving ITSELF, setting it is a way of
# causing the very failure above rather than avoiding one; it is for a push-only
# machine whose dashboard host is genuinely on another port. See
# docs/live-hooks.md step 1 for the full table and for why ensure-serve.sh is
# the one that turns a partial move into a second server on 8787.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# deploy/local.env supplies the topology, through the one loader all three
# callers share: a NON-EMPTY value in the environment wins over the file, a CR
# from a CRLF file is stripped, and a value that cannot be an address or a node
# name is refused by name.
# shellcheck source=deploy/local-env.sh
. "$REPO/deploy/local-env.sh"
agent_usage_load_local_env "$REPO"
MINI_TS_IP="${CLAUDE_USAGE_DASHBOARD_IP:-}"                    # the dashboard host's Tailscale IP
DASHBOARD_HOSTNAME="${CLAUDE_USAGE_DASHBOARD_HOSTNAME:-}"      # `hostname -s` of the machine serving :8787
DASHBOARD_PORT="${CLAUDE_USAGE_DASHBOARD_PORT:-8787}"  # where it ALREADY listens; see above
if [ -z "$MINI_TS_IP" ] || [ -z "$DASHBOARD_HOSTNAME" ]; then
  echo "ERROR: CLAUDE_USAGE_DASHBOARD_IP and CLAUDE_USAGE_DASHBOARD_HOSTNAME are not set." >&2
  echo "  Put them in $REPO/deploy/local.env (copy deploy/local.env.example) or in the environment." >&2
  echo "  There is no default: a guessed value aims every heartbeat at an address on someone else's tailnet, silently." >&2
  exit 1
fi

HOST="$(hostname -s 2>/dev/null || echo unknown)"
CLAUDE_DIR="${WORK_PROFILE:-${HOME}/.claude}"
STATUSLINE="${CLAUDE_DIR}/statusline.sh"

command -v jq >/dev/null || { echo "ERROR: jq not found. brew install jq" >&2; exit 1; }

if [ "$HOST" = "$DASHBOARD_HOSTNAME" ]; then
  DASHBOARD_BASE="http://localhost:${DASHBOARD_PORT}"
  # Empty => capture-ratelimits.sh uses its repo default (data/ratelimits/),
  # which this machine's own server reads directly.
  RL_DIR=""
else
  DASHBOARD_BASE="http://${MINI_TS_IP}:${DASHBOARD_PORT}"
  RL_DIR="${HOME}/.claude/projects/.claude-usage-ratelimits"
fi
[ -z "$WORK_PROFILE" ] || RL_DIR="${WORK_PROFILE}/projects/.claude-usage-ratelimits"
HEARTBEAT_URL="${DASHBOARD_BASE}/api/heartbeat"
ATTENTION_URL="${DASHBOARD_BASE}/api/attention"
EVENT_URL="${DASHBOARD_BASE}/api/event"

echo "Host: ${HOST}"
if [ -z "$WORK_PROFILE" ]; then
echo "  heartbeat  -> ${HEARTBEAT_URL}"
echo "  attention  -> ${ATTENTION_URL}  (hook — printed, not installed)"
echo "  events     -> ${EVENT_URL}      (hooks — printed, not installed)"
fi
echo "  ratelimits -> ${RL_DIR:-<repo default: data/ratelimits/>}"
echo

mkdir -p "$CLAUDE_DIR"

# ---------------------------------------------------------------------------
# Install (symlink into the checkout when there is one).
# ---------------------------------------------------------------------------
install_script() {
  local src="$1" dst="$2"
  if [ ! -f "$src" ]; then
    echo "WARNING: ${src} not found — run this from an agent-usage checkout." >&2
    return 1
  fi
  # Always a symlink into the checkout, so `git pull` updates the capture. Never
  # a copy: a frozen copy is how you get a machine silently running last
  # quarter's capture script. The cost is that the checkout must stay put.
  ln -sfn "$src" "$dst"
  echo "Linked ${dst} -> ${src}"
  return 0
}

RL_SRC="${REPO}/scripts/capture-ratelimits.sh"
HB_SRC="${REPO}/scripts/capture-session-heartbeat.sh"
AT_SRC="${REPO}/scripts/capture-needs-attention.sh"
EV_SRC="${REPO}/scripts/capture-hook-event.sh"
RL_DST="${CLAUDE_DIR}/capture-ratelimits.sh"
HB_DST="${CLAUDE_DIR}/capture-session-heartbeat.sh"
AT_DST="${CLAUDE_DIR}/capture-needs-attention.sh"
EV_DST="${CLAUDE_DIR}/capture-hook-event.sh"

if [ -z "$WORK_PROFILE" ]; then
install_script "$RL_SRC" "$RL_DST" || true
install_script "$HB_SRC" "$HB_DST" || true
install_script "$EV_SRC" "$EV_DST" || true
# Installed even though nothing here wires it: the hook snippet below points at
# the CHECKOUT path, so the link is for symmetry and for anyone who registers
# the hook by hand against ~/.claude/. Its own `ln -sfn` is the idempotence
# guard — re-running just re-points the link.
install_script "$AT_SRC" "$AT_DST" || true
echo "NOTE: those are SYMLINKS into ${REPO} — that checkout must stay where it is."
fi

# ---------------------------------------------------------------------------
# Wire into the status line. Both lines go right after `input=$(cat)` (so $input
# is set) and are backgrounded (so neither adds latency to the prompt).
#
# The lines invoke the CHECKOUT paths, not the ~/.claude symlinks: capture-
# ratelimits.sh derives its repo root (and therefore where snapshots land) from
# $0, and going through the link used to make that root $HOME — snapshots into
# ~/data/ratelimits/, which the server never reads.
#
# Both are `>/dev/null 2>&1 &`. Backgrounding alone is not enough: an inherited
# stdout keeps the status line's own pipe open until the child exits, so an
# unreachable dashboard (normal — the mini sleeps) stalls the prompt for the
# curl timeout on every render.
# ---------------------------------------------------------------------------
if [ -n "$RL_DIR" ]; then
  RL_LINE="printf '%s' \"\$input\" | CLAUDE_USAGE_RATELIMITS_DIR=\"${RL_DIR}\" \"${RL_SRC}\" >/dev/null 2>&1 &"
else
  RL_LINE="printf '%s' \"\$input\" | \"${RL_SRC}\" >/dev/null 2>&1 &"
fi
HB_LINE="printf '%s' \"\$input\" | CLAUDE_USAGE_HEARTBEAT_URL=\"${HEARTBEAT_URL}\" \"${HB_SRC}\" >/dev/null 2>&1 &"

# A machine with no status line still needs the HOOKS block — they are
# registered in settings.json and have nothing to do with the status line. So
# this branch skips the wiring and falls through to the print, rather than
# exiting: on a first-install host (the mac pro is one) exiting here would have
# hidden the entire point of this PR behind a missing file.
HAVE_STATUSLINE=1
if [ ! -f "$STATUSLINE" ]; then
  HAVE_STATUSLINE=0
  echo "NOTE: no ${STATUSLINE} found. Create one that reads the status-line JSON, e.g.:" >&2
  echo "  input=\$(cat)" >&2
  echo "  ${RL_LINE}" >&2
  [ -n "$WORK_PROFILE" ] || echo "  ${HB_LINE}" >&2
fi

if [ "$HAVE_STATUSLINE" = 1 ]; then
# Follow a symlinked status line to the real file before rewriting it. The
# awk-to-tmp + `mv` below replaces whatever path it is handed with a regular
# file, which for a dotfiles-managed ~/.claude/statusline.sh means quietly
# detaching it from the dotfiles repo. Resolve, then write through.
# (Loop, not `readlink -f`: macOS's readlink has no -f.)
while [ -L "$STATUSLINE" ]; do
  _t="$(readlink "$STATUSLINE")"
  case "$_t" in
    /*) STATUSLINE="$_t" ;;
    *) STATUSLINE="$(dirname "$STATUSLINE")/$_t" ;;
  esac
done
echo "Status line: ${STATUSLINE}"

if [ -n "$WORK_PROFILE" ]; then
  if [ "$STATUSLINE" -ef "${HOME}/.claude/statusline.sh" ]; then
    echo "ERROR: that is the same file as the personal profile's status line. Give ${WORK_PROFILE} a copy of its own, without the agent-usage lines." >&2
    exit 1
  fi
  # Matched on the profile's own dir name, so a line spelled with \$HOME passes.
  if grep 'capture-ratelimits\.sh' "$STATUSLINE" | grep -v '^[[:space:]]*#' \
    | grep -qvF "/$(basename "$WORK_PROFILE")/projects/.claude-usage-ratelimits"; then
    echo "ERROR: ${STATUSLINE} already captures into another dir, so this account's limits reach the personal cards. Remove its capture-ratelimits.sh line and run this again." >&2
    exit 1
  fi
fi

backed_up=0
backup_once() {
  [ "$backed_up" = 1 ] && return 0
  cp "$STATUSLINE" "${STATUSLINE}.bak.$(date +%Y%m%d%H%M%S)"
  backed_up=1
}

# Each capture gets its OWN grep guard against its OWN script name — a machine
# that already had the rate-limit wiring must still pick up the heartbeat line.
wire() {
  local marker="$1" comment="$2" line="$3"
  if grep -q "$marker" "$STATUSLINE"; then
    echo "Status line already calls ${marker} — leaving it as-is."
    return 0
  fi
  # Both idioms are in the wild: `input=$(cat)` and `input="$(cat)"`.
  if ! grep -qE 'input="?\$\(cat\)"?' "$STATUSLINE"; then
    echo "NOTE: ${STATUSLINE} doesn't use \`input=\$(cat)\` — add this after you read stdin:" >&2
    echo "  ${line}" >&2
    return 0
  fi
  backup_once
  awk -v line="$line" -v comment="$comment" '
    { print }
    !inserted && /input="?\$\(cat\)"?/ {
      print ""
      print comment
      print line
      inserted = 1
    }
  ' "$STATUSLINE" > "${STATUSLINE}.tmp" && mv "${STATUSLINE}.tmp" "$STATUSLINE"
  # awk > tmp > mv yields a plain 0644 file; Claude Code silently renders NOTHING
  # if the status line isn't executable, so restore the bit every time.
  chmod +x "$STATUSLINE"
  echo "Wired ${marker} into ${STATUSLINE}."
}

wire "capture-ratelimits.sh" \
  "# agent-usage: capture the rate-limit snapshot for the dashboard (backgrounded)." \
  "$RL_LINE"
[ -n "$WORK_PROFILE" ] || wire "capture-session-heartbeat.sh" \
  "# agent-usage: send this session's live heartbeat to the dashboard (backgrounded)." \
  "$HB_LINE"

[ "$backed_up" = 1 ] && echo "(backup of the previous status line saved alongside it)"
fi  # HAVE_STATUSLINE

if [ -n "$WORK_PROFILE" ]; then
  echo "Done. ${CLAUDE_DIR}/settings.json must name this status line, not the personal one."
  exit 0
fi

# ---------------------------------------------------------------------------
# The needs-attention HOOK: printed, never applied.
#
# ~/.claude/settings.json is user-owned and shared with every other tool that
# writes it; a merge done by this script would eventually clobber someone's
# hooks block. Printing the exact snippet, with this machine's absolute path and
# URL already substituted, is the whole job — the paste is a decision the person
# running it gets to make.
#
# Idempotence, such as it is: if a `capture-needs-attention.sh` command is
# already in settings.json we say so and print nothing to paste.
# ---------------------------------------------------------------------------
SETTINGS="${CLAUDE_DIR}/settings.json"
# The script path is SINGLE-quoted inside the command string. Claude Code runs a
# hook command through a shell, so a double-quoted path containing `$` or a
# backtick — legal in a checkout directory name — would expand there and invoke
# something else entirely (usually nothing, silently). Single quotes suppress
# every expansion; the `'\''` dance below is how a literal single quote survives
# inside them, and the JSON escaping still runs on top.
AT_SRC_SQ="'$(printf '%s' "$AT_SRC" | sed "s/'/'\\\\''/g")'"
AT_COMMAND="CLAUDE_USAGE_ATTENTION_URL=\"${ATTENTION_URL}\" ${AT_SRC_SQ}"
# The `Notification` event is not only requests — it also fires `agent_completed`
# and `auth_success`, and a stamp for one of those turns a WORKING session red,
# sort-first and unfoldable for half an hour. The matcher therefore names the
# request-shaped types explicitly (exact alternation, which is the CLI's fast
# path), and capture-needs-attention.sh re-checks the type itself so a loosened
# matcher can't restore the failure.
AT_MATCHER="permission_prompt|idle_prompt|agent_needs_input|worker_permission_prompt|elicitation_dialog|elicitation_url_dialog"

# The hook-event registration set (live-agents v2, PR 6). Ten events, one
# script, one endpoint. `PermissionDenied` is deliberately NOT here: it was
# registered on both machines during PR 0h and fired zero times on either,
# including across two deliberately denied tool calls — it does not exist in
# 2.1.220. `PostCompact` IS here: it fired on the mini and not on the mac pro's
# probe, so the compaction chip is cleared by it OR by SessionStart{compact} OR
# by the next Stop, belt and braces.
EV_SRC_SQ="'$(printf '%s' "$EV_SRC" | sed "s/'/'\\\\''/g")'"
EV_COMMAND="CLAUDE_USAGE_EVENT_URL=\"${EVENT_URL}\" ${EV_SRC_SQ}"
# An ARRAY, not a space-separated string: the loop below wants these as ten
# separate words, and getting them that way by unquoted word splitting is both
# an SC2086 finding and a real hazard — a glob character in the list would be
# expanded against the working directory on its way into `set --`.
EV_EVENTS=(SessionStart UserPromptSubmit PreToolUse PostToolUse PostToolUseFailure Stop SubagentStop SessionEnd PreCompact PostCompact)

json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

echo
if [ -f "$SETTINGS" ] && grep -q "capture-needs-attention.sh" "$SETTINGS" \
  && grep -q "capture-hook-event.sh" "$SETTINGS"; then
  # The tilde is DISPLAY TEXT — this line names the file to a human, it does not
  # address it (the check above uses "$SETTINGS", which is already absolute), so
  # SC2088's "use $HOME" would only make the message longer and machine-specific.
  # shellcheck disable=SC2088
  echo "~/.claude/settings.json already registers both hook scripts — nothing to paste."
else
  echo "HOOKS — paste this into ${SETTINGS} yourself."
  echo "(Not applied automatically: hooks config is yours, and this script does not"
  echo " rewrite a file other tools also write. Merge it into an existing \"hooks\""
  echo " block rather than replacing one.)"
  echo
  echo "  \"hooks\": {"
  echo "    \"Notification\": ["
  echo "      {"
  echo "        \"matcher\": \"${AT_MATCHER}\","
  echo "        \"hooks\": ["
  echo "          { \"type\": \"command\", \"command\": \"$(json_escape "$AT_COMMAND")\" }"
  echo "        ]"
  echo "      }"
  echo "    ],"
  # One entry per event, each with an empty matcher: only the tool hooks take a
  # matcher at all, and `""` there means "every tool", which is what the in-tool
  # set needs — a set that misses one tool's arms never empties.
  n=0
  set -- "${EV_EVENTS[@]}"
  total=$#
  for e in "$@"; do
    n=$((n + 1))
    sep=","
    [ "$n" = "$total" ] && sep=""
    echo "    \"${e}\": ["
    echo "      {"
    echo "        \"matcher\": \"\","
    echo "        \"hooks\": ["
    echo "          { \"type\": \"command\", \"command\": \"$(json_escape "$EV_COMMAND")\" }"
    echo "        ]"
    echo "      }"
    echo "    ]${sep}"
  done
  echo "  }"
  echo
  echo "Claude Code HOT-RELOADS settings.json into running sessions (measured in"
  echo "PR 0h — a session started 8 minutes earlier began emitting immediately), so"
  echo "the paste arms sessions that are already open as well as future ones."
  echo "An UNPASTED host is not broken: its sessions fall back to the inference"
  echo "layer and the panel labels them, but idle sessions will vanish at 15 min."
fi

echo
# ---------------------------------------------------------------------------
# The PID REAPER (PR 7): a launchd job on a push-only host, in-process on the
# dashboard host. Printed rather than installed, for the same reason the hooks
# block is — a LaunchAgent is the user's to load.
# ---------------------------------------------------------------------------
if [ "$HOST" = "$DASHBOARD_HOSTNAME" ]; then
  echo "REAPER: this is the dashboard host — \`serve\` sweeps the session registry"
  echo "in-process every 60 s. Nothing to install; restart the server to pick it up."
else
  echo "REAPER — install the launchd job that notices sessions that died without"
  echo "saying so (kill -9 and Ctrl-C emit no SessionEnd on either machine):"
  echo "  mkdir -p ~/Library/Logs/agent-usage"
  # The IP and port are PASSED, not looked up again. `make render-hand-plists` reads
  # deploy/local.env or the environment, and this script has already resolved
  # which -- so handing it the value works on a host that has the file and on
  # one that was given the values explicitly.
  echo "  (cd ${REPO} && CLAUDE_USAGE_DASHBOARD_IP=${MINI_TS_IP} CLAUDE_USAGE_DASHBOARD_PORT=${DASHBOARD_PORT} make render-hand-plists)"
  echo "  cp ${REPO}/deploy/rendered/com.rune.agent-usage-reap.plist ~/Library/LaunchAgents/"
  echo "  launchctl bootstrap gui/\$(id -u) ~/Library/LaunchAgents/com.rune.agent-usage-reap.plist"
  echo "  launchctl kickstart -k gui/\$(id -u)/com.rune.agent-usage-reap"
  echo "TWO paths inside that plist are hardcoded and may need editing:"
  echo "  - the checkout path, if it is not ${REPO} (the job runs"
  echo "    scripts/reap-sessions.sh out of a clone, so one must be present here)"
  echo "  - StandardOutPath/StandardErrorPath, which say /Users/rune/Library/Logs/..."
  echo "    literally; under any other account edit them to \$HOME. (Same for the"
  echo "    push plist, which hardcodes the same log paths.)"
  echo "It reads ~/.local/state/agent-usage/sessions/, which the hooks block above"
  echo "is what fills — so paste that first or the reaper sweeps an empty dir."
fi

echo
echo "Done. The status line re-reads on every render — no restart needed."
if [ "$HOST" = "$DASHBOARD_HOSTNAME" ]; then
  echo "Confirm live sessions appear:  curl -s localhost:${DASHBOARD_PORT}/api/live | jq"
else
  echo "Confirm on the dashboard host: curl -s localhost:${DASHBOARD_PORT}/api/live | jq '.hosts[].host'"
fi
echo "If a host shows up under its RAW hostname (e.g. \"${HOST}\"), add it to"
echo "claude-usage.json's hostAliases on the dashboard host and restart the server."
