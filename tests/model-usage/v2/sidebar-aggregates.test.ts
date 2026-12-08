import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { FamilyModelUsage, FamilyTotals } from "@model-usage/db"
import type { FamilyUsageSnapshot } from "@model-usage/v2/family-data"
import {
  disableSidebarCache,
  enableSidebarCache,
  flushSidebarCache,
  loadSidebarCacheEntry,
  saveSidebarCacheEntry,
  SIDEBAR_CACHE_LIMIT,
} from "@model-usage/v2/sidebar-cache"
import {
  SIDEBAR_AGGREGATES_VERSION,
  SIDEBAR_BREAKDOWN_LIMIT,
  closeSidebarAggregates,
  disableSidebarAggregates,
  enableSidebarAggregates,
  forgetSession,
  isSidebarAggregatesEnabled,
  loadFamilyAggregate,
  recordSessionCreated,
  recordSessionUsage,
  recordStepModel,
  sidebarAggregatesDir,
  sidebarAggregatesFilePath,
  warmSidebarAggregates,
} from "@model-usage/v2/sidebar-aggregates"

/**
 * Behaviour tests for the v2 sidebar Tier-0 aggregate store.
 *
 * The module owns a plugin-side SQLite database that mirrors the sidebar's
 * family totals. It is seeded by one read-only pass over OpenCode's database
 * and then maintained by `session.*` events. These tests cover:
 *
 *   - the one-pass backfill (and its "re-run only when the host changed" gate)
 *   - cumulative-usage deltas without re-scanning the host database
 *   - root resolution (parent chain, late re-parent, resolver fallback, cycles)
 *   - `session.deleted` removing a session's contribution and parent edge
 *   - the paint path being integer/real column reads only (no json_extract)
 *   - every "cannot serve" case returning `null` for the worker/L1/L2 fallback
 *   - the database living outside the watched plugin directory
 *
 * Every test runs against throwaway directories, and the aggregate store is
 * disabled after each test so a developer's real cache is never touched.
 */

// ─── Host database fixtures ─────────────────────────────────────────────────

const HOST_TIME = 1_700_000_000_000

interface SessionFixture {
  id: string
  parentId?: string | null
  /** Persisted model reference (`session.model` in OpenCode). */
  model?: { providerID?: string | null; id?: string | null }
  cost?: number
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  time?: number
}

interface MessageFixture {
  sessionID: string
  role?: string
  providerID?: string | null
  modelID?: string | null
  cost?: number
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  time?: number
}

function createHostDatabase(
  path: string,
  sessions: SessionFixture[],
  messages: MessageFixture[] = [],
): void {
  const db = new Database(path)
  try {
    db.exec(`
      CREATE TABLE session (
        id                 TEXT PRIMARY KEY,
        parent_id          TEXT,
        time_created       INTEGER,
        time_updated       INTEGER,
        title              TEXT,
        model              TEXT,
        cost               REAL,
        tokens_input       INTEGER,
        tokens_output      INTEGER,
        tokens_reasoning   INTEGER,
        tokens_cache_read  INTEGER,
        tokens_cache_write INTEGER
      );
      CREATE TABLE message (
        time_created INTEGER,
        session_id   TEXT,
        data         TEXT
      );
    `)

    const session = db.query(
      `INSERT INTO session (
         id, parent_id, time_created, time_updated, title, model, cost,
         tokens_input, tokens_output, tokens_reasoning,
         tokens_cache_read, tokens_cache_write
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const row of sessions) {
      const time = row.time ?? HOST_TIME
      session.run(
        row.id,
        row.parentId ?? null,
        time,
        time,
        "",
        row.model ? JSON.stringify(row.model) : null,
        row.cost ?? 0,
        row.input ?? 0,
        row.output ?? 0,
        row.reasoning ?? 0,
        row.cacheRead ?? 0,
        row.cacheWrite ?? 0,
      )
    }

    const message = db.query(
      "INSERT INTO message (time_created, session_id, data) VALUES (?, ?, ?)",
    )
    for (const row of messages) {
      message.run(
        row.time ?? HOST_TIME,
        row.sessionID,
        JSON.stringify({
          role: row.role ?? "assistant",
          providerID: row.providerID ?? null,
          modelID: row.modelID ?? null,
          cost: row.cost ?? 0,
          tokens: {
            input: row.input ?? 0,
            output: row.output ?? 0,
            reasoning: row.reasoning ?? 0,
            cache: { read: row.cacheRead ?? 0, write: row.cacheWrite ?? 0 },
          },
        }),
      )
    }
  } finally {
    db.close()
  }
}

function appendHostSession(path: string, row: SessionFixture): void {
  const db = new Database(path)
  try {
    const time = row.time ?? HOST_TIME
    db.query(
      `INSERT INTO session (
         id, parent_id, time_created, time_updated, title, model, cost,
         tokens_input, tokens_output, tokens_reasoning,
         tokens_cache_read, tokens_cache_write
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.parentId ?? null,
      time,
      time,
      "",
      row.model ? JSON.stringify(row.model) : null,
      row.cost ?? 0,
      row.input ?? 0,
      row.output ?? 0,
      row.reasoning ?? 0,
      row.cacheRead ?? 0,
      row.cacheWrite ?? 0,
    )
  } finally {
    db.close()
  }
}

function appendHostMessage(path: string, row: MessageFixture): void {
  const db = new Database(path)
  try {
    db.query("INSERT INTO message (time_created, session_id, data) VALUES (?, ?, ?)").run(
      row.time ?? HOST_TIME,
      row.sessionID,
      JSON.stringify({
        role: row.role ?? "assistant",
        providerID: row.providerID ?? null,
        modelID: row.modelID ?? null,
        cost: row.cost ?? 0,
        tokens: {
          input: row.input ?? 0,
          output: row.output ?? 0,
          reasoning: row.reasoning ?? 0,
          cache: { read: row.cacheRead ?? 0, write: row.cacheWrite ?? 0 },
        },
      }),
    )
  } finally {
    db.close()
  }
}

/** Overwrite the session's cumulative snapshot / activity stamp in place. */
function updateHostSession(
  path: string,
  sessionID: string,
  values: { cost?: number; input?: number; output?: number; time?: number },
): void {
  const db = new Database(path)
  try {
    db.query(
      `UPDATE session
          SET time_updated = COALESCE(?, time_updated),
              cost         = COALESCE(?, cost),
              tokens_input = COALESCE(?, tokens_input),
              tokens_output = COALESCE(?, tokens_output)
        WHERE id = ?`,
    ).run(values.time ?? null, values.cost ?? null, values.input ?? null, values.output ?? null, sessionID)
  } finally {
    db.close()
  }
}

/** Read one `aggregate_meta` value from the plugin-side database. */
function readAggregateMeta(path: string, key: string): string | null {
  // Close the module handle first so the read sees the committed WAL state
  // without depending on the writer connection.
  closeSidebarAggregates()
  const db = new Database(path, { readonly: true })
  try {
    const row = db
      .query("SELECT value FROM aggregate_meta WHERE key = ?")
      .get(key) as { value?: string } | undefined
    return row?.value ?? null
  } finally {
    db.close()
  }
}

/** root → child → grand, plus an unrelated root. */
function defaultSessions(): SessionFixture[] {
  return [
    {
      id: "root",
      parentId: null,
      model: { providerID: "anthropic", id: "claude" },
      cost: 1.5,
      input: 100,
      output: 50,
      reasoning: 10,
      cacheRead: 20,
      cacheWrite: 5,
    },
    {
      id: "child",
      parentId: "root",
      model: { providerID: "anthropic", id: "claude" },
      cost: 0.5,
      input: 40,
      output: 20,
      reasoning: 4,
      cacheRead: 8,
      cacheWrite: 2,
    },
    {
      id: "grand",
      parentId: "child",
      model: { providerID: "openai", id: "gpt" },
      cost: 0.25,
      input: 10,
      output: 5,
      reasoning: 1,
      cacheRead: 2,
      cacheWrite: 1,
    },
    {
      id: "other",
      parentId: null,
      model: { providerID: "openai", id: "gpt" },
      cost: 9,
      input: 900,
      output: 400,
      reasoning: 1,
      cacheRead: 2,
      cacheWrite: 1,
    },
  ]
}

function defaultMessages(): MessageFixture[] {
  return [
    { sessionID: "root", providerID: "anthropic", modelID: "claude", cost: 1, input: 80, output: 40, reasoning: 8, cacheRead: 16, cacheWrite: 4 },
    { sessionID: "child", providerID: "anthropic", modelID: "claude", cost: 0.5, input: 40, output: 20, reasoning: 4, cacheRead: 8, cacheWrite: 2 },
    { sessionID: "grand", providerID: "openai", modelID: "gpt", cost: 0.25, input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 1 },
    { sessionID: "other", providerID: "openai", modelID: "gpt", cost: 9, input: 900, output: 400, reasoning: 1, cacheRead: 2, cacheWrite: 1 },
  ]
}

// ─── SQL capture ────────────────────────────────────────────────────────────

interface QueryCall {
  filename: string
  sql: string
  /** Arguments the statement was actually executed with (`all`/`get`/`run`). */
  params: unknown[]
}

const originalQuery = Database.prototype.query
let querySpy: ReturnType<typeof spyOn> | null = null
let queryCalls: QueryCall[] = []

/**
 * Wrap a prepared statement so executions record their bound parameters.
 *
 * `db.query(sql)` receives no parameters — they arrive at `.all()`/`.get()`/
 * `.run()` — so the incremental-seed `since` argument can only be observed by
 * wrapping the statement itself.
 */
function captureStatement(statement: unknown, filename: string, sql: string): unknown {
  return new Proxy(statement as object, {
    get(target, property) {
      const value = Reflect.get(target, property)
      if (typeof value !== "function") return value
      if (property === "all" || property === "get" || property === "run") {
        return (...args: unknown[]) => {
          queryCalls.push({ filename, sql, params: args })
          return (value as (...inner: unknown[]) => unknown).apply(target, args)
        }
      }
      return (value as (...inner: unknown[]) => unknown).bind(target)
    },
  })
}

function startQueryCapture(): void {
  if (querySpy) querySpy.mockRestore()
  queryCalls = []
  const spy = spyOn(Database.prototype, "query")
  spy.mockImplementation((function (
    this: Database,
    sql: string,
    ...params: unknown[]
  ): unknown {
    const filename = (this as unknown as { filename?: string }).filename ?? ""
    queryCalls.push({ filename, sql, params })
    const statement = (originalQuery as (...args: unknown[]) => unknown).call(this, sql, ...params)
    return captureStatement(statement, filename, sql)
  }) as never)
  querySpy = spy as unknown as ReturnType<typeof spyOn>
}

function stopQueryCapture(): void {
  if (querySpy) {
    querySpy.mockRestore()
    querySpy = null
  }
}

function hostCalls(hostPath: string): QueryCall[] {
  return queryCalls.filter((call) => call.filename === hostPath)
}

function heavyHostCalls(hostPath: string): QueryCall[] {
  return hostCalls(hostPath).filter(
    (call) => /WITH\s+RECURSIVE/i.test(call.sql) && call.params.length > 0,
  )
}

// ─── L2 snapshot fixture (for the "tiers stay intact" test) ─────────────────

function l2Totals(overrides: Partial<FamilyTotals> = {}): FamilyTotals {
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

function l2Snapshot(overrides: Partial<FamilyTotals> = {}): FamilyUsageSnapshot {
  const row: FamilyModelUsage = {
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
  }
  return { totals: l2Totals(overrides), breakdown: [row] }
}

// ─── Per-test state ─────────────────────────────────────────────────────────

let dir: string
let aggregateDbPath: string
let hostDbPath: string
let l2CachePath: string

function resetAggregates(): void {
  // `disableSidebarAggregates` does not clear the explicit path override, so
  // re-enable without options first when a test needs the default path.
  enableSidebarAggregates()
  disableSidebarAggregates()
}

beforeEach(() => {
  stopQueryCapture()
  resetAggregates()
  disableSidebarCache()

  dir = mkdtempSync(join(tmpdir(), "mu-sidebar-aggregates-"))
  aggregateDbPath = join(dir, "profile", "sidebar-aggregates.db")
  hostDbPath = join(dir, "opencode.db")
  l2CachePath = join(dir, "l2", ".sidebar-cache.json")
})

afterEach(() => {
  stopQueryCapture()
  disableSidebarAggregates()
  disableSidebarCache()
  resetAggregates()
  rmSync(dir, { recursive: true, force: true })
})

function seedDefaultHost(path: string = hostDbPath): void {
  createHostDatabase(path, defaultSessions(), defaultMessages())
}

// ─── Opt-in / path ──────────────────────────────────────────────────────────

describe("sidebar aggregate opt-in", () => {
  it("does nothing until enableSidebarAggregates is called", () => {
    seedDefaultHost()

    expect(isSidebarAggregatesEnabled()).toBe(false)
    expect(warmSidebarAggregates(hostDbPath)).toBe(false)

    recordSessionCreated("root", null)
    recordStepModel("root", { providerID: "anthropic", id: "claude" })
    recordSessionUsage("root", 1, { input: 10 })

    expect(loadFamilyAggregate("root")).toBeNull()
    expect(isSidebarAggregatesEnabled()).toBe(false)
  })

  it("toggles the enabled flag through enable/disable", () => {
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(isSidebarAggregatesEnabled()).toBe(true)

    disableSidebarAggregates()
    expect(isSidebarAggregatesEnabled()).toBe(false)

    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(isSidebarAggregatesEnabled()).toBe(true)
  })

  it("opens the database lazily, never from enable or a failed paint", () => {
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(existsSync(aggregateDbPath)).toBe(false)
    expect(loadFamilyAggregate("root")).toBeNull()
    expect(existsSync(aggregateDbPath)).toBe(false)

    // The first write is what creates the file.
    recordSessionCreated("root", null)
    expect(existsSync(aggregateDbPath)).toBe(true)
  })
})

// ─── Backfill ───────────────────────────────────────────────────────────────

describe("sidebar aggregate backfill", () => {
  it("seeds totals, per-session rows and the model split in one host pass", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    const aggregate = loadFamilyAggregate("root")
    expect(aggregate).not.toBeNull()
    const { totals, breakdown } = aggregate!.snapshot

    expect(totals.sessionID).toBe("root")
    expect(totals.sessionCount).toBe(3)
    expect(totals.cost).toBeCloseTo(2.25, 6)
    expect(totals.tokensInput).toBe(150)
    expect(totals.tokensOutput).toBe(75)
    expect(totals.tokensReasoning).toBe(15)
    expect(totals.tokensCacheRead).toBe(30)
    expect(totals.tokensCacheWrite).toBe(8)
    // Raw total: input + output + cache read + cache write.
    expect(totals.tokens).toBe(263)
    expect(aggregate!.updated).toBeGreaterThan(0)

    expect(breakdown.map((row) => row.modelID)).toEqual(["claude", "gpt"])
    expect(breakdown[0]).toMatchObject({
      providerID: "anthropic",
      modelID: "claude",
      cost: 1.5,
      tokensInput: 120,
      tokensOutput: 60,
      tokensCacheRead: 24,
      tokensCacheWrite: 6,
      tokensReasoning: 12,
      tokens: 210,
      messages: 2,
    })
    expect(breakdown[1]).toMatchObject({
      providerID: "openai",
      modelID: "gpt",
      cost: 0.25,
      tokensInput: 10,
      tokensOutput: 5,
      tokensCacheRead: 2,
      tokensCacheWrite: 1,
      tokensReasoning: 1,
      tokens: 18,
      messages: 1,
    })

    // The unrelated root is its own family.
    const other = loadFamilyAggregate("other")
    expect(other!.snapshot.totals.sessionCount).toBe(1)
    expect(other!.snapshot.totals.cost).toBeCloseTo(9, 6)
  })

  it("creates the expected schema and stores the backfill version", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    closeSidebarAggregates()
    const db = new Database(aggregateDbPath, { readonly: true })
    try {
      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
      expect(tables.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          "aggregate_meta",
          "session_roots",
          "session_usage",
          "family_totals",
          "family_models",
        ]),
      )
      const version = db
        .query("SELECT value FROM aggregate_meta WHERE key = 'backfill_version'")
        .get() as { value?: string } | undefined
      expect(Number(version?.value)).toBe(SIDEBAR_AGGREGATES_VERSION)
    } finally {
      db.close()
    }
  })

  it("runs the two heavy host queries only once when the host has not changed", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)

    queryCalls = []
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // At most the cheap MAX(time_updated) freshness check may run; the
    // recursive session/message scans must not.
    expect(heavyHostCalls(hostDbPath)).toHaveLength(0)
    expect(hostCalls(hostDbPath).length).toBeGreaterThan(0)
  })

  it("re-runs the one-pass backfill after a restart only when the host moved on", () => {
    const first = Date.now() - 60_000
    createHostDatabase(
      hostDbPath,
      [{ id: "root", parentId: null, cost: 1, input: 10, output: 5, time: first }],
      [{ sessionID: "root", providerID: "anthropic", modelID: "claude", cost: 1, input: 10, output: 5 }],
    )
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(loadFamilyAggregate("root")!.snapshot.totals.sessionCount).toBe(1)

    // Usage accrued while the TUI was closed: a session newer than backfill_at.
    appendHostSession(hostDbPath, {
      id: "late",
      parentId: "root",
      cost: 2,
      input: 20,
      output: 10,
      time: Date.now() + 60_000,
    })

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(2)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(3, 6)
  })

  it("returns false and serves nothing when the host database is missing", () => {
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(warmSidebarAggregates(join(dir, "nope.db"))).toBe(false)
    expect(loadFamilyAggregate("root")).toBeNull()
  })

  it("returns false when disabled, even for a valid host database", () => {
    seedDefaultHost()
    expect(warmSidebarAggregates(hostDbPath)).toBe(false)
    expect(loadFamilyAggregate("root")).toBeNull()
  })

  it("never serves a partially maintained cache before the backfill commits", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    // Events alone create schema + rows but do not mark the backfill complete.
    recordSessionCreated("root", null)
    recordSessionUsage("root", 1, { input: 10, output: 5 })

    expect(existsSync(aggregateDbPath)).toBe(true)
    expect(loadFamilyAggregate("root")).toBeNull()

    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(loadFamilyAggregate("root")).not.toBeNull()
  })
})

// ─── Incremental seed ───────────────────────────────────────────────────────

/**
 * The seed is incremental after the first pass: `backfill_at` is a *host*
 * timestamp (so the next `WHERE time_updated > ?` compares directly), the host
 * scan is skipped when nothing moved, and only rows newer than the stamp are
 * re-read. A fresh cache or a schema bump must fall back to a full rebuild.
 */
describe("sidebar aggregate incremental seed", () => {
  /** root with exactly one assistant message, pinned to HOST_TIME. */
  function seedSingleRoot(): void {
    createHostDatabase(
      hostDbPath,
      [
        {
          id: "root",
          parentId: null,
          model: { providerID: "anthropic", id: "claude" },
          cost: 1,
          input: 80,
          output: 40,
          reasoning: 8,
          cacheRead: 16,
          cacheWrite: 4,
          time: HOST_TIME,
        },
      ],
      [
        {
          sessionID: "root",
          providerID: "anthropic",
          modelID: "claude",
          cost: 1,
          input: 80,
          output: 40,
          reasoning: 8,
          cacheRead: 16,
          cacheWrite: 4,
          time: HOST_TIME,
        },
      ],
    )
  }

  it("stamps backfill_at with the newest host timestamp, not wall clock", () => {
    seedSingleRoot()
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    const stamp = readAggregateMeta(aggregateDbPath, "backfill_at")
    expect(stamp).toBe(String(HOST_TIME))

    // The stamp is a host time, far below the current wall clock, so the next
    // pass can compare it against `time_updated` without a unit mismatch.
    expect(Number(stamp)).toBeLessThan(Date.now())
    expect(readAggregateMeta(aggregateDbPath, "backfill_version")).toBe(
      String(SIDEBAR_AGGREGATES_VERSION),
    )
  })

  it("skips the host scan entirely when the host activity stamp did not move", () => {
    seedSingleRoot()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    const firstStamp = readAggregateMeta(aggregateDbPath, "backfill_at")

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Only the cheap MAX(activity) freshness check may run.
    expect(heavyHostCalls(hostDbPath)).toHaveLength(0)
    expect(hostCalls(hostDbPath).length).toBeGreaterThan(0)
    expect(readAggregateMeta(aggregateDbPath, "backfill_at")).toBe(firstStamp)

    // Nothing was re-applied: a re-read would have doubled the model split.
    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(1, 6)
    expect(aggregate.snapshot.breakdown[0].messages).toBe(1)
  })

  it("passes backfill_at as the since filter and only adds the new message delta", () => {
    seedSingleRoot()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(readAggregateMeta(aggregateDbPath, "backfill_at")).toBe(String(HOST_TIME))

    // Usage accrued while the TUI was closed: one newer assistant message plus
    // the session's cumulative snapshot.
    const newer = HOST_TIME + 1_000
    appendHostMessage(hostDbPath, {
      sessionID: "root",
      providerID: "anthropic",
      modelID: "claude",
      cost: 0.5,
      input: 40,
      output: 20,
      reasoning: 4,
      cacheRead: 8,
      cacheWrite: 2,
      time: newer,
    })
    updateHostSession(hostDbPath, "root", {
      time: newer,
      cost: 1.5,
      input: 120,
      output: 60,
    })

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Both heavy queries ran, both bound the previous host stamp as `since`.
    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)
    for (const call of heavyHostCalls(hostDbPath)) {
      expect(call.params).toEqual([HOST_TIME])
      expect(call.sql).toMatch(/>\s*\?/)
    }

    const aggregate = loadFamilyAggregate("root")!
    // Totals come from the cumulative session snapshot.
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(1.5, 6)
    expect(aggregate.snapshot.totals.tokensInput).toBe(120)
    expect(aggregate.snapshot.totals.tokensOutput).toBe(60)
    // The model split added the new message ONCE (old rows were not re-read).
    const model = aggregate.snapshot.breakdown[0]
    expect(model.messages).toBe(2)
    expect(model.cost).toBeCloseTo(1.5, 6)
    expect(model.tokensInput).toBe(120)
    expect(model.tokensOutput).toBe(60)

    // The stamp advanced to the new host activity time.
    expect(readAggregateMeta(aggregateDbPath, "backfill_at")).toBe(String(newer))
  })

  it("uses time_updated (not only message time) to detect a moved session", () => {
    seedSingleRoot()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // A session row updated after the stamp with no new assistant message.
    const newer = HOST_TIME + 5_000
    updateHostSession(hostDbPath, "root", { time: newer, cost: 2, input: 150, output: 75 })

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)
    for (const call of heavyHostCalls(hostDbPath)) {
      expect(call.params).toEqual([HOST_TIME])
    }
    // The session snapshot was re-read even though the message scan found none.
    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(2, 6)
    expect(aggregate.snapshot.totals.tokensInput).toBe(150)
    // No message was counted twice; the message scan returned nothing new.
    expect(aggregate.snapshot.breakdown[0].messages).toBe(1)
    expect(aggregate.snapshot.breakdown[0].tokensInput).toBe(80)
    expect(readAggregateMeta(aggregateDbPath, "backfill_at")).toBe(String(newer))
  })

  it("rebuilds from scratch on a fresh cache instead of applying an incremental pass", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Fresh installation / cache cleared: no aggregate file, no backfill stamp.
    closeSidebarAggregates()
    rmSync(aggregateDbPath, { force: true })
    rmSync(`${aggregateDbPath}-wal`, { force: true })
    rmSync(`${aggregateDbPath}-shm`, { force: true })
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Full pass reads with `since = 0` and never increments existing rows.
    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)
    for (const call of heavyHostCalls(hostDbPath)) {
      expect(call.params).toEqual([0])
    }

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(3)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(2.25, 6)
    expect(aggregate.snapshot.breakdown.find((row) => row.modelID === "claude")!.messages).toBe(2)
  })

  it("rebuilds when the stored backfill version is stale (schema bump)", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Simulate an older release's aggregate database.
    closeSidebarAggregates()
    const raw = new Database(aggregateDbPath)
    try {
      raw.query("UPDATE aggregate_meta SET value = ? WHERE key = 'backfill_version'").run(
        String(SIDEBAR_AGGREGATES_VERSION + 1),
      )
    } finally {
      raw.close()
    }

    startQueryCapture()
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Not incremental: `since = 0` and the tables were replaced, not appended.
    expect(heavyHostCalls(hostDbPath)).toHaveLength(2)
    for (const call of heavyHostCalls(hostDbPath)) {
      expect(call.params).toEqual([0])
    }

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(3)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(2.25, 6)
    expect(aggregate.snapshot.breakdown.find((row) => row.modelID === "claude")!.messages).toBe(2)
    expect(readAggregateMeta(aggregateDbPath, "backfill_version")).toBe(
      String(SIDEBAR_AGGREGATES_VERSION),
    )
  })
})

// ─── Tier-0 paint ───────────────────────────────────────────────────────────

describe("sidebar aggregate paint path", () => {
  it("reads integer/real columns only (no json_extract, no message walk)", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    startQueryCapture()
    const aggregate = loadFamilyAggregate("root")
    expect(aggregate).not.toBeNull()

    expect(queryCalls.length).toBeGreaterThan(0)
    for (const call of queryCalls) {
      // The paint path must never reach into the host database.
      expect(call.filename).toBe(aggregateDbPath)
      expect(call.sql).not.toMatch(/json_extract/i)
      expect(call.sql).not.toMatch(/WITH\s+RECURSIVE/i)
      expect(call.sql).not.toMatch(/FROM\s+message\b/i)
      expect(call.sql).toMatch(/aggregate_meta|family_totals|family_models/)
    }
  })

  it("returns numbers and integers for every token field", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    const aggregate = loadFamilyAggregate("root")!
    const { totals, breakdown } = aggregate.snapshot

    expect(typeof totals.cost).toBe("number")
    for (const field of [
      totals.sessionCount,
      totals.tokensInput,
      totals.tokensOutput,
      totals.tokensReasoning,
      totals.tokensCacheRead,
      totals.tokensCacheWrite,
      totals.tokens,
    ]) {
      expect(Number.isInteger(field)).toBe(true)
    }

    for (const row of breakdown) {
      expect(typeof row.cost).toBe("number")
      for (const field of [
        row.tokensInput,
        row.tokensOutput,
        row.tokensReasoning,
        row.tokensCacheRead,
        row.tokensCacheWrite,
        row.tokens,
        row.messages,
      ]) {
        expect(Number.isInteger(field)).toBe(true)
      }
    }
  })

  it("caps the breakdown at SIDEBAR_BREAKDOWN_LIMIT rows, largest token total first", () => {
    const sessions: SessionFixture[] = [
      { id: "root", parentId: null, cost: 5, input: 500, output: 100, time: HOST_TIME },
    ]
    const messages: MessageFixture[] = ["a", "b", "c", "d", "e"].map((name, index) => ({
      sessionID: "root",
      providerID: "prov",
      modelID: name,
      cost: index + 1,
      input: (5 - index) * 10,
      output: 0,
      time: HOST_TIME + index,
    }))
    createHostDatabase(hostDbPath, sessions, messages)
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    const breakdown = loadFamilyAggregate("root")!.snapshot.breakdown
    expect(breakdown).toHaveLength(SIDEBAR_BREAKDOWN_LIMIT)
    expect(breakdown.map((row) => row.modelID)).toEqual(["a", "b", "c", "d"])
    // Token totals are strictly descending, so "e" is the dropped one.
    expect(breakdown.map((row) => row.tokens)).toEqual([50, 40, 30, 20])
    expect(breakdown.some((row) => row.modelID === "e")).toBe(false)
  })

  it("maps empty provider/model columns back to null", () => {
    createHostDatabase(
      hostDbPath,
      [{ id: "root", parentId: null, cost: 1, input: 10, output: 5, time: HOST_TIME }],
      [{ sessionID: "root", providerID: null, modelID: null, cost: 1, input: 10, output: 5 }],
    )
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    const row = loadFamilyAggregate("root")!.snapshot.breakdown[0]
    expect(row.providerID).toBeNull()
    expect(row.modelID).toBeNull()
  })
})

// ─── Incremental events ─────────────────────────────────────────────────────

describe("sidebar aggregate incremental usage", () => {
  it("applies cumulative deltas without re-scanning the host database", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    startQueryCapture()
    recordStepModel("child", { providerID: "openai", id: "gpt" })
    recordSessionUsage("child", 0.9, {
      input: 60,
      output: 30,
      reasoning: 6,
      cache: { read: 12, write: 3 },
    })

    // Cumulative child usage grew by 0.4 / 20 / 10 / 2 / 4 / 1.
    const totals = loadFamilyAggregate("root")!.snapshot.totals
    expect(totals.sessionCount).toBe(3)
    expect(totals.cost).toBeCloseTo(2.65, 6)
    expect(totals.tokensInput).toBe(170)
    expect(totals.tokensOutput).toBe(85)
    expect(totals.tokensReasoning).toBe(17)
    expect(totals.tokensCacheRead).toBe(34)
    expect(totals.tokensCacheWrite).toBe(9)
    expect(totals.tokens).toBe(298)

    expect(heavyHostCalls(hostDbPath)).toHaveLength(0)
    expect(hostCalls(hostDbPath)).toHaveLength(0)
    expect(queryCalls.every((call) => !/json_extract/i.test(call.sql))).toBe(true)

    // The delta was attributed to the latest step's model.
    const gpt = loadFamilyAggregate("root")!.snapshot.breakdown.find(
      (row) => row.modelID === "gpt",
    )!
    expect(gpt.cost).toBeCloseTo(0.65, 6)
    expect(gpt.tokensInput).toBe(30)
  })

  it("treats a replayed cumulative snapshot as a zero delta", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionUsage("child", 0.9, {
      input: 60,
      output: 30,
      reasoning: 6,
      cache: { read: 12, write: 3 },
    })
    const once = loadFamilyAggregate("root")!.snapshot

    // Hosts replay `session.usage.updated` on reconnect/resubscribe.
    recordSessionUsage("child", 0.9, {
      input: 60,
      output: 30,
      reasoning: 6,
      cache: { read: 12, write: 3 },
    })

    const twice = loadFamilyAggregate("root")!.snapshot
    expect(twice.totals).toEqual(once.totals)
    expect(twice.breakdown).toEqual(once.breakdown)
  })

  it("adds a brand-new session from events alone", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("new", "root")
    recordStepModel("new", { providerID: "mistral", id: "large" })
    recordSessionUsage("new", 2, {
      input: 50,
      output: 25,
      reasoning: 5,
      cache: { read: 10, write: 5 },
    })

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(4)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(4.25, 6)

    const row = aggregate.snapshot.breakdown.find((entry) => entry.modelID === "large")
    expect(row).toBeDefined()
    expect(row!.tokensInput).toBe(50)
    expect(row!.tokens).toBe(90)
  })

  it("normalizes negative and non-finite snapshots to non-negative integers", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("odd", "root")
    recordSessionUsage("odd", "1.5", {
      input: "10",
      output: 2.6,
      reasoning: -4,
      cache: { read: Number.NaN, write: -2 },
    })

    const aggregate = loadFamilyAggregate("root")!
    const totals = aggregate.snapshot.totals
    // Adds 1.5 / 10 / 3 to the family (rounding output, clamping negatives).
    expect(totals.cost).toBeCloseTo(3.75, 6)
    expect(totals.tokensInput).toBe(160)
    expect(totals.tokensOutput).toBe(78)
    expect(totals.tokensReasoning).toBe(15)
    expect(totals.tokensCacheRead).toBe(30)
    expect(totals.tokensCacheWrite).toBe(8)
  })

  it("attributes the next delta to a changed step model", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("swap", "root")
    recordStepModel("swap", { providerID: "anthropic", id: "claude" })
    recordSessionUsage("swap", 1, { input: 10, output: 5 })
    recordStepModel("swap", { providerID: "openai", id: "gpt" })
    recordSessionUsage("swap", 2, { input: 20, output: 10 })

    const breakdown = loadFamilyAggregate("root")!.snapshot.breakdown
    const claude = breakdown.find((row) => row.modelID === "claude")!
    const gpt = breakdown.find((row) => row.modelID === "gpt")!
    // claude: warm split 1.5 + the swap session's first 1.0.
    expect(claude.cost).toBeCloseTo(2.5, 6)
    // gpt: warm 0.25 + the second delta only (1.0 / 10 / 5).
    expect(gpt.cost).toBeCloseTo(1.25, 6)
    expect(gpt.tokensInput).toBe(20)
  })

  it("updates the stored attribution when the model changes, without a new row", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("attr", "root")
    recordSessionUsage("attr", 1, { input: 10, output: 5 })
    recordStepModel("attr", { providerID: "openai", id: "gpt" })
    // Cumulative unchanged: a zero delta, but the stored model was updated.
    recordSessionUsage("attr", 1, { input: 10, output: 5 })

    const rows = loadFamilyAggregate("root")!.snapshot.breakdown.filter(
      (row) => row.modelID === "gpt",
    )
    expect(rows).toHaveLength(1)
  })

  it("ignores empty/absent step models and never throws", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(() => recordStepModel("child", undefined)).not.toThrow()
    expect(() => recordStepModel("child", null)).not.toThrow()
    expect(() => recordStepModel("child", {})).not.toThrow()
    expect(() => recordStepModel("child", { id: "only-model" })).not.toThrow()

    recordSessionUsage("child", 0.6, { input: 50, output: 25 })
    const row = loadFamilyAggregate("root")!.snapshot.breakdown.find(
      (entry) => entry.modelID === "only-model",
    )
    expect(row).toBeDefined()
    expect(row!.providerID).toBeNull()
  })
})

// ─── Root resolution ────────────────────────────────────────────────────────

describe("sidebar aggregate root resolution", () => {
  it("walks the session_roots chain for nested subagents", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // `grand` is two edges below the root; its event must update `root`.
    recordSessionUsage("grand", 1.25, { input: 30, output: 15, reasoning: 3, cache: { read: 6, write: 2 } })

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(3)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(3.25, 6)
    expect(loadFamilyAggregate("grand")).toBeNull()
  })

  it("resolves a late-learned parent edge", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    // Not in the backfill and no edge yet: without a resolver it is its own root.
    recordSessionUsage("late", 1, { input: 10, output: 5 })
    expect(loadFamilyAggregate("late")!.snapshot.totals.sessionCount).toBe(1)

    // The `session.created` event arrives late; the contribution is moved.
    recordSessionCreated("late", "root")
    recordSessionUsage("late", 1, { input: 10, output: 5 })

    expect(loadFamilyAggregate("late")).toBeNull()
    const root = loadFamilyAggregate("root")!
    expect(root.snapshot.totals.sessionCount).toBe(4)
    expect(root.snapshot.totals.cost).toBeCloseTo(3.25, 6)
  })

  it("moves a whole session when it is re-parented", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("child", "other")
    // Same cumulative values as the backfill: only the family moves.
    recordSessionUsage("child", 0.5, {
      input: 40,
      output: 20,
      reasoning: 4,
      cache: { read: 8, write: 2 },
    })

    const root = loadFamilyAggregate("root")!
    expect(root.snapshot.totals.sessionCount).toBe(2)
    expect(root.snapshot.totals.cost).toBeCloseTo(1.75, 6)

    const other = loadFamilyAggregate("other")!
    expect(other.snapshot.totals.sessionCount).toBe(2)
    expect(other.snapshot.totals.cost).toBeCloseTo(9.5, 6)
  })

  it("uses the host resolver only when the parent map has no edge", () => {
    seedDefaultHost()
    enableSidebarAggregates({
      dbPath: aggregateDbPath,
      resolveRoot: (sessionID) => (sessionID === "orphan" ? "root" : sessionID),
    })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionUsage("orphan", 2, { input: 20, output: 10 })

    const root = loadFamilyAggregate("root")!
    expect(root.snapshot.totals.sessionCount).toBe(4)
    expect(root.snapshot.totals.cost).toBeCloseTo(4.25, 6)
    expect(loadFamilyAggregate("orphan")).toBeNull()
  })

  it("falls back to the session id when the resolver throws", () => {
    seedDefaultHost()
    enableSidebarAggregates({
      dbPath: aggregateDbPath,
      resolveRoot: () => {
        throw new Error("host unavailable")
      },
    })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(() => recordSessionUsage("solo", 1, { input: 10, output: 5 })).not.toThrow()
    const solo = loadFamilyAggregate("solo")
    expect(solo).not.toBeNull()
    expect(solo!.snapshot.totals.sessionCount).toBe(1)
    expect(solo!.snapshot.totals.cost).toBeCloseTo(1, 6)
  })

  it("terminates on a cyclic parent map instead of looping forever", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    recordSessionCreated("a", "b")
    recordSessionCreated("b", "a")

    expect(() => recordSessionUsage("a", 1, { input: 10, output: 5 })).not.toThrow()

    const a = loadFamilyAggregate("a")
    const b = loadFamilyAggregate("b")
    expect((a?.snapshot.totals.sessionCount ?? 0) + (b?.snapshot.totals.sessionCount ?? 0)).toBe(1)
  })
})

// ─── Deletion ───────────────────────────────────────────────────────────────

describe("sidebar aggregate deletion", () => {
  it("removes a deleted session's contribution and recomputes the family", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    forgetSession("child")

    const aggregate = loadFamilyAggregate("root")!
    expect(aggregate.snapshot.totals.sessionCount).toBe(2)
    expect(aggregate.snapshot.totals.cost).toBeCloseTo(1.75, 6)
    expect(aggregate.snapshot.totals.tokensInput).toBe(110)
    expect(aggregate.snapshot.totals.tokensOutput).toBe(55)

    // The claude row loses the child's half but keeps the root's half.
    const claude = aggregate.snapshot.breakdown.find((row) => row.modelID === "claude")!
    expect(claude.cost).toBeCloseTo(1, 6)
    expect(claude.tokensInput).toBe(80)
  })

  it("forgets the parent edge so a later session is not re-attached", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    forgetSession("child")
    recordSessionUsage("child", 0.5, { input: 40, output: 20 })

    // `child` is now its own root; the old family must not gain it back.
    expect(loadFamilyAggregate("root")!.snapshot.totals.sessionCount).toBe(2)
    const orphan = loadFamilyAggregate("child")
    expect(orphan).not.toBeNull()
    expect(orphan!.snapshot.totals.sessionCount).toBe(1)
  })

  it("is a safe no-op for an unknown or repeated session", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(() => forgetSession("does-not-exist")).not.toThrow()
    expect(() => forgetSession("")).not.toThrow()

    forgetSession("child")
    expect(() => forgetSession("child")).not.toThrow()

    expect(loadFamilyAggregate("root")!.snapshot.totals.sessionCount).toBe(2)
  })

  it("drops a family once its last session is deleted", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    forgetSession("other")

    expect(loadFamilyAggregate("other")).toBeNull()
    // The unrelated family is untouched.
    expect(loadFamilyAggregate("root")!.snapshot.totals.sessionCount).toBe(3)
  })
})

// ─── Fallback contract ──────────────────────────────────────────────────────

describe("sidebar aggregate fallback", () => {
  it("returns null for an empty root", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(loadFamilyAggregate("")).toBeNull()
  })

  it("returns null for a root the backfill did not see", () => {
    seedDefaultHost()
    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)

    expect(loadFamilyAggregate("unknown-root")).toBeNull()
  })

  it("returns null for a corrupt plugin database instead of throwing", () => {
    mkdirSync(join(dir, "profile"), { recursive: true })
    writeFileSync(aggregateDbPath, "this is not a sqlite database")
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(loadFamilyAggregate("root")).toBeNull()
    expect(() => recordSessionUsage("root", 1, { input: 10 })).not.toThrow()
    expect(loadFamilyAggregate("root")).toBeNull()
  })

  it("keeps the event handlers best-effort for unknown models/sessions", () => {
    enableSidebarAggregates({ dbPath: aggregateDbPath })

    expect(() => recordSessionCreated("", null)).not.toThrow()
    expect(() => recordSessionUsage("", 1, {})).not.toThrow()
    expect(() => recordStepModel("", { id: "m" })).not.toThrow()
    expect(() => loadFamilyAggregate("root")).not.toThrow()
  })
})

// ─── Location: outside the watched plugins directory ────────────────────────

describe("sidebar aggregate file location", () => {
  it("puts the database under XDG_CACHE_HOME/opencode/model-usage", () => {
    const original = process.env.XDG_CACHE_HOME
    try {
      process.env.XDG_CACHE_HOME = join(dir, "xdg")
      const cacheDir = sidebarAggregatesDir()

      expect(cacheDir).toBe(join(dir, "xdg", "opencode", "model-usage"))
      expect(cacheDir).not.toContain(join(".config", "opencode", "plugins"))
      expect(sidebarAggregatesFilePath()).toBe(join(cacheDir, "sidebar-aggregates.db"))
    } finally {
      if (original === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = original
    }
  })

  it("falls back to ~/.cache and ignores a relative XDG_CACHE_HOME", () => {
    const original = process.env.XDG_CACHE_HOME
    try {
      process.env.XDG_CACHE_HOME = "relative/cache"
      const expected = join(homedir(), ".cache", "opencode", "model-usage")

      expect(sidebarAggregatesDir()).toBe(expected)
      expect(sidebarAggregatesFilePath()).toBe(join(expected, "sidebar-aggregates.db"))
      expect(expected).not.toContain(join(".config", "opencode", "plugins"))
    } finally {
      if (original === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = original
    }
  })

  it("honours the dbPath override and creates only that file", () => {
    // Point the default cache dir at a throwaway location: a developer running
    // the plugin already has a real aggregate DB at the default path, which
    // must not turn this "nothing else was created" check into a false alarm.
    const original = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = join(dir, "xdg-override")
    try {
      enableSidebarAggregates({ dbPath: aggregateDbPath })
      expect(sidebarAggregatesFilePath()).toBe(aggregateDbPath)

      recordSessionCreated("root", null)
      expect(existsSync(aggregateDbPath)).toBe(true)

      const defaultFile = join(sidebarAggregatesDir(), "sidebar-aggregates.db")
      if (defaultFile !== aggregateDbPath) expect(existsSync(defaultFile)).toBe(false)
    } finally {
      if (original === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = original
    }
  })
})

// ─── Regression guard: the fallback tiers keep their behaviour ──────────────

describe("sidebar aggregate coexistence with L1/L2", () => {
  it("leaves the L2 LRU bound and its savedAt freshness stamp intact", () => {
    seedDefaultHost()
    enableSidebarCache({ filePath: l2CachePath })
    for (let index = 1; index <= SIDEBAR_CACHE_LIMIT + 3; index += 1) {
      saveSidebarCacheEntry(`root-${index}`, {
        snapshot: l2Snapshot({ sessionID: `root-${index}` }),
        fingerprint: String(index),
        savedAt: index,
      })
    }
    flushSidebarCache()

    enableSidebarAggregates({ dbPath: aggregateDbPath })
    expect(warmSidebarAggregates(hostDbPath)).toBe(true)
    expect(loadFamilyAggregate("root")).not.toBeNull()
    flushSidebarCache()

    const document = JSON.parse(readFileSync(l2CachePath, "utf-8")) as {
      entries: Record<string, { savedAt: number }>
    }
    expect(Object.keys(document.entries)).toHaveLength(SIDEBAR_CACHE_LIMIT)
    expect(document.entries["root-1"]).toBeUndefined()
    expect(document.entries[`root-${SIDEBAR_CACHE_LIMIT + 3}`].savedAt).toBe(
      SIDEBAR_CACHE_LIMIT + 3,
    )

    // The aggregate read path never writes to or evicts the disk tier.
    expect(loadSidebarCacheEntry("root-1")).toBeNull()
    expect(loadSidebarCacheEntry(`root-${SIDEBAR_CACHE_LIMIT + 3}`)!.savedAt).toBe(
      SIDEBAR_CACHE_LIMIT + 3,
    )
  })
})
