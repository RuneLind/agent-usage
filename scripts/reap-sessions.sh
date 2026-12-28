#!/bin/bash
# Tell the agent-usage dashboard which sessions on THIS machine are dead.
#
# The host-local pid reaper (live-agents v2, PR 7). Runs every 60 s under launchd
# (deploy/com.rune.agent-usage-reap.plist) on a PUSH-ONLY host; the dashboard
# host runs the identical algorithm in-process inside `serve` (src/reaper.ts) and
# does not need this script.
#
# WHY IT EXISTS. PR 6 made session existence a TOLD fact — a row lives until
# `SessionEnd` tombstones it. PR 0h then measured the hole in that contract on
# both machines: `kill -9` emits NOTHING, and Ctrl-C twice emits nothing either
# (the process survives it). Without a reaper, a crashed session sits on the LIVE
# panel as a healthy idle row for the whole told-idle bound, which PR 7 has just
# raised from 90 minutes to 24 hours precisely BECAUSE this exists.
#
# WHAT IT READS. `~/.local/state/agent-usage/sessions/<sessionId>`, one file per
# session, written and refreshed by capture-hook-event.sh on every hook event:
#
#     pid=43437                          $CLAUDE_PID, comm-verified when written
#     start=Fri Jul  3 22:26:02 2026     ps -o lstart= — the pid-reuse guard
#     boot=1783110258                    kern.boottime's sec — the reboot guard
#
# NOT `$TMPDIR`: macOS clears it on reboot, which would make this a healthy
# looking no-op over an empty registry while the panel showed a screenful of
# dead sessions.
#
# THREE WAYS A SESSION IS DEAD, in confidence order:
#   1. its entry's boot generation is not the current one — after a reboot every
#      recorded pid is meaningless, so the pid is not consulted at all;
#   2. `kill -0` says there is no such process;
#   3. the pid IS alive but is not `claude`, or is a claude with a different
#      start time — the number was recycled, the session was not.
#
# THE SAFETY VALVE. A pass that would mark MORE THAN HALF of this host's
# current-boot claude PROCESSES gone is refused outright. Its ONE exemption is a
# VERIFIED empty `pgrep -x claude` (terminal app quit, kill -9 sweep — neither
# changes kern.boottime): `pgrep` must have RUN and exited 1, because "no pgrep
# on PATH" is not the same statement as "no claude on this host" and must not
# unlock a wipe. The stale-boot cohort is NOT an exemption from that test — it
# reaps unconditionally on its own evidence, and the current-boot ratio test runs
# regardless. Logout is not a valve case; it arrives as
# `SessionEnd{reason:logout}` on the ordinary event path.
#
# THE DENOMINATOR IS THE DISTINCT PIDS OF CURRENT-BOOT ENTRIES — not live pids,
# and not entries. Live pids would give an all-dead pass, the one most worth
# refusing, an empty denominator no ratio test can catch. ENTRIES are session
# ids, and `/clear` mints a new id on the SAME process (see point 2 of
# src/reaper.ts's header), so one terminal closing retires every id that process
# accumulated: measured on the mini 2026-08-05, pid 6966 held 3 of the host's 4
# entries and its ordinary exit scored 75%, was refused, and then re-refused
# every later pass because the corpses stayed in the denominator. A pid that
# also has a LIVE entry is kept out of the numerator for the same reason — a
# recycled number is not a death.
#
# THIS SCRIPT AND src/reaper.ts ARE THE SAME ALGORITHM, and this host may be
# running ONLY this copy. `test/reap-sessions.test.ts` drives the real script
# against a stubbed `ps`/`pgrep`/`sysctl` for exactly the cases below; a change
# to the valve in one file that is not made in the other is a divergence that
# only shows up as a wedged panel on a push-only machine.
#
# EVERY PROBE FAILS CLOSED. One batched `ps` names every live pid in the
# registry; a pid missing from its output is dead, but a `ps` that could not be
# RUN makes every entry UNKNOWN — kept, counted in the denominator, reaped never.
#
# A `gone` for a session the dashboard has never heard of answers 200 and does
# nothing, so a restarted dashboard costs this script one wasted POST per stale
# entry rather than a stuck registry.
#
# Fails quietly by design: no curl, no registry, or an unreachable dashboard and
# it exits 0 having changed nothing. AN ENTRY IS DELETED ONLY WHEN THE RESPONSE
# SAYS THE SESSION WAS ACTUALLY TOMBSTONED — a 200 is not enough, because the
# server answers 200 for `stale` (a later event outranked the reap) and for
# `refused` (its own per-host reap cap), and deleting on those threw away the
# only thing that could ever notice the session again.
set -uo pipefail

BASE="${CLAUDE_USAGE_BASE_URL:-http://127.0.0.1:8787}"
EVENT_URL="${CLAUDE_USAGE_EVENT_URL:-${BASE}/api/event}"
REAPER_URL="${CLAUDE_USAGE_REAPER_URL:-${BASE}/api/reaper}"
REG_DIR="${CLAUDE_USAGE_REGISTRY_DIR:-$HOME/.local/state/agent-usage/sessions}"
HOST="$(hostname -s 2>/dev/null || echo unknown)"
# The hostname is INTERPOLATED INTO JSON below, so it is held to the same charset
# and length the server's `HOST_RE` enforces. An unvalidated one with a quote in
# it would produce a malformed body (a silently dropped report), and one with a
# newline would forge a log line at the other end.
case "$HOST" in
  ''|*[!A-Za-z0-9._-]*) HOST="unknown" ;;
esac
[ "${#HOST}" -le 64 ] || HOST="unknown"
# Entries older than this are swept regardless of what their pid says — the leak
# backstop for a session that died without a SessionEnd on a host whose
# dashboard was unreachable for a long stretch. Above the store's own 24 h
# told-idle bound, so the registry never outlives the record it describes by
# much.
MAX_AGE_MIN="${CLAUDE_USAGE_REGISTRY_MAX_AGE_MIN:-2160}"   # 36 h
# Boot-time comparison ignores `usec` and allows a few seconds of slack: `usec`
# jitters across sleep/wake, and a false "reboot" would exempt a mass reap from
# the valve.
BOOT_TOLERANCE=5
# Ceiling on entries PROBED in one pass — the same bound src/reaper.ts carries,
# and for the same reason: `~/.local/state` is ours, so this is not an
# adversarial limit, it is the promise that a runaway writer cannot turn a 60 s
# timer into an unbounded sweep. Entries past it are counted and skipped; the age
# sweep above runs over the whole directory regardless, so nothing beyond the cap
# becomes immortal.
MAX_ENTRIES="${CLAUDE_USAGE_REGISTRY_MAX_ENTRIES:-512}"

command -v curl >/dev/null 2>&1 || exit 0

# Add $2 to the space-framed pid list named by $1, if it is not already there.
# No forks: this runs once per registry entry, and the per-entry `sed` this file
# already deleted once is the reason that matters.
pid_add() {
  case "${!1}" in
    *" $2 "*) ;;
    *) eval "$1=\"\${$1}\$2 \"" ;;
  esac
}

# How many pids are in the space-framed list $1 but not in the list $2.
pid_count_excluding() {
  _n=0
  for _p in $1; do
    case "$2" in *" $_p "*) continue ;; esac
    _n=$((_n + 1))
  done
  printf '%s' "$_n"
}

now_ms="$(perl -MTime::HiRes -e 'printf("%.0f", Time::HiRes::time()*1000)' 2>/dev/null || true)"
case "$now_ms" in ''|*[!0-9]*) now_ms="$(( $(date +%s) * 1000 ))" ;; esac

boot_now="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*[^a-z]sec *= *\([0-9]*\).*/\1/p' || true)"
case "$boot_now" in ''|*[!0-9]*) boot_now="" ;; esac

examined=0
current=0        # current-boot ENTRIES — reported, but NOT the valve's ratio
dead_current=0
# The valve's actual unit, as distinct-pid lists (space-delimited, ` ` framed on
# both sides so a `case` glob cannot match a substring of a longer pid). Entries
# are session ids and `/clear` mints a new one on the SAME process, so counting
# entries made one terminal closing look like a mass reap — see the header.
cur_pids=" "
dead_pids=" "
live_pids=" "
stale_boot=0
unknown=0        # entries whose pid could not be probed — never reaped
skipped=0        # entries past MAX_ENTRIES
dead_ids=""
stale_ids=""
reaped=0
refused=false
exemption=""

# ---------------------------------------------------------------------------
# Pass 1: read the registry into parallel arrays. NO FORKS PER ENTRY — the
# `sed`-per-field version cost three processes for every session on the host,
# every 60 s, to read three lines out of a file bash can read itself.
# ---------------------------------------------------------------------------
sids=(); pids=(); starts=(); boots=()

# Sets `pid`, `start` and `boot` from one registry file. Pass 1 judges what this
# reads, and the delete re-reads with it, so both see one parse.
read_entry() {
  pid=""; start=""; boot=""
  # `|| [ -n "$line" ]` so a final line with no trailing newline is still read.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      pid=*) pid="${line#pid=}" ;;
      # Values may contain spaces (`start` does), so everything after the
      # first `=` is the value.
      start=*) start="${line#start=}" ;;
      boot=*) boot="${line#boot=}" ;;
    esac
  done <"$1"
  case "$boot" in *[!0-9]*) boot="" ;; esac
}

# A file's mtime in whole seconds. GNU first: GNU `stat -f` prints file-SYSTEM
# facts with a changing free-block count; BSD `stat` just refuses `-c`.
entry_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true
}

# A MISSING REGISTRY DIR IS A CLEAN PASS, NOT A SILENT ONE. The script used to
# `exit 0` here, before the report at the bottom — so a host where the hooks were
# never pasted, or where `~/.local/state` was wiped, looked EXACTLY like a host
# whose launchd job had been dead for a week. That is the one distinction this
# whole report exists to make, so the examined=0 report still goes out.
if [ -d "$REG_DIR" ]; then
  # The age sweep, first and unconditionally: it is the one thing that must
  # happen even if every later step bails. It deliberately does not look at
  # names, so the writer's leftover `.<sid>.<pid>` temp files age out too.
  find "$REG_DIR" -maxdepth 1 -type f -mmin "+${MAX_AGE_MIN}" -delete 2>/dev/null || true

  for path in "$REG_DIR"/*; do
    [ -f "$path" ] || continue
    sid="${path##*/}"
    # The name becomes a POST field, so it is held to the ingress charset AND its
    # length (`SESSION_ID_RE` is bounded at 128; an over-long name would be
    # refused there after being sent). A leading dot is refused separately: the
    # writer's temp files are `.<sid>.<pid>` and reading one would invent a
    # session whose pid is dead by construction.
    case "$sid" in
      .*) continue ;;
      *[!A-Za-z0-9._-]*) continue ;;
    esac
    [ "${#sid}" -le 128 ] || continue
    read_entry "$path"
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    # macOS's pid range, and this is not cosmetic: every pid goes into ONE
    # batched `ps -p` list, and a number above the host's maximum makes `ps`
    # reject the whole invocation (`process id too large`) with the same exit
    # status it uses for "none of these exist". One garbage entry would take the
    # entire batch's answer with it.
    #
    # LOAD-BEARING, NOT HYGIENE. `src/reaper.ts` tells the two rc-1 cases apart
    # by looking at stderr; the `ps` call below cannot (it discards stderr and
    # accepts status 0 or 1 outright), so THIS FILTER is the only reason the
    # ambiguity is unreachable on the shell side. Relax the bound — a Linux
    # host, a raised `kern.maxproc` — without teaching that call to read stderr
    # and the fail-open comes straight back, now reporting every session on the
    # host dead in one pass.
    [ "${#pid}" -le 5 ] || continue
    if [ "$examined" -ge "$MAX_ENTRIES" ]; then
      skipped=$((skipped + 1))
      continue
    fi
    sids[examined]="$sid"
    pids[examined]="$pid"
    starts[examined]="$start"
    boots[examined]="$boot"
    examined=$((examined + 1))
  done
fi

# ---------------------------------------------------------------------------
# ONE `ps` FOR THE WHOLE PASS. It was one per entry, which is a linear pile of
# forks every minute on a machine whose only job is to answer a single question:
# which of these pids exist. `ps -p` takes a comma list.
#
# `ps_ok=1` means `ps` RAN (status 0 = printed what it found, 1 = matched
# nothing) and "absent from the output" is therefore the answer "dead". Any other
# status — no `ps`, a fork failure — leaves `ps_ok=0`, and then every entry is
# UNKNOWN and nothing is reaped. Status 1 is read as "matched nothing" WITHOUT
# consulting stderr, which is safe only because the 5-digit pid filter above
# already made `ps: process id too large` — the other status 1 — impossible to
# provoke. See that filter before relaxing it. LC_ALL=C because lstart's month/weekday names
# are locale-dependent and the string is compared against one written by a
# different process.
# ---------------------------------------------------------------------------
ps_ok=0
ps_out=""
if [ "$examined" -gt 0 ]; then
  pid_list="$(IFS=,; printf '%s' "${pids[*]}")"
  ps_out="$(LC_ALL=C ps -o pid=,lstart=,comm= -p "$pid_list" 2>/dev/null)"
  case "$?" in
    0|1) ps_ok=1 ;;
  esac
fi

fpids=(); ffacts=()
if [ "$ps_ok" = 1 ] && [ -n "$ps_out" ]; then
  # Globbing off while splitting `ps` output on whitespace: a `comm` containing
  # a `*` would otherwise be expanded against the working directory.
  set -f
  while IFS= read -r line; do
    # The split is the point — `ps` emits pid/lstart/comm as whitespace-separated
    # columns — and the globbing half of SC2206's warning is exactly what the
    # `set -f` above already answers.
    # shellcheck disable=SC2206
    parts=($line)
    [ "${#parts[@]}" -ge 7 ] || continue
    comm="${parts[*]:6}"
    n="${#fpids[@]}"
    fpids[n]="${parts[0]}"
    # "<lstart>|<comm basename>", the same shape the per-entry probe produced.
    ffacts[n]="${parts[1]} ${parts[2]} ${parts[3]} ${parts[4]} ${parts[5]}|${comm##*/}"
  done <<<"$ps_out"
  set +f
fi

# ---------------------------------------------------------------------------
# Pass 2: judge.
# ---------------------------------------------------------------------------
i=0
while [ "$i" -lt "$examined" ]; do
  sid="${sids[$i]}"; pid="${pids[$i]}"; start="${starts[$i]}"; boot="${boots[$i]}"
  i=$((i + 1))

  facts=""
  j=0
  while [ "$j" -lt "${#fpids[@]}" ]; do
    if [ "${fpids[$j]}" = "$pid" ]; then facts="${ffacts[$j]}"; break; fi
    j=$((j + 1))
  done
  # Is this the very process the entry was written about: alive, claude, and —
  # when the entry recorded one — the same start time.
  same_proc=0
  case "$facts" in
    *'|claude')
      if [ -z "$start" ] || [ "${facts%|*}" = "$start" ]; then same_proc=1; fi
      ;;
  esac

  # 1. Boot generation. An unreadable value on EITHER side reads as "same boot",
  #    which is conservative twice over: the entry stays in the valve's
  #    denominator, and it is not auto-reaped as a reboot corpse.
  same_boot=1
  if [ -n "$boot" ] && [ -n "$boot_now" ]; then
    delta=$((boot - boot_now))
    [ "$delta" -lt 0 ] && delta=$((-delta))
    [ "$delta" -gt "$BOOT_TOLERANCE" ] && same_boot=0
  fi
  if [ "$same_boot" = 0 ]; then
    # THE PID CROSS-CHECK, before honouring a verdict that reaps unconditionally.
    # `kern.boottime` is derived (now minus uptime, both re-synced on wake), so a
    # clock correction across a sleep can look like a reboot — and a "reboot"
    # reaps every session on the host. A pid that is alive, is claude, and
    # carries the recorded START TIME cannot have been born before the boot this
    # entry supposedly predates: the boot reading drifted, and the pid wins. The
    # recorded start time is REQUIRED, since after a real reboot a recycled pid
    # whose comm happens to be claude is what the boot check exists to catch.
    if [ "$same_proc" = 1 ] && [ -n "$start" ]; then
      current=$((current + 1))
      pid_add cur_pids "$pid"
      pid_add live_pids "$pid"
    elif [ "$ps_ok" = 0 ]; then
      # A cross-check the probe could not answer is not a cross-check. The
      # stale-boot verdict reaps unconditionally, outside the valve, on a
      # DERIVED reading — so it is only honoured when the pid was actually
      # asked. A broken `ps` degrades every other verdict to `unknown`; this
      # one must degrade with them rather than escalate to a host-wide wipe.
      current=$((current + 1))
      pid_add cur_pids "$pid"
      unknown=$((unknown + 1))
    else
      stale_boot=$((stale_boot + 1))
      stale_ids="${stale_ids}${sid} "
    fi
    continue
  fi

  current=$((current + 1))
  pid_add cur_pids "$pid"
  if [ "$ps_ok" = 0 ]; then
    # Probe failure is not a death certificate.
    unknown=$((unknown + 1))
  elif [ "$same_proc" = 0 ]; then
    dead_current=$((dead_current + 1))
    dead_ids="${dead_ids}${sid} "
    pid_add dead_pids "$pid"
  else
    pid_add live_pids "$pid"
  fi
done

# ---------------------------------------------------------------------------
# The valve. Scoped to the CURRENT-BOOT cohort: the stale-boot entries reap on
# their own evidence and are not what the ratio test is about.
# ---------------------------------------------------------------------------
# Counted in PROCESSES, not entries, and a pid that also has a live current-boot
# entry is left out of the numerator — it demonstrably has a running claude on
# it, so a recycled number does not read as a death. Both rules mirror
# `planReap` in src/reaper.ts exactly; the two must not drift.
cur_procs="$(pid_count_excluding "$cur_pids" " ")"
dead_procs="$(pid_count_excluding "$dead_pids" "$live_pids")"
if [ "$cur_procs" -gt 0 ] && [ $((dead_procs * 2)) -gt "$cur_procs" ]; then
  # RC-CHECKED, not `if ! pgrep`. Exit 1 is "ran, matched nothing" — the one
  # answer that exempts a mass reap. Exit 127 (no pgrep on PATH), a fork failure
  # or any other status is NOT that answer, and treating it as one would let the
  # valve be disabled by the same breakage that makes the probes wrong.
  pgrep -x claude >/dev/null 2>&1
  rc=$?
  if [ "$rc" -eq 1 ]; then
    exemption="no-claude"
  else
    refused=true
    dead_ids=""
  fi
fi
# The one pass that bypasses the valve entirely: every entry is pre-reboot, so
# the denominator is zero and the ratio test never ran. Reported, because
# otherwise a whole-registry reap looks like an ordinary quiet pass.
if [ -z "$exemption" ] && [ "$refused" = false ] && [ -n "$stale_ids" ] && [ "$current" -eq 0 ]; then
  exemption="reboot"
fi

for sid in $stale_ids $dead_ids; do
  body="$(printf '{"host":"%s","sessionId":"%s","event":"Reaped","capturedAt":%s}' \
    "$HOST" "$sid" "$now_ms")"
  path="${REG_DIR}/${sid}"
  # The identity this pass judged, from pass 1's arrays (bash 3 has no maps).
  judged=""
  for ((j = 0; j < examined; j++)); do
    if [ "${sids[$j]}" = "$sid" ]; then
      judged="${pids[$j]}|${starts[$j]}|${boots[$j]}"
      break
    fi
  done
  mtime_before="$(entry_mtime "$path")"
  resp="$(curl -s -w '\n%{http_code}' --max-time 3 \
    -X POST -H 'content-type: application/json' \
    --data-binary "$body" "$EVENT_URL" 2>/dev/null || true)"
  code="${resp##*$'\n'}"
  payload="${resp%$'\n'*}"
  case "$code" in 2*) ;; *) continue ;; esac
  # THE RESPONSE DECIDES, NOT THE STATUS CODE. Every one of these outcomes is a
  # 200, and only some of them mean the session is actually dead:
  #   unknown            — no such record; nothing left to tell, drop the entry
  #   transition applied — tombstoned, which is the whole point
  #   transition tombstoned — already tombstoned; a no-op, so also done
  #   transition stale   — a later event outranked the reap. NOT tombstoned.
  #   refused            — the server's per-host reap cap. NOT tombstoned.
  #   host-mismatch      — this record belongs to another host's label (a
  #                        resolution that may still upgrade). NOT tombstoned.
  # Deleting on the last three loses the only thing that could notice this
  # session again: the row then ghosts for the whole told-idle bound. Matching on
  # the compact JSON body rather than parsing it keeps this script's dependency
  # list at `curl` — `jq` is not installed on every host this runs on, and a
  # missing parser must not silently turn every reap into a lost entry.
  case "$payload" in
    *'"outcome":"unknown"'*|*'"transition":"applied"'*|*'"transition":"tombstoned"'*) ;;
    *) continue ;;
  esac
  # Delete only the file this pass actually judged: a `claude --resume` during
  # the POST rewrites the entry with a LIVE pid, and removing that would
  # un-register a live session until its next hook event. The mtime catches a
  # rewrite during the POST, but `%m` is whole seconds, and a rewrite between
  # pass 1 and the POST predates `mtime_before`; so the entry must also still
  # parse to the identity pass 1 judged. Same re-check as src/reaper.ts.
  mtime_now="$(entry_mtime "$path")"
  [ "$mtime_now" = "$mtime_before" ] || continue
  if [ -f "$path" ]; then
    read_entry "$path"
    [ "${pid}|${start}|${boot}" = "$judged" ] || continue
  fi
  rm -f "$path" 2>/dev/null || true
  reaped=$((reaped + 1))
done

# The pass report — what makes "ran, saw zero" distinguishable from "has not run
# since Tuesday". A healthy pass reaps nothing and therefore sends no `Reaped` at
# all, so without this the two look identical on /api/live. It is also what tells
# the dashboard this host HAS a working reaper, which is what earns its sessions
# the 24 h told-idle bound instead of the 90-minute one.
report="$(printf '{"host":"%s","examined":%s,"reaped":%s,"refused":%s,"exemption":%s,"unknown":%s,"skipped":%s}' \
  "$HOST" "$examined" "$reaped" "$refused" \
  "$([ -n "$exemption" ] && printf '"%s"' "$exemption" || printf 'null')" \
  "$unknown" "$skipped")"
curl -s -o /dev/null --max-time 3 \
  -X POST -H 'content-type: application/json' \
  --data-binary "$report" "$REAPER_URL" >/dev/null 2>&1 || true

exit 0
