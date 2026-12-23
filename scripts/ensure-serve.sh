#!/usr/bin/env bash
# Start the dashboard if it is not already running — the "auto-start" answer
# for a machine that doesn't want a resident launchd/systemd job: register this
# as a Claude Code `SessionStart` hook and the dashboard comes up with the
# first session of the day instead of running around the clock.
#
# ~/.claude/settings.json — APPEND to the existing "SessionStart" array. Anyone
# who followed this README already has capture-hook-event.sh registered there,
# and a pasted-whole "SessionStart": [...] would replace it, silently ending
# event capture on that machine. The array takes both:
#
#     "SessionStart": [
#       { "hooks": [ { "type": "command",
#           "command": "CLAUDE_USAGE_EVENT_URL=\"http://localhost:8787/api/event\" '<CHECKOUT>/scripts/capture-hook-event.sh'" } ] },
#       { "hooks": [ { "type": "command",
#           "command": "<CHECKOUT>/scripts/ensure-serve.sh" } ] }
#     ]
#
# Idempotent by construction: if the port already answers, this is a ~10ms probe
# and nothing else. Nothing here ever STOPS the server — sessions ending is not
# a signal the dashboard should go away (the whole point is looking at it after
# the fact). Stop it with `kill $(cat <state>/ensure-serve.pid)` or keep using
# the launchd job on hosts that have one — on those hosts this script reduces
# to the probe, sees the port answering, and exits.
#
# ############################################################################
# # THE EXIT-CODE INVARIANT. THIS SCRIPT MUST ALWAYS EXIT 0.                 #
# ############################################################################
#
# Same contract as capture-hook-event.sh, for the same incident-shaped reason:
# hooks that exit non-zero surface as errors in every session on the machine,
# and a `SessionStart` hook's STDOUT IS INJECTED INTO THE MODEL'S CONTEXT — a
# stray "already running" line here becomes a sentence the model reads at the
# top of every conversation. So: trap-exit-0, and silence both streams before
# the body can print a byte. test/ensure-serve.test.ts holds both halves.
#
# Tunables (env, all optional):
#   CLAUDE_USAGE_PORT      port to probe and serve on          (default 8787)
#   CLAUDE_USAGE_INTERVAL  serve's re-ingest interval, minutes (default 5)
#   CLAUDE_USAGE_BUN       bun binary                          (default: PATH, then ~/.bun/bin/bun)
#   CLAUDE_USAGE_HOST      bind address, or a comma list       (UNSET: 127.0.0.1, loopback only —
#                                                               set 0.0.0.0 to serve every interface,
#                                                               or 127.0.0.1,<tailscale ip> to reach
#                                                               that one network and no other. Each
#                                                               element is trimmed and `*` becomes
#                                                               0.0.0.0; SET to a value that names
#                                                               no address — `""` included —
#                                                               starts no server at all.)

trap 'exit 0' EXIT
exec >/dev/null 2>&1

# This checkout, from this script's own location — the hook registration is an
# absolute path, so $0's directory is reliable in a way the cwd never is.
#
# Parameter expansion rather than `dirname`, and the `src/main.ts` check rather
# than trusting `cd`: with `dirname` off PATH the substitution came back empty,
# `cd "/.."` SUCCEEDED, and `|| exit 0` never fired — every session then spawned
# `bun run //src/main.ts`, which cannot start, leaving a pidfile pointing at a
# corpse. Silent, permanent, and invisible behind the exit-code invariant.
# Follow symlinks first: registering `~/bin/agent-usage-serve -> <checkout>` is
# an obvious thing to do, and BASH_SOURCE is the path as invoked, so without
# this the guard below fires and the hook is a silent no-op forever.
_self="${BASH_SOURCE[0]}"
# Bounded: a slashless self-referential link (`x -> x`) resolves to itself and
# would spin here forever, and a hook that HANGS is worse than one that no-ops.
_hops=0
while [ -L "$_self" ] && [ "$_hops" -lt 40 ]; do
  _hops=$((_hops + 1))
  _link="$(readlink "$_self")" || break
  case "$_link" in
    /*) _self="$_link" ;;
    # Relative target: resolve against the link's own directory — but only if it
    # has one. `${_self%/*}` returns the whole string when there is no slash in
    # it, which would have built `ensure-serve.sh/<target>`.
    *) case "$_self" in
      */*) _self="${_self%/*}/$_link" ;;
      *) _self="$_link" ;;
    esac ;;
  esac
done
_dir="${_self%/*}"
[ "$_dir" = "$_self" ] && _dir="."
# `CDPATH=`: the argument is relative and does not start with `./`, so an
# exported CDPATH — and hooks inherit the user's shell env — makes `cd` land in
# a decoy directory instead. Measured: a decoy containing `scripts/` won.
REPO="$(CDPATH='' cd "$_dir/.." && pwd)" || exit 0

# State + logs live OUTSIDE the repo (same reasoning as the Makefile's LOGDIR:
# a `git clean` or a moved checkout must not eat them): the platform's per-user
# log dir on macOS, XDG state dir elsewhere.
case "$(uname -s)" in
  Darwin) STATE="$HOME/Library/Logs/agent-usage" ;;
  *) STATE="${XDG_STATE_HOME:-$HOME/.local/state}/agent-usage" ;;
esac
mkdir -p "$STATE" || exit 0

# If this does not look like the checkout, we have guessed wrong; do nothing —
# but SAY SO in the log first. Exiting silently here is the same shape as every
# other bug this script has had: correct behaviour, permanently invisible.
#
# Truncating write to a file of its own, not an append to the error log: this
# fires on EVERY SessionStart for as long as the misconfiguration lasts, so
# appending would trade silent-forever for grow-forever. One line, always the
# current one.
if [ ! -f "$REPO/src/main.ts" ]; then
  # Timestamped, because a truncating log is indistinguishable from a stale one
  # without it: a line left over from a misconfiguration fixed last month reads
  # exactly like a live complaint from this session.
  echo "$(date '+%Y-%m-%d %H:%M:%S') ensure-serve: $REPO does not look like the checkout (no src/main.ts); doing nothing" \
    >"$STATE/ensure-serve.guard.log"
  exit 0
fi

PORT="${CLAUDE_USAGE_PORT:-8787}"

# The bind address, and where to probe for it. These must be the same place, or
# the script starts a server it then cannot see and starts another next session
# (CLAUDE_USAGE_HOST=::1 bound v6-only while the probe asked v4).
#
# `*` is normalised to 0.0.0.0 rather than passed through: the probe accepted it
# as a wildcard but `Bun.serve({hostname:"*"})` THROWS, so it used to mean spawn
# a bun that dies, every session, forever — with the pidfile left on the corpse.
# A comma list binds one listener per address in one process (`--host a,b`), so
# both of those normalisations have to run PER ELEMENT and the whole list is
# rebuilt from what survives. Exact-match versions of them re-armed the two bugs
# this block exists to prevent: `*,<tailscale ip>` reached Bun.serve verbatim and
# threw, and serve's own `parseHostList` trims blanks and whitespace that this
# script would otherwise carry into the probe URL — so the probe asked
# `http:// 127.0.0.1:8787/`, never answered, and this script answers "nothing is
# listening" by spawning a second server on a port that already has one.
BIND_HOST=""
IFS=',' read -r -a _hosts <<<"${CLAUDE_USAGE_HOST:-}"
for _h in "${_hosts[@]}"; do
  _h="${_h#"${_h%%[![:space:]]*}"}"   # ltrim
  _h="${_h%"${_h##*[![:space:]]}"}"   # rtrim
  [ -z "$_h" ] && continue
  [ "$_h" = "*" ] && _h="0.0.0.0"
  BIND_HOST="${BIND_HOST:+$BIND_HOST,}$_h"
done
# UNSET MEANS LOOPBACK, passed explicitly although it is now `serve`'s own
# default too. Every other way to start an unattended
# dashboard already resolves to 127.0.0.1: `make install-serve` renders it into
# the LaunchAgent and the systemd unit, and `make run` binds `$SERVE_HOST`,
# which defaults the same way (#151). This path did not, and it is the one that
# runs unattended on hosts with no service manager at all — a container, WSL1,
# any Linux box that never installed the unit — so it was the copy MOST likely
# to be forgotten and the only one that served every interface.
#
# What that exposed is not a detail: `data/usage.db` holds verbatim prompt text,
# tool inputs and tool results, and the server has no authentication. Binding
# every interface publishes it to the whole LAN of whoever registers the hook.
#
# The escape hatch is unchanged and explicit — CLAUDE_USAGE_HOST=0.0.0.0 (or a
# comma list naming a Tailscale address, which is the better answer) still
# widens. What changes is which direction you get by saying nothing.
if [ -z "${CLAUDE_USAGE_HOST+x}" ]; then
  BIND_HOST="127.0.0.1"
fi

# SET BUT NAMING NOTHING is refused here, not widened. `,` and a stray space
# survive the loop as nothing; `""` never enters it at all (measured: `read -a`
# on an empty line leaves a ZERO-element array, not one empty element). Either
# way $BIND_HOST ends up empty, which `startServer` refuses outright. Refusing
# here saves spawning a bun that can only die, every session, and the line is
# what keeps it from being silent.
# `+x`, not `:-`: the latter collapses UNSET and SET-TO-EMPTY into the same
# empty string, so `CLAUDE_USAGE_HOST=` skipped this guard and took the widening
# branch it exists to close. Set-ness is the question; emptiness is the answer.
if [ -n "${CLAUDE_USAGE_HOST+x}" ] && [ -z "$BIND_HOST" ]; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') ensure-serve: CLAUDE_USAGE_HOST=\"$CLAUDE_USAGE_HOST\" names no address; doing nothing" \
    >"$STATE/ensure-serve.guard.log"
  exit 0
fi

# serve reports the FIRST address as its url, so that is the one to probe: they
# must be the same place, per the paragraph above.
PROBE_HOST="${BIND_HOST%%,*}"
PROBE_HOST="${PROBE_HOST:-127.0.0.1}"
case "$PROBE_HOST" in
  0.0.0.0 | "::") PROBE_HOST="127.0.0.1" ;;
esac
# curl needs a bracketed literal for IPv6; /dev/tcp takes it bare.
case "$PROBE_HOST" in
  *:*) URL_HOST="[$PROBE_HOST]" ;;
  *) URL_HOST="$PROBE_HOST" ;;
esac

# Fast path: something already answers on the port — the launchd job, a manual
# `make run`, or a previous invocation of this script. Done.
#
# The question is "is anything LISTENING", not "is it healthy": we are deciding
# whether to spawn a second server, and a second one would lose the bind anyway.
# So no `curl -f` — a dashboard mid-startup answering 500 is up, and treating it
# as down bought a doomed spawn and a pidfile pointing at the corpse. And curl
# is a fallback, not a requirement: slim Linux images ship without it, where the
# old `command -v curl || exit 0` made this hook a permanent silent no-op — the
# one failure mode the exit-code invariant guarantees nobody ever sees. bash's
# own /dev/tcp needs no binary at all.
#
# `--noproxy '*'`: curl has no implicit proxy bypass for loopback, so with
# http_proxy set (hooks inherit the user's shell env) the probe went to the
# proxy, and a proxy's own 502 for the dead port reads as exit 0 — "port is up",
# forever, on a machine where the dashboard never starts. `-f` used to mask that
# by accident. Ask the loopback address, always.
#
# `-q`: ignore ~/.curlrc. A user's `fail` line there puts `-f` back and restores
# that bug — measured, a live server answering 500 read as exit 22, "down".
probe() {
  if command -v curl >/dev/null; then
    curl -q -s -m 2 --noproxy '*' -o /dev/null "http://$URL_HOST:$PORT/"
  else
    (exec 3<>"/dev/tcp/$PROBE_HOST/$PORT")
  fi
}
probe && exit 0

# A start from a moment ago may not have reached its bind yet. The pidfile
# covers that window; a dead pid means a stale file to drop.
#
# BEST-EFFORT, NOT A MUTEX. What makes that acceptable is NOT what the first two
# versions of this comment claimed, both of which were wrong:
#
#  - "serve ingests for minutes before binding" — no. The ingest timer is armed
#    after `Bun.serve` (src/server.ts).
#  - "so the port is claimed within milliseconds of process start" — also no.
#    `serve()` calls `openStore()` BEFORE `startServer()` (src/main.ts), and
#    openStore runs the migrations. Measured on a 534 MB copy of the production
#    DB: 841 ms to bind with five migrations pending, ~20 ms with none. The
#    pending case is the state right after a deploy — exactly when the port is
#    most likely to be quiet and several sessions to race.
#
# What actually holds the line is one level down: every migration in store.ts
# runs in `BEGIN IMMEDIATE` and re-checks user_version under the write lock,
# with `busy_timeout = 60000`. Verified by running eight concurrent `serve`
# processes against a copy of the production DB with all five migrations
# pending: all eight reported migrating, one won the bind and seven died
# EADDRINUSE, and afterwards integrity_check was ok, user_version 5, row counts
# and the host histogram unchanged. A losing process is not inert, though — it
# can win the write lock and run a cursor-reset migration before it dies at
# bind, so this is safe given today's migration list rather than structurally.
# A migration that ever holds the lock past busy_timeout would take the WINNER
# down too, not just the losers.
#
# So: keep the redundant spawns rare (the re-probe below does most of that
# work), and do not pretend shell can make them impossible.
#
# Measured, 8 concurrent sessions x 40 rounds: from a clean state, one spawn
# every round locally — and then 2 on the first CI run, which is the honest
# answer. A session can read the pidfile while it holds the winner's own $$, and
# if the winner's shell exits before that read is judged, the claim looks stale.
# From a *stale* pidfile, 1-4 — the sessions read the
# dead pid at the same moment, then diverge across the ~10ms external forks it
# takes to replace it, and each concludes on its own that nothing is running.
# Three shapes were tried and measured (rename-and-verify 15/40 rounds
# over-spawning, atomic-replace 36/40, claim-read-back 31/40, plain 32/40);
# none of them is a compare-and-swap, which is what would actually be needed.
# A fourth — probe AGAIN after winning the claim, on the theory that the session
# ahead of us has bound by then — was built and measured too: 34 spawns vs 36
# over 15 rounds of 8, against a stub that really binds. It does not work,
# because the racers arrive within ~10 ms of each other and bun needs tens of ms
# (hundreds, with migrations pending) to reach its bind. Do not try it again.
# So this stays the simple one.
#
# `read`, not `cat`, only because it cannot fail for want of a binary. Note it
# returns non-zero on a final line with no newline while still assigning, hence
# testing $pid rather than read's status.
#
# `kill -0` alone asks only whether SOME process owns that number. The pidfile
# outlives a reboot, after which the pid is very likely recycled onto an
# unrelated daemon — quiet port plus an "alive" pid is a hook that never starts
# the dashboard again, silently, forever. So check what the process actually is
# where `ps` exists; where it does not, liveness is all there is to go on.
# Two shapes count as ours, because the pidfile holds two things over its life:
# the server once it is spawned, and — for the instant between the claim and the
# spawn — this script's own pid. Accepting only the server made a concurrent
# session read the claim, judge it foreign, break the lock and spawn a second
# server (2 spawns from 8 sessions, in the concurrency tests below).
alive() {
  # pid 0 is the process group, which `kill -0` happily accepts; the ps lookup
  # then returns nothing and saves us by accident. Reject it on purpose.
  [ "$1" -gt 1 ] || return 1
  kill -0 "$1" || return 1
  command -v ps >/dev/null || return 0
  # Both the resolved path and the path as invoked. `ps` reports argv, which
  # holds whatever was handed to bash, so under the symlinked registration the
  # README advertises the two DIFFER: a sibling session's claim shows up as
  # `/bin/bash ~/bin/agent-usage-serve` while $_self is the resolved path in the
  # checkout. Without BASH_SOURCE here that claim reads as foreign, gets broken,
  # and BOTH sessions spawn — measured 5/5 claim-broken against 5/5 deferred, and
  # 2 servers against 1 in the concurrent form. Do not remove it.
  case "$(ps -o command= -p "$1")" in
    *"$REPO/src/main.ts"* | *"$_self"* | *"${BASH_SOURCE[0]}"*) return 0 ;;
    *) return 1 ;;
  esac
}

PIDFILE="$STATE/ensure-serve.pid"
pid=""
read -r pid <"$PIDFILE"
[ -n "$pid" ] && [[ "$pid" =~ ^[0-9]+$ ]] && alive "$pid" && exit 0

# Drop a stale file, and ONLY a stale one. The `rm -f` this replaces ran
# unconditionally — including when the file merely did not exist yet — so a
# session could delete the claim another had just made and both would spawn.
# That was the clean-state explosion: 10 concurrent hooks x 25 rounds gave 80
# spawns where 25 were expected.
#
# RE-READ BEFORE DELETING, because "stale" was decided about a value we read
# EARLIER and the file is not ours. The pidfile holds two things over its life —
# the winner's own script pid between the claim and the spawn, then the server's
# — and the swap happens as that script exits. A session that read the first
# value therefore judges liveness of a pid that is dying by design, and the
# unconditional delete then removed the SERVER's valid claim. Traced, 8
# concurrent sessions:
#
#   970 READ=[972]                              # 972's claim, its own script pid
#   972 SPAWNED child=1017                      # file now holds the server
#   970 STALE-RM pid=[972] file_now=[1017]      # deletes a claim it never read
#   973 SPAWNED child=1034                      # ...and a second server starts
#
# So: if the file no longer holds what we judged, someone has claimed since and
# it is not ours to touch — defer, which is what a loser does anyway. This is
# not a compare-and-swap and does not pretend to be one; it narrows the window
# to the two syscalls between this read and the unlink. The PORT remains the
# real mutual exclusion (`serve` binds before it ingests, so a redundant bun
# dies at bind), which is why this was a flaky test rather than an outage.
#
# No `|| now=""` on the re-read, for the reason spelled out where $pid is read:
# `read` returns non-zero on a final line with no newline WHILE ASSIGNING, so the
# `||` blanks a value it had just read correctly, the comparison never matches,
# and a pidfile written without a trailing newline defers every session forever.
# Measured: exactly that, one spawn to none. The initialiser covers what the `||`
# was reaching for — a failed redirection leaves the command unrun, and `now` "".
if [ -n "$pid" ]; then
  now=""
  read -r now <"$PIDFILE"
  [ "$now" = "$pid" ] || exit 0
  rm -f "$PIDFILE"
fi

# noclobber: sessions starting together race to create the file and the kernel
# picks one; the losers defer.
if ! (set -o noclobber; echo "$$" >"$PIDFILE"); then
  exit 0
fi

BUN="${CLAUDE_USAGE_BUN:-$(command -v bun || true)}"
[ -x "$BUN" ] || BUN="$HOME/.bun/bin/bun"
[ -x "$BUN" ] || { rm -f "$PIDFILE"; exit 0; }

args=(run "$REPO/src/main.ts" serve --port "$PORT" --interval "${CLAUDE_USAGE_INTERVAL:-5}")
# A config file is optional (single-machine setups have none); pass it iff present.
[ -f "$REPO/claude-usage.json" ] && args+=(--config "$REPO/claude-usage.json")
# Always passed. Were it ever empty, serve refuses `--host ""`; leaving the flag
# out would bind loopback only and drop a CLAUDE_USAGE_HOST that says otherwise.
args+=(--host "$BIND_HOST")

# The server must outlive this hook process and the terminal the session runs
# in. `nohup` buys SIGHUP immunity but NOT its own process group — measured: the
# child comes up sharing the hook's pgid, so a supervisor that group-kills a
# timed-out hook takes the dashboard with it. `setsid` fixes that properly and
# exists on Linux; macOS has no such binary, where nohup remains the whole
# story. (setsid execs rather than forks when the caller is not already a
# process-group leader — which a `&` from a non-interactive script never is — so
# $! is still bun's pid.)
cd "$REPO" || { rm -f "$PIDFILE"; exit 0; }
if command -v setsid >/dev/null; then start=(setsid); else start=(nohup); fi
"${start[@]}" "$BUN" "${args[@]}" \
  >>"$STATE/ensure-serve.out.log" 2>>"$STATE/ensure-serve.err.log" </dev/null &
echo "$!" >"$PIDFILE"
