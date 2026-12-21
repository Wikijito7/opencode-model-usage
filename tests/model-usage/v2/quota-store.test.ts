import { describe, it, expect, beforeAll, beforeEach, afterEach, mock, spyOn } from "bun:test"
import type { CopilotQuotaInfo, GoQuotaInfo } from "@model-usage/types"
import { fakeSolid } from "./support/fake-solid"
import { installQuotaMock, quotaState, resetQuotaMockState } from "./support/quota-mock"

// ─── Isolation ────────────────────────────────────────────────────────────────
// The store imports the quota fetchers at module load, so the real `quota.ts`
// must be replaced *before* `quota-store` is first imported. The mock factory
// closes over mutable test state so each case can swap the fetch outcome and
// count requests without touching the network or disk.

const COPILOT: CopilotQuotaInfo = {
  percentRemaining: 82,
  entitlement: 100,
  remaining: 82,
  overageCount: 0,
  overagePermitted: false,
  unlimited: false,
  planType: "paid",
  quotaType: "premium",
}

const GO: GoQuotaInfo = {
  rolling: { usagePercent: 10, resetInSec: 60 },
  weekly: null,
  monthly: null,
}

let store: typeof import("@model-usage/v2/quota-store")

// Mocks are registered at test runtime (`beforeAll`) and use the shared test
// helpers: the first `mock.module` registration wins process-wide, so both
// quota test files must resolve to the same runtime/state.
beforeAll(() => {
  mock.module("solid-js", () => fakeSolid)
  installQuotaMock()
  store = require("@model-usage/v2/quota-store") as typeof import("@model-usage/v2/quota-store")
})

let now = 1_700_000_000_000
let nowSpy: ReturnType<typeof spyOn>
let previousGitHubToken: string | undefined
const releases: Array<() => void> = []

function resetMockState() {
  resetQuotaMockState()
  now = 1_700_000_000_000
  process.env.GITHUB_TOKEN = "test-token"
}

beforeEach(() => {
  previousGitHubToken = process.env.GITHUB_TOKEN
  resetMockState()
  quotaState.intercept = true
  store.resetQuotaStore()
  quotaState.copilotCalls = 0
  quotaState.goCalls = 0
  nowSpy = spyOn(Date, "now").mockImplementation(() => now)
})

afterEach(() => {
  while (releases.length > 0) releases.pop()!()
  store.resetQuotaStore()
  quotaState.intercept = false
  nowSpy.mockRestore()
  if (previousGitHubToken === undefined) delete process.env.GITHUB_TOKEN
  else process.env.GITHUB_TOKEN = previousGitHubToken
})

// ─── constants ────────────────────────────────────────────────────────────────

describe("quota store constants", () => {
  it("locks the five-minute snapshot TTL and the two-minute event floor", () => {
    expect(store.QUOTA_REFRESH_MS).toBe(5 * 60 * 1000)
    expect(store.QUOTA_EVENT_MIN_INTERVAL_MS).toBe(2 * 60 * 1000)
  })
})

// ─── Copilot SWR / TTL ────────────────────────────────────────────────────────

describe("refreshCopilotQuota TTL", () => {
  it("fetches once and reuses the fresh snapshot without a second request", async () => {
    quotaState.copilotImpl = async () => COPILOT

    await store.refreshCopilotQuota()

    expect(quotaState.copilotCalls).toBe(1)
    expect(store.quotaInfo()).toEqual(COPILOT)
    expect(store.quotaError()).toBeNull()
    expect(store.isQuotaStale("copilot")).toBe(false)

    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)
  })

  it("refetches only once the TTL has fully elapsed", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)

    now += store.QUOTA_REFRESH_MS - 1
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)

    now += 1
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(2)
  })

  it("refetches inside the TTL when force is set", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    now += 1

    await store.refreshCopilotQuota({ force: true })
    expect(quotaState.copilotCalls).toBe(2)
  })

  it("treats a null stale refresh as an authoritative unavailable snapshot", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    now += store.QUOTA_REFRESH_MS

    quotaState.copilotImpl = async () => null
    await store.refreshCopilotQuota()

    expect(quotaState.copilotCalls).toBe(2)
    expect(store.quotaInfo()).toBeNull()
    expect(store.quotaError()).toBe("Unable to fetch quota")
    expect(store.quotaLoading()).toBe(false)
  })

  it("keeps the last good snapshot when the refresh rejects", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    now += store.QUOTA_REFRESH_MS

    quotaState.copilotImpl = async () => {
      throw new Error("network down")
    }
    await store.refreshCopilotQuota()

    expect(store.quotaInfo()).toEqual(COPILOT)
    expect(store.quotaError()).toBe("Unable to fetch quota")
  })

  it("shares one in-flight request between concurrent callers (single-flight)", async () => {
    let resolveCopilot!: (value: CopilotQuotaInfo | null) => void
    quotaState.copilotImpl = () => new Promise((resolve) => { resolveCopilot = resolve })

    const first = store.refreshCopilotQuota()
    const second = store.refreshCopilotQuota()
    const third = store.refreshCopilotQuota()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(quotaState.copilotCalls).toBe(1)

    resolveCopilot(COPILOT)
    await first
    await second
    await third
    expect(store.quotaInfo()).toEqual(COPILOT)
  })

  it("reports removal of the token and clears the previous account's snapshot", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    now += store.QUOTA_REFRESH_MS
    delete process.env.GITHUB_TOKEN

    await store.refreshCopilotQuota()

    expect(quotaState.copilotCalls).toBe(1)
    expect(store.quotaInfo()).toBeNull()
    expect(store.quotaError()).toContain("No token provided")
    expect(store.quotaLoading()).toBe(false)
  })

  it("ignores an old in-flight response when the token changes", async () => {
    let resolveOld!: (info: CopilotQuotaInfo) => void
    quotaState.copilotImpl = () => new Promise((resolve) => { resolveOld = resolve })
    const old = store.refreshCopilotQuota()

    process.env.GITHUB_TOKEN = "replacement-token"
    const replacement = { ...COPILOT, remaining: 40 }
    quotaState.copilotImpl = async () => replacement
    await store.refreshCopilotQuota()
    resolveOld(COPILOT)
    await old

    expect(quotaState.copilotCalls).toBe(2)
    expect(store.quotaInfo()).toEqual(replacement)
  })

  it("retries a real HTTP failure after the short backoff even inside the TTL", async () => {
    quotaState.intercept = false
    const goodResponse = () => Response.json({
      quota_snapshots: { premium_interactions: { remaining: 82, entitlement: 100, percent_remaining: 82 } },
    })
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => goodResponse())
    const retries: Array<{ run: () => void; delay: number }> = []
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay: number) => {
      retries.push({ run, delay })
      return retries.length
    }) as typeof setTimeout)
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(() => {})
    const release = store.retainQuotaRefresh()
    try {
      store.setActiveQuotaKind("copilot")
      await store.refreshCopilotQuota()
      expect(store.quotaInfo()).toEqual(COPILOT)

      fetchSpy.mockImplementation(async () => new Response(null, { status: 503 }))
      await store.refreshCopilotQuota({ force: true })
      expect(store.quotaInfo()).toEqual(COPILOT)
      expect(retries.at(-1)?.delay).toBe(30_000)

      now += 29_999
      await store.refreshCopilotQuota()
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      now += 1
      fetchSpy.mockImplementation(async () => goodResponse())
      retries.at(-1)?.run()
      await store.refreshCopilotQuota()
      expect(fetchSpy).toHaveBeenCalledTimes(3)
      expect(store.quotaError()).toBeNull()
    } finally {
      release()
      clearSpy.mockRestore()
      timerSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })
})

// ─── Go quota ────────────────────────────────────────────────────────────────

describe("refreshGoQuota", () => {
  it("shows a re-login hint without fetching for legacy credentials", async () => {
    quotaState.goAuth = { type: "legacy" }

    await store.refreshGoQuota()

    expect(quotaState.goCalls).toBe(0)
    expect(store.goAuthAvailable()).toBe(false)
    expect(store.goQuotaError()).toContain("re-login")
  })

  it("does not fetch without credentials and reports the reason", async () => {
    quotaState.goAuth = null

    await store.refreshGoQuota()

    expect(quotaState.goCalls).toBe(0)
    expect(store.goAuthAvailable()).toBe(false)
    expect(store.goQuotaError()).toContain("No Go credentials")
    expect(store.goQuotaLoading()).toBe(false)
  })

  it("fetches with credentials, caches for the TTL and exposes availability", async () => {
    quotaState.goAuth = { type: "bearer", value: "key" }
    quotaState.goImpl = async () => GO

    await store.refreshGoQuota()

    expect(quotaState.goCalls).toBe(1)
    expect(store.goQuota()).toEqual(GO)
    expect(store.goAuthAvailable()).toBe(true)
    expect(store.goQuotaError()).toBeNull()

    await store.refreshGoQuota()
    expect(quotaState.goCalls).toBe(1)
  })

  it("treats a null Go refresh as an authoritative unavailable snapshot", async () => {
    quotaState.goAuth = { type: "bearer", value: "key" }
    quotaState.goImpl = async () => GO
    await store.refreshGoQuota()
    now += store.QUOTA_REFRESH_MS

    quotaState.goImpl = async () => null
    await store.refreshGoQuota()

    expect(quotaState.goCalls).toBe(2)
    expect(store.goQuota()).toBeNull()
    expect(store.goQuotaError()).toBe("Unable to fetch Go quota")
  })

  it("shares one in-flight Go request between concurrent callers", async () => {
    quotaState.goAuth = { type: "bearer", value: "key" }
    let resolveGo!: (value: GoQuotaInfo | null) => void
    quotaState.goImpl = () => new Promise((resolve) => { resolveGo = resolve })

    const first = store.refreshGoQuota()
    const second = store.refreshGoQuota()

    expect(second).toBe(first)
    expect(quotaState.goCalls).toBe(1)

    resolveGo(GO)
    await first
    await second
    expect(store.goQuota()).toEqual(GO)
  })
})

// ─── Event-driven refresh floor ──────────────────────────────────────────────

describe("event-driven refresh floor", () => {
  it("suppresses a compaction refresh inside the min interval and allows it after", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)

    now += store.QUOTA_EVENT_MIN_INTERVAL_MS - 1
    await store.refreshCopilotQuota({ minIntervalMs: store.QUOTA_EVENT_MIN_INTERVAL_MS })
    expect(quotaState.copilotCalls).toBe(1)

    now += 1
    await store.refreshCopilotQuota({ minIntervalMs: store.QUOTA_EVENT_MIN_INTERVAL_MS })
    expect(quotaState.copilotCalls).toBe(2)
  })
})

// ─── Reactive model switch ───────────────────────────────────────────────────

describe("setActiveQuotaKind", () => {
  it("points the store at the active family and refreshes it, respecting the TTL", async () => {
    quotaState.copilotImpl = async () => COPILOT

    store.setActiveQuotaKind("copilot")
    expect(store.getActiveQuotaKind()).toBe("copilot")
    // setActiveQuotaKind fires and forgets; join the in-flight request.
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)

    quotaState.goAuth = { type: "bearer", value: "key" }
    quotaState.goImpl = async () => GO
    store.setActiveQuotaKind("go")
    expect(store.getActiveQuotaKind()).toBe("go")
    await store.refreshGoQuota()
    expect(quotaState.goCalls).toBe(1)

    store.setActiveQuotaKind(null)
    expect(store.getActiveQuotaKind()).toBeNull()

    // Switching back inside the TTL must not fan out another request.
    store.setActiveQuotaKind("copilot")
    await Promise.resolve()
    expect(quotaState.copilotCalls).toBe(1)
  })

  it("ignores the event floor when switching to a never-fetched family", async () => {
    quotaState.goAuth = { type: "bearer", value: "key" }
    quotaState.goImpl = async () => GO

    store.setActiveQuotaKind("go")
    await store.refreshGoQuota()

    expect(quotaState.goCalls).toBe(1)
    expect(store.goQuota()).toEqual(GO)
  })
})

// ─── One global interval ─────────────────────────────────────────────────────

describe("retainQuotaRefresh", () => {
  it("starts exactly one global interval and stops it when the last sidebar releases", () => {
    const timers: Array<{ fn: () => void; ms: number }> = []
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval)
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {})

    try {
      const releaseA = store.retainQuotaRefresh()
      const releaseB = store.retainQuotaRefresh()

      expect(timers).toHaveLength(1)
      expect(timers[0].ms).toBe(store.QUOTA_REFRESH_MS)

      releaseA()
      expect(clearSpy).not.toHaveBeenCalled()

      releaseB()
      expect(clearSpy).toHaveBeenCalledTimes(1)

      // Releasing twice is idempotent and cannot under-count the refcount.
      releaseB()
      expect(clearSpy).toHaveBeenCalledTimes(1)
    } finally {
      setSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  it("forces a refresh from the interval even inside the TTL", async () => {
    const timers: Array<{ fn: () => void; ms: number }> = []
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval)

    try {
      const release = store.retainQuotaRefresh()
      releases.push(release)

      quotaState.copilotImpl = async () => COPILOT
      store.setActiveQuotaKind("copilot")
      await store.refreshCopilotQuota()
      expect(quotaState.copilotCalls).toBe(1)

      now += 1
      expect(timers).toHaveLength(1)
      timers[0].fn()
      await store.refreshCopilotQuota()
      expect(quotaState.copilotCalls).toBe(2)
    } finally {
      setSpy.mockRestore()
    }
  })
})

// ─── Staleness + reset ───────────────────────────────────────────────────────

describe("isQuotaStale", () => {
  it("treats a never-fetched snapshot as stale and pins the TTL boundary", async () => {
    expect(store.isQuotaStale("copilot")).toBe(true)
    expect(store.isQuotaStale("go")).toBe(true)

    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    expect(store.getLastCopilotFetchAt()).toBe(now)

    expect(store.isQuotaStale("copilot", now)).toBe(false)
    expect(store.isQuotaStale("copilot", now + store.QUOTA_REFRESH_MS - 1)).toBe(false)
    expect(store.isQuotaStale("copilot", now + store.QUOTA_REFRESH_MS)).toBe(true)
  })
})

describe("resetQuotaStore", () => {
  it("drops every snapshot, timestamp and active kind", async () => {
    quotaState.copilotImpl = async () => COPILOT
    await store.refreshCopilotQuota()
    store.setActiveQuotaKind("copilot")
    expect(store.quotaInfo()).not.toBeNull()

    store.resetQuotaStore()

    expect(store.quotaInfo()).toBeNull()
    expect(store.quotaLoading()).toBe(false)
    expect(store.quotaError()).toBeNull()
    expect(store.goQuota()).toBeNull()
    expect(store.getLastCopilotFetchAt()).toBe(0)
    expect(store.getLastGoFetchAt()).toBe(0)
    expect(store.getActiveQuotaKind()).toBeNull()
    expect(store.isQuotaStale("copilot")).toBe(true)
  })
})
