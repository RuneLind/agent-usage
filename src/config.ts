// Sync configuration (docs/cross-machine.md): the dashboard host pulls one or
// more REMOTE machines' `~/.claude/projects` trees over Tailscale SSH with
// rsync, then ingests local + remote trees into one DB, attributing rows per
// host.
//
// The config is a small JSON file (default `claude-usage.json` at the repo
// root; `claude-usage.example.json` is committed, the real one is gitignored).
// This module is pure/dependency-free so it is unit-tested without touching the
// network: parsing, root resolution, and the rsync argv are all functions.

import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { FormerRepo } from "./former-repos";
import { repoKeyResolver } from "./pipeline-ledger";
import {
  CLAUDE_ACCOUNTS,
  type ClaudeAccount,
  DEFAULT_PROVIDER,
  isClaudeAccount,
  isProvider,
  PROVIDERS,
} from "./providers";
import { parseAuthority } from "./hostcheck";
import type { RootConfig } from "./scan";
import { shortHostname } from "./store";
import { JIRA_KEY_PREFIXES, setJiraKeyPrefixes } from "./session-files";

/**
 * Default config path: `claude-usage.json` beside THIS CHECKOUT, never beside
 * whatever directory the process happened to start in.
 *
 * It was cwd-relative, and that made a read-only command's ANSWER depend on the
 * shell: `report --pipeline` run from the repo read the configured database and
 * the repo aliases, and the same command run from anywhere else found no config,
 * fell back to a cwd-relative `data/usage.db` — creating an empty one, migrations
 * and all, in a bare directory — and reported a different set of numbers with the
 * same confidence. The deployed jobs pass an absolute `--config` and never saw
 * it; a human in a worktree or a subdirectory does.
 *
 * `import.meta.dir` is this module's own directory (`<repo>/src`), so the base is
 * the checkout the CODE came from. That is what survives `bun run` from
 * anywhere, and it is the same anchor `scripts/backup-db.ts` and
 * `scripts/backfill-search.ts` already use for the repo root.
 */
export const DEFAULT_CONFIG_PATH = join(dirname(import.meta.dir), "claude-usage.json");

/** The environment variable that overrides `DEFAULT_CONFIG_PATH`. */
export const CONFIG_PATH_ENV = "CLAUDE_USAGE_CONFIG";

/**
 * The config path a verb falls back to when no `--config` was typed:
 * `$CLAUDE_USAGE_CONFIG` when it names one, otherwise `DEFAULT_CONFIG_PATH`.
 *
 * TWO REASONS, and the second is the one that pays for the first. `claude-usage.json`
 * is gitignored, so the checkout CI runs against — and every worktree or clone —
 * has no default config at all; that made the whole config floor untestable from
 * the outside (reverting `serve` to its pre-floor `config ? requireConfig(config)
 * : undefined` left the suite green) and left `--no-config` pinned only on a
 * machine that happens to have one. An env var gives a test a default config path
 * it controls. It also gives a worktree a supported way to opt INTO the deployed
 * config (`CLAUDE_USAGE_CONFIG=<deployed>/claude-usage.json bun run src/main.ts
 * report`) instead of copying the file around.
 *
 * IT IS A DEFAULT, NOT AN OVERRIDE: `--config` still wins, and `--no-config`
 * still means none — both are read before this is consulted (see
 * `configForWrites`). Same shape as `scripts/ensure-serve.sh`'s
 * `CLAUDE_USAGE_PORT`/`CLAUDE_USAGE_HOST`.
 *
 * `env` is a parameter so the rule can be tested without mutating the process's
 * own environment.
 */
export function defaultConfigPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const named = env[CONFIG_PATH_ENV];
  return named ? named : DEFAULT_CONFIG_PATH;
}

/** One remote machine to pull transcripts from. */
/**
 * The explicit spelling of `SyncConfig.opencodeDb` — a database this machine
 * ingests on ANOTHER machine's behalf, with that machine's label.
 *
 * `host` must be a label `knownHostsFromConfig` already accepts — or a raw
 * machine name `hostAliases` maps onto one. `opencodeSource` (src/main.ts)
 * refuses anything else before a row is built, and every CLI verb calls it
 * before opening a database (`assertOpencodeSource`). The store is the backstop
 * and only a partial one: its allow-list guards `messages` rows, not
 * `session_files` ones — see `SqliteStore.upsertSessionFile`.
 */
export interface OpencodeDbConfig {
  /** Absolute after `loadConfig`, resolved against the config file's directory. */
  path: string;
  /** The label the rows are filed under — the machine that RAN opencode. */
  host: string;
}

/**
 * One reading of the Copilot seat's own "used" figure, typed in from the
 * provider's dashboard. See `SyncConfig.opencodeReportedUSD`.
 */
export interface OpencodeReportedReading {
  /** The dashboard's month-to-date spend, in dollars. */
  usd: number;
  /**
   * When it was read, as zoneless local time: `2026-09-24T14:00` (seconds
   * optional). Nothing else parses: a date-only string is UTC midnight, and an
   * offset can land in another local month than its key.
   */
  at: string;
}

export interface RemoteConfig {
  /** Host label attributed to this machine's rows (e.g. "macpro"). */
  host: string;
  /**
   * rsync source, an SSH target ending at the transcripts dir, e.g.
   * `macpro:.claude/projects/`. Passed to rsync verbatim.
   */
  sshTarget: string;
  /**
   * Local destination the tree is pulled into. Defaults to
   * `data/remote/<host>`.
   *
   * A relative value here is resolved against THE CONFIG FILE'S OWN DIRECTORY
   * (see `absolutizeConfig`), never against the process cwd — `loadConfig`
   * returns it already absolute. That base is what makes `"root":
   * "data/remote/macpro"` a stable, supported spelling rather than a statement
   * about which directory somebody happened to launch the ingest from.
   */
  root?: string;
}

/** A transcript tree billed to another Claude subscription (`accountRoots`). */
export interface AccountRootConfig {
  account: ClaudeAccount;
  /** The machine that produced it: `localHost` or a `remotes[].host`. */
  host: string;
  /** The tree, absolute after `loadConfig`. Never inside another root. */
  root: string;
}

/** Parsed sync config. */
export interface SyncConfig {
  /**
   * Absolute directory of the config FILE — the base every relative path in it
   * resolves against. Set by `loadConfig`/`absolutizeConfig`; `undefined` on a
   * config that came straight out of `parseConfig` (text with no file behind
   * it), which is why everything downstream treats it as optional.
   *
   * This field exists so the base is DEFINED rather than implied. The DB stores
   * `messages.source_file` and `cursors.file` keys derived from the roots, and
   * for as long as those roots were cwd-relative the meaning of a stored key
   * depended on where the last ingest was launched from. That is the 2026-07-07
   * failure mode (a re-read under a different interpretation rewrites historical
   * rows); a base anchored to the config file cannot move with the shell.
   */
  baseDir?: string;
  /** SQLite DB path (default `data/usage.db`), absolute after `loadConfig`. */
  db?: string;
  /** Local transcript root (default `~/.claude/projects`), absolute after `loadConfig`. */
  localRoot?: string;
  /** Local Codex rollout root (default `~/.codex/sessions`), absolute after load. */
  codexRoot?: string;
  /**
   * Local opencode database (`~/.local/share/opencode/opencode.db`), absolute
   * after load. **No default**, unlike `localRoot` and `codexRoot`: an absent
   * key means this machine ingests no opencode usage at all.
   *
   * That asymmetry is the point: a default path would make the source opt-OUT,
   * and the mini's config — the same file shape — would start reading an
   * opencode database the day one appeared there. Naming the path is the opt-in.
   *
   * TWO SPELLINGS, and the object form is what retracts this key's old ruling.
   * It used to say opencode was macpro-local forever: the database was never
   * rsynced and the mini must never grow a row with `provider <> 'claude'`. It
   * now is rsynced — one `.backup` snapshot pushed by a LaunchAgent of its own
   * (`deploy/com.rune.agent-usage-push-opencode.plist`), because MDM forbids
   * an SSH server on the laptop so the mini cannot pull — and the dashboard host
   * serves both corpora.
   *
   *   "opencodeDb": "/Users/rune/.local/share/opencode/opencode.db"
   *   "opencodeDb": { "path": "data/opencode/macpro.db", "host": "macpro" }
   *
   * The BARE STRING is unchanged in every respect, including which host its rows
   * are filed under: `opencodeHostLabel(cfg)` resolves that, and on the laptop's
   * own live config it resolves to the laptop. The OBJECT form makes the host
   * explicit, which is the only thing that can be right on a machine ingesting
   * somebody else's snapshot — the ingesting machine's label is precisely the
   * wrong answer there, and it is the answer every other code path would give.
   * `host` is validated against `knownHostsFromConfig` at the point of use
   * (`opencodeSource`, src/main.ts), not here, because this parser has no
   * business resolving `shortHostname()`.
   */
  opencodeDb?: string | OpencodeDbConfig;
  /**
   * The monthly allowance, in this dashboard's list-price dollars, that the
   * subscription behind opencode's rows meters model usage against — a GitHub
   * Copilot seat's monthly budget today. Dashboard only. Omit to draw no
   * opencode gauge at all, which is the state every host but the one running
   * opencode is in.
   *
   * IT IS ONE UNIT WITH THE SPEND, which is the whole reason this key may
   * exist: that subscription bills usage at the vendors' own API list price,
   * and list price is what `src/pricing.ts` folds every row into. Set it to the
   * allowance the seat actually carries; it is not a calibration and nothing
   * fits it — unlike `fableWeeklyBudgetUSD`, which is a budget BACK-DERIVED
   * from a meter this dashboard cannot read, this is a number the invoice
   * states. Do not bend it to make a gauge agree with something.
   */
  opencodeMonthlyBudgetUSD?: number;
  /**
   * The seat's own month-to-date spend, keyed by local month (`YYYY-MM`), as
   * read off the provider's dashboard. The seat also meters usage opencode
   * never sees (Copilot code review on a PR, for one), so the measured fold
   * runs under the dashboard's figure. The gauge adds `usd` minus what opencode
   * had measured by `at`: a constant gap that later opencode spend adds on
   * top of. Only the current month's entry is read; omit it to show opencode's
   * spend alone.
   */
  opencodeReportedUSD?: Record<string, OpencodeReportedReading>;
  /** Host label for local rows (default this machine's short hostname). */
  localHost?: string;
  /** Remote machines to pull + ingest. */
  remotes: RemoteConfig[];
  /**
   * Trees billed to a subscription other than the personal one, e.g. a synced
   * `~/.claude-work/projects`. Separate from `remotes` because that list is one
   * entry per HOST, and this is a second tree from a host already in it.
   */
  accountRoots?: AccountRootConfig[];
  /**
   * Calibration for the estimated Fable-5 weekly limit (dashboard only): the
   * dollar consumption (in this dashboard's list-price units) that equals 100%
   * of the Fable weekly cap. Claude Code's status line does not expose the Fable
   * limit — only Claude Desktop/claude.ai does. Omit to hide the estimated Fable
   * gauge (consumption is still shown).
   *
   * With `fableWeeklyOffsetUSD` unset this is the single-point calibration
   * `budget = <Fable weekly $ spent> / <Fable used fraction>` — the gauge is
   * `spent / budget`, a line through the origin.
   */
  fableWeeklyBudgetUSD?: number;
  /**
   * Optional baseline offset (same USD units) for the Fable gauge. Anthropic's
   * weekly meter and our list-price $ don't share an origin — early-week
   * cache-heavy spend costs more in our model than their % counts — so a single
   * budget forces the line through the origin and the gauge drifts low as the
   * week progresses. With an offset the gauge reads
   * `(spent - offset) / (budget - offset)`, matching a two-point calibration:
   * from two Desktop readings (frac1,$1) and (frac2,$2),
   * `slope = ($2-$1)/(frac2-frac1)`, `offset = $1 - slope*frac1`,
   * `budget = offset + slope`. Must be >= 0 and < `fableWeeklyBudgetUSD`.
   * Omit (or 0) for the origin model.
   */
  fableWeeklyOffsetUSD?: number;
  /**
   * Override the start of the weekly window (ISO 8601), for when Anthropic
   * resets the account's usage counters OUT OF BAND — mid-window, without
   * moving `seven_day.resets_at`. The window start is normally derived as
   * `resets_at - 7d`; after such a reset that start predates the reset, so the
   * dashboard keeps counting spend Anthropic has already discarded and every
   * weekly figure (including the estimated Fable gauge) reads high.
   *
   * Set this to the reset instant to count from there instead. It only ever
   * moves the start LATER (`max(derived, override)`), never widens the window,
   * so it self-expires at the next real rollover — once `resets_at - 7d`
   * overtakes it, it is a no-op and can be deleted. This is a transient
   * correction, NOT a calibration: do not "fix" a post-reset gauge by bending
   * `fableWeeklyBudgetUSD`/`fableWeeklyOffsetUSD`, which would bake a
   * windowing artifact into a constant that outlives the window.
   */
  weeklyWindowStartISO?: string;
  /**
   * Map a machine's real short hostname onto the host label this dashboard uses
   * (`localHost` / `remotes[].host`), for the LIVE heartbeat layer.
   *
   * `scripts/capture-session-heartbeat.sh` runs on each machine and can only
   * report `hostname -s` — `example-mini`, `example-laptop` — while every other
   * panel groups by the short labels `mini` / `macpro`. Without an entry here a
   * machine's live sessions appear as an EXTRA host group rather than merging
   * into the one they belong to, so on the dashboard host this wants:
   *
   *   "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" }
   *
   * Unmapped senders are not fatal: the server falls back to the host their
   * session's rows were ingested under, and finally to the raw name (grouped on
   * its own and logged loudly). Only affects `/api/heartbeat` and `/api/live` —
   * transcript ingest attributes hosts from the config labels as before.
   */
  hostAliases?: Record<string, string>;
  /**
   * Host label → base URL of that machine's ttyd, for the LIVE panel's **attach**
   * link (live-attach Tier 1).
   *
   *   "liveAttach": { "mini": "http://example-mini:7681" }
   *
   * A live session row whose host has a base here and whose heartbeat carried a
   * `zmxSession` links to `<base>/?arg=<session>` — `scripts/live-attach.sh` is
   * the ttyd that serves it. Absent, or a host with no entry, renders no link at
   * all; the dashboard never proxies a terminal, so auth is ttyd's problem and
   * the tailnet is the boundary.
   *
   * THE KEY IS A DASHBOARD HOST LABEL — the right-hand side of `hostAliases`,
   * not a raw hostname. `parseConfig` validates the VALUES here and cannot
   * validate the keys (it has no idea what hosts exist), so a typo'd label is a
   * legal config that simply renders nothing. `startServer` warns about one at
   * startup, against the labels the roots and `hostAliases` name.
   */
  liveAttach?: Record<string, string>;
  /**
   * Command to forward the two attention-worthy live events to (a session that
   * needs a human, and a long-running session that just went quiet). Absent —
   * the default — means no forwarding at all, which is what every deployment
   * that doesn't ask for it gets.
   *
   * An ARGV ARRAY, not a string, and run with no shell (see `notify.ts`): the
   * JSON payload goes in on the command's STDIN, so there is nothing for a
   * session title to be interpolated into. A string field would need `sh -c` to
   * be useful, and `sh -c` would make every session name on the machine a
   * command injection.
   *
   *   "notifyCommand": ["/opt/homebrew/bin/terminal-notifier", "-title", "Claude", "-message", "check the dashboard"]
   *   "notifyCommand": ["/usr/bin/curl", "-sS", "-d@-", "https://ntfy.sh/my-private-topic"]
   *
   * (`terminal-notifier` exits non-zero without `-message`, so the flag is part
   * of the example rather than an embellishment. The ntfy topic is a SECRET —
   * anyone who knows the name is subscribed — so it must be one you chose, and
   * `claude-usage.example.json` deliberately ships no `notifyCommand` at all
   * rather than a copy-pasteable public topic.)
   */
  notifyCommand?: string[];
  /**
   * Shipping-pipeline ledger: repo key → the checkout on THIS machine, for the
   * `merge_confirm` refresh (`src/merge-confirm.ts`).
   *
   *   "repoPaths": {
   *     "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e",
   *     "/Users/other/muninn": "/Users/rune/source/private/muninn"
   *   }
   *
   * A key is whatever the merge event recorded as its repo: a GitHub
   * `owner/repo` coordinate when the command carried `-R`, and a normalized
   * checkout path otherwise. Only two kinds of key NEED an entry — a coordinate
   * (which is not a path at all) and a path that is right on the machine the
   * transcript came from and wrong here — because a key that is already an
   * absolute path holding a `.git` resolves to itself.
   *
   * An unresolvable repo is not an error: its merges simply stay "composed,
   * unconfirmed", and the refresh report says which repos it could not resolve
   * so that state is never mistaken for "we looked".
   *
   * ALSO THE DIR ↔ SLUG ALIAS (markers v19, round-12 R12-1). Every entry makes
   * its slug and its path one ledger key, which is the only way a checkout
   * whose directory name is not the repo name (`example-org/meadow-muninn` at
   * `~/source/acme/muninn-cloud`) keeps one key, and read backwards it is the slug
   * the refresh asks `gh pr view` under when the path is no checkout on this
   * host (`ghSlugFor`). A value need not exist here: the mini has no EMPLOYER
   * checkouts and needs these entries regardless.
   */
  repoPaths?: Record<string, string>;
  /**
   * Shipping-pipeline ledger: repo key → the GitHub `owner/repo` its PRs live
   * under, for the plan page's PR LINKS (`GET /api/plans`).
   *
   *   "repoUrls": {
   *     "/Users/rune/source/private/muninn": "RuneLind/muninn",
   *     "acme-org/acme-platform-e2e": "acme-org/acme-platform-e2e"
   *   }
   *
   * A SECOND MAP RATHER THAN A REUSE OF `repoPaths`, because that one cannot
   * answer this question: it resolves a repo key to a CHECKOUT PATH, and a PR
   * URL needs a coordinate. Measured over the corpus on 2026-08-14: 55 distinct
   * merge repo keys, of which only 6 are already `owner/repo` — the other 49 are
   * paths, 35 of them naming directories that no longer exist and 3 naming ones
   * that exist without a `.git` (`/private/tmp`, a wiki data directory). The
   * alternative — asking `git remote get-url` — is a subprocess, which the
   * route's budget forbids outright.
   *
   * The KEY is the merge's repo key, in either of its spellings: entries are
   * canonicalized through the same `repoPaths` alias map the ledger uses, so a
   * coordinate key and its checkout-path twin both resolve. The VALUE must be
   * `owner/repo` and nothing else — not a URL, not a path.
   *
   * A repo with NO entry renders an unlinked PR number, and that is the expected
   * common case rather than a misconfiguration — see the key census above, and
   * `PlansPayload.unlinkedRepos`, which names the repos an entry would help.
   * A guessed `RuneLind/<dirname>` URL is
   * never emitted, here or anywhere downstream — a plausible link to somebody
   * else's repository is worse than no link on a page that audits merges.
   */
  repoUrls?: Record<string, string>;
  /**
   * A checkout that moved to another GitHub repo, keyed by its path:
   *
   *   "formerRepos": {
   *     "/Users/rune/source/private/muninn": { "slug": "RuneLind/old-muninn", "until": "2026-12-18T17:20:04Z" }
   *   }
   *
   * The ledger files the checkout's merges before `until` under `slug`, and the
   * rest under the checkout, whose `repoUrls`/`repoPaths` entries name the new
   * repo. Needed because the new repo numbers its PRs from 1 again. `slug` must
   * not be a `repoPaths` key: that would fold it back onto the checkout. Its own
   * `repoUrls` entry is filled in when absent.
   */
  formerRepos?: Record<string, FormerRepo>;
  /**
   * Merge confirmation: the GitHub owners this host's `gh pr view` path
   * may ask about, case-insensitive — e.g. `["RuneLind"]` on a host whose `gh`
   * is not authorized for an organization's SAML SSO. Absent, any owner — except
   * one a pushed confirm export speaks for, which is never asked whatever this
   * says (`confirm-export.ts`).
   */
  ghConfirmOwners?: string[];
  /**
   * Merge confirmation, on the machine that EXPORTS: the owners whose
   * `repoPaths`/`repoUrls` repos `confirm-export` lists. Default
   * `CONFIRM_EXPORT_DEFAULT_OWNERS`; set it, so the live owner list is config.
   */
  confirmExportOwners?: string[];
  /**
   * The Jira project keys a session's `KEY-123` must carry to count (uppercase).
   * Default `JIRA_KEY_PREFIXES` in `session-files.ts`; `loadConfig` applies it.
   */
  jiraKeyPrefixes?: string[];
  /**
   * Merge confirmation, on the machine that EXPORTS: extra `owner/repo` slugs
   * `confirm-export` lists whatever their owner, for a repo the dashboard's
   * ledger holds but this machine's `repoPaths`/`repoUrls` do not name.
   */
  confirmExportRepos?: string[];
  /**
   * The mimir `plans/` directory on THIS machine — the plan surfaces' source of
   * plan files.
   *
   *   "planDir": "/Users/rune/source/private/mimir/plans"
   *
   * A PER-HOST FACT, and that is why it is config rather than a constant: mimir
   * lives on the mini, macpro is producer-only, and the cross-machine sync
   * carries transcripts rather than wikis. **Absent — or present and missing —
   * turns every plan surface OFF** (`readPlanDir` returns `[]`); it never throws
   * and never guesses a path, because a plan page with a wrong join is worse than
   * no plan page.
   *
   * A relative value resolves against the CONFIG FILE'S directory, like `db` and
   * `localRoot` and for the same reason: the answer must not depend on which
   * shell started the process.
   */
  planDir?: string;
  /**
   * Run the serve tick's plans stage (plan index + rollup) on every Nth tick
   * instead of every tick. Default 5; `1` is every tick, the behaviour before
   * this key existed. A positive integer — anything else is refused.
   *
   * The boot tick always runs it, and it composes with the overrun shed
   * (`PlanShedBackoff`): a tick this cadence skips spends no shed skip. Plan
   * data, the live strip's plan pill and P-slice label with it, can lag by
   * about N ticks — see `docs/live-sessions.md`.
   */
  plansEveryNTicks?: number;
  /**
   * Base URL of the muninn wiki reader, for a plan row's link to its plan.
   *
   *   "muninnUrl": "https://example-mini.tailnet0000.ts.net"
   *
   * muninn binds 127.0.0.1 and is published by `tailscale serve`, which proxies
   * the tailnet FQDN on 443 to that loopback port — so the FQDN IS the address,
   * and it carries no port. A `localhost:3010` link is one the dashboard's actual
   * reader (a phone in another room) cannot follow. That makes it a per-host fact
   * and therefore config, never a literal in a view. Absent means plan rows
   * render without a link, which is the degraded state, not an error.
   *
   * Validated like `liveAttach`'s values — http(s), no query or fragment, no
   * control characters — because it ends up in an `href`.
   */
  muninnUrl?: string;
  /**
   * Providers this host's dashboard does not OFFER, though it may hold them.
   *
   *   "hiddenProviders": ["opencode"]
   *
   * The mini ingests a mirror of the macpro's opencode database, so its corpus
   * holds opencode rows and the header would show the provider switch; the
   * switch is only wanted on the machine that runs opencode. Hiding is a
   * PRESENTATION fact: `/api/summary`'s `providersPresent` drops these, and
   * ingest, the drill-down and an explicit `?provider=` request are untouched.
   * Absent means `[]`. Values must be in `PROVIDERS`, and the default provider
   * cannot be hidden — a dashboard with no provider to show is a config error.
   */
  hiddenProviders?: string[];
  /**
   * Dotted host names the dashboard answers under, beside the names in `--host`
   * and the IP addresses and dotless names it always accepts (`src/hostcheck.ts`). No scheme, port or
   * wildcard.
   */
  allowedHosts?: string[];
}

/**
 * A config value that is going to end up in an `href`, parsed — or null if it is
 * not one. Shared by `liveAttach`'s values and `muninnUrl`, which have the same
 * job and must not drift into two different notions of "a safe base URL".
 *
 * PARSED, NOT PATTERN-MATCHED. This was `/^https?:\/\/\S+$/`, and a regex is the
 * wrong tool for all three of the things that matter here:
 *
 *   * SCHEME CASE. URLs are case-insensitive in the scheme, so `HTTP://h` is a
 *     perfectly good base — and the regex crashed startup over it. `new URL`
 *     normalizes it, so it is now simply accepted.
 *   * QUERY AND FRAGMENT. `\S+` happily admitted `http://h:7681/?foo=1`, which
 *     the client turns into `http://h:7681/?foo=1/?arg=name` — an href that is
 *     not a URL to anything. Refused here, where there is a config line to point
 *     at, rather than silently producing a dead link on every row of that host.
 *   * WHAT `\S` DOES NOT COVER. A literal NUL is not whitespace, so the regex
 *     passed it — and `new URL` does NOT catch it either, which is worth stating
 *     because it is the obvious assumption and it is wrong: the URL parser STRIPS
 *     leading and trailing C0 controls and percent-encodes an embedded one, so
 *     `"http://h:7681\0"` parses cleanly as `http:`. Since callers keep the
 *     ORIGINAL string rather than the parser's serialization, that NUL would have
 *     gone straight into an href. Hence the explicit control/whitespace refusal
 *     ahead of the parse — the parser answers "is this a URL", not "is this the
 *     string you think it is".
 *
 * The scheme allow-list stays the point of the exercise: a base is going into an
 * href, and `javascript:` must never reach the page.
 *
 * Returns the value READY TO STORE — the original string with trailing slashes
 * trimmed, never `u.href`. `new URL("http://h:7681")` normalizes to a trailing
 * "/" of its own, so re-serializing hands the client a base it then turns into
 * `//?arg=`. The trim lives here rather than at each call site because every call
 * site needs exactly it and had its own copy.
 */
function parseHrefBase(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (/[\u0000-\u0020\u007f]/.test(value)) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.search || u.hash) return null;
  return value.replace(/\/+$/, "");
}

/**
 * Parse + validate raw JSON text into a `SyncConfig`. Throws a descriptive
 * error on malformed input (missing `host`/`sshTarget`, wrong types) rather
 * than silently producing a half-configured sync.
 */
export function parseConfig(text: string): SyncConfig {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`config is not valid JSON: ${(e as Error).message}`);
  }
  if (!obj || typeof obj !== "object") {
    throw new Error("config must be a JSON object");
  }
  const o = obj as Record<string, unknown>;

  if (o.db !== undefined && typeof o.db !== "string") {
    throw new Error("config.db must be a string");
  }
  if (o.localRoot !== undefined && typeof o.localRoot !== "string") {
    throw new Error("config.localRoot must be a string");
  }
  if (o.codexRoot !== undefined && typeof o.codexRoot !== "string") {
    throw new Error("config.codexRoot must be a string");
  }
  if (o.opencodeDb !== undefined) {
    const v = o.opencodeDb;
    if (typeof v === "string") {
      // The v1 spelling, unchanged — EXCEPT that an empty one is a typo and not
      // a spelling of "off". It passed this branch and then read as "no database
      // configured" everywhere downstream, so a config that meant to name one
      // ingested nothing and said nothing. Omitting the key is how you opt out.
      if (!v) {
        throw new Error(
          "config.opencodeDb must be a non-empty string — omit the key to ingest no opencode",
        );
      }
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const rec = v as Record<string, unknown>;
      if (typeof rec.path !== "string" || !rec.path) {
        throw new Error("config.opencodeDb.path must be a non-empty string");
      }
      if (typeof rec.host !== "string" || !rec.host) {
        throw new Error("config.opencodeDb.host must be a non-empty string");
      }
      // NAMED KEYS ONLY. An unknown key here is a typo for `host` or `path` —
      // `hosts`, `label`, `db` — and silently ignoring it means the snapshot is
      // ingested under the wrong machine's label with nothing to say so.
      for (const k of Object.keys(rec)) {
        if (k !== "path" && k !== "host") {
          throw new Error(`config.opencodeDb has no key ${JSON.stringify(k)} (expected path, host)`);
        }
      }
    } else {
      throw new Error(
        "config.opencodeDb must be a string or an object { path, host }",
      );
    }
  }
  if (
    o.opencodeMonthlyBudgetUSD !== undefined &&
    (typeof o.opencodeMonthlyBudgetUSD !== "number" ||
      !Number.isFinite(o.opencodeMonthlyBudgetUSD) ||
      o.opencodeMonthlyBudgetUSD <= 0)
  ) {
    throw new Error("config.opencodeMonthlyBudgetUSD must be a positive number");
  }
  if (o.opencodeReportedUSD !== undefined) {
    const r = o.opencodeReportedUSD;
    if (typeof r !== "object" || r === null || Array.isArray(r)) {
      throw new Error("config.opencodeReportedUSD must be an object keyed by YYYY-MM");
    }
    for (const [month, v] of Object.entries(r as Record<string, unknown>)) {
      const where = `config.opencodeReportedUSD["${month}"]`;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        throw new Error(`${where}: key must be a month, YYYY-MM`);
      }
      const e = v as Record<string, unknown> | null;
      if (
        typeof e !== "object" || e === null ||
        typeof e.usd !== "number" || !Number.isFinite(e.usd) || e.usd < 0
      ) {
        throw new Error(`${where}.usd must be a non-negative number`);
      }
      const at =
        typeof e.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(e.at)
          ? new Date(e.at)
          : null;
      if (!at || Number.isNaN(at.getTime())) {
        throw new Error(`${where}.at must be local time, YYYY-MM-DDTHH:MM`);
      }
      // `Date` rolls `T24:00`, `09-31` and a DST-gap time over instead of
      // refusing them; a reading must name a clock time that happened.
      const pad = (n: number) => String(n).padStart(2, "0");
      const back =
        `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}` +
        `T${pad(at.getHours())}:${pad(at.getMinutes())}`;
      if (back !== (e.at as string).slice(0, 16)) {
        throw new Error(`${where}.at is not a real local time: ${e.at as string}`);
      }
      // A reading dated in another month is a typo, and silently measuring the
      // gap against the wrong month's fold would hide it.
      const atMonth = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`;
      if (atMonth !== month) {
        throw new Error(`${where}.at falls in ${atMonth}, not ${month}`);
      }
    }
  }
  if (o.localHost !== undefined && typeof o.localHost !== "string") {
    throw new Error("config.localHost must be a string");
  }
  if (o.remotes !== undefined && !Array.isArray(o.remotes)) {
    throw new Error("config.remotes must be an array");
  }
  if (
    o.fableWeeklyBudgetUSD !== undefined &&
    (typeof o.fableWeeklyBudgetUSD !== "number" ||
      !Number.isFinite(o.fableWeeklyBudgetUSD) ||
      o.fableWeeklyBudgetUSD <= 0)
  ) {
    throw new Error("config.fableWeeklyBudgetUSD must be a positive number");
  }
  if (o.fableWeeklyOffsetUSD !== undefined) {
    if (
      typeof o.fableWeeklyOffsetUSD !== "number" ||
      !Number.isFinite(o.fableWeeklyOffsetUSD) ||
      o.fableWeeklyOffsetUSD < 0
    ) {
      throw new Error("config.fableWeeklyOffsetUSD must be a non-negative number");
    }
    if (
      o.fableWeeklyBudgetUSD === undefined ||
      (o.fableWeeklyOffsetUSD as number) >= (o.fableWeeklyBudgetUSD as number)
    ) {
      throw new Error(
        "config.fableWeeklyOffsetUSD requires fableWeeklyBudgetUSD and must be below it",
      );
    }
  }
  if (o.weeklyWindowStartISO !== undefined) {
    if (
      typeof o.weeklyWindowStartISO !== "string" ||
      Number.isNaN(Date.parse(o.weeklyWindowStartISO))
    ) {
      throw new Error(
        "config.weeklyWindowStartISO must be an ISO 8601 date string",
      );
    }
  }

  // `notifyCommand` is validated eagerly and strictly. It is the one config
  // field that makes the dashboard EXECUTE something, so a half-usable value —
  // a bare string, an array with a number in it — must fail at load rather than
  // at the first permission prompt at 2am, when nobody is reading the log.
  let notifyCommand: string[] | undefined;
  if (o.notifyCommand !== undefined) {
    if (!Array.isArray(o.notifyCommand) || o.notifyCommand.length === 0) {
      throw new Error(
        "config.notifyCommand must be a non-empty array of strings (argv, run with no shell)",
      );
    }
    for (const [i, part] of (o.notifyCommand as unknown[]).entries()) {
      if (typeof part !== "string" || !part) {
        throw new Error(`config.notifyCommand[${i}] must be a non-empty string`);
      }
    }
    notifyCommand = [...(o.notifyCommand as string[])];
  }

  // `hostAliases` is a flat string→string map. Validated eagerly (rather than
  // coerced) because a typo here is invisible at runtime: the value simply
  // becomes a host label nothing else in the DB uses, and the live panel grows a
  // phantom machine instead of failing.
  let hostAliases: Record<string, string> | undefined;
  if (o.hostAliases !== undefined) {
    if (
      !o.hostAliases ||
      typeof o.hostAliases !== "object" ||
      Array.isArray(o.hostAliases)
    ) {
      throw new Error("config.hostAliases must be an object");
    }
    // Null-prototype: this map is indexed by a hostname that arrives over the
    // wire (`POST /api/heartbeat`), and on a plain object `"toString"` would
    // resolve through Object.prototype to a function that then becomes a host
    // label. The resolver guards too; this removes the footgun at the source.
    hostAliases = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.hostAliases as Record<string, unknown>)) {
      if (typeof v !== "string" || !v) {
        throw new Error(
          `config.hostAliases["${k}"] must be a non-empty string (the host label)`,
        );
      }
      hostAliases[k] = v;
    }
  }

  // `liveAttach` is a flat host-label → ttyd base URL map, checked here for a
  // reason this map alone has: its value becomes the `href` of a link on the
  // page, and the client then appends `/?arg=<name>` to it.
  //
  // ONLY THE VALUES. This used to claim the eager check bought what
  // `hostAliases`'s does — "a typo renders nothing, silently" — and it does not:
  // the typo that renders nothing is a wrong KEY, and this function has no idea
  // which host labels exist. `startServer` is where a key can be checked, and it
  // warns there. What is validated here is the value, which is worth doing
  // eagerly because it ends up in an href.
  //
  // WHY IT IS PARSED rather than pattern-matched — scheme case, query/fragment,
  // and the NUL a `\S+` regex admits and `new URL` does not catch — is written
  // once, at `parseHrefBase`. `muninnUrl` goes through the same function.
  let liveAttach: Record<string, string> | undefined;
  if (o.liveAttach !== undefined) {
    if (!o.liveAttach || typeof o.liveAttach !== "object" || Array.isArray(o.liveAttach)) {
      throw new Error("config.liveAttach must be an object");
    }
    // Null-prototype for the same reason `hostAliases` is: it is indexed by a
    // host label that can arrive over the wire (an unaliased sender is grouped
    // under its raw name), and `"constructor"` on a plain object resolves
    // through Object.prototype to a function that would then become a URL.
    liveAttach = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.liveAttach as Record<string, unknown>)) {
      const base = parseHrefBase(v);
      if (!base) {
        throw new Error(
          `config.liveAttach["${k}"] must be an http(s) base URL with no query or fragment ` +
            `(e.g. "http://example-mini:7681")`,
        );
      }
      liveAttach[k] = base;
    }
  }

  // `muninnUrl` ends up in an href exactly like a `liveAttach` value does — the
  // plan row's link to its plan in muninn's wiki reader — so it goes through the
  // same parser rather than a second, drifting copy of the rule.
  let muninnUrl: string | undefined;
  if (o.muninnUrl !== undefined) {
    muninnUrl = parseHrefBase(o.muninnUrl) ?? undefined;
    if (muninnUrl === undefined) {
      throw new Error(
        `config.muninnUrl must be an http(s) base URL with no query or fragment ` +
          `(e.g. "https://example-mini.tailnet0000.ts.net")`,
      );
    }
  }

  // `planDir` is a plain path and is absolutized against the config file's own
  // directory (`absolutizeConfig`), unlike `repoPaths`: this one IS a location
  // relative to the deployment, and the mimir checkout sits beside the other
  // source trees the config already names.
  if (o.planDir !== undefined && (typeof o.planDir !== "string" || !o.planDir)) {
    throw new Error("config.planDir must be a non-empty string (the mimir plans/ directory)");
  }
  if (
    o.plansEveryNTicks !== undefined &&
    (typeof o.plansEveryNTicks !== "number" ||
      !Number.isSafeInteger(o.plansEveryNTicks) ||
      o.plansEveryNTicks < 1)
  ) {
    throw new Error("config.plansEveryNTicks must be a positive integer (1 = every tick)");
  }

  // `repoPaths` is the shipping-pipeline ledger's repo-key → checkout resolver.
  // Values must be ABSOLUTE: this is the directory `git log` is run in, from a
  // launchd job whose cwd is unrelated to any repo, so a relative path here
  // would name a different directory depending on who started the process — the
  // same failure this file's `baseDir` exists to prevent for `db`/`localRoot`.
  // (It is deliberately NOT absolutized against `baseDir` in `absolutizeConfig`:
  // a checkout is not a path relative to the config file, and quietly rebasing a
  // typo'd one would point git at some sibling directory of the config.)
  let repoPaths: Record<string, string> | undefined;
  if (o.repoPaths !== undefined) {
    if (!o.repoPaths || typeof o.repoPaths !== "object" || Array.isArray(o.repoPaths)) {
      throw new Error("config.repoPaths must be an object");
    }
    // Null-prototype like the other two maps here: the KEY is a repo coordinate
    // that came out of a transcript, and on a plain object `"constructor"` would
    // resolve through Object.prototype to a function that then becomes a path.
    repoPaths = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.repoPaths as Record<string, unknown>)) {
      if (typeof v !== "string" || !v || !v.startsWith("/")) {
        throw new Error(
          `config.repoPaths["${k}"] must be an absolute path to a checkout ` +
            `(e.g. "/Users/rune/source/private/muninn")`,
        );
      }
      repoPaths[k] = v.replace(/\/+$/, "");
    }
  }

  // `repoUrls` is the plan page's PR-link resolver: repo key → `owner/repo`.
  // Validated to that shape and to nothing else — a URL (`https://github.com/…`)
  // or a path here would produce `https://github.com/https://github.com/x/pull/3`
  // on every PR of that repo, which is a dead link the page has no way to
  // recognize. Null-prototype for the same reason `repoPaths` has one: the key
  // came out of a transcript.
  let repoUrls: Record<string, string> | undefined;
  if (o.repoUrls !== undefined) {
    if (!o.repoUrls || typeof o.repoUrls !== "object" || Array.isArray(o.repoUrls)) {
      throw new Error("config.repoUrls must be an object");
    }
    repoUrls = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(o.repoUrls as Record<string, unknown>)) {
      if (typeof v !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(v)) {
        throw new Error(
          `config.repoUrls["${k}"] must be a GitHub "owner/repo" coordinate ` +
            `(e.g. "RuneLind/muninn"), not a URL or a path`,
        );
      }
      repoUrls[k] = v;
    }
  }

  let formerRepos: Record<string, FormerRepo> | undefined;
  if (o.formerRepos !== undefined) {
    if (!o.formerRepos || typeof o.formerRepos !== "object" || Array.isArray(o.formerRepos)) {
      throw new Error("config.formerRepos must be an object");
    }
    formerRepos = Object.create(null) as Record<string, FormerRepo>;
    for (const [k, v] of Object.entries(o.formerRepos as Record<string, unknown>)) {
      const { slug, until } = (v ?? {}) as Record<string, unknown>;
      if (!k.startsWith("/")) throw new Error(`config.formerRepos["${k}"]: the key must be an absolute checkout path`);
      if (typeof slug !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) {
        throw new Error(`config.formerRepos["${k}"].slug must be a GitHub "owner/repo" coordinate`);
      }
      // An offset is required: a bare date-time is read in the host's own zone.
      if (typeof until !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(until) || Number.isNaN(Date.parse(until))) {
        throw new Error(`config.formerRepos["${k}"].until must be an ISO time with an offset (e.g. "2026-12-18T17:20:04Z")`);
      }
      if (Object.keys(repoPaths ?? {}).some((p) => p.toLowerCase() === slug.toLowerCase())) {
        throw new Error(`config.formerRepos["${k}"].slug "${slug}" is also a config.repoPaths key: remove it there`);
      }
      const path = k.replace(/\/+$/, "");
      const stale = Object.entries(repoUrls ?? {}).find(
        ([key, url]) => (key === path || repoPaths?.[key] === path) && url.toLowerCase() === slug.toLowerCase(),
      );
      if (stale) throw new Error(`config.repoUrls["${stale[0]}"] still names the former repo "${slug}": name the new one`);
      formerRepos[path] = { slug, until };
      // The old repo's rows are keyed by its slug, and link by it too.
      repoUrls ??= Object.create(null) as Record<string, string>;
      repoUrls[slug] ??= slug;
    }
  }

  let hiddenProviders: string[] | undefined;
  if (o.hiddenProviders !== undefined) {
    const v = o.hiddenProviders;
    if (!Array.isArray(v)) {
      throw new Error(`config.hiddenProviders must be an array of providers (e.g. ["opencode"])`);
    }
    for (const [i, p] of (v as unknown[]).entries()) {
      if (p === DEFAULT_PROVIDER) {
        throw new Error(`config.hiddenProviders cannot hide the default provider "${DEFAULT_PROVIDER}"`);
      }
      if (typeof p !== "string" || !isProvider(p)) {
        throw new Error(
          `config.hiddenProviders[${i}] must be one of: ` +
            PROVIDERS.filter((x) => x !== DEFAULT_PROVIDER).join(", "),
        );
      }
    }
    hiddenProviders = [...(v as string[])];
  }

  let allowedHosts: string[] | undefined;
  if (o.allowedHosts !== undefined) {
    const v = o.allowedHosts;
    const ok = (h: unknown) => typeof h === "string" && parseAuthority(h) !== null && !h.includes(":");
    if (!Array.isArray(v) || !v.every(ok)) {
      throw new Error(
        "config.allowedHosts must be an array of host names, with no scheme, port or wildcard " +
          '(e.g. ["example-mini.tailnet0000.ts.net"])',
      );
    }
    allowedHosts = [...(v as string[])];
  }

  const ownerList = (field: "ghConfirmOwners" | "confirmExportOwners"): string[] | undefined => {
    const v = o[field];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && /^[\w.-]+$/.test(x))) {
      throw new Error(`config.${field} must be an array of GitHub owner names (e.g. ["RuneLind"])`);
    }
    return [...(v as string[])];
  };
  const ghConfirmOwners = ownerList("ghConfirmOwners");
  const confirmExportOwners = ownerList("confirmExportOwners");
  let confirmExportRepos: string[] | undefined;
  if (o.confirmExportRepos !== undefined) {
    const v = o.confirmExportRepos;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && /^[\w.-]+\/[\w.-]+$/.test(x))) {
      throw new Error(`config.confirmExportRepos must be an array of owner/repo slugs (e.g. ["example-org/meadow-gizmo"])`);
    }
    confirmExportRepos = [...(v as string[])];
  }

  let jiraKeyPrefixes: string[] | undefined;
  if (o.jiraKeyPrefixes !== undefined) {
    const v = o.jiraKeyPrefixes;
    if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === "string" && /^[A-Z][A-Z0-9_]+$/.test(x))) {
      throw new Error(`config.jiraKeyPrefixes must be a non-empty array of uppercase Jira project keys (e.g. ["PROJ"])`);
    }
    jiraKeyPrefixes = [...(v as string[])];
  }

  const remotes: RemoteConfig[] = ((o.remotes as unknown[]) ?? []).map((r, i) => {
    if (!r || typeof r !== "object") {
      throw new Error(`config.remotes[${i}] must be an object`);
    }
    const rc = r as Record<string, unknown>;
    if (typeof rc.host !== "string" || !rc.host) {
      throw new Error(`config.remotes[${i}].host is required (non-empty string)`);
    }
    if (typeof rc.sshTarget !== "string" || !rc.sshTarget) {
      throw new Error(
        `config.remotes[${i}].sshTarget is required (non-empty string)`,
      );
    }
    if (rc.root !== undefined && typeof rc.root !== "string") {
      throw new Error(`config.remotes[${i}].root must be a string`);
    }
    return { host: rc.host, sshTarget: rc.sshTarget, root: rc.root as string | undefined };
  });

  // Guard against two remotes fighting over the same host label / dest.
  const seen = new Set<string>();
  for (const r of remotes) {
    if (seen.has(r.host)) {
      throw new Error(`config.remotes has duplicate host "${r.host}"`);
    }
    seen.add(r.host);
  }

  if (o.accountRoots !== undefined && !Array.isArray(o.accountRoots)) {
    throw new Error("config.accountRoots must be an array");
  }
  const accountRoots = ((o.accountRoots as unknown[]) ?? []).map((r, i): AccountRootConfig => {
    const at = `config.accountRoots[${i}]`;
    if (!r || typeof r !== "object") throw new Error(`${at} must be an object`);
    const { account, host, root } = r as Record<string, unknown>;
    if (!isClaudeAccount(account) || account === "personal") {
      const names = CLAUDE_ACCOUNTS.filter((a) => a !== "personal").join(", ");
      throw new Error(`${at}.account must be one of: ${names}`);
    }
    if (typeof host !== "string" || !host) {
      throw new Error(`${at}.host is required (non-empty string)`);
    }
    if (host !== (o.localHost ?? shortHostname()) && !seen.has(host)) {
      throw new Error(`${at}.host "${host}" is neither localHost nor any remotes[].host`);
    }
    if (typeof root !== "string" || !root) {
      throw new Error(`${at}.root is required (non-empty string)`);
    }
    return { account, host, root };
  });

  // An alias may only usefully point at a host label the rest of the dashboard
  // uses — `localHost` or a remote's `host`. Pointing it anywhere else (the
  // example file's `"mini"` copied onto a machine whose localHost is `"mac"`)
  // silently SPLITS that machine: its live sessions group under one label and
  // its ingested rows under another. A warning, not an error, because the labels
  // are free-form and a config can legitimately name a host that has not synced
  // anything yet — failing startup over it would be worse than saying so.
  // Skipped when `localHost` is defaulted, since the label it will take (this
  // machine's short hostname) isn't known here and every alias would look wrong.
  if (hostAliases && typeof o.localHost === "string" && o.localHost) {
    const known = new Set<string>([o.localHost, ...remotes.map((r) => r.host)]);
    for (const [raw, label] of Object.entries(hostAliases)) {
      if (!known.has(label)) {
        console.warn(
          `[config] hostAliases["${raw}"] = "${label}", which is neither ` +
            `localHost nor any remotes[].host — that machine's live sessions ` +
            `will group under "${label}" while its stored rows use a different ` +
            `label.`,
        );
      }
    }
  }

  return {
    // Deliberately unset: `parseConfig` is given TEXT, and text has no
    // directory. Only `loadConfig` (which knows the path) can fill this in.
    db: o.db as string | undefined,
    localRoot: o.localRoot as string | undefined,
    codexRoot: o.codexRoot as string | undefined,
    opencodeDb: o.opencodeDb as string | OpencodeDbConfig | undefined,
    opencodeMonthlyBudgetUSD: o.opencodeMonthlyBudgetUSD as number | undefined,
    opencodeReportedUSD: o.opencodeReportedUSD as
      | Record<string, OpencodeReportedReading>
      | undefined,
    localHost: o.localHost as string | undefined,
    remotes,
    ...(accountRoots.length ? { accountRoots } : {}),
    fableWeeklyBudgetUSD: o.fableWeeklyBudgetUSD as number | undefined,
    fableWeeklyOffsetUSD: o.fableWeeklyOffsetUSD as number | undefined,
    weeklyWindowStartISO: o.weeklyWindowStartISO as string | undefined,
    hostAliases,
    liveAttach,
    notifyCommand,
    repoPaths,
    repoUrls,
    formerRepos,
    ...(ghConfirmOwners ? { ghConfirmOwners } : {}),
    ...(confirmExportOwners ? { confirmExportOwners } : {}),
    ...(confirmExportRepos ? { confirmExportRepos } : {}),
    ...(jiraKeyPrefixes ? { jiraKeyPrefixes } : {}),
    planDir: o.planDir as string | undefined,
    ...(o.plansEveryNTicks !== undefined
      ? { plansEveryNTicks: o.plansEveryNTicks as number }
      : {}),
    muninnUrl,
    ...(hiddenProviders ? { hiddenProviders } : {}),
    ...(allowedHosts ? { allowedHosts } : {}),
  };
}

/**
 * Resolve every path a config carries — `db`, `localRoot`, `codexRoot`, `planDir`,
 * `remotes[].root` INCLUDING its `data/remote/<host>` default — to an absolute
 * path against `baseDir`, and record that base on the result.
 *
 * ONE base, and it is the config file's own directory (`loadConfig` passes
 * `dirname(resolve(path))`), never the process cwd. The distinction is the whole
 * point of this function: `"root": "data/remote/macpro"` is a supported spelling
 * that has to mean the same directory whichever shell the ingest ran from, and
 * every stored `cursors.file` / `messages.source_file` key is derived from it.
 * Resolve it against the cwd instead and the identity of 25.8k stored keys
 * becomes a property of somebody's `cd` — a full re-read, and the host-rewriting
 * re-ingest of 2026-07-07.
 *
 * The remote default is materialized here rather than left to `remoteRootDir` so
 * that a config which omits `root` is absolutized exactly like one that spells
 * the same directory out; there is no second, implicitly-relative path.
 *
 * Absolute values pass through untouched, so this is idempotent.
 */
export function absolutizeConfig(cfg: SyncConfig, baseDir: string): SyncConfig {
  const abs = (p: string) => (isAbsolute(p) ? p : join(baseDir, p));
  const remotes = cfg.remotes.map((r) => ({
    ...r,
    root: abs(r.root ?? `data/remote/${r.host}`),
  }));
  const accountRoots = cfg.accountRoots?.map((r) => ({ ...r, root: abs(r.root) }));
  assertSeparateAccountRoots(accountRoots ?? [], [
    abs(localRootDir(cfg)),
    ...remotes.map((r) => r.root),
  ]);
  return {
    ...cfg,
    baseDir,
    db: cfg.db === undefined ? undefined : abs(cfg.db),
    localRoot: cfg.localRoot === undefined ? undefined : abs(cfg.localRoot),
    codexRoot: cfg.codexRoot === undefined ? undefined : abs(cfg.codexRoot),
    // BOTH SPELLINGS, and the object form is the one that needs it: its path is
    // the deployed `data/opencode/macpro.db`, written relative to the config
    // file exactly like `db` and `localRoot` are.
    opencodeDb:
      cfg.opencodeDb === undefined
        ? undefined
        : typeof cfg.opencodeDb === "string"
          ? abs(cfg.opencodeDb)
          : { ...cfg.opencodeDb, path: abs(cfg.opencodeDb.path) },
    planDir: cfg.planDir === undefined ? undefined : abs(cfg.planDir),
    remotes,
    ...(accountRoots ? { accountRoots } : {}),
  };
}

/**
 * Refuse an account root that contains, equals or sits inside another root. The
 * outer scan would read the same files as the other subscription, and a synced
 * outer root is mirrored with `rsync --delete`, which would erase the inner one.
 */
function assertSeparateAccountRoots(accountRoots: AccountRootConfig[], others: string[]): void {
  const inside = (a: string, b: string) => `${resolve(a)}/`.startsWith(`${resolve(b)}/`);
  accountRoots.forEach((r, i) => {
    for (const o of [...others, ...accountRoots.slice(0, i).map((x) => x.root)]) {
      if (inside(r.root, o) || inside(o, r.root)) {
        throw new Error(`config.accountRoots[${i}].root "${r.root}" overlaps the root "${o}"`);
      }
    }
  });
}

/**
 * Load + parse a config file, or return null if the path doesn't exist. Paths
 * in the result are ABSOLUTE (see `absolutizeConfig`).
 *
 * `resolve(path)` is the one place a cwd may legitimately enter: `path` comes
 * from `--config` on the command line, and an argv path is cwd-relative by shell
 * convention. From here on nothing is — the base is pinned to the config file,
 * and no later stage re-interprets a stored key.
 */
export function loadConfig(path = DEFAULT_CONFIG_PATH): SyncConfig | null {
  if (!existsSync(path)) return null;
  const cfg = absolutizeConfig(parseConfig(readFileSync(path, "utf8")), dirname(resolve(path)));
  // Process-wide, and here rather than in `parseConfig`, which stays pure. A
  // config without the key puts the default back, so the list in force is
  // always the one the last config read says.
  setJiraKeyPrefixes(cfg.jiraKeyPrefixes ?? JIRA_KEY_PREFIXES);
  return cfg;
}

/**
 * For an entry point that runs without `--config` but still extracts Jira keys
 * (the backfills' `--root --host` form): apply the default config's
 * `jiraKeyPrefixes`, and use nothing else from it, so the database and roots
 * stay what the flags or code defaults say. The whole file is still loaded, so
 * its warnings print and any invalid key in it refuses the run. No default
 * config leaves the list as it is.
 */
export function applyDefaultJiraKeyPrefixes(env: Record<string, string | undefined> = process.env): void {
  const path = defaultConfigPath(env);
  try {
    loadConfig(path);
  } catch (e) {
    // Refuse rather than fall back to the code default: a `--replace` run under
    // the wrong list deletes real keys.
    throw new Error(`invalid default config ${path}: ${(e as Error).message} (fix it, or pass --config)`);
  }
}

/**
 * Local destination dir for a remote's pulled tree (default data/remote/<host>).
 * Absolute for any config that came through `loadConfig`, which fills `root` in;
 * the relative default below is only reachable for a hand-built `RemoteConfig`.
 */
export function remoteRootDir(remote: RemoteConfig): string {
  return remote.root ?? `data/remote/${remote.host}`;
}

/** The local transcript root for a config (default `~/.claude/projects`). */
export function localRootDir(cfg: SyncConfig): string {
  return cfg.localRoot ?? `${homedir()}/.claude/projects`;
}

/**
 * The local opencode database for a config, or **null** when the key is absent.
 *
 * The one path helper in this file with no default — see `SyncConfig.opencodeDb`
 * for why a default would turn an opt-in source into an opt-out one.
 */
export function opencodeDbPath(cfg?: SyncConfig | null): string | null {
  const v = cfg?.opencodeDb;
  if (!v) return null;
  return typeof v === "string" ? v : v.path;
}

/** The local Codex rollout root for a config (default `~/.codex/sessions`). */
export function codexRootDir(cfg?: SyncConfig | null): string {
  return cfg?.codexRoot ?? `${homedir()}/.codex/sessions`;
}

/**
 * The configured checkouts, `repoPaths` keys and values alike: repositories on
 * any host (`RootConfig.knownRepos`, and opencode's `opencodeKnownRepoTest`).
 */
export function configKnownRepos(cfg: SyncConfig | null | undefined): Set<string> {
  return new Set(
    Object.entries(cfg?.repoPaths ?? {})
      .flat()
      .filter((p) => p.startsWith("/")),
  );
}

/**
 * Resolve a config into the `RootConfig[]` an ingest scans: the local tree
 * (default `.git` project detection, local host) followed by each remote tree
 * (data-derived project detection, its own host label).
 */
export function rootsFromConfig(cfg: SyncConfig): RootConfig[] {
  const knownRepos = configKnownRepos(cfg);
  const repoKeyOf = repoKeyResolver(cfg.repoPaths);
  const known = { ...(knownRepos.size ? { knownRepos } : {}), ...(repoKeyOf ? { repoKeyOf } : {}) };
  const roots: RootConfig[] = [
    { dir: localRootDir(cfg), host: cfg.localHost ?? shortHostname(), ...known },
  ];
  for (const r of cfg.remotes) {
    roots.push({ dir: remoteRootDir(r), host: r.host, remote: true, ...known });
  }
  for (const r of cfg.accountRoots ?? []) {
    const remote = r.host !== roots[0]!.host;
    roots.push({ dir: r.root, host: r.host, account: r.account, ...(remote ? { remote } : {}), ...known });
  }
  return roots;
}

/**
 * The complete set of host labels a config can legitimately attribute rows to —
 * the same `localHost ?? shortHostname()` plus `remotes[].host` that
 * `rootsFromConfig` stamps onto its roots, derived HERE from the same
 * expression so the two can never drift apart.
 *
 * Handed to `SqliteStore` as `knownHosts`, where it becomes a write-time
 * assertion: a row arriving under any other label is refused rather than
 * stored. `messages.host` is the one column whose corruption is invisible in
 * every total (re-ingest is PK-idempotent, so a relabelled row keeps its
 * numbers and only moves between series), which is why it gets a guard the
 * other columns do not.
 */
export function knownHostsFromConfig(cfg: SyncConfig): string[] {
  return [cfg.localHost ?? shortHostname(), ...cfg.remotes.map((r) => r.host)];
}

/**
 * The rsync argv (after the `rsync` program name) to pull a remote tree into
 * `dest`. `-a` preserves times so the scanner's mtime cursor stays meaningful,
 * `-z` compresses over the wire, `--delete` mirrors deletions. The trailing
 * slash on both source and dest makes rsync copy tree *contents* (not nest a
 * `projects/` dir); we ensure dest ends in `/`.
 */
export function rsyncArgs(remote: RemoteConfig, dest = remoteRootDir(remote)): string[] {
  const dst = dest.endsWith("/") ? dest : `${dest}/`;
  return ["-az", "--delete", remote.sshTarget, dst];
}
