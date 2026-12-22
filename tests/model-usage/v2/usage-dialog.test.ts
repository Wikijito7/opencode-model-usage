import { describe, it, expect, mock, beforeAll, beforeEach, afterAll, setSystemTime } from "bun:test"
import { computeUsageDataFromRows } from "@model-usage/usage-domain"
import { v2ModelTokenTotal } from "@model-usage/helpers/usage-accounting"
import type { RawUsageRow } from "@model-usage/db"
import type { LedgerHistoryResult, LedgerPeriodRequest } from "@model-usage/v2/ledger-history"

const NOW = Date.UTC(2026, 6, 15, 12)
const JULY = Date.UTC(2026, 6, 1)
const AUGUST = Date.UTC(2026, 7, 1)
const JUNE = Date.UTC(2026, 5, 1)

const ledgerState = {
  rows: [] as RawUsageRow[],
  previousTokens: null as number | null,
  requests: [] as LedgerPeriodRequest[],
  rescanCalls: [] as (boolean | undefined)[],
  mode: "ready" as "ready" | "indexing" | "unavailable" | "deferred",
  cachedRows: null as RawUsageRow[] | null,
  deferred: [] as ((result: LedgerHistoryResult | null) => void)[],
}
const trendState = { nowCalls: [] as number[] }

function readyResult(req: LedgerPeriodRequest, rows = ledgerState.rows): LedgerHistoryResult {
  const usage = computeUsageDataFromRows(rows, v2ModelTokenTotal)
  return {
    kind: "ready", usage, stats: { sessions: rows.length ? 1 : 0, messages: rows.length },
    previousTokens: ledgerState.previousTokens, earliestTs: Date.UTC(2024, 0, 1),
    trends: { values: [v2ModelTokenTotal(usage)], labels: [new Date(req.referenceNow).toISOString()], peakWeekday: null }, sessions: [],
  }
}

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
  usage = await import("@model-usage/v2/usage")
})

beforeEach(() => {
  setSystemTime(new Date(NOW))
  trendState.nowCalls = []
  scrollDims.scrollHeight = 1000
  scrollDims.scrollTop = 0
  ledgerState.rows = []
  ledgerState.previousTokens = null
  ledgerState.requests = []
  ledgerState.rescanCalls = []
  ledgerState.mode = "ready"
  ledgerState.cachedRows = null
  ledgerState.deferred = []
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
   * dialog paints its loading state before requesting worker data).
   */
  run: (opts?: { deferLoad?: boolean }) => Promise<void>
  runCommand: (name: string) => Promise<void>
  pressKey: (key: string) => Promise<void>
  getTree: () => unknown
  getRender: () => (() => unknown) | null
  /** Re-run the captured render callback so signals are re-read. */
  paint: () => void
  /** Fire the newest not-yet-fired timer with the given delay. */
  firePending: (ms: number) => void
  /** Delays of timers that were scheduled but never fired. */
  pendingDelays: () => number[]
  close: () => void
  notifyLedger: () => void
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
  /** Indices executed through `firePending` or canceled (direct calls are untracked). */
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
  const runCommand = async (name: string) => {
    const entry = keyLayer?.commands?.find((c: { name: string }) => c.name === name)
    if (!entry) throw new Error(`command not registered: ${name}`)
    await entry.run()
  }

  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    timers.push(cb)
    timerDelays.push(ms ?? 0)
    return timers.length
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id?: number) => {
    if (typeof id === "number") firedTimers.add(id - 1)
  }) as typeof clearTimeout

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

  let notify: ((ids: readonly string[] | null) => void) | undefined
  const client = {
    conversationModels: async () => null,
    cachedHistory(req: LedgerPeriodRequest) {
      if (!ledgerState.cachedRows) return null
      const current = ledgerState.cachedRows.filter((row) => row.time_created >= req.startMs && row.time_created < req.endMs)
      const result = readyResult(req, current)
      return result.kind === "ready" ? { ...result, refreshing: true as const } : null
    },
    async history(req: LedgerPeriodRequest): Promise<LedgerHistoryResult | null> {
      ledgerState.requests.push(req)
      trendState.nowCalls.push(req.referenceNow)
      if (ledgerState.mode === "unavailable") return null
      if (ledgerState.mode === "indexing") return { kind: "indexing" }
      if (ledgerState.mode === "deferred") return new Promise((resolve) => ledgerState.deferred.push(resolve))
      return readyResult(req, ledgerState.rows.filter((row) => row.time_created >= req.startMs && row.time_created < req.endMs))
    },
    rescan(force?: boolean) { ledgerState.rescanCalls.push(force) },
    subscribe(listener: (ids: readonly string[] | null) => void) {
      notify = listener
      return () => { notify = undefined }
    },
  }

  return {
    host,
    context,
    run: async (opts) => {
      usage.registerUsageCommand(context, host, client)
      if (!command) throw new Error("usage command was not registered")
      await command.run()
      if (opts?.deferLoad) return
      // First load is deferred one tick: run it and repaint with the result.
      firePending(0)
      await Promise.resolve()
      paint()
    },
    runCommand,
    pressKey: async (key) => {
      const binding = keyLayer?.bindings?.find((item: { key: string }) => item.key === key)
      if (!binding) throw new Error(`key not registered: ${key}`)
      await runCommand(binding.cmd)
    },
    getTree: () => tree,
    getRender: () => renderFn,
    paint,
    firePending,
    pendingDelays,
    close: () => closeCb?.(),
    notifyLedger: () => notify?.(null),
    timers,
    timerDelays,
    restore: () => {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    },
  }
}

describe("usage ledger requests", () => {
  it("paints a warm cached period before any worker response and keeps it visible during refresh", async () => {
    const h = makeHarness()
    ledgerState.mode = "deferred"
    ledgerState.cachedRows = [monthRow("cached", "model", 40, 20, 1)]
    try {
      await h.run({ deferLoad: true })
      expect(ledgerState.requests).toHaveLength(0)
      expect(collectText(h.getTree()).join("")).toContain("Total: 60 tokens ($1.00)")
      h.firePending(0)
      h.firePending(500)
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Total: 60 tokens ($1.00)")
      expect(collectText(h.getTree()).join("")).toContain("Updating usage")
      ledgerState.deferred[0](readyResult(ledgerState.requests[0], [monthRow("fresh", "model", 50, 20, 2)]))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Total: 70 tokens ($2.00)")
      expect(collectText(h.getTree()).join("")).not.toContain("Updating usage")
    } finally { h.close(); h.restore() }
  })

  it("renders fast results without showing a loading message", async () => {
    const h = makeHarness()
    ledgerState.rows = [monthRow("p", "m", 100, 50, 0.25)]
    try {
      await h.run({ deferLoad: true })
      expect(collectText(h.getTree()).join("")).not.toContain("Loading usage data")
      h.firePending(0)
      await Promise.resolve()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Total: 150 tokens ($0.25)")
      expect(collectText(h.getTree()).join("")).not.toContain("Loading usage data")
      expect(h.pendingDelays()).not.toContain(500)
    } finally { h.close(); h.restore() }
  })

  it("shows indexing only after the grace period and waits for complete totals", async () => {
    const h = makeHarness()
    ledgerState.mode = "indexing"
    ledgerState.rows = [monthRow("p", "m", 100, 50, 0.25)]
    try {
      await h.run({ deferLoad: true })
      expect(collectText(h.getTree()).join("")).not.toContain("Loading usage data")
      expect(ledgerState.requests).toHaveLength(0)
      h.firePending(0)
      await Promise.resolve()
      h.paint()
      expect(ledgerState.requests[0]).toMatchObject({ startMs: JULY, endMs: AUGUST, previousStartMs: JUNE })
      expect(collectText(h.getTree()).join("")).not.toContain("Indexing usage history")
      h.firePending(500)
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Indexing usage history")
      expect(collectText(h.getTree()).join("")).not.toContain("Total:")

      ledgerState.mode = "ready"
      h.notifyLedger()
      h.firePending(100)
      await Promise.resolve()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Total: 150 tokens ($0.25)")
      expect(collectText(h.getTree()).join("")).not.toContain("Indexing usage history")
    } finally { h.close(); h.restore() }
  })

  it("shows an unavailable worker error instead of loading forever", async () => {
    const h = makeHarness()
    ledgerState.mode = "unavailable"
    try {
      await h.run()
      expect(collectText(h.getTree()).join("")).toContain("usage ledger is unavailable")
    } finally { h.close(); h.restore() }
  })

  it("switches to weekly and daily totals only once, skipping cached and indexing previews", async () => {
    ledgerState.rows = [monthRow("initial", "model", 100, 50, 0)]
    const h = makeHarness()
    try {
      await h.run()
      ledgerState.mode = "deferred"
      ledgerState.cachedRows = ledgerState.rows
      async function reply(result: LedgerHistoryResult) {
        ledgerState.deferred.shift()!(result)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      }
      let previous = "Total: 150 tokens"
      for (const [gran, title, tokens] of [["week", "weekly", 80], ["day", "daily", 30]] as const) {
        await h.runCommand("usage.toggleMode")
        const request = ledgerState.requests.at(-1)!
        expect(request.granularity).toBe(gran)
        const assertPrevious = () => {
          h.paint()
          const text = collectText(h.getTree()).join("")
          expect(text).toContain(previous)
          expect(text).not.toContain(`Usage / ${title}`)
        }
        assertPrevious()
        const preview = readyResult(request, [monthRow("provisional", "model", 900, 0, 0)])
        if (preview.kind !== "ready") throw new Error("Expected a preview")
        await reply({ ...preview, refreshing: true })
        assertPrevious()
        h.notifyLedger()
        h.firePending(100)
        await reply(readyResult(request, [monthRow("settled", "model", tokens, 0, 0)]))
        h.paint()
        previous = `Total: ${tokens} tokens`
        const text = collectText(h.getTree()).join("")
        expect(text).toContain(`Usage / ${title}`)
        expect(text).toContain(previous)
        expect(text).not.toContain("900 tokens")
      }
    } finally { h.close(); h.restore() }
  })

  it("acknowledges a second mode key during an update and skips the superseded mode", async () => {
    ledgerState.rows = [monthRow("initial", "model", 150, 0, 0)]
    const h = makeHarness()
    try {
      await h.run()
      ledgerState.mode = "deferred"
      await h.pressKey("m")
      expect(ledgerState.requests.at(-1)?.granularity).toBe("week")
      h.firePending(500)
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Updating weekly usage…")

      await h.pressKey("m")
      expect(ledgerState.requests.at(-1)?.granularity).toBe("day")
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Updating daily usage…")
      expect(collectText(h.getTree()).join("")).toContain("Total: 150 tokens")

      ledgerState.deferred[0](readyResult(ledgerState.requests[1], [monthRow("week", "model", 80, 0, 0)]))
      ledgerState.deferred[1](readyResult(ledgerState.requests[2], [monthRow("day", "model", 30, 0, 0)]))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      h.paint()
      const text = collectText(h.getTree()).join("")
      expect(text).toContain("Usage / daily")
      expect(text).toContain("Total: 30 tokens")
      expect(text).not.toContain("Updating")
    } finally { h.close(); h.restore() }
  })

  it("ignores a stale response after navigating to a different period", async () => {
    const h = makeHarness()
    ledgerState.rows = [monthRow("initial", "model", 100, 50, 0)]
    try {
      await h.run()
      ledgerState.mode = "deferred"
      await h.runCommand("usage.reload")
      await h.runCommand("usage.navLeft")
      expect(ledgerState.rescanCalls).toEqual([undefined, true])
      const newer = ledgerState.requests.at(-1)!
      expect(newer.startMs).toBe(JUNE)
      h.firePending(500)
      h.paint()
      const updating = collectText(h.getTree()).join("")
      expect(updating).toContain("Jul")
      expect(updating).toContain("Total: 150 tokens")
      expect(updating).toContain("Updating usage")
      expect(updating).not.toContain("Loading usage data")
      ledgerState.deferred[1](readyResult(newer, [monthRow("new", "model", 20, 10, 0)]))
      await Promise.resolve()
      ledgerState.deferred[0](readyResult(ledgerState.requests[1], [monthRow("old", "model", 900, 0, 0)]))
      await Promise.resolve()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Jun")
      expect(collectText(h.getTree()).join("")).toContain("Total: 30 tokens")
      expect(collectText(h.getTree()).join("")).not.toContain("900 tokens")
    } finally { h.close(); h.restore() }
  })
})

describe("usage month view", () => {
  it("omits the $0 note when a provider reported a real cost", async () => {
    ledgerState.rows = [monthRow("anthropic", "claude", 100, 50, 0.25)]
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
  it("uses the sidebar total and keeps cache reads on their own line", async () => {
    ledgerState.rows = [
      monthRow("opencode-go", "gpt-5", 100, 50, 0, { cacheRead: 300, cacheWrite: 20, reasoning: 10 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      expect(text).toContain("Total: 180 tokens")
      expect(text).not.toContain("Total: 470 tokens")

      // Every component has its own line.
      expect(text).toMatch(/Non-cached input:\s+100 tokens/)
      expect(text).toMatch(/Visible output:\s+50 tokens/)
      expect(text).toMatch(/Reasoning:\s+10 tokens/)
      expect(text).toMatch(/Cached read:\s+300 tokens/)
      expect(text).toMatch(/Cache write:\s+20 tokens/)

      expect(text).not.toContain("Total incl. cache:")

      // Keep the existing component layout under the corrected headline.
      assertLinesInOrder(collectText(h.getTree()), [
        "Total:",
        "Non-cached input:",
        "Visible output:",
        "Reasoning:",
        "Cached read:",
        "Cache write:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the period Δ inline using the same basis for both periods", async () => {
    ledgerState.previousTokens = 125
    ledgerState.rows = [monthRow("anthropic", "claude", 100, 50, 0.25, { cacheWrite: 20, reasoning: 5 })]
    const h = makeHarness()
    try {
      await h.run()
      const lines = collectText(h.getTree())
      const text = lines.join("")

      // 175 versus 125; the prior period's cache reads aren't in the comparison.
      expect(text).toContain("Total: 175 tokens ($0.25)  ▲ +40%")
      // It is not promoted to its own standalone line.
      expect(text).not.toContain("Δ vs previous:")

      assertLinesInOrder(lines, [
        "Total:",
        "Cache write:",
        "on pace:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the on-pace projection after the token breakdown", async () => {
    ledgerState.rows = [
      monthRow("anthropic", "claude", 100, 50, 0.25),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const lines = collectText(h.getTree())
      const text = lines.join("")

      // Current month at NOW (15 July 2026): 0.25 / 15 * 31 ≈ 0.52.
      expect(text).toContain("on pace: $0.52 by end of month")

      assertLinesInOrder(lines, [
        "Total:",
        "Cache write:",
        "on pace:",
      ])
    } finally {
      h.close()
      h.restore()
    }
  })

  it("shows the realistic billed total without the cache read inflation", async () => {
    ledgerState.rows = [
      monthRow("opencode-go", "gpt-5", 11_000_000, 800_000, 0, { cacheRead: 310_000_000, cacheWrite: 2_000_000 }),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      expect(text).toContain("Total: 13,800,000 tokens")
      expect(text).not.toContain("Total: 323,800,000 tokens")
      expect(text).toMatch(/Cached read:\s+310,000,000 tokens/)
    } finally {
      h.close()
      h.restore()
    }
  })

  it("keeps the provider-reported $ figure on the billed Total line", async () => {
    ledgerState.rows = [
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
      expect(text).toMatch(/Cached read:\s+300 tokens/)
    } finally {
      h.close()
      h.restore()
    }
  })

  it("sorts and shares model rows using input, output, cache write and reasoning", async () => {
    ledgerState.rows = [
      monthRow("a", "m1", 100, 50, 0, { cacheRead: 300, cacheWrite: 20, reasoning: 10 }),
      monthRow("b", "m2", 150, 70, 0),
    ]
    const h = makeHarness()
    try {
      await h.run()
      const text = collectText(h.getTree()).join("")

      expect(text).toContain("Total: 400 tokens")
      expect(text).toContain("220 tokens (55.0%)")
      expect(text).toContain("180 tokens (45.0%)")
      expect(text.indexOf("b/m2")).toBeLessThan(text.indexOf("a/m1"))
      expect(text).toContain("reported $0")
      expect(text).not.toContain("· free")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("renders the ↑◎✎✦↓ per-model breakdown", async () => {
    ledgerState.rows = [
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
    ledgerState.rows = [monthRow("p", "m", 1, 1, 0)]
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
