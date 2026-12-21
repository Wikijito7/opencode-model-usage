import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test"
import { type RawUsageRow, type DailyTotal } from "@model-usage/db"
import * as fs from "node:fs"
import { migrateV2Cache, CACHE_VERSION, MS_PER_DAY, scheduleDiskSave, flushDiskSave, updateMonthCache, findNullCountMonths, getCachedEarliestTs, setCachedEarliestTs, type CachePeriod } from "@model-usage/cache"
import {
  computeUsageDataFromRows,
  buildHierarchy,
  computeTrendSeries,
  resolveTrendsMode,
  resolveTrendAnchor,
  DEFAULT_TRENDS_MODE,
  usageDataBilledTokens,
  usageDataTotalTokens,
  periodBilledTokens,
  periodTotalTokens,
  findPreviousPeriodTotal,
  ACCOUNTING_VERSION,
  isAccountingStale,
  findAccountingStaleMonths,
} from "@model-usage/usage-domain"

// ─── Helpers ─────────────────────────────────────────────────────────────────────

function makeRow(overrides: Partial<RawUsageRow> = {}): RawUsageRow {
  return {
    time_created: Date.now(),
    model_id: "test-model",
    provider_id: "test-provider",
    cost: 0.01,
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    ...overrides,
  }
}

const REF_YEAR = 2026
const REF_MONTH = 6 // July (0-indexed)
const REF_MONTH_START = Date.UTC(REF_YEAR, REF_MONTH, 1)
const REF_MONTH_END = Date.UTC(REF_YEAR, REF_MONTH + 1, 1)
const REF_MID_MONTH = Date.UTC(REF_YEAR, REF_MONTH, 15, 12, 0, 0)

// ─── Disk-write isolation ────────────────────────────────────────────────────────
// Mock writeFileSync for the whole file so no test ever touches the real
// `.usage-cache.json`. Any pending debounced save is flushed on teardown while
// the mock is still active (flushing after restore would write to disk).

let writeSpy: ReturnType<typeof spyOn>

beforeEach(() => {
  writeSpy = spyOn(fs, "writeFileSync").mockImplementation(() => {})
  writeSpy.mockClear()
})

afterEach(() => {
  // Flush any pending debounced save while writeFileSync is still mocked.
  flushDiskSave()
  writeSpy.mockRestore()
})

// ─── Suite 1: migrateV2Cache ─────────────────────────────────────────────────────

describe("migrateV2Cache", () => {
  it("normalizes month-level models (providerId → providerID, modelId → modelID)", () => {
    const input = {
      months: {
        "123": {
          models: [
            { providerId: "openai", modelId: "gpt-4", totalCost: 0.1, totalInput: 100, totalOutput: 50 },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const model = result.months["123"].models![0]
    expect(model.providerID).toBe("openai")
    expect(model.modelID).toBe("gpt-4")
    expect((model as any).providerId).toBeUndefined()
    expect((model as any).modelId).toBeUndefined()
  })

  it("normalizes week-level models", () => {
    const input = {
      months: {
        "123": {
          weeks: [
            {
              models: [
                { providerId: "anthropic", modelId: "claude-3", totalCost: 0.2, totalInput: 200, totalOutput: 100 },
              ],
            },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const model = result.months["123"].weeks![0].models![0]
    expect(model.providerID).toBe("anthropic")
    expect(model.modelID).toBe("claude-3")
    expect((model as any).providerId).toBeUndefined()
  })

  it("normalizes day-level models", () => {
    const input = {
      months: {
        "123": {
          days: [
            {
              models: [
                { providerId: "google", modelId: "gemini", totalCost: 0.05, totalInput: 50, totalOutput: 25 },
              ],
            },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const model = result.months["123"].days![0].models![0]
    expect(model.providerID).toBe("google")
    expect(model.modelID).toBe("gemini")
    expect((model as any).providerId).toBeUndefined()
  })

  it("normalizes week-day nested models", () => {
    const input = {
      months: {
        "123": {
          weeks: [
            {
              days: [
                {
                  models: [
                    { providerId: "meta", modelId: "llama", totalCost: 0.03, totalInput: 30, totalOutput: 15 },
                  ],
                },
              ],
            },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const model = result.months["123"].weeks![0].days![0].models![0]
    expect(model.providerID).toBe("meta")
    expect(model.modelID).toBe("llama")
    expect((model as any).providerId).toBeUndefined()
  })

  it("does NOT mutate already-correct models", () => {
    const input = {
      months: {
        "123": {
          models: [
            { providerID: "openai", modelID: "gpt-4", totalCost: 0.1, totalInput: 100, totalOutput: 50 },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const model = result.months["123"].models![0]
    expect(model.providerID).toBe("openai")
    expect(model.modelID).toBe("gpt-4")
    expect(Object.keys(model)).toEqual([
      "providerID",
      "modelID",
      "totalCost",
      "totalInput",
      "totalOutput",
      "totalCacheRead",
      "totalCacheWrite",
      "totalReasoning",
    ])
  })

  it("handles missing models (null) without crashing", () => {
    const input = {
      months: {
        "123": { models: null },
        "456": { models: undefined },
        "789": {},
      },
    }
    expect(() => migrateV2Cache(input)).not.toThrow()
    const result = migrateV2Cache(input)
    expect(result.months["123"].models).toBeNull()
    expect(result.months["456"].models).toBeUndefined()
    expect(result.months["789"].models).toBeUndefined()
  })

  it("sets version to CACHE_VERSION", () => {
    const input = { months: {} }
    const result = migrateV2Cache(input)
    expect(result.version).toBe(CACHE_VERSION)
  })
})

// ─── Suite 2: buildHierarchy ──────────────────────────────────────────────────────

describe("buildHierarchy", () => {
  it("month models use providerID/modelID (not providerId/modelId)", () => {
    const rows: RawUsageRow[] = [
      makeRow({
        time_created: REF_MID_MONTH,
        provider_id: "openai",
        model_id: "gpt-4",
        cost: 0.05,
        input_tokens: 200,
        output_tokens: 100,
      }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)
    expect(result.models.length).toBeGreaterThan(0)
    expect(result.models[0].providerID).toBe("openai")
    expect(result.models[0].modelID).toBe("gpt-4")
    expect((result.models[0] as any).providerId).toBeUndefined()
    expect((result.models[0] as any).modelId).toBeUndefined()
  })

  it("week models use providerID/modelID", () => {
    const rows: RawUsageRow[] = [
      makeRow({
        time_created: REF_MID_MONTH,
        provider_id: "anthropic",
        model_id: "claude-3",
        cost: 0.1,
        input_tokens: 300,
        output_tokens: 150,
      }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)
    expect(result.weeks.length).toBeGreaterThan(0)
    const weekWithData = result.weeks.find(w => w.models !== null && w.models.length > 0)
    expect(weekWithData).toBeDefined()
    expect(weekWithData!.models![0].providerID).toBe("anthropic")
    expect(weekWithData!.models![0].modelID).toBe("claude-3")
  })

  it("day models use providerID/modelID", () => {
    const rows: RawUsageRow[] = [
      makeRow({
        time_created: REF_MID_MONTH,
        provider_id: "google",
        model_id: "gemini",
        cost: 0.02,
        input_tokens: 50,
        output_tokens: 25,
      }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)
    expect(result.days.length).toBeGreaterThan(0)
    const dayWithData = result.days.find(d => d.models !== null && d.models.length > 0)
    expect(dayWithData).toBeDefined()
    expect(dayWithData!.models![0].providerID).toBe("google")
    expect(dayWithData!.models![0].modelID).toBe("gemini")
  })

  it("no providerId/modelId old-format keys appear anywhere in model objects", () => {
    const rows: RawUsageRow[] = [
      makeRow({ time_created: REF_MONTH_START + MS_PER_DAY * 1, provider_id: "a", model_id: "m1" }),
      makeRow({ time_created: REF_MONTH_START + MS_PER_DAY * 2, provider_id: "b", model_id: "m2" }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)

    // Recursively collect all ModelUsage-like objects and check them
    function collectModels(obj: any): any[] {
      if (!obj || typeof obj !== "object") return []
      const found: any[] = []
      if (Array.isArray(obj)) {
        for (const item of obj) found.push(...collectModels(item))
      } else {
        if ("providerID" in obj && "modelID" in obj) {
          found.push(obj)
        }
        for (const val of Object.values(obj)) {
          if (val && typeof val === "object") found.push(...collectModels(val))
        }
      }
      return found
    }

    const allModels = collectModels(result)
    expect(allModels.length).toBeGreaterThan(0)

    for (const model of allModels) {
      expect(model.providerID).toBeDefined()
      expect(model.modelID).toBeDefined()
      expect((model as any).providerId).toBeUndefined()
      expect((model as any).modelId).toBeUndefined()
    }
  })

  it("empty rows produce valid structure with correct day count", () => {
    const result = buildHierarchy([], [], REF_MONTH_START, REF_MONTH_END)
    expect(result.startMs).toBe(REF_MONTH_START)
    expect(result.endMs).toBe(REF_MONTH_END)
    expect(result.inputTokens).toBe(0)
    expect(result.outputTokens).toBe(0)
    expect(result.totalCost).toBe(0)
    // July has 31 days
    expect(result.days.length).toBe(31)
    expect(result.weeks.length).toBeGreaterThanOrEqual(4)
    expect(result.weeks.length).toBeLessThanOrEqual(6)
    for (const day of result.days) {
      expect(day.models).toEqual([])
    }
  })
})

// ─── Suite 2b: buildHierarchy counts ────────────────────────────────────────────

describe("buildHierarchy counts", () => {
  it("computes per-day, per-week, and month-level message/session counts", () => {
    const D1 = REF_MONTH_START + 5 * MS_PER_DAY
    const D2 = REF_MONTH_START + 10 * MS_PER_DAY
    const D3 = REF_MONTH_START + 20 * MS_PER_DAY

    const rows: RawUsageRow[] = [
      makeRow({ time_created: D1 }),
      makeRow({ time_created: D1 }),
      makeRow({ time_created: D2 }),
    ]
    const rootSessionTimes = [D1, D1, D1, D3]

    const result = buildHierarchy(rows, rootSessionTimes, REF_MONTH_START, REF_MONTH_END)

    // Month level
    expect(result.messageCount).toBe(3)
    expect(result.sessionCount).toBe(4)

    const day = (ms: number) => result.days.find(d => d.startMs === ms)!

    // Day D1: 2 messages, 3 sessions
    expect(day(D1).messageCount).toBe(2)
    expect(day(D1).sessionCount).toBe(3)

    // Day D3: 0 messages, 1 session (root session on message-less day MUST be counted)
    expect(day(D3).messageCount).toBe(0)
    expect(day(D3).sessionCount).toBe(1)

    // Day D2: 1 message, 0 sessions
    expect(day(D2).messageCount).toBe(1)
    expect(day(D2).sessionCount).toBe(0)

    // A week containing D1 sums its days' counts correctly
    const d1Week = result.weeks.find(w => w.days.some(d => d.startMs === D1))!
    expect(d1Week).toBeDefined()
    expect(d1Week.messageCount).toBe(d1Week.days.reduce((s, d) => s + (d.messageCount ?? 0), 0))
    expect(d1Week.sessionCount).toBe(d1Week.days.reduce((s, d) => s + (d.sessionCount ?? 0), 0))
  })

  it("empty input yields zero message/session counts at month and day level", () => {
    const result = buildHierarchy([], [], REF_MONTH_START, REF_MONTH_END)

    expect(result.messageCount).toBe(0)
    expect(result.sessionCount).toBe(0)

    for (const day of result.days) {
      expect(day.messageCount).toBe(0)
      expect(day.sessionCount).toBe(0)
    }
  })
})

// ─── Suite 2c: accounting version stamp ──────────────────────────────────────
//
// `CACHE_VERSION` only describes the JSON shape. A month recomputed under the
// current token-accounting model must carry `ACCOUNTING_VERSION` on the month,
// its weeks and its days; otherwise the dialog cannot tell it apart from a
// migrated zero-filled month and will re-scan it forever.

describe("buildHierarchy accounting stamp", () => {
  it("stamps every month, week, and day produced from raw rows", () => {
    const rows: RawUsageRow[] = [
      makeRow({ time_created: REF_MID_MONTH, provider_id: "p", model_id: "m" }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)

    expect(result.accountingVersion).toBe(ACCOUNTING_VERSION)
    expect(result.weeks.length).toBeGreaterThan(0)
    expect(result.days.length).toBeGreaterThan(0)
    for (const week of result.weeks) {
      expect(week.accountingVersion).toBe(ACCOUNTING_VERSION)
    }
    for (const day of result.days) {
      expect(day.accountingVersion).toBe(ACCOUNTING_VERSION)
    }
  })

  it("stamps zero-filled days when the month has no rows", () => {
    const result = buildHierarchy([], [], REF_MONTH_START, REF_MONTH_END)

    expect(result.accountingVersion).toBe(ACCOUNTING_VERSION)
    // July has 31 generated days; all must be stamped, not only days with rows.
    expect(result.days).toHaveLength(31)
    for (const day of result.days) {
      expect(day.accountingVersion).toBe(ACCOUNTING_VERSION)
    }
    expect(result.weeks.every(w => w.accountingVersion === ACCOUNTING_VERSION)).toBe(true)
  })
})

// ─── Suite 2d: isAccountingStale / findAccountingStaleMonths ──────────────────
//
// The dialog uses these to enqueue a background rebuild of closed months.
// Missing stamps (migrated/serialized by an older plugin) and older versions
// must both be treated as stale; only the current version is trusted.

describe("isAccountingStale", () => {
  it("accepts a period stamped with the current accounting version", () => {
    expect(isAccountingStale({ accountingVersion: ACCOUNTING_VERSION })).toBe(false)
  })

  it("rejects a period with no stamp", () => {
    expect(isAccountingStale({})).toBe(true)
    expect(isAccountingStale({ accountingVersion: undefined })).toBe(true)
  })

  it("rejects an older or bumped accounting version", () => {
    expect(isAccountingStale({ accountingVersion: ACCOUNTING_VERSION - 1 })).toBe(true)
    expect(isAccountingStale({ accountingVersion: 0 })).toBe(true)
    expect(isAccountingStale({ accountingVersion: ACCOUNTING_VERSION + 1 })).toBe(true)
  })
})

describe("findAccountingStaleMonths", () => {
  function makeMonth(startMs: number, patch: Partial<CachePeriod> = {}): CachePeriod {
    return {
      startMs,
      endMs: Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth() + 1, 1),
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.01,
      messageCount: 10,
      sessionCount: 2,
      change: null,
      lastUpdated: 0,
      weeks: null,
      days: null,
      models: null,
      ...patch,
    }
  }

  it("returns only months aggregated by an older accounting model", () => {
    const current = makeMonth(Date.UTC(2026, 6, 1), { accountingVersion: ACCOUNTING_VERSION })
    const unstamped = makeMonth(Date.UTC(2026, 5, 1))
    const old = makeMonth(Date.UTC(2026, 4, 1), { accountingVersion: ACCOUNTING_VERSION - 1 })

    const result = findAccountingStaleMonths({ current, unstamped, old })

    expect(result).toEqual([unstamped, old])
  })

  it("returns nothing when every month carries the current stamp", () => {
    expect(
      findAccountingStaleMonths({
        a: makeMonth(Date.UTC(2026, 0, 1), { accountingVersion: ACCOUNTING_VERSION }),
        b: makeMonth(Date.UTC(2026, 1, 1), { accountingVersion: ACCOUNTING_VERSION }),
      }),
    ).toEqual([])
  })

  it("skips falsy entries instead of throwing", () => {
    const stale = makeMonth(Date.UTC(2026, 0, 1))
    const months = {
      stale,
      broken: undefined as unknown as CachePeriod,
    }
    expect(findAccountingStaleMonths(months)).toEqual([stale])
  })
})

// ─── Suite 3: Debounced save ──────────────────────────────────────────────────────

describe("Debounced save", () => {
  it("scheduleDiskSave debounces (only one setTimeout for two calls)", () => {
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(() => 42 as any)

    scheduleDiskSave()
    scheduleDiskSave()

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(writeSpy).toHaveBeenCalledTimes(0)

    setTimeoutSpy.mockRestore()
  })

  it("flushDiskSave writes immediately", () => {
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(() => 42 as any)

    scheduleDiskSave()
    flushDiskSave()

    expect(writeSpy).toHaveBeenCalledTimes(1)

    setTimeoutSpy.mockRestore()
  })

  it("flushDiskSave cancels pending timer", () => {
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(() => 42 as any)
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(() => {})

    scheduleDiskSave()
    flushDiskSave()

    expect(clearTimeoutSpy).toHaveBeenCalledWith(42)
    expect(writeSpy).toHaveBeenCalledTimes(1)

    setTimeoutSpy.mockRestore()
    clearTimeoutSpy.mockRestore()
  })
})

// ─── Suite 4: computeUsageDataFromRows ─────────────────────────────────────────

describe("computeUsageDataFromRows", () => {
  it("aggregates rows by provider/model", () => {
    const rows = [
      makeRow({ provider_id: "openai", model_id: "gpt-4", input_tokens: 100, output_tokens: 50, cost: 0.01 }),
      makeRow({ provider_id: "openai", model_id: "gpt-4", input_tokens: 200, output_tokens: 100, cost: 0.02 }),
      makeRow({ provider_id: "anthropic", model_id: "claude-3", input_tokens: 300, output_tokens: 150, cost: 0.03 }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(2)
    const openai = result.models.find(m => m.providerID === "openai" && m.modelID === "gpt-4")!
    expect(openai.totalInput).toBe(300)
    expect(openai.totalOutput).toBe(150)
    expect(openai.totalCost).toBeCloseTo(0.03)
    const anthropic = result.models.find(m => m.providerID === "anthropic" && m.modelID === "claude-3")!
    expect(anthropic.totalInput).toBe(300)
    expect(anthropic.totalOutput).toBe(150)
    expect(anthropic.totalCost).toBeCloseTo(0.03)
    expect(result.totalInput).toBe(600)
    expect(result.totalOutput).toBe(300)
    expect(result.totalCost).toBeCloseTo(0.06)
  })

  it("excludes rows without provider_id from models but keeps them in the totals", () => {
    const rows = [
      makeRow({ provider_id: null, model_id: "gpt-4", input_tokens: 100, output_tokens: 50 }),
      makeRow({ provider_id: "openai", model_id: "gpt-4", input_tokens: 200, output_tokens: 100 }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(1)
    expect(result.models[0].totalInput).toBe(200)
    expect(result.models[0].totalOutput).toBe(100)
    expect(result.totalInput).toBe(300)
    expect(result.totalOutput).toBe(150)
  })

  it("excludes rows without model_id from models but keeps them in the totals", () => {
    const rows = [
      makeRow({ model_id: null, provider_id: "openai", input_tokens: 100, output_tokens: 50 }),
      makeRow({ model_id: "gpt-4", provider_id: "openai", input_tokens: 200, output_tokens: 100 }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(1)
    expect(result.models[0].totalInput).toBe(200)
    expect(result.models[0].totalOutput).toBe(100)
    expect(result.totalInput).toBe(300)
    expect(result.totalOutput).toBe(150)
  })

  it("aggregates cache read/write and reasoning per model and in the totals", () => {
    const rows = [
      makeRow({
        provider_id: "openai", model_id: "gpt-4",
        input_tokens: 100, output_tokens: 50,
        cache_read_tokens: 30, cache_write_tokens: 10, reasoning_tokens: 20,
      }),
      makeRow({
        provider_id: "openai", model_id: "gpt-4",
        input_tokens: 200, output_tokens: 100,
        cache_read_tokens: 70, cache_write_tokens: 40, reasoning_tokens: 30,
      }),
    ]
    const result = computeUsageDataFromRows(rows)
    const gpt = result.models[0]
    expect(gpt.totalCacheRead).toBe(100)
    expect(gpt.totalCacheWrite).toBe(50)
    expect(gpt.totalReasoning).toBe(50)
    expect(result.totalCacheRead).toBe(100)
    expect(result.totalCacheWrite).toBe(50)
    expect(result.totalReasoning).toBe(50)
  })

  it("sorts the display list by the raw total including cache tokens", () => {
    const rows = [
      // No cache → raw total 150.
      makeRow({ provider_id: "a", model_id: "m1", input_tokens: 100, output_tokens: 50 }),
      // Cache-heavy → raw total 400, must rank first.
      makeRow({
        provider_id: "b", model_id: "m2",
        input_tokens: 10, output_tokens: 10,
        cache_read_tokens: 300, cache_write_tokens: 80,
      }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models.map((m) => m.modelID)).toEqual(["m2", "m1"])
  })

  it("sorts by total tokens descending", () => {
    const rows = [
      makeRow({ provider_id: "a", model_id: "m1", input_tokens: 100, output_tokens: 50 }),
      makeRow({ provider_id: "b", model_id: "m2", input_tokens: 300, output_tokens: 200 }),
      makeRow({ provider_id: "c", model_id: "m3", input_tokens: 50, output_tokens: 25 }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(3)
    const totals = result.models.map(m => m.totalInput + m.totalOutput)
    expect(totals[0]).toBe(500)
    expect(totals[1]).toBe(150)
    expect(totals[2]).toBe(75)
  })

  it("caps at 10 models", () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      makeRow({ provider_id: `p${i}`, model_id: `m${i}` })
    )
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(10)
  })

  it("handles empty input", () => {
    const result = computeUsageDataFromRows([])
    expect(result.models).toEqual([])
    expect(result.totalInput).toBe(0)
    expect(result.totalOutput).toBe(0)
    expect(result.totalCost).toBe(0)
  })

  it("handles negative values with Math.max(0, ...)", () => {
    const rows = [
      makeRow({ provider_id: "openai", model_id: "gpt-4", input_tokens: -50, output_tokens: -25, cost: -0.01 }),
    ]
    const result = computeUsageDataFromRows(rows)
    expect(result.models).toHaveLength(1)
    expect(result.models[0].totalInput).toBe(0)
    expect(result.models[0].totalOutput).toBe(0)
    expect(result.models[0].totalCost).toBe(0)
    expect(result.totalInput).toBe(0)
    expect(result.totalOutput).toBe(0)
    expect(result.totalCost).toBe(0)
  })
})

// ─── Suite 5: updateMonthCache ─────────────────────────────────────────────────

describe("updateMonthCache", () => {
  it("computes percent change vs previous month", () => {
    const msJan = Date.UTC(2010, 0, 1)
    const msFeb = Date.UTC(2010, 1, 1)
    const periodJan = {
      startMs: msJan,
      endMs: msFeb,
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.1,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: null,
      models: null,
    }
    const periodFeb = {
      startMs: msFeb,
      endMs: Date.UTC(2010, 2, 1),
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.15,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: null,
      models: null,
    }
    updateMonthCache(periodJan)
    updateMonthCache(periodFeb)
    expect(periodFeb.change).toBe(50) // (1500-1000)/1000*100 = 50
  })

  it("includes cache read/write tokens when comparing month totals", () => {
    const msJan = Date.UTC(2011, 0, 1)
    const msFeb = Date.UTC(2011, 1, 1)
    const periodJan = {
      startMs: msJan,
      endMs: msFeb,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.1,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: null,
      models: null,
    }
    const periodFeb = {
      startMs: msFeb,
      endMs: Date.UTC(2011, 2, 1),
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.1,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: null,
      models: null,
    }
    updateMonthCache(periodJan)
    updateMonthCache(periodFeb)
    // Jan raw total 250, Feb raw total 150 → -40%.
    expect(periodFeb.change).toBe(-40)
  })

  it("sets change to null when previous month not cached", () => {
    const period = {
      startMs: Date.UTC(2020, 5, 1),
      endMs: Date.UTC(2020, 6, 1),
      inputTokens: 500,
      outputTokens: 250,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.05,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: null,
      models: null,
    }
    updateMonthCache(period)
    expect(period.change).toBeNull()
  })

  it("computes week cross-month change", () => {
    const prevWeek = {
      startMs: Date.UTC(2030, 2, 25),
      endMs: Date.UTC(2030, 3, 1),
      inputTokens: 600,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.09,
      messageCount: 0,
      sessionCount: 0,
      change: 10 as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: [],
      models: [],
    }
    const prevPeriod = {
      startMs: Date.UTC(2030, 2, 1),
      endMs: Date.UTC(2030, 3, 1),
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.15,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: [prevWeek],
      days: [],
      models: [],
    }
    const currFirstWeek = {
      startMs: Date.UTC(2030, 3, 1),
      endMs: Date.UTC(2030, 3, 8),
      inputTokens: 900,
      outputTokens: 450,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.12,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: null,
      days: [],
      models: [],
    }
    const currPeriod = {
      startMs: Date.UTC(2030, 3, 1),
      endMs: Date.UTC(2030, 4, 1),
      inputTokens: 1500,
      outputTokens: 750,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.21,
      messageCount: 0,
      sessionCount: 0,
      change: null as number | null,
      lastUpdated: Date.now(),
      weeks: [currFirstWeek],
      days: [],
      models: [],
    }
    updateMonthCache(prevPeriod)
    updateMonthCache(currPeriod)
    expect(currFirstWeek.change).toBe(50) // (1350-900)/900*100 = 50
  })
})

// ─── Suite 6: migrateV2Cache edge cases ────────────────────────────────────────

describe("migrateV2Cache edge cases", () => {
  it("normalizes mixed field names (providerId and providerID)", () => {
    const input = {
      months: {
        "1": {
          models: [
            { providerId: "openai", modelID: "gpt-4", totalCost: 0.1, totalInput: 100, totalOutput: 50 },
            { providerID: "anthropic", modelId: "claude-3", totalCost: 0.2, totalInput: 200, totalOutput: 100 },
          ],
        },
      },
    }
    const result = migrateV2Cache(input)
    const models = result.months["1"].models!
    expect(models).toHaveLength(2)
    for (const m of models) {
      expect(m.providerID).toBeDefined()
      expect(m.modelID).toBeDefined()
      expect((m as any).providerId).toBeUndefined()
      expect((m as any).modelId).toBeUndefined()
    }
    expect(models[0].providerID).toBe("openai")
    expect(models[0].modelID).toBe("gpt-4")
    expect(models[1].providerID).toBe("anthropic")
    expect(models[1].modelID).toBe("claude-3")
  })

  it("handles empty months object", () => {
    const result = migrateV2Cache({ months: {} })
    expect(result.version).toBe(CACHE_VERSION)
    expect(result.months).toEqual({})
  })

  it("handles month with weeks but no days without crashing", () => {
    const input = {
      months: {
        "1": {
          weeks: [
            {
              models: [
                { providerId: "openai", modelId: "gpt-4", totalCost: 0.1, totalInput: 100, totalOutput: 50 },
              ],
            },
          ],
        },
      },
    }
    expect(() => migrateV2Cache(input)).not.toThrow()
    const result = migrateV2Cache(input)
    const model = result.months["1"].weeks![0].models![0]
    expect(model.providerID).toBe("openai")
    expect(model.modelID).toBe("gpt-4")
    expect((model as any).providerId).toBeUndefined()
  })
})

// ─── Suite 7: buildHierarchy edge cases ────────────────────────────────────────

describe("buildHierarchy edge cases", () => {
  it("rows at month boundaries are correctly bucketed into correct days", () => {
    const rows = [
      makeRow({ time_created: REF_MONTH_START }),
      makeRow({ time_created: REF_MONTH_END - 1 }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)
    expect(result.days).toHaveLength(31)
    const daysWithData = result.days.filter(d => d.inputTokens > 0)
    expect(daysWithData).toHaveLength(2)
    // First day of month
    expect(result.days[0].inputTokens).toBe(100)
    expect(result.days[0].outputTokens).toBe(50)
    // Last day of month
    expect(result.days[30].inputTokens).toBe(100)
    expect(result.days[30].outputTokens).toBe(50)
  })

  it("single row produces correct structure with rest days as zeros", () => {
    const rows = [makeRow({ time_created: REF_MID_MONTH })]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)
    expect(result.days).toHaveLength(31)

    const dayWithData = result.days.find(d => d.inputTokens > 0)!
    expect(dayWithData.inputTokens).toBe(100)
    expect(dayWithData.outputTokens).toBe(50)
    expect(dayWithData.models).toHaveLength(1)
    expect(dayWithData.models![0].providerID).toBe("test-provider")
    expect(dayWithData.models![0].modelID).toBe("test-model")
    expect(dayWithData.models![0].totalInput).toBe(100)
    expect(dayWithData.models![0].totalOutput).toBe(50)

    const emptyDays = result.days.filter(d => d.inputTokens === 0)
    expect(emptyDays).toHaveLength(30)
    for (const day of emptyDays) {
      expect(day.models).toEqual([])
    }
  })

  it("propagates cache read/write and reasoning through day, week, month and models", () => {
    const rows = [
      makeRow({
        time_created: REF_MID_MONTH,
        cache_read_tokens: 30,
        cache_write_tokens: 10,
        reasoning_tokens: 20,
      }),
    ]
    const result = buildHierarchy(rows, [], REF_MONTH_START, REF_MONTH_END)

    expect(result.cacheReadTokens).toBe(30)
    expect(result.cacheWriteTokens).toBe(10)
    expect(result.reasoningTokens).toBe(20)
    expect(result.models![0].totalCacheRead).toBe(30)
    expect(result.models![0].totalCacheWrite).toBe(10)
    expect(result.models![0].totalReasoning).toBe(20)

    const dayWithData = result.days!.find(d => d.cacheReadTokens > 0)!
    expect(dayWithData.cacheReadTokens).toBe(30)
    expect(dayWithData.cacheWriteTokens).toBe(10)
    expect(dayWithData.reasoningTokens).toBe(20)

    const weekWithData = result.weeks!.find(w => w.cacheReadTokens > 0)!
    expect(weekWithData.cacheReadTokens).toBe(30)
    expect(weekWithData.cacheWriteTokens).toBe(10)
    expect(weekWithData.reasoningTokens).toBe(20)
  })
})

// ─── Suite 8: computeTrendSeries ────────────────────────────────────────────────

  describe("computeTrendSeries", () => {
  // Fixed reference time: July 15 2026 12:00 UTC (mid-month, mid-week).
  const NOW = Date.UTC(2026, 6, 15, 12, 0, 0)

  // Monday (UTC) of the week containing `ms`.
  function getWeekMondayMs(ms: number): number {
    const d = new Date(ms)
    const day = d.getUTCDay() // 0 = Sunday … 6 = Saturday
    const diff = day === 0 ? 6 : day - 1
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diff))
    return monday.getTime()
  }

  // Build a single cached per-day CachePeriod fixture.
  function makeCachedDay(startMs: number, input = 0, output = 0): CachePeriod {
    return {
      startMs,
      endMs: startMs + MS_PER_DAY,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0,
      messageCount: 0,
      sessionCount: 0,
      change: null,
      lastUpdated: 0,
      weeks: null,
      days: null,
      models: null,
    }
  }

  // Build a month-level CachePeriod carrying per-day entries (or null days).
  function makeCachedMonth(startMs: number, days: CachePeriod[] | null): CachePeriod {
    const input = (days ?? []).reduce((s, d) => s + d.inputTokens, 0)
    const output = (days ?? []).reduce((s, d) => s + d.outputTokens, 0)
    return {
      startMs,
      endMs: Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth() + 1, 1),
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0,
      messageCount: 0,
      sessionCount: 0,
      change: null,
      lastUpdated: 0,
      weeks: null,
      days,
      models: null,
    }
  }

  it("uses the v2 token basis for both cached days and live trend rows", () => {
    const july = Date.UTC(2026, 6, 1)
    const day = Date.UTC(2026, 6, 15)
    const cached = makeCachedMonth(july, [{ ...makeCachedDay(day, 100, 50), cacheReadTokens: 300, cacheWriteTokens: 20, reasoningTokens: 10 }])
    const live = [{ day_start: day, input_tokens: 100, output_tokens: 50, cache_read_tokens: 300, cache_write_tokens: 20, reasoning_tokens: 10, cost: 0 }]
    const opts = { v2TokenBasis: true }

    expect(computeTrendSeries("day", NOW, (ms) => ms === july ? cached : undefined, () => [], opts).values[0]).toBe(180)
    expect(computeTrendSeries("day", NOW, () => undefined, (ms) => ms === july ? live : [], opts).values[0]).toBe(180)
  })

  it('gran "day" produces exactly 30 zero-filled entries', () => {
    const result = computeTrendSeries("day", NOW, () => undefined, () => [])
    expect(result.values).toHaveLength(30)
    expect(result.values).toEqual(new Array(30).fill(0))
    expect(result.peakWeekday).toBeNull()
    // Labels parallel values and are NEWEST first (index 0 = today).
    expect(result.labels).toHaveLength(result.values.length)
    const todayMs = Math.floor(NOW / MS_PER_DAY) * MS_PER_DAY
    expect(result.labels[0]).toBe(
      new Date(todayMs).toLocaleString("en-US", { month: "short", day: "numeric", weekday: "short", timeZone: "UTC" })
    )
  })

  it('gran "week" produces exactly 12 entries', () => {
    const result = computeTrendSeries("week", NOW, () => undefined, () => [])
    expect(result.values).toHaveLength(12)
    expect(result.labels).toHaveLength(result.values.length)
  })

  it('gran "month" produces exactly 12 entries', () => {
    const result = computeTrendSeries("month", NOW, () => undefined, () => [])
    expect(result.values).toHaveLength(12)
    // Labels parallel values and are NEWEST first (index 0 = current month).
    expect(result.labels).toHaveLength(result.values.length)
    expect(result.labels[0]).toBe(
      new Date(Date.UTC(2026, 6, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    )
    expect(result.labels[1]).toBe(
      new Date(Date.UTC(2026, 5, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    )
  })

  it("peakWeekday returns the weekday with the max aggregated token total (Wednesday)", () => {
    const startMs = NOW - 30 * MS_PER_DAY
    const days: CachePeriod[] = []
    for (let i = 0; i < 30; i++) {
      days.push(makeCachedDay(startMs + i * MS_PER_DAY, 100, 50)) // 150 tokens/day
    }
    // Boost every Wednesday by 400 input tokens so it dominates the aggregate.
    for (const d of days) {
      if (new Date(d.startMs).getUTCDay() === 3) {
        d.inputTokens += 400
      }
    }
    const juneStart = Date.UTC(2026, 5, 1)
    const julyStart = Date.UTC(2026, 6, 1)
    const cache = new Map<number, CachePeriod>([
      [juneStart, makeCachedMonth(juneStart, days.filter(d => new Date(d.startMs).getUTCMonth() === 5))],
      [julyStart, makeCachedMonth(julyStart, days.filter(d => new Date(d.startMs).getUTCMonth() === 6))],
    ])
    const result = computeTrendSeries("day", NOW, ms => cache.get(ms), () => [])
    expect(result.peakWeekday).toBe("Wednesday")
  })

  it("peakWeekday returns null when every day total is zero", () => {
    const result = computeTrendSeries("day", NOW, () => undefined, () => [
      { day_start: NOW - MS_PER_DAY, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost: 0 },
    ])
    expect(result.peakWeekday).toBeNull()
  })

  it("prefers cached days and does not call fetchDaily for cached months", () => {
    const day = makeCachedDay(NOW - MS_PER_DAY, 300, 200) // 500 tokens
    const juneStart = Date.UTC(2026, 5, 1)
    const julyStart = Date.UTC(2026, 6, 1)
    const cache = new Map<number, CachePeriod>([
      [juneStart, makeCachedMonth(juneStart, [])],
      [julyStart, makeCachedMonth(julyStart, [day])],
    ])
    let fetchCalls = 0
    const result = computeTrendSeries("day", NOW, ms => cache.get(ms), () => {
      fetchCalls++
      return []
    })
    expect(fetchCalls).toBe(0)
    const offset = Math.floor((NOW - day.startMs) / MS_PER_DAY)
    // NEWEST first: index 0 is the current day, so this day lands at `offset`.
    expect(result.values[offset]).toBe(500)
    expect(result.labels).toHaveLength(result.values.length)
  })

  it("falls back to fetchDaily when the cache is missing or has null days", () => {
    const juneStart = Date.UTC(2026, 5, 1)
    const julyStart = Date.UTC(2026, 6, 1)
    // June: no cache entry at all. July: cache entry with days === null.
    const cache = new Map<number, CachePeriod>([
      [julyStart, makeCachedMonth(julyStart, null)],
    ])
    const daily: DailyTotal[] = [
      { day_start: NOW - MS_PER_DAY, input_tokens: 300, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost: 0 },
    ]
    let fetchCalls = 0
    const result = computeTrendSeries("day", NOW, ms => cache.get(ms), (s, e) => {
      fetchCalls++
      // Mimic the real DB query: only return days within the requested month.
      return daily.filter(r => r.day_start >= s && r.day_start < e)
    })
    expect(fetchCalls).toBe(2) // June + July both fall back to fetch
    const offset = Math.floor((NOW - daily[0].day_start) / MS_PER_DAY)
    // NEWEST first: index 0 is the current day, so this day lands at `offset`.
    expect(result.values[offset]).toBe(500)
    expect(result.labels).toHaveLength(result.values.length)
  })

  it("aggregates input+output tokens into the correct weekly bucket (newest → oldest)", () => {
    // Current week is the week of Monday July 13 2026 → index 0 (current bucket).
    const julyDays: DailyTotal[] = [
      { day_start: Date.UTC(2026, 6, 13), input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost: 0 },  // 150
      { day_start: Date.UTC(2026, 6, 14), input_tokens: 200, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost: 0 }, // 300
      { day_start: Date.UTC(2026, 6, 15), input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, cost: 0 },    // 15
    ]
    const result = computeTrendSeries("week", NOW, () => undefined, (s, e) =>
      julyDays.filter(r => r.day_start >= s && r.day_start < e)
    )
    expect(result.values).toHaveLength(12)
    // All three days fall in the current (newest) week bucket → index 0.
    expect(result.values[0]).toBe(465)
    expect(result.values.slice(1).every(v => v === 0)).toBe(true)
    expect(result.labels).toHaveLength(result.values.length)
    expect(result.labels[0]).toBe(
      new Date(getWeekMondayMs(NOW)).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
    )
  })

  it("counts cache read/write tokens in cached day totals", () => {
    const day = {
      ...makeCachedDay(NOW - MS_PER_DAY, 100, 50),
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
    }
    const juneStart = Date.UTC(2026, 5, 1)
    const julyStart = Date.UTC(2026, 6, 1)
    const cache = new Map<number, CachePeriod>([
      [juneStart, makeCachedMonth(juneStart, [])],
      [julyStart, makeCachedMonth(julyStart, [day])],
    ])

    const result = computeTrendSeries("day", NOW, ms => cache.get(ms), () => [])
    const offset = Math.floor((NOW - day.startMs) / MS_PER_DAY)
    // input + output + cache read + cache write = 200, cache more than doubles it.
    expect(result.values[offset]).toBe(200)
  })

  it("counts cache read/write tokens from the fetchDaily fallback", () => {
    const julyStart = Date.UTC(2026, 6, 1)
    const cache = new Map<number, CachePeriod>([
      [julyStart, makeCachedMonth(julyStart, null)],
    ])
    const daily: DailyTotal[] = [
      {
        day_start: NOW - MS_PER_DAY,
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 30,
        cache_write_tokens: 20,
        reasoning_tokens: 10,
        cost: 0,
      },
    ]

    const result = computeTrendSeries("day", NOW, ms => cache.get(ms), (s, e) =>
      daily.filter(r => r.day_start >= s && r.day_start < e)
    )
    const offset = Math.floor((NOW - daily[0].day_start) / MS_PER_DAY)
    expect(result.values[offset]).toBe(200)
  })

  it("lock mode anchors the trailing window to the selected period instead of now", () => {
    const mayStart = Date.UTC(2026, 4, 1)
    const result = computeTrendSeries("month", NOW, () => undefined, () => [], {
      mode: "lock",
      periodStartMs: mayStart,
      periodEndMs: Date.UTC(2026, 5, 1),
    })
    expect(result.values).toHaveLength(12)
    // Anchor is the last instant of May, so the newest month bucket is May.
    expect(result.labels[0]).toBe(
      new Date(Date.UTC(2026, 4, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    )
  })

  it("lock mode clamps the anchor to now for the current (or a future) period", () => {
    const result = computeTrendSeries("month", NOW, () => undefined, () => [], {
      mode: "lock",
      periodStartMs: Date.UTC(2026, 6, 1),
      periodEndMs: Date.UTC(2026, 7, 1),
    })
    expect(result.labels[0]).toBe(
      new Date(Date.UTC(2026, 6, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    )
  })

  it("follow mode ignores the selected period bounds", () => {
    const result = computeTrendSeries("month", NOW, () => undefined, () => [], {
      mode: "follow",
      periodStartMs: Date.UTC(2020, 0, 1),
      periodEndMs: Date.UTC(2020, 1, 1),
    })
    expect(result.labels[0]).toBe(
      new Date(Date.UTC(2026, 6, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    )
  })
})

describe("trends follow/lock configuration", () => {
  it("resolveTrendsMode defaults to follow for missing/unknown values", () => {
    expect(DEFAULT_TRENDS_MODE).toBe("follow")
    expect(resolveTrendsMode()).toBe("follow")
    expect(resolveTrendsMode(null)).toBe("follow")
    expect(resolveTrendsMode("")).toBe("follow")
    expect(resolveTrendsMode("bogus")).toBe("follow")
    expect(resolveTrendsMode("FOLLOW")).toBe("follow")
  })

  it("resolveTrendsMode recognizes lock case-insensitively with surrounding spaces", () => {
    expect(resolveTrendsMode("lock")).toBe("lock")
    expect(resolveTrendsMode("LOCK")).toBe("lock")
    expect(resolveTrendsMode("  Lock  ")).toBe("lock")
  })

  it("resolveTrendAnchor follows now in follow mode", () => {
    const now = Date.UTC(2026, 6, 15)
    expect(resolveTrendAnchor("follow", now, Date.UTC(2026, 4, 1))).toBe(now)
  })

  it("resolveTrendAnchor pins to the period's last instant in lock mode", () => {
    const now = Date.UTC(2026, 6, 15)
    const end = Date.UTC(2026, 5, 1)
    expect(resolveTrendAnchor("lock", now, end)).toBe(end - 1)
  })

  it("resolveTrendAnchor clamps lock mode to now and to the period start", () => {
    const now = Date.UTC(2026, 6, 15)
    // Future period end → cannot anchor in the future.
    expect(resolveTrendAnchor("lock", now, Date.UTC(2027, 0, 1))).toBe(now)
    // Degenerate/zero-width period → lower clamp wins.
    const start = Date.UTC(2026, 5, 1)
    expect(resolveTrendAnchor("lock", now, start, start)).toBe(start)
  })

  it("usageDataTotalTokens adds cache on top of input + output", () => {
    expect(usageDataTotalTokens({
      totalInput: 100,
      totalOutput: 50,
      totalCacheRead: 30,
      totalCacheWrite: 20,
    })).toBe(200)
    expect(usageDataTotalTokens({
      totalInput: 100,
      totalOutput: 50,
      totalCacheRead: undefined as unknown as number,
      totalCacheWrite: undefined as unknown as number,
    })).toBe(150)
  })

  it("periodTotalTokens adds cache on top of input + output", () => {
    expect(periodTotalTokens({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
    })).toBe(200)
  })
})

// ─── Suite 8b: billed vs raw token accounting ────────────────────────────────
//
// The usage dialog's primary "Total" is billed (input + output). Cache reads
// bill at a different rate and dwarf billed input on real data, so folding them
// into the header made it read hundreds of millions of tokens too large. The
// raw cache-inclusive total remains the per-model share denominator and the
// secondary "Σ Total incl. cache" line.

describe("billed token accounting", () => {
  it("usageDataBilledTokens is billed input + output, excluding cache and reasoning", () => {
    expect(usageDataBilledTokens({
      totalInput: 100,
      totalOutput: 50,
    })).toBe(150)

    // Cache read/write and reasoning are present on the full UsageData object,
    // but the pick intentionally ignores them.
    const full: Parameters<typeof usageDataBilledTokens>[0] & {
      totalCacheRead: number
      totalCacheWrite: number
      totalReasoning: number
    } = {
      totalInput: 100,
      totalOutput: 50,
      totalCacheRead: 300,
      totalCacheWrite: 20,
      totalReasoning: 10,
    }
    expect(usageDataBilledTokens(full)).toBe(150)
  })

  it("usageDataBilledTokens treats missing totals as zero", () => {
    expect(usageDataBilledTokens({
      totalInput: undefined as unknown as number,
      totalOutput: undefined as unknown as number,
    })).toBe(0)
  })

  it("periodBilledTokens is input + output, excluding cache read/write", () => {
    expect(periodBilledTokens({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 300,
      cacheWriteTokens: 20,
    })).toBe(150)
  })

  it("billed and raw totals differ exactly by cache read + write", () => {
    const sample = {
      totalInput: 11_000_000,
      totalOutput: 800_000,
      totalCacheRead: 310_000_000,
      totalCacheWrite: 2_000_000,
    }
    expect(usageDataBilledTokens(sample)).toBe(11_800_000)
    expect(usageDataTotalTokens(sample)).toBe(323_800_000)
    expect(usageDataTotalTokens(sample) - usageDataBilledTokens(sample)).toBe(
      sample.totalCacheRead + sample.totalCacheWrite,
    )
  })
})

// ─── Suite 8c: findPreviousPeriodTotal (billed period-over-period diff) ───────
//
// The dialog compares the current billed "Total" against the previous period.
// The previous value must use the same billed basis; otherwise a cache-heavy
// month would show a misleading spike/drop.

describe("findPreviousPeriodTotal", () => {
  function makePeriod(startMs: number, patch: Partial<CachePeriod> = {}): CachePeriod {
    return {
      startMs,
      endMs: Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth() + 1, 1),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0,
      messageCount: 0,
      sessionCount: 0,
      change: null,
      lastUpdated: 0,
      weeks: null,
      days: null,
      models: null,
      ...patch,
    }
  }

  it("uses billed input + output for a previous month, not the cache-inflated total", () => {
    const prevStart = Date.UTC(2011, 0, 1)
    const start = Date.UTC(2011, 1, 1)
    const cached = makePeriod(prevStart, {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
    })
    const getCachedMonth = (ms: number) => (ms === prevStart ? cached : undefined)

    // Raw total would be 1,090; billed is 150.
    expect(findPreviousPeriodTotal(start, "month", getCachedMonth)).toBe(150)
  })

  it("uses billed totals for a previous week from the current month's weeks", () => {
    const monthStart = Date.UTC(2026, 6, 1)
    const start = Date.UTC(2026, 6, 15)
    const prevStart = Date.UTC(2026, 6, 8)
    const month = makePeriod(monthStart, {
      weeks: [makePeriod(prevStart, {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 700,
        cacheWriteTokens: 30,
      })],
    })
    const getCachedMonth = (ms: number) => (ms === monthStart ? month : undefined)

    expect(findPreviousPeriodTotal(start, "week", getCachedMonth)).toBe(150)
  })

  it("falls back to the previous month's days and still uses billed totals", () => {
    const start = Date.UTC(2026, 6, 1) // July 1
    const prevStart = Date.UTC(2026, 5, 30) // June 30
    const prevMonthStart = Date.UTC(2026, 5, 1)
    const prevMonth = makePeriod(prevMonthStart, {
      days: [makePeriod(prevStart, {
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 1000,
      })],
    })
    const getCachedMonth = (ms: number) => (ms === prevMonthStart ? prevMonth : undefined)

    expect(findPreviousPeriodTotal(start, "day", getCachedMonth)).toBe(25)
  })

  it("returns null when the previous period is not cached", () => {
    expect(findPreviousPeriodTotal(Date.UTC(2026, 6, 15), "month", () => undefined)).toBeNull()
    expect(findPreviousPeriodTotal(Date.UTC(2026, 6, 15), "week", () => undefined)).toBeNull()
    expect(findPreviousPeriodTotal(Date.UTC(2026, 6, 15), "day", () => undefined)).toBeNull()
  })
})

// ─── Suite 9: findNullCountMonths (source of the dialog backfill queue) ───────
//
// The v2 `/usage` dialog enqueues exactly the months this helper returns and
// then drains them one per tick. Pinning the selection here keeps an accidental
// "everything is null" regression from turning every dialog open into a
// full-history scan.

describe("findNullCountMonths", () => {
  function makeMonth(startMs: number, patch: Partial<CachePeriod> = {}): CachePeriod {
    return {
      startMs,
      endMs: Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth() + 1, 1),
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0.01,
      messageCount: 10,
      sessionCount: 2,
      change: null,
      lastUpdated: 0,
      weeks: null,
      days: null,
      models: null,
      ...patch,
    }
  }

  it("returns months whose message or session count is null or undefined", () => {
    const missingMessages = makeMonth(Date.UTC(2026, 0, 1), { messageCount: null })
    const missingSessions = makeMonth(Date.UTC(2026, 1, 1), { sessionCount: null })
    const bothMissing = makeMonth(Date.UTC(2026, 2, 1), { messageCount: null, sessionCount: null })
    const legacy = makeMonth(Date.UTC(2026, 3, 1), { messageCount: undefined, sessionCount: undefined })

    const result = findNullCountMonths({
      a: missingMessages,
      b: missingSessions,
      c: bothMissing,
      d: legacy,
    })

    expect(result).toEqual([missingMessages, missingSessions, bothMissing, legacy])
  })

  it("returns nothing when every month already has counts", () => {
    expect(
      findNullCountMonths({
        a: makeMonth(Date.UTC(2026, 0, 1)),
        b: makeMonth(Date.UTC(2026, 1, 1)),
      }),
    ).toEqual([])
  })

  it("skips falsy entries instead of throwing", () => {
    const months = {
      good: makeMonth(Date.UTC(2026, 0, 1), { messageCount: null }),
      // Simulate a malformed/partial cache map.
      broken: undefined as unknown as CachePeriod,
    }
    const result = findNullCountMonths(months)
    expect(result).toEqual([months.good])
  })
})

// ─── Suite 10: earliest-usage timestamp cache ────────────────────────────────

describe("earliest timestamp cache", () => {
  it("round-trips a timestamp without re-querying the database", () => {
    setCachedEarliestTs(Date.UTC(2024, 0, 1))
    expect(getCachedEarliestTs()).toBe(Date.UTC(2024, 0, 1))
  })

  it("stores null to represent a known-empty database", () => {
    setCachedEarliestTs(null)
    expect(getCachedEarliestTs()).toBeNull()
  })
})
