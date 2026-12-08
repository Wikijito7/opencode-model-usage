import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import { ACCOUNTING_VERSION } from "@model-usage/usage-domain"
import {
  SIDEBAR_CACHE_LIMIT,
  SIDEBAR_CACHE_VERSION,
  disableSidebarCache,
  enableSidebarCache,
  flushSidebarCache,
  isSidebarCacheEnabled,
  loadSidebarCacheEntry,
  saveSidebarCacheEntry,
  sidebarCacheFilePath,
  type SidebarCacheWrite,
} from "@model-usage/v2/sidebar-cache"
import type { FamilyUsageSnapshot } from "@model-usage/v2/family-data"
import { sidebarAggregatesDir } from "@model-usage/v2/sidebar-aggregates"

/**
 * Behaviour tests for the v2 sidebar disk cache (L2).
 *
 * The module owns the cross-process stale-while-revalidate tier: it persists
 * validated family snapshots to `.sidebar-cache.json`, is opt-in (so tests and
 * non-TUI consumers never touch a developer's real cache), bounds the file at
 * {@link SIDEBAR_CACHE_LIMIT} roots, rejects structurally invalid or
 * accounting-stale entries, and replaces the file atomically.
 *
 * Every test runs against a throwaway directory (`mkdtempSync`) so the real
 * `sidebarAggregatesDir()/.sidebar-cache.json` (i.e.
 * `~/.cache/opencode/model-usage/.sidebar-cache.json`, or the equivalent under
 * `$XDG_CACHE_HOME`) is never read or written. `setTimeout`/`Date.now` are
 * spied on so the 500 ms debounce and the default `savedAt` stamp are
 * deterministic instead of wall-clock dependent.
 */

const SAVE_DEBOUNCE_MS = 500
const MAX_BYTES = 4 * 1024 * 1024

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

let dir: string
let cacheFile: string

function fire(timer: DeferredTimer | undefined) {
  if (!timer) throw new Error("no timer to fire")
  timer.fn()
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

function snapshot(overrides: Partial<FamilyTotals> = {}): FamilyUsageSnapshot {
  return { totals: totals(overrides), breakdown: breakdown() }
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshot: snapshot(),
    fingerprint: "0",
    savedAt: now,
    accountingVersion: ACCOUNTING_VERSION,
    ...overrides,
  }
}

function writeRaw(content: string | Buffer): void {
  mkdirSync(dirname(cacheFile), { recursive: true })
  writeFileSync(cacheFile, content)
}

function writeCache(entries: Record<string, unknown>, document: Record<string, unknown> = {}): void {
  writeRaw(JSON.stringify({ version: SIDEBAR_CACHE_VERSION, entries, ...document }))
}

function readCache(): {
  version: number
  entries: Record<string, WriteEntryShape>
} {
  return JSON.parse(readFileSync(cacheFile, "utf-8"))
}

interface WriteEntryShape {
  snapshot: FamilyUsageSnapshot
  fingerprint: string
  savedAt: number
  accountingVersion: number
}

beforeEach(() => {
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

  disableSidebarCache()
  dir = mkdtempSync(join(tmpdir(), "mu-sidebar-cache-"))
  cacheFile = join(dir, "nested", "profile", ".sidebar-cache.json")
  enableSidebarCache({ filePath: cacheFile })
})

afterEach(() => {
  disableSidebarCache()
  setTimeoutSpy.mockRestore()
  clearTimeoutSpy.mockRestore()
  nowSpy.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

// ─── Opt-in ──────────────────────────────────────────────────────────────────

describe("sidebar disk cache opt-in", () => {
  it("does nothing until enableSidebarCache is called", () => {
    disableSidebarCache()

    expect(isSidebarCacheEnabled()).toBe(false)
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })
    flushSidebarCache()

    expect(timers).toHaveLength(0)
    expect(existsSync(cacheFile)).toBe(false)
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("reports the override path and the cache-dir default", () => {
    expect(sidebarCacheFilePath()).toBe(cacheFile)

    disableSidebarCache()
    enableSidebarCache()

    const defaultPath = sidebarCacheFilePath()
    // Default lives beside the aggregates DB, outside the watched plugins dir.
    expect(defaultPath).toBe(join(sidebarAggregatesDir(), ".sidebar-cache.json"))
    expect(defaultPath.startsWith(sidebarAggregatesDir())).toBe(true)
    expect(defaultPath).not.toContain("/.config/opencode/plugins/")
  })

  it("toggles the enabled flag through enable/disable", () => {
    expect(isSidebarCacheEnabled()).toBe(true)
    disableSidebarCache()
    expect(isSidebarCacheEnabled()).toBe(false)
    enableSidebarCache({ filePath: cacheFile })
    expect(isSidebarCacheEnabled()).toBe(true)
  })

  it("drops in-memory entries when switching to a different profile", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0", savedAt: now })
    flushSidebarCache()
    expect(loadSidebarCacheEntry("root")).not.toBeNull()

    const other = join(dir, "other", ".sidebar-cache.json")
    enableSidebarCache({ filePath: other })

    // The previous profile's snapshot must not leak into the new one.
    expect(sidebarCacheFilePath()).toBe(other)
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("keeps in-memory entries when re-enabled with the same profile", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot({ tokensOutput: 42 }), fingerprint: "0" })
    enableSidebarCache({ filePath: cacheFile })

    expect(loadSidebarCacheEntry("root")?.snapshot.totals.tokensOutput).toBe(42)
  })
})

// ─── Load / validation ───────────────────────────────────────────────────────

describe("sidebar disk cache load", () => {
  it("returns null when the file is missing", () => {
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("returns null for unparsable JSON", () => {
    writeRaw("{ this is not json")
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("returns null when the document is not an object", () => {
    writeRaw(JSON.stringify([entry()]))
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("returns null for a shape-version mismatch", () => {
    writeCache({ root: entry() }, { version: SIDEBAR_CACHE_VERSION + 1 })
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("returns null when entries is not an object", () => {
    writeCache([entry()] as unknown as Record<string, unknown>)
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("refuses a pathologically large file instead of parsing it", () => {
    writeRaw(Buffer.alloc(MAX_BYTES + 1, 0x7b))
    expect(loadSidebarCacheEntry("root")).toBeNull()
  })

  it("loads every validated field unchanged", () => {
    writeCache({ root: entry({ fingerprint: "12", savedAt: 1_600_000_000_000 }) })

    const loaded = loadSidebarCacheEntry("root")
    expect(loaded).not.toBeNull()
    expect(loaded!.snapshot.totals.tokensOutput).toBe(350)
    expect(loaded!.snapshot.breakdown).toHaveLength(1)
    expect(loaded!.fingerprint).toBe("12")
    expect(loaded!.savedAt).toBe(1_600_000_000_000)
    expect(loaded!.accountingVersion).toBe(ACCOUNTING_VERSION)
  })

  it("skips empty root keys but loads their siblings", () => {
    writeCache({ "": entry(), root: entry({ fingerprint: "7" }) })

    expect(loadSidebarCacheEntry("")).toBeNull()
    expect(loadSidebarCacheEntry("root")?.fingerprint).toBe("7")
  })

  it("drops an entry written under a different accounting version", () => {
    writeCache({
      stale: entry({ accountingVersion: ACCOUNTING_VERSION + 1 }),
      root: entry({ fingerprint: "fresh" }),
    })

    expect(loadSidebarCacheEntry("stale")).toBeNull()
    expect(loadSidebarCacheEntry("root")?.fingerprint).toBe("fresh")
  })

  it("drops an entry whose snapshot fails structural validation", () => {
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["non-object snapshot", { snapshot: "nope" }],
      ["missing totals", { snapshot: { breakdown: breakdown() } }],
      [
        "non-numeric totals field",
        { snapshot: { totals: { ...totals(), tokens: "1155" }, breakdown: breakdown() } },
      ],
      ["breakdown not an array", { snapshot: { totals: totals(), breakdown: {} } }],
      [
        "one corrupt breakdown row",
        {
          snapshot: {
            totals: totals(),
            breakdown: [breakdown()[0], { ...breakdown()[0], messages: "3" }],
          },
        },
      ],
      [
        "non-string provider id",
        {
          snapshot: {
            totals: totals(),
            breakdown: [{ ...breakdown()[0], providerID: 42 }],
          },
        },
      ],
    ]

    for (const [label, value] of invalid) {
      writeCache({ root: entry(value) })
      disableSidebarCache()
      enableSidebarCache({ filePath: cacheFile })
      const loaded = loadSidebarCacheEntry("root")
      if (loaded !== null) throw new Error(`expected a null load for: ${label}`)
      expect(loaded).toBeNull()
    }
  })

  it("accepts null provider/model ids in a breakdown row", () => {
    const row = { ...breakdown()[0], providerID: null, modelID: null }
    writeCache({ root: entry({ snapshot: { totals: totals(), breakdown: [row] } }) })

    const loaded = loadSidebarCacheEntry("root")
    expect(loaded).not.toBeNull()
    expect(loaded!.snapshot.breakdown[0].providerID).toBeNull()
    expect(loaded!.snapshot.breakdown[0].modelID).toBeNull()
  })

  it("drops entries with a non-string fingerprint or a non-finite savedAt", () => {
    writeCache({
      badFingerprint: entry({ fingerprint: 7 }),
      badSavedAt: entry({ savedAt: "yesterday" }),
      infiniteSavedAt: entry({ savedAt: Number.POSITIVE_INFINITY }),
      root: entry({ fingerprint: "ok" }),
    })

    expect(loadSidebarCacheEntry("badFingerprint")).toBeNull()
    expect(loadSidebarCacheEntry("badSavedAt")).toBeNull()
    expect(loadSidebarCacheEntry("infiniteSavedAt")).toBeNull()
    expect(loadSidebarCacheEntry("root")?.fingerprint).toBe("ok")
  })

  it("returns null for an empty root without touching the file", () => {
    writeCache({ root: entry() })
    expect(loadSidebarCacheEntry("")).toBeNull()
  })

  it("trims an oversized file down to the limit on load, keeping the newest", () => {
    const entries: Record<string, unknown> = {}
    for (let i = 1; i <= SIDEBAR_CACHE_LIMIT + 5; i += 1) {
      entries[`root-${i}`] = entry({ savedAt: i })
    }
    writeCache(entries)

    expect(loadSidebarCacheEntry(`root-${SIDEBAR_CACHE_LIMIT + 5}`)).not.toBeNull()
    expect(loadSidebarCacheEntry(`root-${SIDEBAR_CACHE_LIMIT - 4}`)).not.toBeNull()
    expect(loadSidebarCacheEntry("root-5")).toBeNull()

    // A rewrite persists the trimmed set, not the oversized original.
    flushSidebarCache()
    expect(Object.keys(readCache().entries)).toHaveLength(SIDEBAR_CACHE_LIMIT)
  })
})

// ─── Save / debounce / LRU ───────────────────────────────────────────────────

describe("sidebar disk cache save", () => {
  it("does not touch disk before the debounce fires", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })

    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(SAVE_DEBOUNCE_MS)
    expect(existsSync(cacheFile)).toBe(false)
  })

  it("coalesces a burst of saves into one write that contains every entry", () => {
    saveSidebarCacheEntry("a", { snapshot: snapshot({ sessionID: "a" }), fingerprint: "1" })
    saveSidebarCacheEntry("b", { snapshot: snapshot({ sessionID: "b" }), fingerprint: "2" })
    saveSidebarCacheEntry("c", { snapshot: snapshot({ sessionID: "c" }), fingerprint: "3" })

    expect(timers).toHaveLength(1)
    expect(existsSync(cacheFile)).toBe(false)

    fire(timers[0])

    const document = readCache()
    expect(document.version).toBe(SIDEBAR_CACHE_VERSION)
    expect(Object.keys(document.entries).sort()).toEqual(["a", "b", "c"])
    expect(document.entries.b.fingerprint).toBe("2")
  })

  it("flushes a pending write immediately and cancels the timer", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })
    expect(timers[0].cleared).toBe(false)

    flushSidebarCache()

    expect(timers[0].cleared).toBe(true)
    expect(existsSync(cacheFile)).toBe(true)
    expect(readCache().entries.root.snapshot.totals.tokensOutput).toBe(350)
  })

  it("stamps savedAt with Date.now when the caller omits it", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })
    flushSidebarCache()

    expect(readCache().entries.root.savedAt).toBe(now)
  })

  it("stamps savedAt with Date.now when the caller supplies a non-finite value", () => {
    saveSidebarCacheEntry("root", {
      snapshot: snapshot(),
      fingerprint: "0",
      savedAt: Number.NaN,
    })
    flushSidebarCache()

    expect(readCache().entries.root.savedAt).toBe(now)
  })

  it("writes the accounting version alongside the snapshot", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })
    flushSidebarCache()

    expect(readCache().entries.root.accountingVersion).toBe(ACCOUNTING_VERSION)
  })

  it("never persists a null snapshot, keeping the last known-good disk entry", () => {
    saveSidebarCacheEntry("root", {
      snapshot: snapshot({ tokensOutput: 111 }),
      fingerprint: "0",
      savedAt: now - 5_000,
    })
    flushSidebarCache()
    timers = []

    saveSidebarCacheEntry("root", {
      snapshot: null as unknown as FamilyUsageSnapshot,
      fingerprint: "99",
      savedAt: now,
    })

    expect(timers).toHaveLength(0)
    const loaded = loadSidebarCacheEntry("root")
    expect(loaded!.snapshot.totals.tokensOutput).toBe(111)
    expect(loaded!.fingerprint).toBe("0")
    expect(loaded!.savedAt).toBe(now - 5_000)
  })

  it("ignores an empty root and a missing write record", () => {
    saveSidebarCacheEntry("", { snapshot: snapshot(), fingerprint: "0" })
    saveSidebarCacheEntry("root", undefined as unknown as SidebarCacheWrite)

    expect(timers).toHaveLength(0)
    flushSidebarCache()
    expect(existsSync(cacheFile)).toBe(false)
  })

  it("keeps at most SIDEBAR_CACHE_LIMIT roots, evicting the oldest savedAt", () => {
    for (let i = 1; i <= SIDEBAR_CACHE_LIMIT + 10; i += 1) {
      saveSidebarCacheEntry(`root-${i}`, {
        snapshot: snapshot({ sessionID: `root-${i}` }),
        fingerprint: String(i),
        savedAt: i,
      })
    }
    flushSidebarCache()

    const keys = Object.keys(readCache().entries)
    expect(keys).toHaveLength(SIDEBAR_CACHE_LIMIT)
    expect(keys).toContain("root-11")
    expect(keys).toContain(`root-${SIDEBAR_CACHE_LIMIT + 10}`)
    expect(keys).not.toContain("root-10")
  })

  it("never evicts the root being written, even when it is the oldest", () => {
    for (let i = 1; i <= SIDEBAR_CACHE_LIMIT; i += 1) {
      saveSidebarCacheEntry(`root-${i}`, {
        snapshot: snapshot({ sessionID: `root-${i}` }),
        fingerprint: String(i),
        savedAt: i,
      })
    }

    // Older than every existing entry: a naive LRU would evict it immediately.
    saveSidebarCacheEntry("keep-me", {
      snapshot: snapshot({ sessionID: "keep-me" }),
      fingerprint: "keep",
      savedAt: 0,
    })
    flushSidebarCache()

    const keys = Object.keys(readCache().entries)
    expect(keys).toHaveLength(SIDEBAR_CACHE_LIMIT)
    expect(keys).toContain("keep-me")
    expect(keys).toContain(`root-${SIDEBAR_CACHE_LIMIT}`)
    expect(keys).not.toContain("root-1")
  })
})

// ─── Atomic writes ───────────────────────────────────────────────────────────

describe("sidebar disk cache atomic writes", () => {
  it("writes versioned JSON through a temp file that is renamed away", () => {
    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "0" })
    flushSidebarCache()

    expect(existsSync(`${cacheFile}.tmp`)).toBe(false)
    const document = readCache()
    expect(document.version).toBe(SIDEBAR_CACHE_VERSION)
    expect(document.entries.root.snapshot.totals.tokensOutput).toBe(350)
  })

  it("ignores a leftover temp file from a crashed writer", () => {
    writeCache({ root: entry({ fingerprint: "intact" }) })
    writeFileSync(`${cacheFile}.tmp`, "{ truncated")

    expect(loadSidebarCacheEntry("root")?.fingerprint).toBe("intact")

    saveSidebarCacheEntry("root", { snapshot: snapshot(), fingerprint: "updated" })
    flushSidebarCache()

    expect(existsSync(`${cacheFile}.tmp`)).toBe(false)
    expect(readCache().entries.root.fingerprint).toBe("updated")
  })

  it("leaves the previous file intact when the temp write fails", () => {
    saveSidebarCacheEntry("root", {
      snapshot: snapshot({ tokensOutput: 111 }),
      fingerprint: "old",
      savedAt: now - 1_000,
    })
    flushSidebarCache()
    const before = readFileSync(cacheFile, "utf-8")

    // A directory at the temp path makes writeFileSync throw (EISDIR), the
    // analogue of a crash between write and rename.
    mkdirSync(`${cacheFile}.tmp`, { recursive: true })

    expect(() => flushSidebarCache()).not.toThrow()

    expect(readFileSync(cacheFile, "utf-8")).toBe(before)
    expect(loadSidebarCacheEntry("root")?.fingerprint).toBe("old")
  })
})
