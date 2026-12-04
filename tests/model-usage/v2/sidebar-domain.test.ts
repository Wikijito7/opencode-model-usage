import { describe, it, expect } from "bun:test"
import {
  EMPTY_SIDEBAR_TOTALS,
  toPricing,
  buildPricingLookup,
  splitAssistantCost,
  computeSidebarTotals,
  computeV2SidebarTotals,
  sumSidebarTotals,
  sidebarTotalsFromFamily,
  getUsageThemeColor,
  getProjectionThemeColor,
  type PricingEntry,
  type PricingLookup,
  type SidebarTotals,
  type UsageStatusColors,
  type V2TelemetryMessage,
} from "@model-usage/v2/sidebar-domain"
import {
  getProjectionColor,
  getUsageColor,
} from "@model-usage/helpers/format"
import type { LegacyMessage } from "@model-usage/v2/message-adapter"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"

// ─── toPricing ───────────────────────────────────────────────────────────────

describe("toPricing", () => {
  it("returns an empty array for undefined or empty model lists", () => {
    expect(toPricing(undefined)).toEqual([])
    expect(toPricing([])).toEqual([])
  })

  it("maps the first cost tier into a pricing entry keyed by provider+model", () => {
    const pricing = toPricing([
      {
        providerID: "anthropic",
        modelID: "claude",
        cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
      },
    ])
    expect(pricing).toEqual([
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    ])
  })

  it("falls back to the id field when modelID is absent", () => {
    const pricing = toPricing([{ id: "m2", cost: [{ input: 1, output: 2 }] }])
    expect(pricing).toEqual([{ providerID: undefined, modelID: "m2", input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }])
  })

  it("prefers modelID over id when both are present", () => {
    const pricing = toPricing([{ modelID: "preferred", id: "fallback", cost: [{ input: 1, output: 1 }] }])
    expect(pricing[0].modelID).toBe("preferred")
  })

  it("skips models without an id and models without a cost tier", () => {
    const pricing = toPricing([
      { providerID: "p" },
      { providerID: "p", cost: [] },
      { providerID: "p", modelID: "ok", cost: [{ input: 1, output: 1 }] },
    ])
    expect(pricing).toHaveLength(1)
    expect(pricing[0].modelID).toBe("ok")
  })

  it("uses only the first tier and defaults missing tier fields to 0", () => {
    const pricing = toPricing([
      {
        modelID: "multi",
        cost: [
          { input: 1, output: 2, cache: { read: 0.1 } },
          { input: 9, output: 9, cache: { read: 9 } },
        ],
      },
      { modelID: "bare", cost: [{} as { input: number; output: number }] },
    ])
    expect(pricing[0]).toEqual({ providerID: undefined, modelID: "multi", input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 })
    expect(pricing[1]).toEqual({ providerID: undefined, modelID: "bare", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  })
})

// ─── splitAssistantCost ───────────────────────────────────────────────────────

describe("splitAssistantCost", () => {
  const emptyPricing: PricingEntry[] = []

  it("splits cost token-proportionally when no pricing is available", () => {
    const split = splitAssistantCost(100, 0, 100, 10, "m", emptyPricing)
    expect(split.inputCost).toBeCloseTo(5, 10)
    expect(split.outputCost).toBeCloseTo(5, 10)
  })

  it("counts cache-read tokens as part of the input share when unpriced", () => {
    const split = splitAssistantCost(50, 50, 100, 10, "m", emptyPricing)
    expect(split.inputCost).toBeCloseTo(5, 10)
    expect(split.outputCost).toBeCloseTo(5, 10)
  })

  it("returns zeros when unpriced and there are no tokens at all", () => {
    expect(splitAssistantCost(0, 0, 0, 10, "m", emptyPricing)).toEqual({ inputCost: 0, outputCost: 0 })
  })

  it("falls back to proportional split when the model id has no pricing entry", () => {
    const pricing: PricingEntry[] = [{ modelID: "other", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }]
    const split = splitAssistantCost(100, 0, 100, 10, "m", pricing)
    expect(split.inputCost).toBeCloseTo(5, 10)
    expect(split.outputCost).toBeCloseTo(5, 10)
  })

  it("flows through the price-weighted split for a cache-read-only tier", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 0, output: 0, cacheRead: 100, cacheWrite: 0 }]
    const split = splitAssistantCost(100, 100, 100, 9, "m", pricing)
    // A cache-read-only tier is still pricing (previous behaviour wrongly
    // treated it as unpriced). inputWeight = 100*100/1e6 = 0.01,
    // outputWeight = 0 → all cost on input, none on output.
    expect(split.inputCost).toBeCloseTo(9, 10)
    expect(split.outputCost).toBeCloseTo(0, 10)
  })

  it("falls back to proportional only when the tier is truly unpriced", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]
    const split = splitAssistantCost(100, 100, 100, 9, "m", pricing)
    // proportional over input+cacheRead+output = 300 → 2/3 * 9 = 6, 1/3 * 9 = 3
    expect(split.inputCost).toBeCloseTo(6, 10)
    expect(split.outputCost).toBeCloseTo(3, 10)
  })

  it("splits price-weighted when the model is priced", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }]
    const split = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "m", pricing)
    // inputWeight = (500000*3 + 1000000*0.3)/1e6 = 1.8
    // outputWeight = (200000*15)/1e6 = 3.0 ; total = 4.8
    expect(split.inputCost).toBeCloseTo(3.75, 10)
    expect(split.outputCost).toBeCloseTo(6.25, 10)
  })

  it("puts the whole cost on input when only input is priced and has weight", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 0, cacheRead: 0, cacheWrite: 0 }]
    const split = splitAssistantCost(1_000_000, 0, 0, 6, "m", pricing)
    expect(split.inputCost).toBeCloseTo(6, 10)
    expect(split.outputCost).toBeCloseTo(0, 10)
  })

  it("returns zeros when priced but total weight is zero", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }]
    expect(splitAssistantCost(0, 0, 0, 10, "m", pricing)).toEqual({ inputCost: 0, outputCost: 0 })
  })

  it("returns zeros when the model id is undefined and there are no tokens", () => {
    expect(splitAssistantCost(0, 0, 0, 0, undefined, emptyPricing)).toEqual({ inputCost: 0, outputCost: 0 })
  })

  // ─── provider + model identity ─────────────────────────────────────────────

  // Two providers expose the same model id at different prices. The exact
  // provider+model entry must win; a model-only lookup would silently use the
  // first entry for both.
  const sharedModelPricing: PricingEntry[] = [
    { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 },
  ]

  it("picks the exact provider+model pricing entry", () => {
    const anthropic = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing, "anthropic")
    expect(anthropic.inputCost).toBeCloseTo(3.75, 10)
    expect(anthropic.outputCost).toBeCloseTo(6.25, 10)

    const openrouter = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing, "openrouter")
    // inputWeight = (500000*2 + 1000000*0.2)/1e6 = 1.2 ; outputWeight = 4.0
    expect(openrouter.inputCost).toBeCloseTo((10 * 1.2) / 5.2, 10)
    expect(openrouter.outputCost).toBeCloseTo((10 * 4.0) / 5.2, 10)
  })

  it("distinguishes the same model id across providers", () => {
    const anthropic = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing, "anthropic")
    const openrouter = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing, "openrouter")
    expect(anthropic.inputCost).not.toBeCloseTo(openrouter.inputCost, 6)
    expect(anthropic.outputCost).not.toBeCloseTo(openrouter.outputCost, 6)
  })

  it("falls back to the first model-id match when the provider is unknown", () => {
    const split = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing, "nope")
    expect(split.inputCost).toBeCloseTo(3.75, 10)
    expect(split.outputCost).toBeCloseTo(6.25, 10)
  })

  it("uses model-id-only matching when no provider is supplied", () => {
    const split = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "claude", sharedModelPricing)
    expect(split.inputCost).toBeCloseTo(3.75, 10)
    expect(split.outputCost).toBeCloseTo(6.25, 10)
  })

  it("falls back to a provider-less entry when the provider has no exact match", () => {
    const pricing: PricingEntry[] = [
      { modelID: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      { providerID: "p", modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    ]
    const split = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "m", pricing, "other")
    // no provider+model match → first model-id entry (input 1/output 1, cache 0)
    // inputWeight = 500000/1e6 = 0.5 ; outputWeight = 200000/1e6 = 0.2
    expect(split.inputCost).toBeCloseTo((10 * 0.5) / 0.7, 10)
    expect(split.outputCost).toBeCloseTo((10 * 0.2) / 0.7, 10)
  })
})

// ─── computeSidebarTotals ─────────────────────────────────────────────────────

/** Minimal legacy assistant message builder for sidebar aggregation. */
function assistant(
  tokens: { input?: number; output?: number; cache?: { read?: number; write?: number }; reasoning?: number },
  cost = 0,
  modelID = "m",
  providerID?: string,
): LegacyMessage {
  return {
    info: { role: "assistant", modelID, providerID, tokens, cost } as LegacyMessage["info"],
    parts: [],
  }
}

describe("computeSidebarTotals", () => {
  it("returns all zeros for an empty message list", () => {
    expect(computeSidebarTotals([], [])).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("ignores non-assistant messages", () => {
    const messages: LegacyMessage[] = [{ info: { role: "user" }, parts: [] }]
    expect(computeSidebarTotals(messages, [])).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("ignores assistant messages without tokens", () => {
    const messages: LegacyMessage[] = [{ info: { role: "assistant" }, parts: [] }]
    expect(computeSidebarTotals(messages, [])).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("computes peak input as max(input + cache.read) across calls", () => {
    const messages = [
      assistant({ input: 100, output: 50, cache: { read: 900, write: 0 } }),
      assistant({ input: 200, output: 80, cache: { read: 300, write: 0 } }),
      assistant({ input: 0, output: 5, cache: { read: 0, write: 0 } }),
    ]
    const totals = computeSidebarTotals(messages, [])
    expect(totals.peakInputTokens).toBe(1000)
    expect(totals.outputTokens).toBe(135)
    expect(totals.cacheRead).toBe(1200)
    expect(totals.nonCachedInput).toBe(300)
  })

  it("defaults missing token sub-fields to zero", () => {
    const totals = computeSidebarTotals([assistant({})], [])
    expect(totals.peakInputTokens).toBe(0)
    expect(totals.outputTokens).toBe(0)
    expect(totals.cacheRead).toBe(0)
    expect(totals.cacheWrite).toBe(0)
    expect(totals.reasoningTokens).toBe(0)
    expect(totals.nonCachedInput).toBe(0)
  })

  it("sums cache write and reasoning tokens across assistant calls", () => {
    const messages = [
      assistant({ input: 100, output: 50, cache: { read: 900, write: 40 }, reasoning: 20 }),
      assistant({ input: 200, output: 80, cache: { read: 300, write: 10 }, reasoning: 30 }),
    ]
    const totals = computeSidebarTotals(messages, [])
    expect(totals.cacheWrite).toBe(50)
    expect(totals.reasoningTokens).toBe(50)
    // peak input stays input + cache.read, never output/reasoning.
    expect(totals.peakInputTokens).toBe(1000)
  })

  it("includes the cache-write tier in the price-weighted cost split", () => {
    const pricing: PricingEntry[] = [
      { modelID: "m", input: 0, output: 0, cacheRead: 0, cacheWrite: 100 },
    ]
    const totals = computeSidebarTotals(
      [assistant({ input: 0, output: 0, cache: { read: 0, write: 1000 } }, 10)],
      pricing,
    )
    // Cache-write is priced as input, so the whole cost lands on inputCost.
    expect(totals.inputCost).toBeCloseTo(10, 10)
    expect(totals.outputCost).toBe(0)
  })

  it("distributes cost proportionally when no pricing is supplied", () => {
    const messages = [
      assistant({ input: 100, output: 50, cache: { read: 900, write: 0 } }, 10),
      assistant({ input: 200, output: 80, cache: { read: 300, write: 0 } }, 4),
    ]
    const totals = computeSidebarTotals(messages, [])
    expect(totals.inputCost).toBeCloseTo(10 * 1000 / 1050 + 4 * 500 / 580, 10)
    expect(totals.outputCost).toBeCloseTo(10 * 50 / 1050 + 4 * 80 / 580, 10)
  })

  it("does not contribute cost for assistant calls with zero cost", () => {
    const totals = computeSidebarTotals([assistant({ input: 100, output: 50 }, 0)], [])
    expect(totals.inputCost).toBe(0)
    expect(totals.outputCost).toBe(0)
    expect(totals.outputTokens).toBe(50)
  })

  it("uses supplied pricing for a price-weighted split per model", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }]
    const totals = computeSidebarTotals(
      [assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10)],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("uses provider-specific pricing for the same model id", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    ]
    const tokens = { input: 500_000, output: 200_000, cache: { read: 1_000_000 } }
    const totals = computeSidebarTotals(
      [assistant(tokens, 10, "claude", "anthropic"), assistant(tokens, 10, "claude", "openrouter")],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75 + (10 * 1.2) / 5.2, 10)
    expect(totals.outputCost).toBeCloseTo(6.25 + (10 * 4.0) / 5.2, 10)
  })

  it("falls back to model-only pricing for a message without a provider", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    ]
    const totals = computeSidebarTotals(
      [assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10, "claude")],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("does not mutate the input messages or pricing", () => {
    const messages = [assistant({ input: 10, output: 5, cache: { read: 5, write: 0 } }, 1)]
    const pricing: PricingEntry[] = [{ modelID: "m", input: 1, output: 1, cacheRead: 1, cacheWrite: 0 }]
    const messagesBefore = JSON.parse(JSON.stringify(messages))
    const pricingBefore = JSON.parse(JSON.stringify(pricing))
    computeSidebarTotals(messages, pricing)
    expect(JSON.parse(JSON.stringify(messages))).toEqual(messagesBefore)
    expect(JSON.parse(JSON.stringify(pricing))).toEqual(pricingBefore)
  })
})

// ─── sumSidebarTotals ─────────────────────────────────────────────────────────

describe("sumSidebarTotals", () => {
  it("returns a zeroed copy for an empty list", () => {
    const summed = sumSidebarTotals([])
    expect(summed).toEqual(EMPTY_SIDEBAR_TOTALS)
    expect(summed).not.toBe(EMPTY_SIDEBAR_TOTALS)
  })

  it("sums every field across the given totals", () => {
    const a: SidebarTotals = {
      peakInputTokens: 1,
      outputTokens: 2,
      cacheRead: 3,
      cacheWrite: 7,
      reasoningTokens: 8,
      nonCachedInput: 4,
      inputCost: 5,
      outputCost: 6,
    }
    const b: SidebarTotals = {
      peakInputTokens: 10,
      outputTokens: 20,
      cacheRead: 30,
      cacheWrite: 70,
      reasoningTokens: 80,
      nonCachedInput: 40,
      inputCost: 50,
      outputCost: 60,
    }
    expect(sumSidebarTotals([a, b])).toEqual({
      peakInputTokens: 11,
      outputTokens: 22,
      cacheRead: 33,
      cacheWrite: 77,
      reasoningTokens: 88,
      nonCachedInput: 44,
      inputCost: 55,
      outputCost: 66,
    })
  })

  it("does not mutate the input list or its entries", () => {
    const a: SidebarTotals = {
      peakInputTokens: 1,
      outputTokens: 2,
      cacheRead: 3,
      nonCachedInput: 4,
      inputCost: 5,
      outputCost: 6,
    }
    const snapshot = { ...a }
    sumSidebarTotals([a])
    expect(a).toEqual(snapshot)
  })

  it("handles a single entry as an identity", () => {
    const only: SidebarTotals = {
      peakInputTokens: 7,
      outputTokens: 8,
      cacheRead: 9,
      cacheWrite: 13,
      reasoningTokens: 14,
      nonCachedInput: 10,
      inputCost: 11,
      outputCost: 12,
    }
    expect(sumSidebarTotals([only])).toEqual(only)
  })
})


// ─── sidebarTotalsFromFamily ────────────────────────────────────────────────

describe("sidebarTotalsFromFamily", () => {
  function totals(overrides: Partial<FamilyTotals> = {}): FamilyTotals {
    return {
      sessionID: "root",
      sessionCount: 1,
      cost: 6,
      tokensInput: 700,
      tokensOutput: 350,
      tokensReasoning: 31,
      tokensCacheRead: 70,
      tokensCacheWrite: 35,
      tokens: 1155,
      ...overrides,
    }
  }

  function row(overrides: Partial<FamilyModelUsage> = {}): FamilyModelUsage {
    return {
      providerID: "anthropic",
      modelID: "claude",
      cost: 6,
      tokensInput: 700,
      tokensOutput: 350,
      tokensCacheRead: 70,
      tokensCacheWrite: 35,
      tokensReasoning: 31,
      tokens: 1155,
      messages: 3,
      ...overrides,
    }
  }

  it("maps family token counts directly onto the sidebar fields", () => {
    const result = sidebarTotalsFromFamily(totals(), [row()], buildPricingLookup([]))

    expect(result.nonCachedInput).toBe(700)
    expect(result.outputTokens).toBe(350)
    expect(result.cacheRead).toBe(70)
    expect(result.cacheWrite).toBe(35)
    expect(result.reasoningTokens).toBe(31)
    // Peak input is the aggregate context: billed input + cache read.
    expect(result.peakInputTokens).toBe(770)
  })

  it("keeps billed input separate from the cached-read aggregate", () => {
    // Real-world family: ~2M billed input against ~189M cached context reads.
    // Folding cache read into the billed field produced the 191M ↑ line.
    const result = sidebarTotalsFromFamily(
      totals({
        cost: 18,
        tokensInput: 2_000_000,
        tokensOutput: 345_678,
        tokensCacheRead: 189_000_000,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
      }),
      [row({
        cost: 18,
        tokensInput: 2_000_000,
        tokensOutput: 345_678,
        tokensCacheRead: 189_000_000,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
      })],
      buildPricingLookup([]),
    )

    expect(result.nonCachedInput).toBe(2_000_000)
    expect(result.cacheRead).toBe(189_000_000)
    // The aggregate is still available for non-rendered consumers, but it must
    // never be confused with billed input.
    expect(result.peakInputTokens).toBe(191_000_000)
    expect(result.nonCachedInput).not.toBe(result.peakInputTokens)
    expect(result.inputCost + result.outputCost).toBeCloseTo(18, 10)
  })

  it("splits cost into input/output shards using the pricing catalog", () => {
    const lookup = buildPricingLookup([
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    ])
    const result = sidebarTotalsFromFamily(totals(), [row()], lookup)

    // input weight = (700*3 + 70*0.3 + 35*3.75) / 1e6
    // output weight = (350*15) / 1e6
    const inputWeight = (700 * 3 + 70 * 0.3 + 35 * 3.75) / 1_000_000
    const outputWeight = (350 * 15) / 1_000_000
    const totalWeight = inputWeight + outputWeight
    expect(result.inputCost).toBeCloseTo((6 * inputWeight) / totalWeight, 10)
    expect(result.outputCost).toBeCloseTo((6 * outputWeight) / totalWeight, 10)
    expect(result.inputCost + result.outputCost).toBeCloseTo(6, 10)
  })

  it("scales the split so the shards always reconcile with the family cost", () => {
    // The breakdown row reports a different cost than the authoritative total.
    const lookup = buildPricingLookup([
      { providerID: "anthropic", modelID: "claude", input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    ])
    const result = sidebarTotalsFromFamily(totals({ cost: 10 }), [row({ cost: 5 })], lookup)

    expect(result.inputCost + result.outputCost).toBeCloseTo(10, 10)
  })

  it("falls back to a token-proportional split when the breakdown has no cost", () => {
    const result = sidebarTotalsFromFamily(totals({ cost: 8 }), [row({ cost: 0 })], buildPricingLookup([]))

    // billed input (input + read + write) vs output
    const billedInput = 700 + 70 + 35
    const expectedInput = (8 * billedInput) / (billedInput + 350)
    expect(result.inputCost).toBeCloseTo(expectedInput, 10)
    expect(result.outputCost).toBeCloseTo(8 - expectedInput, 10)
  })

  it("returns zero shards when the family has no cost", () => {
    const result = sidebarTotalsFromFamily(totals({ cost: 0 }), [row({ cost: 0 })], buildPricingLookup([]))
    expect(result.inputCost).toBe(0)
    expect(result.outputCost).toBe(0)
  })

  it("uses the model-only pricing lookup when providerID is null", () => {
    const lookup = buildPricingLookup([
      { modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    ])
    const result = sidebarTotalsFromFamily(totals(), [row({ providerID: null })], lookup)
    expect(result.inputCost).toBeGreaterThan(0)
    expect(result.outputCost).toBeGreaterThan(0)
  })
})

// ─── quota status theme colors ───────────────────────────────────────────────

describe("getUsageThemeColor", () => {
  const colors: UsageStatusColors = {
    success: "SENTINEL_SUCCESS",
    warning: "SENTINEL_WARNING",
    red: "SENTINEL_RED",
  }

  it("locks the strict >75 / >90 v2 boundaries", () => {
    expect(getUsageThemeColor(75, colors)).toBe("SENTINEL_SUCCESS")
    expect(getUsageThemeColor(75.1, colors)).toBe("SENTINEL_WARNING")
    expect(getUsageThemeColor(90, colors)).toBe("SENTINEL_WARNING")
    expect(getUsageThemeColor(90.1, colors)).toBe("SENTINEL_RED")
    expect(getUsageThemeColor(100, colors)).toBe("SENTINEL_RED")
    expect(getUsageThemeColor(100.1, colors)).toBe("SENTINEL_RED")
  })

  it("returns the original RGBA token object for every status band", () => {
    const success = { r: 0.1, g: 0.8, b: 0.2, a: 1 }
    const warning = { r: 0.9, g: 0.7, b: 0.1 }
    const red = { r: 0.9, g: 0.1, b: 0.1, a: 1 }
    const rgbaColors = { success, warning, red }

    expect(getUsageThemeColor(0, rgbaColors)).toBe(success)
    expect(getUsageThemeColor(80, rgbaColors)).toBe(warning)
    expect(getUsageThemeColor(95, rgbaColors)).toBe(red)
  })
})

describe("getProjectionThemeColor", () => {
  const colors = { success: "SENTINEL_SUCCESS", red: "SENTINEL_RED" }

  it("uses success at/below 100 and red above 100", () => {
    expect(getProjectionThemeColor(0, colors)).toBe("SENTINEL_SUCCESS")
    expect(getProjectionThemeColor(100, colors)).toBe("SENTINEL_SUCCESS")
    expect(getProjectionThemeColor(100.1, colors)).toBe("SENTINEL_RED")
    expect(getProjectionThemeColor(150, colors)).toBe("SENTINEL_RED")
  })

  it("returns the original RGBA token objects without coercion", () => {
    const success = { r: 0.1, g: 0.8, b: 0.2, a: 1 }
    const red = { r: 0.9, g: 0.1, b: 0.1 }
    const rgbaColors = { success, red }

    expect(getProjectionThemeColor(99.9, rgbaColors)).toBe(success)
    expect(getProjectionThemeColor(101, rgbaColors)).toBe(red)
  })
})


describe("v2 quota color aliases", () => {
  it("re-export the v1 helpers as the same functions", () => {
    expect(getUsageThemeColor).toBe(getUsageColor)
    expect(getProjectionThemeColor).toBe(getProjectionColor)
  })

  it("preserve the shared boundary behavior through the v2 aliases", () => {
    const colors = {
      success: "S",
      warning: "W",
      red: "R",
    }
    expect(getUsageThemeColor(75, colors)).toBe("S")
    expect(getUsageThemeColor(75.1, colors)).toBe("W")
    expect(getUsageThemeColor(90, colors)).toBe("W")
    expect(getUsageThemeColor(90.1, colors)).toBe("R")
    expect(getProjectionThemeColor(100, colors)).toBe("S")
    expect(getProjectionThemeColor(100.1, colors)).toBe("R")
  })
})

// ─── toPricing: untiered base-price preference ──────────────────────────────

describe("toPricing base-price preference", () => {
  it("picks the untiered base price even when a context tier is listed first", () => {
    const pricing = toPricing([
      {
        providerID: "anthropic",
        modelID: "claude",
        cost: [
          { tier: { type: "context", size: 200_000 }, input: 9, output: 90, cache: { read: 9 } },
          { input: 3, output: 15, cache: { read: 0.3 } },
        ],
      },
    ])
    expect(pricing).toEqual([
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    ])
  })

  it("picks the untiered entry wherever it appears in the tier list", () => {
    const pricing = toPricing([
      {
        modelID: "m",
        cost: [
          { tier: { type: "context", size: 100 }, input: 1, output: 10 },
          { tier: { type: "context", size: 200 }, input: 2, output: 20 },
          { input: 5, output: 50, cache: { read: 0.5 } },
        ],
      },
    ])
    expect(pricing[0]).toMatchObject({ input: 5, output: 50, cacheRead: 0.5, cacheWrite: 0 })
  })

  it("falls back to the first tier when every entry is tiered", () => {
    const pricing = toPricing([
      {
        modelID: "m",
        cost: [
          { tier: { type: "context", size: 100 }, input: 1, output: 10 },
          { tier: { type: "context", size: 200 }, input: 2, output: 20 },
        ],
      },
    ])
    expect(pricing).toEqual([{ providerID: undefined, modelID: "m", input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }])
  })

  it("defaults a tiered entry's missing cache read to zero", () => {
    const pricing = toPricing([
      { modelID: "m", cost: [{ tier: { type: "context", size: 100 }, input: 1, output: 2 }] },
    ])
    expect(pricing[0].cacheRead).toBe(0)
  })
})

// ─── buildPricingLookup ─────────────────────────────────────────────────────

describe("buildPricingLookup", () => {
  const pricing: PricingEntry[] = [
    { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    { providerID: "anthropic", modelID: "claude", input: 99, output: 99, cacheRead: 9, cacheWrite: 0 },
    { modelID: "solo", input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  ]

  it("keys exact entries by provider + model id and keeps the first for a duplicate", () => {
    const lookup = buildPricingLookup(pricing)
    expect(lookup.exact.size).toBe(2)
    const exact = lookup.exact.get("anthropic\u0000claude")
    expect(exact).toBe(pricing[0])
    expect(exact?.input).toBe(3)
  })

  it("keeps the first provider-agnostic entry per model id", () => {
    const lookup = buildPricingLookup(pricing)
    expect(lookup.byModel.get("claude")).toBe(pricing[0])
    expect(lookup.byModel.get("solo")).toBe(pricing[3])
  })

  it("does not put a providerless entry in the exact index", () => {
    const lookup = buildPricingLookup(pricing)
    expect(lookup.exact.has("undefined\u0000solo")).toBe(false)
    expect([...lookup.exact.values()].some((e) => e.modelID === "solo")).toBe(false)
  })

  it("returns empty maps for an empty pricing list", () => {
    const lookup = buildPricingLookup([])
    expect(lookup.exact.size).toBe(0)
    expect(lookup.byModel.size).toBe(0)
  })
})

// ─── computeV2SidebarTotals ─────────────────────────────────────────────────
//
// The v2 hot path aggregates raw projected messages directly. It must never
// touch `content` / `files` / `text` / `parts` — that is the whole point of the
// separate adapter-free loop.

function v2Assistant(
  tokens: { input?: number; output?: number; cache?: { read?: number; write?: number }; reasoning?: number },
  cost = 0,
  model?: { id?: string; providerID?: string },
): V2TelemetryMessage {
  return { type: "assistant", tokens, cost, model }
}

describe("computeV2SidebarTotals", () => {
  it("returns all zeros for an empty list", () => {
    expect(computeV2SidebarTotals([], [])).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("reads only token/cost telemetry and never traverses content or attachments", () => {
    const message: Record<string, unknown> = {
      type: "assistant",
      tokens: { input: 100, output: 20, cache: { read: 50, write: 5 } },
      cost: 1,
      model: { id: "m", providerID: "p" },
    }
    for (const forbidden of ["content", "files", "text", "parts", "reasoning"]) {
      Object.defineProperty(message, forbidden, {
        enumerable: true,
        get() {
          throw new Error(`computeV2SidebarTotals traversed ${forbidden}`)
        },
      })
    }

    const totals = computeV2SidebarTotals([message], [])
    expect(totals.peakInputTokens).toBe(150)
    expect(totals.outputTokens).toBe(20)
    expect(totals.cacheRead).toBe(50)
    expect(totals.cacheWrite).toBe(5)
    expect(totals.reasoningTokens).toBe(0)
    expect(totals.nonCachedInput).toBe(100)
    expect(totals.inputCost + totals.outputCost).toBeCloseTo(1, 10)
  })

  it("sums cache write and reasoning tokens from v2 telemetry", () => {
    const totals = computeV2SidebarTotals(
      [
        v2Assistant({ input: 100, output: 20, cache: { read: 50, write: 5 }, reasoning: 15 }, 1, { id: "m", providerID: "p" }),
        v2Assistant({ input: 200, output: 40, cache: { read: 70, write: 10 }, reasoning: 25 }, 2, { id: "m", providerID: "p" }),
      ],
      [],
    )
    expect(totals.cacheWrite).toBe(15)
    expect(totals.reasoningTokens).toBe(40)
  })

  it("ignores non-assistant, malformed and tokenless entries", () => {
    const messages = [
      null,
      undefined,
      42,
      "assistant",
      [],
      { type: "user", tokens: { input: 999, output: 999 } },
      { type: "system", tokens: { input: 999, output: 999 } },
      { type: "synthetic", tokens: { input: 999, output: 999 } },
      { type: "skill", tokens: { input: 999, output: 999 } },
      { type: "compaction", tokens: { input: 999, output: 999 } },
      { type: "assistant" },
    ]
    expect(computeV2SidebarTotals(messages, [])).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("computes peak input as max(input + cache.read) across calls", () => {
    const totals = computeV2SidebarTotals(
      [
        v2Assistant({ input: 100, output: 50, cache: { read: 900 } }),
        v2Assistant({ input: 200, output: 80, cache: { read: 300 } }),
        v2Assistant({ input: 0, output: 5, cache: { read: 0 } }),
      ],
      [],
    )
    expect(totals.peakInputTokens).toBe(1000)
    expect(totals.outputTokens).toBe(135)
    expect(totals.cacheRead).toBe(1200)
    expect(totals.nonCachedInput).toBe(300)
  })

  it("does not fold cache reads into billed input", () => {
    const totals = computeV2SidebarTotals(
      [v2Assistant({ input: 2_000_000, output: 345_678, cache: { read: 189_000_000 } }, 18, { id: "m" })],
      [],
    )
    expect(totals.nonCachedInput).toBe(2_000_000)
    expect(totals.cacheRead).toBe(189_000_000)
    expect(totals.peakInputTokens).toBe(191_000_000)
    expect(totals.inputCost + totals.outputCost).toBeCloseTo(18, 10)
  })

  it("defaults missing token sub-fields to zero", () => {
    const totals = computeV2SidebarTotals([v2Assistant({})], [])
    expect(totals).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("splits cost price-weighted per assistant call using the v2 model ref", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }]
    const totals = computeV2SidebarTotals(
      [v2Assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10, { id: "m" })],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("distinguishes the same model id across providers", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    ]
    const tokens = { input: 500_000, output: 200_000, cache: { read: 1_000_000 } }
    const totals = computeV2SidebarTotals(
      [
        v2Assistant(tokens, 10, { id: "claude", providerID: "anthropic" }),
        v2Assistant(tokens, 10, { id: "claude", providerID: "openrouter" }),
      ],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75 + (10 * 1.2) / 5.2, 10)
    expect(totals.outputCost).toBeCloseTo(6.25 + (10 * 4.0) / 5.2, 10)
  })

  it("falls back to the model-only price when the provider is unknown", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    ]
    const totals = computeV2SidebarTotals(
      [v2Assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10, { id: "claude", providerID: "nope" })],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("splits token-proportionally when the message has no model id", () => {
    const totals = computeV2SidebarTotals(
      [v2Assistant({ input: 100, output: 100, cache: { read: 100 } }, 9)],
      [],
    )
    // total tokens = 300 → input+read = 200/300 * 9 = 6, output = 100/300 * 9 = 3
    expect(totals.inputCost).toBeCloseTo(6, 10)
    expect(totals.outputCost).toBeCloseTo(3, 10)
  })

  it("does not add cost for a zero-cost call but still counts its tokens", () => {
    const totals = computeV2SidebarTotals([v2Assistant({ input: 100, output: 50 }, 0, { id: "m" })], [])
    expect(totals.inputCost).toBe(0)
    expect(totals.outputCost).toBe(0)
    expect(totals.outputTokens).toBe(50)
  })

  it("accepts a prebuilt PricingLookup and a plain array interchangeably", () => {
    const pricing: PricingEntry[] = [
      { providerID: "p", modelID: "m", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    ]
    const messages = [v2Assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10, { id: "m", providerID: "p" })]
    const lookup: PricingLookup = buildPricingLookup(pricing)
    expect(computeV2SidebarTotals(messages, lookup)).toEqual(computeV2SidebarTotals(messages, pricing))
  })

  it("content-only changes do not move totals, token/cost changes do (fingerprint inputs)", () => {
    const base = { type: "assistant", tokens: { input: 10, output: 20, cache: { read: 30 } }, cost: 1, model: { id: "m" } }
    const withContentA = { ...base, content: [{ type: "text", text: "a".repeat(10_000) }] }
    const withContentB = { ...base, content: [{ type: "tool", state: { content: [{ type: "text", text: "b".repeat(50_000) }] } }] }

    expect(computeV2SidebarTotals([withContentA], [])).toEqual(computeV2SidebarTotals([withContentB], []))

    const moreTokens = { ...base, tokens: { input: 999, output: 20, cache: { read: 30 } } }
    expect(computeV2SidebarTotals([moreTokens], [])).not.toEqual(computeV2SidebarTotals([withContentA], []))
  })

  it("does not mutate the raw messages or the pricing list", () => {
    const messages = [v2Assistant({ input: 10, output: 5, cache: { read: 5 } }, 1, { id: "m" })]
    const pricing: PricingEntry[] = [{ modelID: "m", input: 1, output: 1, cacheRead: 1, cacheWrite: 0 }]
    const messagesBefore = JSON.parse(JSON.stringify(messages))
    const pricingBefore = JSON.parse(JSON.stringify(pricing))
    computeV2SidebarTotals(messages, pricing)
    expect(messages).toEqual(messagesBefore)
    expect(pricing).toEqual(pricingBefore)
  })
})
