import { expect, test, describe } from "bun:test";
import { PRICING, priceForModel, costForTokens } from "../src/pricing";
import { SqliteStore } from "../src/store";

describe("priceForModel", () => {

  test("date-suffixed id resolves via prefix", () => {
    expect(priceForModel("claude-haiku-4-5-20251001")).toEqual({
      input: 1,
      output: 5,
    });
  });

  test("context-variant suffix resolves via prefix", () => {
    expect(priceForModel("claude-opus-5[1m]")).toEqual({ input: 5, output: 25 });
  });

  test("a key matches only up to a boundary: end of string, `-` or `[`", () => {
    expect(priceForModel("claude-opus-5-5-20261101")).toEqual(PRICING["claude-opus-5-5"]!);
    // A dated Fable 5 id resolves to Fable 5 — and must keep doing so once a
    // `claude-fable-5-2` key exists.
    expect(priceForModel("claude-fable-5-20261101")).toEqual({ input: 10, output: 50 });
    // Stand in a sentinel `claude-fable-5-2` key, restoring whatever was there.
    const saved = PRICING["claude-fable-5-2"];
    PRICING["claude-fable-5-2"] = { input: 1, output: 1 };
    try {
      expect(priceForModel("claude-fable-5-20261101")).toEqual({ input: 10, output: 50 });
      expect(priceForModel("claude-fable-5-2[1m]")).toEqual({ input: 1, output: 1 });
    } finally {
      if (saved) PRICING["claude-fable-5-2"] = saved;
      else delete PRICING["claude-fable-5-2"];
    }
  });

  test("Fable 5.2 / Mythos 5.2 have their own keys at Fable 5's quota-equivalent rates", () => {
    for (const id of ["claude-fable-5-2", "claude-mythos-5-2"]) {
      expect(PRICING[id]).toBeDefined();
      expect(priceForModel(id)).toBe(PRICING[id]!);
      expect(priceForModel(`${id}[1m]`)).toBe(PRICING[id]!);
      expect(priceForModel(id)).toEqual({ input: 10, output: 50 });
    }
    // Dated base ids still resolve to the base key, not to the 5.2 key.
    expect(priceForModel("claude-fable-5-20261101")).toBe(PRICING["claude-fable-5"]!);
    expect(priceForModel("claude-mythos-5-20261101")).toBe(PRICING["claude-mythos-5"]!);
  });
});

describe("a version the table does not list is unknown, not the older model's price", () => {
  for (const id of [
    "claude-opus-5-7",
    "claude-opus-5-50", // starts with the `claude-opus-5-5` key, but `0` is no boundary
    "claude-opus-5-7[1m]",
    "claude-opus-5-7-20270101",
    "claude-opus-5-7-20270101[1m]",
    "claude-opus-5-7-fast",
    "claude-opus-5-6-1",
    "claude-fable-5-3",
    "claude-sonnet-5-7",
    "claude-haiku-5-5-1",
    "gpt-6-astra-2", // the rule is not specific to Claude
    // Any non-digit ends a version, not only `-` and `[`.
    "claude-opus-5-7@20261220", // Google Cloud's id form
    "claude-opus-5-6@20261220", // unknown although `claude-opus-5-6` is listed
    "claude-opus-5-7:free",
    "claude-opus-5-7_1",
    "claude-opus-5-7a",
    "claude-opus-5-10@20261220",
  ]) {
    test(id, () => expect(priceForModel(id)).toBeNull());
  }

  test("a shorter key does not take over when the longest match is refused", () => {
    expect(priceForModel("qwen3-8:27b-mlx-bf16-2")).toBeNull();
  });

  test("its tokens land in the unknown bucket at $0, not under the older model", () => {
    const store = new SqliteStore(":memory:");
    store.upsert({
      dedupKey: "m1:r1",
      messageId: "m1",
      requestId: "r1",
      agentId: null,
      timestamp: "2026-12-01T10:00:00.000Z",
      model: "claude-opus-5-7",
      host: "mini",
      project: "/p/a",
      sessionId: "s1",
      sourceFile: "/p/a/s1.jsonl",
      input: 100,
      output: 20,
      cacheRead: 3,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    });
    expect([...store.unknownModelTokens()]).toEqual([["claude-opus-5-7", 123]]);
    expect(store.modelSplit()).toMatchObject([
      { model: "claude-opus-5-7", totalTokens: 123, costUSD: 0, priced: false },
    ]);
    store.close();
  });
});

describe("every id shape and family in use keeps its price", () => {
  // id -> [input, output, cache read] per 1M tokens.
  const cases: Record<string, [number, number, number]> = {
    "claude-fable-5": [10, 50, 1],
    "claude-fable-5-20261101": [10, 50, 1],
    "claude-fable-5-1": [10, 50, 0.25],
    "claude-fable-5-1-20260901": [10, 50, 0.25],
    "claude-fable-5-1[1m]": [10, 50, 0.25],
    "claude-fable-5-2": [10, 50, 1],
    "claude-mythos-5": [10, 50, 1],
    "claude-haiku-4-5": [1, 5, 0.1],
    "claude-haiku-4-5-20251001": [1, 5, 0.1],
    "claude-haiku-5-5": [0.1, 0.5, 0.01],
    "claude-opus-4-5": [5, 25, 0.5],
    "claude-opus-4-5-20251101": [5, 25, 0.5],
    "claude-opus-4-6": [5, 25, 0.5],
    "claude-opus-4-7": [5, 25, 0.5],
    "claude-opus-4-8": [5, 25, 0.5],
    "claude-opus-4-8-fast": [5, 25, 0.5],
    "claude-opus-5": [5, 25, 0.5],
    "claude-opus-5[1m]": [5, 25, 0.5],
    "claude-opus-5-20261220": [5, 25, 0.5],
    "claude-opus-5-2026-12-20": [5, 25, 0.5],
    "claude-opus-5-fast": [5, 25, 0.5],
    "claude-opus-5-latest": [5, 25, 0.5],
    "claude-opus-5-preview": [5, 25, 0.5],
    "claude-opus-5-100": [5, 25, 0.5], // three digits are not read as a version
    "claude-opus-5-5": [4, 20, 0.2],
    "claude-sonnet-4-20250514": [3, 15, 0.3],
    "claude-sonnet-4-5-20250929": [3, 15, 0.3],
    "claude-sonnet-4-6": [3, 15, 0.3],
    "claude-sonnet-5": [2, 10, 0.2],
    "claude-sonnet-5-5": [2, 10, 0.1],
    "gpt-6-astra": [12.5, 50, 1],
    "gpt-6-astra-2026-09-08": [12.5, 50, 1],
    "gpt-5-1-codex": [1.75, 14, 0.175],
    "gpt-5-2-codex": [1.75, 14, 0.175],
    "gemini-3-pro-preview": [5, 30, 0.5],
    "antigravity-gemini-3-flash": [0.75, 3.75, 0.075],
    "glm-4-7-free": [0, 0, 0],
    "qwen3-6:35b-a3b-mlx-bf16": [0, 0, 0],
    "qwen3-8:27b-mlx": [0, 0, 0],
    "qwen3-8:27b-mlx-bf16": [0, 0, 0],
  };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  for (const [id, [input, output, cacheRead]] of Object.entries(cases)) {
    test(id, () => {
      expect(priceForModel(id)).not.toBeNull();
      const m = 1_000_000;
      expect(costForTokens(id, { ...zero, input: m })).toBeCloseTo(input, 10);
      expect(costForTokens(id, { ...zero, output: m })).toBeCloseTo(output, 10);
      expect(costForTokens(id, { ...zero, cacheRead: m })).toBeCloseTo(cacheRead, 10);
    });
  }

  test("fable 5.1 has a key of its own", () => {
    expect(PRICING["claude-fable-5-1"]).toBeDefined();
  });
});

describe("costForTokens", () => {
  const empty = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  };

  test("base input/output at listed rate", () => {
    const c = costForTokens("claude-opus-4-8", {
      ...empty,
      input: 1_000_000,
      output: 1_000_000,
    });
    expect(c).toBeCloseTo(30, 10); // $5 + $25
  });

  test("5m cache writes cost 1.25x base input, 1h cost 2x", () => {
    const c5 = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheWrite5m: 1_000_000,
    });
    const c1h = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheWrite1h: 1_000_000,
    });
    expect(c5).toBeCloseTo(6.25, 10); // 5 * 1.25
    expect(c1h).toBeCloseTo(10, 10); // 5 * 2
    expect(c1h).toBeGreaterThan(c5);
  });

  test("cache reads cost 0.1x base input", () => {
    const c = costForTokens("claude-opus-4-8", {
      ...empty,
      cacheRead: 1_000_000,
    });
    expect(c).toBeCloseTo(0.5, 10); // 5 * 0.1
  });

  test("opus 5.5 uses its own $4 / $20 rate and a $0.20 cache read (0.05x, not 0.1x)", () => {
    // opencode's model catalog; the dash spelling must not fall through to the
    // `claude-opus-5` prefix ($5 / $25, 0.1x cache read).
    expect(priceForModel("claude-opus-5-5")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(priceForModel("claude-opus-5-5[1m]")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    const m = 1_000_000;
    expect(costForTokens("claude-opus-5-5", { ...empty, input: m, output: m })).toBeCloseTo(24, 10);
    expect(costForTokens("claude-opus-5-5", { ...empty, cacheRead: m })).toBeCloseTo(0.2, 10);
    expect(costForTokens("claude-opus-5-5", { ...empty, cacheWrite5m: m })).toBeCloseTo(5, 10);
    // The override is per model: opus 5 keeps the 0.1x multiplier.
    expect(costForTokens("claude-opus-5", { ...empty, cacheRead: m })).toBeCloseTo(0.5, 10);
  });

  test("sonnet 5.5 is $2 / $10 with a $0.10 cache read (0.05x, not 0.1x)", () => {
    const m = 1_000_000;
    for (const model of ["claude-sonnet-5-5", "claude-sonnet-5-5[1m]"]) {
      expect(priceForModel(model)).toEqual({ input: 2, output: 10, cacheRead: 0.1 });
      expect(costForTokens(model, { ...empty, input: m, output: m })).toBeCloseTo(12, 10);
      expect(costForTokens(model, { ...empty, cacheRead: m })).toBeCloseTo(0.1, 10);
    }
  });

  // Every column of Anthropic's pricing page (checked 2026-12-24).
  for (const [base, input, write5m, write1h, read, output] of [
    ["claude-opus-5-6", 4, 5, 8, 0.2, 20],
    ["claude-sonnet-5-6", 2, 2.5, 4, 0.1, 10],
  ] as const) {
    for (const model of [base, `${base}[1m]`, `${base}-20261220[1m]`, `${base}-fast`]) {
      test(`${model} is priced as ${base}, not as the 5.0 model`, () => {
        const m = 1_000_000;
        expect(costForTokens(model, { ...empty, input: m })).toBeCloseTo(input, 10);
        expect(costForTokens(model, { ...empty, cacheWrite5m: m })).toBeCloseTo(write5m, 10);
        expect(costForTokens(model, { ...empty, cacheWrite1h: m })).toBeCloseTo(write1h, 10);
        expect(costForTokens(model, { ...empty, cacheRead: m })).toBeCloseTo(read, 10);
        expect(costForTokens(model, { ...empty, output: m })).toBeCloseTo(output, 10);
      });
    }
  }

  test("gpt-6-astra bills uncached input at the $12.50 cache-write rate", () => {
    // A real opencode message (2026-09-08): opencode's `cost` is 0.3810925,
    // $0.0000075 under ours, the same gap on every gpt-6-astra message.
    const c = costForTokens("gpt-6-astra", { ...empty, input: 30172, output: 79 });
    expect(c).toBeCloseTo(0.3811, 10); // 30172 * 12.5 + 79 * 50, per 1M
    expect(Math.abs(c - 0.3810925)).toBeLessThan(0.00001);
    // Cached input stays at $1, not 0.1x of the $12.50 input rate.
    expect(costForTokens("gpt-6-astra", { ...empty, cacheRead: 1_000_000 })).toBeCloseTo(1, 10);
  });

  test("unknown model costs $0 (bucketed elsewhere)", () => {
    expect(
      costForTokens("claude-zeta-9", { ...empty, input: 1_000_000 }),
    ).toBe(0);
  });

  test("sonnet 5 is $2 / $10 with the default 0.1x cache read", () => {
    const m = 1_000_000;
    for (const model of ["claude-sonnet-5", "claude-sonnet-5[1m]"]) {
      expect(priceForModel(model)).toEqual({ input: 2, output: 10 });
      expect(costForTokens(model, { ...empty, input: m, output: m })).toBeCloseTo(12, 10);
      expect(costForTokens(model, { ...empty, cacheRead: m })).toBeCloseTo(0.2, 10);
    }
    // Older sonnets keep $3 / $15.
    expect(priceForModel("claude-sonnet-4-6")).toEqual({ input: 3, output: 15 });
  });
});
