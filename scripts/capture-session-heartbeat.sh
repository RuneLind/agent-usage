#!/bin/bash
# Send a LIVE heartbeat for this Claude Code session to the agent-usage dashboard.
#
# Claude Code pipes a JSON blob to the status-line command on every render — about
# every 10 seconds per open session, whether or not that session is doing anything.
# That is the only signal on the machine that says "this session exists right now":
# the transcripts the rest of the pipeline reads only tell you what a session
# already finished, minutes later. This script condenses each blob to ~300 bytes
# and POSTs it to the dashboard's /api/heartbeat, which is what makes the LIVE
# panel possible at all.
#
# Wire it into ~/.claude/statusline.sh exactly like capture-ratelimits.sh — one
# backgrounded line right after `input=$(cat)`, so it adds zero prompt latency:
#
#   printf '%s' "$input" | CLAUDE_USAGE_HEARTBEAT_URL="http://<your-tailscale-ip>:8787/api/heartbeat" \
#     /ABS/PATH/scripts/capture-session-heartbeat.sh >/dev/null 2>&1 &
#
# The `>/dev/null 2>&1` is not tidiness: backgrounding alone leaves the child
# holding the status line's stdout, so an unreachable dashboard stalls the prompt
# for the curl timeout on every render.
#
# `deploy/install-capture-scripts.sh` does that for you and picks the right URL
# for the machine (localhost on the dashboard host, the mini's Tailscale IP from
# the Mac Pro).
#
# `CLAUDE_USAGE_ACCOUNT=work` on that line files the session under the work
# subscription. Unset means personal. See docs/live-hooks.md.
#
# DELIVERY IS BEST-EFFORT AND THAT IS THE DESIGN. A failed POST is dropped on the
# floor — no retry, no spool file, no fallback. A heartbeat is only meaningful for
# the ~10 seconds until the next one, so a queued one has nothing to say by the
# time it arrives; and a file fallback inside ~/.claude/projects/ would ride the
# transcript rsync, where a file rewritten every 10s would keep the push job's
# idle guard permanently un-idle. The dashboard is down => the live panel is empty
# => which is true.
#
# Safe to run anywhere: with no jq, no curl, or no session_id in the blob it exits
# silently having done nothing.
set -euo pipefail

URL="${CLAUDE_USAGE_HEARTBEAT_URL:-http://127.0.0.1:8787/api/heartbeat}"
# Self-throttle. Claude Code's own render cadence is ~10s, so this trims a burst
# of renders (resize, tab switch, several panes) down to roughly one POST. It is
# a stamp file, not a lock: two renders in the same instant can both pass it. The
# server's own per-session throttle is what actually enforces a floor.
MIN_SECONDS="${CLAUDE_USAGE_HEARTBEAT_MIN_SECONDS:-8}"
# The stamp dir MUST live outside ~/.claude/projects/: a file rewritten every 10
# seconds in the synced tree keeps the rsync push job's idle guard from ever
# firing, which is how you accidentally push transcripts around the clock.
#
# Suffixed with the uid because with TMPDIR unset this lands in world-shared
# /tmp: an existing dir owned by another user would make every stamp write fail
# into `|| true`, silently disabling the throttle for good.
STAMP_DIR="${CLAUDE_USAGE_HEARTBEAT_STAMP_DIR:-${TMPDIR:-/tmp}/agent-usage-hb-$(id -u)}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"

command -v jq >/dev/null 2>&1 || exit 0
command -v curl >/dev/null 2>&1 || exit 0

input="$(cat)"
sid="$(printf '%s' "$input" | jq -r '.session_id // empty' 2>/dev/null || true)"
[ -n "$sid" ] || exit 0
# The session id is a uuid; anything else is a torn/hostile blob, and it is about
# to become a path component, so refuse it rather than sanitizing.
case "$sid" in
  *[!A-Za-z0-9._-]*) exit 0 ;;
esac

mkdir -p "$STAMP_DIR" 2>/dev/null || exit 0
stamp="$STAMP_DIR/$sid"
now="$(date +%s)"
if [ -f "$stamp" ]; then
  last="$(cat "$stamp" 2>/dev/null || echo 0)"
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  [ "$((now - last))" -lt "$MIN_SECONDS" ] && exit 0
fi
printf '%s' "$now" > "$stamp" 2>/dev/null || true
# Sweep stamps for sessions that ended a while ago; nothing else ever removes
# them. Gated behind its own marker file so the `find` runs about hourly rather
# than on every accepted beat (~every 10s per open session, on a dir this script
# is the only writer of — there is nothing there that needs finding sooner).
sweep="$STAMP_DIR/.last-sweep"
if [ -z "$(find "$sweep" -mmin -60 2>/dev/null)" ]; then
  : > "$sweep" 2>/dev/null || true
  find "$STAMP_DIR" -maxdepth 1 -type f ! -name ".last-sweep" -mmin +720 -delete 2>/dev/null || true
fi

# Condense. Every numeric field is type-guarded to null rather than defaulted to
# 0: the dashboard renders "unknown" differently from "zero", and a blob missing
# `cost` (API-key auth) genuinely has no spend to report — not $0.00 of it.
#
# contextPct is CONSUMED percent, derived from `remaining_percentage` because
# that is the field Claude Code actually populates; `used_percentage` is the
# fallback. sessionDurationMs is wall clock and advances on every render even
# when idle, so it is an age, never a work signal — the server treats it as such.
body="$(printf '%s' "$input" | jq -c --arg host "$HOST" --arg zmx "${ZMX_SESSION:-}" \
  --arg account "${CLAUDE_USAGE_ACCOUNT:-}" \
  --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
  def n: if type == "number" then . else null end;
  {
    host: $host,
    sessionId: (.session_id // ""),
    cwd: (.workspace.current_dir // .cwd // ""),
    model: (.model.display_name // .model.id // null),
    contextPct: (
      if (.context_window.remaining_percentage | type) == "number"
      then (100 - .context_window.remaining_percentage)
      else (.context_window.used_percentage | n) end
    ),
    # `total_input_tokens` is the field that holds a NUMBER — the same one
    # ~/.claude/statusline.sh reads. `current_usage` is an OBJECT (a per-category
    # breakdown), so `| n` nulled it on every real beat; and summing that
    # breakdown would double-count output tokens rather than fix it.
    contextTokens: (.context_window.total_input_tokens | n),
    sessionCostUSD: (.cost.total_cost_usd | n),
    sessionDurationMs: (.cost.total_duration_ms | n),
    sessionName: (.session_name // null),
    capturedAt: $at
  }
  # The zmx/supacode session this Claude runs inside, from the environment
  # (`$ZMX_SESSION`) — nothing in the status-line blob names it. OMITTED rather
  # than sent as null when there is none: this is the payload every open session
  # sends every ~10s, and absent already means "not under zmx".
  #
  # CAPPED HERE TOO, at the same 64 the server enforces (ZMX_SESSION_RE), and
  # the cap is about the WHOLE BEAT rather than about this one field. This is
  # the only value in the payload that comes from the environment instead of
  # from the status-line blob, so its length is bounded by nothing the CLI
  # controls — and the beat is read behind a byte cap that answers 413 for the
  # ENTIRE body. Without this guard one oversized env var does not cost the
  # attach link, it costs the row: cost, context and state all stop arriving and
  # the session vanishes from the panel. Dropped rather than truncated, for the
  # reason the server drops it — a cut zmx name names some other session.
  + (if $zmx == "" or ($zmx | length) > 64 then {} else { zmxSession: $zmx } end)
  # Omitted when unset, and capped so a stray value cannot cost the whole beat.
  + (if $account == "" then {} else { account: $account[0:16] } end)' 2>/dev/null || true)"
[ -n "$body" ] || exit 0

# --max-time 1: the caller has already backgrounded us, but a hung connection
# would still leave a curl per render lying around until the machine ran out.
curl -s -o /dev/null --max-time 1 \
  -X POST -H 'content-type: application/json' \
  --data-binary "$body" "$URL" 2>/dev/null || true
