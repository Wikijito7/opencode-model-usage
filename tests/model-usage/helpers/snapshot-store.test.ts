import { describe, expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { importLegacySnapshots, readSessionSnapshots, snapshotDatabasePath, updateSessionSnapshots } from "@model-usage/helpers/snapshot-store"
import { setup } from "@model-usage/server-setup"
import { ModelUsageServerPlugin } from "../../../model-usage-server"

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 21)
const system = { t: 4, ts: NOW, fragments: [{ label: "system", tokens: 4 }], rawText: "System snapshot" }
const tools = { t: 4, ts: NOW, fragments: [{ label: "read", tokens: 4 }], rawText: "Tool definitions" }

async function inTemp(run: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "mu-snapshots-"))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe("snapshot store", () => {
  it("does not create a database on a cold analyze read", () => inTemp((dir) => {
    const path = join(dir, "missing.db")
    expect(readSessionSnapshots("missing", path)).toEqual({})
    expect(existsSync(path)).toBe(false)
  }))

  it("deduplicates unchanged text and preserves writes from multiple activations", () => inTemp((dir) => {
    const path = join(dir, "snapshots.db")
    updateSessionSnapshots("a", () => ({ system, tools }), path, NOW)
    updateSessionSnapshots("b", () => ({ system }), path, NOW)
    updateSessionSnapshots("a", () => ({ tools: { ...tools, ts: NOW + 1 } }), path, NOW + 1)

    expect(readSessionSnapshots("a", path, NOW)).toEqual({ system, tools: { ...tools, ts: NOW + 1 } })
    expect(readSessionSnapshots("b", path, NOW)).toEqual({ system })
    const db = new Database(path, { readonly: true })
    try { expect(db.query("SELECT COUNT(*) AS count FROM snapshot_blob").get()).toEqual({ count: 2 }) }
    finally { db.close() }
  }))

  it("imports legacy JSON once without overwriting newer snapshots or touching the source file", () => inTemp((dir) => {
    const path = join(dir, "snapshots.db")
    const source = join(dir, "system-tokens.json")
    const original = JSON.stringify({ old: system, newer: system })
    writeFileSync(source, original)
    updateSessionSnapshots("newer", () => ({ system: { ...system, rawText: "Recent", ts: NOW + 10 } }), path, NOW + 10)

    importLegacySnapshots(path, dir)
    expect(readSessionSnapshots("old", path, NOW)).toEqual({ system })
    expect(readSessionSnapshots("newer", path, NOW).system?.rawText).toBe("Recent")
    expect(readFileSync(source, "utf8")).toBe(original)
    writeFileSync(source, JSON.stringify({ extra: system }))
    importLegacySnapshots(path, dir)
    expect(readSessionSnapshots("extra", path, NOW)).toEqual({})
  }))

  it("purges unused sessions and only their orphaned content", () => inTemp((dir) => {
    const path = join(dir, "snapshots.db")
    updateSessionSnapshots("unused", () => ({ system: { ...system, rawText: "orphan" } }), path, NOW)
    updateSessionSnapshots("read-recently", () => ({ system, tools }), path, NOW)
    expect(readSessionSnapshots("read-recently", path, NOW + 20 * DAY)).toEqual({ system, tools })
    updateSessionSnapshots("new", () => ({ tools: { ...tools, ts: NOW + 31 * DAY } }), path, NOW + 31 * DAY)

    expect(readSessionSnapshots("unused", path, NOW + 31 * DAY)).toEqual({})
    expect(readSessionSnapshots("read-recently", path, NOW + 31 * DAY)).toEqual({ system, tools })
    const db = new Database(path, { readonly: true })
    try { expect(db.query("SELECT COUNT(*) AS count FROM snapshot_blob").get()).toEqual({ count: 2 }) }
    finally { db.close() }
  }))

  it("captures through both host generations without cross-session overwrites", () => inTemp(async (dir) => {
    const previous = { cache: process.env.XDG_CACHE_HOME, db: process.env.OPENCODE_DB }
    process.env.XDG_CACHE_HOME = dir
    process.env.OPENCODE_DB = join(dir, "host.db")
    const pending: (() => void)[] = []
    const realTimeout = globalThis.setTimeout
    const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay !== 50) return realTimeout(fn, delay, ...args)
      pending.push(() => fn(...args))
      return { unref() {} }
    }) as typeof setTimeout)
    try {
      type Hook = (event: { sessionID: string; system: { text: string }[]; tools?: Record<string, { description: string }> }) => void
      let contextHook!: Hook
      await setup({ session: { hook: async (_name: string, handler: Hook) => { contextHook = handler } } } as never)
      const v1 = await ModelUsageServerPlugin()
      const v1Transform = v1["experimental.chat.system.transform"]

      contextHook({ sessionID: "v2", system: [{ text: "A system" }], tools: { read: { description: "Read" } } })
      await v1Transform({ sessionID: "v1", model: {} as never }, { system: ["Another system"] })
      await v1["tool.definition"]({ toolID: "grep" }, { description: "Search", parameters: {} })
      await v1["tool.definition"]({ toolID: "glob" }, { description: "Find files", parameters: {} })
      await v1Transform({ sessionID: "title", model: {} as never }, { system: ["You are a title generator"] })
      await v1["tool.definition"]({ toolID: "skip" }, { description: "Skip", parameters: {} })
      contextHook({ sessionID: "v2", system: [{ text: "A system" }], tools: {} })

      const path = snapshotDatabasePath()
      expect(readSessionSnapshots("v1", path).tools).toBeUndefined()
      expect(pending).toHaveLength(1)
      pending.shift()!()
      expect(readSessionSnapshots("v2", path).tools?.fragments.map((part) => part.label)).toEqual(["read"])
      expect(readSessionSnapshots("v1", path).tools?.fragments.map((part) => part.label)).toEqual(["grep", "glob"])
      expect(readSessionSnapshots("title", path)).toEqual({})

      await v1Transform({ sessionID: "v1", model: {} as never }, { system: ["Another system"] })
      await v1["tool.definition"]({ toolID: "grep" }, { description: "Search", parameters: {} })
      await v1["tool.definition"]({ toolID: "glob" }, { description: "Find files", parameters: {} })
      expect(pending).toHaveLength(0)
      const db = new Database(path, { readonly: true })
      try { expect(db.query("SELECT COUNT(*) AS count FROM snapshot_blob").get()).toEqual({ count: 4 }) }
      finally { db.close() }
    } finally {
      timeout.mockRestore()
      if (previous.cache === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previous.cache
      if (previous.db === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = previous.db
    }
  }))
})
