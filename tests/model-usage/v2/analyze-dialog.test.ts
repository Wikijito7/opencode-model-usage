import { describe, it, expect, mock, beforeAll, beforeEach } from "bun:test"
import { join } from "node:path"

/**
 * Behaviour tests for the v2 `/analyze` dialog controller.
 *
 * `openAnalyze` is a JSX/Solid function, so the (uninstalled) host packages are
 * virtualized: the JSX runtime returns plain `{ type, props }` descriptors (let
 * us walk the rendered text), `solid-js` gives working signals plus immediate
 * `onMount`, and `analyze-domain` is replaced with a counter stub. That keeps
 * the assertions on controller logic — command identity, the message
 * fingerprint cache, the post-change settle pass, and the raw message count —
 * instead of on OpenTUI rendering.
 */

const analyzeDomainPath = join(import.meta.dir, "..", "..", "..", "model-usage", "analyze-domain.ts")

const state = {
  analyzeCalls: 0,
  snapshotCalls: 0,
  baselineCalls: 0,
  overrideCalls: 0,
  lastLegacyMessageCount: -1,
}

mock.module(analyzeDomainPath, () => ({
  loadSystemSnapshot: () => {
    state.snapshotCalls++
    return null
  },
  loadBaselineTokens: () => {
    state.baselineCalls++
    return null
  },
  loadFinalSystemOverride: () => {
    state.overrideCalls++
    return null
  },
  analyzeSessionMessages: (messages: readonly unknown[]) => {
    state.analyzeCalls++
    state.lastLegacyMessageCount = messages.length
    return {
      categories: [{ name: "USER", totalTokens: 1234, entries: [{ label: "prompt", tokens: 1234 }] }],
      estimatedTotal: 1234,
      topContributors: [],
      hasToolsSection: false,
      messageCount: messages.length,
      modelStats: [],
      switchesCount: 0,
      compactionSummary: null,
      sessionCost: 0,
      hotspotResults: [],
      rawSystemText: "",
      rawToolDefsText: "",
      toolDefsTokens: 0,
      syntheticTokens: 0,
    }
  },
}))

mock.module("@opentui/solid/jsx-dev-runtime", () => ({
  Fragment: Symbol("Fragment"),
  jsxDEV: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
  jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
  jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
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

type AnalyzeModule = typeof import("@model-usage/v2/analyze")
let analyze: AnalyzeModule

beforeAll(async () => {
  analyze = await import("@model-usage/v2/analyze")
})

beforeEach(() => {
  state.analyzeCalls = 0
  state.snapshotCalls = 0
  state.baselineCalls = 0
  state.overrideCalls = 0
  state.lastLegacyMessageCount = -1
})

/** Flatten every string/number reachable through the mocked JSX descriptors. */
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

interface Harness {
  host: any
  context: any
  setMessages: (messages: unknown[]) => void
  getTree: () => unknown
  close: () => void
  timers: Array<() => void>
  fireInterval: () => void
  restore: () => void
}

function makeHarness(): Harness {
  let messages: unknown[] = []
  let tree: unknown = null
  let closeCb: (() => void) | null = null
  let intervalCb: (() => void) | null = null
  const timers: Array<() => void> = []

  const originalSetTimeout = globalThis.setTimeout
  const originalSetInterval = globalThis.setInterval
  globalThis.setTimeout = ((cb: () => void) => {
    timers.push(cb)
    return timers.length
  }) as unknown as typeof setTimeout
  globalThis.setInterval = ((cb: () => void) => {
    intervalCb = cb
    return 1
  }) as unknown as typeof setInterval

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
        tree = render()
        closeCb = onClose ?? null
      },
      set: () => {},
      clear: () => {},
    },
    registerCommand: () => () => {},
    keymapLayer: () => () => {},
  }

  const context: any = {
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_current" }) } },
    data: { session: { message: { list: () => messages } } },
  }

  return {
    host,
    context,
    setMessages: (next) => { messages = next },
    getTree: () => tree,
    close: () => closeCb?.(),
    timers,
    fireInterval: () => {
      if (!intervalCb) throw new Error("poll interval was not registered")
      intervalCb()
    },
    restore: () => {
      globalThis.setTimeout = originalSetTimeout
      globalThis.setInterval = originalSetInterval
    },
  }
}

describe("analyze command identity", () => {
  it("registers under the namespaced model-usage.analyze.show id", () => {
    // Regression guard: the v2 keymap dedupes by id and the built-in wins, so an
    // un-namespaced id can silently bind to a host command.
    expect(analyze.ANALYZE_COMMAND_ID).toBe("model-usage.analyze.show")

    let registered: any = null
    const host: any = {
      registerCommand: (opts: unknown) => {
        registered = opts
        return () => {}
      },
    }
    const context: any = {
      ui: { router: { current: () => ({ type: "home" }) } },
    }

    analyze.registerAnalyzeCommand(context, host)

    expect(registered).not.toBeNull()
    expect(registered.name).toBe("model-usage.analyze.show")
    expect(registered.name).not.toBe("analyze.show")
    expect(registered.slashName).toBe("analyze")
    expect(registered.title).toBe("Analyze Session Tokens")
    expect(registered.key.key).toBe("ctrl+shift+a")
    expect(typeof registered.run).toBe("function")
  })
})

describe("analyze message fingerprint + settle pass", () => {
  it("skips analysis when the message projection is unchanged, then reruns once after a change settles", () => {
    const h = makeHarness()
    try {
      const user = { id: "u1", type: "user", text: "hello" }
      const assistant = {
        id: "a1",
        type: "assistant",
        model: { id: "m", providerID: "p" },
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        content: [{ type: "text", text: "hi" }],
      }
      // A host notice the adapter intentionally skips: it is real in the raw
      // projection, so the header count must include it.
      const notice = { id: "n1", type: "idle" }
      h.setMessages([user, assistant, notice])

      analyze.openAnalyze(h.context, h.host, "ses_test")

      expect(state.analyzeCalls).toBe(1)
      expect(state.snapshotCalls).toBe(1)
      expect(state.baselineCalls).toBe(1)
      expect(state.overrideCalls).toBe(1)
      // Only two of the three raw messages are token-bearing after mapping.
      expect(state.lastLegacyMessageCount).toBe(2)

      const header = collectText(h.getTree()).join("")
      expect(header).toContain("3 msgs")

      // First load does not schedule a settle pass (nothing was settling).
      const timersAfterFirstLoad = h.timers.length

      // 60s poll over an unchanged projection: the fingerprint short-circuits
      // before re-reading the snapshot or re-running the analysis.
      h.fireInterval()
      expect(state.analyzeCalls).toBe(1)
      expect(state.snapshotCalls).toBe(1)
      expect(h.timers.length).toBe(timersAfterFirstLoad)

      // Content appended: the signature changes, analysis reruns once, and a
      // settle pass is scheduled to pick up debounced server snapshots.
      h.setMessages([
        user,
        assistant,
        notice,
        { ...assistant, id: "a2", content: [{ type: "text", text: "second turn" }] },
      ])
      h.fireInterval()
      expect(state.analyzeCalls).toBe(2)
      expect(state.snapshotCalls).toBe(2)
      expect(h.timers.length).toBeGreaterThan(timersAfterFirstLoad)

      const settle = h.timers[h.timers.length - 1]
      settle()
      // Forced re-read even though the projection is now unchanged.
      expect(state.analyzeCalls).toBe(3)
      expect(state.snapshotCalls).toBe(3)
    } finally {
      h.close()
      h.restore()
    }
  })

  it("does not analyze when there is no active session", () => {
    const h = makeHarness()
    try {
      analyze.openAnalyze(h.context, h.host, "")
      expect(state.analyzeCalls).toBe(0)
      expect(state.snapshotCalls).toBe(0)
      expect(collectText(h.getTree()).join("")).toContain("No active session")
    } finally {
      h.close()
      h.restore()
    }
  })
})
