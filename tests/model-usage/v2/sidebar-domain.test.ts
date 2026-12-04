import { describe, it, expect } from "bun:test"
import {
  EMPTY_SIDEBAR_TOTALS,
  toPricing,
  buildPricingLookup,
  splitAssistantCost,
  computeSidebarTotals,
  computeV2SidebarTotals,
  sumSidebarTotals,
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
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
    ])
  })

  it("falls back to the id field when modelID is absent", () => {
    const pricing = toPricing([{ id: "m2", cost: [{ input: 1, output: 2 }] }])
    expect(pricing).toEqual([{ providerID: undefined, modelID: "m2", input: 1, output: 2, cacheRead: 0 }])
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
    expect(pricing[0]).toEqual({ providerID: undefined, modelID: "multi", input: 1, output: 2, cacheRead: 0.1 })
    expect(pricing[1]).toEqual({ providerID: undefined, modelID: "bare", input: 0, output: 0, cacheRead: 0 })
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
    const pricing: PricingEntry[] = [{ modelID: "other", input: 1, output: 1, cacheRead: 0 }]
    const split = splitAssistantCost(100, 0, 100, 10, "m", pricing)
    expect(split.inputCost).toBeCloseTo(5, 10)
    expect(split.outputCost).toBeCloseTo(5, 10)
  })

  it("flows through the price-weighted split for a cache-read-only tier", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 0, output: 0, cacheRead: 100 }]
    const split = splitAssistantCost(100, 100, 100, 9, "m", pricing)
    // A cache-read-only tier is still pricing (previous behaviour wrongly
    // treated it as unpriced). inputWeight = 100*100/1e6 = 0.01,
    // outputWeight = 0 → all cost on input, none on output.
    expect(split.inputCost).toBeCloseTo(9, 10)
    expect(split.outputCost).toBeCloseTo(0, 10)
  })

  it("falls back to proportional only when the tier is truly unpriced", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 0, output: 0, cacheRead: 0 }]
    const split = splitAssistantCost(100, 100, 100, 9, "m", pricing)
    // proportional over input+cacheRead+output = 300 → 2/3 * 9 = 6, 1/3 * 9 = 3
    expect(split.inputCost).toBeCloseTo(6, 10)
    expect(split.outputCost).toBeCloseTo(3, 10)
  })

  it("splits price-weighted when the model is priced", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3 }]
    const split = splitAssistantCost(500_000, 1_000_000, 200_000, 10, "m", pricing)
    // inputWeight = (500000*3 + 1000000*0.3)/1e6 = 1.8
    // outputWeight = (200000*15)/1e6 = 3.0 ; total = 4.8
    expect(split.inputCost).toBeCloseTo(3.75, 10)
    expect(split.outputCost).toBeCloseTo(6.25, 10)
  })

  it("puts the whole cost on input when only input is priced and has weight", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 0, cacheRead: 0 }]
    const split = splitAssistantCost(1_000_000, 0, 0, 6, "m", pricing)
    expect(split.inputCost).toBeCloseTo(6, 10)
    expect(split.outputCost).toBeCloseTo(0, 10)
  })

  it("returns zeros when priced but total weight is zero", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3 }]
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
    { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
    { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2 },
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
      { modelID: "m", input: 1, output: 1, cacheRead: 0 },
      { providerID: "p", modelID: "m", input: 3, output: 15, cacheRead: 0.3 },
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
  tokens: { input?: number; output?: number; cache?: { read?: number; write?: number } },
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
    expect(totals.nonCachedInput).toBe(0)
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
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3 }]
    const totals = computeSidebarTotals(
      [assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10)],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("uses provider-specific pricing for the same model id", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2 },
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
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2 },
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
    const pricing: PricingEntry[] = [{ modelID: "m", input: 1, output: 1, cacheRead: 1 }]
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
      nonCachedInput: 4,
      inputCost: 5,
      outputCost: 6,
    }
    const b: SidebarTotals = {
      peakInputTokens: 10,
      outputTokens: 20,
      cacheRead: 30,
      nonCachedInput: 40,
      inputCost: 50,
      outputCost: 60,
    }
    expect(sumSidebarTotals([a, b])).toEqual({
      peakInputTokens: 11,
      outputTokens: 22,
      cacheRead: 33,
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
      nonCachedInput: 10,
      inputCost: 11,
      outputCost: 12,
    }
    expect(sumSidebarTotals([only])).toEqual(only)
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
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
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
    expect(pricing[0]).toMatchObject({ input: 5, output: 50, cacheRead: 0.5 })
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
    expect(pricing).toEqual([{ providerID: undefined, modelID: "m", input: 1, output: 10, cacheRead: 0 }])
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
    { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
    { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2 },
    { providerID: "anthropic", modelID: "claude", input: 99, output: 99, cacheRead: 9 },
    { modelID: "solo", input: 1, output: 2, cacheRead: 0 },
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
  tokens: { input?: number; output?: number; cache?: { read?: number; write?: number } },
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
    expect(totals.nonCachedInput).toBe(100)
    expect(totals.inputCost + totals.outputCost).toBeCloseTo(1, 10)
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

  it("defaults missing token sub-fields to zero", () => {
    const totals = computeV2SidebarTotals([v2Assistant({})], [])
    expect(totals).toEqual(EMPTY_SIDEBAR_TOTALS)
  })

  it("splits cost price-weighted per assistant call using the v2 model ref", () => {
    const pricing: PricingEntry[] = [{ modelID: "m", input: 3, output: 15, cacheRead: 0.3 }]
    const totals = computeV2SidebarTotals(
      [v2Assistant({ input: 500_000, output: 200_000, cache: { read: 1_000_000 } }, 10, { id: "m" })],
      pricing,
    )
    expect(totals.inputCost).toBeCloseTo(3.75, 10)
    expect(totals.outputCost).toBeCloseTo(6.25, 10)
  })

  it("distinguishes the same model id across providers", () => {
    const pricing: PricingEntry[] = [
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
      { providerID: "openrouter", modelID: "claude", input: 2, output: 20, cacheRead: 0.2 },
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
      { providerID: "anthropic", modelID: "claude", input: 3, output: 15, cacheRead: 0.3 },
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
      { providerID: "p", modelID: "m", input: 3, output: 15, cacheRead: 0.3 },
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
    const pricing: PricingEntry[] = [{ modelID: "m", input: 1, output: 1, cacheRead: 1 }]
    const messagesBefore = JSON.parse(JSON.stringify(messages))
    const pricingBefore = JSON.parse(JSON.stringify(pricing))
    computeV2SidebarTotals(messages, pricing)
    expect(messages).toEqual(messagesBefore)
    expect(pricing).toEqual(pricingBefore)
  })
})
