import { describe, expect, it } from "bun:test"
import { getCacheReadPrice, splitCost, calcCacheHitRate } from "@model-usage/helpers/cost"

// ─── getCacheReadPrice ─────────────────────────────────────────────────────────

describe("getCacheReadPrice", () => {
  it("returns the cache.read price when provider has cache pricing", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "claude-sonnet-4": {
            cost: {
              input: 3,
              output: 15,
              cache: { read: 0.3, write: 3 },
            },
          },
        },
      },
    ]
    expect(getCacheReadPrice("claude-sonnet-4", providers)).toBe(0.3)
  })

  it("returns 0 when provider has no cache.read pricing", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "gpt-4o": {
            cost: {
              input: 2.5,
              output: 10,
              // no cache field
            },
          },
        },
      },
    ]
    expect(getCacheReadPrice("gpt-4o", providers)).toBe(0)
  })

  it("returns 0 when provider has cache but no read price", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "gpt-4o": {
            cost: {
              input: 2.5,
              output: 10,
              cache: { write: 2.5 }, // no read
            },
          },
        },
      },
    ]
    expect(getCacheReadPrice("gpt-4o", providers)).toBe(0)
  })

  it("returns 0 when model is not found in provider", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "claude-sonnet-4": {
            cost: {
              input: 3,
              output: 15,
              cache: { read: 0.3, write: 3 },
            },
          },
        },
      },
    ]
    expect(getCacheReadPrice("nonexistent-model", providers)).toBe(0)
  })

  it("returns 0 when model has no cost config", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "free-model": {
            // no cost field
          },
        },
      },
    ]
    expect(getCacheReadPrice("free-model", providers)).toBe(0)
  })

  it("returns 0 for empty providers array", () => {
    expect(getCacheReadPrice("any-model", [])).toBe(0)
  })

  it("picks the first provider's price when multiple match", () => {
    const providers = [
      {
        id: "provider-a",
        name: "Provider A",
        models: {
          "shared-model": {
            cost: {
              input: 3,
              output: 15,
              cache: { read: 0.3, write: 3 },
            },
          },
        },
      },
      {
        id: "provider-b",
        name: "Provider B",
        models: {
          "shared-model": {
            cost: {
              input: 2.5,
              output: 10,
              cache: { read: 0.25, write: 2.5 },
            },
          },
        },
      },
    ]
    // Should return price from provider-a (first match)
    expect(getCacheReadPrice("shared-model", providers)).toBe(0.3)
  })

  it("handles cache.read of 0 explicitly", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: {
          "zero-cache-model": {
            cost: {
              input: 1,
              output: 4,
              cache: { read: 0, write: 1 },
            },
          },
        },
      },
    ]
    expect(getCacheReadPrice("zero-cache-model", providers)).toBe(0)
  })

  it("handles null models gracefully", () => {
    const providers = [
      {
        id: "test-provider",
        name: "Test Provider",
        models: null,
      },
    ] as any
    expect(getCacheReadPrice("any-model", providers)).toBe(0)
  })

  it("skips providers with no models property", () => {
    const providers = [
      {
        id: "broken-provider",
        name: "Broken",
        // no models key
      },
    ] as any
    expect(getCacheReadPrice("any-model", providers)).toBe(0)
  })
})

// ─── splitCost (regression: cache-read pricing integration) ────────────────────

describe("splitCost with cache.read pricing", () => {
  it("uses cacheReadPrice in input weight when provider has cache.read cost", () => {
    // deltaInput=100, deltaCacheRead=900, deltaOutput=500, deltaCost=$0.15
    // inputPrice=$3/M, cacheReadPrice=$0.30/M, outputPrice=$15/M
    // inputWeight   = (100 * 3 + 900 * 0.30) / 1_000_000 = (300+270)/1e6 = 570/1e6
    // outputWeight  = (500 * 15) / 1_000_000 = 7500/1e6
    // totalWeight   = 8070/1e6
    // inputCost     = 0.15 * 570/8070 ≈ 0.010594...
    // outputCost    = 0.15 * 7500/8070 ≈ 0.139405...
    const result = splitCost(100, 900, 500, 0.15, "claude-sonnet-4", [
      {
        id: "anthropic",
        name: "Anthropic",
        models: {
          "claude-sonnet-4": {
            cost: { input: 3, output: 15, cache: { read: 0.30, write: 3 } },
          },
        },
      },
    ])
    expect(result.inputCost).toBeCloseTo(0.01059, 4)
    expect(result.outputCost).toBeCloseTo(0.13941, 4)
    expect(result.inputCost + result.outputCost).toBeCloseTo(0.15, 6)
  })

  it("flows through the price-weighted split when only a cache.read price is set", () => {
    // A cache-read-only tier (input=0, output=0, cache.read=$100/M) is still
    // pricing: it must NOT be treated as unpriced and skipped.
    // deltaInput=100, deltaCacheRead=100, deltaOutput=100, deltaCost=$9
    // inputWeight  = (100*0 + 100*100)/1e6 = 0.01
    // outputWeight = (100*0)/1e6 = 0
    // totalWeight  = 0.01 → all cost lands on input, none on output
    const result = splitCost(100, 100, 100, 9, "cache-only-model", [
      {
        id: "test",
        name: "Test",
        models: {
          "cache-only-model": {
            cost: { input: 0, output: 0, cache: { read: 100 } },
          },
        },
      },
    ])
    expect(result.inputCost).toBeCloseTo(9, 10)
    expect(result.outputCost).toBeCloseTo(0, 10)
  })

  it("still falls back to a token-proportional split when a tier is truly unpriced", () => {
    // input=0, output=0, no cache.read → genuinely unpriced.
    // total tokens = 100+0+100 = 200 → 0.5 each of $10.
    const result = splitCost(100, 0, 100, 10, "free-model", [
      {
        id: "test",
        name: "Test",
        models: {
          "free-model": {
            cost: { input: 0, output: 0 },
          },
        },
      },
    ])
    expect(result.inputCost).toBeCloseTo(5, 10)
    expect(result.outputCost).toBeCloseTo(5, 10)
  })

  it("ignores cacheReadPrice when cache.read is 0", () => {
    // deltaInput=500, deltaCacheRead=0, deltaOutput=500, deltaCost=$0.50
    // cacheReadPrice=0, inputPrice=$10/M, outputPrice=$30/M
    // inputWeight   = (500 * 10 + 0 * 0) / 1_000_000 = 5000/1e6
    // outputWeight  = (500 * 30) / 1_000_000 = 15000/1e6
    // totalWeight   = 20000/1e6
    // inputCost     = 0.50 * 5000/20000 = 0.125
    // outputCost    = 0.50 * 15000/20000 = 0.375
    const result = splitCost(500, 0, 500, 0.50, "expensive-model", [
      {
        id: "test",
        name: "Test",
        models: {
          "expensive-model": {
            cost: { input: 10, output: 30 },
          },
        },
      },
    ])
    expect(result.inputCost).toBeCloseTo(0.125, 4)
    expect(result.outputCost).toBeCloseTo(0.375, 4)
  })
})

// ─── splitCost edge cases ───────────────────────────────────────────────────────

describe("splitCost edge cases", () => {
  it("returns zero costs when all deltas are zero", () => {
    const result = splitCost(0, 0, 0, 0, "model", [])
    expect(result.inputCost).toBe(0)
    expect(result.outputCost).toBe(0)
  })

  it("handles zero deltaCost with non-zero tokens", () => {
    // streaming message where cost hasn't been assigned yet
    const result = splitCost(1000, 5000, 500, 0, "model", [
      { id: "p", name: "p", models: { "model": { cost: { input: 3, output: 15, cache: { read: 0.3 } } } } }
    ])
    expect(result.inputCost).toBe(0)
    expect(result.outputCost).toBe(0)
  })

  it("falls back to token-proportional when no pricing", () => {
    // deltaInput=100, deltaCacheRead=900, deltaOutput=500, deltaCost=$0.15
    // total tokens = 1500, input share = 1000/1500, output share = 500/1500
    const result = splitCost(100, 900, 500, 0.15, "unknown-model", [
      { id: "p", name: "p", models: {} }
    ])
    expect(result.inputCost).toBeCloseTo(0.10, 6) // 0.15 * 1000/1500
    expect(result.outputCost).toBeCloseTo(0.05, 6) // 0.15 * 500/1500
    expect(result.inputCost + result.outputCost).toBeCloseTo(0.15, 6)
  })

  it("handles model not found in any provider", () => {
    const result = splitCost(100, 0, 500, 0.25, "nonexistent", [
      { id: "p", name: "p", models: { "other": { cost: { input: 3, output: 15 } } } }
    ])
    // Falls back to token proportional: 100/600 vs 500/600
    expect(result.inputCost).toBeCloseTo(0.04167, 4)
    expect(result.outputCost).toBeCloseTo(0.20833, 4)
  })

  it("handles empty providers array with token proportional fallback", () => {
    const result = splitCost(100, 0, 500, 0.30, "model", [])
    expect(result.inputCost).toBeCloseTo(0.05, 6)  // 0.30 * 100/600
    expect(result.outputCost).toBeCloseTo(0.25, 6) // 0.30 * 500/600
  })
})

// ─── calcCacheHitRate ──────────────────────────────────────────────────────────

describe("calcCacheHitRate", () => {
  it("returns null when both inputs are 0", () => {
    expect(calcCacheHitRate(0, 0)).toBeNull()
  })

  it("returns 0 when cacheRead is 0 and nonCachedInput is positive", () => {
    expect(calcCacheHitRate(0, 100)).toBe(0)
    expect(calcCacheHitRate(0, 1)).toBe(0)
  })

  it("returns 100 when nonCachedInput is 0 and cacheRead is positive", () => {
    expect(calcCacheHitRate(100, 0)).toBe(100)
    expect(calcCacheHitRate(1, 0)).toBe(100)
  })

  it("returns 50 when cacheRead equals nonCachedInput", () => {
    expect(calcCacheHitRate(50, 50)).toBe(50)
    expect(calcCacheHitRate(1000, 1000)).toBe(50)
  })

  it("rounds to nearest integer", () => {
    // 1 / 3 ≈ 33.333% → 33
    expect(calcCacheHitRate(1, 2)).toBe(33)
    // 2 / 3 ≈ 66.666% → 67
    expect(calcCacheHitRate(2, 1)).toBe(67)
  })

  it("handles rounding behavior at a boundary that rounds to .5", () => {
    // 1 / 200 * 100 = 0.5% → rounds to 1%
    expect(calcCacheHitRate(1, 199)).toBe(1)
    // 3 / 200 * 100 = 1.5% → rounds to 2%
    expect(calcCacheHitRate(3, 197)).toBe(2)
    // 1 / 202 * 100 ≈ 0.495% → rounds to 0%
    expect(calcCacheHitRate(1, 201)).toBe(0)
  })
})
