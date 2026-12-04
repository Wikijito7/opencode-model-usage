import { describe, expect, it, beforeAll, beforeEach, afterEach, spyOn } from "bun:test"
import type { Database } from "bun:sqlite"
import * as backendModule from "@model-usage/v2/backend"
import * as dbModule from "@model-usage/db"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import { join } from "node:path"

const root = join(import.meta.dir, "..", "..", "..", "model-usage")

let loadFamilyUsage: typeof import("@model-usage/v2/family-data").loadFamilyUsage
let loadFamilyUsageShared: typeof import("@model-usage/v2/family-data").loadFamilyUsageShared
let closeSharedFamilyDatabases: typeof import("@model-usage/v2/family-data").closeSharedFamilyDatabases
let modelStatsFromBreakdown: typeof import("@model-usage/v2/family-data").modelStatsFromBreakdown

beforeAll(() => {
  // Load the real module through a cache-busting specifier so another test
  // file's `mock.module("../v2/family-data")` cannot shadow this suite.
  const realPath = join(root, "v2", "family-data.ts") + "?real"
  const real = require(realPath) as typeof import("@model-usage/v2/family-data")
  loadFamilyUsage = real.loadFamilyUsage
  loadFamilyUsageShared = real.loadFamilyUsageShared
  closeSharedFamilyDatabases = real.closeSharedFamilyDatabases
  modelStatsFromBreakdown = real.modelStatsFromBreakdown
})

/**
 * Boundary tests for the DB-backed family data source.
 *
 * `loadFamilyUsage` owns three decisions: reject an absent session, turn every
 * database failure into `null`, and close the handle it opened. The SQL itself
 * is covered by `db.test.ts`, so here the open + query boundary is spied on
 * with a controlled in-memory shape. `spyOn` (not `mock.module`) is deliberate:
 * other test files virtualize these modules and module mocks leak across files
 * inside one bun process.
 */

const fakeDb = { close: () => {} } as unknown as Database

const state = {
  openResult: { db: fakeDb as Database | null, error: undefined as string | undefined } as {
    db: Database | null
    error?: string
  },
  totals: null as FamilyTotals | null,
  breakdown: [] as FamilyModelUsage[] | { error: string },
  openCalls: 0,
  closed: 0,
}

let spies: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  // Drop any handle left over by a previous test before counting opens.
  closeSharedFamilyDatabases()
  state.openResult = { db: fakeDb }
  state.totals = null
  state.breakdown = []
  state.openCalls = 0
  state.closed = 0

  spies = [
    spyOn(backendModule, "openUsageDatabase").mockImplementation(() => {
      state.openCalls++
      return state.openResult
    }),
    spyOn(dbModule, "queryFamilyTotals").mockImplementation(() => state.totals),
    spyOn(dbModule, "queryFamilyModelBreakdown").mockImplementation(() => state.breakdown),
    spyOn(fakeDb as unknown as { close: () => void }, "close").mockImplementation(() => {
      state.closed++
    }),
  ]
})

afterEach(() => {
  closeSharedFamilyDatabases()
  for (const spy of spies) spy.mockRestore()
  spies = []
})

function totals(overrides: Partial<FamilyTotals> = {}): FamilyTotals {
  return {
    sessionID: "root",
    sessionCount: 2,
    cost: 3,
    tokensInput: 300,
    tokensOutput: 150,
    tokensReasoning: 18,
    tokensCacheRead: 30,
    tokensCacheWrite: 15,
    tokens: 495,
    ...overrides,
  }
}

function breakdown(): FamilyModelUsage[] {
  return [
    {
      providerID: "copilot",
      modelID: "gpt-4",
      cost: 3,
      tokensInput: 300,
      tokensOutput: 150,
      tokensCacheRead: 30,
      tokensCacheWrite: 15,
      tokensReasoning: 18,
      tokens: 495,
      messages: 2,
    },
  ]
}

describe("loadFamilyUsage", () => {
  it("returns null for an empty session id without opening the database", () => {
    expect(loadFamilyUsage("")).toBeNull()
    expect(state.openCalls).toBe(0)
  })

  it("returns null when the database cannot be opened", () => {
    state.openResult = { db: null, error: "missing" }
    expect(loadFamilyUsage("root")).toBeNull()
  })

  it("returns null when the family query reports an error", () => {
    state.totals = { error: "boom" } as unknown as FamilyTotals
    expect(loadFamilyUsage("root")).toBeNull()
  })

  it("returns null when the session has no rows (sessionCount 0)", () => {
    state.totals = totals({ sessionCount: 0 })
    expect(loadFamilyUsage("root")).toBeNull()
  })

  it("loads the authoritative totals and model breakdown", () => {
    state.totals = totals()
    state.breakdown = breakdown()

    const snapshot = loadFamilyUsage("root")
    expect(snapshot).not.toBeNull()
    if (!snapshot) return

    expect(state.openCalls).toBe(1)
    expect(snapshot.totals).toEqual(totals())
    expect(snapshot.breakdown).toEqual(breakdown())
  })

  it("keeps a family with no assistant messages (empty breakdown) instead of nulling it", () => {
    state.totals = totals({ sessionCount: 1, cost: 0, tokens: 0 })
    state.breakdown = []

    const snapshot = loadFamilyUsage("root")
    expect(snapshot).not.toBeNull()
    if (!snapshot) return
    expect(snapshot.breakdown).toEqual([])
  })

  it("turns a breakdown error into an empty list without discarding totals", () => {
    state.totals = totals()
    state.breakdown = { error: "breakdown failed" }

    const snapshot = loadFamilyUsage("root")
    expect(snapshot).not.toBeNull()
    if (!snapshot) return
    expect(snapshot.totals).toEqual(totals())
    expect(snapshot.breakdown).toEqual([])
  })

  it("closes the database handle it opened, even on failure", () => {
    state.totals = { error: "boom" } as unknown as FamilyTotals
    loadFamilyUsage("root")
    expect(state.closed).toBe(1)
  })

  it("never throws and still closes when a query throws", () => {
    const previous = spies[1]
    previous.mockRestore()
    spies[1] = spyOn(dbModule, "queryFamilyTotals").mockImplementation(() => {
      throw new Error("unexpected")
    })

    expect(() => loadFamilyUsage("root")).not.toThrow()
    expect(loadFamilyUsage("root")).toBeNull()
    expect(state.closed).toBe(2)
  })
})

describe("loadFamilyUsageShared", () => {
  it("returns null for an empty session id without opening the database", () => {
    expect(loadFamilyUsageShared("")).toBeNull()
    expect(state.openCalls).toBe(0)
  })

  it("opens the database once and reuses the read-only handle across loads", () => {
    state.totals = totals()
    state.breakdown = breakdown()

    const first = loadFamilyUsageShared("root")
    const second = loadFamilyUsageShared("root")

    expect(first).not.toBeNull()
    expect(second).toEqual(first)
    expect(state.openCalls).toBe(1)
    // The cached handle must stay open between refreshes.
    expect(state.closed).toBe(0)
  })

  it("does not cache a failed open, so a database created later is picked up", () => {
    state.openResult = { db: null, error: "missing" }
    expect(loadFamilyUsageShared("root")).toBeNull()
    expect(state.openCalls).toBe(1)

    state.openResult = { db: fakeDb }
    state.totals = totals()

    expect(loadFamilyUsageShared("root")).not.toBeNull()
    expect(state.openCalls).toBe(2)
    expect(state.closed).toBe(0)
  })

  it("keeps the handle when a family query returns null instead of throwing", () => {
    // Absent/empty family: this is not a broken handle, so it must not be
    // dropped and the next refresh must not reopen the database.
    state.totals = null
    expect(loadFamilyUsageShared("root")).toBeNull()

    state.totals = totals()
    expect(loadFamilyUsageShared("root")).not.toBeNull()
    expect(state.openCalls).toBe(1)
    expect(state.closed).toBe(0)
  })

  it("drops the cached handle when a query throws and reopens on the next call", () => {
    state.totals = totals()

    spies[1].mockRestore()
    spies[1] = spyOn(dbModule, "queryFamilyTotals").mockImplementation(() => {
      throw new Error("rotated database")
    })

    expect(loadFamilyUsageShared("root")).toBeNull()
    expect(state.openCalls).toBe(1)
    // The broken handle is closed and evicted.
    expect(state.closed).toBe(1)

    spies[1].mockRestore()
    spies[1] = spyOn(dbModule, "queryFamilyTotals").mockImplementation(() => state.totals)

    expect(loadFamilyUsageShared("root")).not.toBeNull()
    // Reopened and revalidated instead of reusing the dropped handle.
    expect(state.openCalls).toBe(2)
    expect(state.closed).toBe(1)
  })

  it("closes every cached handle and reopens on the next load", () => {
    state.totals = totals()
    expect(loadFamilyUsageShared("root")).not.toBeNull()
    expect(state.closed).toBe(0)

    closeSharedFamilyDatabases()
    expect(state.closed).toBe(1)

    expect(loadFamilyUsageShared("root")).not.toBeNull()
    expect(state.openCalls).toBe(2)
  })
})

describe("modelStatsFromBreakdown", () => {
  function row(overrides: Partial<FamilyModelUsage> = {}): FamilyModelUsage {
    return {
      providerID: "anthropic",
      modelID: "claude",
      cost: 1.25,
      tokensInput: 6000,
      tokensOutput: 3000,
      tokensCacheRead: 1000,
      tokensCacheWrite: 500,
      tokensReasoning: 123,
      tokens: 10_500,
      messages: 8,
      ...overrides,
    }
  }

  it("maps every aggregate field onto ModelStat", () => {
    const [stat] = modelStatsFromBreakdown([row()])
    expect(stat).toEqual({
      providerID: "anthropic",
      modelID: "claude",
      msgCount: 8,
      inputTokens: 6000,
      outputTokens: 3000,
      cacheRead: 1000,
      cacheWrite: 500,
      reasoningTokens: 123,
      cost: 1.25,
      visibleOutputTokens: 3000,
      // No per-call max exists in the aggregate: cumulative context.
      peakInputTokens: 7000,
    })
  })

  it("keeps rows with only a provider or only a model, filling the other as unknown", () => {
    const stats = modelStatsFromBreakdown([
      row({ providerID: null, modelID: "solo" }),
      row({ providerID: "prov", modelID: null }),
    ])
    expect(stats).toHaveLength(2)
    expect(stats[0].providerID).toBe("unknown")
    expect(stats[0].modelID).toBe("solo")
    expect(stats[1].providerID).toBe("prov")
    expect(stats[1].modelID).toBe("unknown")
  })

  it("drops rows where both provider and model are null", () => {
    const stats = modelStatsFromBreakdown([
      row({ providerID: null, modelID: null }),
      row({ providerID: "p", modelID: "m" }),
    ])
    expect(stats).toHaveLength(1)
    expect(stats[0].providerID).toBe("p")
  })

  it("returns an empty array for an empty breakdown", () => {
    expect(modelStatsFromBreakdown([])).toEqual([])
  })
})
