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

const backendState = {
  /** The handle the deferred open returns. `null` simulates an unreadable DB. */
  openResult: { db: { close: () => {} } as { close: () => void } | null, error: null as string | null },
  openCalls: 0,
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
  openUsageDatabase: () => {
    backendState.openCalls++
    return backendState.openResult
  },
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

/**
 * The mocked renderer re-runs the dialog render callback on every paint, while
 * a real Solid component mounts exactly once. Mount callbacks are therefore
 * only honored during a component's first paint (the harness owns the flag), so
 * a re-paint used to read updated text does not schedule a second data load
 * (which would pollute the timer assertions).
 */
const solidMockState = { allowMount: false }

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
    onMount: (fn: () => void) => {
      if (!solidMockState.allowMount) return
      fn()
    },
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

  backendState.openResult = { db: { close: () => {} }, error: null }
  backendState.openCalls = 0
  solidMockState.allowMount = false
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

/**
 * Assert that the collected text chunks contain each needle and that the
 * needles appear in the given relative order. Used for the summary line order,
 * which is aligned with the sidebar's short-label order.
 */
function assertLinesInOrder(lines: string[], needles: string[]) {
  const positions = needles.map((needle) => {
    const index = lines.findIndex((line) => line.includes(needle))
    expect(index).toBeGreaterThanOrEqual(0)
    return index
  })
  for (let i = 1; i < positions.length; i++) {
    expect(positions[i]).toBeGreaterThan(positions[i - 1])
  }
}

function monthRow(
  providerID: string,
  modelID: string,
  input: number,
  output: number,
  cost: number,
  extras: { cacheRead?: number; cacheWrite?: number; reasoning?: number } = {},
) {
  return {
    time_created: Date.UTC(2026, 6, 10),
    provider_id: providerID,
    model_id: modelID,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: extras.cacheRead ?? 0,
    cache_write_tokens: extras.cacheWrite ?? 0,
    reasoning_tokens: extras.reasoning ?? 0,
    cost,
  }
}

interface Harness {
  host: any
  context: any
  /**
   * Open the dialog. By default this also runs the deferred first load (the
   * dialog paints its loading state, then the next tick opens SQLite and
   * queries); pass `{ deferLoad: true }` to inspect that pre-load paint.
   */
  run: (opts?: { deferLoad?: boolean }) => Promise<void>
  runCommand: (name: string) => Promise<void>
  getTree: () => unknown
  getRender: () => (() => unknown) | null
  /** Re-run the captured render callback so signals are re-read. */
  paint: () => void
  /** Fire the newest not-yet-fired timer with the given delay. */
  firePending: (ms: number) => void
  /** Delays of timers that were scheduled but never fired. */
  pendingDelays: () => number[]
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
  /** Indices already executed through `firePending` (direct calls are untracked). */
  const firedTimers = new Set<number>()
  let firstPaint = true
  const paint = () => {
    if (!renderFn) throw new Error("render callback was not captured")
    // Mount callbacks belong to the first paint only (see `solidMockState`).
    solidMockState.allowMount = firstPaint
    try {
      tree = renderFn()
    } finally {
      solidMockState.allowMount = false
      firstPaint = false
    }
  }
  const firePending = (ms: number) => {
    for (let i = timers.length - 1; i >= 0; i--) {
      if (timerDelays[i] === ms && !firedTimers.has(i)) {
        firedTimers.add(i)
        timers[i]()
        return
      }
    }
    throw new Error(`no pending ${ms}ms timer`)
  }
  const pendingDelays = () => timerDelays.filter((_, i) => !firedTimers.has(i))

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
        closeCb = onClose ?? null
        paint()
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
    run: async (opts) => {
      usage.registerUsageCommand(context, host)
      if (!command) throw new Error("usage command was not registered")
      await command.run()
      if (opts?.deferLoad) return
      // First load is deferred one tick: run it and repaint with the result.
      firePending(0)
      paint()
    },
    runCommand: async (name: string) => {
      const entry = keyLayer?.commands?.find((c: { name: string }) => c.name === name)
      if (!entry) throw new Error(`command not registered: ${name}`)
      await entry.run()
    },
    getTree: () => tree,
    getRender: () => renderFn,
    paint,
    firePending,
    pendingDelays,
    close: () => closeCb?.(),
    timers,
    timerDelays,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout
    },
  }
}

describe("usage deferred first load", () => {
  it("paints the loading state before the DB is opened and the first scan runs", async () => {
    dbState.rawRows = [monthRow("anthropic", "claude", 100, 50, 0.25)]
    const h = makeHarness()
    try {
      await h.run({ deferLoad: true })

      // Paint-first: the dialog is visible with no database work done yet.
      expect(collectText(h.getTree()).join("")).toContain("Loading usage data")
      expect(backendState.openCalls).toBe(0)
      expect(dbState.rawRowCalls).toBe(0)
      expect(h.pendingDelays()).toContain(0)

      // The deferred tick opens the DB, scans once and repaints with totals.
      h.firePending(0)
      h.paint()

      expect(backendState.openCalls).toBe(1)
      expect(dbState.rawRowCalls).toBe(1)
      const text = collectText(h.getTree()).join("")
      expect(text).not.toContain("Loading usage data")
      expect(text).toContain("Total: 150 tokens ($0.25)")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("surfaces an open failure from the deferred tick instead of loading forever", async () => {
    backendState.openResult = { db: null, error: "disk on fire" }
    dbState.rawRows = [monthRow("anthropic", "claude", 100, 50, 0.25)]
    const h = makeHarness()
    try {
      await h.run({ deferLoad: true })
      expect(collectText(h.getTree()).join("")).toContain("Loading usage data")
      expect(backendState.openCalls).toBe(0)

      h.firePending(0)
      h.paint()

      expect(backendState.openCalls).toBe(1)
      expect(dbState.rawRowCalls).toBe(0)
      const text = collectText(h.getTree()).join("")
      expect(text).toContain("Error Fetching Usage")
      expect(text).toContain("disk on fire")
      expect(text).not.toContain("Loading usage data")
    } finally {
      h.close()
      h.restore()
    }
  })
})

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

describe("usage total accounting", () => {
  it("shows the billed Total and a separate cache-inclusive Σ reconciliation line", async () => {
    dbState.rawRows = [
      monthRow("opencode-go", "gpt-5", 100, 50, 0, { cacheRead: 300, cacheWrite: 20, reasoning: 10 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      // Billed Total: input + output only.
      expect(text).toContain("Total: 150 tokens")
      expect(text).not.toContain("Total: 470 tokens")

      // Every component has its own line.
      expect(text).toMatch(/Billed input:\s+100 tokens/)
      expect(text).toMatch(/Billed output:\s+50 tokens/)
      expect(text).toMatch(/Reasoning:\s+10 tokens/)
      expect(text).toMatch(/Cached read:\s+300 tokens/)
      expect(text).toMatch(/Cache write:\s+20 tokens/)

      // Secondary Σ line reconciles the raw cache-inclusive total the model
      // rows sum to (100 + 50 + 300 + 20 = 470).
      expect(text).toContain("Σ Total incl. cache: 470 tokens")

      // User-priority order: billed Total first, then its breakdown in
      // sidebar order (↑ billed input, ↓ billed output, ✦ reasoning, ◎ cached
      // read, ✎ cache write), then the Σ reconciliation line.
      assertLinesInOrder(collectText(h.getTree()), [
        "Total:",
        "Billed input:",
        "Billed output:",
        "Reasoning:",
        "Cached read:",
        "Cache write:",
        "Total incl. cache:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the period Δ inline on the billed Total line", async () => {
    // Previous month's billed total (50 + 50 = 100) so the delta is real:
    // current July billed 150 vs previous 100 → +50%.
    cacheState.monthCache.set(JUNE, {
      startMs: JUNE,
      endMs: JULY,
      inputTokens: 50,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0,
      messageCount: 5,
      sessionCount: 1,
      change: null,
      lastUpdated: NOW,
      weeks: null,
      days: null,
      models: [],
    })
    dbState.rawRows = [monthRow("anthropic", "claude", 100, 50, 0.25)]
    const h = makeHarness()
    try {
      await h.run()
      const lines = collectText(h.getTree())
      const text = lines.join("")

      // The delta is appended to the billed Total itself (right side), so the
      // main Total line is exact: token count, provider cost and period change.
      expect(text).toContain("Total: 150 tokens ($0.25)  ▲ +50%")
      // It is not promoted to its own standalone line.
      expect(text).not.toContain("Δ vs previous:")

      assertLinesInOrder(lines, [
        "Total:",
        "Cache write:",
        "Total incl. cache:",
        "on pace:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the on-pace projection after the Σ reconciliation line", async () => {
    dbState.rawRows = [
      monthRow("anthropic", "claude", 100, 50, 0.25),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const lines = collectText(h.getTree())
      const text = lines.join("")

      // Current month at NOW (15 July 2026): 0.25 / 15 * 31 ≈ 0.52.
      expect(text).toContain("on pace: $0.52 by end of month")

      // The projection is the last summary line, below the Σ reconciliation.
      assertLinesInOrder(lines, [
        "Total:",
        "Total incl. cache:",
        "on pace:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("shows the realistic billed total without the cache read inflation", async () => {
    dbState.rawRows = [
      monthRow("opencode-go", "gpt-5", 11_000_000, 800_000, 0, { cacheRead: 310_000_000, cacheWrite: 2_000_000 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      expect(text).toContain("Total: 11,800,000 tokens")
      expect(text).not.toContain("Total: 323,800,000 tokens")
      expect(text).toContain("Σ Total incl. cache: 323,800,000 tokens")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("keeps the provider-reported $ figure on the billed Total line", async () => {
    dbState.rawRows = [
      monthRow("anthropic", "claude", 100, 50, 0.25, { cacheRead: 300 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      // No cached previous period → no delta suffix; the main Total stays
      // exactly token count + provider cost.
      expect(text).toContain("Total: 150 tokens ($0.25)")
      expect(text).not.toContain("▲")
      expect(text).not.toContain("▼")
      expect(text).toContain("Σ Total incl. cache: 450 tokens")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("computes per-model shares against the raw cache-inclusive denominator", async () => {
    dbState.rawRows = [
      // Raw 450 (billed 150), cache-heavy.
      monthRow("a", "m1", 100, 50, 0, { cacheRead: 300 }),
      // Raw 75 (billed 75), no cache.
      monthRow("b", "m2", 50, 25, 0),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      // Rows report raw token counts, so the share base must include cache:
      // 450 / 525 ≈ 85.7% and 75 / 525 ≈ 14.3%.
      expect(text).toContain("450 tokens (85.7%)")
      expect(text).toContain("75 tokens (14.3%)")

      // The billed denominator would wrongly produce these.
      expect(text).not.toContain("66.7%")
      expect(text).not.toContain("33.3%")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the ↑◎✎✦↓ per-model breakdown", async () => {
    dbState.rawRows = [
      monthRow("p", "m", 100, 50, 0, { cacheRead: 300, cacheWrite: 20, reasoning: 10 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      // Billed input, cached read, cache write, reasoning, output.
      expect(text).toContain("↑ 100  ◎ 300  ✎ 20  ✦ 10  ↓ 50")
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
      // `run()` flushes the deferred first load, which reads the cache.
      await h.run()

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
      expect(collectText(render()).join("")).toContain("· Live")

      await h.runCommand("usage.toggleTrendsLock")
      expect(collectText((h.getRender()!)()).join("")).toContain("Pinned to viewed period")

      await h.runCommand("usage.toggleTrendsLock")
      expect(collectText((h.getRender()!)()).join("")).toContain("· Live")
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
        expect(collectText(render()).join("")).toContain("Pinned to viewed period")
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
      expect(collectText(render()).join("")).toContain("· Live")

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
      expect(collectText(render()).join("")).toContain("Pinned to viewed period")

      // A later live tick moves the follow clock but must not move the anchor.
      setSystemTime(new Date(NOW + 300_000))
      const tickIndex = h.timerDelays.lastIndexOf(30_000)
      expect(tickIndex).toBeGreaterThanOrEqual(0)
      h.timers[tickIndex]()
      render()
      expect(trendState.nowCalls.at(-1)).toBe(anchor)
      expect(collectText(render()).join("")).toContain("Pinned to viewed period")

      // Unlocking reloads immediately at the live clock, not the frozen anchor.
      await h.runCommand("usage.toggleTrendsLock")
      render()
      expect(trendState.nowCalls.at(-1)).toBe(NOW + 300_000)
      expect(collectText(render()).join("")).toContain("· Live")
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
      // `run()` flushes the deferred first load, which also populates the
      // min-month offsets so the left arrow can navigate to an older month.
      await h.run()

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
      // The initial deferred load builds July and queues the first stale month
      // without scanning it.
      await h.run()
      expect(dbState.rawRowCalls).toBe(1)
      expect(cacheState.updateCalls).toEqual([JULY])

      h.firePending(0) // June
      expect(dbState.rawRowCalls).toBe(2)
      expect(cacheState.updateCalls).toEqual([JULY, JUNE])

      h.firePending(0) // May
      expect(dbState.rawRowCalls).toBe(3)

      // The queue is now empty: a third tick has nothing to run.
      expect(() => h.firePending(0)).toThrow()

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

      // Nothing eligible → nothing queued or scheduled, no extra scan. (The
      // deferred first load consumed the only 0 ms tick.)
      expect(h.pendingDelays()).not.toContain(0)
      expect(dbState.rawRowCalls).toBe(1)
      expect(cacheState.updateCalls).toEqual([JULY])
    } finally {
      h.close()
      h.restore()
    }
  })
})

describe("usage accounting stale rescan", () => {
  const ACCOUNTING_VERSION = 1
  const TODAY = Date.UTC(2026, 6, 15)

  function cachedPeriod(startMs: number, endMs: number, patch: Record<string, unknown> = {}) {
    return {
      startMs,
      endMs,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCost: 0,
      messageCount: 10,
      sessionCount: 2,
      change: null,
      lastUpdated: NOW,
      weeks: null,
      days: null,
      models: [],
      ...patch,
    }
  }

  function cachedMonth(startMs: number, patch: Record<string, unknown> = {}) {
    const d = new Date(startMs)
    const endMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
    return cachedPeriod(startMs, endMs, patch)
  }

  it("paints a stale closed month immediately, then rescans it in the background", async () => {
    // A month aggregated by an older accounting model: huge cache-inclusive
    // totals and no stamp. It must be painted as-is (no loading flash) while a
    // recompute is queued for the next tick.
    cacheState.monthCache.set(
      JULY,
      cachedMonth(JULY, { inputTokens: 999_999, outputTokens: 0, lastUpdated: NOW }),
    )
    dbState.rawRows = [monthRow("opencode-go", "gpt-5", 100, 50, 0)]
    const h = makeHarness()
    try {
      await h.run()

      // First paint uses the stale cached split, without touching the DB.
      expect(collectText(h.getTree()).join("")).toContain("Total: 999,999 tokens")
      expect(dbState.rawRowCalls).toBe(0)
      expect(h.pendingDelays()).toContain(0)

      // The background refresh lands on the next tick.
      h.firePending(0)

      expect(dbState.rawRowCalls).toBe(1)
      expect(cacheState.updateCalls).toContain(JULY)
      const render = h.getRender()
      if (!render) throw new Error("render callback was not captured")
      expect(collectText(render()).join("")).toContain("Total: 150 tokens")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("queues accounting-stale months even when their counts are present", async () => {
    // Counts are non-null, so `findNullCountMonths` would miss these months;
    // the accounting stamp is the only signal that they need a rebuild.
    cacheState.cachedMonths = {
      [String(JUNE)]: cachedMonth(JUNE),
    }
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      // Initial load builds July and queues June without scanning it yet.
      await h.run()
      expect(cacheState.updateCalls).toEqual([JULY])
      expect(dbState.rawRowCalls).toBe(1)

      h.firePending(0) // June rebuild
      expect(dbState.rawRowCalls).toBe(2)
      expect(cacheState.updateCalls).toEqual([JULY, JUNE])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("does not rescan months already stamped with the current accounting version", async () => {
    cacheState.cachedMonths = {
      [String(JUNE)]: cachedMonth(JUNE, { accountingVersion: ACCOUNTING_VERSION }),
    }
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      await h.run()

      // Nothing eligible → nothing queued or scheduled, no extra scan.
      expect(h.pendingDelays()).not.toContain(0)
      expect(dbState.rawRowCalls).toBe(1)
      expect(cacheState.updateCalls).toEqual([JULY])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("scans a month once when it is both null-count and accounting-stale", async () => {
    // The queue unions both stale sources; the same month must not be scanned
    // twice (or scheduled twice) just because it matches both predicates.
    cacheState.nullMonths = [{ startMs: JUNE, endMs: JULY }]
    cacheState.cachedMonths = {
      [String(JUNE)]: cachedMonth(JUNE, { messageCount: null, sessionCount: null }),
    }
    dbState.rawRows = [monthRow("p", "m", 1, 1, 0)]
    const h = makeHarness()
    try {
      // Initial load builds July and queues the single June rebuild.
      await h.run()
      h.firePending(0) // June rebuild

      expect(dbState.rawRowCalls).toBe(2) // July + one June scan
      expect(cacheState.updateCalls).toEqual([JULY, JUNE])
      expect(() => h.firePending(0)).toThrow() // deduped: nothing else queued
    } finally {
      h.close()
      h.restore()
    }
  })

  it("paints a stale day period derived from an unstamped period, then refreshes", async () => {
    // Month itself is current, but one of its cached days predates the
    // accounting model. A day view must paint that stale value and queue a
    // rebuild instead of showing it as final.
    cacheState.monthCache.set(
      JULY,
      cachedMonth(JULY, {
        accountingVersion: ACCOUNTING_VERSION,
        days: [cachedPeriod(TODAY, TODAY + 86_400_000, { inputTokens: 777_777, outputTokens: 0 })],
      }),
    )
    dbState.rawRows = [monthRow("p", "m", 100, 50, 0)]
    const h = makeHarness()
    try {
      await h.run()
      await h.runCommand("usage.toggleMode") // month → week
      await h.runCommand("usage.toggleMode") // week → day

      const staleRender = h.getRender()
      if (!staleRender) throw new Error("render callback was not captured")
      expect(collectText(staleRender()).join("")).toContain("Total: 777,777 tokens")

      h.firePending(0) // background day rebuild
      const freshRender = h.getRender()
      if (!freshRender) throw new Error("render callback was not captured")
      expect(collectText(freshRender()).join("")).toContain("Total: 150 tokens")
    } finally {
      h.close()
      h.restore()
    }
  })
})
