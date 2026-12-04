import { describe, it, expect, mock, beforeAll, afterAll, spyOn } from "bun:test"
import { estimateTokens } from "@model-usage/helpers/tokens"
import { splitSystemFragments } from "@model-usage/helpers/fragments"
import type { SystemSnapshot, ToolDefSnapshot } from "@model-usage/types"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// The v2 helper lives at `model-usage/server-setup.ts` (non-entrypoint; the
// combined entry is the flat root `model-usage-server.ts`). Its only host
// reference is a **type-only** `@opencode/plugin` import, which is erased at
// runtime, so these pure helpers load without a running host. The host module
// stub is kept as a defensive no-op (test-only, production untouched) in case a
// future refactor reintroduces a runtime host import, and the helper is loaded
// dynamically so its non-entrypoint exports can be exercised.
type ServerModule = typeof import("@model-usage/server-setup")
let server: ServerModule

beforeAll(async () => {
  mock.module("@opencode/plugin", () => ({ Plugin: { define: (config: unknown) => config } }))
  server = await import("@model-usage/server-setup")
})

// ─── isTitleGenerator ─────────────────────────────────────────────────────────

describe("isTitleGenerator", () => {
  it("detects the title-generator system case-insensitively", () => {
    expect(server.isTitleGenerator("You are a title generator.")).toBe(true)
    expect(server.isTitleGenerator("you are a TITLE GENERATOR for the session")).toBe(true)
    expect(server.isTitleGenerator("TITLE GENERATOR")).toBe(true)
  })

  it("detects the marker anywhere inside a larger assembled system", () => {
    expect(server.isTitleGenerator("prefix\ntitle generator\nsuffix")).toBe(true)
  })

  it("returns false for a normal system prompt", () => {
    expect(server.isTitleGenerator("You are OpenCode, an interactive CLI tool.")).toBe(false)
  })

  it("returns false for empty input", () => {
    expect(server.isTitleGenerator("")).toBe(false)
  })

  it("does not match a partial word (no 'generator')", () => {
    expect(server.isTitleGenerator("title generation service")).toBe(false)
  })
})

// ─── buildToolDefText ─────────────────────────────────────────────────────────

describe("buildToolDefText", () => {
  it("reconstructs the exact text sent to the provider", () => {
    const text = server.buildToolDefText("bash", { description: "Run a command", input: { type: "object" } })
    expect(text).toBe('Tool: bash\nDescription: Run a command\nParameters: {"type":"object"}')
  })

  it("emits an empty Parameters section when the definition has no input", () => {
    const text = server.buildToolDefText("noop", { description: "does nothing" })
    expect(text).toBe("Tool: noop\nDescription: does nothing\nParameters: ")
  })

  it("emits an empty Description when the definition has none", () => {
    const text = server.buildToolDefText("noop", { input: { a: 1 } })
    expect(text).toBe('Tool: noop\nDescription: \nParameters: {"a":1}')
  })
})

// ─── buildToolDefSnapshot ─────────────────────────────────────────────────────

describe("buildToolDefSnapshot", () => {
  it("returns null for undefined or empty tool sets", () => {
    expect(server.buildToolDefSnapshot(undefined)).toBeNull()
    expect(server.buildToolDefSnapshot({})).toBeNull()
  })

  it("builds fragments, a summed token total and rawText from the effective tools", () => {
    const tools = {
      bash: { description: "Run a command", input: { type: "object" } },
      read: { description: "Read a file", input: { type: "string" } },
    }
    const snapshot = server.buildToolDefSnapshot(tools)
    expect(snapshot).not.toBeNull()
    const snap = snapshot as NonNullable<typeof snapshot>

    const bashText = server.buildToolDefText("bash", tools.bash)
    const readText = server.buildToolDefText("read", tools.read)

    expect(snap.fragments).toEqual([
      { label: "bash", tokens: estimateTokens(bashText) },
      { label: "read", tokens: estimateTokens(readText) },
    ])
    expect(snap.t).toBe(snap.fragments.reduce((sum, f) => sum + f.tokens, 0))
    expect(snap.rawText).toBe(`${bashText}\n\n${readText}`)
    expect(typeof snap.ts).toBe("number")
    expect(snap.ts).toBeLessThanOrEqual(Date.now())
  })

  it("preserves the insertion order of the provided tools", () => {
    const snapshot = server.buildToolDefSnapshot({
      zeta: { description: "z", input: { z: 1 } },
      alpha: { description: "a", input: { a: 1 } },
    })
    expect(snapshot?.fragments.map((f) => f.label)).toEqual(["zeta", "alpha"])
  })

  it("tolerates a definition with no description or input", () => {
    const snapshot = server.buildToolDefSnapshot({ bare: {} })
    expect(snapshot?.fragments).toEqual([
      { label: "bare", tokens: estimateTokens("Tool: bare\nDescription: \nParameters: ") },
    ])
    expect(snapshot?.rawText).toBe("Tool: bare\nDescription: \nParameters: ")
  })
})

// ─── applyToolDefSnapshot ─────────────────────────────────────────────────────
//
// v2 delivers the complete effective tool set for each request, so the fold
// replaces (never accumulates) the session's snapshot. An empty set is NOT
// authoritative: it retains the last known definitions so a no-tool request
// (compaction, generate, filtered turn) cannot erase them. Only an explicit
// `{ clearOnEmpty: true }` removes the entry.

describe("applyToolDefSnapshot", () => {
  const bash = { description: "Run a command", input: { type: "object" } }
  const read = { description: "Read a file", input: { type: "string" } }

  it("stores a snapshot for a new session and reports a change", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    const changed = server.applyToolDefSnapshot(store, "s1", { bash })

    expect(changed).toBe(true)
    expect(store.s1).toBeDefined()
    expect(store.s1.fragments.map((f) => f.label)).toEqual(["bash"])
    expect(store.s1.rawText).toBe(server.buildToolDefText("bash", bash))
    expect(store.s1.t).toBe(estimateTokens(server.buildToolDefText("bash", bash)))
  })

  it("replaces the stored snapshot when the effective tool set changes", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    server.applyToolDefSnapshot(store, "s1", { bash })
    const first = store.s1

    const changed = server.applyToolDefSnapshot(store, "s1", { read })

    expect(changed).toBe(true)
    expect(store.s1).not.toBe(first)
    expect(store.s1.fragments.map((f) => f.label)).toEqual(["read"])
    expect(store.s1.rawText).toBe(server.buildToolDefText("read", read))
  })

  it("reports no change and keeps the stored object when the set is identical", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    server.applyToolDefSnapshot(store, "s1", { bash })
    const before = store.s1

    const changed = server.applyToolDefSnapshot(store, "s1", { bash })

    expect(changed).toBe(false)
    expect(store.s1).toBe(before)
  })

  it("retains the last known snapshot when the request sends no tools", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    server.applyToolDefSnapshot(store, "s1", { bash })
    const before = store.s1

    // `{}` and `undefined` are both the "complete effective set is empty"
    // signal; neither is authoritative on its own.
    expect(server.applyToolDefSnapshot(store, "s1", {})).toBe(false)
    expect(store.s1).toBe(before)
    expect(server.applyToolDefSnapshot(store, "s1", undefined)).toBe(false)
    expect(store.s1).toBe(before)
  })

  it("clears a snapshot only when the caller explicitly passes clearOnEmpty", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    server.applyToolDefSnapshot(store, "s1", { bash })

    expect(server.applyToolDefSnapshot(store, "s1", {}, { clearOnEmpty: true })).toBe(true)
    expect(store.s1).toBeUndefined()

    server.applyToolDefSnapshot(store, "s2", { bash })
    expect(server.applyToolDefSnapshot(store, "s2", undefined, { clearOnEmpty: true })).toBe(true)
    expect(store.s2).toBeUndefined()
  })

  it("is a no-op when the request sends no tools and no snapshot exists", () => {
    const store: Record<string, ToolDefSnapshot> = {}

    expect(server.applyToolDefSnapshot(store, "s1", {})).toBe(false)
    expect(server.applyToolDefSnapshot(store, "s1", undefined)).toBe(false)
    expect(server.applyToolDefSnapshot(store, "s1", {}, { clearOnEmpty: true })).toBe(false)
    expect(store).toEqual({})
  })

  it("leaves unrelated sessions untouched when updating or clearing one", () => {
    const store: Record<string, ToolDefSnapshot> = {}
    server.applyToolDefSnapshot(store, "other", { read })
    const otherBefore = store.other

    server.applyToolDefSnapshot(store, "s1", { bash })
    expect(store.other).toBe(otherBefore)

    server.applyToolDefSnapshot(store, "s1", undefined, { clearOnEmpty: true })
    expect(store.other).toBe(otherBefore)
    expect(store.other.fragments.map((f) => f.label)).toEqual(["read"])
  })
})

// ─── mergeSystemSnapshot ──────────────────────────────────────────────────────

/** Build a text whose char/4 estimate is exactly `tokens`. */
function textWithTokens(tokens: number): string {
  return "a".repeat(tokens * 4)
}

describe("mergeSystemSnapshot", () => {
  it("stores the first measurement and reports a change", () => {
    const store: Record<string, SystemSnapshot> = {}
    const allText = textWithTokens(100)
    const changed = server.mergeSystemSnapshot(store, "s1", allText, 1000)

    expect(changed).toBe(true)
    expect(store.s1.t).toBe(100)
    expect(store.s1.ts).toBe(1000)
    expect(store.s1.rawText).toBe(allText)
    expect(store.s1.fragments).toEqual(splitSystemFragments(allText))
  })

  it("treats an identical measurement inside the refresh window as no change", () => {
    const allText = textWithTokens(100)
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: allText },
    }
    const changed = server.mergeSystemSnapshot(store, "s1", allText, 1000 + 1000)

    expect(changed).toBe(false)
    expect(store.s1.ts).toBe(1000)
    expect(store.s1.rawText).toBe(allText)
  })

  it("refreshes the timestamp once the refresh window has elapsed", () => {
    const allText = textWithTokens(100)
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: allText },
    }
    const now = 1000 + 5 * 60 * 1000
    const changed = server.mergeSystemSnapshot(store, "s1", allText, now)

    expect(changed).toBe(true)
    expect(store.s1.ts).toBe(now)
  })

  it("treats drift exactly at the threshold (32) as no material change", () => {
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: textWithTokens(100) },
    }
    const changed = server.mergeSystemSnapshot(store, "s1", textWithTokens(132), 2000)
    expect(changed).toBe(false)
    expect(store.s1.t).toBe(100)
    expect(store.s1.ts).toBe(1000)
  })

  it("replaces the measurement when drift exceeds the threshold", () => {
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: textWithTokens(100) },
    }
    const newText = textWithTokens(133)
    const changed = server.mergeSystemSnapshot(store, "s1", newText, 2000)

    expect(changed).toBe(true)
    expect(store.s1.t).toBe(133)
    expect(store.s1.ts).toBe(2000)
    expect(store.s1.rawText).toBe(newText)
    expect(store.s1.fragments).toEqual(splitSystemFragments(newText))
  })

  it("backfills rawText/fragments on a legacy entry within drift", () => {
    const allText = textWithTokens(100)
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000 },
    }
    const changed = server.mergeSystemSnapshot(store, "s1", allText, 2000)

    expect(changed).toBe(true)
    expect(store.s1.rawText).toBe(allText)
    expect(store.s1.fragments).toEqual(splitSystemFragments(allText))
    expect(store.s1.ts).toBe(2000)
    // The backfill branch keeps the previously stored total.
    expect(store.s1.t).toBe(100)
  })

  it("backfills when fragments exist but are empty", () => {
    const allText = textWithTokens(100)
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [], rawText: "stale" },
    }
    const changed = server.mergeSystemSnapshot(store, "s1", allText, 2000)

    expect(changed).toBe(true)
    expect(store.s1.rawText).toBe(allText)
    expect(store.s1.fragments).toEqual(splitSystemFragments(allText))
  })

  it("replaces a sharply smaller measurement (compaction) with the new value", () => {
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 1000, ts: 1000, fragments: [{ label: "x", tokens: 1000 }], rawText: textWithTokens(1000) },
    }
    const compacted = textWithTokens(100)
    const changed = server.mergeSystemSnapshot(store, "s1", compacted, 2000)

    expect(changed).toBe(true)
    expect(store.s1.t).toBe(100)
    expect(store.s1.rawText).toBe(compacted)
    expect(store.s1.ts).toBe(2000)
  })

  it("does not treat a measurement exactly at 70% as compaction", () => {
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: textWithTokens(100) },
    }
    // 70 tokens is exactly 70% of 100: `70 < 70` is false, and the 30-token
    // drift is within threshold, so nothing changes.
    const changed = server.mergeSystemSnapshot(store, "s1", textWithTokens(70), 2000)
    expect(changed).toBe(false)
    expect(store.s1.t).toBe(100)
  })

  it("treats one token below the 70% line as compaction", () => {
    const store: Record<string, SystemSnapshot> = {
      s1: { t: 100, ts: 1000, fragments: [{ label: "x", tokens: 100 }], rawText: textWithTokens(100) },
    }
    const changed = server.mergeSystemSnapshot(store, "s1", textWithTokens(69), 2000)
    expect(changed).toBe(true)
    expect(store.s1.t).toBe(69)
  })

  it("keeps unrelated sessions intact when updating one", () => {
    const store: Record<string, SystemSnapshot> = {
      other: { t: 5, ts: 1, fragments: [{ label: "o", tokens: 5 }], rawText: "other" },
    }
    server.mergeSystemSnapshot(store, "s1", textWithTokens(100), 1000)
    expect(store.other).toEqual({
      t: 5,
      ts: 1,
      fragments: [{ label: "o", tokens: 5 }],
      rawText: "other",
    })
  })

  it("stores the provided timestamp rather than wall-clock time", () => {
    const store: Record<string, SystemSnapshot> = {}
    server.mergeSystemSnapshot(store, "s1", textWithTokens(10), 42)
    expect(store.s1.ts).toBe(42)
  })
})

// ─── setup(): in-memory cache hygiene (LRU / debounce / foreign merge) ───────
//
// `evictInPlace`, `saveTokens`, and `mergeExternalEntries` are private to the
// module, so the only honest way to pin them is through the public `setup()`
// entrypoint. A fresh module instance is imported per case (cache-busting
// query) and `homedir()` is redirected to a throwaway directory, so the
// module-level timers/stamps/cache never leak between tests and nothing is
// written to the user's real plugin directory.

const homes: string[] = []
let home = mkdtempSync(join(tmpdir(), "mu-server-"))
homes.push(home)

// Registered before any `setup()` import below runs. The pure helpers above do
// not consult `homedir`, so this is inert for them.
mock.module("node:os", () => ({ homedir: () => home, tmpdir }))

afterAll(() => {
  for (const dir of homes) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "mu-server-"))
  homes.push(dir)
  home = dir
  return dir
}

function tokensFile(): string {
  return join(home, ".config", "opencode", "plugins", "model-usage", "system-tokens.json")
}

function toolDefsFile(): string {
  return join(home, ".config", "opencode", "plugins", "model-usage", "tool-defs.json")
}

async function freshServer(caseName: string): Promise<ServerModule> {
  return (await import(`../../../model-usage/server-setup.ts?case=${caseName}`)) as ServerModule
}

interface SetupEventLike {
  sessionID: string
  system?: readonly { text?: string }[]
  tools?: Record<string, { description?: string; input?: unknown }>
}

/** Capture the `context` hook callback registered by `setup()`. */
function captureSetupContext() {
  let handler: ((event: SetupEventLike) => Promise<void> | void) | null = null
  const ctx = {
    session: {
      hook: async (_name: string, fn: (event: SetupEventLike) => Promise<void> | void) => {
        handler = fn
      },
    },
  } as unknown as Parameters<ServerModule["setup"]>[0]
  return {
    ctx,
    emit: async (event: SetupEventLike) => {
      if (!handler) throw new Error("context hook was not registered")
      await handler(event)
    },
  }
}

/** Wait past WRITE_DEBOUNCE_MS, then drain the serialized write queue. */
async function flushDebouncedWrites(): Promise<void> {
  await Bun.sleep(650)
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

function readTokensFile(): Record<string, SystemSnapshot> {
  return JSON.parse(readFileSync(tokensFile(), "utf-8"))
}

function readToolDefsFile(): Record<string, ToolDefSnapshot> {
  return JSON.parse(readFileSync(toolDefsFile(), "utf-8"))
}

const SYSTEM_TEXT = "x".repeat(40)

describe("setup cache hygiene", () => {
  it("evicts LRU entries in place and keeps the persisted map bounded", async () => {
    freshHome()
    const s = await freshServer("lru")
    const { ctx, emit } = captureSetupContext()
    await s.setup(ctx)

    for (let i = 0; i < 1100; i++) {
      await emit({ sessionID: `s${i}`, system: [{ text: SYSTEM_TEXT }], tools: {} })
    }
    await flushDebouncedWrites()

    const data = readTokensFile()
    // One flush: 1,100 entries > 1,000 cap → the 100 least-recently touched go.
    expect(Object.keys(data)).toHaveLength(1000)
    expect(data.s0).toBeUndefined()
    expect(data.s99).toBeUndefined()
    expect(data.s100).toBeDefined()
    expect(data.s1099).toBeDefined()

    // A later overflow wave is purged from the same live object: the file never
    // grows past the cap after a flush.
    for (let i = 1100; i < 1150; i++) {
      await emit({ sessionID: `s${i}`, system: [{ text: SYSTEM_TEXT }], tools: {} })
    }
    await flushDebouncedWrites()

    const after = readTokensFile()
    expect(Object.keys(after).length).toBeLessThanOrEqual(1000)
    expect(after.s1149).toBeDefined()
    expect(after.s100).toBeUndefined()
  }, 20000)

  it("seeds LRU recency from the disk ts for entries loaded from a previous process", async () => {
    freshHome()
    mkdirSync(join(home, ".config", "opencode", "plugins", "model-usage"), { recursive: true })
    const seed: Record<string, SystemSnapshot> = {}
    for (let i = 0; i <= 1000; i++) {
      seed[`s${i}`] = { t: 10, ts: i, fragments: [], rawText: "seed" }
    }
    writeFileSync(tokensFile(), JSON.stringify(seed))

    const s = await freshServer("seed-recency")
    const { ctx, emit } = captureSetupContext()
    await s.setup(ctx)
    await emit({ sessionID: "new", system: [{ text: SYSTEM_TEXT }], tools: {} })
    await flushDebouncedWrites()

    const data = readTokensFile()
    // 1,001 seeded + 1 new = 1,002; the 100 oldest by ts are evicted.
    expect(Object.keys(data)).toHaveLength(902)
    expect(data.s0).toBeUndefined()
    expect(data.s99).toBeUndefined()
    expect(data.s100).toBeDefined()
    expect(data.new).toBeDefined()
  }, 20000)

  it("coalesces a burst of token writes into a single debounced timer", async () => {
    freshHome()
    const s = await freshServer("debounce")
    const { ctx, emit } = captureSetupContext()
    await s.setup(ctx)

    const timerSpy = spyOn(globalThis, "setTimeout")
    await emit({ sessionID: "a", system: [{ text: SYSTEM_TEXT }], tools: {} })
    await emit({ sessionID: "b", system: [{ text: SYSTEM_TEXT }], tools: {} })
    expect(timerSpy).toHaveBeenCalledTimes(1)
    timerSpy.mockRestore()

    await flushDebouncedWrites()
    const data = readTokensFile()
    // The single flush serializes the latest cache state: neither write is lost.
    expect(Object.keys(data).sort()).toEqual(["a", "b"])
  }, 20000)

  it("merges foreign writes before persisting, without dropping them or resurrecting stale local values", async () => {
    freshHome()
    const s = await freshServer("merge")
    const { ctx, emit } = captureSetupContext()
    await s.setup(ctx)

    await emit({ sessionID: "localOld", system: [{ text: SYSTEM_TEXT }], tools: {} })
    await emit({ sessionID: "localNew", system: [{ text: SYSTEM_TEXT }], tools: {} })

    // Another writer (the v1 plugin shares this directory) lands entries after
    // our load but before the debounced flush.
    const future = Date.now() + 100_000
    writeFileSync(
      tokensFile(),
      JSON.stringify({
        foreign: { t: 7, ts: 1, fragments: [], rawText: "foreign" },
        localOld: { t: 111, ts: 1, fragments: [], rawText: "stale-disk" },
        localNew: { t: 222, ts: future, fragments: [], rawText: "newer-disk" },
      }),
    )

    await flushDebouncedWrites()
    const data = readTokensFile()

    // Unknown foreign key is folded in.
    expect(data.foreign).toBeDefined()
    expect(data.foreign.t).toBe(7)
    // A newer disk entry for the same session wins over the local one.
    expect(data.localNew.t).toBe(222)
    expect(data.localNew.rawText).toBe("newer-disk")
    // An older disk entry never clobbers the local (fresher) value.
    expect(data.localOld.rawText).not.toBe("stale-disk")
    expect(data.localOld.t).not.toBe(111)
  }, 20000)

  it("retains a session's tool definitions across an empty-set request", async () => {
    freshHome()
    const s = await freshServer("retain-defs")
    const { ctx, emit } = captureSetupContext()
    await s.setup(ctx)

    await emit({
      sessionID: "s1",
      system: [{ text: SYSTEM_TEXT }],
      tools: { bash: { description: "Run a command", input: { type: "object" } } },
    })
    await flushDebouncedWrites()
    expect(readToolDefsFile().s1.fragments.map((f) => f.label)).toEqual(["bash"])
    const before = readFileSync(toolDefsFile(), "utf-8")

    // No-tool request (compaction / generate / filtered turn) must not erase it.
    await emit({ sessionID: "s1", system: [{ text: SYSTEM_TEXT }], tools: {} })
    await flushDebouncedWrites()
    expect(readFileSync(toolDefsFile(), "utf-8")).toBe(before)

    // `undefined` is the same empty signal.
    await emit({ sessionID: "s1", system: [{ text: SYSTEM_TEXT }] })
    await flushDebouncedWrites()
    expect(readFileSync(toolDefsFile(), "utf-8")).toBe(before)

    expect(existsSync(toolDefsFile())).toBe(true)
  }, 20000)
})
