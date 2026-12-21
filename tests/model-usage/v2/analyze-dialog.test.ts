import { describe, it, expect, mock, beforeAll, beforeEach } from "bun:test"
import { join } from "node:path"
import type { SessionAnalysisResult } from "@model-usage/v2/session-analysis"

const root = join(import.meta.dir, "..", "..", "..", "model-usage")

const familyState = {
  requests: [] as string[],
  /** When true the request stays pending until its resolver is called. */
  deferred: false,
  snapshot: null as unknown,
  pending: [] as Array<{ sessionID: string; resolve: (snapshot: unknown) => void }>,
}

const state = {
  analyzeCalls: 0,
  messages: [] as unknown[],
  revisions: [] as (string | undefined)[],
}

mock.module(join(root, "v2", "session-analysis-client.ts"), () => ({
  requestSessionAnalysis: (_sessionID: string, previous?: string): Promise<SessionAnalysisResult> => {
    state.revisions.push(previous)
    const revision = JSON.stringify(state.messages)
    if (revision === previous) return Promise.resolve({ kind: "unchanged" })
    state.analyzeCalls++
    return Promise.resolve({ kind: "ready", revision, messageCount: state.messages.length, analysis: {
      categories: [{ name: "USER", totalTokens: 1234, entries: [{ label: "prompt", tokens: 1234 }] }],
      estimatedTotal: 1234, topContributors: [], hasToolsSection: false, messageCount: state.messages.length,
      modelStats: [], switchesCount: 0, compactionSummary: null, sessionCost: 0, hotspotResults: [],
      rawSystemText: "", rawToolDefsText: "", toolDefsTokens: 0, syntheticTokens: 0,
    } })
  },
}))

const ledger = {
  conversationModels: (sessionID: string) => {
    familyState.requests.push(sessionID)
    if (!familyState.deferred) return Promise.resolve(familyState.snapshot as any)
    return new Promise<any>((resolve) => familyState.pending.push({ sessionID, resolve }))
  },
  subscribe: () => () => {},
}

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
  analyze.clearRecentAnalysis()
  state.analyzeCalls = 0
  state.messages = []
  state.revisions = []

  familyState.requests = []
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
    data: { session: { message: { list: () => { throw new Error("Analyze must not read the TUI message window") } } } },
  }

  return {
    host,
    context,
    setMessages: (next) => { state.messages = next },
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

    analyze.registerAnalyzeCommand(context, host, ledger)

    expect(registered).not.toBeNull()
    expect(registered.name).toBe("model-usage.analyze.show")
    expect(registered.name).not.toBe("analyze.show")
    expect(registered.slashName).toBe("analyze")
    expect(registered.title).toBe("Analyze Session Tokens")
    expect(registered.key.key).toBe("ctrl+shift+a")
    expect(typeof registered.run).toBe("function")
  })
})

describe("analyze transcript worker", () => {
  it("reopens a recently analyzed session without hiding the cached history", async () => {
    state.messages = Array.from({ length: 42 }, (_, id) => ({ id, text: "hello" }))
    const first = makeHarness()
    try {
      analyze.openAnalyze(first.host, "recent", ledger)
      first.timers[0]()
      await Promise.resolve()
      expect(state.analyzeCalls).toBe(1)
    } finally { first.close(); first.restore() }

    const reopened = makeHarness()
    try {
      analyze.openAnalyze(reopened.host, "recent", ledger)
      expect(collectText(reopened.getTree()).join("")).toContain("42 msgs")
      expect(state.revisions).toHaveLength(1)
      expect(collectText(reopened.getTree()).join("")).not.toContain("Loading session history")
    } finally { reopened.close(); reopened.restore() }
  })

  it("uses the complete worker count, reuses unchanged revisions, and refreshes same-length edits", async () => {
    const h = makeHarness()
    try {
      // More messages than the TUI normally projects at first paint.
      h.setMessages(Array.from({ length: 42 }, (_, id) => ({ id, text: "hello" })))
      analyze.openAnalyze(h.host, "ses_test", ledger)
      expect(state.revisions).toHaveLength(0)
      h.timers[0]()
      await Promise.resolve()
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("42 msgs")
      expect(state.analyzeCalls).toBe(1)

      h.fireInterval()
      await Promise.resolve()
      expect(state.revisions[1]).toBeDefined()
      expect(state.analyzeCalls).toBe(1)

      h.setMessages(state.messages.map((item, i) => i === 0 ? { id: 0, text: "world" } : item))
      h.fireInterval()
      h.paint()
      // Don't clear an existing result while the worker is in flight.
      expect(collectText(h.getTree()).join("")).toContain("42 msgs")
      await Promise.resolve()
      expect(state.analyzeCalls).toBe(2)
      h.runCommand("analyze.reload")
      expect(state.revisions.at(-1)).toBeUndefined()
    } finally { h.close(); h.restore() }
  })

  it("does not analyze when there is no active session", () => {
    const h = makeHarness()
    try {
      analyze.openAnalyze(h.host, "", ledger)
      expect(state.analyzeCalls).toBe(0)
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
        tokensReasoning: 10,
        tokensCacheRead: 300,
        tokensCacheWrite: 20,
        tokens: 1_320 + outputTokens,
      },
      attribution: null,
      models: [
        {
          providerID: "anthropic",
          modelID: "claude",
          cost,
          inputTokens: 1_000,
          outputTokens,
          visibleOutputTokens: outputTokens,
          cacheRead: 300,
          cacheWrite: 20,
          reasoningTokens: 10,
          msgCount: 2,
          peakInputTokens: 0,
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
      analyze.openAnalyze(h.host, "ses_test", ledger)
      h.timers[0]()
      await flushMicrotasks()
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
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("↑ 1,020  ↓ 510")
      expect(collectText(h.getTree()).join("")).toContain("1,530 tokens (100.0%)")
      h.runCommand("analyze.tabRight") // models → extra
      h.paint()
      expect(collectText(h.getTree()).join("")).toContain("Conversation cost: $2.50")
      expect(collectText(h.getTree()).join("")).toContain("total 1,530 tokens across 1 session")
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
      analyze.openAnalyze(h.host, "ses_test", ledger)
      h.timers[0]()
      await flushMicrotasks()
      h.paint()
      expect(familyState.pending).toHaveLength(1)

      // A message change triggers a newer analysis + family request.
      h.setMessages([user, assistant, { ...assistant, id: "a2" }])
      h.fireInterval()
      await flushMicrotasks()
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
      expect(collectText(h.getTree()).join("")).toContain("Conversation cost: $9.50")
    } finally {
      h.close()
      h.restore()
    }
  })
})
