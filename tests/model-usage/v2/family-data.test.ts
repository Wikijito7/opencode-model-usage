import { describe, expect, it, beforeAll, beforeEach, afterEach, spyOn, mock } from "bun:test"
import type { Database } from "bun:sqlite"
import * as backendModule from "@model-usage/v2/backend"
import * as dbModule from "@model-usage/db"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import { join } from "node:path"

const root = join(import.meta.dir, "..", "..", "..", "model-usage")

// ─── Fake worker_threads ────────────────────────────────────────────────────
//
// The transport is a pure message boundary: the worker module itself only maps
// requests to `loadFamilyUsageShared`. Virtualize `node:worker_threads` so the
// main-thread protocol (spawn once, id-tagged replies, fallback on failure) can
// be exercised without a real thread or a real database on the other side.
// Replies are manual so concurrency ordering is deterministic.
type Listener = (...args: any[]) => void

class FakeWorker {
  readonly listeners = new Map<string, Listener[]>()
  unrefCalls = 0
  terminated = false
  constructor(readonly url: URL) {
    if (workerState.throwOnConstruct) throw new Error("worker unavailable")
    workerState.instances.push(this)
  }
  on(event: string, cb: Listener) {
    const list = this.listeners.get(event) ?? []
    list.push(cb)
    this.listeners.set(event, list)
    return this
  }
  postMessage(message: any) {
    if (workerState.throwOnPost) throw new Error("post failed")
    workerState.posts.push(message)
  }
  unref() {
    this.unrefCalls++
  }
  terminate() {
    this.terminated = true
    return Promise.resolve(0)
  }
  emit(event: string, arg?: unknown) {
    for (const cb of this.listeners.get(event) ?? []) cb(arg)
  }
}

const workerState = {
  instances: [] as FakeWorker[],
  posts: [] as any[],
  throwOnConstruct: false,
  throwOnPost: false,
}

mock.module("node:worker_threads", () => ({ Worker: FakeWorker, parentPort: null }))

let loadFamilyUsage: typeof import("@model-usage/v2/family-data").loadFamilyUsage
let loadFamilyUsageShared: typeof import("@model-usage/v2/family-data").loadFamilyUsageShared
let closeSharedFamilyDatabases: typeof import("@model-usage/v2/family-data").closeSharedFamilyDatabases
let modelStatsFromBreakdown: typeof import("@model-usage/v2/family-data").modelStatsFromBreakdown
let requestFamilyUsage: typeof import("@model-usage/v2/family-data").requestFamilyUsage
let enableFamilyUsageWorker: typeof import("@model-usage/v2/family-data").enableFamilyUsageWorker
let warmFamilyUsageWorker: typeof import("@model-usage/v2/family-data").warmFamilyUsageWorker
let requestSidebarAggregatesSeed: typeof import("@model-usage/v2/family-data").requestSidebarAggregatesSeed
let disposeFamilyUsageWorker: typeof import("@model-usage/v2/family-data").disposeFamilyUsageWorker
let warmSharedFamilyDatabase: typeof import("@model-usage/v2/family-data").warmSharedFamilyDatabase

beforeAll(() => {
  // Load the real module through a cache-busting specifier so another test
  // file's `mock.module("../v2/family-data")` cannot shadow this suite.
  const realPath = join(root, "v2", "family-data.ts") + "?real"
  const real = require(realPath) as typeof import("@model-usage/v2/family-data")
  loadFamilyUsage = real.loadFamilyUsage
  loadFamilyUsageShared = real.loadFamilyUsageShared
  closeSharedFamilyDatabases = real.closeSharedFamilyDatabases
  modelStatsFromBreakdown = real.modelStatsFromBreakdown
  requestFamilyUsage = real.requestFamilyUsage
  enableFamilyUsageWorker = real.enableFamilyUsageWorker
  warmFamilyUsageWorker = real.warmFamilyUsageWorker
  requestSidebarAggregatesSeed = real.requestSidebarAggregatesSeed
  disposeFamilyUsageWorker = real.disposeFamilyUsageWorker
  warmSharedFamilyDatabase = real.warmSharedFamilyDatabase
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
  disposeFamilyUsageWorker()
  workerState.instances = []
  workerState.posts = []
  workerState.throwOnConstruct = false
  workerState.throwOnPost = false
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
  disposeFamilyUsageWorker()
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

describe("warmSharedFamilyDatabase", () => {
  it("opens and caches the read-only handle without querying", () => {
    state.totals = totals()

    expect(warmSharedFamilyDatabase("/virtual/db")).toBe(true)
    expect(state.openCalls).toBe(1)

    // Warmed handle is the same one the loader reuses (no second open).
    expect(loadFamilyUsageShared("root", "/virtual/db")).not.toBeNull()
    expect(state.openCalls).toBe(1)
  })

  it("reports false (never throws) when the database cannot be opened", () => {
    state.openResult = { db: null, error: "missing" }
    expect(warmSharedFamilyDatabase("/virtual/db")).toBe(false)
    expect(warmSharedFamilyDatabase("/virtual/db")).toBe(false)
    // Failed opens are not cached: each warm-up retries.
    expect(state.openCalls).toBe(2)
  })
})

describe("requestFamilyUsage transport", () => {
  function worker(): FakeWorker {
    const instance = workerState.instances[workerState.instances.length - 1]
    if (!instance) throw new Error("worker was not constructed")
    return instance
  }

  function familyPosts() {
    return workerState.posts.filter((post) => post.type === "family")
  }

  function respond(response: Record<string, unknown>) {
    worker().emit("message", response)
  }

  it("resolves through the synchronous shared loader while disabled", async () => {
    state.totals = totals()
    state.breakdown = breakdown()

    const snapshot = await requestFamilyUsage("root")

    expect(snapshot).toEqual({ totals: totals(), breakdown: breakdown() })
    expect(state.openCalls).toBe(1)
    expect(workerState.instances).toHaveLength(0)
  })

  it("resolves null for an empty session id without spawning or opening", async () => {
    expect(await requestFamilyUsage("")).toBeNull()
    expect(workerState.instances).toHaveLength(0)
    expect(state.openCalls).toBe(0)
  })

  it("does not warm until the TUI entrypoint enables the worker", () => {
    warmFamilyUsageWorker("/virtual/db")
    warmFamilyUsageWorker("/virtual/db")
    expect(workerState.instances).toHaveLength(0)
    expect(workerState.posts).toHaveLength(0)

    enableFamilyUsageWorker()
    warmFamilyUsageWorker("/virtual/db")

    expect(workerState.instances).toHaveLength(1)
    expect(workerState.posts).toEqual([{ type: "warm", dbPath: "/virtual/db" }])
    // A background data worker must not keep the host process alive.
    expect(worker().unrefCalls).toBe(1)
  })

  it("round-trips a family request through the worker without opening the DB on this thread", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()

    const pending = requestFamilyUsage("root", "/virtual/db")

    const [post] = familyPosts()
    expect(post).toMatchObject({ type: "family", sessionID: "root", dbPath: "/virtual/db" })
    expect(typeof post.id).toBe("number")
    expect(state.openCalls).toBe(0)

    const snapshot = { totals: totals({ cost: 42 }), breakdown: breakdown() }
    respond({ type: "family", id: post.id, ok: true, snapshot })

    await expect(pending).resolves.toEqual(snapshot)
    expect(state.openCalls).toBe(0)
  })

  it("routes concurrent sidebar + analyze requests by id, regardless of reply order", async () => {
    enableFamilyUsageWorker()

    const sidebar = requestFamilyUsage("sidebar")
    const analyze = requestFamilyUsage("analyze")
    const [sidebarPost, analyzePost] = familyPosts()
    expect(sidebarPost.sessionID).toBe("sidebar")
    expect(analyzePost.sessionID).toBe("analyze")
    expect(sidebarPost.id).not.toBe(analyzePost.id)

    const sidebarSnapshot = { totals: totals({ sessionID: "sidebar", cost: 1 }), breakdown: breakdown() }
    const analyzeSnapshot = { totals: totals({ sessionID: "analyze", cost: 2 }), breakdown: breakdown() }

    // Reverse order: the transport must match replies by id, not arrival.
    respond({ type: "family", id: analyzePost.id, ok: true, snapshot: analyzeSnapshot })
    respond({ type: "family", id: sidebarPost.id, ok: true, snapshot: sidebarSnapshot })

    await expect(sidebar).resolves.toEqual(sidebarSnapshot)
    await expect(analyze).resolves.toEqual(analyzeSnapshot)
  })

  it("resolves null when the worker reports a failed family query", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()

    const pending = requestFamilyUsage("root")
    const [post] = familyPosts()
    respond({ type: "family", id: post.id, ok: false, error: "boom" })

    await expect(pending).resolves.toBeNull()
    // A worker-reported query failure is not a reason to query on this thread.
    expect(state.openCalls).toBe(0)
  })

  it("falls back to the synchronous loader when the worker emits an error", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()

    const pending = requestFamilyUsage("root")
    expect(familyPosts()).toHaveLength(1)
    worker().emit("error", new Error("thread died"))

    await expect(pending).resolves.toEqual({ totals: totals(), breakdown: breakdown() })
    expect(state.openCalls).toBe(1)

    // The dead worker stays dead: later requests never spawn another.
    const instances = workerState.instances.length
    await expect(requestFamilyUsage("root")).resolves.toEqual({
      totals: totals(),
      breakdown: breakdown(),
    })
    expect(workerState.instances).toHaveLength(instances)
  })

  it("resolves pending work synchronously when the worker exits non-zero", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()

    const pending = requestFamilyUsage("root")
    worker().emit("exit", 1)

    await expect(pending).resolves.toEqual({ totals: totals(), breakdown: breakdown() })
    expect(state.openCalls).toBe(1)

    // Marked unavailable for the rest of the process.
    const instances = workerState.instances.length
    await requestFamilyUsage("root")
    expect(workerState.instances).toHaveLength(instances)
  })

  it("falls back when the request cannot even be posted", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()
    workerState.throwOnPost = true

    await expect(requestFamilyUsage("root")).resolves.toEqual({
      totals: totals(),
      breakdown: breakdown(),
    })
    expect(state.openCalls).toBe(1)

    // The failed transport is retired after the throw.
    const instances = workerState.instances.length
    await requestFamilyUsage("root")
    expect(workerState.instances).toHaveLength(instances)
  })

  it("falls back when the worker cannot be constructed", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()
    workerState.throwOnConstruct = true

    await expect(requestFamilyUsage("root")).resolves.toEqual({
      totals: totals(),
      breakdown: breakdown(),
    })
    expect(state.openCalls).toBe(1)
    expect(workerState.instances).toHaveLength(0)
  })

  it("terminates the worker and answers pending requests on dispose", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()

    const pending = requestFamilyUsage("root")
    const instance = worker()

    disposeFamilyUsageWorker()

    expect(instance.terminated).toBe(true)
    await expect(pending).resolves.toEqual({ totals: totals(), breakdown: breakdown() })

    // A later request spawns a fresh worker (the cached handle died with it).
    const revived = requestFamilyUsage("root")
    expect(workerState.instances).toHaveLength(2)
    const [post] = familyPosts().slice(-1)
    respond({ type: "family", id: post.id, ok: true, snapshot: null })
    await expect(revived).resolves.toBeNull()
  })
})

describe("requestSidebarAggregatesSeed transport", () => {
  function worker(): FakeWorker {
    const instance = workerState.instances[workerState.instances.length - 1]
    if (!instance) throw new Error("worker was not constructed")
    return instance
  }

  function seedPosts() {
    return workerState.posts.filter((post) => post.type === "seed")
  }

  it("returns false without spawning a worker until the TUI entrypoint enables it", () => {
    // A fresh module instance is the "disabled" baseline: this file's shared
    // instance has already been enabled by the transport suite above.
    const fresh = require(join(root, "v2", "family-data.ts") + "?seed-disabled") as typeof import("@model-usage/v2/family-data")

    expect(fresh.requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(false)
    expect(workerState.instances).toHaveLength(0)
    expect(workerState.posts).toHaveLength(0)
  })

  it("posts the seed with both database paths and reports that the worker took it", () => {
    enableFamilyUsageWorker()

    expect(requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(true)

    expect(workerState.instances).toHaveLength(1)
    expect(seedPosts()).toEqual([
      { type: "seed", aggregateDbPath: "/virtual/aggregates.db", dbPath: "/virtual/host.db" },
    ])
    expect(worker().unrefCalls).toBe(1)

    // Every later seed reuses the one background thread.
    expect(requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(true)
    expect(workerState.instances).toHaveLength(1)
    expect(seedPosts()).toHaveLength(2)
  })

  it("returns false (for a later synchronous fallback) when the worker cannot be constructed", () => {
    enableFamilyUsageWorker()
    workerState.throwOnConstruct = true

    expect(requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(false)
    expect(workerState.instances).toHaveLength(0)
    expect(workerState.posts).toHaveLength(0)
  })

  it("returns false and retires the worker when posting the seed throws", async () => {
    enableFamilyUsageWorker()
    workerState.throwOnPost = true

    expect(requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(false)

    // The failed transport is retired: family loads answer on this thread and
    // never spawn a replacement.
    state.totals = totals()
    state.breakdown = breakdown()
    await expect(requestFamilyUsage("root")).resolves.toEqual({
      totals: totals(),
      breakdown: breakdown(),
    })
    expect(state.openCalls).toBe(1)
    expect(workerState.instances).toHaveLength(1)
  })

  it("ignores the seed reply and leaves family requests to resolve by id", async () => {
    enableFamilyUsageWorker()
    requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")
    const pending = requestFamilyUsage("root")
    const familyPost = workerState.posts.find((post) => post.type === "family")!

    // The seed acknowledgement must not be mistaken for a family reply.
    worker().emit("message", { type: "seed", ok: true })

    const snapshot = { totals: totals({ cost: 7 }), breakdown: breakdown() }
    worker().emit("message", { type: "family", id: familyPost.id, ok: true, snapshot })

    await expect(pending).resolves.toEqual(snapshot)
  })

  it("reports a failed seed without marking the family transport unusable", async () => {
    enableFamilyUsageWorker()
    requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")

    worker().emit("message", { type: "seed", ok: false })

    // A seed failure is informational: family requests still round-trip.
    const pending = requestFamilyUsage("root")
    const familyPost = workerState.posts.find((post) => post.type === "family")!
    const snapshot = { totals: totals(), breakdown: breakdown() }
    worker().emit("message", { type: "family", id: familyPost.id, ok: true, snapshot })

    await expect(pending).resolves.toEqual(snapshot)
  })

  it("answers pending family work synchronously when the seeded worker dies", async () => {
    enableFamilyUsageWorker()
    state.totals = totals()
    state.breakdown = breakdown()
    requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")

    const pending = requestFamilyUsage("root")
    worker().emit("error", new Error("seed thread died"))

    await expect(pending).resolves.toEqual({ totals: totals(), breakdown: breakdown() })
    expect(state.openCalls).toBe(1)

    // The next seed reports false so the TUI defers the synchronous fallback.
    expect(requestSidebarAggregatesSeed("/virtual/aggregates.db", "/virtual/host.db")).toBe(false)
  })
})
