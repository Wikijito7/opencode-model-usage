import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, spyOn } from "bun:test"
import * as fs from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Behaviour tests for the plugin-scoped debug logger.
 *
 * The logger is deliberately quiet in production:
 *
 *   - `DEBUG` follows only `OPENCODE_COPILOT_DEBUG=true`; an unset/`"1"`
 *     env var enqueues nothing and writes nothing;
 *   - the log file lives under `$XDG_CACHE_HOME/opencode/model-usage/logs`, not
 *     inside the watched plugins directory (a write there makes OpenCode
 *     re-reconcile the plugin);
 *   - lines are buffered per tick and flushed with ONE append, so a per-message
 *     loop cannot pay a synchronous write per line;
 *   - Analyze itself does not emit per-message diagnostics.
 *
 * `appendFileSync`/`mkdirSync` are spied on (and restored per test) rather than
 * replacing `node:fs`: module mocks leak across files in one bun process and
 * would break every other suite that touches the filesystem. Each env scenario
 * loads a cache-busted logger instance so `DEBUG` is re-evaluated.
 */

const modelUsageRoot = join(import.meta.dir, "..", "..", "..", "model-usage")
const debugPath = join(modelUsageRoot, "helpers", "debug.ts")

interface AppendCall {
  path: string
  chunk: string
}

let appendCalls: AppendCall[] = []
let mkdirCalls: string[] = []
let fsSpies: Array<{ mockRestore: () => void }> = []
let flushes: Array<() => void> = []
let timeoutSpy: { mockRestore: () => void }

function installFsSpies(): void {
  appendCalls = []
  mkdirCalls = []
  fsSpies = [
    spyOn(fs, "appendFileSync").mockImplementation(((path: unknown, chunk: unknown) => {
      appendCalls.push({ path: String(path), chunk: String(chunk) })
    }) as typeof fs.appendFileSync),
    spyOn(fs, "mkdirSync").mockImplementation(((path: unknown) => {
      mkdirCalls.push(String(path))
    }) as typeof fs.mkdirSync),
  ]
}

/** Deliver the zero-delay flush without a wall-clock timer. */
function nextTick(): void {
  for (const flush of flushes.splice(0)) flush()
}

let dir: string

beforeEach(() => {
  appendCalls = []
  mkdirCalls = []
  dir = fs.mkdtempSync(join(tmpdir(), "mu-debug-"))
  flushes = []
  const setTimeout = globalThis.setTimeout
  timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 0) return setTimeout(fn, delay, ...args)
    flushes.push(() => fn(...args))
    return { unref() {} }
  }) as typeof globalThis.setTimeout)
})

afterEach(() => {
  for (const spy of fsSpies) spy.mockRestore()
  fsSpies = []
  timeoutSpy.mockRestore()
  fs.rmSync(dir, { recursive: true, force: true })
})

function loadDebug(suffix: string): typeof import("@model-usage/helpers/debug") {
  return require(`${debugPath}?${suffix}`) as typeof import("@model-usage/helpers/debug")
}

// ─── Gating ─────────────────────────────────────────────────────────────────

describe("debug logger gating", () => {
  let originalDebug: string | undefined
  let originalXdg: string | undefined

  beforeEach(() => {
    installFsSpies()
    originalDebug = process.env.OPENCODE_COPILOT_DEBUG
    originalXdg = process.env.XDG_CACHE_HOME
    delete process.env.OPENCODE_COPILOT_DEBUG
    process.env.XDG_CACHE_HOME = join(dir, "xdg")
  })

  afterEach(() => {
    if (originalDebug === undefined) delete process.env.OPENCODE_COPILOT_DEBUG
    else process.env.OPENCODE_COPILOT_DEBUG = originalDebug
    if (originalXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = originalXdg
  })

  it("keeps DEBUG false when the env var is unset", async () => {
    const debug = loadDebug("off")

    expect(debug.DEBUG).toBe(false)

    debug.log("should not be written", 42)
    await nextTick()

    expect(appendCalls).toHaveLength(0)
    expect(mkdirCalls).toHaveLength(0)
  })

  it("only accepts the exact `true` value", async () => {
    process.env.OPENCODE_COPILOT_DEBUG = "1"
    const debug = loadDebug("one")

    expect(debug.DEBUG).toBe(false)
    debug.log("nope")
    await nextTick()
    expect(appendCalls).toHaveLength(0)
  })

  it("writes to the cache directory, never into the plugins directory", () => {
    const debug = loadDebug("location")
    const expected = join(dir, "xdg", "opencode", "model-usage", "logs")

    expect(debug.logsDir).toBe(expected)
    expect(debug.logPath.startsWith(expected)).toBe(true)
    expect(debug.logsDir).not.toContain(join(".config", "opencode", "plugins"))
    expect(debug.logsDir).not.toContain("wlib")
  })

  it("falls back to ~/.cache and ignores a relative XDG_CACHE_HOME", () => {
    process.env.XDG_CACHE_HOME = "relative/cache"
    const debug = loadDebug("fallback")
    expect(debug.logsDir).toBe(join(homedir(), ".cache", "opencode", "model-usage", "logs"))
  })
})

// ─── Buffered writes ────────────────────────────────────────────────────────

describe("debug buffered writes", () => {
  let originalDebug: string | undefined
  let originalXdg: string | undefined

  beforeAll(() => {
    originalDebug = process.env.OPENCODE_COPILOT_DEBUG
    originalXdg = process.env.XDG_CACHE_HOME
  })

  afterAll(() => {
    if (originalDebug === undefined) delete process.env.OPENCODE_COPILOT_DEBUG
    else process.env.OPENCODE_COPILOT_DEBUG = originalDebug
    if (originalXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = originalXdg
  })

  beforeEach(() => {
    installFsSpies()
    process.env.OPENCODE_COPILOT_DEBUG = "true"
    process.env.XDG_CACHE_HOME = join(dir, "xdg-on")
  })

  it("creates the logs directory once at import when enabled", () => {
    const debug = loadDebug("on")
    expect(debug.DEBUG).toBe(true)
    expect(mkdirCalls).toEqual([debug.logsDir])
  })

  it("coalesces every line of one tick into a single append", async () => {
    const debug = loadDebug("coalesce")

    debug.log("first", "line")
    debug.log(42)
    debug.log({ nested: true })
    debug.log("last")

    // Buffered, not written inline.
    expect(appendCalls).toHaveLength(0)

    await nextTick()

    expect(appendCalls).toHaveLength(1)
    expect(appendCalls[0].path).toBe(debug.logPath)
    const lines = appendCalls[0].chunk.split("\n").filter(Boolean)
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T/)
    expect(lines[0]).toContain("first line")
    expect(lines[1]).toContain("42")
    expect(lines[3]).toContain("last")
  })

  it("uses one append per tick, not one per line", async () => {
    const debug = loadDebug("per-tick")

    for (let index = 0; index < 50; index += 1) debug.log("message", index)
    expect(appendCalls).toHaveLength(0)

    await nextTick()
    expect(appendCalls).toHaveLength(1)
    expect(appendCalls[0].chunk.split("\n").filter(Boolean)).toHaveLength(50)

    // A later tick flushes its own batch.
    debug.log("next tick")
    await nextTick()
    expect(appendCalls).toHaveLength(2)
    expect(appendCalls[1].chunk.split("\n").filter(Boolean)).toHaveLength(1)
  })
})

it("bounds real log files and only prunes expired Model Usage logs", () => {
  const oldDebug = process.env.OPENCODE_COPILOT_DEBUG
  const oldCache = process.env.XDG_CACHE_HOME
  process.env.OPENCODE_COPILOT_DEBUG = "true"
  process.env.XDG_CACHE_HOME = dir
  try {
    const debug = loadDebug("retention")
    const expired = join(debug.logsDir, "log_copilot_plugin_1000.log")
    const keep = join(debug.logsDir, "log_copilot_plugin_2000.log")
    const unrelated = join(debug.logsDir, "notes.log")
    const old = new Date(Date.now() - 31 * 86_400_000)
    for (const path of [expired, keep, unrelated]) fs.writeFileSync(path, "fixture")
    for (const path of [expired, unrelated]) fs.utimesSync(path, old, old)

    const line = "x".repeat(4096)
    for (let batch = 0; batch < 80; batch++) {
      for (let i = 0; i < 12; i++) debug.log(line)
      nextTick()
    }
    const previous = debug.logPath.replace(/\.log$/, ".prev.log")
    expect(fs.statSync(debug.logPath).size).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(fs.statSync(previous).size).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(fs.existsSync(expired)).toBe(false)
    expect(fs.readFileSync(keep, "utf8")).toBe("fixture")
    expect(fs.readFileSync(unrelated, "utf8")).toBe("fixture")
  } finally {
    if (oldDebug === undefined) delete process.env.OPENCODE_COPILOT_DEBUG
    else process.env.OPENCODE_COPILOT_DEBUG = oldDebug
    if (oldCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = oldCache
  }
})

// ─── Hot paths stay quiet ───────────────────────────────────────────────────

/**
 * Diagnostics the old analyze-domain emitted (one set per message, plus the
 * once-per-session headers). A re-introduction must fail this filter.
 */
const ANALYZE_DOMAIN_MARKERS = [
  "=== analyze",
  "analyze: msg",
  "analyze: SKIP",
  "[ledger diagnostic]",
  "loadSystemSnapshot",
  "loadFinalSystemOverride",
  "loadToolDefsSnapshot",
  "loadBaselineTokens",
  "analyze: serverSnapshot",
  "analyze: toolDefsSnapshot",
  "analyze: baselineTokens",
]

describe("debug enabled: hot paths emit nothing", () => {
  let debug: typeof import("@model-usage/helpers/debug")
  let analyze: typeof import("@model-usage/analyze-domain")

  /** Every line the hot paths attempted to log (via the spied `log`). */
  let logged: unknown[][] = []
  let logSpy: { mockRestore: () => void } | null = null

  beforeAll(() => {
    debug = require(debugPath) as typeof import("@model-usage/helpers/debug")
    analyze = require(join(modelUsageRoot, "analyze-domain.ts") + "?quiet") as typeof import("@model-usage/analyze-domain")
  })

  beforeEach(() => {
    logged = []
    logSpy = spyOn(debug, "log").mockImplementation(((...args: unknown[]) => {
      logged.push(args)
    }) as typeof debug.log)
  })

  afterEach(() => {
    if (logSpy) {
      logSpy.mockRestore()
      logSpy = null
    }
  })

  function loggedLines(): string[] {
    return logged
      .map((args) => args.map((value) => String(value)).join(" "))
      .filter((line) => line.length > 0)
  }

  it("analyzeSessionMessages no longer logs per message", () => {
    const messages = Array.from({ length: 25 }, (_, index) => ({
      id: `msg-${index}`,
      info: {
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude",
        cost: 0.1,
        tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 1 } },
      },
      parts: [{ type: "text", text: `output ${index}` }],
    }))

    expect(() =>
      analyze.analyzeSessionMessages(messages, null, null, null, null),
    ).not.toThrow()

    // Positive control: the spy sees the other helpers' lines, so an empty
    // analyze-domain filter below is meaningful, not a dead spy.
    const lines = loggedLines()
    expect(lines.length).toBeGreaterThan(0)

    const analyzeDomainLines = lines.filter((line) =>
      ANALYZE_DOMAIN_MARKERS.some((marker) => line.includes(marker)),
    )
    expect(analyzeDomainLines).toEqual([])
  })
})
