// LIVE layer (live-agents v2, PR 6): the HOOK EVENT ingress — validation for
// `POST /api/event` and the per-host rate ceiling in front of it.
//
// WHY THIS EXISTS AT ALL. Through PR 5 the live panel's only liveness signal was
// the status-line heartbeat, and PR 0h measured that signal to be a repaint side
// effect: an idle session renders NOTHING (the mac pro probe saw zero renders
// across a 21-minute idle window), so "a heartbeat exists" and "a session
// exists" are disjoint facts. Claude Code's hook events are the documented
// contract that fires regardless of terminal visibility, so state moves from
// INFERRED (did a counter advance between two beats?) to TOLD (the CLI said the
// turn ended). This module owns the wire format; `livestate.ts` owns what each
// event MEANS, and `heartbeat.ts` owns where the record lives.
//
// Three properties are load-bearing:
//
//   1. THE PAYLOAD IS BUILT BY THE SCRIPT, NOT FORWARDED. The CLI's hook input
//      carries `prompt`, `tool_input`, `tool_response`, `last_assistant_message`
//      and — on `PostCompact` — a `compact_summary` measured at 9,758 bytes on
//      the mini probe. None of it reaches this server: `capture-hook-event.sh`
//      selects ~a dozen scalar fields into a ~350 byte object. The 4 KB cap here
//      is the backstop, not the design.
//   2. ORDERING IS BY THE SENDER'S `capturedAt`, STALENESS BY THE SERVER'S
//      CLOCK. Every POST is fire-and-forget and they race, so two events of one
//      turn can arrive out of order; `capturedAt` (milliseconds, from
//      `perl -MTime::HiRes` — BSD `date` has no `%N`) orders TRANSITIONS within
//      a session, with server receive order as the tie-break. It is never a time
//      source for eviction, for the same reason the heartbeat's isn't: the
//      senders are different machines with independently drifting clocks.
//   3. THE RATE CEILING IS PER HOST AND NEVER SHEDS A TERMINAL EVENT. The
//      in-tool set (see `livestate.ts`) is only correct if arms and clears
//      arrive in pairs, so there is NO content throttling of any kind — the
//      script sends every event and the server's token bucket is the only bound.
//      `Stop`/`SessionStart`/`SessionEnd`/`UserPromptSubmit`/`PostToolUse`/
//      `PostToolUseFailure` are exempt from shedding, because those are exactly
//      the events that CLEAR state; shedding one leaks an arm that then suspends
//      the decay on a quiet session for its full age bound.

// From `hbshared.ts`, not from `heartbeat.ts` where these used to live, and the
// path is the point: this module is in the browser bundle, and importing them
// from `heartbeat.ts` pulled `HeartbeatStore`, a stubbed `node:fs` and an
// inlined `node:path` into `/app.js` behind five string helpers. Same
// definitions either way — `heartbeat.ts` re-exports them.
import { num, parseIdentity, sanitizeOneLine, SESSION_ID_RE, str } from "./hbshared";
import { isClaudeAccount, type ClaudeAccount } from "./providers";

/**
 * Hard body cap for `POST /api/event`, enforced on `Content-Length` BEFORE the
 * body is read — the same discipline as the heartbeat and attention ingresses,
 * and for the same reason (`await req.json()` has to buffer the whole thing
 * first to discover it was too big). The real payload is ~350 bytes.
 */
export const EVENT_MAX_BYTES = 4096;

/**
 * The hook events this server understands, exactly the registration set the
 * installer prints (plus the separate `Notification` script, which keeps its own
 * `/api/attention` endpoint).
 *
 * `PermissionDenied` is deliberately ABSENT: it was registered on both hosts in
 * PR 0h and fired zero times on either, including across two deliberately denied
 * tool calls. It does not exist in 2.1.220. A denial's dangling arm is cleared
 * by the next `UserPromptSubmit` (the mini probe measured that a denied turn can
 * end with no `Stop` at all) or by the decay.
 */
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "SessionEnd",
  "PreCompact",
  "PostCompact",
] as const;

/**
 * The REAPER's pseudo-event (live-agents v2, PR 7): "this session's process is
 * gone".
 *
 * Not a hook — no Claude Code registration produces it, and it is deliberately
 * absent from `HOOK_EVENTS` for that reason. It arrives on this same ingress
 * because `gone` has to obey exactly the rules `SessionEnd`'s gone-reasons obey:
 * it is a TOMBSTONE, it carries a terminal watermark that outranks straggler
 * pulses, and it YIELDS to a newer `SessionStart`/`UserPromptSubmit` so a reaped
 * session that turns out to be resumable comes straight back. Giving the reaper
 * its own endpoint would have meant a second, drifting definition of all three.
 *
 * It differs from a hook event in two ways the handler enforces rather than the
 * parser: it may never CREATE a record (a `Reaped` for a session this server has
 * never heard of is a 200 no-op — the sending host may simply have been talking
 * to a dashboard that has since restarted), and it does not ARM one (armedness
 * means "the hooks told us about this session"; the reaper is not the hooks).
 */
export const REAPER_EVENT = "Reaped";

export type HookEventName = (typeof HOOK_EVENTS)[number] | typeof REAPER_EVENT;

const HOOK_EVENT_SET = new Set<string>([...HOOK_EVENTS, REAPER_EVENT]);

/**
 * Events that may NEVER be shed by the rate ceiling.
 *
 * Each of these either clears the in-tool set or ends the session. Dropping one
 * does not cost a pulse (which the next event would replace anyway) — it leaves
 * a session pinned `working` until an age bound expires, which is the exact
 * failure the whole told-state design exists to remove.
 *
 * `PostToolUseFailure` is on this list even though the original design named
 * only four: it removes its `toolUseId` from the set on precisely the same
 * footing as `PostToolUse`, and shedding it leaks an arm identically.
 *
 * `UserPromptSubmit` is on it for a stronger reason still. It is the ONLY
 * reliable clear for the two miss classes PR 0h measured — a denied tool call
 * can end with no `Stop` at all, and an ESC interrupt mid-tool emits nothing
 * whatsoever — so it is not merely one clear among several but the last one
 * standing for those turns. A probe drove a headless flood into the bucket and
 * watched the next real prompt shed: the arm it would have cleared then sat for
 * the full `IN_TOOL_MAX_AGE_MS`, holding a finished session `working` for half
 * an hour. An event that is the sole recovery path cannot be sheddable.
 *
 * `SubagentStop` (PR 8) is on it for the mirror-image reason. It is the ONLY
 * event that removes an entry from `agentSeen`, and the flood that would shed
 * it is by construction a delegation fan-out — the exact burst that filled the
 * map in the first place. A shed `SubagentStop` leaks its entry until the LRU
 * evicts it AND costs the exact `finished_at` the whole feature is, leaving
 * that agent on the transcript path minutes behind.
 */
export const EVENT_SHED_EXEMPT: ReadonlySet<string> = new Set<string>([
  "SessionStart",
  "SessionEnd",
  "Stop",
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStop",
  // The reaper's `gone` (PR 7). Terminal by definition, and normally at most one
  // per session per 60 s sweep — but a host that has just rebooted sends its
  // whole registry at once, which is exactly the burst shape a token bucket
  // sheds. Shedding one is unrecoverable rather than merely late: a shed event
  // still answers 200, the sweep deletes the entry it believes it delivered, and
  // no later pass has anything left to retry with. The dead row then sits on the
  // panel for the full 24 h told-idle bound.
  REAPER_EVENT,
]);

/**
 * The `SessionEnd.reason` values that mean the session is GONE.
 *
 * The enum is the real 2.1.220 one (`clear|logout|prompt_input_exit|other|
 * resume|bypass_permissions_disabled`), pinned by PR 0h on both hosts — there is
 * no `exit` and no `close`.
 *
 * `clear` is here on measured evidence, against the original design:
 * `/clear` ends the session AND MINTS A NEW SESSION ID (confirmed on both
 * hosts), so the old id never emits again. Routing it to "not gone" left the
 * dead id on the panel beside its live successor — observed on the mini today,
 * with a stale heartbeat and a needs-attention flag.
 *
 * `resume` is deliberately NOT here: it immediately precedes a
 * `SessionStart{source:resume}` that REUSES the same id, so tombstoning on it
 * would brick `claude --resume` until the resurrection rule undid it.
 * `bypass_permissions_disabled` is a mode change, not an exit. An UNKNOWN reason
 * is not gone either — the PR 7 reaper decides, and a wrong tombstone is worse
 * than a late one.
 */
export const SESSION_END_GONE_REASONS: ReadonlySet<string> = new Set<string>([
  "clear",
  "logout",
  "prompt_input_exit",
  "other",
]);

/**
 * The entrypoint value that marks a headless `claude -p` / SDK invocation.
 *
 * PR 0h (g), confirmed on both hosts: NOTHING in any hook payload distinguishes
 * headless from a TUI — the discriminator is `CLAUDE_CODE_ENTRYPOINT` in the
 * hook process ENVIRONMENT, `sdk-cli` for `claude -p` and `cli` for
 * interactive. This matters because hooks fire for every headless invocation
 * reading the same settings.json, and 95 of the mac pro's 127 sessions on a
 * sampled day were headless with fewer than five messages. They do not belong on
 * a live panel and, more importantly, they must not consume the store's
 * per-host session ceiling.
 */
export const HEADLESS_ENTRYPOINT = "sdk-cli";

/**
 * Cap on the tool-input summary carried for the row's tool tail.
 *
 * The same 120 characters the needs-attention message gets, for the same
 * reason: it has to fit on one row next to the state age, and it is
 * prompt-authored text. A `bun test` fits; a 4 KB heredoc is cut to its opening
 * words with an ellipsis, which is the honest rendering of "this is what it is
 * running" without becoming a second transcript.
 */
export const TOOL_SUMMARY_MAX_CHARS = 120;

/**
 * One hook event, exactly as `scripts/capture-hook-event.sh` sends it.
 *
 * Every field beyond `host`/`sessionId`/`event` is optional by construction: the
 * field set varies per event (PR 0h recorded it per event on both hosts) and the
 * capture script tolerates unknown/missing fields silently rather than growing a
 * per-event schema it would have to keep in sync with the CLI.
 */
export interface HookEvent {
  /** RAW `hostname -s` of the sender — mapped to the config vocabulary later. */
  host: string;
  /** The hook's `session_id`; the same id space as the heartbeat's (one CLI). */
  sessionId: string;
  /** `hook_event_name`, restricted to `HOOK_EVENTS`. */
  event: HookEventName;
  /** `SessionStart.source`: `startup|resume|clear|compact|fork`, or null. */
  source: string | null;
  /** `SessionEnd.reason`, or null. See `SESSION_END_GONE_REASONS`. */
  reason: string | null;
  /** `tool_name` on the tool hooks. Drives the row's tool tail (PR 8). */
  toolName: string | null;
  /**
   * A ONE-LINE, ≤120-char summary of the tool's input — the command, the file
   * path, the pattern (PR 8's tool tail: `Bash: bun test`).
   *
   * It is NOT `tool_input`, and the distinction is the whole design. The real
   * `tool_input` is an arbitrary object holding a file's entire new contents on
   * a `Write`, a multi-kilobyte patch on an `Edit`, and the user's own words on
   * a `Task`; forwarding it would put the thing this pipeline exists not to
   * carry on the wire and in a mirror file on disk. The capture script selects
   * ONE scalar out of it and caps it there, and this re-caps and sanitizes what
   * arrives: it is CLI-shaped but prompt-authored text that lands on a page.
   */
  toolSummary: string | null;
  /** `tool_use_id` — the key the in-tool set is keyed by, so arms pair with clears. */
  toolUseId: string | null;
  /**
   * `agent_id` on a SUBAGENT-attributed hook. Its presence is the ONLY subagent
   * discriminator (`agent_type` is absent on main-agent hooks, not "main"), and
   * an event carrying it is a working PULSE only, never a set member — the CLI
   * stamps subagent tool hooks with the PARENT's `session_id`, so its arms would
   * otherwise be indistinguishable from the parent's own.
   */
  agentId: string | null;
  /**
   * `agent_type`. Empty-string is normalized to null, which is exactly what the
   * `SubagentStop` filter needs: an INTERNAL title/summary agent trails almost
   * every `Stop` by ~2 s with `agent_type: ""` and a fresh `agent_id`, so
   * without the filter the "agentId ⇒ pulse" rule would flip every told-idle
   * session back to working two seconds after each turn.
   */
  agentType: string | null;
  /**
   * `agent_transcript_path` on a `SubagentStop` — `…/<parentSessionId>/
   * subagents/agent-<agentId>.jsonl` in the usual layout.
   *
   * CORROBORATION ONLY (PR 8). The agent id that PR 8's finish-marking uses
   * comes from `agentId` above, never from here: about 8% of agents write to a
   * FLAT project-level path that `agentIdFromPath` yields nothing for, and a
   * path-shape rule would silently drop exactly those. This field exists so the
   * two can be compared and a disagreement logged.
   */
  agentTranscriptPath: string | null;
  /** `session_title`, present only when the session is named. */
  sessionTitle: string | null;
  /** `model`, present only on an INTERACTIVE `SessionStart` (absent headless). */
  model: string | null;
  /** The session's `cwd` — how a beat-less row gets a project label. */
  cwd: string | null;
  /** `CLAUDE_CODE_ENTRYPOINT` from the hook environment. See `HEADLESS_ENTRYPOINT`. */
  entrypoint: string | null;
  /** `$CLAUDE_PID`, forwarded as a diagnostic. PR 7's reaper is what uses pids. */
  pid: number | null;
  /**
   * Sender-side capture instant in MILLISECONDS. Orders transitions WITHIN a
   * session (see the file header); never a staleness or eviction clock.
   */
  capturedAtMs: number | null;
  /** The subscription the sender names, or null for an unlabelled sender. */
  account: ClaudeAccount | null;
}

/**
 * Strictly validate a decoded event body, returning null when it is not one.
 *
 * "Strictly" applies to the three fields that decide where this lands: `host`
 * and `sessionId` are validated at FULL length against the same charsets the
 * heartbeat path uses (a truncated session id would be accepted as some other
 * session's prefix, a truncated hostname would found a host group), and `event`
 * must be one this server has a transition for. Everything else is best-effort
 * — a hook payload whose shape drifts in a future CLI still carries a usable
 * identity, and a missing optional field is a null rather than a rejected event.
 *
 * An UNKNOWN `hook_event_name` is refused rather than stored as a bare pulse:
 * this server would have no idea whether it meant "started" or "ended", and
 * guessing "pulse" is how a future `SessionSuspend` would pin a dead session
 * working.
 */
export function parseHookEvent(raw: unknown): HookEvent | null {
  // `host`/`sessionId` at full length against the same charsets the other two
  // ingresses use — one shared rule, see `parseIdentity`.
  const id = parseIdentity(raw);
  if (!id) return null;
  const { o, host, sessionId } = id;
  const event = typeof o.event === "string" ? o.event.trim() : "";
  if (!HOOK_EVENT_SET.has(event)) return null;

  return {
    host,
    sessionId,
    event: event as HookEventName,
    source: str(o.source, 32),
    reason: str(o.reason, 32),
    // Sanitized on the same footing as the summary beside it, and for the same
    // reason: MCP tool names are USER-CONFIGURABLE (they come from whatever
    // server the user wired up), the panel prints this in bold immediately left
    // of `toolSummary`, and a BIDI override here reverses the rendering of the
    // summary it introduces — so the sanitizing of that field would be undone
    // by the field next to it.
    toolName: sanitizeOneLine(o.toolName, 64),
    // Sanitized, not merely capped: it is the only field on this wire that is
    // shaped by the user's prompt (a `Bash` summary is the command line), and
    // it is rendered on the panel. Control characters and BIDI overrides go
    // first — a newline here would forge a log line, and an override would let
    // a command display as something other than what it runs.
    toolSummary: sanitizeOneLine(o.toolSummary, TOOL_SUMMARY_MAX_CHARS),
    // Same charset as a session id: it becomes a key in the in-tool set, which
    // is mirrored to disk and serialized, and it comes off the wire.
    toolUseId: idish(o.toolUseId),
    agentId: idish(o.agentId),
    agentType: str(o.agentType, 64),
    agentTranscriptPath: str(o.agentTranscriptPath, 512),
    sessionTitle: str(o.sessionTitle, 200),
    model: str(o.model, 128),
    cwd: str(o.cwd, 512),
    entrypoint: str(o.entrypoint, 32),
    pid: num(o.pid, 0, 4_194_304),
    // A 13-digit epoch in ms. Bounded on both sides so a sender with a wildly
    // wrong clock cannot install a watermark no later event can ever beat: a
    // watermark far in the future would silently discard the rest of that
    // session's events for as long as the record lived.
    capturedAtMs: num(o.capturedAt, 0, 4e12),
    account: isClaudeAccount(o.account) ? o.account : null,
  };
}

/**
 * A `Reaped` event built in-process, for the dashboard host's own sweep.
 *
 * The mini runs the reaper inside `serve` (there is no point making a process
 * POST to itself), so its sweep needs the same event shape the wire produces —
 * built here rather than in `server.ts` so there is exactly one definition of
 * what a `gone` looks like, whichever door it came through.
 *
 * `capturedAtMs` is the sweep's own clock, which is the right comparison: the
 * watermark it will be judged against was set by hook events from the SAME host,
 * and a reap decided at time T should lose to a `UserPromptSubmit` the user
 * submitted after T.
 */
export function makeReaperEvent(
  host: string,
  sessionId: string,
  capturedAtMs: number,
): HookEvent {
  return {
    host,
    sessionId,
    event: REAPER_EVENT,
    source: null,
    reason: null,
    toolName: null,
    toolSummary: null,
    toolUseId: null,
    agentId: null,
    agentType: null,
    agentTranscriptPath: null,
    sessionTitle: null,
    model: null,
    cwd: null,
    entrypoint: null,
    pid: null,
    capturedAtMs,
    account: null,
  };
}

/**
 * The internal summariser's `SubagentStop` — ignored for ALL state and counting
 * purposes, everywhere.
 *
 * Claude Code runs a title/summary agent that trails almost every `Stop` by
 * ~2 s with a fresh `agent_id` and an EMPTY `agent_type` (measured on both
 * hosts). It is not a session doing work and it is not a subagent the user
 * asked for, so the correct number of traces it leaves is zero: no told state,
 * no pulse, no watermark — and, because this predicate is applied at the
 * HANDLER before the store is touched at all, no record creation and no
 * `lastEventAtMs` refresh either. Filtering it only inside the transition table
 * (where it started) still let it mint a phantom row for a session that had
 * never sent anything else, and still bumped every existing row's event clock
 * once per turn.
 */
export function isInternalSubagentStop(ev: HookEvent): boolean {
  return ev.event === "SubagentStop" && !ev.agentType;
}

/** An id-shaped field (tool use id, agent id), or null. */
function idish(v: unknown): string | null {
  const s = str(v, 128);
  return s && SESSION_ID_RE.test(s) ? s : null;
}

/**
 * Sustained per-host event rate, in events per second.
 *
 * PR 0h gate (e) measured the real worst case on both hosts: ~1.0 events/s
 * sustained across 12 sequential Bash calls, peak 6 events in any one-second
 * window during a parallel Read batch. 20/s is that peak with more than 3x
 * headroom, which is what lets this be a pure safety bound rather than a thing
 * a busy turn ever notices.
 */
export const EVENT_RATE_PER_SEC = 20;

/** Burst allowance on top of the sustained rate — two seconds of headroom. */
export const EVENT_BURST = 40;

/**
 * Ceiling on remembered host buckets. `host` is attacker-chosen off an
 * unauthenticated ingress, so the map that bounds the ingress needs a bound of
 * its own; past it the oldest buckets are dropped, which costs at worst a full
 * burst allowance to a host that has been silent longest.
 */
const MAX_BUCKETS = 256;

/**
 * A per-key token bucket: `burst` tokens, refilled at `ratePerSec`.
 *
 * Deliberately NOT the per-session-key minimum-interval floor the heartbeat and
 * attention ingresses use. That shape is exactly wrong here: a uniform 4 s
 * per-session floor would drop the `Stop` that follows a turn's last tool call
 * within milliseconds, and `Stop` is the event that clears the in-tool set. A
 * bucket sheds only the SURPLUS of a genuine flood, and the exempt set means the
 * events that carry state transitions are never the ones shed.
 */
export class TokenBucket {
  private readonly ratePerSec: number;
  private readonly burst: number;
  private readonly buckets = new Map<string, { tokens: number; atMs: number }>();

  constructor(ratePerSec = EVENT_RATE_PER_SEC, burst = EVENT_BURST) {
    this.ratePerSec = ratePerSec;
    this.burst = burst;
  }

  /**
   * Spend one token for `key`, or report that there were none.
   *
   * Returns true when the caller may proceed. An EXEMPT call always proceeds and
   * still spends a token when one is available, so a flood of exempt events
   * cannot be used to keep a bucket permanently full for the shed-able ones.
   */
  take(key: string, nowMs: number, exempt = false): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.burst, atMs: nowMs };
    const elapsed = Math.max(0, nowMs - b.atMs);
    b.tokens = Math.min(this.burst, b.tokens + (elapsed / 1000) * this.ratePerSec);
    b.atMs = nowMs;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    this.trim();
    return ok || exempt;
  }

  /** Drop the oldest buckets once the map outgrows its ceiling. */
  private trim(): void {
    if (this.buckets.size <= MAX_BUCKETS) return;
    // Map iteration is insertion order (re-`set`ting an existing key keeps its
    // position), so this sheds the hosts first SEEN longest ago. Losing a bucket
    // only refunds that host a full burst, which is why approximating LRU with
    // insertion order is good enough for a bound whose job is to exist.
    for (const k of this.buckets.keys()) {
      if (this.buckets.size <= MAX_BUCKETS) break;
      this.buckets.delete(k);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
