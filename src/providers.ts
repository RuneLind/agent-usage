/**
 * THE PROVIDER SWITCH'S VOCABULARY — the values of `messages.corpus` the
 * dashboard may be pointed at, and nothing else. `claude` is the personal Claude
 * subscription and `claude-work` the work one (`corpusOf`); both are
 * `provider = 'claude'` rows, so a session, plan or search read finds both.
 *
 * It lives in a leaf module of its own for one hard reason: `webclient.ts` needs
 * these as VALUES (the header's segmented control, the stored preference, the
 * `?provider=` it appends to eleven URLs) and `store.ts` is forbidden to it as a
 * value import — that import is what would drag `bun:sqlite` into the browser
 * bundle (see the `import type` note above webclient's store import). This file
 * imports nothing, so both sides can hold it.
 *
 * WHAT THIS IS NOT: it is not the set of providers the DATABASE may hold.
 * `messages.provider` is a free-text column and `upsert` will store whatever
 * ingest hands it (`test/provider-scope.test.ts` proves it stores a foreign
 * one). This is the set a *request* may name — the closed vocabulary the routes
 * validate against, so an unauthenticated caller cannot bind an arbitrary string
 * into eleven queries' predicates and read back which strings the corpus holds.
 *
 * ORDER IS LOAD-BEARING: `PROVIDERS[0]` is `store.ts`'s `DEFAULT_PROVIDER`, tied
 * by an import there rather than by two spellings of `"claude"` agreeing.
 */
export const PROVIDERS = ["claude", "claude-work", "opencode"] as const;

/** One of the values a `?provider=` may name. */
export type Provider = (typeof PROVIDERS)[number];

/**
 * THE PROVIDER EVERY READ IS SCOPED TO UNLESS A CALLER SAYS OTHERWISE.
 *
 * Defined here and re-exported by `store.ts`, which carries the whole ruling
 * table this constant belongs to (what it is the default FOR, and the twenty
 * Claude-ONLY sites it deliberately is not the source of). Read that block
 * before changing this line; this file only owns the value.
 *
 * UNANNOTATED on purpose: `PROVIDERS` is a `const` tuple, so this is the literal
 * type `"claude"` rather than the `Provider` union, and every store default that
 * takes it stays as narrow as it was when it was spelled `"claude"` inline.
 */
export const DEFAULT_PROVIDER = PROVIDERS[0];

/**
 * The Claude subscriptions a transcript root can be billed to. `personal` is
 * every root that names no account.
 */
export const CLAUDE_ACCOUNTS = ["personal", "work"] as const;
export type ClaudeAccount = (typeof CLAUDE_ACCOUNTS)[number];

/** Whether `v` is an account a config root may name. */
export function isClaudeAccount(v: unknown): v is ClaudeAccount {
  return (CLAUDE_ACCOUNTS as readonly unknown[]).includes(v);
}

/**
 * `messages.corpus` for a row: its provider, suffixed with the account when that
 * is not the personal one (`claude-work`). It equals the provider for every row
 * written before accounts existed, so a caller that passes a provider to a
 * corpus-scoped read keeps the answer it always had.
 */
export function corpusOf(provider: string, account?: ClaudeAccount): string {
  return account && account !== "personal" ? `${provider}-${account}` : provider;
}

/**
 * The views with a Claude quota behind them, each its own subscription: its own
 * snapshots, percentages, reset instants and gauge record. Test with
 * `hasClaudeQuota`, never `=== DEFAULT_PROVIDER`, unless the thing gated really
 * is the personal subscription's alone (the Fable calibration, a declared reset).
 */
export const QUOTA_PROVIDERS = ["claude", "claude-work"] as const;
export type QuotaProvider = (typeof QUOTA_PROVIDERS)[number];

/** Whether the view `v` reads a Claude quota. */
export function hasClaudeQuota(v: string): v is QuotaProvider {
  return (QUOTA_PROVIDERS as readonly string[]).includes(v);
}

/**
 * The views the switch draws for a `providersPresent` list: the default always,
 * so there is a way back to it, and the others only where the host holds their
 * rows and does not hide them. No list means a server older than the field.
 */
export function providersOffered(present: readonly string[] | undefined): readonly Provider[] {
  return present
    ? PROVIDERS.filter((p) => p === DEFAULT_PROVIDER || present.includes(p))
    : PROVIDERS;
}

/** Whether `v` is a provider the switch may point at. */
export function isProvider(v: string): v is Provider {
  return (PROVIDERS as readonly string[]).includes(v);
}

/**
 * What the switch CALLS each provider, for the one control that shows them.
 *
 * "Claude Code" rather than "claude" because the segment names the tool the
 * reader ran, and "opencode" is lowercase because that is the tool's own name —
 * a title-cased "Opencode" is a different product's spelling.
 */
export const PROVIDER_LABELS: Record<Provider, string> = {
  claude: "Claude Code",
  "claude-work": "Claude work",
  opencode: "opencode",
};

/**
 * WHICH RESET "Since reset" MEANS, in words, per provider.
 *
 * The two are not the same span and cannot be made one: Claude's quota resets on
 * a weekly boundary the status-line snapshot reports, and the subscription
 * behind opencode's rows resets on the 1st of the month. The BUTTON keeps one
 * label ("Since reset" — three phone-width measurements in `styles.ts` are taken
 * against that exact string), so the naming of the reset happens here, in the
 * chart caption and the panel headings, where there is room to be specific.
 */
export const PROVIDER_RESET_PHRASE: Record<Provider, string> = {
  claude: "the weekly reset",
  "claude-work": "the weekly reset",
  opencode: "the monthly reset",
};

/**
 * THE SAME RESET, SPELLED OUT — the by-model chart's caption, which is the one
 * place with room for a sentence and the one place a reader looking at a curve
 * needs to know exactly which span it covers.
 *
 * Each is a whole first clause, replacing `PROVIDER_RESET_PHRASE`'s heading form
 * rather than being appended to it, so the caption never says "reset" twice.
 *
 * THE CLAUDE LINE DOES NOT NAME A WEEKDAY, and that is a correctness point
 * rather than a stylistic one: the weekly window is anchored to the snapshot's
 * own `resets_at` (`weeklyWindowFor` in `limits.ts`), not to a Monday, so a
 * caption promising "Monday 00:00" would be wrong on any account whose window
 * has drifted. The opencode line CAN name its boundary, because that one is
 * computed from the calendar and nothing else (`monthStartInstant`).
 */
export const PROVIDER_RESET_CAPTION: Record<Provider, string> = {
  claude: "Since the weekly limit reset the status line reports",
  "claude-work": "Since the work subscription's own weekly limit reset",
  opencode: "Since the 1st of the month, local — this subscription's reset",
};

/** The error body every route serves for a `?provider=` it does not know. */
export const PROVIDER_ERROR = `provider must be one of ${PROVIDERS.join(", ")}`;
