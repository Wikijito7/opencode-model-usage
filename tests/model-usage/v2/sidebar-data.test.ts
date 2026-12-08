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
import { join, dirname } from "node:path"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createSignal, fakeSolid } from "./support/fake-solid"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import type { SidebarTotals } from "@model-usage/v2/sidebar-domain"
import { ACCOUNTING_VERSION } from "@model-usage/usage-domain"
import {
  SIDEBAR_CACHE_VERSION,
  disableSidebarCache,
  enableSidebarCache,
  flushSidebarCache,
} from "@model-usage/v2/sidebar-cache"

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
  /** Session ids sent through `requestFamilyUsage` (async transport tests). */
  requests: [] as string[],
  /** In-flight async transports, resolved manually by a test. */
  pending: [] as Array<{ sessionID: string; resolve: (snapshot: Snapshot | null) => void }>,
  /**
   * When false the mocked transport settles synchronously (a thenable), so the
   * wrapper's deferred callback still paints within the timer tick exactly like
   * the old synchronous contract. When true it stays pending until resolved.
   */
  asyncMode: false,
}

let sidebarProps: Record<string, unknown> | null = null

const build = (sessionID: string): Snapshot | null => {
  familyState.calls.push(sessionID)
  familyState.onLoad?.(sessionID)
  if (Object.prototype.hasOwnProperty.call(familyState.snapshots, sessionID)) {
    return familyState.snapshots[sessionID]
  }
  return familyState.snapshot
}

/**
 * Family-data boundary mock.
 *
 * `requestFamilyUsage` is always exposed (the module namespace is frozen once
 * imported, so a per-test presence toggle is impossible). Instead the transport
 * itself switches behaviour: disabled → a synchronously-settling thenable that
 * reproduces the old sync contract; enabled → a pending promise the test owns.
 */
function installFamilyMock(): void {
  mock.module(join(root, "v2", "family-data.ts"), () => ({
    loadFamilyUsage: build,
    loadFamilyUsageShared: build,
    closeSharedFamilyDatabases: () => {},
    modelStatsFromBreakdown: () => [],
    requestFamilyUsage: (sessionID: string) => {
      if (!familyState.asyncMode) {
        const snapshot = build(sessionID)
        // Thenable, not a Promise: both callbacks run before `then` returns so
        // paint-path assertions need no microtask flush.
        return {
          then: (onFulfilled: (value: Snapshot | null) => void) => {
            onFulfilled(snapshot)
          },
        } as unknown as Promise<Snapshot | null>
      }
      return new Promise<Snapshot | null>((resolve) => {
        familyState.requests.push(sessionID)
        familyState.pending.push({ sessionID, resolve })
      })
    },
  }))
}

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
  installFamilyMock()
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
  familyState.requests = []
  familyState.pending = []
  familyState.asyncMode = false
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

  it("keeps the synchronous contract when the transport settles immediately", () => {
    // With the worker disabled/unavailable the transport resolves in the same
    // tick, so the wrapper paints exactly like the old synchronous path.
    const Component = loadSidebarData()
    familyState.snapshot = snapshot({ tokensOutput: 777 })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)
    fire(timers[0])

    expect(familyState.calls).toEqual(["root"])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(777)
  })

  it("hands the sidebar one pricing index for both DB and in-memory totals", () => {
    const Component = loadSidebarData()
    const h = makeHarness({ sessionID: "root" })

    render(Component, h)

    const pricing = sidebarProps?.pricingLookup
    expect(typeof pricing).toBe("function")
    const lookup = (pricing as () => { exact?: unknown; byModel?: unknown })()
    expect(lookup.exact).toBeDefined()
    expect(lookup.byModel).toBeDefined()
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

// ─── Off-thread transport (requestFamilyUsage) ──────────────────────────────
//
// Kept last so each test can swap in the async boundary (last registration
// wins) and restore the sync-only mock afterwards for any later file order.

describe("FamilyUsageSidebar off-thread transport", () => {
  beforeEach(() => {
    familyState.asyncMode = true
  })

  afterEach(() => {
    familyState.asyncMode = false
  })

  async function flushMicrotasks() {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  it("paints the async result without touching the synchronous loader", async () => {
    const Component = loadSidebarData()
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(DB_REFRESH_DEFER_MS)

    now += DB_REFRESH_DEFER_MS
    fire(timers[0])

    // Worker round-trip in flight: nothing painted and no sync read yet.
    expect(familyState.calls).toHaveLength(0)
    expect(familyState.requests).toEqual(["root"])
    expect(familyState.pending).toHaveLength(1)
    expect(readInjected(props)).toBeNull()

    familyState.pending[0].resolve(snapshot({ tokensOutput: 456 }))
    await flushMicrotasks()

    expect(familyState.calls).toHaveLength(0)
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(456)
  })

  it("discards an older in-flight result when a newer refresh starts", async () => {
    const Component = loadSidebarData()
    const h = makeHarness({ sessionID: "root", messages: { root: [] } })

    const props = render(Component, h)
    fire(timers[0])
    expect(familyState.pending).toHaveLength(1)

    // A streamed message arms a second refresh while the first is in flight.
    h.setMessages({ root: [{ id: "m1" }] })
    expect(timers).toHaveLength(2)
    fire(timers[1])
    expect(familyState.pending).toHaveLength(2)

    // The older response must neither paint nor seed the cache.
    familyState.pending[0].resolve(snapshot({ tokensOutput: 111 }))
    await flushMicrotasks()
    expect(readInjected(props)).toBeNull()

    familyState.pending[1].resolve(snapshot({ tokensOutput: 222 }))
    await flushMicrotasks()
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(222)
  })

  it("paints and caches a null snapshot without a synchronous fallback", async () => {
    const Component = loadSidebarData()
    const h = makeHarness({ sessionID: "root" })

    const first = render(Component, h)
    fire(timers[0])
    familyState.pending[0].resolve(null)
    await flushMicrotasks()

    expect(familyState.calls).toHaveLength(0)
    expect(readInjected(first)).toBeNull()

    // Cached null is a fresh result inside the TTL: remounting neither
    // refreshes nor falls back.
    fakeSolid.flushCleanups()
    now += 1_000
    const second = render(Component, h)

    expect(readInjected(second)).toBeNull()
    expect(familyState.requests).toHaveLength(1)
    expect(familyState.calls).toHaveLength(0)
    expect(timers).toHaveLength(1)
  })
})

// ─── Disk tier (L2) ─────────────────────────────────────────────────────────
//
// The module-level L1 map dies with the process; `.sidebar-cache.json` survives
// a restart. These tests write that file directly (through the real
// `sidebar-cache` module pointed at a throwaway profile) and assert the effect
// resolves L1 → L2 → null, reuses `savedAt` as the TTL stamp, promotes a disk
// hit into L1, and writes refreshed snapshots back — without ever persisting a
// null result over the last known-good entry.

describe("FamilyUsageSidebar disk cache (L2)", () => {
  let dir: string
  let cacheFile: string

  interface DiskEntry {
    snapshot: Snapshot
    fingerprint: string
    savedAt: number
  }

  beforeEach(() => {
    disableSidebarCache()
    dir = mkdtempSync(join(tmpdir(), "mu-sidebar-l2-"))
    cacheFile = join(dir, "profile", ".sidebar-cache.json")
    enableSidebarCache({ filePath: cacheFile })
  })

  afterEach(() => {
    disableSidebarCache()
    rmSync(dir, { recursive: true, force: true })
  })

  function writeDiskEntry(root: string, value: DiskEntry): void {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(
      cacheFile,
      JSON.stringify({
        version: SIDEBAR_CACHE_VERSION,
        entries: { [root]: { ...value, accountingVersion: ACCOUNTING_VERSION } },
      }),
    )
  }

  function readDiskEntry(root: string): Record<string, unknown> | null {
    const document = JSON.parse(readFileSync(cacheFile, "utf-8")) as {
      entries: Record<string, Record<string, unknown>>
    }
    return document.entries[root] ?? null
  }

  function writeCorruptCache(): void {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(cacheFile, "{ not json")
  }

  it("cold start paints the disk snapshot instead of null", () => {
    const Component = loadSidebarData()
    writeDiskEntry("root", { snapshot: snapshot({ tokensOutput: 111 }), fingerprint: "0", savedAt: now })
    // Different authoritative totals: the paint must come from disk, not SQLite.
    familyState.snapshot = snapshot({ tokensOutput: 999 })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(111)
    expect(familyState.calls).toHaveLength(0)
    // A fresh disk entry reuses the same 30 s TTL as an L1 hit.
    expect(timers).toHaveLength(0)
  })

  it("treats a disk entry inside the TTL as fresh and skips the refresh", () => {
    const Component = loadSidebarData()
    writeDiskEntry("root", {
      snapshot: snapshot({ tokensOutput: 111 }),
      fingerprint: "0",
      savedAt: now - (DB_REFRESH_TTL_MS - 1_000),
    })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(111)
    expect(timers).toHaveLength(0)
    expect(familyState.calls).toHaveLength(0)
  })

  it("paints a stale disk snapshot immediately, then refreshes and rewrites disk", () => {
    const Component = loadSidebarData()
    const staleAt = now - DB_REFRESH_TTL_MS - 1
    writeDiskEntry("root", { snapshot: snapshot({ tokensOutput: 111 }), fingerprint: "0", savedAt: staleAt })
    familyState.snapshot = snapshot({ tokensOutput: 222 })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    // Stale-while-revalidate: disk value paints before the debounce fires.
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(111)
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(DB_REFRESH_DEFER_MS)

    fire(timers[0])

    expect(familyState.calls).toEqual(["root"])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(222)

    flushSidebarCache()
    const entry = readDiskEntry("root")!
    expect((entry.snapshot as Snapshot).totals.tokensOutput).toBe(222)
    expect(entry.fingerprint).toBe("0")
    expect(entry.savedAt).toBe(now)
    expect(entry.accountingVersion).toBe(ACCOUNTING_VERSION)
  })

  it("refreshes when the disk fingerprint no longer matches the family", () => {
    const Component = loadSidebarData()
    writeDiskEntry("root", {
      snapshot: snapshot({ tokensOutput: 111 }),
      fingerprint: "999",
      savedAt: now,
    })
    familyState.snapshot = snapshot({ tokensOutput: 222 })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    // The stale split still paints, but the mismatch forces a refresh.
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(111)
    expect(timers).toHaveLength(1)

    fire(timers[0])
    expect(familyState.calls).toEqual(["root"])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(222)
  })

  it("promotes a disk hit into L1 so remounts do not reread the file", () => {
    const Component = loadSidebarData()
    writeDiskEntry("root", {
      snapshot: snapshot({ tokensOutput: 111 }),
      fingerprint: "0",
      savedAt: now,
    })
    const h = makeHarness({ sessionID: "root" })

    const first = render(Component, h)
    expect((readInjected(first) as SidebarTotals).outputTokens).toBe(111)

    fakeSolid.flushCleanups()
    // Corrupt the file: only an L1 hit can still paint the snapshot.
    writeCorruptCache()

    const second = render(Component, h)
    expect((readInjected(second) as SidebarTotals).outputTokens).toBe(111)
    expect(familyState.calls).toHaveLength(0)
    expect(timers).toHaveLength(0)
  })

  it("keeps the last known-good disk snapshot when a refresh returns null", () => {
    const Component = loadSidebarData()
    const staleAt = now - DB_REFRESH_TTL_MS - 1
    writeDiskEntry("root", { snapshot: snapshot({ tokensOutput: 111 }), fingerprint: "0", savedAt: staleAt })
    familyState.snapshot = null
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(111)
    expect(timers).toHaveLength(1)

    fire(timers[0])
    expect(readInjected(props)).toBeNull()

    flushSidebarCache()
    const entry = readDiskEntry("root")!
    expect((entry.snapshot as Snapshot).totals.tokensOutput).toBe(111)
    expect(entry.fingerprint).toBe("0")
    expect(entry.savedAt).toBe(staleAt)
  })

  it("falls back to null and refreshes when the cache file is corrupt", () => {
    const Component = loadSidebarData()
    writeCorruptCache()
    familyState.snapshot = snapshot({ tokensOutput: 333 })
    const h = makeHarness({ sessionID: "root" })

    const props = render(Component, h)

    expect(readInjected(props)).toBeNull()
    expect(timers).toHaveLength(1)

    fire(timers[0])
    expect((readInjected(props) as SidebarTotals).outputTokens).toBe(333)

    flushSidebarCache()
    expect((readDiskEntry("root")!.snapshot as Snapshot).totals.tokensOutput).toBe(333)
  })
})
