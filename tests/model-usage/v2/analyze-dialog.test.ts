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

const root = join(import.meta.dir, "..", "..", "..", "model-usage")
const analyzeDomainPath = join(root, "analyze-domain.ts")

/**
 * Family aggregates are the authoritative DB layer, requested asynchronously
 * after the in-memory analysis paints. Virtualize the boundary so tests can
 * hold the response, resolve it late, or resolve it with a snapshot.
 */
const familyState = {
  requests: [] as string[],
  syncCalls: 0,
  /** When true the request stays pending until its resolver is called. */
  deferred: false,
  snapshot: null as unknown,
  pending: [] as Array<{ sessionID: string; resolve: (snapshot: unknown) => void }>,
}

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

mock.module(join(root, "v2", "family-data.ts"), () => ({
  loadFamilyUsage: () => {
    familyState.syncCalls++
    return familyState.snapshot
  },
  loadFamilyUsageShared: () => null,
  closeSharedFamilyDatabases: () => {},
  warmSharedFamilyDatabase: () => false,
  enableFamilyUsageWorker: () => {},
  warmFamilyUsageWorker: () => {},
  disposeFamilyUsageWorker: () => {},
  requestFamilyUsage: (sessionID: string) => {
    familyState.requests.push(sessionID)
    if (!familyState.deferred) return Promise.resolve(familyState.snapshot)
    return new Promise<unknown>((resolve) => {
      familyState.pending.push({ sessionID, resolve })
    })
  },
  modelStatsFromBreakdown: (breakdown: readonly Record<string, any>[]) =>
    breakdown.map((row) => ({
      providerID: row.providerID,
      modelID: row.modelID,
      msgCount: row.messages ?? 0,
      inputTokens: row.tokensInput ?? 0,
      outputTokens: row.tokensOutput ?? 0,
      cacheRead: row.tokensCacheRead ?? 0,
      cacheWrite: row.tokensCacheWrite ?? 0,
      reasoningTokens: row.tokensReasoning ?? 0,
      cost: row.cost ?? 0,
      visibleOutputTokens: row.tokensOutput ?? 0,
      peakInputTokens: 0,
    })),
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

/**
 * Mount callbacks run on the first paint only: the mocked renderer re-invokes
 * the dialog's render callback for later reads, while a real component mounts
 * once. Honoring every re-render would schedule duplicate first-load ticks.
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
      if (solidMockState.allowMount) fn()
    },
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

  familyState.requests = []
  familyState.syncCalls = 0
  familyState.deferred = false
  familyState.snapshot = null
  familyState.pending = []
  solidMockState.allowMount = false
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
  /** Re-run the captured render callback so signals are re-read. */
  paint: () => void
  /** Run a key-layer command registered by the open dialog. */
  runCommand: (name: string) => void
  close: () => void
  timers: Array<() => void>
  fireInterval: () => void
  restore: () => void
}

function makeHarness(): Harness {
  let messages: unknown[] = []
  let tree: unknown = null
  let renderFn: (() => unknown) | null = null
  let closeCb: (() => void) | null = null
  let intervalCb: (() => void) | null = null
  let keyLayer: any = null
  let firstPaint = true
  const timers: Array<() => void> = []

  const paint = () => {
    if (!renderFn) throw new Error("render callback was not captured")
    solidMockState.allowMount = firstPaint
    try {
      tree = renderFn()
    } finally {
      solidMockState.allowMount = false
      firstPaint = false
    }
  }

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
        renderFn = render
        closeCb = onClose ?? null
        paint()
      },
      set: () => {},
      clear: () => {},
    },
    registerCommand: () => () => {},
    keymapLayer: (config: unknown) => {
      keyLayer = config
      return () => {}
    },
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
    paint,
    runCommand: (name) => {
      const entry = keyLayer?.commands?.find((c: { name: string }) => c.name === name)
      if (!entry) throw new Error(`command not registered: ${name}`)
      entry.run()
    },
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

      // First analysis is deferred one tick so the dialog shell paints first.
      expect(state.analyzeCalls).toBe(0)
      expect(collectText(h.getTree()).join("")).toContain("Loading session messages")
      h.timers[0]()
      h.paint()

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

describe("analyze authoritative family aggregates", () => {
  const user = { id: "u1", type: "user", text: "hello" }
  const assistant = {
    id: "a1",
    type: "assistant",
    model: { id: "m", providerID: "p" },
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    content: [{ type: "text", text: "hi" }],
  }

  function familySnapshot(outputTokens: number, cost: number) {
    return {
      totals: {
        sessionID: "ses_test",
        sessionCount: 1,
        cost,
        tokensInput: 1_000,
        tokensOutput: outputTokens,
        tokensReasoning: 0,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
        tokens: 1_000 + outputTokens,
      },
      breakdown: [
        {
          providerID: "anthropic",
          modelID: "claude",
          cost,
          tokensInput: 1_000,
          tokensOutput: outputTokens,
          tokensCacheRead: 0,
          tokensCacheWrite: 0,
          tokensReasoning: 0,
          tokens: 1_000 + outputTokens,
          messages: 2,
        },
      ],
    }
  }

  async function flushMicrotasks() {
    // The request resolution and the `.then(apply)` land on successive ticks.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  it("patches model stats and session cost after the in-memory analysis paints", async () => {
    const h = makeHarness()
    try {
      h.setMessages([user, assistant])
      familyState.deferred = true
      analyze.openAnalyze(h.context, h.host, "ses_test")
      h.timers[0]()
      h.paint()

      // In-memory analysis is already visible; the DB family request is in
      // flight and no Models tab exists yet.
      expect(state.analyzeCalls).toBe(1)
      expect(familyState.requests).toEqual(["ses_test"])
      expect(collectText(h.getTree()).join("")).not.toContain("Models")

      familyState.pending[0].resolve(familySnapshot(500, 2.5))
      await flushMicrotasks()
      h.paint()

      const text = collectText(h.getTree()).join("")
      expect(text).toContain("Models")

      // The session cost is the authoritative DB total, not the in-memory 0.
      h.runCommand("analyze.tabRight") // context → models
      h.runCommand("analyze.tabRight") // models → extra
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Session cost: $2.50")
    } finally {
      h.close()
      h.restore()
    }
  })

  it("drops a superseded family response so an older request cannot repaint", async () => {
    const h = makeHarness()
    try {
      h.setMessages([user, assistant])
      familyState.deferred = true
      analyze.openAnalyze(h.context, h.host, "ses_test")
      h.timers[0]()
      h.paint()
      expect(familyState.pending).toHaveLength(1)

      // A message change triggers a newer analysis + family request.
      h.setMessages([user, assistant, { ...assistant, id: "a2" }])
      h.fireInterval()
      expect(state.analyzeCalls).toBe(2)
      expect(familyState.pending).toHaveLength(2)

      // Resolve the OLD request first: its sequence is stale and must be
      // discarded. Resolve the new one last with different numbers.
      familyState.pending[0].resolve(familySnapshot(111, 1))
      await flushMicrotasks()
      h.paint()
      expect(collectText(h.getTree()).join("")).not.toContain("Models")

      familyState.pending[1].resolve(familySnapshot(222, 9.5))
      await flushMicrotasks()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Models")

      h.runCommand("analyze.tabRight")
      h.runCommand("analyze.tabRight")
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Session cost: $9.50")
    } finally {
      h.close()
      h.restore()
    }
  })
})
