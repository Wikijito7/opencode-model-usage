import { describe, it, expect, beforeAll, beforeEach, afterEach, mock, spyOn } from "bun:test"
import { join } from "node:path"

/**
 * Setup-wiring tests for the v2 TUI entrypoint.
 *
 * The entrypoint has no logic of its own beyond ordering: enable the worker and
 * the aggregate/cache stores on setup, then seed OFF the paint path. The seed is
 * the one-time whole-history pass over OpenCode's database, so its two timing
 * contracts matter:
 *
 *   - nothing heavy runs on the setup tick: warm + seed are deferred to a
 *     `setTimeout(..., 0)`;
 *   - when the worker cannot take the seed (`requestSidebarAggregatesSeed`
 *     returns `false` or throws), the synchronous seed is deferred a further
 *     1.5 s instead of blocking that idle tick.
 *
 * Every dependency is mocked (host, sidebar component, commands, aggregate
 * store, worker transport), so no SolidJS renderer, SQLite handle, or real
 * worker is created. Timers are captured instead of awaited.
 */

const root = join(import.meta.dir, "..", "..", "..", "..", "model-usage")

const calls = {
  enableWorker: 0,
  warmWorker: 0,
  seeds: [] as unknown[][],
  cache: [] as unknown[],
  aggregates: [] as Array<Record<string, unknown>>,
  warmAggregates: 0,
  disableAggregates: 0,
  records: [] as unknown[][],
  registerUsage: 0,
  registerAnalyze: 0,
}

let seedResult = true
let seedThrows = false

type TuiPlugin = { setup(context: unknown): () => void }
let plugin: TuiPlugin

/**
 * Register every dependency at hook time (not module load).
 *
 * `bun test` keeps one module registry for the whole process, and earlier
 * suites already mock some of these paths with partial factories. Registering
 * here — immediately before the dynamic import — makes this file's mocks the
 * effective ones, and the `?real` copies keep the full export surface so later
 * files that import these modules are not broken.
 */
function installMocks(): void {
  const realFamily = require(join(root, "v2", "family-data.ts") + "?real-tui") as Record<string, unknown>
  const realCache = require(join(root, "v2", "sidebar-cache.ts") + "?real-tui") as Record<string, unknown>
  const realAggregates = require(join(root, "v2", "sidebar-aggregates.ts") + "?real-tui") as Record<string, unknown>

  mock.module("@opencode/plugin/tui", () => ({
    Plugin: { define: (config: unknown) => config },
  }))
  mock.module("@opentui/solid/jsx-runtime", () => ({
    jsx: () => null,
    jsxs: () => null,
    Fragment: Symbol("fragment"),
  }))
  mock.module("@opentui/solid/jsx-dev-runtime", () => ({
    jsxDEV: () => null,
    Fragment: Symbol("fragment"),
  }))
  mock.module(join(root, "wlib", "src", "host", "v2.ts"), () => ({
    createV2Host: () => ({ adapter: true }),
  }))
  mock.module(join(root, "v2", "sidebar-data.tsx"), () => ({
    default: () => null,
  }))
  mock.module(join(root, "v2", "usage.tsx"), () => ({
    registerUsageCommand: () => {
      calls.registerUsage += 1
    },
  }))
  mock.module(join(root, "v2", "analyze.tsx"), () => ({
    registerAnalyzeCommand: () => {
      calls.registerAnalyze += 1
    },
  }))
  mock.module(join(root, "v2", "family-data.ts"), () => ({
    ...realFamily,
    enableFamilyUsageWorker: () => {
      calls.enableWorker += 1
    },
    warmFamilyUsageWorker: () => {
      calls.warmWorker += 1
    },
    requestSidebarAggregatesSeed: (...args: unknown[]) => {
      calls.seeds.push(args)
      if (seedThrows) throw new Error("worker unavailable")
      return seedResult
    },
  }))
  mock.module(join(root, "v2", "sidebar-cache.ts"), () => ({
    ...realCache,
    enableSidebarCache: (options: unknown) => {
      calls.cache.push(options)
    },
  }))
  mock.module(join(root, "v2", "sidebar-aggregates.ts"), () => ({
    ...realAggregates,
    sidebarAggregatesDir: () => "/virtual/cache",
    sidebarAggregatesFilePath: () => "/virtual/cache/sidebar-aggregates.db",
    enableSidebarAggregates: (options: Record<string, unknown>) => {
      calls.aggregates.push(options)
    },
    disableSidebarAggregates: () => {
      calls.disableAggregates += 1
    },
    warmSidebarAggregates: () => {
      calls.warmAggregates += 1
      return true
    },
    recordSessionCreated: (...args: unknown[]) => {
      calls.records.push(["created", ...args])
    },
    recordStepModel: (...args: unknown[]) => {
      calls.records.push(["step", ...args])
    },
    recordSessionUsage: (...args: unknown[]) => {
      calls.records.push(["usage", ...args])
    },
    forgetSession: (...args: unknown[]) => {
      calls.records.push(["deleted", ...args])
    },
  }))
}

beforeAll(async () => {
  installMocks()
  const module = (await import(join(root, "tui.tsx") + "?tui-setup")) as { default: TuiPlugin }
  plugin = module.default
})

// ─── Timer capture ──────────────────────────────────────────────────────────

interface CapturedTimer {
  fn: () => void
  ms: number
}

let timers: CapturedTimer[] = []
let timeoutSpy: ReturnType<typeof spyOn> | null = null

function installTimers(): void {
  timers = []
  timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    timers.push({ fn, ms: ms ?? 0 })
    return timers.length as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
}

function fireTimer(index: number): void {
  const timer = timers[index]
  if (!timer) throw new Error(`no timer at index ${index}`)
  timer.fn()
}

function resetCalls(): void {
  calls.enableWorker = 0
  calls.warmWorker = 0
  calls.seeds = []
  calls.cache = []
  calls.aggregates = []
  calls.warmAggregates = 0
  calls.disableAggregates = 0
  calls.records = []
  calls.registerUsage = 0
  calls.registerAnalyze = 0
  seedResult = true
  seedThrows = false
}

beforeEach(() => {
  resetCalls()
})

afterEach(() => {
  if (timeoutSpy) {
    timeoutSpy.mockRestore()
    timeoutSpy = null
  }
  timers = []
})

// ─── Fake host context ──────────────────────────────────────────────────────

interface FakeContext {
  context: {
    ui: { slot: (entry: unknown) => void }
    data: {
      on: (event: string, cb: (event: unknown) => void) => () => void
      session: { root: (sessionID: string) => string }
    }
  }
  handlers: Map<string, (event: unknown) => void>
  offs: string[]
}

function makeContext(resolveRoot?: (sessionID: string) => string): FakeContext {
  const handlers = new Map<string, (event: unknown) => void>()
  const offs: string[] = []
  const context: FakeContext["context"] = {
    ui: { slot: () => {} },
    data: {
      on: (event, cb) => {
        handlers.set(event, cb)
        return () => offs.push(event)
      },
      session: {
        root: resolveRoot ?? ((sessionID: string) => `root-of-${sessionID}`),
      },
    },
  }
  return { context, handlers, offs }
}

// ─── Setup wiring ───────────────────────────────────────────────────────────

describe("tui setup wiring", () => {
  it("enables the worker, cache and aggregate store before deferring anything heavy", () => {
    installTimers()
    const { context } = makeContext()

    plugin.setup(context)

    expect(calls.enableWorker).toBe(1)
    expect(calls.cache).toEqual([{ filePath: "/virtual/cache/.sidebar-cache.json" }])
    expect(calls.aggregates).toHaveLength(1)
    expect(calls.aggregates[0]).toMatchObject({
      dbPath: "/virtual/cache/sidebar-aggregates.db",
    })
    expect(calls.registerUsage).toBe(1)
    expect(calls.registerAnalyze).toBe(1)

    // Heavy work is deferred: the first tick is the only timer, and neither the
    // worker warm nor the seed has run yet.
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(0)
    expect(calls.warmWorker).toBe(0)
    expect(calls.seeds).toHaveLength(0)
    expect(calls.warmAggregates).toBe(0)
  })

  it("resolves a family root through the host and falls back to the session id", () => {
    installTimers()
    const { context } = makeContext((sessionID) => {
      if (sessionID === "throws") throw new Error("host missing")
      return `root-of-${sessionID}`
    })

    plugin.setup(context)
    const resolveRoot = calls.aggregates[0].resolveRoot as (sessionID: string) => string

    expect(resolveRoot("child")).toBe("root-of-child")
    expect(() => resolveRoot("throws")).not.toThrow()
    expect(resolveRoot("throws")).toBe("throws")
  })

  it("subscribes every incremental session event", () => {
    installTimers()
    const { context, handlers } = makeContext()

    plugin.setup(context)

    expect([...handlers.keys()].sort()).toEqual([
      "session.created",
      "session.deleted",
      "session.step.started",
      "session.usage.updated",
    ])

    handlers.get("session.created")!({ data: { sessionID: "child", parentID: "root" } })
    handlers.get("session.created")!({ data: { sessionID: "solo" } })
    handlers.get("session.step.started")!({
      data: { sessionID: "child", model: { providerID: "anthropic", id: "claude" } },
    })
    handlers.get("session.usage.updated")!({
      data: { sessionID: "child", cost: 1.5, tokens: { input: 10 } },
    })
    handlers.get("session.deleted")!({ data: { sessionID: "solo" } })

    expect(calls.records).toEqual([
      ["created", "child", "root"],
      // Absent parent normalizes to null, not undefined.
      ["created", "solo", null],
      ["step", "child", { providerID: "anthropic", id: "claude" }],
      ["usage", "child", 1.5, { input: 10 }],
      ["deleted", "solo"],
    ])
  })

  it("unsubscribes and disables the aggregate store on dispose", () => {
    installTimers()
    const { context, offs } = makeContext()

    const dispose = plugin.setup(context)
    dispose()

    expect(offs).toEqual([
      "session.created",
      "session.step.started",
      "session.usage.updated",
      "session.deleted",
    ])
    expect(calls.disableAggregates).toBe(1)
  })
})

// ─── Deferred seed ──────────────────────────────────────────────────────────

describe("tui deferred aggregate seed", () => {
  it("warm + seed run on the idle tick, not on setup", () => {
    installTimers()
    const { context } = makeContext()

    plugin.setup(context)
    expect(calls.warmWorker).toBe(0)
    expect(calls.seeds).toHaveLength(0)

    fireTimer(0)

    expect(calls.warmWorker).toBe(1)
    expect(calls.seeds).toEqual([["/virtual/cache/sidebar-aggregates.db"]])
    // The worker accepted the seed: no synchronous fallback was scheduled.
    expect(timers).toHaveLength(1)
    expect(calls.warmAggregates).toBe(0)
  })

  it("defers the synchronous seed by 1.5s when the worker declines it", () => {
    seedResult = false
    installTimers()
    const { context } = makeContext()

    plugin.setup(context)
    fireTimer(0)

    expect(calls.seeds).toEqual([["/virtual/cache/sidebar-aggregates.db"]])
    // Never seeded on the idle tick that posted the request.
    expect(calls.warmAggregates).toBe(0)
    expect(timers).toHaveLength(2)
    expect(timers[1].ms).toBe(1500)

    fireTimer(1)
    expect(calls.warmAggregates).toBe(1)
  })

  it("uses the same 1.5s fallback when the seed request throws", () => {
    seedThrows = true
    installTimers()
    const { context } = makeContext()

    plugin.setup(context)
    expect(() => fireTimer(0)).not.toThrow()

    expect(calls.warmAggregates).toBe(0)
    expect(timers).toHaveLength(2)
    expect(timers[1].ms).toBe(1500)

    fireTimer(1)
    expect(calls.warmAggregates).toBe(1)
  })
})
