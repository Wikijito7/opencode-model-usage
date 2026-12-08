import { describe, it, expect, beforeAll, beforeEach, afterEach, mock, spyOn } from "bun:test"
import { createSignal, fakeSolid } from "./support/fake-solid"
import { installQuotaMock, quotaState, resetQuotaMockState } from "./support/quota-mock"
import { getComputeCalls, installDomainMock, resetComputeCalls } from "./support/domain-mock"

// ─── Headless rendering ─────────────────────────────────────────────────────
//
// `sidebar.tsx` is host-free apart from Solid signals, and the OpenTUI renderer
// needs a live terminal. The reactive runtime comes from the shared test helper
// (so every file that mocks `solid-js` resolves to one signal graph); the JSX
// runtime is replaced so the tree is just `{ __jsx, props }`.

const jsx = (type: unknown, props: Record<string, unknown> | undefined) =>
  typeof type === "function"
    ? (type as (p: unknown) => unknown)(props)
    : { __jsx: type, props: props ?? {} }
const Fragment = (props: { children?: unknown }) => props?.children ?? null
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment }

const ZERO_TOTALS = {
  peakInputTokens: 0,
  outputTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoningTokens: 0,
  nonCachedInput: 0,
  inputCost: 0,
  outputCost: 0,
}

let UsageSidebar: (props: unknown) => unknown
let store: typeof import("@model-usage/v2/quota-store")

// Mocks are registered at test runtime (`beforeAll`) and share their state via
// the support helpers, so the first-registration-wins registry serves every
// quota/component test file identically.
beforeAll(() => {
  mock.module("solid-js", () => fakeSolid)
  mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime)
  mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime)
  mock.module("@opentui/solid", () => ({
    ...jsxRuntime,
    createElement: (type: unknown) => ({ __jsx: type, props: {} as Record<string, unknown> }),
    createComponent: (fn: (props: unknown) => unknown, props: unknown) => fn(props),
    spread: (target: { props: Record<string, unknown> }, props: unknown) => {
      if (props && typeof props === "object") Object.assign(target.props, props as Record<string, unknown>)
      return target
    },
    mergeProps: (a: Record<string, unknown>, b: Record<string, unknown>) => ({ ...a, ...b }),
    insert: (_parent: unknown, child: unknown) => child,
  }))
  installQuotaMock()
  installDomainMock()

  UsageSidebar = (require("@model-usage/v2/sidebar") as { default: (props: unknown) => unknown }).default
  store = require("@model-usage/v2/quota-store") as typeof import("@model-usage/v2/quota-store")
})

// ─── Harness ────────────────────────────────────────────────────────────────

let now = 1_700_000_000_000
let nowSpy: ReturnType<typeof spyOn>

interface HarnessOptions {
  sessionID?: string
  config?: string
  sessionModel?: { providerID: string; id: string } | null
  prompt?: { providerID: string; modelID: string } | null
  messages?: unknown[]
  family?: string[]
  roots?: Record<string, string>
  familyTotals?: unknown
}

function makeHarness(opts: HarnessOptions = {}) {
  const sessionID = opts.sessionID ?? "s1"
  const [getMessages, setMessages] = createSignal<unknown[]>(opts.messages ?? [])
  const [getPrompt, setPrompt] = createSignal<unknown>(opts.prompt ?? null)
  const [getSessionModel, setSessionModel] = createSignal<unknown>(opts.sessionModel ?? null)
  const [getFamily, setFamily] = createSignal<string[]>(opts.family ?? [sessionID])
  const handlers: Record<string, (event: { data: { sessionID: string } }) => void> = {}
  const roots = opts.roots ?? {}

  const context = {
    ...(opts.config !== undefined ? { config: { model: opts.config } } : {}),
    location: "loc",
    data: {
      session: {
        get: (_id: string) => ({ model: getSessionModel() }),
        root: (id: string) => roots[id] ?? id,
        family: (_id: string) => getFamily(),
        message: { list: (_id: string) => getMessages() },
      },
      location: { model: { list: (_loc: unknown) => [] } },
      on: (event: string, fn: (e: { data: { sessionID: string } }) => void) => {
        handlers[event] = fn
        return () => {
          delete handlers[event]
        }
      },
    },
    ui: { model: { current: () => getPrompt() } },
  }

  const host = {
    theme: () => ({ fg: "fg", muted: "muted", success: "success", warning: "warning", red: "red" }),
  }

  return {
    sessionID,
    context,
    host,
    handlers,
    setMessages,
    setPrompt,
    setSessionModel,
    setFamily,
  }
}

type Harness = ReturnType<typeof makeHarness>

function render(harness: Harness, familyTotals?: unknown, pricingLookup?: unknown) {
  const props: Record<string, unknown> = {
    context: harness.context,
    host: harness.host,
    session_id: harness.sessionID,
  }
  if (familyTotals !== undefined) props.familyTotals = familyTotals
  if (pricingLookup !== undefined) props.pricingLookup = pricingLookup
  return (UsageSidebar as (p: unknown) => unknown)(props)
}

/** Flatten every string in a recorded JSX tree. */
function collectText(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined) return out
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (typeof node === "object") {
    const props = (node as { props?: { children?: unknown } }).props
    if (props && "children" in props) collectText(props.children, out)
  }
  return out
}

beforeEach(() => {
  fakeSolid.flushCleanups()
  resetQuotaMockState()
  resetComputeCalls()
  quotaState.intercept = true
  now = 1_700_000_000_000
  process.env.GITHUB_TOKEN = "test-token"
  store.resetQuotaStore()
  quotaState.copilotCalls = 0
  quotaState.goCalls = 0
  nowSpy = spyOn(Date, "now").mockImplementation(() => now)
})

afterEach(() => {
  fakeSolid.flushCleanups()
  store.resetQuotaStore()
  quotaState.intercept = false
  nowSpy.mockRestore()
  delete process.env.GITHUB_TOKEN
})

// ─── Header: active-model precedence + scope ────────────────────────────────

describe("active model precedence", () => {
  it("prefers config.model over the session, prompt and transcript", () => {
    const harness = makeHarness({
      config: "anthropic/claude",
      sessionModel: { providerID: "openai", id: "gpt" },
      prompt: { providerID: "prompt", modelID: "m" },
      messages: [{ type: "assistant", model: { providerID: "msg", id: "n" }, tokens: { input: 1 } }],
    })
    const text = collectText(render(harness))

    expect(text).toContain("Anthropic Usage")
    expect(text.some((line) => line.includes("Openai"))).toBe(false)
    expect(text.some((line) => line.includes("Prompt"))).toBe(false)
  })

  it("prefers session.model over the prompt and transcript", () => {
    const harness = makeHarness({
      sessionModel: { providerID: "openai", id: "gpt" },
      prompt: { providerID: "prompt", modelID: "m" },
      messages: [{ type: "assistant", model: { providerID: "msg", id: "n" }, tokens: { input: 1 } }],
    })
    const text = collectText(render(harness))

    expect(text).toContain("Openai Usage")
    expect(text.some((line) => line.includes("Prompt"))).toBe(false)
  })

  it("prefers the prompt model over the last assistant message", () => {
    const harness = makeHarness({
      prompt: { providerID: "prompt", modelID: "m" },
      messages: [{ type: "assistant", model: { providerID: "msg", id: "n" }, tokens: { input: 1 } }],
    })
    const text = collectText(render(harness))

    expect(text).toContain("Prompt Usage")
    expect(text.some((line) => line.includes("Msg"))).toBe(false)
  })

  it("falls back to the last assistant message's model", () => {
    const harness = makeHarness({
      messages: [
        { type: "assistant", model: { providerID: "first", id: "a" }, tokens: { input: 1 } },
        { type: "user" },
        { type: "assistant", model: { providerID: "msg", id: "n" }, tokens: { input: 2 } },
      ],
    })
    const text = collectText(render(harness))

    expect(text).toContain("Msg Usage")
  })

  it("renders nothing when no model can be resolved", () => {
    const harness = makeHarness({ messages: [] })
    expect(collectText(render(harness))).toEqual([])
  })
})

describe("header scope (removed)", () => {
  it("omits the scope label on a subagent tab even though it renders root-family totals", () => {
    const harness = makeHarness({
      sessionID: "sub",
      config: "anthropic/claude",
      roots: { sub: "root" },
      family: ["root"],
    })
    const text = collectText(render(harness))

    // The scope header was removed entirely: a subagent tab shows the root
    // family totals with no scope clarification line above "Cost estimation".
    expect(text).toContain("Anthropic Usage")
    expect(text.some((line) => line.includes("Subagent"))).toBe(false)
    expect(text.some((line) => line.includes("totals include root session"))).toBe(false)
    expect(text.some((line) => line.includes("Root session"))).toBe(false)
  })

  it("omits the scope label on a root with subagents", () => {
    const harness = makeHarness({
      sessionID: "root",
      config: "anthropic/claude",
      family: ["root", "sub"],
    })
    const text = collectText(render(harness))

    expect(text).toContain("Anthropic Usage")
    expect(text.some((line) => line.includes("Root session"))).toBe(false)
    expect(text.some((line) => line.includes("totals include subagents"))).toBe(false)
    expect(text.some((line) => line.includes("Subagent"))).toBe(false)
  })

  it("omits the scope line for a standalone session", () => {
    const harness = makeHarness({ sessionID: "s1", config: "anthropic/claude", family: ["s1"] })
    const text = collectText(render(harness))
    expect(text.some((line) => line.includes("Subagent") || line.includes("Root session"))).toBe(false)
  })

  it("renders the title immediately followed by the cost caption", () => {
    const harness = makeHarness({
      sessionID: "sub",
      config: "anthropic/claude",
      roots: { sub: "root" },
      family: ["root"],
    })
    const text = collectText(render(harness))

    const title = text.indexOf("Anthropic Usage")
    const caption = text.indexOf("Cost estimation")
    expect(title).toBeGreaterThanOrEqual(0)
    expect(caption).toBe(title + 1)
  })
})

// ─── familyTotals prop ──────────────────────────────────────────────────────

describe("familyTotals prop", () => {
  it("renders injected totals and skips the in-memory aggregation", () => {
    const harness = makeHarness({
      config: "anthropic/claude",
      messages: [{ type: "assistant", tokens: { input: 1 } }],
    })
    const injected = {
      ...ZERO_TOTALS,
      // The raw context aggregate is intentionally NOT rendered: only the
      // billed (non-cached) input belongs on the ↑ line.
      peakInputTokens: 999_999,
      nonCachedInput: 111,
      outputTokens: 222,
      cacheRead: 444,
      cacheWrite: 5,
      reasoningTokens: 6,
      inputCost: 1.5,
      outputCost: 2.5,
    }
    const text = collectText(render(harness, injected))

    expect(getComputeCalls()).toBe(0)
    expect(text.some((line) => line.includes("↑ 111 tokens"))).toBe(true)
    expect(text.some((line) => line.includes("222 tokens"))).toBe(true)
    expect(text.some((line) => line.includes("◎ 444 cache read"))).toBe(true)
    expect(text.some((line) => line.includes("5 cache write"))).toBe(true)
    expect(text.some((line) => line.includes("6 reasoning"))).toBe(true)
    // cacheHitRate = 444 / (444 + 111) = 80%.
    expect(text.some((line) => line.includes("80% cache hit"))).toBe(true)
    expect(text.some((line) => line.includes("$1.50"))).toBe(true)
    expect(text.some((line) => line.includes("$2.50"))).toBe(true)
    expect(text.some((line) => line.includes("$4.00"))).toBe(true)
    expect(text.some((line) => line.includes("999,999"))).toBe(false)

    // Original layout is locked: label padded to 26 columns, then `$` with no
    // extra space. No compact formatting (`1.5K`, `1.1e3`, …) and no padEnd(32).
    const billedLine = text.find((line) => line.startsWith("↑ "))
    const outputLine = text.find((line) => line.startsWith("↓ "))
    const cachedLine = text.find((line) => line.startsWith("◎ "))
    const totalLine = text.find((line) => line.startsWith("Total"))
    expect(billedLine).toBe("↑ 111 tokens".padEnd(26) + "$1.50")
    expect(outputLine).toBe("↓ 222 tokens".padEnd(26) + "$2.50")
    expect(cachedLine).toBe("◎ 444 cache read")
    expect(totalLine).toBe("Total".padEnd(26) + "$4.00")
    // The cost shard starts at column 26, not 32.
    expect(billedLine!.indexOf("$")).toBe(26)
    expect(outputLine!.indexOf("$")).toBe(26)
    expect(totalLine!.indexOf("$")).toBe(26)
  })

  it("renders the cost lines in the short-label order ↑, ↓, ✦, ◎, ✎, % hit", () => {
    const harness = makeHarness({ config: "anthropic/claude" })
    const injected = {
      ...ZERO_TOTALS,
      nonCachedInput: 111,
      outputTokens: 222,
      reasoningTokens: 6,
      cacheWrite: 5,
      cacheRead: 444,
      inputCost: 1.5,
      outputCost: 2.5,
    }
    const text = collectText(render(harness, injected))

    const billed = text.findIndex((line) => line.startsWith("↑ "))
    const output = text.findIndex((line) => line.startsWith("↓ "))
    const reasoning = text.findIndex((line) => line.startsWith("✦ "))
    const cacheWrite = text.findIndex((line) => line.startsWith("✎ "))
    const cacheRead = text.findIndex((line) => line.startsWith("◎ "))
    const hitRate = text.findIndex((line) => line.endsWith("% cache hit"))
    const total = text.findIndex((line) => line.startsWith("Total"))

    // Every line must be present…
    expect([billed, output, reasoning, cacheWrite, cacheRead, hitRate, total]).not.toContain(-1)
    // …in the documented order, with the hit rate last and above Total.
    expect(billed).toBeLessThan(output)
    expect(output).toBeLessThan(reasoning)
    expect(reasoning).toBeLessThan(cacheRead)
    expect(cacheRead).toBeLessThan(cacheWrite)
    expect(cacheWrite).toBeLessThan(hitRate)
    expect(hitRate).toBeLessThan(total)
    // Short labels: no verbose prefixes survive.
    expect(text.some((line) => line.includes("Billed input"))).toBe(false)
    expect(text.some((line) => line.includes("Cached read"))).toBe(false)
    // The $ shard sits at the original 26-column pad, not 32.
    expect(text[billed].indexOf("$")).toBe(26)
    expect(text[output].indexOf("$")).toBe(26)
    expect(text[total].indexOf("$")).toBe(26)
  })

  it("shows billed input, not the inflated billed+cached aggregate", () => {
    const harness = makeHarness({ config: "anthropic/claude" })
    const injected = {
      ...ZERO_TOTALS,
      // The historical bug: ↑ rendered peakInputTokens (input + cache read),
      // turning ~2M billed tokens into a 191M line.
      peakInputTokens: 191_000_000,
      nonCachedInput: 2_000_000,
      cacheRead: 189_000_000,
      outputTokens: 345_678,
      inputCost: 12.34,
      outputCost: 5.66,
    }
    const text = collectText(render(harness, injected))

    const billed = text.find((line) => line.includes("↑ "))
    expect(billed).toBeDefined()
    expect(billed).toContain("2,000,000 tokens")
    expect(billed).not.toContain("191,000,000")
    expect(billed).not.toContain("189,000,000")

    const cached = text.find((line) => line.includes("◎ "))
    expect(cached).toBeDefined()
    expect(cached).toContain("189,000,000 cache read")

    // cacheRead / (cacheRead + nonCachedInput) = 189M / 191M → 99%.
    expect(text.some((line) => line.includes("99% cache hit"))).toBe(true)
    expect(text.some((line) => line.includes("$12.34"))).toBe(true)
    expect(text.some((line) => line.includes("$5.66"))).toBe(true)
    expect(text.some((line) => line.includes("$18.00"))).toBe(true)
  })

  it("omits the cached-read line but reports a zero cache hit for billed-only usage", () => {
    const harness = makeHarness({ config: "anthropic/claude" })
    const injected = { ...ZERO_TOTALS, nonCachedInput: 10, outputTokens: 5 }
    const text = collectText(render(harness, injected))

    expect(text.some((line) => line.includes("↑ 10 tokens"))).toBe(true)
    expect(text.some((line) => line.includes("◎ "))).toBe(false)
    expect(text.some((line) => line.includes("0% cache hit"))).toBe(true)
  })

  it("accepts a Solid accessor for injected totals", () => {
    const harness = makeHarness({ config: "anthropic/claude" })
    const injected = { ...ZERO_TOTALS, outputTokens: 321 }
    const text = collectText(render(harness, () => injected))

    expect(getComputeCalls()).toBe(0)
    expect(text.some((line) => line.includes("321 tokens"))).toBe(true)
  })

  it("falls back to aggregation when the accessor returns null", () => {
    const harness = makeHarness({
      config: "anthropic/claude",
      messages: [{ type: "assistant", tokens: { input: 1 } }],
    })
    render(harness, () => null)

    expect(getComputeCalls()).toBe(1)
  })

  it("reuses a provided pricing index instead of rebuilding it from the catalog", () => {
    // The catalog is empty, so a rebuilt index would report $0. The provided
    // index (built once by the DB wrapper) must be the one the aggregation
    // resolves per message.
    const harness = makeHarness({
      config: "p/m",
      messages: [
        {
          type: "assistant",
          model: { id: "m", providerID: "p" },
          tokens: { input: 1_000_000, output: 1_000_000, cache: { read: 0, write: 0 } },
          cost: 3,
        },
      ],
    })
    // Input 1× / output 2× per token, so the provider-reported $3 splits 1/2.
    const entry = { providerID: "p", modelID: "m", input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
    const provided = {
      exact: new Map([[`p\u0000m`, entry]]),
      byModel: new Map([["m", entry]]),
    }

    const text = collectText(render(harness, undefined, provided))

    expect(text.some((line) => line.includes("↑ 1,000,000 tokens"))).toBe(true)
    expect(text.some((line) => line.includes("$1.00"))).toBe(true)
    expect(text.some((line) => line.includes("$2.00"))).toBe(true)
    expect(text.some((line) => line.includes("$3.00"))).toBe(true)
  })
})

// ─── Throttled totals fingerprint ──────────────────────────────────────────

describe("totals throttle", () => {
  it("computes immediately, then coalesces changes into a trailing recompute", () => {
    const harness = makeHarness({ config: "anthropic/claude", messages: [] })
    render(harness)
    expect(getComputeCalls()).toBe(1)

    const timers: Array<{ fn: () => void; ms: number }> = []
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)

    try {
      // First change inside the 200ms window: schedule, don't recompute.
      harness.setMessages([{ type: "assistant", tokens: { input: 1 } }])
      expect(getComputeCalls()).toBe(1)
      expect(timers).toHaveLength(1)
      expect(timers[0].ms).toBe(200)

      // Further changes in the same window must not schedule a second timer.
      harness.setMessages([{ type: "assistant", tokens: { input: 2 } }])
      harness.setMessages([{ type: "assistant", tokens: { input: 3 } }])
      expect(timers).toHaveLength(1)

      // Trailing edge fires: one recompute with the latest fingerprint.
      now += 200
      timers[0].fn()
      expect(getComputeCalls()).toBe(2)

      // A change after the window recomputes immediately (leading edge).
      now += 200
      harness.setMessages([{ type: "assistant", tokens: { input: 4 } }])
      expect(getComputeCalls()).toBe(3)
      expect(timers).toHaveLength(1)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it("schedules the trailing recompute for the remaining window time", () => {
    const harness = makeHarness({ config: "anthropic/claude", messages: [] })
    render(harness)
    expect(getComputeCalls()).toBe(1)

    const timers: Array<{ fn: () => void; ms: number }> = []
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
      timers.push({ fn, ms })
      return timers.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)

    try {
      now += 50
      harness.setMessages([{ type: "assistant", tokens: { input: 1 } }])
      expect(timers).toHaveLength(1)
      expect(timers[0].ms).toBe(150)
      expect(getComputeCalls()).toBe(1)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it("does not rebuild when a content-only delta leaves the fingerprint unchanged", () => {
    const harness = makeHarness({
      config: "anthropic/claude",
      messages: [{ type: "assistant", tokens: { input: 10 }, content: [{ type: "text", text: "a" }] }],
    })
    render(harness)
    expect(getComputeCalls()).toBe(1)

    // Streaming replaces `content` but keeps token/cost numbers identical.
    harness.setMessages([{ type: "assistant", tokens: { input: 10 }, content: [{ type: "text", text: "a".repeat(5000) }] }])

    // No new fingerprint → the trailing timer is never even scheduled.
    expect(getComputeCalls()).toBe(1)
  })
})

// ─── Reactive model switch (quota store) ────────────────────────────────────

describe("reactive model switch", () => {
  it("follows a mid-session prompt switch across Copilot, Go and none", async () => {
    quotaState.copilotImpl = async () => ({ percentRemaining: 80 })
    quotaState.goImpl = async () => ({ rolling: null, weekly: null, monthly: null })
    quotaState.goAuth = { type: "bearer", value: "key" }

    const harness = makeHarness({ prompt: null, sessionModel: null, messages: [] })
    render(harness)
    expect(store.getActiveQuotaKind()).toBeNull()
    expect(quotaState.copilotCalls).toBe(0)

    harness.setPrompt({ providerID: "github-copilot", modelID: "copilot" })
    expect(store.getActiveQuotaKind()).toBe("copilot")
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)

    harness.setPrompt({ providerID: "opencode", modelID: "opencode-go" })
    expect(store.getActiveQuotaKind()).toBe("go")
    await store.refreshGoQuota()
    expect(quotaState.goCalls).toBe(1)

    harness.setPrompt(null)
    expect(store.getActiveQuotaKind()).toBeNull()
  })
})

// ─── Compaction refresh ────────────────────────────────────────────────────

describe("compaction refresh", () => {
  it("refreshes Copilot on started and ended events for this session family only", async () => {
    quotaState.copilotImpl = async () => ({ percentRemaining: 80 })
    const harness = makeHarness({ config: "github-copilot/copilot", messages: [] })
    render(harness)

    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(1)
    expect(harness.handlers["session.compaction.started"]).toBeDefined()
    expect(harness.handlers["session.compaction.ended"]).toBeDefined()

    // An event for another root is ignored.
    now += store.QUOTA_EVENT_MIN_INTERVAL_MS
    harness.handlers["session.compaction.ended"]({ data: { sessionID: "other-root" } })
    await Promise.resolve()
    expect(quotaState.copilotCalls).toBe(1)

    // The authoritative `ended` event for this session refreshes.
    harness.handlers["session.compaction.ended"]({ data: { sessionID: "s1" } })
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(2)

    // `started` is wired too and can refresh after the event floor elapses.
    now += store.QUOTA_EVENT_MIN_INTERVAL_MS
    harness.handlers["session.compaction.started"]({ data: { sessionID: "s1" } })
    await store.refreshCopilotQuota()
    expect(quotaState.copilotCalls).toBe(3)
  })

  it("refreshes Go on a compaction event when Go is the active family", async () => {
    quotaState.goAuth = { type: "bearer", value: "key" }
    quotaState.goImpl = async () => ({ rolling: null, weekly: null, monthly: null })
    const harness = makeHarness({ config: "opencode/opencode-go", messages: [] })
    render(harness)

    await store.refreshGoQuota()
    expect(quotaState.goCalls).toBe(1)

    now += store.QUOTA_EVENT_MIN_INTERVAL_MS
    harness.handlers["session.compaction.ended"]({ data: { sessionID: "s1" } })
    await store.refreshGoQuota()
    expect(quotaState.goCalls).toBe(2)
  })
})
