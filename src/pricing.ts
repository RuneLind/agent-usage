// Static model-pricing table for Claude Code usage cost estimation.
//
// Prices are USD per 1,000,000 tokens of BASE input / output, taken from the
// current Anthropic per-model pricing. `costUSD` is null in the JSONL, so this
// table is the only source of cost — keep it here so prices are trivially
// editable in one place.
//
// Cache tokens are derived from the base input rate via multipliers (below):
// 5-minute cache writes cost 1.25x base input, 1-hour cache writes cost 2x base
// input, and cache reads cost 0.1x base input — unless the entry sets its own
// `cacheRead` rate.

export interface ModelPrice {
  /** USD per 1M base input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read tokens, when not `input * CACHE_READ_MULTIPLIER`. */
  cacheRead?: number;
}

// Keyed by the model id prefix as it appears in real transcripts. Date-suffixed
// ids (e.g. `claude-haiku-4-5-20251001`) and context-variant ids (e.g.
// `claude-opus-5[1m]`) resolve via boundary-aware prefix matching below.
export const PRICING: Record<string, ModelPrice> = {
  // Opus 5.6 — $4 / $20, cache read $0.20 (0.05x). Anthropic's pricing page,
  // checked 2026-12-24.
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  // Opus 5.5 — $4 / $20, cache read $0.20 (0.05x). opencode's model catalog;
  // matches every priced opus-5.5 message in its own `cost` field.
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  // Opus tier — $5 / $25 per 1M
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  // Fable 5 — $10 / $50 per 1M (above Opus tier)
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  // Fable 5.1 — $10 / $50, cache read $0.25 (0.025x). Pricing page, 2026-12-24.
  // List price, unlike 5.2 below. No row uses it after 2026-09-22; if one does,
  // the Fable gauge (`claude-fable%`) reads about half of the true figure.
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  // Fable 5.2 — a QUOTA-EQUIVALENT price, not list: the quota meters it at
  // about Fable 5 rates (the 11-16 week, all Fable 5.2, implies a $1,323 weekly
  // budget at these rates, inside the $1,048–1,583 of Fable 5 / 5.1 weeks), so
  // dollar views overstate list by about 2.2× (2.19× on the review's 6,853
  // rows; it drifts with the cache mix). D2 option a in mimir
  // `plans/claude-usage-review-5-fixes.mdx`. Mythos 5.2 matches Mythos 5 for
  // consistency; no Mythos 5.2 row has been seen, so its metering is unmeasured.
  "claude-fable-5-2": { input: 10, output: 50 },
  "claude-mythos-5-2": { input: 10, output: 50 },
  // Sonnet 5.6 — $2 / $10, cache read $0.10 (0.05x). Pricing page, 2026-12-24.
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  // Sonnet 5.5 — $2 / $10, cache read $0.10 (0.05x); Sonnet 5 keeps 0.1x.
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  // Older Sonnet tier — $3 / $15 per 1M
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-sonnet-4": { input: 3, output: 15 },
  // Haiku 5.5 — $0.10 / $0.50 for prompts ≤100k tokens; over 100k it is
  // $0.50 / $2.50. Rows are priced in aggregate, so only the ≤100k tier is
  // modeled. Measured 2026-11-24: the largest Haiku 5.5 prompt is 222,008
  // tokens and 504 of 6,495 rows are over 100k, so those rows are under-priced.
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  // Haiku tier — $1 / $5 per 1M
  "claude-haiku-4-5": { input: 1, output: 5 },

  // Non-Anthropic models routed through GitHub Copilot. Confirmed rates are
  // from https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // (checked 2026-09-08); estimated rates are noted per entry and should be
  // replaced once GitHub lists the model directly.
  // Confirmed — GPT-6 Astra, ≤272K input tier: $10 input, $1 cached, $12.50
  // cache write, $50 output. Copilot writes every uncached prompt token to the
  // cache, and opencode reports that write as `input` with `cache.write` 0, so
  // `input` carries the $12.50 write rate. Measured 2026-10-01 against
  // opencode's per-message `cost`: 404/404 within $0.0000075. No message has
  // reached the >272K tier ($20 / $75); the largest prompt is 228,595 tokens.
  // If opencode starts reporting `cache.write` for this model, this entry
  // over-charges it (input * 1.25 = $15.63) and `input` must go back to $10.
  "gpt-6-astra": { input: 12.5, output: 50, cacheRead: 1 },
  // Estimated — gpt-5-1-codex and gpt-5-2-codex predate the current listing;
  // priced as GPT-5.3-Codex (same Codex lineage, closest confirmed rate).
  "gpt-5-1-codex": { input: 1.75, output: 14 },
  "gpt-5-2-codex": { input: 1.75, output: 14 },
  // Estimated — gemini-3-pro-preview isn't listed (Copilot only lists Gemini
  // 3.5/3.6/3.7/3.8 Flash). Priced like the other "Powerful" tier models
  // (GPT-5.5, Claude Opus 4.7/4.8/5), which is the closest confirmed analog
  // for a frontier "Pro" model.
  "gemini-3-pro-preview": { input: 5, output: 30 },
  // Estimated — antigravity-gemini-3-flash is Google's agentic IDE, not on
  // GitHub's list. Priced like Gemini 3.6/3.7/3.8 Flash's promotional rate.
  "antigravity-gemini-3-flash": { input: 0.75, output: 3.75 },
  // glm-4-7-free — name indicates a free tier; priced at $0.
  "glm-4-7-free": { input: 0, output: 0 },

  // Local models (run on-device via MLX) — no token cost.
  "qwen3-6:35b-a3b-mlx-bf16": { input: 0, output: 0 },
  "qwen3-8:27b-mlx": { input: 0, output: 0 },
  "qwen3-8:27b-mlx-bf16": { input: 0, output: 0 },
};

// Cache-token cost multipliers relative to the base input rate.
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_5M_MULTIPLIER = 1.25;
export const CACHE_WRITE_1H_MULTIPLIER = 2.0;

/** Sentinel model id used to bucket tokens whose model has no known price. */
export const UNKNOWN_MODEL = "<unknown>";

/** `-` and one or two digits, then the end or any non-digit; a date has more digits. */
const NEXT_VERSION = /^-\d{1,2}(?!\d)/;

/**
 * Resolve a raw model id to a price. Tries an exact match first, then the
 * longest key that is a prefix ending at a boundary — end of string, `-` or
 * `[` — so `claude-haiku-4-5-20251001` resolves to `claude-haiku-4-5`, but a
 * dated `claude-fable-5-20261101` cannot be captured by a `claude-fable-5-2`
 * key. When that longest key is followed by a further version number
 * (`claude-opus-5-7` against `claude-opus-5`), the model is a version this
 * table does not list, so it is unknown. Returns null for an unknown model so
 * callers can route its tokens into the visible "unknown model" bucket rather
 * than $0.
 */
export function priceForModel(model: string): ModelPrice | null {
  const exact = PRICING[model];
  if (exact) return exact;

  let best: { key: string; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(PRICING)) {
    const next = model.charAt(key.length);
    if (model.startsWith(key) && (next === "" || next === "-" || next === "[")) {
      if (!best || key.length > best.key.length) best = { key, price };
    }
  }
  // Checked on the longest match only, so a shorter key cannot take over.
  if (!best || NEXT_VERSION.test(model.slice(best.key.length))) return null;
  return best.price;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/**
 * Cost in USD for a set of token counts under a given model id. Unknown models
 * cost $0 here (their tokens must instead be surfaced via the unknown bucket in
 * aggregation) — never silently price them as a known model.
 */
export function costForTokens(model: string, tokens: TokenCounts): number {
  const price = priceForModel(model);
  if (!price) return 0;
  const inRate = price.input / 1_000_000;
  const outRate = price.output / 1_000_000;
  const readRate =
    price.cacheRead !== undefined ? price.cacheRead / 1_000_000 : inRate * CACHE_READ_MULTIPLIER;
  return (
    tokens.input * inRate +
    tokens.output * outRate +
    tokens.cacheRead * readRate +
    tokens.cacheWrite5m * inRate * CACHE_WRITE_5M_MULTIPLIER +
    tokens.cacheWrite1h * inRate * CACHE_WRITE_1H_MULTIPLIER
  );
}
