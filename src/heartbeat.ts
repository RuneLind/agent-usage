// LIVE layer (live-agents PR 1): the in-memory store behind `POST /api/heartbeat`
// and `GET /api/live`, plus (PR 4) the validation for `POST /api/attention` —
// the second ingress, which marks a session as blocked waiting for a human.
// Its body is validated SEPARATELY (`parseAttention`) rather than as a variant
// of a heartbeat, because a heartbeat's counters are the input to the
// working/idle fold and a stamp has none: routed through `record()`, its
// vanished counters would read as movement and fabricate a `working` verdict
// for a session that is stopped at a prompt.
//
// Everything else in this dashboard is RETROSPECTIVE — transcripts land on disk,
// the scanner ingests them into `messages`, rollups read that. That pipeline can
// only ever show you what a session already finished doing, minutes late. The
// live layer is the other half: every open Claude Code session pipes its
// status-line JSON blob through `scripts/capture-session-heartbeat.sh`, which
// condenses it to ~300 bytes and POSTs it here every ~10s. So this module holds
// "what is running RIGHT NOW", keyed by (host, sessionId), latest write wins.
//
// Three properties are load-bearing and easy to get wrong:
//
//   1. STALENESS IS MEASURED AGAINST THE SERVER'S RECEIVE CLOCK, never the
//      heartbeat's own `capturedAt`. The senders are different machines with
//      independently drifting clocks; trusting their timestamps would let a
//      skewed host either pin a dead session alive forever or evict a live one.
//      `capturedAt` is retained for diagnostics only.
//   2. THE STORE IS BOUNDED. It is fed by an unauthenticated HTTP endpoint on a
//      Tailscale address, so both the number of keys (per-host session ceiling)
//      and the write rate (per-key throttle) are capped, and excess is DROPPED,
//      not errored — a misbehaving sender must not be able to grow the process
//      or turn into a log flood.
//   3. EACH KEY CARRIES A DERIVED-STATE RECORD ALONGSIDE THE RAW PAYLOAD. The
//      working/idle verdict is computed from counter advance ACROSS
//      heartbeats (see livestate.ts), so it needs somewhere per-key to
//      remember the last counters and when they last moved. The counter half
//      of that fold runs on the INGEST path, once per accepted beat, so the
//      clock advances on the senders' cadence rather than on whether anyone is
//      watching. The record is mirrored with the rest, so a restart resumes the
//      state machine instead of resetting every session's "working 4m" clock.
//
// A small JSON mirror under `data/` is written back so a server restart (which
// happens on every deploy) doesn't blank the panel for a full heartbeat period.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
// The validators and identity regexes, hoisted out of this file so the browser
// bundle can take them without taking `HeartbeatStore` (and `node:fs`) with
// them — see the header of `hbshared.ts` for the measurement. Imported for this
// file's own use and RE-EXPORTED below, because the server-side callers have
// always spelled them `from "./heartbeat"` and there is one definition either
// way.
import {
  HOST_RE,
  num,
  parseIdentity,
  REAPER_FRESH_MS,
  sanitizeOneLine,
  SESSION_ID_RE,
  str,
} from "./hbshared";
export { HOST_RE, num, parseIdentity, REAPER_FRESH_MS, sanitizeOneLine, SESSION_ID_RE, str };
// NOT a cycle any more, and it used to be one: `events.ts` took this file's
// identity regexes while this file took its headless-entrypoint constant.
// `hbshared.ts` above now owns that half, so the edge runs one way —
// `heartbeat -> events -> hbshared` — and `events.ts` imports this file not at
// all. Duplicating either constant instead is still how the two copies drift.
import { HEADLESS_ENTRYPOINT, TOOL_SUMMARY_MAX_CHARS, type HookEvent } from "./events";
// The agent-id vocabulary, from the scanner that defines it — the same import
// `livestate.ts` makes, and cycle-free: `parse.ts` imports only `project.ts`.
import { AGENT_ID_RE } from "./parse";
import { isClaudeAccount, type ClaudeAccount } from "./providers";
import {
  goneAtMs,
  IDLE_FOLD_MS,
  isGone,
  MAX_AGENTS_SEEN,
  type AgentToolTail,
  type LiveSessionState,
} from "./livestate";

/** Default mirror file for the in-memory store (see `HeartbeatStore`). */
export const DEFAULT_HEARTBEAT_PATH = "data/heartbeats.json";

/**
 * Hard body cap for `POST /api/heartbeat`. The real payload is ~300 bytes; 4 KB
 * is a generous ceiling that still refuses anything worth buffering. Enforced on
 * `Content-Length` BEFORE reading the body — `await req.json()` would have to
 * buffer the whole thing first to find out how big it was.
 */
export const HEARTBEAT_MAX_BYTES = 4096;

/**
 * Minimum spacing between accepted heartbeats for one (host, sessionId). The
 * capture script self-throttles to ~10s, so this is purely the server-side
 * backstop against a broken or hostile sender; it sits well below 10s so normal
 * jitter never costs a legitimate beat.
 */
export const HEARTBEAT_MIN_INTERVAL_MS = 4_000;

/**
 * Ceiling on distinct live sessions tracked per host. ~5-10 sessions heartbeat
 * per machine in practice; 64 is far above the working set and still bounds the
 * map. Beyond it, NEW keys are dropped while existing ones keep updating — so a
 * flood of junk session ids can never evict the real sessions.
 */
export const HEARTBEAT_MAX_SESSIONS_PER_HOST = 64;

/**
 * Ceiling on distinct live sessions tracked across ALL hosts.
 *
 * The per-host cap alone bounds nothing: `host` is attacker-chosen, so N invented
 * hostnames buy N × `maxPerHost` entries. This is the cap that actually bounds
 * the map (and therefore the mirror file and every `/api/live` response). Well
 * above the real working set — two machines × ~10 sessions.
 */
export const HEARTBEAT_MAX_SESSIONS_TOTAL = 512;

/**
 * Upper bound on how long a TOLD-IDLE session is retained.
 *
 * Told-idle rows are the headline feature — an idle session emits nothing at
 * all, so the 15-minute heartbeat-silence eviction would delete exactly the rows
 * this rewrite exists to keep. A session left open overnight is still open in
 * the morning, and the panel saying so is the whole point.
 *
 * 24 HOURS IS PR 7'S NUMBER, AND IT IS THE REAPER THAT PAID FOR IT. PR 6 shipped
 * an interim 90 minutes for one reason: nothing could yet detect a session that
 * died without saying so (`kill -9` emits no `SessionEnd` on either host), so a
 * 24 h bound would have meant every crashed session ghosting for a day, and the
 * 90-minute bound was the only thing sweeping them. With `reaper.ts` a crashed
 * session leaves within one 60 s sweep, so this bound goes back to being what it
 * was designed to be: not a ghost-cleaner, but the ANSWER TO A BROKEN REAPER.
 * If the sweep dies, rows age out in a day instead of accumulating until the
 * per-host ceiling locks new sessions out — a degraded panel rather than a
 * silent one.
 *
 * Capacity, re-checked at the new number: the mac pro mints 106-186 session ids
 * a day, but the great majority are headless and never enter the store at all
 * (see `upsertFromEvent`) — the sampled day had 32 non-headless. Against a
 * 64/host ceiling that fits, and `makeRoom`'s invariant covers the rest: a new
 * key is never refused while a tombstone or a folded-idle ghost is holding a
 * slot.
 */
export const TOLD_IDLE_MAX_MS = 24 * 60 * 60_000;

/**
 * The told-idle bound for a host with NO working reaper — PR 6's interim 90
 * minutes, kept alive on purpose.
 *
 * THE 24 H BOUND IS PAID FOR PER HOST, NOT GLOBALLY, and that is the whole
 * reason this constant still exists. The reaper is installed per machine: the
 * mini runs it in-process inside `serve`, and the mac pro's copy is a launchd
 * job a human has to install (`deploy/com.rune.agent-usage-reap.plist`) —
 * WHICH IS STILL NOT INSTALLED, re-checked 2026-09-05 against the deployed
 * dashboard: macpro had never reported a sweep (`lastReaperIso: null` on
 * `/api/live` in a 10-minute-old serve process), and the moment the startup
 * grace expired its idle rows were dropped on THIS constant rather than on the
 * 24 h one — the reaperless branch firing in production, not a hypothetical. A
 * single global 24 h bound therefore hands the reaperless machine the exact
 * regression PR 6 refused to ship: every crashed session ghosting on the panel
 * for a day, with nothing on that host able to notice it.
 *
 * So the bound is chosen per RECORD, from the reaper freshness of the host that
 * record belongs to (see `HeartbeatStoreOptions.reaperFresh`). A host whose
 * sweep is reporting gets 24 h, because something is watching. A host whose
 * sweep has never reported, or stopped reporting, gets this — the bound that is
 * itself the ghost-cleaner. The tightening is automatic in both directions: the
 * mac pro moves to 24 h the moment its launchd job lands, and back if it dies.
 */
export const TOLD_IDLE_NO_REAPER_MS = 90 * 60_000;

/**
 * `reaperFresh` with a STARTUP GRACE — the composition the server actually
 * wires, and the thing that stops `make restart` from wiping the panel.
 *
 * The bug it fixes, measured on the scratch server: reaper reports live in
 * memory and are deliberately not mirrored, so a freshly started process knows
 * of no sweep on any host. The in-process sweep skips its first pass (see the
 * reaper timer in server.ts), so nothing reports for a full interval. Meanwhile
 * `evict` runs on the very first `/api/live` poll, milliseconds in. Without a
 * grace every host reads UNCOVERED for that first minute, and every armed idle
 * row the mirror just restored on the generous 24 h bound — the rows the mirror
 * exists for — is older than 90 minutes and therefore permanently deleted. A
 * restart is exactly when the panel must not blank.
 *
 * So the process's own age counts as coverage: for the first `graceMs` after
 * start every host is treated as reaper-fresh, and after that only a real
 * report is. The window is the same `REAPER_FRESH_MS` a report buys, which is
 * the right size for the same reason — long enough to cover a slow first sweep,
 * short enough that a host with no reaper at all tightens within the hour.
 *
 * It can only ever RETAIN a row past its bound for the first few minutes of a
 * process's life; it can never keep one alive indefinitely, because the grace
 * is measured from a fixed instant and expires on its own.
 */
export function reaperFreshWithStartupGrace(
  startedAtMs: number,
  isFresh: (host: string, nowMs: number) => boolean,
  graceMs: number = REAPER_FRESH_MS,
): (host: string, nowMs: number) => boolean {
  return (host, nowMs) => nowMs - startedAtMs < graceMs || isFresh(host, nowMs);
}

/**
 * How long a TOMBSTONE is retained before eviction.
 *
 * Sized to the straggler window, not to the record's lifetime: the tombstone's
 * whole job is to be there when a `PostToolUse` that raced its `SessionEnd`
 * arrives, so that `upsertFromEvent` discards it instead of resurrecting the
 * session. Ten minutes is far beyond any observed POST delay and short enough
 * that tombstones are never a meaningful share of the store — which matters,
 * because they are the FIRST thing evicted when a host approaches its ceiling.
 */
export const TOMBSTONE_TTL_MS = 10 * 60_000;

/**
 * How long after a tombstone a HEARTBEAT is still treated as a straggler rather
 * than as proof the session is alive.
 *
 * The status line renders roughly every 10 s (self-throttled to >= 8 s), so a
 * beat that lands within one render interval of a `SessionEnd` is most likely
 * the one that was already in flight when the session ended — believing it
 * would undo a correct tombstone. Anything later is a render by a process that
 * is still running, which no terminal event has any business outranking; see
 * the revival branch in `record`.
 */
export const TOMBSTONE_REVIVAL_GRACE_MS = 15_000;

/**
 * The zmx/supacode session a Claude session runs inside (`$ZMX_SESSION`), as
 * the capture script reports it.
 *
 * DROPPED rather than escaped when it doesn't match: the panel interpolates
 * this name into a ttyd attach URL (`?arg=<name>`), so a value carrying a
 * quote, a scheme or a newline has no useful reading — there is no such zmx
 * session — and admitting one only moves the decision to whoever builds the
 * href. Same charset as a session id, at the length `zmx` names actually take.
 */
export const ZMX_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The zmx session name off a heartbeat body, or null when it isn't one.
 *
 * The RAW string is tested — deliberately NOT trimmed first. Trimming and then
 * validating makes `"  supa-other  "` the legal name of a DIFFERENT session, and
 * the ttyd this feeds runs `zmx attach <name>` with `-W`, which CREATES the
 * session it cannot find. So whitespace is not a formatting nuisance to clean
 * up here; it is a value the sender never sends and whose only reading would be
 * "some other session". Anything `ZMX_SESSION_RE` rejects becomes null.
 */
export function parseZmxSession(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return ZMX_SESSION_RE.test(raw) ? raw : null;
}

/** One condensed status-line blob, exactly as the capture script sends it. */
export interface Heartbeat {
  /** RAW `hostname -s` of the sender — mapped to the config vocabulary later. */
  host: string;
  /** Claude Code's session id; identical to `messages.session_id` (verified). */
  sessionId: string;
  /** The session's `workspace.current_dir`. Display fallback only, never stored. */
  cwd: string;
  /** Model display name (or id) currently selected. */
  model: string | null;
  /** Percent of the context window CONSUMED (0-100). */
  contextPct: number | null;
  /** Absolute context tokens in use, when the blob reports them. */
  contextTokens: number | null;
  /** `cost.total_cost_usd` — the session's spend, subagents included. */
  sessionCostUSD: number | null;
  /**
   * `cost.total_duration_ms`. WALL CLOCK: it advances on every status-line
   * render whether or not the session is doing anything, so it is NEVER a work
   * signal. Kept because it is the session's age, which is worth showing.
   */
  sessionDurationMs: number | null;
  /** The real session title straight from the blob (`session_name`). */
  sessionName: string | null;
  /**
   * The zmx/supacode session this Claude is running inside, or null — which
   * covers BOTH "not under zmx" and "a sender that predates the field", the
   * same "this pipe has never delivered" reading every other nullable here has.
   * It is what the panel's attach link opens.
   */
  zmxSession: string | null;
  /** The subscription the sender names, or null for an unlabelled sender. */
  account: ClaudeAccount | null;
  /** Sender's clock at capture. DIAGNOSTIC ONLY — see the file header. */
  capturedAt: string | null;
}

/**
 * One live session as held in the store.
 *
 * EXISTENCE IS DECOUPLED FROM HEARTBEATS (live-agents v2, PR 6). Through PR 5
 * this record equated the two: `latest` was non-optional, `record()` only
 * accepted a blob, eviction ran on the heartbeat receive clock, and the mirror
 * loader discarded anything without a valid blob. On the mac pro those two
 * lifetimes are now disjoint — an idle session emits no blobs at all, and a
 * headless one emits nothing but events — so both clocks are nullable and every
 * `latest.*` read is guarded.
 */
export interface HeartbeatRecord {
  /** Host in the CONFIG vocabulary (`mini` / `macpro`), post-alias-resolution. */
  host: string;
  /** How `host` was arrived at — `raw` means nothing matched (misconfigured). */
  hostVia: "alias" | "db" | "raw";
  /** The `hostname -s` the sender actually reported. */
  rawHost: string;
  sessionId: string;
  /**
   * Latest heartbeat for this key, or NULL for an event-only record — a session
   * the hooks told us about that has never rendered a status line (an idle mac
   * pro session, from the moment the server restarts onward). Earlier beats are
   * discarded, not merged.
   */
  latest: Heartbeat | null;
  /**
   * SERVER receive time of the last HEARTBEAT (ms), or null when none has ever
   * arrived. Null is not "old": it means this clock does not apply to this
   * record, and every consumer has to say which of the two clocks it means.
   */
  receivedAtMs: number | null;
  /** SERVER receive time of the last HOOK EVENT (ms), or null when none has. */
  lastEventAtMs: number | null;
  /**
   * SERVER receive time of the FIRST hook event ever seen for this record —
   * "armed since", surfaced on `/api/live` as `hooksFirstSeenIso`.
   *
   * Held per RECORD and never per host: the paste arms a machine going forward,
   * so a host-level flag would strand every pre-paste session as permanently
   * idle. Kept SEPARATE from `lastEventAtMs` (activity) because a healthy
   * all-idle host emits nothing for hours, and a rolling "no events lately"
   * window would declare exactly the feature's headline case unarmed.
   */
  hooksFirstSeenMs: number | null;
  /**
   * `CLAUDE_CODE_ENTRYPOINT` as last reported — `cli` for interactive, `sdk-cli`
   * for `claude -p`. The row-creation rule's honest discriminator (nothing in
   * any hook PAYLOAD distinguishes the two).
   */
  entrypoint: string | null;
  /**
   * Whether this session has earned a panel row yet.
   *
   * A `SessionStart` alone upserts existence but renders nothing: hooks fire for
   * every headless invocation reading the same settings.json, and 95 of the mac
   * pro's 127 sessions on a sampled day had fewer than five messages. The row
   * arrives with the first proof of interactivity — a `UserPromptSubmit`, any
   * non-`SessionStart` event, or a heartbeat (a TUI renders; a headless run
   * does not).
   */
  renderable: boolean;
  /** The session's `cwd` from its events — how a beat-less row gets a project. */
  eventCwd: string | null;
  /** `session_title` from an event, when the session is named. */
  eventTitle: string | null;
  /** `model` from an interactive `SessionStart`, when it carried one. */
  eventModel: string | null;
  /**
   * The subscription this session runs on; null means no sender has named one,
   * which reads as personal. An unlabelled signal never clears a label, so one
   * capture line wired without it cannot move a work session to the other view.
   */
  account: ClaudeAccount | null;
  /** Server receive time of the FIRST signal of any kind for this key. */
  firstSeenMs: number;
  /**
   * Working/idle verdict for this key, or null until something has computed
   * one. The store never derives it itself: it is written via `setDerived` by
   * BOTH the ingest path (counter fold, once per accepted beat) and the
   * `/api/live` handler (DB- and config-derived signals — transcript growth,
   * per-host lag — the store has no business knowing). The store's job is to
   * CARRY it, across heartbeats and across a restart via the mirror.
   */
  derived: LiveSessionState | null;
}

/**
 * One record on its way to the mirror file, with `derived.toolRing` REMOVED.
 *
 * `mirror()` stringifies whole records, so every field of `LiveSessionState` is
 * a field of `data/heartbeats.json` by default — which is the wrong default for
 * this one. The ring is up to 64 numbers per session, on a file rewritten on a
 * timer and re-read by every deploy, holding data that is worthless the moment
 * the process ends: `parseDerived` refuses to restore a ring precisely because
 * a previous process's observations cannot vouch for this one's window.
 *
 * The field is DELETED rather than nulled: absent is what a mirror written
 * before the field existed looks like, and `parseDerived` already returns `[]`
 * for both. `proseRingSinceMs` is left in — it is one number, it makes the
 * dumped record legible, and the loader re-dates it on the way back anyway.
 *
 * `turnStartMs` GOES WITH THE RING, for the same reason and not a new one: it
 * is the anchor the ring is counted from, and an anchor that outlived its ring
 * would let a restarted process count a fresh, nearly-empty ring against a turn
 * that started before it was watching — reporting `2 tools` about a turn that
 * has made ninety. Dropping both is what makes the restart answer `null`.
 *
 * `agentToolCount` GOES WITH THEM, and it is the same rule stated for the
 * per-agent counter: that map's whole contract is that an entry's EXISTENCE is
 * the window it counts over ("since this server first saw this agent do
 * anything"). A restored entry would move that window onto a PREVIOUS process's
 * observations — a count of calls this process never watched, drawn beside rows
 * it is otherwise narrating live. Dropping it makes the minutes after a restart
 * answer with NO count at all, which is the honest reading and the one the
 * chip's nullability was built for. Unlike the ring it is not merely wasteful
 * on disk; it would be wrong.
 */
function forMirror(rec: HeartbeatRecord): MirroredRecord {
  if (!rec.derived) return rec;
  const { toolRing: _ring, turnStartMs: _turn, agentToolCount: _counts, ...derived } = rec.derived;
  return { ...rec, derived };
}

/**
 * What a record looks like ON DISK — the live record minus the three fields the
 * mirror deliberately does not carry (the ring, the anchor it is counted from,
 * and the per-agent counter; they are dropped together, see `forMirror`).
 *
 * The type NAMES the omission, and that is all it does. It does not enforce it:
 * `LiveSessionState` is structurally assignable to `Omit<…, "toolRing">`, so
 * `forMirror` returning the record untouched still typechecks, and a field
 * added to `LiveSessionState` tomorrow round-trips to disk silently — which is
 * the rest-spread working as intended, since most fields SHOULD be mirrored.
 * The real guard is the byte assertion in `test/livestate.test.ts`: a full ring
 * of distinctive instants written, then the mirror file searched for them.
 */
type MirroredRecord = Omit<HeartbeatRecord, "derived"> & {
  derived: Omit<LiveSessionState, "toolRing" | "turnStartMs" | "agentToolCount"> | null;
};

/** A finite number off a mirrored record, or null. */
function mirroredMs(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Accept a mirrored derived record, or null when it isn't one.
 *
 * `nowMs` is the LOAD's own clock, threaded in rather than read here so both
 * call sites in one `load()` agree on it: it is the ceiling a mirrored
 * per-agent tail is clamped to (see `parseAgentTool`).
 */
function parseDerived(raw: unknown, nowMs: number): LiveSessionState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.state !== "working" && o.state !== "idle" && o.state !== "needs-attention") return null;
  if (typeof o.sinceMs !== "number" || !Number.isFinite(o.sinceMs)) return null;
  const counters: Record<string, number> = {};
  if (o.lastCounters && typeof o.lastCounters === "object") {
    for (const [k, v] of Object.entries(o.lastCounters as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) counters[k] = v;
    }
  }
  const needsAttentionAtMs = mirroredMs(o.needsAttentionAtMs);
  return {
    // A `needs-attention` state whose STAMP didn't survive the mirror (absent,
    // or not a finite number) degrades to `idle` rather than coming back red.
    // Red-with-no-stamp is the one unrecoverable row on the panel: `liveState`
    // clears the state via the stamp, so with no stamp there is nothing to
    // clear, nothing to age out at ATTENTION_STALE_MS, and no fold — a
    // permanent sort-first ghost. Same guard as `attentionMessage` below, which
    // has never been trusted without its stamp either.
    state: o.state === "needs-attention" && needsAttentionAtMs === null ? "idle" : o.state,
    sinceMs: o.sinceMs,
    lastCounters: counters,
    lastAdvancedAtMs: mirroredMs(o.lastAdvancedAtMs),
    // Absent in a mirror written before this field existed — null is the
    // correct reading of that ("no DB signal has vouched for it"), and the
    // next poll refills it.
    lastSignalAtMs: mirroredMs(o.lastSignalAtMs),
    // Restored across a restart on purpose: a deploy in the seconds after a
    // permission prompt must not swallow the one row on the panel that is
    // waiting for a human. `state` above is restored with it, so a mirror
    // written mid-prompt comes back red rather than as a bare `idle`.
    needsAttentionAtMs,
    // Never trusted from the mirror without its stamp — a message with no
    // stamp would be an excerpt with nothing to attach it to. Re-capped here
    // as well as on ingress: this file is on disk, where a deploy can touch it.
    attentionMessage:
      needsAttentionAtMs === null ? null : str(o.attentionMessage, ATTENTION_MESSAGE_MAX_CHARS),
    finishedHintUntilMs: mirroredMs(o.finishedHintUntilMs),
    // TOLD state (PR 6). Restored for the same reason the counters are: a deploy
    // must not blank the one thing that keeps idle sessions on the panel. A
    // mirror written before these fields existed reads as an UNARMED record
    // (`toldState: null`), which is the correct reading of it — that server
    // never saw a hook event — and the next event re-arms it.
    toldState: o.toldState === "working" || o.toldState === "idle" ? o.toldState : null,
    toldAtMs: mirroredMs(o.toldAtMs),
    toldPulseAtMs: mirroredMs(o.toldPulseAtMs),
    inTool: parseInTool(o.inTool),
    toldWatermarkMs: mirroredMs(o.toldWatermarkMs),
    toldTerminalWmMs: mirroredMs(o.toldTerminalWmMs),
    toldGoneAtMs: mirroredMs(o.toldGoneAtMs),
    inferred: o.inferred === true,
    compactionPending: o.compactionPending === true,
    // The tool tail (PR 8), re-sanitized on the way in for the same reason the
    // attention message is: this file is on disk, in a directory a deploy can
    // touch, and both fields end up on a page.
    // `sanitizeOneLine`, not `str`: it is the tool NAME the panel prints in
    // bold beside the summary, MCP servers name their own tools, and a BIDI
    // override in it reverses the summary next to it — see events.ts.
    lastToolName: sanitizeOneLine(o.lastToolName, 64),
    lastToolSummary: sanitizeOneLine(o.lastToolSummary, TOOL_SUMMARY_MAX_CHARS),
    // Restored so a restart mid-delegation does not cost the exact finish
    // marker for every agent already running (the notification path would still
    // catch them, minutes later). Re-validated like the in-tool set, and by the
    // same function: the keys are id-shaped and arrive off the same ingress.
    // The cap is the LIVE one (`MAX_AGENTS_SEEN`), not the in-tool set's 64 —
    // a mirror must not be able to restore a map larger than the transition
    // table would ever build, or a hand-edited file buys an oversized map that
    // then only shrinks.
    agentSeen: parseInTool(o.agentSeen, MAX_AGENTS_SEEN),
    // The PER-AGENT tool tail, restored for the reason its parent map is: a
    // restart mid-delegation must not blank what every running subagent is on.
    // Absent in a mirror written before this field existed, which reads
    // correctly as "no agent tail known" and refills on the next tool event.
    agentTool: parseAgentTool(o.agentTool, nowMs),
    // THE PER-AGENT COUNT IS NOT RESTORED EITHER, and unlike its neighbour
    // above that is a correctness rule rather than a size one: an entry in that
    // map IS the window it counts over ("since this server first saw this agent
    // do anything"), so a restored one would report a previous process's
    // observations as this one's. Empty here means the chip draws nothing until
    // the agent's next call — no element, never a confident `0`. Nothing is
    // parsed off `o` at all; the mirror does not carry the field to parse.
    agentToolCount: {},
    // THE RING IS NOT RESTORED, and the mirror does not carry one to restore
    // (`mirror()` strips it on the way out). Liveness, not history: 64
    // timestamps per session, times a per-host session ceiling, in a file every
    // deploy rewrites — for a counter whose whole subject is what has happened
    // since the last sentence, which a previous process's window cannot speak
    // to anyway.
    toolRing: [],
    turnStartMs: null,
    // ...and THIS is what stops that empty ring from lying. Re-dated to the
    // LOAD's clock rather than read from the file: the field is the instant
    // this ring began observing, a restored one would vouch for a window this
    // process never watched, and the resulting `toolsSince: 0` on a busy
    // delegating session is the exact false "idle-blocked" reading the counter
    // exists to prevent. `toolsSinceAnchor` returns null until the sentence is
    // a full skew allowance INSIDE this window.
    proseRingSinceMs: nowMs,
  };
}

/**
 * Accept a mirrored per-agent tool tail map: agent-id-shaped keys, finite
 * instants, both strings RE-SANITIZED, capped at `MAX_AGENTS_SEEN`.
 *
 * `parseInTool` cannot be reused — it validates `Record<string, number>`, and
 * these values are objects with two attacker-influenced strings in them. The
 * re-sanitization is the same one `lastToolName`/`lastToolSummary` get above and
 * is there for the same stated reason: this file is on disk in a directory a
 * deploy can touch, and both fields end up on a page. The key gate is
 * `AGENT_ID_RE` rather than `SESSION_ID_RE`, because these keys are agent ids —
 * the same vocabulary `noteAgent` admits to the live map.
 *
 * `atMs` is CLAMPED to the load's own clock, the discipline `subagentFinish`
 * applies to a sender's `capturedAt`: the read-side age-out is
 * `nowMs - atMs <= IN_TOOL_MAX_AGE_MS`, which a FUTURE stamp satisfies forever,
 * so a corrupt or hand-edited entry dated 2099 would narrate one tool call for
 * the rest of the process's life and survive every restart that re-read the
 * file. No skew allowance is granted (unlike `subagentFinish`, whose input is a
 * remote sender's clock): every legitimate `atMs` here was written by THIS
 * server's own `Date.now()`, so a mirror ahead of the loader's clock is
 * corruption, not skew.
 *
 * The cap keeps the LAST `MAX_AGENTS_SEEN` valid entries, not the first. The
 * live map's insertion order is least-recently-ACTIVE first (`setAgentToolTail`
 * deletes before it sets, and sheds from the front), and the mirror preserves
 * that order — so truncating from the front would restore exactly the 32
 * stalest tails of an oversized file and drop the running agents' ones, which
 * is the opposite of what the bound is for.
 */
function parseAgentTool(raw: unknown, nowMs: number): Record<string, AgentToolTail> {
  const out: Record<string, AgentToolTail> = {};
  if (!raw || typeof raw !== "object") return out;
  // A rolling window rather than a collect-then-slice: the entry count is
  // attacker-influenced, and this way nothing wider than the cap is ever held.
  const kept: [string, AgentToolTail][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!AGENT_ID_RE.test(k)) continue;
    if (!v || typeof v !== "object") continue;
    const t = v as Record<string, unknown>;
    const stamped = mirroredMs(t.atMs);
    if (stamped === null) continue;
    const atMs = Math.min(stamped, nowMs);
    // A tail with no NAME is not a tail: the name is the only half that is
    // always rendered, and an entry carrying a summary alone would print a
    // bare argument with nothing to attach it to.
    const name = sanitizeOneLine(t.name, 64);
    if (name === null) continue;
    kept.push([k, { name, summary: sanitizeOneLine(t.summary, TOOL_SUMMARY_MAX_CHARS), atMs }]);
    if (kept.length > MAX_AGENTS_SEEN) kept.shift();
  }
  for (const [k, tail] of kept) out[k] = tail;
  return out;
}

/**
 * Accept a mirrored id-keyed map: id-shaped keys, finite instants, capped.
 *
 * Re-validated on load rather than trusted: this file is on disk in a dir a
 * deploy can touch, and the set's keys arrive off an unauthenticated ingress. An
 * unbounded or garbage set here would suspend the decay forever on whatever
 * session it was attached to.
 */
function parseInTool(raw: unknown, max = 64): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= max) break;
    if (!SESSION_ID_RE.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/**
 * Hard body cap for `POST /api/attention` — the same 4 KB ceiling, enforced the
 * same way (on `Content-Length`, before the body is read). The real payload is
 * smaller than a heartbeat's; the cap is about what the server is willing to
 * buffer, not about what the sender should need.
 */
export const ATTENTION_MAX_BYTES = 4096;

/**
 * Minimum spacing between accepted attention stamps for one session.
 *
 * The hook fires once per prompt, so this never bites in normal operation; it
 * is the backstop for a hook wired into a loop, on an ingress with no auth. It
 * matches the heartbeat's floor for the same reason it exists there.
 */
export const ATTENTION_MIN_INTERVAL_MS = 4_000;

/**
 * Cap on the hook message excerpt kept with a stamp.
 *
 * The message is the useful context on a red row ("Claude needs your permission
 * to use Bash"), and it is also attacker-supplied text that ends up in a JSON
 * payload and on a page. Short enough to fit a row, long enough to name the
 * tool.
 */
export const ATTENTION_MESSAGE_MAX_CHARS = 120;

/** One needs-attention stamp, exactly as `scripts/capture-needs-attention.sh` sends it. */
export interface AttentionSignal {
  /** RAW `hostname -s` of the sender. Diagnostic only — see `parseAttention`. */
  host: string;
  /** The hook's `session_id`; the same id space as the heartbeat's (same CLI). */
  sessionId: string;
  /** Sanitized excerpt of the hook's `message`, or null when it carried none. */
  message: string | null;
  /**
   * The hook's `notification_type` (`permission_prompt`, `idle_prompt`, …), or
   * null on a stamp from a capture script that predates PR 6.
   *
   * Carried because the two types mean opposite things about a session the
   * hooks have told us about, in EITHER told state. A `permission_prompt` is a
   * request and is always right — on a working session the tool call that
   * raised it is the work, on an idle one it is the whole reason the session
   * stopped. An `idle_prompt` is a timer and is overridden by both: on a
   * working session it is a false red (the mini's probe caught it firing while
   * a backgrounded shell was still running), and on an idle one it is
   * redundant with a `Stop` that already dated the idle exactly. See the two
   * overrides in `/api/attention`.
   */
  notificationType: string | null;
  /** Sender's clock at capture. DIAGNOSTIC ONLY — see the file header. */
  capturedAt: string | null;
}

/** `sanitizeOneLine` at the needs-attention cap — the PR 4 spelling, kept. */
export function sanitizeAttentionMessage(raw: unknown): string | null {
  return sanitizeOneLine(raw, ATTENTION_MESSAGE_MAX_CHARS);
}

/**
 * Strictly validate a decoded attention body, returning null when it is not one.
 *
 * Same identity discipline as `parseHeartbeat`, and for the same reasons: the
 * session id is the key this stamp is filed under and is validated at FULL
 * length against the same charset (it comes from the same CLI, so it is the
 * same id space), and the host is charset-checked because it reaches
 * `console.warn`. The host is NOT used to resolve a dashboard label here — the
 * stamp attaches to a session that is already in the store under a label the
 * heartbeat path resolved — so this endpoint never triggers a DB lookup at all,
 * which is one fewer thing an unauthenticated sender can spend.
 */
export function parseAttention(raw: unknown): AttentionSignal | null {
  const id = parseIdentity(raw);
  if (!id) return null;
  const { o, host, sessionId } = id;
  return {
    host,
    sessionId,
    message: sanitizeAttentionMessage(o.message),
    notificationType: str(o.notificationType, 40),
    capturedAt: str(o.capturedAt, 40),
  };
}

/**
 * The `notification_type` that is a TIMER, not a request.
 *
 * `idle_prompt` fires 60 seconds after `Stop` — on a genuinely idle session
 * (measured, replicated three times on the mini) AND on a session whose
 * backgrounded work is still running, which is the false red this whole feature
 * exists to avoid. It fires after EVERY turn either way, so it cannot tell a
 * session that stopped to ask you something from one that simply finished.
 *
 * That makes it the only notification type a TOLD state can contradict, in
 * both directions, and the only one either override touches: told-working
 * outranks it because the turn is still going, and told-idle outranks it
 * because `Stop` already dated the idle exactly and more precisely than a
 * 60-second timer can. Every other type is a request from the CLI for a human,
 * which no told state contradicts. See `/api/attention`.
 */
export const ATTENTION_TIMER_TYPE = "idle_prompt";

/**
 * Strictly validate a decoded heartbeat body, returning null when it is not one.
 *
 * "Strictly" applies to the two fields that key the store (`host`, `sessionId`):
 * a body missing either, or carrying a session id that isn't uuid-shaped, is
 * rejected outright. Every other field is best-effort — a torn write from a
 * status-line render that got killed mid-`jq` (the PR 0 probe saw these in the
 * wild) still carries a usable identity, and showing a live session with a blank
 * cost beats dropping it. Wrong-typed optional fields become null rather than
 * failing the whole beat.
 */
export function parseHeartbeat(raw: unknown): Heartbeat | null {
  // Both key fields are validated at FULL length, never truncated first — see
  // `parseIdentity`, which is that rule, shared with the other two ingresses.
  const id = parseIdentity(raw);
  if (!id) return null;
  const { o, host, sessionId } = id;

  return {
    host,
    sessionId,
    cwd: str(o.cwd, 512) ?? "",
    model: str(o.model, 128),
    contextPct: num(o.contextPct, 0, 100),
    contextTokens: num(o.contextTokens, 0, Number.MAX_SAFE_INTEGER),
    sessionCostUSD: num(o.sessionCostUSD, 0, 1e9),
    sessionDurationMs: num(o.sessionDurationMs, 0, Number.MAX_SAFE_INTEGER),
    sessionName: str(o.sessionName, 200),
    // Not `str`, which truncates: an over-long or off-charset name is dropped
    // outright, because a cut zmx name is some OTHER session's name (see
    // `ZMX_SESSION_RE`).
    zmxSession: parseZmxSession(o.zmxSession),
    account: isClaudeAccount(o.account) ? o.account : null,
    capturedAt: str(o.capturedAt, 40),
  };
}

/** What `HeartbeatStore.record` did with a beat. All three are non-errors. */
export type RecordOutcome = "accepted" | "throttled" | "over-capacity";

export interface HeartbeatStoreOptions {
  /**
   * Mirror file, so a restart doesn't blank the panel. `null` disables both the
   * load and the writes (tests, and any read-only deployment).
   */
  path?: string | null;
  /**
   * Age (ms) at which an UNARMED key with no fresh heartbeat is evicted.
   *
   * Deliberately still fed from `STALE_SNAPSHOT_SECONDS` by the server, and
   * deliberately NOT redefined: that constant also governs rate-limit snapshot
   * staleness at two unrelated sites. The told-idle bound is its own option
   * below rather than a redefinition of this one.
   */
  staleMs?: number;
  /**
   * Age (ms) at which a TOLD-IDLE key is evicted — 24 h (see
   * `TOLD_IDLE_MAX_MS`), raised from PR 6's interim 90 minutes now that the
   * reaper detects a gone session within one 60 s sweep.
   *
   * ITS OWN OPTION, deliberately, and never a redefinition of `staleMs` above:
   * that one is fed from `STALE_SNAPSHOT_SECONDS`, which also governs rate-limit
   * snapshot staleness at two unrelated sites, and widening it to a day there
   * would have quietly stopped the limits panel ever flagging a stale snapshot.
   */
  toldIdleMs?: number;
  /**
   * The told-idle bound for a record on a host with no fresh reaper report —
   * `TOLD_IDLE_NO_REAPER_MS` (90 min). See that constant: reaper coverage is per
   * machine, so the bound has to be too.
   */
  toldIdleNoReaperMs?: number;
  /**
   * Whether `host` (in the CONFIG vocabulary — the label records carry) has
   * reported a reaper pass recently enough to be trusted to notice a dead
   * session.
   *
   * A HOOK RATHER THAN A DEPENDENCY, deliberately: the store must not know what
   * a reaper report is, where they arrive (`POST /api/reaper`, or the
   * in-process sweep), or how fresh is fresh. The server owns `ReaperReports`
   * and passes this closure in; the store's only question is which of its two
   * told-idle bounds applies to the record in front of it.
   *
   * Absent, every host reads as UNCOVERED and gets the 90-minute bound. That is
   * the conservative default in the direction that matters — a store with no
   * knowledge of any reaper must not promise a day of retention that nothing is
   * cleaning up behind.
   */
  reaperFresh?: (host: string, nowMs: number) => boolean;
  /** How long a tombstone is kept for straggler matching (`TOMBSTONE_TTL_MS`). */
  tombstoneTtlMs?: number;
  minIntervalMs?: number;
  maxPerHost?: number;
  /** Ceiling across ALL hosts — the cap that actually bounds the map. */
  maxTotal?: number;
  /** Minimum spacing between mirror writes; the map itself is the source of truth. */
  mirrorIntervalMs?: number;
}

/** What `HeartbeatStore.upsertFromEvent` did with an event. All are non-errors. */
export type EventOutcome = "accepted" | "over-capacity" | "suppressed";

/**
 * The clock a record's AGE is measured on: the freshest of its two receive
 * clocks, or its first-seen instant when it has somehow neither.
 *
 * Every ordering, eviction and fold decision that used to read `receivedAtMs`
 * reads this instead — that field is null on an event-only record, and
 * `NaN`-comparing it silently failed OPEN (`NaN < 4000` is false, so `precheck`
 * would have waved through every beat) or never at all (`NaN > staleMs` is
 * false, so `evict` would have kept a record forever).
 */
export function recordActivityMs(rec: HeartbeatRecord): number {
  // A fold, not a filtered `Math.max(...)`: this is the store's sort key and is
  // called twice per comparison in `entries`, plus once per record in `evict`
  // and `reclaim`. The array-and-spread form allocated on every one of them.
  let best = -Infinity;
  const r = rec.receivedAtMs;
  if (typeof r === "number" && Number.isFinite(r)) best = r;
  const e = rec.lastEventAtMs;
  if (typeof e === "number" && Number.isFinite(e) && e > best) best = e;
  return Number.isFinite(best) ? best : rec.firstSeenMs;
}

const KEY_SEP = "\u0000";

/**
 * Bounded, latest-wins map of live sessions keyed `(host, sessionId)`.
 *
 * Eviction is lazy (on read) rather than on a timer: there is no background work
 * to leak if the server is stopped, and the only consumer that cares — the
 * `/api/live` handler — is exactly where the current time is known.
 */
export class HeartbeatStore {
  private readonly map = new Map<string, HeartbeatRecord>();
  private readonly path: string | null;
  readonly staleMs: number;
  readonly toldIdleMs: number;
  readonly toldIdleNoReaperMs: number;
  private readonly reaperFresh: (host: string, nowMs: number) => boolean;
  private readonly tombstoneTtlMs: number;
  private readonly minIntervalMs: number;
  private readonly maxPerHost: number;
  private readonly maxTotal: number;
  private readonly mirrorIntervalMs: number;
  private lastMirrorMs = 0;
  private dirty = false;

  constructor(opts: HeartbeatStoreOptions = {}) {
    this.path = opts.path === undefined ? DEFAULT_HEARTBEAT_PATH : opts.path;
    this.staleMs = opts.staleMs ?? 15 * 60_000;
    this.toldIdleMs = opts.toldIdleMs ?? TOLD_IDLE_MAX_MS;
    this.toldIdleNoReaperMs = opts.toldIdleNoReaperMs ?? TOLD_IDLE_NO_REAPER_MS;
    this.reaperFresh = opts.reaperFresh ?? (() => false);
    this.tombstoneTtlMs = opts.tombstoneTtlMs ?? TOMBSTONE_TTL_MS;
    this.minIntervalMs = opts.minIntervalMs ?? HEARTBEAT_MIN_INTERVAL_MS;
    this.maxPerHost = opts.maxPerHost ?? HEARTBEAT_MAX_SESSIONS_PER_HOST;
    this.maxTotal = opts.maxTotal ?? HEARTBEAT_MAX_SESSIONS_TOTAL;
    this.mirrorIntervalMs = opts.mirrorIntervalMs ?? 15_000;
    this.load();
  }

  private static key(host: string, sessionId: string): string {
    return `${host}${KEY_SEP}${sessionId}`;
  }

  /**
   * The record for a session id, whatever host label it is currently filed
   * under. A linear scan over a map the caps hold to a few hundred entries — a
   * second index would have to be kept honest across eviction, reload and the
   * host-upgrade move, which is more surface than the scan costs.
   */
  private findBySession(sessionId: string): [string, HeartbeatRecord] | null {
    for (const e of this.map) if (e[1].sessionId === sessionId) return e;
    return null;
  }

  /**
   * The verdict `record` would reach WITHOUT knowing the resolved host.
   *
   * Host resolution can cost a DB query, and a beat that is about to be
   * throttled or dropped for capacity has no use for its answer. Both of those
   * outcomes are decidable from the session id alone (a session's record is
   * found by id, and the total ceiling is host-independent), so the endpoint
   * asks here first and only resolves when this returns null. Without it, every
   * novel session id an unauthenticated sender invents buys an unthrottled
   * query.
   */
  precheck(sessionId: string, nowMs: number): RecordOutcome | null {
    const existing = this.findBySession(sessionId);
    if (existing) {
      // NULL-CLOCK SEMANTICS, stated: the heartbeat throttle is keyed to the
      // HEARTBEAT clock alone, so a record that has never had a beat (an
      // event-only session whose status line has not rendered yet) is never
      // throttled. That is the intended reading — its first beat should land
      // immediately — and it is now explicit rather than an accident of
      // `NaN < 4000` being false, which failed open in the same direction by
      // luck rather than by decision.
      const last = existing[1].receivedAtMs;
      return last !== null && nowMs - last < this.minIntervalMs ? "throttled" : null;
    }
    return this.capacityForNewKey(nowMs);
  }

  /**
   * The capacity half both prechecks share: evict what has aged out, then answer
   * whether a NEW key would fit (shedding a tombstone or a ghost if it must).
   *
   * It is deliberately the same code for both ingresses rather than the same
   * three lines twice — the sequence has a side effect (`evict`, then `reclaim`)
   * whose ORDER is load-bearing, and two copies of it is two places for that
   * order to drift.
   */
  private capacityForNewKey(nowMs: number): "over-capacity" | null {
    this.evict(nowMs);
    return this.map.size >= this.maxTotal && !this.reclaim(null, nowMs)
      ? "over-capacity"
      : null;
  }

  /**
   * The capacity verdict for a NEW event-borne session, without resolving its
   * host — the same precheck-before-resolve discipline the heartbeat path uses,
   * and for the same reason: without it, every novel session id an
   * unauthenticated sender invents buys an unthrottled DB lookup.
   *
   * There is no rate half here: the per-HOST token bucket in front of
   * `/api/event` is the rate ceiling (see events.ts), and a per-session floor is
   * exactly the shape that would drop the `Stop` after a turn's last tool call.
   *
   * It takes the record the handler ALREADY found rather than a session id, so
   * one event costs one `findBySession` instead of three (precheck, upsert, and
   * the handler's own headless-suppression test). It also has a side effect —
   * `evict` and possibly `reclaim` — so the handler must not reach it with an
   * event it is going to suppress: a probe caught the reclaim deleting a real
   * folded-idle row on behalf of a headless invocation that was then dropped.
   */
  precheckEvent(existing: HeartbeatRecord | null, nowMs: number): "over-capacity" | null {
    if (existing) return null;
    return this.capacityForNewKey(nowMs);
  }

  /**
   * Record one validated heartbeat under an already-resolved host label.
   *
   * Returns WHY a beat was not stored so the endpoint can answer 200 either way:
   * throttling and capacity are normal steady-state outcomes of an unauthenticated
   * ingress, not client errors, and answering 429/507 would only teach senders to
   * retry — which is the opposite of what a rate cap wants.
   */
  record(
    hb: Heartbeat,
    resolved: { host: string; via: "alias" | "db" | "raw" },
    nowMs: number,
  ): RecordOutcome {
    const key = HeartbeatStore.key(resolved.host, hb.sessionId);
    // A session id identifies ONE session, whatever host label it currently
    // resolves under, so the lookup is by session id rather than by key. This is
    // what makes host resolution sticky-upgradeable: a brand-new session on an
    // unaliased host necessarily resolves `raw` first (its rows don't exist
    // yet), then `db` once ingest lands. Keying on (host, sessionId) alone would
    // leave BOTH records live for a full stale window — the same session
    // rendered twice, in two host groups, its cost counted twice. Last
    // resolution wins, and the old key is moved rather than duplicated.
    const existing = this.findBySession(hb.sessionId);
    if (existing) {
      const [prevKey, prev] = existing;
      // Null heartbeat clock => no beat has ever been throttled against, so the
      // first beat for an event-only record always lands. See `precheck`.
      if (prev.receivedAtMs !== null && nowMs - prev.receivedAtMs < this.minIntervalMs) {
        return "throttled";
      }
      if (prevKey !== key) {
        this.map.delete(prevKey);
        prev.host = resolved.host;
        prev.sessionId = hb.sessionId;
      }
      prev.latest = hb;
      if (hb.account) prev.account = hb.account;
      prev.receivedAtMs = nowMs;
      prev.rawHost = hb.host;
      prev.hostVia = resolved.via;
      // A status line renders only for an interactive TUI, so a beat is proof of
      // interactivity in its own right — the other half of the row-creation rule
      // (see `renderable`), and the reason a session already open at paste time
      // shows up without waiting for its next prompt.
      prev.renderable = true;
      // ...which makes it a REVIVAL too, on the same footing as `SessionStart`
      // and `UserPromptSubmit` (see `applyHookEvent`). A tombstone is a claim
      // that the session is over; a status line that renders after it is the
      // session saying otherwise, and without this a live session tombstoned by
      // a spurious `SessionEnd{other}` was hidden for the whole 10-minute TTL
      // and then REBORN as a new record, losing its history and its clocks.
      // The grace is what keeps a beat that was already in flight when the
      // session really ended from undoing a correct tombstone: the status line
      // renders about every 10 s, so anything later than that is a new render
      // by a process that is still alive.
      //
      // AND THAT LAST SENTENCE IS WHY THIS IS SAFE AGAINST THE REAPER (PR 7),
      // which is the case worth spelling out rather than assuming. A `Reaped`
      // tombstone says a pid was not running when the sweep looked. A heartbeat
      // is not a replayed or synced artefact — `capture-session-heartbeat.sh`
      // POSTs directly with `--max-time 1`, so it is at most ~1 s old on
      // arrival, never the minutes-scale lag of the transcript rsync. So a beat
      // received MORE than 15 s after a reap cannot be a straggler from the
      // session's last render: it is a status line that rendered after the
      // reaper declared its process dead, which means the reap was WRONG (a
      // `comm` misread, a pid probe that failed transiently) and reviving is the
      // repair. Believing the tombstone instead would hide a live session for
      // the full TTL and then re-mint it as a new record with no history.
      // A genuinely dead session has no renderer left to produce that beat.
      const goneMs = goneAtMs(prev.derived);
      if (goneMs !== null && nowMs - goneMs > TOMBSTONE_REVIVAL_GRACE_MS && prev.derived) {
        prev.derived = { ...prev.derived, toldGoneAtMs: null };
      }
      this.map.set(key, prev);
      this.dirty = true;
      this.mirror(nowMs);
      return "accepted";
    }

    // New key: enforce the ceilings, but only after clearing out dead entries —
    // a machine that churns through short sessions would otherwise hit the cap
    // on stale keys that were about to be evicted anyway.
    if (!this.makeRoom(resolved.host, nowMs)) return "over-capacity";

    this.map.set(key, {
      host: resolved.host,
      hostVia: resolved.via,
      rawHost: hb.host,
      sessionId: hb.sessionId,
      latest: hb,
      receivedAtMs: nowMs,
      lastEventAtMs: null,
      hooksFirstSeenMs: null,
      entrypoint: null,
      renderable: true,
      eventCwd: null,
      eventTitle: null,
      eventModel: null,
      account: hb.account,
      firstSeenMs: nowMs,
      derived: null,
    });
    this.dirty = true;
    this.mirror(nowMs);
    return "accepted";
  }

  /**
   * Create or refresh the record ONE hook event belongs to.
   *
   * This is the path that decouples existence from heartbeats: it can MINT a
   * record for a session that has never rendered a status line, which is the
   * normal case on the mac pro (an idle session emits no blobs at all) and the
   * only case for a session opened after the last restart on a host whose
   * dashboard is asleep.
   *
   * It resolves the host itself — with the resolver's negative-TTL memo, which
   * is load-bearing here rather than merely nice: a brand-new session has NO
   * rows in `messages`, so the DB tier necessarily answers "unknown", and
   * without the negative TTL that answer would be cached for the session's whole
   * life and the row would sit under a raw hostname forever.
   *
   * NO STATE IS DECIDED HERE. The transition table is `applyHookEvent`'s, called
   * by the endpoint on the record this returns — the store's job is where the
   * record lives, not what it means.
   *
   * `suppressed` is the row-creation rule at its cheapest: a headless
   * `claude -p` event that would CREATE a record is dropped outright rather than
   * stored-and-hidden. Storing them would let a scripted host burn its whole
   * 64-session ceiling on invocations that live six seconds and can never
   * appear on the panel — a silent lockout of the real sessions, which is the
   * exact failure the ceiling exists to prevent.
   */
  upsertFromEvent(
    ev: HookEvent,
    resolved: { host: string; via: "alias" | "db" | "raw" },
    nowMs: number,
    /**
     * The record the handler already looked up, when it has one. `undefined`
     * means "look it up here" (the store's own tests, and any caller that has
     * not); an explicit `null` means "known absent" and skips the scan.
     */
    known?: HeartbeatRecord | null,
  ): { outcome: EventOutcome; rec: HeartbeatRecord | null } {
    const key = HeartbeatStore.key(resolved.host, ev.sessionId);
    const existing =
      known === undefined
        ? this.findBySession(ev.sessionId)
        : known
          ? ([HeartbeatStore.key(known.host, known.sessionId), known] as [string, HeartbeatRecord])
          : null;
    if (existing) {
      const [prevKey, prev] = existing;
      if (prevKey !== key) {
        this.map.delete(prevKey);
        prev.host = resolved.host;
      }
      prev.rawHost = ev.host;
      prev.hostVia = resolved.via;
      prev.lastEventAtMs = nowMs;
      prev.hooksFirstSeenMs = prev.hooksFirstSeenMs ?? nowMs;
      if (ev.entrypoint) prev.entrypoint = ev.entrypoint;
      if (ev.cwd) prev.eventCwd = ev.cwd;
      if (ev.sessionTitle) prev.eventTitle = ev.sessionTitle;
      if (ev.model) prev.eventModel = ev.model;
      if (ev.account) prev.account = ev.account;
      if (ev.event !== "SessionStart") prev.renderable = true;
      this.map.set(key, prev);
      this.dirty = true;
      this.mirror(nowMs);
      return { outcome: "accepted", rec: prev };
    }

    if (ev.entrypoint === HEADLESS_ENTRYPOINT) return { outcome: "suppressed", rec: null };
    if (!this.makeRoom(resolved.host, nowMs)) return { outcome: "over-capacity", rec: null };

    const rec: HeartbeatRecord = {
      host: resolved.host,
      hostVia: resolved.via,
      rawHost: ev.host,
      sessionId: ev.sessionId,
      latest: null,
      receivedAtMs: null,
      lastEventAtMs: nowMs,
      hooksFirstSeenMs: nowMs,
      entrypoint: ev.entrypoint,
      // `SessionStart` alone is existence, not a row — see `renderable`.
      renderable: ev.event !== "SessionStart",
      eventCwd: ev.cwd,
      eventTitle: ev.sessionTitle,
      eventModel: ev.model,
      account: ev.account,
      firstSeenMs: nowMs,
      derived: null,
    };
    this.map.set(key, rec);
    this.dirty = true;
    this.mirror(nowMs);
    return { outcome: "accepted", rec };
  }

  /**
   * Make room for one new key on `host`, or report that there is none.
   *
   * THE INVARIANT, and it has a test: a new session key is NEVER refused while
   * any tombstone or folded-idle row exists. The store drops NEW keys when full
   * (rather than evicting old ones), which is the right default — a flood of
   * invented ids must not be able to push the real sessions out — but it makes
   * "full" a silent lockout: new sessions simply stop appearing, and nothing
   * says so. With told-idle rows retained for 24 hours instead of 15 minutes
   * (PR 7 — see `TOLD_IDLE_MAX_MS`), that ceiling is much closer than it was, so
   * reaching it has to degrade to shedding the least valuable rows instead.
   *
   * The order is the value order: dead tombstones first (they exist only to
   * match stragglers), then the least-recently-active folded-idle rows (a ghost
   * tab, already collapsed away in the panel). A working session is never shed.
   *
   * Sizing, measured: the mac pro mints 106-186 distinct session ids/day, but
   * the great majority are headless and never enter the store at all (see
   * `upsertFromEvent`) — 32 of 127 on the sampled day were not. Against the
   * 24 h told-idle bound that is ~32 rows on a 64/host ceiling in the worst
   * case, and the reaper removes the crashed ones long before then. So this path
   * is the backstop for a pathological day plus a broken sweep, not the steady
   * state.
   */
  private makeRoom(host: string, nowMs: number): boolean {
    this.evict(nowMs);
    for (;;) {
      let onHost = 0;
      for (const r of this.map.values()) if (r.host === host) onHost++;
      if (this.map.size < this.maxTotal && onHost < this.maxPerHost) return true;
      // Only shed from the host that is actually full: shedding a row on
      // another host to satisfy a per-host ceiling would be theft.
      const from = onHost >= this.maxPerHost ? host : null;
      if (!this.reclaim(from, nowMs)) return false;
    }
  }

  /**
   * Drop ONE shed-able record (optionally restricted to a host), or report none.
   *
   * Only two kinds of record are shed-able, and the narrowness is the point:
   * TOMBSTONES (dead by definition, kept only to match stragglers) and
   * FOLDED-IDLE rows (idle with nothing of any kind for `IDLE_FOLD_MS` — the
   * ghost tabs the panel already collapses away). Everything else is refused
   * room, INCLUDING a record nothing has folded yet: a brand-new record has no
   * derived state at all, and treating that as idle would hand a sender that
   * invents session ids the eviction lever the ceiling exists to deny it. So the
   * shipped guarantee — a flood of junk ids can never push the real sessions out
   * — survives PR 6 intact, and the invariant it now also has is the converse: a
   * new key is never refused while a tombstone or a ghost is holding a slot.
   *
   * Oldest first within each tier, so the row that has been dead longest goes.
   */
  private reclaim(host: string | null, nowMs: number): boolean {
    let victim: [string, HeartbeatRecord] | null = null;
    let victimRank = -1;
    let victimAge = -1;
    for (const e of this.map) {
      const r = e[1];
      if (host !== null && r.host !== host) continue;
      const age = nowMs - recordActivityMs(r);
      const rank = isGone(r.derived)
        ? 2
        : r.derived?.state === "idle" && age > IDLE_FOLD_MS
          ? 1
          : 0;
      if (rank === 0) continue;
      if (rank > victimRank || (rank === victimRank && age > victimAge)) {
        victim = e;
        victimRank = rank;
        victimAge = age;
      }
    }
    if (!victim) return false;
    this.map.delete(victim[0]);
    this.dirty = true;
    return true;
  }

  /**
   * Attach a freshly computed derived state to a record this store owns.
   *
   * Takes the record (as handed out by `entries`) rather than a key, so the
   * caller can't file a verdict under a key that has since moved hosts — the
   * sticky host upgrade in `record` MOVES a session between keys, and a
   * key-addressed setter would silently write into a hole after that.
   */
  setDerived(rec: HeartbeatRecord, derived: LiveSessionState, nowMs: number): void {
    rec.derived = derived;
    this.dirty = true;
    this.mirror(nowMs);
  }

  /**
   * The record for a session id, or null. Exists so the ingest path can fold
   * the counter signal into the record it just wrote (see `setDerived`) without
   * walking `entries`, which evicts and sorts the whole map per beat.
   */
  find(sessionId: string): HeartbeatRecord | null {
    return this.findBySession(sessionId)?.[1] ?? null;
  }

  /**
   * The told-idle bound that applies to a record on `host` right now.
   *
   * Public because the payload has to be able to SAY which bound a host group is
   * living under — a panel that reports 24 h uniformly while half the hosts are
   * evicting at 90 minutes is a panel that lies about why a row vanished.
   */
  toldIdleFor(host: string, nowMs: number): number {
    return this.reaperFresh(host, nowMs) ? this.toldIdleMs : this.toldIdleNoReaperMs;
  }

  /**
   * Drop every key that has aged out, on whichever bound applies to it.
   *
   * THREE bounds, not one, because the records are no longer one kind of thing:
   *
   *   * a TOMBSTONE goes at `tombstoneTtlMs` (~10 min). It exists only to be
   *     there when a straggler from the finished turn arrives; it is also the
   *     first thing shed when a host nears its ceiling (see `reclaim`).
   *   * an ARMED record goes at the told-idle bound FOR ITS HOST: `toldIdleMs`
   *     (24 h) where a reaper is reporting, `toldIdleNoReaperMs` (90 min) where
   *     none is. This is the rewrite's headline — an idle session emits NOTHING,
   *     so the heartbeat bound below would delete exactly the rows this exists
   *     to keep — and the per-host split is what stops the 24 h half of it from
   *     regressing a machine whose reaper is not installed yet. See
   *     `TOLD_IDLE_NO_REAPER_MS`.
   *   * an UNARMED record keeps the shipped 15-minute heartbeat-silence bound.
   *     Nothing has ever told us about it, so its silence is all we have.
   *
   * All of them measure against `recordActivityMs` — the freshest of the two
   * receive clocks — never against `receivedAtMs` directly, which is null on an
   * event-only record and would make `NaN > staleMs` (false) mean "immortal".
   */
  evict(nowMs: number): number {
    let dropped = 0;
    for (const [k, r] of this.map) {
      const gone = goneAtMs(r.derived);
      const bound =
        gone !== null
          ? this.tombstoneTtlMs
          : r.hooksFirstSeenMs !== null
            ? this.toldIdleFor(r.host, nowMs)
            : this.staleMs;
      const age = gone !== null ? nowMs - gone : nowMs - recordActivityMs(r);
      if (age > bound) {
        this.map.delete(k);
        dropped++;
      }
    }
    if (dropped) this.dirty = true;
    return dropped;
  }

  /**
   * Records worth rendering, freshest first, after evicting aged-out ones.
   *
   * Two filters that did not exist before PR 6, and both are the definition of
   * something rather than a nicety: a TOMBSTONED record is what `gone` means
   * (removal from the payload — never a rendered `state` value), and a record
   * that has not proven itself interactive has no row yet (see `renderable`).
   * Both stay in the map: the first to discard stragglers against, the second
   * because the next `UserPromptSubmit` promotes it.
   *
   * Sorted on `recordActivityMs`, not on `receivedAtMs`: the latter is null on
   * an event-only record, and a comparator that returns NaN leaves the array in
   * an implementation-defined order — which is to say the panel's row order
   * would have quietly become arbitrary the first time an idle mac pro session
   * appeared.
   */
  entries(nowMs: number): HeartbeatRecord[] {
    this.evict(nowMs);
    return [...this.map.values()]
      .filter((r) => r.renderable && !isGone(r.derived))
      .sort((a, b) => recordActivityMs(b) - recordActivityMs(a));
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * How many rows this host currently has that are NOT tombstoned.
   *
   * The denominator of the server's per-host reap cap (`ReapWindow`), which is
   * why it counts what it counts: a tombstoned record cannot be reaped again, so
   * including it would inflate the budget with rows the sweep has already
   * spent. `renderable` is deliberately NOT required — an unarmed record is
   * still a session that a wipe would take.
   */
  liveCount(host: string): number {
    let n = 0;
    for (const r of this.map.values()) if (r.host === host && !isGone(r.derived)) n++;
    return n;
  }

  /**
   * Write the mirror file, at most every `mirrorIntervalMs` unless forced. Best
   * effort throughout: the map is the source of truth and a failed mirror only
   * costs one heartbeat period of panel content after a restart, so a full disk
   * or a read-only `data/` must never take down the ingest path.
   */
  mirror(nowMs: number, force = false): void {
    if (!this.path || !this.dirty) return;
    if (!force && nowMs - this.lastMirrorMs < this.mirrorIntervalMs) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const body = JSON.stringify({
        // Bumped for PR 6's event-only records. ROLLBACK TOLERANCE is the point
        // and it is a property of the OLD reader, not of this number: that
        // reader ignores `version` entirely and calls `parseHeartbeat(rec.latest)`
        // per record, which returns null for a null blob and `continue`s — so a
        // downgrade skips the event-only rows and keeps the rest, rather than
        // throwing on startup. The field is here to make the format legible, not
        // to gate anything.
        version: 2,
        writtenAtMs: nowMs,
        // `forMirror`, not the raw records: this call stringifies whole records,
        // so a field added to `LiveSessionState` reaches the disk unless it is
        // taken out here. `toolRing` is taken out — see `forMirror`.
        records: [...this.map.values()].map(forMirror),
      });
      // Write-then-rename: a reader (or the next startup) never sees a partial
      // file, even if the process dies mid-write.
      const tmp = `${this.path}.tmp.${process.pid}`;
      writeFileSync(tmp, body);
      renameSync(tmp, this.path);
      this.lastMirrorMs = nowMs;
      this.dirty = false;
    } catch {
      // Ignore — see the doc comment.
    }
  }

  /**
   * Reload the mirror written by a previous process, dropping anything already
   * stale. Records are re-dated to their ORIGINAL receive time, not to now: a
   * restart must not resurrect a session that died while the server was down.
   *
   * The SAME ceilings the ingest path enforces apply here. The mirror is written
   * by this process, but it is a file on disk in a dir a deploy can touch, and a
   * cap that only holds on one of the two ways records enter the map isn't a cap
   * — a restart would be the way around it.
   */
  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      const records = (parsed as { records?: unknown })?.records;
      if (!Array.isArray(records)) return;
      const nowMs = Date.now();
      const perHost = new Map<string, number>();
      for (const r of records) {
        if (this.map.size >= this.maxTotal) break;
        const rec = r as Partial<HeartbeatRecord>;
        const hb = parseHeartbeat(rec?.latest);
        // EVENT-ONLY records survive the round trip since PR 6. Before it, a
        // record with no valid blob was dropped here, which for an idle mac pro
        // session would have meant every deploy blanking exactly the rows the
        // rewrite exists to keep. Identity then has to come from the record
        // itself rather than from the blob, so both key fields are re-validated
        // to the same rules `parseHeartbeat` applies — this file is on disk in a
        // dir a deploy can touch.
        const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
        const sid = hb ? hb.sessionId : SESSION_ID_RE.test(sessionId) ? sessionId : null;
        if (!sid) continue;
        const rawHost = typeof rec.rawHost === "string" ? rec.rawHost.trim() : "";
        const host =
          typeof rec.host === "string" && rec.host
            ? rec.host
            : hb
              ? hb.host
              : HOST_RE.test(rawHost)
                ? rawHost
                : null;
        if (!host) continue;
        const onHost = perHost.get(host) ?? 0;
        if (onHost >= this.maxPerHost) continue;
        const receivedAtMs = hb ? (mirroredMs(rec.receivedAtMs) ?? 0) : mirroredMs(rec.receivedAtMs);
        const lastEventAtMs = mirroredMs(rec.lastEventAtMs);
        const hooksFirstSeenMs = mirroredMs(rec.hooksFirstSeenMs);
        const firstSeenMs = mirroredMs(rec.firstSeenMs) ?? receivedAtMs ?? lastEventAtMs ?? 0;
        const derived = parseDerived(rec.derived, nowMs);
        // The SAME bounds `evict` applies, so a restart cannot resurrect what
        // the running process would already have dropped — including a
        // tombstone, whose whole value is being younger than its short TTL.
        //
        // ...with one deliberate exception: the told-idle bound used here is the
        // REAPER-BACKED one, unconditionally. Reaper reports live in memory and
        // are not mirrored, so at load time no host has reported yet and asking
        // `toldIdleFor` would apply the 90-minute bound to every machine — a
        // restart would blank exactly the long-lived idle rows the mirror exists
        // to preserve, on the mini, whose reaper is running inside the very
        // process doing the loading.
        //
        // That generous reading costs one interval and no correctness ONLY
        // because `reaperFreshWithStartupGrace` holds the same line on the way
        // out: without it the first `evict` — which runs on the first
        // `/api/live` poll, milliseconds after this load, long before any sweep
        // has reported — would immediately delete on the 90-minute bound every
        // row this loop just admitted on the 24 h one. The grace expires on its
        // own, and any host that really has no reaper tightens then.
        const activity = Math.max(receivedAtMs ?? -Infinity, lastEventAtMs ?? -Infinity, firstSeenMs);
        const goneMs = goneAtMs(derived);
        if (goneMs !== null) {
          if (nowMs - goneMs > this.tombstoneTtlMs) continue;
        } else if (hooksFirstSeenMs !== null) {
          if (nowMs - activity > this.toldIdleMs) continue;
        } else if (nowMs - activity > this.staleMs) continue;
        perHost.set(host, onHost + 1);
        this.map.set(HeartbeatStore.key(host, sid), {
          host,
          hostVia: rec.hostVia === "alias" || rec.hostVia === "db" ? rec.hostVia : "raw",
          rawHost: HOST_RE.test(rawHost) ? rawHost : (hb?.host ?? host),
          sessionId: sid,
          latest: hb,
          receivedAtMs,
          lastEventAtMs,
          hooksFirstSeenMs,
          entrypoint: str(rec.entrypoint, 32),
          // Absent in a pre-PR-6 mirror, where every record was a heartbeat and
          // a heartbeat is itself proof of interactivity.
          renderable: rec.renderable === undefined ? true : rec.renderable !== false,
          eventCwd: str(rec.eventCwd, 512),
          eventTitle: str(rec.eventTitle, 200),
          eventModel: str(rec.eventModel, 128),
          account: isClaudeAccount(rec.account) ? rec.account : null,
          firstSeenMs,
          // Restored, not reset: without this a deploy would put every live
          // session back to square one — no last counters to compare the next
          // beat against (so a working session reads idle for one beat) and a
          // "working 4m" clock restarted at 0.
          derived: parseDerived(rec.derived, nowMs),
        });
      }
    } catch {
      // A corrupt mirror is not worth failing startup over — it repopulates
      // from live heartbeats within ~10s anyway.
    }
  }
}

export interface HostResolution {
  host: string;
  via: "alias" | "db" | "raw";
}

export interface HostResolverOptions {
  /** `hostname -s` → config host label, from `SyncConfig.hostAliases`. */
  aliases?: Record<string, string>;
  /** `SELECT host FROM messages WHERE session_id = ? LIMIT 1`, or null. */
  lookup?: (sessionId: string) => string | null;
  /** How long a successful DB lookup is trusted. */
  ttlMs?: number;
  /** How long a "no rows yet" answer is trusted before re-probing. */
  negativeTtlMs?: number;
  /** Called ONCE per raw hostname that resolved to nothing but itself. */
  onUnaliased?: (rawHost: string) => void;
}

/**
 * Ceiling on remembered unaliasable hostnames.
 *
 * `unaliased` is a diagnostic for a config gap — a real deployment has one or
 * two entries, ever. It is also fed by an unauthenticated endpoint and
 * serialized into every `/api/live` response, so without a cap a sender that
 * invents hostnames grows both the set and every response forever. Past the cap
 * the report is truncated rather than the resolution refused: resolution itself
 * still works, only the diagnostic stops taking new names.
 */
const MAX_UNALIASED = 32;

/** Ceiling on the (rawHost, sessionId) resolution memo — see `resolve`. */
const MAX_MEMO = 4096;

/**
 * Map a sender's `hostname -s` onto the host vocabulary the rest of the
 * dashboard uses (`mini`, `macpro` — the labels on `messages.host`).
 *
 * The capture script can only know the machine's real hostname; the DB knows the
 * label, and the two differ (`example-mini` vs `mini`). Getting this wrong is
 * worse than it sounds: an unmapped host silently becomes a THIRD host in the
 * panel, splitting one machine's sessions across two groups. So there are three
 * tiers, in order of trust:
 *
 *   1. `hostAliases` config — explicit, free, and correct.
 *   2. The DB: whatever host this session's rows were ingested under. Costs a
 *      query, so it is memoized per (rawHost, sessionId) WITH a TTL — including
 *      the negative case, which is GUARANTEED for a brand-new session (its rows
 *      don't exist until the next ingest, minutes later) and would otherwise be
 *      cached as "unknown" for the whole life of that session.
 *   3. The raw name, passed through and grouped on its own — plus a loud
 *      one-shot warning. A visible extra host group is a bug report; silently
 *      merging it into the wrong machine is a wrong number nobody notices.
 */
export class HostResolver {
  private readonly aliases: Record<string, string>;
  private readonly lookup: (sessionId: string) => string | null;
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;
  private readonly onUnaliased?: (rawHost: string) => void;
  private readonly memo = new Map<string, { host: string | null; expiresMs: number }>();
  private readonly warned = new Set<string>();

  constructor(opts: HostResolverOptions = {}) {
    // Null-prototype copy: the lookup key is attacker-supplied, so a plain
    // object would answer `"toString"` with a function inherited from
    // Object.prototype. See `resolve` — this is belt to that braces.
    this.aliases = Object.assign(Object.create(null) as Record<string, string>, opts.aliases);
    this.lookup = opts.lookup ?? (() => null);
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.negativeTtlMs = opts.negativeTtlMs ?? 30_000;
    this.onUnaliased = opts.onUnaliased;
  }

  /** Hostnames that resolved to nothing but themselves — surfaced on `/api/live`. */
  readonly unaliased = new Set<string>();

  /**
   * The host label for a sender that has NO session to resolve by — alias tier
   * or the raw name, and nothing else.
   *
   * `POST /api/reaper` is about a HOST, not a session, and used to call
   * `resolve(rawHost, "", nowMs)` for it. Three things were wrong with that, all
   * on an unauthenticated ingress: it memoized and then reached the DB tier with
   * an empty session id (a query that cannot match anything, once per novel
   * hostname per negative TTL); it fed `unaliased` and `warned`, so an invented
   * hostname could BOTH pollute the panel's config-gap diagnostic and consume
   * one of its 32 slots, crowding out the real misconfiguration it exists to
   * report; and it did all that while the endpoint's own comment claimed to
   * touch nothing.
   *
   * The diagnostic is not lost, only left to the path that can produce it
   * honestly: this host's SESSIONS resolve through `resolve` and report an
   * unaliased name there, where there is a row in the panel to explain.
   */
  aliasOrRaw(rawHost: string): HostResolution {
    if (Object.hasOwn(this.aliases, rawHost)) {
      const alias = this.aliases[rawHost];
      if (typeof alias === "string" && alias) return { host: alias, via: "alias" };
    }
    return { host: rawHost, via: "raw" };
  }

  resolve(rawHost: string, sessionId: string, nowMs: number): HostResolution {
    // `Object.hasOwn`, not a bare index: `rawHost` comes off the wire, so
    // `"toString"` on a plain object would hand back a FUNCTION, which then
    // becomes the host label — a store key that isn't a string prefix and an
    // `/api/live` group whose `localeCompare` sort throws, 500ing the panel
    // until the record ages out.
    if (Object.hasOwn(this.aliases, rawHost)) {
      const alias = this.aliases[rawHost];
      if (typeof alias === "string" && alias) return { host: alias, via: "alias" };
    }

    const key = `${rawHost}${KEY_SEP}${sessionId}`;
    const hit = this.memo.get(key);
    if (hit && hit.expiresMs > nowMs) {
      return hit.host
        ? { host: hit.host, via: "db" }
        : this.unresolvable(rawHost);
    }
    let found: string | null = null;
    try {
      found = this.lookup(sessionId) || null;
    } catch {
      found = null;
    }
    this.memo.set(key, {
      host: found,
      expiresMs: nowMs + (found ? this.ttlMs : this.negativeTtlMs),
    });
    this.trimMemo(nowMs);
    return found ? { host: found, via: "db" } : this.unresolvable(rawHost);
  }

  /**
   * Last tier: the raw name, grouped on its own, reported once.
   *
   * Reporting happens HERE and not on the alias miss, because an alias miss is
   * not a config gap when the DB tier answers — the session lands in the right
   * host group either way. Reporting it there made `unaliasedHosts` name hosts
   * that appear nowhere in the panel, contradicting the promise that a phantom
   * host group always has a matching line explaining it.
   */
  private unresolvable(rawHost: string): HostResolution {
    if (!this.warned.has(rawHost) && this.warned.size < MAX_UNALIASED) {
      this.warned.add(rawHost);
      this.unaliased.add(rawHost);
      this.onUnaliased?.(rawHost);
    }
    return { host: rawHost, via: "raw" };
  }

  /**
   * Hold the memo under `MAX_MEMO`. Dropping only EXPIRED entries is not a
   * bound: inside the TTL a fast sender inventing session ids grows it freely.
   * So expired entries go first (they are pure waste), and if that isn't enough
   * the oldest live ones follow — Map iteration is insertion order, and losing a
   * memo entry only costs one extra DB lookup.
   */
  private trimMemo(nowMs: number): void {
    if (this.memo.size <= MAX_MEMO) return;
    for (const [k, v] of this.memo) {
      if (v.expiresMs <= nowMs) this.memo.delete(k);
    }
    for (const k of this.memo.keys()) {
      if (this.memo.size <= MAX_MEMO) break;
      this.memo.delete(k);
    }
  }
}
