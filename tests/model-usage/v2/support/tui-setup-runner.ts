import { beforeAll, beforeEach, describe, expect, it, mock } from "bun:test"
import { join } from "node:path"

const root = join(import.meta.dir, "..", "..", "..", "..", "model-usage")
const pluginPath = (...parts: string[]) => join(root, ...parts)
const calls: unknown[][] = []
const handles = new Map<string, (event: { data: { sessionID: string } }) => void>()
const client = {
  refresh: (id: string) => calls.push(["refresh", id]),
  dispose: () => calls.push(["dispose ledger"]),
}
const context = {
  location: "location",
  data: {
    location: { model: { list: () => [{ providerID: "provider", id: "model", cost: [{ input: 1, output: 2 }] }] } },
    on(name: string, handler: (event: { data: { sessionID: string } }) => void) {
      handles.set(name, handler)
      return () => { handles.delete(name) }
    },
  },
  ui: { slot: (slot: { append: string }) => calls.push(["slot", slot.append]) },
}
let setup: (context: unknown) => () => void

beforeAll(async () => {
  mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (config: unknown) => config } }))
  const jsx = { jsx: () => null, jsxs: () => null, jsxDEV: () => null, Fragment: Symbol("fragment") }
  mock.module("@opentui/solid/jsx-runtime", () => jsx)
  mock.module("@opentui/solid/jsx-dev-runtime", () => jsx)
  mock.module(pluginPath("wlib", "src", "host", "v2.ts"), () => ({ createV2Host: () => ({ adapter: true }) }))
  mock.module(pluginPath("v2", "ledger-sidebar.tsx"), () => ({ default: () => null }))
  mock.module(pluginPath("v2", "usage-ledger-client.ts"), () => ({
    createUsageLedgerClient: (models: unknown) => { calls.push(["start ledger", models]); return client },
  }))
  mock.module(pluginPath("v2", "session-analysis-client.ts"), () => ({
    enableSessionAnalysisWorker: () => calls.push(["enable analysis worker"]),
    disposeSessionAnalysisWorker: () => calls.push(["dispose analysis worker"]),
  }))
  mock.module(pluginPath("v2", "usage.tsx"), () => ({ registerUsageCommand: () => calls.push(["usage command"]) }))
  mock.module(pluginPath("v2", "analyze.tsx"), () => ({
    registerAnalyzeCommand: () => calls.push(["analyze command"]),
    clearRecentAnalysis: () => calls.push(["clear analyses"]),
  }))
  const entry = await import(pluginPath("tui.tsx"))
  setup = entry.default.setup
})

beforeEach(() => {
  calls.length = 0
  handles.clear()
})

describe("TUI ledger cutover", () => {
  it("starts the ledger with effective prices and registers the sidebar and commands", () => {
    const dispose = setup(context)
    try {
      expect(calls).toEqual([
        ["enable analysis worker"], ["start ledger", [{ providerID: "provider", modelID: "model", cost: [{ input: 1, output: 2 }] }]],
        ["slot", "sidebar.content"], ["usage command"], ["analyze command"],
      ])
    } finally { dispose() }
  })

  it("routes changes to the ledger and disposes both workers exactly once", () => {
    const dispose = setup(context)
    const events = ["session.created", "session.deleted", "session.forked", "session.revert.cleared",
      "session.revert.committed", "session.step.ended", "session.usage.updated"]
    expect([...handles.keys()].sort()).toEqual(events)
    for (const name of events) handles.get(name)?.({ data: { sessionID: name } })
    expect(calls.filter(([kind]) => kind === "refresh")).toEqual(events.map((name) => ["refresh", name]))
    dispose()
    dispose()
    expect(handles.size).toBe(0)
    expect(calls.slice(-3)).toEqual([["dispose ledger"], ["dispose analysis worker"], ["clear analyses"]])
    expect(calls.filter(([kind]) => kind === "dispose ledger")).toHaveLength(1)
  })
})
