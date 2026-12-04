import { describe, it, expect, mock, beforeAll, beforeEach, afterAll, setSystemTime } from "bun:test"
import { join } from "node:path"

/**
 * Behaviour tests for the v2 `/usage` dialog controller.
 *
 * The dialog itself is JSX/Solid, so the (uninstalled) host packages are
 * virtualized exactly as in `analyze-dialog.test.ts`. The SQLite backend and
 * the on-disk cache are replaced with counting stubs so the assertions target
 * controller decisions:
 *
 *  - a month view is built from ONE raw-row scan (no second `queryUsage`),
 *  - the null-count backfill drains ONE month per tick,
 *  - a cached earliest timestamp avoids the DB read,
 *  - OpenCode Go's endpoint-reported `$0` is surfaced as a note, not hidden.
 */

const root = join(import.meta.dir, "..", "..", "..", "model-usage")

const NOW = Date.UTC(2026, 6, 15, 12) // 15 July 2026, mid-month
const JULY = Date.UTC(2026, 6, 1)
const AUGUST = Date.UTC(2026, 7, 1)
const JUNE = Date.UTC(2026, 5, 1)
const MAY = Date.UTC(2026, 4, 1)

const cacheState = {
  cachedEarliest: null as number | null,
  cachedMonths: {} as Record<string, unknown>,
  monthCache: new Map<number, any>(),
  nullMonths: [] as Array<{ startMs: number; endMs: number }>,
  updateCalls: [] as number[],
  setEarliestCalls: [] as Array<number | null>,
}

const dbState = {
  rawRows: [] as any[],
  earliest: Date.UTC(2024, 0, 1) as number | null,
  rawRowCalls: 0,
  queryUsageCalls: 0,
  sessionCalls: 0,
  earliestCalls: 0,
  dailyCalls: 0,
  topSessionCalls: 0,
}

/**
 * Records the reference instants passed to `computeTrendSeries` so the dialog's
 * follow/lock clock policy can be asserted without inspecting Solid internals.
 * Every other export delegates to the real domain module.
 */
const trendState = {
  nowCalls: [] as number[],
}

mock.module(join(root, "cache.ts"), () => ({
  MS_PER_DAY: 86_400_000,
  CACHE_TTL_MS: 60_000,
  PREFETCH_DELAY_MS: 200,
  getMonthCache: (startMs: number) => cacheState.monthCache.get(startMs),
  getCachedMonths: () => cacheState.cachedMonths,
  findNullCountMonths: () => cacheState.nullMonths,
  getPrevMonthStartMs: (ms: number) => {
    const d = new Date(ms)
    let month = d.getUTCMonth() - 1
    let year = d.getUTCFullYear()
    if (month < 0) {
      month = 11
      year--
    }
    return Date.UTC(year, month, 1)
  },
  updateMonthCache: (period: any) => {
    cacheState.updateCalls.push(period.startMs)
    cacheState.monthCache.set(period.startMs, period)
  },
  flushDiskSave: () => {},
  scheduleDiskSave: () => {},
  getCachedEarliestTs: () => cacheState.cachedEarliest,
  setCachedEarliestTs: (ts: number | null) => {
    cacheState.setEarliestCalls.push(ts)
    cacheState.cachedEarliest = ts
  },
}))

mock.module(join(root, "db.ts"), () => ({
  MAX_MODELS: 10,
  // analyze-domain (pulled in through ./analyze) imports this one.
  loadBaseline: () => null,
  getEarliestUsageDate: () => {
    dbState.earliestCalls++
    return dbState.earliest
  },
  fetchRawRows: () => {
    dbState.rawRowCalls++
    return dbState.rawRows
  },
  queryUsage: () => {
    dbState.queryUsageCalls++
    return { models: [], totalInput: 0, totalOutput: 0, totalCost: 0 }
  },
  queryDailyTotals: () => {
    dbState.dailyCalls++
    return []
  },
  fetchRootSessionTimestamps: () => {
    dbState.sessionCalls++
    return []
  },
  queryTopSessions: () => {
    dbState.topSessionCalls++
    return { sessions: [] }
  },
  // analyze → family-data imports these from the (virtualized) DB boundary.
  queryFamilyTotals: () => null,
  queryFamilyModelBreakdown: () => [],
}))

mock.module(join(root, "v2", "backend.ts"), () => ({
  SQLITE_DB_PATH: "/virtual/opencode.db",
  SQLITE_FALLBACK_NOTE: "sqlite fallback",
  sqliteDbStatus: () => "available",
  selectUsageBackend: () => "sqlite",
  openUsageDatabase: () => ({ db: { close: () => {} }, error: null }),
}))

const scrollDims = {
  scrollHeight: 1000,
  clientHeight: 100,
  scrollTop: 0,
}

function renderJsx(type: unknown, props: Record<string, unknown>) {
  // The controller measures overflow through the scrollbox ref. The fake
  // renderer never mounts, so invoke the ref itself with controllable metrics.
  if (type === "scrollbox" && typeof props?.ref === "function") {
    props.ref({
      ...scrollDims,
      scrollBy: () => {},
      scrollTo: () => {},
    })
  }
  return { type, props }
}

mock.module("@opentui/solid/jsx-dev-runtime", () => ({
  Fragment: Symbol("Fragment"),
  jsxDEV: renderJsx,
  jsx: renderJsx,
  jsxs: renderJsx,
}))

mock.module("@opentui/core", () => ({
  RGBA: class RGBA {
    constructor(..._args: unknown[]) {}
  },
}))

mock.module("solid-js", () => {
  const noop = () => {}
  const createSignal = <T,>(value: T): [() => T, (next: T | ((prev: T) => T)) => void] => {
    let current = value
    return [
      () => current,
      (next) => {
        current = typeof next === "function" ? (next as (prev: T) => T)(current) : next
      },
    ]
  }
  return {
    createSignal,
    createMemo: (fn: () => unknown) => fn,
    createEffect: noop,
    onMount: (fn: () => void) => fn(),
    onCleanup: noop,
    createRoot: (fn: (dispose: () => void) => unknown) => fn(noop),
    Show: () => null,
  }
})

type UsageModule = typeof import("@model-usage/v2/usage")
let usage: UsageModule

beforeAll(async () => {
  const realUsageDomain = require(join(root, "usage-domain.ts") + "?real") as typeof import("@model-usage/usage-domain")
  mock.module("@model-usage/usage-domain", () => ({
    ...realUsageDomain,
    computeTrendSeries: (...args: Parameters<typeof realUsageDomain.computeTrendSeries>) => {
      trendState.nowCalls.push(args[1])
      return realUsageDomain.computeTrendSeries(...args)
    },
  }))
  usage = await import("@model-usage/v2/usage")
})

beforeEach(() => {
  setSystemTime(new Date(NOW))
  trendState.nowCalls = []
  scrollDims.scrollHeight = 1000
  scrollDims.clientHeight = 100
  scrollDims.scrollTop = 0
  cacheState.cachedEarliest = null
  cacheState.cachedMonths = {}
  cacheState.monthCache.clear()
  cacheState.nullMonths = []
  cacheState.updateCalls = []
  cacheState.setEarliestCalls = []

  dbState.rawRows = []
  dbState.earliest = Date.UTC(2024, 0, 1)
  dbState.rawRowCalls = 0
  dbState.queryUsageCalls = 0
  dbState.sessionCalls = 0
  dbState.earliestCalls = 0
  dbState.dailyCalls = 0
  dbState.topSessionCalls = 0
})

afterAll(() => {
  setSystemTime()
})

function collectText(node: unknown, out: string[] = []): string[] {
  if (node == null) return out
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out)
    return out
  }
  if (typeof node === "object" && "props" in (node as Record<string, unknown>)) {
    const props = (node as { props?: Record<string, unknown> }).props
    collectText(props?.children, out)
  }
  return out
}

function monthRow(providerID: string, modelID: string, input: number, output: number, cost: number) {
  return {
    time_created: Date.UTC(2026, 6, 10),
    provider_id: providerID,
    model_id: modelID,
    input_tokens: input,
    output_tokens: output,
    cost,
  }
}

interface Harness {
  host: any
  context: any
  run: () => Promise<void>
  runCommand: (name: string) => Promise<void>
  getTree: () => unknown
  getRender: () => (() => unknown) | null
  close: () => void
  timers: Array<() => void>
  timerDelays: number[]
  restore: () => void
}

function makeHarness(): Harness {
  let tree: unknown = null
  let renderFn: (() => unknown) | null = null
  let closeCb: (() => void) | null = null
  let command: any = null
  let keyLayer: any = null
  const timers: Array<() => void> = []
  const timerDelays: number[] = []

  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    timers.push(cb)
    timerDelays.push(ms ?? 0)
    return timers.length
  }) as unknown as typeof setTimeout

  const host: any = {
    kind: "v2",
    theme: () => ({
      fg: "fg",
      muted: "muted",
      red: "red",
      primary: "primary",
      selectedText: "selected",
      panel: "panel",
    }),
    renderer: {
      read: () => ({ width: 120, height: 40 }),
      subscribe: () => () => {},
    },
    dialog: {
      show: (render: () => unknown, onClose?: () => void) => {
        renderFn = render
        tree = render()
        closeCb = onClose ?? null
      },
      set: () => {},
      clear: () => {},
    },
    registerCommand: (opts: unknown) => {
      command = opts
      return () => {}
    },
    keymapLayer: (config: unknown) => {
      keyLayer = config
      return () => {}
    },
  }

  const context: any = {
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_current" }) } },
    data: { session: { message: { list: () => [] } } },
  }

  return {
    host,
    context,
    run: async () => {
      usage.registerUsageCommand(context, host)
      if (!command) throw new Error("usage command was not registered")
      await command.run()
    },
    runCommand: async (name: string) => {
      const entry = keyLayer?.commands?.find((c: { name: string }) => c.name === name)
      if (!entry) throw new Error(`command not registered: ${name}`)
      await entry.run()
    },
    getTree: () => tree,
    getRender: () => renderFn,
    close: () => closeCb?.(),
    timers,
    timerDelays,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout
    },
  }
}

describe("usage month view", () => {
  it("builds a month from a single raw-row scan and reuses it for the model totals", async () => {
    dbState.rawRows = [monthRow("opencode-go", "gpt-5", 100, 50, 0)]
    const h = makeHarness()
    try {
      await h.run()

      // One row scan + one root-session scan; no duplicate `queryUsage` scan of
      // the same month window.
      expect(dbState.rawRowCalls).toBe(1)
      expect(dbState.sessionCalls).toBe(1)
      expect(dbState.queryUsageCalls).toBe(0)

      const text = collectText(h.getTree()).join("")
      expect(text).toContain("opencode-go/gpt-5")
      expect(text).toContain("150 tokens")

      // Go reports $0 for real subscription usage: surface the note rather than
      // pretending the month was free/no-usage.
      expect(text).toContain("provider reported no cost")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("omits the $0 note when a provider reported a real cost", async () => {
    dbState.rawRows = [monthRow("anthropic", "claude", 100, 50, 0.25)]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")
      expect(text).not.toContain("provider reported no cost")
    } finally {
      h.close()
      h.restore()
    }
  })
})

describe("usage earliest timestamp", () => {
  it("reuses the cached earliest timestamp and skips the DB scan", async () => {
    cacheState.cachedEarliest = Date.UTC(2024, 0, 1)
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      await h.run()
      // The delayed onMount pass is the last timer registered by run().
      h.timers[h.timers.length - 1]()

      expect(dbState.earliestCalls).toBe(0)
      expect(cacheState.setEarliestCalls).toEqual([])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("reads and caches the earliest timestamp on a cold cache", async () => {
    cacheState.cachedEarliest = null
    dbState.earliest = Date.UTC(2023, 5, 1)
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      await h.run()
      h.timers[h.timers.length - 1]()

      expect(dbState.earliestCalls).toBe(1)
      expect(cacheState.setEarliestCalls).toEqual([Date.UTC(2023, 5, 1)])
    } finally {
      h.close()
      h.restore()
    }
  })
})

describe("usage trends lock", () => {
  async function withHarness(fn: (h: Harness) => void | Promise<void>) {
    const h = makeHarness()
    try {
      await fn(h)
    } finally {
      h.close()
      h.restore()
    }
  }

  it("shows follow mode by default and locks/unlocks with the l command", async () => {
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      await h.runCommand("usage.trends")

      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")
      expect(collectText(render()).join("")).toContain("following now")

      await h.runCommand("usage.toggleTrendsLock")
      expect(collectText((h.getRender()!)()).join("")).toContain("locked to period")

      await h.runCommand("usage.toggleTrendsLock")
      expect(collectText((h.getRender()!)()).join("")).toContain("following now")
    })
  })

  it("honors OPENCODE_MODEL_USAGE_TRENDS_MODE=lock on open", async () => {
    const previous = process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE
    process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE = "lock"
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    try {
      await withHarness(async (h) => {
        await h.run()
        await h.runCommand("usage.trends")
        const render = h.getRender()
        if (!render) throw new Error("render callback was not captured")
        expect(collectText(render()).join("")).toContain("locked to period")
      })
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE
      else process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE = previous
    }
  })

  it("advances the follow window with the live clock on every 30s tick", async () => {
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      await h.runCommand("usage.trends")
      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")

      render()
      expect(trendState.nowCalls.at(-1)).toBe(NOW)
      expect(collectText(render()).join("")).toContain("following now")

      const ticksBefore = h.timerDelays.filter((ms) => ms === 30_000).length
      expect(ticksBefore).toBeGreaterThanOrEqual(1)
      const tickIndex = h.timerDelays.indexOf(30_000)

      setSystemTime(new Date(NOW + 30_000))
      h.timers[tickIndex]()

      // The follow tick immediately reschedules itself for the next interval.
      expect(h.timerDelays.filter((ms) => ms === 30_000).length).toBe(ticksBefore + 1)

      render()
      expect(trendState.nowCalls.at(-1)).toBe(NOW + 30_000)
    })
  })

  it("freezes the lock anchor across ticks and snaps back to live on unlock", async () => {
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      await h.runCommand("usage.trends")
      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")
      render()
      expect(trendState.nowCalls.at(-1)).toBe(NOW)

      // Move the wall clock forward, then lock. No 30s tick fires here: the
      // toggle itself must reload against the instant lock was engaged.
      const anchor = NOW + 45_000
      setSystemTime(new Date(anchor))
      await h.runCommand("usage.toggleTrendsLock")
      render()
      expect(trendState.nowCalls.at(-1)).toBe(anchor)
      expect(collectText(render()).join("")).toContain("locked to period")

      // A later live tick moves the follow clock but must not move the anchor.
      setSystemTime(new Date(NOW + 300_000))
      const tickIndex = h.timerDelays.lastIndexOf(30_000)
      expect(tickIndex).toBeGreaterThanOrEqual(0)
      h.timers[tickIndex]()
      render()
      expect(trendState.nowCalls.at(-1)).toBe(anchor)
      expect(collectText(render()).join("")).toContain("locked to period")

      // Unlocking reloads immediately at the live clock, not the frozen anchor.
      await h.runCommand("usage.toggleTrendsLock")
      render()
      expect(trendState.nowCalls.at(-1)).toBe(NOW + 300_000)
      expect(collectText(render()).join("")).toContain("following now")
    })
  })
})

describe("usage overflow hints", () => {
  async function withHarness(fn: (h: Harness) => void | Promise<void>) {
    const h = makeHarness()
    try {
      await fn(h)
    } finally {
      h.close()
      h.restore()
    }
  }

  it("schedules a 50ms recheck after load, sort, trends, session view, and navigation", async () => {
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      // Run the delayed onMount pass so min-month offsets are populated and
      // the left-arrow is actually allowed to navigate to an older month.
      h.timers[h.timers.length - 1]()

      const count50 = () => h.timerDelays.filter((ms) => ms === 50).length
      const afterLoad = count50()
      // A content transition always measures again on the next tick.
      expect(afterLoad).toBeGreaterThanOrEqual(1)

      await h.runCommand("usage.toggleSort")
      expect(count50()).toBe(afterLoad + 1)

      await h.runCommand("usage.trends")
      expect(count50()).toBe(afterLoad + 2)

      await h.runCommand("usage.toggleSessionView")
      expect(count50()).toBe(afterLoad + 3)

      await h.runCommand("usage.navLeft")
      expect(count50()).toBe(afterLoad + 4)
    })
  })

  it("shows more-below from the measured scrollbox, not the model count", async () => {
    // One model row (the old heuristic required > 5 models) with tall content.
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      // Run the scheduled 50ms measurement with the ref installed.
      for (let i = 0; i < h.timerDelays.length; i++) {
        if (h.timerDelays[i] === 50) h.timers[i]()
      }

      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")
      expect(collectText(render()).join("")).toContain("▼ more below")
    })
  })

  it("hides more-below when the measured content fits", async () => {
    scrollDims.scrollHeight = 50
    scrollDims.clientHeight = 100
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    await withHarness(async (h) => {
      await h.run()
      for (let i = 0; i < h.timerDelays.length; i++) {
        if (h.timerDelays[i] === 50) h.timers[i]()
      }

      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")
      expect(collectText(render()).join("")).not.toContain("▼ more below")
    })
  })
})

describe("usage backfill queue", () => {
  it("drains one null-count month per tick instead of scanning them all at once", async () => {
    cacheState.cachedEarliest = Date.UTC(2024, 0, 1)
    cacheState.nullMonths = [
      { startMs: JUNE, endMs: JULY },
      { startMs: MAY, endMs: JUNE },
      { startMs: AUGUST, endMs: Date.UTC(2026, 8, 1) }, // future: must be skipped
    ]
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      await h.run()
      // Initial month view.
      expect(dbState.rawRowCalls).toBe(1)

      const timersBeforeBackfill = h.timers.length
      h.timers[h.timers.length - 1]() // delayed onMount: enqueue + start
      expect(dbState.rawRowCalls).toBe(1) // only scheduled, not scanned yet
      expect(h.timers.length).toBe(timersBeforeBackfill + 1)

      h.timers[h.timers.length - 1]() // June
      expect(dbState.rawRowCalls).toBe(2)
      expect(h.timers.length).toBe(timersBeforeBackfill + 2)

      h.timers[h.timers.length - 1]() // May
      expect(dbState.rawRowCalls).toBe(3)
      // The queue is now empty, so this tick does not schedule another.
      expect(h.timers.length).toBe(timersBeforeBackfill + 2)

      // The current month was built by the initial view, then June and May by
      // the queue; the future month was never scanned.
      expect(cacheState.updateCalls).toEqual([JULY, JUNE, MAY])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("skips months that end before the first usage row and future months", async () => {
    cacheState.cachedEarliest = JULY // first usage is this month
    cacheState.nullMonths = [
      { startMs: MAY, endMs: JUNE },
      { startMs: JUNE, endMs: JULY },
      { startMs: AUGUST, endMs: Date.UTC(2026, 8, 1) },
    ]
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      await h.run()
      const timersBefore = h.timers.length
      h.timers[h.timers.length - 1]() // delayed onMount

      // Nothing eligible → nothing queued, nothing scheduled, no extra scan.
      expect(h.timers.length).toBe(timersBefore)
      expect(dbState.rawRowCalls).toBe(1)
      expect(cacheState.updateCalls).toEqual([JULY])
    } finally {
      h.close()
      h.restore()
    }
  })
})
