import { describe, it, expect, mock, beforeAll, beforeEach } from "bun:test"
import { join } from "node:path"
import { createSignal, fakeSolid } from "./support/fake-solid"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import type { SidebarTotals } from "@model-usage/v2/sidebar-domain"

/**
 * Behaviour tests for the DB-backed sidebar wrapper.
 *
 * `sidebar-data.tsx` is the boundary that injects authoritative SQLite family
 * aggregates into the in-memory `UsageSidebar`. Both sides are virtualized:
 * the DB boundary (`family-data`) returns a controlled snapshot, and the
 * presentational `sidebar` records the props it receives. The Solid runtime is
 * the shared synchronous test runtime so the createEffect runs immediately.
 */

const root = join(import.meta.dir, "..", "..", "..", "model-usage")

const jsx = (type: unknown, props: Record<string, unknown> | undefined) =>
  typeof type === "function"
    ? (type as (p: unknown) => unknown)(props)
    : { __jsx: type, props: props ?? {} }
const Fragment = (props: { children?: unknown }) => props?.children ?? null
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment }

const familyState = {
  snapshot: null as { totals: FamilyTotals; breakdown: FamilyModelUsage[] } | null,
  calls: [] as string[],
}

let sidebarProps: Record<string, unknown> | null = null
let FamilyUsageSidebar: (props: unknown) => unknown

beforeAll(async () => {
  mock.module("solid-js", () => fakeSolid)
  mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime)
  mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime)
  mock.module(join(root, "v2", "sidebar.tsx"), () => ({
    default: (props: Record<string, unknown>) => {
      sidebarProps = props
      return { __jsx: "sidebar", props }
    },
  }))
  mock.module(join(root, "v2", "family-data.ts"), () => ({
    loadFamilyUsage: (sessionID: string) => {
      familyState.calls.push(sessionID)
      return familyState.snapshot
    },
    modelStatsFromBreakdown: () => [],
  }))

  FamilyUsageSidebar = (await import("@model-usage/v2/sidebar-data")).default
})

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

interface HarnessOptions {
  sessionID?: string
  roots?: Record<string, string>
  family?: string[]
  messages?: Record<string, unknown[]>
}

function makeHarness(opts: HarnessOptions = {}) {
  const sessionID = opts.sessionID ?? "child"
  const roots = opts.roots ?? {}
  const [getFamily, setFamily] = createSignal<string[]>(opts.family ?? [sessionID])
  const [getMessages, setMessages] = createSignal<Record<string, unknown[]>>(opts.messages ?? {})

  const context = {
    location: "loc",
    data: {
      session: {
        root: (id: string) => roots[id] ?? id,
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
    setFamily,
    setMessages,
  }
}

type Harness = ReturnType<typeof makeHarness>

function render(h: Harness) {
  sidebarProps = null
  FamilyUsageSidebar({ context: h.context, host: h.host, session_id: h.sessionID })
  if (!sidebarProps) throw new Error("sidebar was not rendered")
  return sidebarProps as { familyTotals?: SidebarTotals | (() => SidebarTotals | null) }
}

function readInjected(props: { familyTotals?: SidebarTotals | (() => SidebarTotals | null) }) {
  return typeof props.familyTotals === "function" ? props.familyTotals() : props.familyTotals ?? null
}

beforeEach(() => {
  familyState.snapshot = null
  familyState.calls = []
  sidebarProps = null
})

describe("FamilyUsageSidebar", () => {
  it("injects authoritative family totals into the sidebar", () => {
    familyState.snapshot = { totals: totals(), breakdown: breakdown() }
    const h = makeHarness({ sessionID: "root" })

    const props = render(h)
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

  it("keeps billed input and cached read separate for a cache-heavy family", () => {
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

    const injected = readInjected(render(h)) as SidebarTotals

    // The sidebar's billed line reads `nonCachedInput`, never the aggregate.
    expect(injected.nonCachedInput).toBe(2_000_000)
    expect(injected.cacheRead).toBe(189_000_000)
    expect(injected.peakInputTokens).toBe(191_000_000)
    expect(injected.nonCachedInput).not.toBe(injected.peakInputTokens)
    expect(injected.inputCost + injected.outputCost).toBeCloseTo(20, 10)
  })

  it("passes the root session id to the loader", () => {
    familyState.snapshot = { totals: totals({ sessionID: "root" }), breakdown: breakdown() }
    const h = makeHarness({ sessionID: "grandchild", roots: { grandchild: "root" } })

    render(h)

    expect(familyState.calls).toEqual(["root"])
  })

  it("falls back to null when the database snapshot is unavailable", () => {
    familyState.snapshot = null
    const h = makeHarness({ sessionID: "root" })

    const props = render(h)

    expect(readInjected(props)).toBeNull()
  })

  it("re-queries when the family message count changes", () => {
    familyState.snapshot = { totals: totals(), breakdown: breakdown() }
    const h = makeHarness({ sessionID: "root", messages: { root: [] } })

    render(h)
    expect(familyState.calls).toHaveLength(1)

    // New streamed message → cheap change signal → one new DB read.
    h.setMessages({ root: [{ id: "m1" }] })
    expect(familyState.calls).toHaveLength(2)
  })

  it("does not re-query when the loader returns null either", () => {
    familyState.snapshot = null
    const h = makeHarness({ sessionID: "root" })

    render(h)
    render(h)

    // The second render is a fresh component invocation: createEffect runs once
    // per instance, so the loader is called once per instance.
    expect(familyState.calls).toHaveLength(2)
  })
})
