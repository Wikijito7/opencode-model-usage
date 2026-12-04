import {
  describe,
  it,
  expect,
  mock,
  beforeAll,
  beforeEach,
  afterEach,
  spyOn,
} from "bun:test"
import { join } from "node:path"
import { createSignal, fakeSolid } from "./support/fake-solid"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import type { SidebarTotals } from "@model-usage/v2/sidebar-domain"

/**
 * Behaviour tests for the DB-backed sidebar wrapper.
 *
 * `sidebar-data.tsx` owns the stale-while-revalidate policy on the TUI thread:
 *
 *   - the effect must paint from the module cache (or `null`) WITHOUT touching
 *     the database, so entering a family renders the sidebar immediately;
 *   - the DB read is deferred by a 200 ms debounce and cancelled when the root
 *     changes or the component unmounts;
 *   - an unchanged family (same message-count fingerprint) is not re-queried
 *     inside a 30 s TTL;
 *   - a deferred result that arrives after the root changed is discarded.
 *
 * Both sides are virtualized: the DB boundary (`family-data`) returns a
 * controlled snapshot and the presentational `sidebar` records the props it
 * receives. The Solid runtime is the shared synchronous test runtime, and
 * `setTimeout` / `Date.now` are spied on so the debounce and TTL are driven
 * deterministically instead of by wall-clock waiting.
 *
 * The module-level cache survives remounts, so every test loads a fresh copy of
 * `sidebar-data.tsx` through a cache-busting specifier. That keeps one test's
 * primed cache from leaking into the next.
 */

const root = join(import.meta.dir, "..", "..", "..", "model-usage")
const SIDEBAR_DATA_PATH = join(root, "v2", "sidebar-data.tsx")
const DB_REFRESH_DEFER_MS = 200
const DB_REFRESH_TTL_MS = 30_000

const jsx = (type: unknown, props: Record<string, unknown> | undefined) =>
  typeof type === "function"
    ? (type as (p: unknown) => unknown)(props)
    : { __jsx: type, props: props ?? {} }
const Fragment = (props: { children?: unknown }) => props?.children ?? null
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment }

type Snapshot = { totals: FamilyTotals; breakdown: FamilyModelUsage[] }

const familyState = {
  /** Fallback snapshot returned for any session id. */
  snapshot: null as Snapshot | null,
  /** Per-session snapshots used to distinguish roots in switch tests. */
  snapshots: {} as Record<string, Snapshot | null>,
  /** Session ids passed to the shared loader, in call order. */
  calls: [] as string[],
  /** Optional hook run inside the loader (used for reentrancy late-guard). */
  onLoad: null as ((sessionID: string) => void) | null,
}

let sidebarProps: Record<string, unknown> | null = null

beforeAll(() => {
  mock.module("solid-js", () => fakeSolid)
  mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime)
  mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime)
  mock.module(join(root, "v2", "sidebar.tsx"), () => ({
    default: (props: Record<string, unknown>) => {
      sidebarProps = props
      return { __jsx: "sidebar", props }
    },
  }))
  // The whole module is virtualized, but it must keep the complete public
  // surface: bun shares the module registry across test files, so
  // `analyze.tsx` (which imports `loadFamilyUsage`) resolves to this mock too.
  const load = (sessionID: string) => {
    familyState.calls.push(sessionID)
    familyState.onLoad?.(sessionID)
    if (Object.prototype.hasOwnProperty.call(familyState.snapshots, sessionID)) {
      return familyState.snapshots[sessionID]
    }
    return familyState.snapshot
  }

  mock.module(join(root, "v2", "family-data.ts"), () => ({
    loadFamilyUsage: load,
    loadFamilyUsageShared: load,
    // New export the wrapper must not open handles through at paint time, but
    // the mocked boundary must still expose the module's public surface.
    closeSharedFamilyDatabases: () => {},
    modelStatsFromBreakdown: () => [],
  }))
})

let instance = 0

/** Load a fresh module instance so its module-level cache starts empty. */
function loadSidebarData(): (props: unknown) => unknown {
  instance += 1
  const path = `${SIDEBAR_DATA_PATH}?case=${instance}`
  return (require(path) as { default: (props: unknown) => unknown }).default
}

function totals(overrides: Partial<FamilyTotals> = {}): FamilyTotals {
  return {
    sessionID: "root",
    sessionCount: 2,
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

function breakdown(): FamilyModelUsage[] {
  return [
    {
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
    },
  ]
}

function snapshot(overrides: Partial<FamilyTotals> = {}): Snapshot {
  return { totals: totals(overrides), breakdown: breakdown() }
}

interface HarnessOptions {
  sessionID?: string
  /** Reactive root mapping: mutating it simulates switching root session. */
  roots?: Record<string, string>
  family?: string[]
  messages?: Record<string, unknown[]>
}

function makeHarness(opts: HarnessOptions = {}) {
  const sessionID = opts.sessionID ?? "child"
  const [getRoots, setRoots] = createSignal<Record<string, string>>(opts.roots ?? {})
  const [getFamily, setFamily] = createSignal<string[]>(opts.family ?? [sessionID])
  const [getMessages, setMessages] = createSignal<Record<string, unknown[]>>(opts.messages ?? {})

  const context = {
    location: "loc",
    data: {
      session: {
        root: (id: string) => getRoots()[id] ?? id,
        family: () => getFamily(),
        message: { list: (id: string) => getMessages()[id] ?? [] },
      },
      location: { model: { list: () => [] } },
    },
  }

  const host = {
    theme: () => ({ fg: "fg", muted: "muted", success: "success", warning: "warning", red: "red" }),
  }

  return {
    sessionID,
    context,
    host,
    setRoots,
    setFamily,
    setMessages,
  }
}

type Harness = ReturnType<typeof makeHarness>

function render(Component: (props: unknown) => unknown, h: Harness) {
  sidebarProps = null
  Component({ context: h.context, host: h.host, session_id: h.sessionID })
  if (!sidebarProps) throw new Error("sidebar was not rendered")
  return sidebarProps as { familyTotals?: SidebarTotals | (() => SidebarTotals | null) }
}

function readInjected(props: { familyTotals?: SidebarTotals | (() => SidebarTotals | null) }) {
  return typeof props.familyTotals === "function" ? props.familyTotals() : props.familyTotals ?? null
}

interface DeferredTimer {
  id: number
  fn: () => void
  ms: number
  cleared: boolean
}

let timers: DeferredTimer[] = []
let now = 1_700_000_000_000
let setTimeoutSpy: ReturnType<typeof spyOn>
let clearTimeoutSpy: ReturnType<typeof spyOn>
let nowSpy: ReturnType<typeof spyOn>

function fire(timer: DeferredTimer | undefined) {
  if (!timer) throw new Error("no timer to fire")
  timer.fn()
}

beforeEach(() => {
  fakeSolid.flushCleanups()
  familyState.snapshot = null
  familyState.snapshots = {}
  familyState.calls = []
  familyState.onLoad = null
  sidebarProps = null
  timers = []
  now = 1_700_000_000_000

  nowSpy = spyOn(Date, "now").mockImplementation(() => now)
  setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    const id = timers.length + 1
    timers.push({ id, fn, ms: ms ?? 0, cleared: false })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
    id: ReturnType<typeof setTimeout>,
  ) => {
    const timer = timers[(id as unknown as number) - 1]
    if (timer) timer.cleared = true
  }) as typeof clearTimeout)
})

afterEach(() => {
  fakeSolid.flushCleanups()
  setTimeoutSpy.mockRestore()
  clearTimeoutSpy.mockRestore()
  nowSpy.mockRestore()
})

describe("FamilyUsageSidebar stale-while-revalidate", () => {
  it("paints null immediately and only touches the DB after the 200 ms debounce", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot()
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    // Paint path: no database read, no totals yet.
    expect(readInjected(props)).toBeNull()
    expect(familyState.calls).toHaveLength(0)
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(DB_REFRESH_DEFER_MS)

    now += DB_REFRESH_DEFER_MS
    fire(timers[0])

    expect(familyState.calls).toEqual(["root"])
    const injected = readInjected(props) as SidebarTotals
    expect(injected).not.toBeNull()
    expect(injected.nonCachedInput).toBe(700)
    expect(injected.outputTokens).toBe(350)
    expect(injected.cacheRead).toBe(70)
    expect(injected.cacheWrite).toBe(35)
    expect(injected.reasoningTokens).toBe(31)
    expect(injected.peakInputTokens).toBe(770)
    expect(injected.inputCost + injected.outputCost).toBeCloseTo(6, 10)
  })

  it("paints cached totals synchronously on remount and skips the query inside the TTL", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot()
    const h = makeHarness({ sessionID: "root" })

    const first = render(Component, h)
    fire(timers[0])
    expect(familyState.calls).toHaveLength(1)
    expect((readInjected(first) as SidebarTotals).outputTokens).toBe(350)

    // Unmount, then re-enter the same family while still inside the TTL.
    fakeSolid.flushCleanups()
    now += 1_000

    const second = render(Component, h)

    // SWR: the cached totals are available before any timer fires.
    expect((readInjected(second) as SidebarTotals).outputTokens).toBe(350)
    expect(familyState.calls).toHaveLength(1)
    // Fresh cache → no refresh scheduled at all.
    expect(timers).toHaveLength(1)
  })

  it("re-queries only after the 30 s TTL elapses", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot()
    const h = makeHarness({ sessionID: "root" })

    render(Component, h)
    fire(timers[0])
    expect(familyState.calls).toHaveLength(1)

    // Just under the TTL: still fresh, no new timer.
    now += DB_REFRESH_TTL_MS - 1_000
    fakeSolid.flushCleanups()
    const cached = render(Component, h)
    expect(familyState.calls).toHaveLength(1)
    expect(timers).toHaveLength(1)
    expect((readInjected(cached) as SidebarTotals).outputTokens).toBe(350)

    // Exactly at the TTL the entry is stale: paint it, then refresh.
    now += 1_000
    fakeSolid.flushCleanups()
    familyState.snapshot = snapshot({ tokensOutput: 900, tokens: 1705 })
    const stale = render(Component, h)
    expect((readInjected(stale) as SidebarTotals).outputTokens).toBe(350)
    expect(timers).toHaveLength(2)

    fire(timers[1])
    expect(familyState.calls).toHaveLength(2)
    expect((readInjected(stale) as SidebarTotals).outputTokens).toBe(900)
  })

  it("cancels the pending refresh when the root changes and ignores the stale callback", () => {
    const Component = loadSidebarData()
    familyState.snapshots = { A: snapshot({ tokensOutput: 111 }), B: snapshot({ tokensOutput: 222 }) }
    const h = makeHarness({ sessionID: "child", roots: { child: "A" } })

    const props = render(Component, h)
    expect(timers).toHaveLength(1)
    expect(familyState.calls).toHaveLength(0)

    // Root switch re-runs the effect: old debounce cancelled, new one armed.
    h.setRoots({ child: "B" })
    expect(timers).toHaveLength(2)
    expect(timers[0].cleared).toBe(true)
    expect(familyState.calls).toHaveLength(0)

    // Even if the stale callback still fires, the generation guard drops it.
    fire(timers[0])
    expect(familyState.calls).toHaveLength(0)
    expect(readInjected(props)).toBeNull()

    // Only the current root's refresh may paint.
    fire(timers[1])
    expect(familyState.calls).toEqual(["B"])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(222)
  })

  it("cancels the pending refresh on unmount and never loads from the cancelled timer", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot()
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)
    expect(timers).toHaveLength(1)

    fakeSolid.flushCleanups()

    expect(timers[0].cleared).toBe(true)

    // A cleared timer whose callback is still invoked must be a no-op.
    fire(timers[0])
    expect(familyState.calls).toHaveLength(0)
    expect(readInjected(props)).toBeNull()
  })

  it("discards a snapshot that arrives after the root changed under the loader", () => {
    const Component = loadSidebarData()
    familyState.snapshots = { A: snapshot({ tokensOutput: 111 }), B: snapshot({ tokensOutput: 222 }) }
    const h = makeHarness({ sessionID: "child", roots: { child: "A" } })

    // Simulate the SQLite read being slow enough that the user switches roots
    // while it is in flight: the loader synchronously bumps the generation.
    familyState.onLoad = (sessionID) => {
      if (sessionID === "A") h.setRoots({ child: "B" })
    }

    const props = render(Component, h)
    fire(timers[0])

    expect(familyState.calls).toEqual(["A"])
    // The late A result must neither paint nor seed the B cache.
    expect(readInjected(props)).toBeNull()

    fire(timers[1])
    expect(familyState.calls).toEqual(["A", "B"])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(222)
  })

  it("passes the root session id to the shared loader", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot({ sessionID: "root" })
    const h = makeHarness({ sessionID: "grandchild", roots: { grandchild: "root" } })

    render(Component, h)
    expect(familyState.calls).toHaveLength(0)

    fire(timers[0])
    expect(familyState.calls).toEqual(["root"])
  })

  it("coalesces a burst of message changes into one debounced refresh", () => {
    const Component = loadSidebarData()
    familyState.snapshot = snapshot()
    const h = makeHarness({ sessionID: "root", messages: { root: [] } })

    render(Component, h)
    fire(timers[0])
    expect(familyState.calls).toHaveLength(1)

    // First streamed message → fingerprint changes → trailing refresh armed.
    h.setMessages({ root: [{ id: "m1" }] })
    expect(familyState.calls).toHaveLength(1)
    expect(timers).toHaveLength(2)
    expect(timers[1].ms).toBe(DB_REFRESH_DEFER_MS)

    // Further messages inside the window restart the same debounce.
    h.setMessages({ root: [{ id: "m1" }, { id: "m2" }] })
    expect(timers).toHaveLength(3)
    expect(timers[1].cleared).toBe(true)
    expect(familyState.calls).toHaveLength(1)

    // Only the last timer fires the query, once.
    fire(timers[2])
    expect(familyState.calls).toHaveLength(2)

    // Firing the cancelled intermediate timer must not double-query.
    fire(timers[1])
    expect(familyState.calls).toHaveLength(2)
  })

  it("caches a null snapshot so an unavailable DB is not re-queried inside the TTL", () => {
    const Component = loadSidebarData()
    familyState.snapshot = null
    const h = makeHarness({ sessionID: "root" })

    const first = render(Component, h)
    expect(readInjected(first)).toBeNull()
    fire(timers[0])
    expect(familyState.calls).toHaveLength(1)
    expect(readInjected(first)).toBeNull()

    fakeSolid.flushCleanups()
    now += 1_000

    const second = render(Component, h)
    expect(readInjected(second)).toBeNull()
    // Cached null counts as a fresh result: no extra query/timer.
    expect(familyState.calls).toHaveLength(1)
    expect(timers).toHaveLength(1)
  })

  it("keeps billed input separate from the cached read for a cache-heavy family", () => {
    const Component = loadSidebarData()
    familyState.snapshot = {
      totals: totals({
        cost: 20,
        tokensInput: 2_000_000,
        tokensOutput: 345_678,
        tokensCacheRead: 189_000_000,
        tokensCacheWrite: 0,
        tokensReasoning: 0,
        tokens: 191_345_678,
      }),
      breakdown: [
        {
          providerID: "anthropic",
          modelID: "claude",
          cost: 20,
          tokensInput: 2_000_000,
          tokensOutput: 345_678,
          tokensCacheRead: 189_000_000,
          tokensCacheWrite: 0,
          tokensReasoning: 0,
          tokens: 191_345_678,
          messages: 3,
        },
      ],
    }
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)
    fire(timers[0])

    const injected = readInjected(props) as SidebarTotals
    // The sidebar's billed line reads `nonCachedInput`, never the aggregate.
    expect(injected.nonCachedInput).toBe(2_000_000)
    expect(injected.cacheRead).toBe(189_000_000)
    expect(injected.peakInputTokens).toBe(191_000_000)
    expect(injected.nonCachedInput).not.toBe(injected.peakInputTokens)
    expect(injected.inputCost + injected.outputCost).toBeCloseTo(20, 10)
  })
})
