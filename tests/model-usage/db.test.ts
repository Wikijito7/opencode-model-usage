import { describe, expect, it, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  detectUsageSchema,
  fetchRawRows,
  fetchRootSessionTimestamps,
  getEarliestUsageDate,
  queryDailyTotals,
  queryFamilyModelBreakdown,
  queryFamilyTotals,
  queryTopSessions,
  queryUsage,
  type FamilyModelUsage,
  type FamilyTotals,
  type RawUsageRow,
  type TopSession,
  type UsageSchemaInfo,
} from "@model-usage/db"

function setupDb(): { dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "opencode-test-"))
  const dbPath = join(dir, "test.db")
  const db = new Database(dbPath)
  db.run(`CREATE TABLE IF NOT EXISTS message (
    time_created INTEGER,
    data TEXT
  )`)
  db.run(`CREATE TABLE IF NOT EXISTS session (
    id TEXT,
    parent_id TEXT,
    time_created INTEGER,
    title TEXT,
    cost REAL,
    tokens_input INTEGER,
    tokens_output INTEGER,
    tokens_reasoning INTEGER,
    tokens_cache_read INTEGER,
    tokens_cache_write INTEGER,
    project_id TEXT,
    time_compacting INTEGER
  )`)
  db.close()
  return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function insertMessage(dbPath: string, timeCreated: number, data: Record<string, unknown>) {
  const db = new Database(dbPath)
  try {
    db.run(`INSERT INTO message (time_created, data) VALUES (?, ?)`, [
      timeCreated,
      JSON.stringify(data),
    ])
  } finally {
    db.close()
  }
}

function insertSession(
  dbPath: string,
  id: string,
  parentId: string | null,
  timeCreated: number,
  overrides: Partial<{
    title: string
    cost: number
    tokensInput: number
    tokensOutput: number
    tokensReasoning: number
    tokensCacheRead: number
    tokensCacheWrite: number
    projectId: string
    timeCompacting: number
  }> = {},
) {
  const db = new Database(dbPath)
  try {
    db.run(
      `INSERT INTO session (
        id, parent_id, time_created, title, cost,
        tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write,
        project_id, time_compacting
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        parentId,
        timeCreated,
        overrides.title ?? "",
        overrides.cost ?? 0,
        overrides.tokensInput ?? 0,
        overrides.tokensOutput ?? 0,
        overrides.tokensReasoning ?? 0,
        overrides.tokensCacheRead ?? 0,
        overrides.tokensCacheWrite ?? 0,
        overrides.projectId ?? "",
        overrides.timeCompacting ?? 0,
      ],
    )
  } finally {
    db.close()
  }
}

describe("fetchRawRows", () => {
  let setup: { dbPath: string; cleanup: () => void }
  const REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)

  beforeEach(() => {
    setup = setupDb()
  })

  afterEach(() => {
    setup.cleanup()
  })

  it("empty DB returns empty array (no error)", () => {
    const result = fetchRawRows(setup.dbPath, 0, REFERENCE + 86_400_000)
    expect(Array.isArray(result)).toBe(true)
    expect(result).toHaveLength(0)
  })

  it("single assistant message within range returns 1 row with correct fields", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant",
      modelID: "gpt-4",
      providerID: "copilot",
      cost: 0.05,
      tokens: { input: 100, output: 50 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(1)
    expect(rows[0].model_id).toBe("gpt-4")
    expect(rows[0].provider_id).toBe("copilot")
    expect(rows[0].cost).toBeCloseTo(0.05, 6)
    expect(rows[0].input_tokens).toBe(100)
    expect(rows[0].output_tokens).toBe(50)
  })

  it("message outside range is excluded", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant",
      modelID: "gpt-4",
      providerID: "copilot",
      cost: 0.05,
      tokens: { input: 100, output: 50 },
    })

    const earlier = REFERENCE - 86_400_000 * 3
    const rows = fetchRawRows(setup.dbPath, earlier, earlier + 86_400_000)
    expect(rows).toHaveLength(0)
  })

  it("non-assistant messages are excluded", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "user",
      modelID: null,
      providerID: null,
      cost: 0,
      tokens: { input: 0, output: 0 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(0)
  })

  it("multiple messages return correct count and ASC order by time_created", () => {
    const t1 = REFERENCE
    const t2 = REFERENCE + 3600_000
    const t3 = REFERENCE + 7200_000

    insertMessage(setup.dbPath, t3, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })
    insertMessage(setup.dbPath, t1, {
      role: "assistant", modelID: "gpt-3.5", providerID: "copilot",
      cost: 0.01, tokens: { input: 50, output: 25 },
    })
    insertMessage(setup.dbPath, t2, {
      role: "assistant", modelID: "claude-3", providerID: "anthropic",
      cost: 0.03, tokens: { input: 200, output: 100 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(3)

    for (let i = 1; i < rows.length; i++) {
      expect(rows[i].time_created).toBeGreaterThanOrEqual(rows[i - 1].time_created)
    }
  })

  it("returns correct token/cost values matching inserted data", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.15, tokens: { input: 5000, output: 3000 },
    })
    insertMessage(setup.dbPath, REFERENCE + 1000, {
      role: "assistant", modelID: "claude-3", providerID: "anthropic",
      cost: 0.08, tokens: { input: 2000, output: 1000 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(2)

    expect(rows[0].model_id).toBe("gpt-4")
    expect(rows[0].provider_id).toBe("copilot")
    expect(rows[0].input_tokens).toBe(5000)
    expect(rows[0].output_tokens).toBe(3000)
    expect(rows[0].cost).toBeCloseTo(0.15, 6)

    expect(rows[1].model_id).toBe("claude-3")
    expect(rows[1].provider_id).toBe("anthropic")
    expect(rows[1].input_tokens).toBe(2000)
    expect(rows[1].output_tokens).toBe(1000)
    expect(rows[1].cost).toBeCloseTo(0.08, 6)
  })

  it("exposes cache read/write and reasoning tokens from the message payload", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05,
      tokens: {
        input: 100,
        output: 50,
        cache: { read: 30, write: 10 },
        reasoning: 20,
      },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cache_read_tokens).toBe(30)
    expect(rows[0].cache_write_tokens).toBe(10)
    expect(rows[0].reasoning_tokens).toBe(20)
  })

  it("normalizes missing cache/reasoning values to 0", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000) as RawUsageRow[]
    expect(rows[0].cache_read_tokens).toBe(0)
    expect(rows[0].cache_write_tokens).toBe(0)
    expect(rows[0].reasoning_tokens).toBe(0)
  })

  it("handles null model_id/provider_id gracefully", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: null, providerID: null,
      cost: 0.05, tokens: { input: 100, output: 50 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).not.toHaveProperty("error")
    if (!Array.isArray(rows)) throw new Error("expected rows array")

    // An assistant row is selected by `role`, not by model/provider, so a
    // missing modelID/providerID must still yield the row — with the usage
    // fields parsed and the absent identifiers normalised to null.
    expect(rows).toHaveLength(1)
    expect(rows[0].model_id).toBeNull()
    expect(rows[0].provider_id).toBeNull()
    expect(rows[0].cost).toBeCloseTo(0.05, 6)
    expect(rows[0].input_tokens).toBe(100)
    expect(rows[0].output_tokens).toBe(50)
  })

  it("handles a missing (undefined) model/provider field gracefully", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", cost: 0.07, tokens: { input: 7, output: 3 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    expect(rows).not.toHaveProperty("error")
    if (!Array.isArray(rows)) throw new Error("expected rows array")

    expect(rows).toHaveLength(1)
    expect(rows[0].model_id).toBeNull()
    expect(rows[0].provider_id).toBeNull()
    expect(rows[0].cost).toBeCloseTo(0.07, 6)
    expect(rows[0].input_tokens).toBe(7)
    expect(rows[0].output_tokens).toBe(3)
  })

  it("DB file doesn't exist → returns error object", () => {
    const result = fetchRawRows("/nonexistent/path/to/db.db", 0, 1000)
    expect(result).toHaveProperty("error")
    expect(typeof result.error).toBe("string")
    expect(result.error.length).toBeGreaterThan(0)
  })

  it("messages exactly at boundary (startMs) are included", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(1)
    expect(rows[0].input_tokens).toBe(100)
  })

  it("messages exactly at boundary (endMs) are excluded", () => {
    insertMessage(setup.dbPath, REFERENCE + 86_400_000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })

    const rows = fetchRawRows(setup.dbPath, REFERENCE, REFERENCE + 86_400_000)
    expect(rows).toHaveLength(0)
  })
})

describe("fetchRootSessionTimestamps", () => {
  let setup: { dbPath: string; cleanup: () => void }
  const REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)

  beforeEach(() => {
    setup = setupDb()
  })

  afterEach(() => {
    setup.cleanup()
  })

  it("returns only root-session time_created values in range", () => {
    const t1 = REFERENCE
    const t2 = REFERENCE + 3600_000
    insertSession(setup.dbPath, "root1", null, t1)
    insertSession(setup.dbPath, "root2", null, t2)
    insertSession(setup.dbPath, "child", "root1", REFERENCE + 1000)
    insertSession(setup.dbPath, "early", null, REFERENCE - 86_400_000)
    insertSession(setup.dbPath, "late", null, REFERENCE + 86_400_000)

    const result = fetchRootSessionTimestamps(setup.dbPath, REFERENCE, REFERENCE + 86_400_000)
    expect(result).not.toHaveProperty("error")
    const timestamps = result as number[]
    expect(timestamps).toHaveLength(2)
    expect(timestamps).toContain(t1)
    expect(timestamps).toContain(t2)
  })

  it("empty DB returns []", () => {
    const result = fetchRootSessionTimestamps(setup.dbPath, 0, REFERENCE + 86_400_000)
    expect(Array.isArray(result)).toBe(true)
    expect(result).toHaveLength(0)
  })

  it("boundary semantics: time_created == startMs included, == endMs excluded", () => {
    insertSession(setup.dbPath, "atStart", null, REFERENCE)
    insertSession(setup.dbPath, "atEnd", null, REFERENCE + 86_400_000)

    const result = fetchRootSessionTimestamps(setup.dbPath, REFERENCE, REFERENCE + 86_400_000)
    expect(result).not.toHaveProperty("error")
    const timestamps = result as number[]
    expect(timestamps).toEqual([REFERENCE])
  })

  it("nonexistent DB path → returns { error: string }", () => {
    const result = fetchRootSessionTimestamps("/nonexistent/path/to/db.db", 0, REFERENCE + 86_400_000)
    expect(result).toHaveProperty("error")
    expect(typeof result.error).toBe("string")
    expect(result.error.length).toBeGreaterThan(0)
  })
})

describe("queryDailyTotals", () => {
  let setup: { dbPath: string; cleanup: () => void }
  const REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)
  const DAY = 86_400_000

  beforeEach(() => {
    setup = setupDb()
  })

  afterEach(() => {
    setup.cleanup()
  })

  function assistantMessage(
    timeCreated: number,
    tokens: { input: number; output: number },
    cost: number,
  ) {
    insertMessage(setup.dbPath, timeCreated, {
      role: "assistant",
      modelID: "gpt-4",
      providerID: "copilot",
      cost,
      tokens,
    })
  }

  it("multiple rows on the SAME day are grouped into ONE bucket with summed values", () => {
    assistantMessage(REFERENCE + 1000, { input: 100, output: 50 }, 0.01)
    assistantMessage(REFERENCE + 5000, { input: 200, output: 150 }, 0.03)
    assistantMessage(REFERENCE + 10_000, { input: 50, output: 25 }, 0.005)

    const result = queryDailyTotals(setup.dbPath, REFERENCE, REFERENCE + DAY)
    expect(result).not.toHaveProperty("error")
    const rows = result as { day_start: number; input_tokens: number; output_tokens: number; cost: number }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].day_start).toBe(Math.floor(REFERENCE / DAY) * DAY)
    expect(rows[0].input_tokens).toBe(350)
    expect(rows[0].output_tokens).toBe(225)
    expect(rows[0].cost).toBeCloseTo(0.045, 6)
  })

  it("sums cache read/write and reasoning per day and zero-fills missing values", () => {
    insertMessage(setup.dbPath, REFERENCE + 1000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot", cost: 0.01,
      tokens: { input: 100, output: 50, cache: { read: 30, write: 10 }, reasoning: 20 },
    })
    insertMessage(setup.dbPath, REFERENCE + 2000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot", cost: 0.02,
      tokens: { input: 200, output: 100, cache: { read: 70, write: 40 }, reasoning: 30 },
    })

    const result = queryDailyTotals(setup.dbPath, REFERENCE, REFERENCE + DAY)
    expect(result).not.toHaveProperty("error")
    const rows = result as {
      input_tokens: number
      output_tokens: number
      cache_read_tokens: number
      cache_write_tokens: number
      reasoning_tokens: number
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].input_tokens).toBe(300)
    expect(rows[0].output_tokens).toBe(150)
    expect(rows[0].cache_read_tokens).toBe(100)
    expect(rows[0].cache_write_tokens).toBe(50)
    expect(rows[0].reasoning_tokens).toBe(50)
  })

  it("rows on DIFFERENT days produce separate buckets with day_start aligned to UTC midnight", () => {
    const day0Start = Math.floor(REFERENCE / DAY) * DAY
    const day1Start = day0Start + DAY
    const day2Start = day0Start + 2 * DAY

    // three distinct UTC days
    assistantMessage(day0Start + 3600_000, { input: 100, output: 50 }, 0.01)
    assistantMessage(day0Start + 7200_000, { input: 200, output: 100 }, 0.02)
    assistantMessage(day1Start + 1000, { input: 300, output: 150 }, 0.03)
    assistantMessage(day2Start + 60_000, { input: 400, output: 200 }, 0.04)

    const result = queryDailyTotals(setup.dbPath, day0Start, day2Start + DAY)
    expect(result).not.toHaveProperty("error")
    const rows = result as { day_start: number; input_tokens: number; output_tokens: number; cost: number }[]

    expect(rows).toHaveLength(3)
    // ordered by day_start ASC
    expect(rows[0].day_start).toBe(day0Start)
    expect(rows[1].day_start).toBe(day1Start)
    expect(rows[2].day_start).toBe(day2Start)

    expect(rows[0].input_tokens).toBe(300)
    expect(rows[0].output_tokens).toBe(150)
    expect(rows[0].cost).toBeCloseTo(0.03, 6)

    expect(rows[1].input_tokens).toBe(300)
    expect(rows[1].output_tokens).toBe(150)
    expect(rows[1].cost).toBeCloseTo(0.03, 6)

    expect(rows[2].input_tokens).toBe(400)
    expect(rows[2].output_tokens).toBe(200)
    expect(rows[2].cost).toBeCloseTo(0.04, 6)
  })

  it("half-open boundary: time_created === startMs included, === endMs excluded", () => {
    const start = dayStart(REFERENCE)
    const end = start + DAY

    assistantMessage(start, { input: 100, output: 50 }, 0.01)
    assistantMessage(end, { input: 999, output: 999 }, 0.99)

    const result = queryDailyTotals(setup.dbPath, start, end)
    expect(result).not.toHaveProperty("error")
    const rows = result as { day_start: number; input_tokens: number; output_tokens: number; cost: number }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].day_start).toBe(start)
    expect(rows[0].input_tokens).toBe(100)
    expect(rows[0].output_tokens).toBe(50)
    expect(rows[0].cost).toBeCloseTo(0.01, 6)
  })

  it("a range with no rows returns []", () => {
    const result = queryDailyTotals(setup.dbPath, REFERENCE, REFERENCE + DAY)
    expect(Array.isArray(result)).toBe(true)
    expect(result).toHaveLength(0)
  })

  it("non-assistant roles are excluded", () => {
    insertMessage(setup.dbPath, REFERENCE + 1000, {
      role: "user",
      modelID: null,
      providerID: null,
      cost: 0,
      tokens: { input: 1000, output: 1000 },
    })
    insertMessage(setup.dbPath, REFERENCE + 2000, {
      role: "system",
      modelID: null,
      providerID: null,
      cost: 0,
      tokens: { input: 500, output: 500 },
    })

    const result = queryDailyTotals(setup.dbPath, REFERENCE, REFERENCE + DAY)
    expect(Array.isArray(result)).toBe(true)
    expect(result).toHaveLength(0)
  })

  it("nonexistent DB path → returns { error: string }", () => {
    const result = queryDailyTotals("/nonexistent/path/to/db.db", 0, REFERENCE + DAY)
    if (!("error" in result)) throw new Error("expected error result")
    expect(result).toHaveProperty("error")
    expect(typeof result.error).toBe("string")
    expect(result.error.length).toBeGreaterThan(0)
  })
})

describe("queryTopSessions", () => {
  let setup: { dbPath: string; cleanup: () => void }
  const REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)
  const DAY = 86_400_000

  function sessions(result: { sessions: TopSession[] } | { error: string }): TopSession[] {
    expect(result).not.toHaveProperty("error")
    return (result as { sessions: TopSession[] }).sessions
  }

  beforeEach(() => {
    setup = setupDb()
  })

  afterEach(() => {
    setup.cleanup()
  })

  it("returns top sessions ordered by cost DESC when sort=\"cost\"", () => {
    insertSession(setup.dbPath, "root1", null, REFERENCE, { cost: 0.5, tokensInput: 100, tokensOutput: 100 })
    insertSession(setup.dbPath, "root2", null, REFERENCE, { cost: 0.9, tokensInput: 10, tokensOutput: 10 })
    insertSession(setup.dbPath, "root3", null, REFERENCE, { cost: 0.1, tokensInput: 1000, tokensOutput: 1000 })

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows.map((r) => r.id)).toEqual(["root2", "root1", "root3"])
  })

  it("orders by (tokens_input + tokens_output) DESC when sort=\"tokens\", not by cost", () => {
    // root1 has highest cost but lowest total tokens; root3 has lowest cost but highest tokens
    insertSession(setup.dbPath, "root1", null, REFERENCE, { cost: 0.9, tokensInput: 10, tokensOutput: 10 })
    insertSession(setup.dbPath, "root2", null, REFERENCE, { cost: 0.5, tokensInput: 50, tokensOutput: 50 })
    insertSession(setup.dbPath, "root3", null, REFERENCE, { cost: 0.1, tokensInput: 1000, tokensOutput: 1000 })

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "tokens")
    const rows = sessions(result)
    expect(rows.map((r) => r.id)).toEqual(["root3", "root2", "root1"])
    expect(rows[0].tokens).toBe(2000)
    expect(rows[1].tokens).toBe(100)
    expect(rows[2].tokens).toBe(20)
  })

  it("only root sessions are included; subagent rows are excluded but counted via subagentCount", () => {
    insertSession(setup.dbPath, "root1", null, REFERENCE, { cost: 0.9 })
    insertSession(setup.dbPath, "root2", null, REFERENCE, { cost: 0.5 })
    // subagents of root1 (high cost) must not appear in the top list
    insertSession(setup.dbPath, "sub1", "root1", REFERENCE, { cost: 99 })
    insertSession(setup.dbPath, "sub2", "root1", REFERENCE, { cost: 99 })

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows.map((r) => r.id).sort()).toEqual(["root1", "root2"])
    expect(rows.find((r) => r.id === "root1")?.subagentCount).toBe(2)
    expect(rows.find((r) => r.id === "root2")?.subagentCount).toBe(0)
  })

  it("subagentCount is correct per root (root with 2 subagents → 2)", () => {
    insertSession(setup.dbPath, "root1", null, REFERENCE)
    insertSession(setup.dbPath, "s1", "root1", REFERENCE)
    insertSession(setup.dbPath, "s2", "root1", REFERENCE)

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe("root1")
    expect(rows[0].subagentCount).toBe(2)
  })

  it("time window is half-open: startMs included, endMs excluded, earlier excluded", () => {
    insertSession(setup.dbPath, "atStart", null, REFERENCE)
    insertSession(setup.dbPath, "atEnd", null, REFERENCE + DAY)
    insertSession(setup.dbPath, "before", null, REFERENCE - 1000)

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows.map((r) => r.id)).toEqual(["atStart"])
  })

  it("limits results to top 10 when more than 10 root sessions are in range", () => {
    for (let i = 0; i < 12; i++) {
      insertSession(setup.dbPath, `root${i}`, null, REFERENCE + i, { cost: i / 10 })
    }

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows).toHaveLength(10)
    // top 10 by cost DESC → the 10 highest costs
    expect(rows[0].id).toBe("root11")
    expect(rows[9].id).toBe("root2")
  })

  it("maps row fields onto the TopSession shape", () => {
    insertSession(setup.dbPath, "root1", null, REFERENCE, {
      title: "my session",
      cost: 1.25,
      tokensInput: 300,
      tokensOutput: 200,
    })

    const result = queryTopSessions(setup.dbPath, REFERENCE, REFERENCE + DAY, "cost")
    const rows = sessions(result)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: "root1",
      title: "my session",
      cost: 1.25,
      tokensInput: 300,
      tokensOutput: 200,
      tokens: 500,
      subagentCount: 0,
      timeCreated: REFERENCE,
    })
  })

  it("nonexistent DB path → returns { error: string }", () => {
    const result = queryTopSessions("/nonexistent/path/to/db.db", 0, REFERENCE + DAY, "cost")
    expect(result).toHaveProperty("error")
    expect(typeof (result as { error: string }).error).toBe("string")
    expect((result as { error: string }).error.length).toBeGreaterThan(0)
  })
})

function dayStart(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000
}

// ─── Schema-aware layer: fixtures ────────────────────────────────────────────
//
// OpenCode 2.0.27 renamed the historical tables: `message` → `session_message`
// (with a `type` discriminator) and `session` → `session_v2`; assistant usage
// lives under `data.model.id` / `data.model.providerID` instead of
// `data.modelID` / `data.providerID`. The fixtures below build each generation
// and the hybrid a v1→v2 migration leaves behind.

type TestDb = { dbPath: string; cleanup: () => void }

const V2_DAY = 86_400_000
const V2_REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)

const SESSION_TABLE_SQL = `(
  id TEXT,
  parent_id TEXT,
  time_created INTEGER,
  title TEXT,
  cost REAL,
  tokens_input INTEGER,
  tokens_output INTEGER,
  tokens_reasoning INTEGER,
  tokens_cache_read INTEGER,
  tokens_cache_write INTEGER,
  project_id TEXT,
  time_compacting INTEGER
)`

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Pure v2 DB: `session_message` + `session_v2` only (OpenCode 2.0.27). */
function setupV2Db(): TestDb {
  const dir = tempDir("opencode-test-v2-")
  const dbPath = join(dir, "test.db")
  const db = new Database(dbPath)
  try {
    db.run(`CREATE TABLE session_message (type TEXT, time_created INTEGER, data TEXT)`)
    db.run(`CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`)
  } finally {
    db.close()
  }
  return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Hybrid DB: both v1 (`message`/`session`) and v2 (`session_message`/`session_v2`). */
function setupHybridDb(): TestDb {
  const dir = tempDir("opencode-test-hybrid-")
  const dbPath = join(dir, "test.db")
  const db = new Database(dbPath)
  try {
    db.run(`CREATE TABLE message (time_created INTEGER, data TEXT)`)
    db.run(`CREATE TABLE session ${SESSION_TABLE_SQL}`)
    db.run(`CREATE TABLE session_message (type TEXT, time_created INTEGER, data TEXT)`)
    db.run(`CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`)
  } finally {
    db.close()
  }
  return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Create a DB from arbitrary DDL — used for unsupported/malformed schemas. */
function setupCustomDb(statements: string[]): TestDb {
  const dir = tempDir("opencode-test-custom-")
  const dbPath = join(dir, "test.db")
  const db = new Database(dbPath)
  try {
    for (const statement of statements) db.run(statement)
  } finally {
    db.close()
  }
  return { dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Usage payload shaped like an OpenCode 2.0.27 assistant message. */
function v2Data(
  modelID: string | null,
  providerID: string | null,
  cost: number,
  input: number,
  output: number,
): Record<string, unknown> {
  return { model: { id: modelID, providerID }, cost, tokens: { input, output } }
}

function insertV2Message(
  dbPath: string,
  timeCreated: number,
  type: string,
  data: Record<string, unknown>,
) {
  const db = new Database(dbPath)
  try {
    db.run(`INSERT INTO session_message (type, time_created, data) VALUES (?, ?, ?)`, [
      type,
      timeCreated,
      JSON.stringify(data),
    ])
  } finally {
    db.close()
  }
}

function insertV2Session(
  dbPath: string,
  id: string,
  parentId: string | null,
  timeCreated: number,
  overrides: Partial<{
    title: string
    cost: number
    tokensInput: number
    tokensOutput: number
  }> = {},
) {
  const db = new Database(dbPath)
  try {
    db.run(
      `INSERT INTO session_v2 (
        id, parent_id, time_created, title, cost,
        tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write,
        project_id, time_compacting
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        parentId,
        timeCreated,
        overrides.title ?? "",
        overrides.cost ?? 0,
        overrides.tokensInput ?? 0,
        overrides.tokensOutput ?? 0,
        0,
        0,
        0,
        "",
        0,
      ],
    )
  } finally {
    db.close()
  }
}

/** Snapshot table names + row counts, for read-only (no-write) assertions. */
function snapshotDb(dbPath: string): { tables: string[]; counts: Record<string, number> } {
  const db = new Database(dbPath, { readonly: true })
  try {
    const tables = (
      db.query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[]
    ).map((r) => r.name)
    const counts: Record<string, number> = {}
    for (const table of tables) {
      counts[table] = (db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c
    }
    return { tables, counts }
  } finally {
    db.close()
  }
}

// ─── detectUsageSchema ───────────────────────────────────────────────────────

describe("detectUsageSchema", () => {
  let setup: TestDb

  afterEach(() => {
    setup?.cleanup()
  })

  it("classifies a pure v1 database", () => {
    setup = setupDb()
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info: UsageSchemaInfo = detectUsageSchema(db)
      expect(info.kind).toBe("v1")
      expect(info.v1Message).toBe(true)
      expect(info.v1Session).toBe(true)
      expect(info.v2Message).toBe(false)
      expect(info.v2Session).toBe(false)
    } finally {
      db.close()
    }
  })

  it("classifies a pure v2 database (session_message / session_v2)", () => {
    setup = setupV2Db()
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.kind).toBe("v2")
      expect(info.v2Message).toBe(true)
      expect(info.v2Session).toBe(true)
      expect(info.v1Message).toBe(false)
      expect(info.v1Session).toBe(false)
    } finally {
      db.close()
    }
  })

  it("classifies a hybrid database", () => {
    setup = setupHybridDb()
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.kind).toBe("hybrid")
      expect(info.v1Message).toBe(true)
      expect(info.v1Session).toBe(true)
      expect(info.v2Message).toBe(true)
      expect(info.v2Session).toBe(true)
    } finally {
      db.close()
    }
  })

  it("classifies an empty/irrelevant database as unsupported", () => {
    setup = setupCustomDb([`CREATE TABLE unrelated (id INTEGER)`])
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.kind).toBe("unsupported")
      expect(info.v1Message).toBe(false)
      expect(info.v1Session).toBe(false)
      expect(info.v2Message).toBe(false)
      expect(info.v2Session).toBe(false)
    } finally {
      db.close()
    }
  })

  it("requires the v2 `type` discriminator (a table missing it is not v2)", () => {
    // session_message without `type` is not a usable v2 message table.
    setup = setupCustomDb([`CREATE TABLE session_message (time_created INTEGER, data TEXT)`])
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.v2Message).toBe(false)
      expect(info.kind).toBe("unsupported")
    } finally {
      db.close()
    }
  })

  it("requires a `data` column (a message table missing it is not v1)", () => {
    setup = setupCustomDb([`CREATE TABLE message (time_created INTEGER)`])
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.v1Message).toBe(false)
      expect(info.kind).toBe("unsupported")
    } finally {
      db.close()
    }
  })

  it("requires the full session shape (missing tokens_output is not a session table)", () => {
    setup = setupCustomDb([
      `CREATE TABLE session (id TEXT, parent_id TEXT, time_created INTEGER, title TEXT, cost REAL, tokens_input INTEGER)`,
    ])
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      const info = detectUsageSchema(db)
      expect(info.v1Session).toBe(false)
      expect(info.kind).toBe("unsupported")
    } finally {
      db.close()
    }
  })

  it("is read-only: detecting never creates a table", () => {
    setup = setupV2Db()
    const before = snapshotDb(setup.dbPath)
    const db = new Database(setup.dbPath, { readonly: true })
    try {
      detectUsageSchema(db)
    } finally {
      db.close()
    }
    expect(snapshotDb(setup.dbPath)).toEqual(before)
  })
})

// ─── v1 ⇄ v2 output parity ───────────────────────────────────────────────────

describe("v1 ⇄ v2 output parity", () => {
  let v1: TestDb
  let v2: TestDb

  const RANGE_START = Date.UTC(2026, 6, 6, 0, 0, 0)
  const RANGE_END = RANGE_START + 2 * V2_DAY
  const MSG1 = RANGE_START + 1000
  const MSG2 = RANGE_START + V2_DAY + 1000

  function seedV1() {
    insertMessage(v1.dbPath, MSG1, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })
    insertMessage(v1.dbPath, RANGE_START + 500, {
      role: "user", modelID: null, providerID: null,
      cost: 0, tokens: { input: 0, output: 0 },
    })
    insertMessage(v1.dbPath, MSG2, {
      role: "assistant", modelID: "claude-3", providerID: "anthropic",
      cost: 0.08, tokens: { input: 2000, output: 1000 },
    })
    insertSession(v1.dbPath, "root1", null, RANGE_START, {
      title: "one", cost: 0.5, tokensInput: 100, tokensOutput: 100,
    })
    insertSession(v1.dbPath, "root2", null, RANGE_START + 1000, {
      title: "two", cost: 0.9, tokensInput: 10, tokensOutput: 10,
    })
    insertSession(v1.dbPath, "sub1", "root1", RANGE_START + 10, { cost: 99 })
  }

  function seedV2() {
    insertV2Message(v2.dbPath, MSG1, "assistant", v2Data("gpt-4", "copilot", 0.05, 100, 50))
    insertV2Message(v2.dbPath, RANGE_START + 500, "user", {})
    insertV2Message(v2.dbPath, MSG2, "assistant", v2Data("claude-3", "anthropic", 0.08, 2000, 1000))
    insertV2Session(v2.dbPath, "root1", null, RANGE_START, {
      title: "one", cost: 0.5, tokensInput: 100, tokensOutput: 100,
    })
    insertV2Session(v2.dbPath, "root2", null, RANGE_START + 1000, {
      title: "two", cost: 0.9, tokensInput: 10, tokensOutput: 10,
    })
    insertV2Session(v2.dbPath, "sub1", "root1", RANGE_START + 10, { cost: 99 })
  }

  beforeEach(() => {
    v1 = setupDb()
    v2 = setupV2Db()
    seedV1()
    seedV2()
  })

  afterEach(() => {
    v1.cleanup()
    v2.cleanup()
  })

  it("queryUsage produces identical model/token/cost output", () => {
    expect(queryUsage(v2.dbPath, RANGE_START, RANGE_END)).toEqual(
      queryUsage(v1.dbPath, RANGE_START, RANGE_END),
    )
  })

  it("v2 usage reads data.model.id / data.model.providerID / cost / tokens", () => {
    const usage = queryUsage(v2.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalInput).toBe(2100)
    expect(usage.totalOutput).toBe(1050)
    expect(usage.totalCost).toBeCloseTo(0.13, 6)
    const gpt = usage.models.find((m) => m.modelID === "gpt-4")
    expect(gpt).toEqual({
      providerID: "copilot",
      modelID: "gpt-4",
      totalCost: 0.05,
      totalInput: 100,
      totalOutput: 50,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalReasoning: 0,
    })
  })

  it("fetchRawRows produces identical rows (fields + order + time)", () => {
    expect(fetchRawRows(v2.dbPath, RANGE_START, RANGE_END)).toEqual(
      fetchRawRows(v1.dbPath, RANGE_START, RANGE_END),
    )
  })

  it("v2 raw rows carry time_created and model/provider/token/cost fields", () => {
    const rows = fetchRawRows(v2.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      time_created: MSG1,
      model_id: "gpt-4",
      provider_id: "copilot",
      input_tokens: 100,
      output_tokens: 50,
    })
    expect(rows[0].cost).toBeCloseTo(0.05, 6)
  })

  it("queryDailyTotals produces identical per-day buckets", () => {
    expect(queryDailyTotals(v2.dbPath, RANGE_START, RANGE_END)).toEqual(
      queryDailyTotals(v1.dbPath, RANGE_START, RANGE_END),
    )
  })

  it("getEarliestUsageDate returns the same earliest assistant timestamp", () => {
    expect(getEarliestUsageDate(v2.dbPath)).toBe(getEarliestUsageDate(v1.dbPath))
    expect(getEarliestUsageDate(v2.dbPath)).toBe(MSG1)
  })

  it("queryTopSessions (cost & tokens) produces the same leaderboard", () => {
    expect(queryTopSessions(v2.dbPath, RANGE_START, RANGE_END, "cost")).toEqual(
      queryTopSessions(v1.dbPath, RANGE_START, RANGE_END, "cost"),
    )
    expect(queryTopSessions(v2.dbPath, RANGE_START, RANGE_END, "tokens")).toEqual(
      queryTopSessions(v1.dbPath, RANGE_START, RANGE_END, "tokens"),
    )
  })

  it("v2 leaderboard counts subagents and excludes them from roots", () => {
    const result = queryTopSessions(v2.dbPath, RANGE_START, RANGE_END, "cost")
    if ("error" in result) throw new Error("expected sessions result")
    expect(result.sessions.map((s) => s.id).sort()).toEqual(["root1", "root2"])
    expect(result.sessions.find((s) => s.id === "root1")?.subagentCount).toBe(1)
  })

  it("fetchRootSessionTimestamps produces identical root timestamps", () => {
    const v2Timestamps = fetchRootSessionTimestamps(v2.dbPath, RANGE_START, RANGE_END)
    const v1Timestamps = fetchRootSessionTimestamps(v1.dbPath, RANGE_START, RANGE_END)
    expect(v2Timestamps).toEqual(v1Timestamps)
    expect(v2Timestamps).toEqual([RANGE_START, RANGE_START + 1000])
  })

  it("v2 excludes non-assistant `type` rows (user/system)", () => {
    insertV2Message(v2.dbPath, RANGE_START + 2000, "user", v2Data("x", "y", 999, 9999, 9999))
    insertV2Message(v2.dbPath, RANGE_START + 3000, "system", v2Data("x", "y", 999, 9999, 9999))
    const rows = fetchRawRows(v2.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.cost < 999)).toBe(true)
  })

  it("v1-shaped JSON in a v2 table is ignored (no data.modelID fallback)", () => {
    insertV2Message(v2.dbPath, RANGE_START + 4000, "assistant", {
      modelID: "legacy-model", providerID: "legacy-provider",
      cost: 5, tokens: { input: 9, output: 9 },
    })
    const rows = fetchRawRows(v2.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows.some((r) => r.model_id === "legacy-model")).toBe(false)
  })
})

// ─── Hybrid source selection ─────────────────────────────────────────────────

describe("hybrid schema source selection", () => {
  let setup: TestDb

  const RANGE_START = Date.UTC(2026, 6, 6, 0, 0, 0)
  const RANGE_END = RANGE_START + V2_DAY

  afterEach(() => {
    setup?.cleanup()
  })

  function assistantV1(dbPath: string, t: number, cost: number, input: number, output: number) {
    insertMessage(dbPath, t, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost, tokens: { input, output },
    })
  }

  function assistantV2(dbPath: string, t: number, cost: number, input: number, output: number) {
    insertV2Message(dbPath, t, "assistant", v2Data("gpt-4", "copilot", cost, input, output))
  }

  it("prefers v2 when it has the newest dataset and does not double count v1", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START, 0.11, 100, 50)
    assistantV2(setup.dbPath, RANGE_START + 1000, 0.22, 10, 5)

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.22, 6)

    const usage = queryUsage(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalCost).toBeCloseTo(0.22, 6)
    expect(usage.totalInput).toBe(10)
  })

  it("prefers v1 when v1 has the newest dataset", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START + 1000, 0.33, 300, 300)
    assistantV2(setup.dbPath, RANGE_START, 0.44, 4, 4)

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.33, 6)
  })

  it("prefers v2 on a timestamp tie", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START, 0.11, 1, 1)
    assistantV2(setup.dbPath, RANGE_START, 0.22, 2, 2)

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.22, 6)
  })

  it("falls back to legacy v1 when the v2 table has no rows", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START, 0.55, 55, 55)

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.55, 6)

    const usage = queryUsage(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalCost).toBeCloseTo(0.55, 6)
    expect(usage.totalInput).toBe(55)
  })

  it("falls back to legacy v1 when v2 exists but has no rows in the window", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START, 0.66, 66, 66)
    // v2 is globally newest (makes it primary) but lies outside the query window.
    assistantV2(setup.dbPath, RANGE_START + 10 * V2_DAY, 0.99, 99, 99)

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.66, 6)

    const daily = queryDailyTotals(setup.dbPath, RANGE_START, RANGE_END)
    expect(daily).not.toHaveProperty("error")
    const totals = daily as { input_tokens: number }[]
    expect(totals).toHaveLength(1)
    expect(totals[0].input_tokens).toBe(66)
  })

  it("daily totals are never summed across datasets (no double count)", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START, 0.11, 100, 100)
    assistantV2(setup.dbPath, RANGE_START + 1000, 0.22, 10, 10)

    const daily = queryDailyTotals(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in daily) throw new Error("expected daily totals")
    expect(daily).toHaveLength(1)
    expect(daily[0].input_tokens).toBe(10)
    expect(daily[0].cost).toBeCloseTo(0.22, 6)
  })

  it("session leaderboard falls back to v1 when session_v2 is empty", () => {
    setup = setupHybridDb()
    insertSession(setup.dbPath, "legacy-root", null, RANGE_START, {
      title: "legacy", cost: 1.5, tokensInput: 10, tokensOutput: 20,
    })

    const result = queryTopSessions(setup.dbPath, RANGE_START, RANGE_END, "cost")
    if ("error" in result) throw new Error("expected sessions result")
    expect(result.sessions.map((s) => s.id)).toEqual(["legacy-root"])

    const timestamps = fetchRootSessionTimestamps(setup.dbPath, RANGE_START, RANGE_END)
    expect(timestamps).toEqual([RANGE_START])
  })

  it("session leaderboard prefers v2 when both session tables have rows", () => {
    setup = setupHybridDb()
    insertSession(setup.dbPath, "v1-root", null, RANGE_START, { cost: 0.1 })
    insertV2Session(setup.dbPath, "v2-root", null, RANGE_START + 1000, { cost: 0.2 })

    const result = queryTopSessions(setup.dbPath, RANGE_START, RANGE_END, "cost")
    if ("error" in result) throw new Error("expected sessions result")
    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0].id).toBe("v2-root")
    expect(result.sessions[0].cost).toBeCloseTo(0.2, 6)
  })

  it("getEarliestUsageDate prefers the active dataset", () => {
    setup = setupHybridDb()
    assistantV1(setup.dbPath, RANGE_START + 500, 0.1, 1, 1)
    assistantV2(setup.dbPath, RANGE_START + 2000, 0.2, 2, 2)
    // v2 is newest → its MIN(time_created) is the v2 row.
    expect(getEarliestUsageDate(setup.dbPath)).toBe(RANGE_START + 2000)
  })
})

// ─── Mixed-family source selection (independent generations) ─────────────────
//
// `db.ts` resolves the message family (`message` vs `session_message`) and the
// session family (`session` vs `session_v2`) *independently*: each picks its own
// primary by MAX(time_created) and falls back to its own secondary only when the
// primary has no rows in the window. These tests pin the case where the two
// families resolve to DIFFERENT generations — a regression guard against a
// single global generation choice, and against cross-family row merging or
// double counting.

describe("mixed-family source selection (independent generations)", () => {
  let setup: TestDb

  const RANGE_START = Date.UTC(2026, 6, 6, 0, 0, 0)
  const RANGE_END = RANGE_START + V2_DAY

  afterEach(() => {
    setup?.cleanup()
  })

  it("v2 message family primary while v1 session family primary: each query family chooses independently", () => {
    setup = setupHybridDb()

    // Message family — v2 (`session_message`) is the newer dataset.
    insertMessage(setup.dbPath, RANGE_START + 1000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.11, tokens: { input: 100, output: 50 },
    })
    insertV2Message(
      setup.dbPath, RANGE_START + 5000, "assistant",
      v2Data("claude-3", "anthropic", 0.22, 10, 5),
    )

    // Session family — v1 (`session`) is the newer dataset.
    insertSession(setup.dbPath, "v1-root", null, RANGE_START + 6000, {
      title: "v1", cost: 0.5, tokensInput: 100, tokensOutput: 100,
    })
    insertV2Session(setup.dbPath, "v2-root", null, RANGE_START + 2000, {
      title: "v2", cost: 0.9, tokensInput: 10, tokensOutput: 10,
    })

    // ── Message-family queries read the v2 dataset ────────────────────────
    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1) // exactly one row — no double count
    expect(rows[0].model_id).toBe("claude-3")
    expect(rows[0].cost).toBeCloseTo(0.22, 6)
    expect(rows[0].input_tokens).toBe(10)

    const usage = queryUsage(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalCost).toBeCloseTo(0.22, 6)
    expect(usage.totalInput).toBe(10)
    expect(usage.totalOutput).toBe(5)
    expect(usage.models).toHaveLength(1)
    expect(usage.models[0].modelID).toBe("claude-3")

    const daily = queryDailyTotals(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in daily) throw new Error("expected daily totals")
    expect(daily).toHaveLength(1)
    expect(daily[0].input_tokens).toBe(10)
    expect(daily[0].output_tokens).toBe(5)
    expect(daily[0].cost).toBeCloseTo(0.22, 6)

    // ── Session-family queries read the v1 dataset ───────────────────────
    const tops = queryTopSessions(setup.dbPath, RANGE_START, RANGE_END, "cost")
    if ("error" in tops) throw new Error("expected sessions result")
    expect(tops.sessions).toHaveLength(1) // not merged with v2 session family
    expect(tops.sessions[0].id).toBe("v1-root")
    expect(tops.sessions[0].cost).toBeCloseTo(0.5, 6)

    const timestamps = fetchRootSessionTimestamps(setup.dbPath, RANGE_START, RANGE_END)
    expect(timestamps).toEqual([RANGE_START + 6000])
  })

  it("inverse: v1 message family primary while v2 session family primary: each query family chooses independently", () => {
    setup = setupHybridDb()

    // Message family — v1 (`message`) is the newer dataset.
    insertMessage(setup.dbPath, RANGE_START + 5000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.33, tokens: { input: 30, output: 40 },
    })
    insertV2Message(
      setup.dbPath, RANGE_START + 1000, "assistant",
      v2Data("claude-3", "anthropic", 0.44, 4, 4),
    )

    // Session family — v2 (`session_v2`) is the newer dataset.
    insertSession(setup.dbPath, "v1-root", null, RANGE_START + 2000, {
      title: "v1", cost: 0.1, tokensInput: 10, tokensOutput: 10,
    })
    insertV2Session(setup.dbPath, "v2-root", null, RANGE_START + 6000, {
      title: "v2", cost: 0.7, tokensInput: 700, tokensOutput: 700,
    })

    // ── Message-family queries read the v1 dataset ────────────────────────
    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1) // exactly one row — no double count
    expect(rows[0].model_id).toBe("gpt-4")
    expect(rows[0].cost).toBeCloseTo(0.33, 6)
    expect(rows[0].input_tokens).toBe(30)

    const usage = queryUsage(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalCost).toBeCloseTo(0.33, 6)
    expect(usage.totalInput).toBe(30)
    expect(usage.totalOutput).toBe(40)
    expect(usage.models).toHaveLength(1)
    expect(usage.models[0].modelID).toBe("gpt-4")

    const daily = queryDailyTotals(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in daily) throw new Error("expected daily totals")
    expect(daily).toHaveLength(1)
    expect(daily[0].input_tokens).toBe(30)
    expect(daily[0].output_tokens).toBe(40)
    expect(daily[0].cost).toBeCloseTo(0.33, 6)

    // ── Session-family queries read the v2 dataset ───────────────────────
    const tops = queryTopSessions(setup.dbPath, RANGE_START, RANGE_END, "tokens")
    if ("error" in tops) throw new Error("expected sessions result")
    expect(tops.sessions).toHaveLength(1) // not merged with v1 session family
    expect(tops.sessions[0].id).toBe("v2-root")
    expect(tops.sessions[0].cost).toBeCloseTo(0.7, 6)

    const timestamps = fetchRootSessionTimestamps(setup.dbPath, RANGE_START, RANGE_END)
    expect(timestamps).toEqual([RANGE_START + 6000])
  })

  it("each family falls back to its own secondary when its primary has no rows in the window", () => {
    setup = setupHybridDb()

    // Message family: v2 is globally newest (primary) but empty in the window,
    // so the message queries must fall back to v1 — independently of sessions.
    insertMessage(setup.dbPath, RANGE_START + 1000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.11, tokens: { input: 100, output: 50 },
    })
    insertV2Message(
      setup.dbPath, RANGE_START + 10 * V2_DAY, "assistant",
      v2Data("claude-3", "anthropic", 0.22, 10, 5),
    )

    // Session family: v1 is globally newest (primary) but empty in the window,
    // so the session queries must fall back to v2.
    insertSession(setup.dbPath, "v1-root", null, RANGE_START + 10 * V2_DAY, {
      title: "v1", cost: 0.5,
    })
    insertV2Session(setup.dbPath, "v2-root", null, RANGE_START + 2000, {
      title: "v2", cost: 0.9,
    })

    const rows = fetchRawRows(setup.dbPath, RANGE_START, RANGE_END) as RawUsageRow[]
    expect(rows).toHaveLength(1)
    expect(rows[0].model_id).toBe("gpt-4")
    expect(rows[0].input_tokens).toBe(100)

    const usage = queryUsage(setup.dbPath, RANGE_START, RANGE_END)
    if ("error" in usage) throw new Error("expected usage result")
    expect(usage.totalInput).toBe(100)

    const tops = queryTopSessions(setup.dbPath, RANGE_START, RANGE_END, "cost")
    if ("error" in tops) throw new Error("expected sessions result")
    expect(tops.sessions).toHaveLength(1)
    expect(tops.sessions[0].id).toBe("v2-root")

    const timestamps = fetchRootSessionTimestamps(setup.dbPath, RANGE_START, RANGE_END)
    expect(timestamps).toEqual([RANGE_START + 2000])
  })
})

// ─── Unsupported / malformed schema ──────────────────────────────────────────

describe("queryUsage cache accounting and display limiting", () => {
  let setup: TestDb
  const REFERENCE = Date.UTC(2026, 6, 6, 12, 0, 0)

  beforeEach(() => {
    setup = setupDb()
  })

  afterEach(() => {
    setup.cleanup()
  })

  it("sums cache read/write and reasoning totals across every row", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot", cost: 0.1,
      tokens: { input: 100, output: 50, cache: { read: 30, write: 10 }, reasoning: 20 },
    })
    insertMessage(setup.dbPath, REFERENCE + 1000, {
      role: "assistant", modelID: "claude", providerID: "anthropic", cost: 0.2,
      tokens: { input: 200, output: 100, cache: { read: 70, write: 40 }, reasoning: 30 },
    })

    const usage = queryUsage(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    if ("error" in usage) throw new Error(usage.error)

    expect(usage.totalInput).toBe(300)
    expect(usage.totalOutput).toBe(150)
    expect(usage.totalCacheRead).toBe(100)
    expect(usage.totalCacheWrite).toBe(50)
    expect(usage.totalReasoning).toBe(50)
    expect(usage.totalCost).toBeCloseTo(0.3, 6)

    const gpt = usage.models.find((m) => m.modelID === "gpt-4")
    expect(gpt).toMatchObject({
      totalCacheRead: 30,
      totalCacheWrite: 10,
      totalReasoning: 20,
    })
  })

  it("counts rows without a provider/model in the totals but not in the model list", () => {
    insertMessage(setup.dbPath, REFERENCE, {
      role: "assistant", modelID: null, providerID: null, cost: 0.05,
      tokens: { input: 100, output: 50 },
    })
    insertMessage(setup.dbPath, REFERENCE + 1000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot", cost: 0.01,
      tokens: { input: 200, output: 100 },
    })

    const usage = queryUsage(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    if ("error" in usage) throw new Error(usage.error)

    expect(usage.models).toHaveLength(1)
    expect(usage.models[0].modelID).toBe("gpt-4")
    // Totals are summed before the provider/model filter.
    expect(usage.totalInput).toBe(300)
    expect(usage.totalOutput).toBe(150)
    expect(usage.totalCost).toBeCloseTo(0.06, 6)
  })

  it("returns at most MAX_MODELS display rows while totals include every model", () => {
    for (let i = 0; i < 12; i++) {
      insertMessage(setup.dbPath, REFERENCE + i, {
        role: "assistant",
        modelID: `model-${i}`,
        providerID: "provider",
        cost: 0.01,
        tokens: { input: 100 + i, output: 10 },
      })
    }

    const usage = queryUsage(setup.dbPath, REFERENCE - 1, REFERENCE + 86_400_000)
    if ("error" in usage) throw new Error(usage.error)

    expect(usage.models).toHaveLength(10)
    // model-11 has the largest raw total, so it must be first.
    expect(usage.models[0].modelID).toBe("model-11")
    // All 12 rows are counted even though only 10 are displayed.
    expect(usage.totalInput).toBe(12 * 100 + (0 + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11))
    expect(usage.totalOutput).toBe(120)
  })
})

describe("unsupported and malformed schemas", () => {
  let setup: TestDb

  const START = 0
  const END = Date.UTC(2026, 6, 7)

  afterEach(() => {
    setup?.cleanup()
  })

  it("empty/irrelevant DB returns graceful empties from every query", () => {
    setup = setupCustomDb([`CREATE TABLE unrelated (id INTEGER)`])

    const usage = queryUsage(setup.dbPath, START, END)
    expect(usage).toEqual({
      models: [],
      totalInput: 0,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalReasoning: 0,
      totalCost: 0,
    })

    expect(fetchRawRows(setup.dbPath, START, END)).toEqual([])
    expect(queryDailyTotals(setup.dbPath, START, END)).toEqual([])
    expect(getEarliestUsageDate(setup.dbPath)).toBeNull()

    const sessions = queryTopSessions(setup.dbPath, START, END, "cost")
    expect(sessions).toEqual({ sessions: [] })
    expect(fetchRootSessionTimestamps(setup.dbPath, START, END)).toEqual([])
  })

  it("malformed v2 (session_message without `type`) degrades instead of erroring", () => {
    setup = setupCustomDb([
      `CREATE TABLE session_message (time_created INTEGER, data TEXT)`,
      `INSERT INTO session_message (time_created, data) VALUES (1000, '{"model":{"id":"x","providerID":"y"}}')`,
    ])

    const usage = queryUsage(setup.dbPath, START, END)
    expect(usage).toEqual({
      models: [],
      totalInput: 0,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalReasoning: 0,
      totalCost: 0,
    })
    expect(fetchRawRows(setup.dbPath, START, END)).toEqual([])
    expect(getEarliestUsageDate(setup.dbPath)).toBeNull()
    expect(queryTopSessions(setup.dbPath, START, END, "cost")).toEqual({ sessions: [] })
  })

  it("malformed v1 (message without `data`) degrades instead of erroring", () => {
    setup = setupCustomDb([`CREATE TABLE message (time_created INTEGER)`])

    expect(fetchRawRows(setup.dbPath, START, END)).toEqual([])
    expect(queryDailyTotals(setup.dbPath, START, END)).toEqual([])
    expect(getEarliestUsageDate(setup.dbPath)).toBeNull()
  })

  it("a malformed table is ignored while a well-formed sibling still works", () => {
    setup = setupCustomDb([
      `CREATE TABLE session_message (time_created INTEGER, data TEXT)`,
      `CREATE TABLE session_v2 (id TEXT, parent_id TEXT, time_created INTEGER, title TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER)`,
      `INSERT INTO session_v2 (id, parent_id, time_created, title, cost, tokens_input, tokens_output) VALUES ('r', NULL, 1000, 't', 0.5, 10, 20)`,
    ])

    // v2Session is well-formed → the leaderboard works; v2Message is ignored.
    const result = queryTopSessions(setup.dbPath, START, END, "cost")
    if ("error" in result) throw new Error("expected sessions result")
    expect(result.sessions.map((s) => s.id)).toEqual(["r"])
    expect(fetchRawRows(setup.dbPath, START, END)).toEqual([])
  })

  it("non-assistant-only v2 data returns an empty usage result", () => {
    setup = setupV2Db()
    insertV2Message(setup.dbPath, 1000, "user", v2Data("m", "p", 1, 10, 10))
    insertV2Message(setup.dbPath, 2000, "system", v2Data("m", "p", 1, 10, 10))

    expect(queryUsage(setup.dbPath, START, END)).toEqual({
      models: [],
      totalInput: 0,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalReasoning: 0,
      totalCost: 0,
    })
    expect(fetchRawRows(setup.dbPath, START, END)).toEqual([])
  })
})

// ─── Read-only guarantees ────────────────────────────────────────────────────

describe("read-only guarantees", () => {
  let setup: TestDb

  const START = 0
  const END = Date.UTC(2026, 6, 7)

  beforeEach(() => {
    setup = setupDb()
    insertMessage(setup.dbPath, 1000, {
      role: "assistant", modelID: "gpt-4", providerID: "copilot",
      cost: 0.05, tokens: { input: 100, output: 50 },
    })
    insertSession(setup.dbPath, "root", null, 500, { cost: 0.5, tokensInput: 10, tokensOutput: 10 })
  })

  afterEach(() => {
    setup.cleanup()
  })

  it("path-based queries never write (schema and row counts unchanged)", () => {
    const before = snapshotDb(setup.dbPath)
    fetchRawRows(setup.dbPath, START, END)
    queryUsage(setup.dbPath, START, END)
    queryDailyTotals(setup.dbPath, START, END)
    queryTopSessions(setup.dbPath, START, END, "cost")
    fetchRootSessionTimestamps(setup.dbPath, START, END)
    getEarliestUsageDate(setup.dbPath)
    expect(snapshotDb(setup.dbPath)).toEqual(before)
  })

  it("accepts an already-open handle and leaves it open and unmodified", () => {
    const db = new Database(setup.dbPath)
    try {
      const usage = queryUsage(db, START, END)
      if ("error" in usage) throw new Error("expected usage result")
      expect(usage.totalInput).toBe(100)

      // The caller-owned handle must survive the call (ownConnection === false).
      expect(db.query(`SELECT COUNT(*) AS c FROM message`).get()).toEqual({ c: 1 })
      expect(db.query(`SELECT 1 AS x`).get()).toEqual({ x: 1 })
    } finally {
      db.close()
    }
  })

  it("is idempotent: repeated reads return the same result", () => {
    const first = fetchRawRows(setup.dbPath, START, END)
    const second = fetchRawRows(setup.dbPath, START, END)
    expect(second).toEqual(first)
  })
})

// ─── Session family (root + descendants) ─────────────────────────────────────
//
// A family is one root session plus every transitive subagent descended from it.
// `queryFamilyTotals` aggregates session columns (cost/tokens/cache) over that
// subtree; `queryFamilyModelBreakdown` aggregates assistant messages over it.
// The fixtures below include a root → child → grandchild chain, a sibling root,
// and (for hybrid DBs) a second generation of the same IDs so double counting
// is observable.

const FAMILY_BASE = Date.UTC(2026, 6, 6, 0, 0, 0)
const FAMILY_DAY = 86_400_000

type FamilySessionOverrides = Partial<{
  title: string
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
}>

/** v1 family DB: `message` + `session`, message rows carry `session_id`. */
function setupFamilyV1Db(): TestDb {
  return setupCustomDb([
    `CREATE TABLE message (time_created INTEGER, session_id TEXT, data TEXT)`,
    `CREATE TABLE session ${SESSION_TABLE_SQL}`,
  ])
}

/** v2 family DB: `session_message` + `session_v2`, messages carry `session_id`. */
function setupFamilyV2Db(): TestDb {
  return setupCustomDb([
    `CREATE TABLE session_message (type TEXT, time_created INTEGER, session_id TEXT, data TEXT)`,
    `CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`,
  ])
}

/** Hybrid family DB exposing both generations, each with `session_id`. */
function setupFamilyHybridDb(): TestDb {
  return setupCustomDb([
    `CREATE TABLE message (time_created INTEGER, session_id TEXT, data TEXT)`,
    `CREATE TABLE session ${SESSION_TABLE_SQL}`,
    `CREATE TABLE session_message (type TEXT, time_created INTEGER, session_id TEXT, data TEXT)`,
    `CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`,
  ])
}

function insertFamilySession(
  dbPath: string,
  table: "session" | "session_v2",
  id: string,
  parentId: string | null,
  timeCreated: number,
  overrides: FamilySessionOverrides = {},
) {
  const db = new Database(dbPath)
  try {
    db.run(
      `INSERT INTO ${table} (
        id, parent_id, time_created, title, cost,
        tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write,
        project_id, time_compacting
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        parentId,
        timeCreated,
        overrides.title ?? "",
        overrides.cost ?? 0,
        overrides.tokensInput ?? 0,
        overrides.tokensOutput ?? 0,
        overrides.tokensReasoning ?? 0,
        overrides.tokensCacheRead ?? 0,
        overrides.tokensCacheWrite ?? 0,
        "",
        0,
      ],
    )
  } finally {
    db.close()
  }
}

function insertFamilyV1Message(
  dbPath: string,
  sessionId: string,
  timeCreated: number,
  data: Record<string, unknown>,
) {
  const db = new Database(dbPath)
  try {
    db.run(`INSERT INTO message (time_created, session_id, data) VALUES (?, ?, ?)`, [
      timeCreated,
      sessionId,
      JSON.stringify(data),
    ])
  } finally {
    db.close()
  }
}

function insertFamilyV2Message(
  dbPath: string,
  sessionId: string,
  timeCreated: number,
  type: string,
  data: Record<string, unknown>,
) {
  const db = new Database(dbPath)
  try {
    db.run(
      `INSERT INTO session_message (type, time_created, session_id, data) VALUES (?, ?, ?, ?)`,
      [type, timeCreated, sessionId, JSON.stringify(data)],
    )
  } finally {
    db.close()
  }
}

function v1FamilyData(
  modelID: string,
  providerID: string,
  cost: number,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  role = "assistant",
): Record<string, unknown> {
  return {
    role,
    modelID,
    providerID,
    cost,
    tokens: { input, output, cache: { read: cacheRead, write: cacheWrite } },
  }
}

function v2FamilyData(
  modelID: string,
  providerID: string,
  cost: number,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
): Record<string, unknown> {
  return {
    model: { id: modelID, providerID },
    cost,
    tokens: { input, output, cache: { read: cacheRead, write: cacheWrite } },
  }
}

/** Seed the canonical v1 family: root → child → grandchild, plus a sibling root. */
function seedV1Family(dbPath: string) {
  insertFamilySession(dbPath, "session", "root", null, FAMILY_BASE, {
    title: "root", cost: 1, tokensInput: 100, tokensOutput: 50,
    tokensReasoning: 7, tokensCacheRead: 10, tokensCacheWrite: 5,
  })
  insertFamilySession(dbPath, "session", "child", "root", FAMILY_BASE + 1000, {
    title: "child", cost: 2, tokensInput: 200, tokensOutput: 100,
    tokensReasoning: 11, tokensCacheRead: 20, tokensCacheWrite: 10,
  })
  insertFamilySession(dbPath, "session", "grand", "child", FAMILY_BASE + 2000, {
    title: "grand", cost: 4, tokensInput: 400, tokensOutput: 200,
    tokensReasoning: 13, tokensCacheRead: 40, tokensCacheWrite: 20,
  })
  insertFamilySession(dbPath, "session", "other", null, FAMILY_BASE + 3000, {
    title: "other", cost: 5, tokensInput: 10, tokensOutput: 10,
  })
}

/** Seed the same family shape into `session_v2` with distinct values. */
function seedV2Family(dbPath: string, base: number = FAMILY_BASE) {
  insertFamilySession(dbPath, "session_v2", "root", null, base, {
    title: "root", cost: 9, tokensInput: 900, tokensOutput: 450,
    tokensReasoning: 90, tokensCacheRead: 90, tokensCacheWrite: 45,
  })
  insertFamilySession(dbPath, "session_v2", "child", "root", base + 1000, {
    title: "child", cost: 18, tokensInput: 1800, tokensOutput: 900,
    tokensReasoning: 180, tokensCacheRead: 180, tokensCacheWrite: 90,
  })
  insertFamilySession(dbPath, "session_v2", "grand", "child", base + 2000, {
    title: "grand", cost: 36, tokensInput: 3600, tokensOutput: 1800,
    tokensReasoning: 360, tokensCacheRead: 360, tokensCacheWrite: 180,
  })
  insertFamilySession(dbPath, "session_v2", "other", null, base + 3000, {
    title: "other", cost: 5, tokensInput: 10, tokensOutput: 10,
  })
}

describe("queryFamilyTotals", () => {
  let setup: TestDb

  afterEach(() => {
    setup?.cleanup()
  })

  function expectTotals(result: FamilyTotals | null | { error: string }): FamilyTotals {
    if (!result || "error" in result) throw new Error(`expected family totals, got ${JSON.stringify(result)}`)
    return result
  }

  it("sums root + children + grandchildren and excludes unrelated families", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "root"))
    expect(totals.sessionID).toBe("root")
    expect(totals.sessionCount).toBe(3)
    expect(totals.cost).toBeCloseTo(7, 6)
    expect(totals.tokensInput).toBe(700)
    expect(totals.tokensOutput).toBe(350)
    expect(totals.tokensReasoning).toBe(31)
    expect(totals.tokensCacheRead).toBe(70)
    expect(totals.tokensCacheWrite).toBe(35)
    // tokens = input + output + cache read + cache write (reasoning excluded).
    expect(totals.tokens).toBe(1155)
  })

  it("aggregates a subtree when the caller passes a subagent as the root", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "child"))
    expect(totals.sessionCount).toBe(2)
    expect(totals.cost).toBeCloseTo(6, 6)
    expect(totals.tokensInput).toBe(600)
    expect(totals.tokensOutput).toBe(300)
    expect(totals.tokensReasoning).toBe(24)
    expect(totals.tokensCacheRead).toBe(60)
    expect(totals.tokensCacheWrite).toBe(30)
    expect(totals.tokens).toBe(990)
  })

  it("applies the half-open time window to each session's time_created", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    // Excludes the grandchild (FAMILY_BASE + 2000 at the exclusive end).
    const totals = expectTotals(
      queryFamilyTotals(setup.dbPath, "root", FAMILY_BASE, FAMILY_BASE + 1500),
    )
    expect(totals.sessionCount).toBe(2)
    expect(totals.cost).toBeCloseTo(3, 6)
    expect(totals.tokensInput).toBe(300)
    expect(totals.tokensOutput).toBe(150)
    expect(totals.tokens).toBe(495)
  })

  it("returns null for an unknown session", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    expect(queryFamilyTotals(setup.dbPath, "does-not-exist")).toBeNull()
  })

  it("returns null when the window excludes the whole family", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const start = FAMILY_BASE + 10 * FAMILY_DAY
    expect(queryFamilyTotals(setup.dbPath, "root", start, start + FAMILY_DAY)).toBeNull()
  })

  it("treats absent cache/reasoning columns as zero and tokens as input+output", () => {
    setup = setupCustomDb([
      `CREATE TABLE session (
        id TEXT, parent_id TEXT, time_created INTEGER, title TEXT,
        cost REAL, tokens_input INTEGER, tokens_output INTEGER
      )`,
      `CREATE TABLE message (time_created INTEGER, session_id TEXT, data TEXT)`,
    ])
    const db = new Database(setup.dbPath)
    try {
      const insert = db.query(
        `INSERT INTO session (id, parent_id, time_created, title, cost, tokens_input, tokens_output)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      insert.run("root", null, FAMILY_BASE, "root", 1, 100, 50)
      insert.run("child", "root", FAMILY_BASE + 1000, "child", 2, 200, 100)
    } finally {
      db.close()
    }

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "root"))
    expect(totals.sessionCount).toBe(2)
    expect(totals.cost).toBeCloseTo(3, 6)
    expect(totals.tokensReasoning).toBe(0)
    expect(totals.tokensCacheRead).toBe(0)
    expect(totals.tokensCacheWrite).toBe(0)
    expect(totals.tokens).toBe(450)
  })

  it("reads a pure v2 database (session_v2 family)", () => {
    setup = setupFamilyV2Db()
    seedV2Family(setup.dbPath)

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "root"))
    expect(totals.sessionCount).toBe(3)
    expect(totals.cost).toBeCloseTo(63, 6)
    expect(totals.tokensInput).toBe(6300)
    expect(totals.tokensOutput).toBe(3150)
    expect(totals.tokensCacheRead).toBe(630)
    expect(totals.tokensCacheWrite).toBe(315)
    expect(totals.tokens).toBe(10_395)
  })

  it("hybrid: reads only the newest session family (never sums v1 + v2)", () => {
    setup = setupFamilyHybridDb()
    seedV1Family(setup.dbPath)
    // v2 rows are newer → v2 becomes primary for the session family.
    seedV2Family(setup.dbPath, FAMILY_BASE + 10_000)

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "root"))
    // v2-only values (63), not v1+v2 (70).
    expect(totals.cost).toBeCloseTo(63, 6)
    expect(totals.tokensInput).toBe(6300)
    expect(totals.sessionCount).toBe(3)
  })

  it("hybrid: falls back to v1 when the newest family lacks the session", () => {
    setup = setupFamilyHybridDb()
    seedV1Family(setup.dbPath)
    seedV2Family(setup.dbPath, FAMILY_BASE + 10_000)
    insertFamilySession(setup.dbPath, "session", "legacy-only", null, FAMILY_BASE + 500, {
      title: "legacy", cost: 8, tokensInput: 80, tokensOutput: 40,
    })

    const totals = expectTotals(queryFamilyTotals(setup.dbPath, "legacy-only"))
    expect(totals.sessionCount).toBe(1)
    expect(totals.cost).toBeCloseTo(8, 6)
    expect(totals.tokensInput).toBe(80)
    expect(totals.tokensOutput).toBe(40)
  })

  it("returns null (no throw) for an unsupported schema", () => {
    setup = setupCustomDb([`CREATE TABLE unrelated (id INTEGER)`])
    expect(queryFamilyTotals(setup.dbPath, "root")).toBeNull()
  })

  it("is read-only: path-based family queries never mutate the database", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)
    const before = snapshotDb(setup.dbPath)
    queryFamilyTotals(setup.dbPath, "root")
    queryFamilyModelBreakdown(setup.dbPath, "root")
    expect(snapshotDb(setup.dbPath)).toEqual(before)
  })
})

describe("queryFamilyModelBreakdown", () => {
  let setup: TestDb

  afterEach(() => {
    setup?.cleanup()
  })

  function expectRows(result: FamilyModelUsage[] | { error: string }): FamilyModelUsage[] {
    if ("error" in result) throw new Error(`expected breakdown rows, got ${result.error}`)
    return result
  }

  /** Seed assistant messages across the family, plus noise to be excluded. */
  function seedV1FamilyMessages(dbPath: string) {
    insertFamilyV1Message(dbPath, "root", FAMILY_BASE + 10, v1FamilyData("gpt-4", "copilot", 0.1, 100, 50, 10, 5))
    insertFamilyV1Message(dbPath, "root", FAMILY_BASE + 20, v1FamilyData("gpt-4", "copilot", 0.2, 200, 100, 20, 10))
    insertFamilyV1Message(dbPath, "child", FAMILY_BASE + 1010, v1FamilyData("gpt-4", "copilot", 0.3, 50, 25, 5, 2))
    insertFamilyV1Message(dbPath, "grand", FAMILY_BASE + 2010, v1FamilyData("claude-3", "anthropic", 0.5, 10, 5, 1, 1))
    // Noise: a user message inside the family and an assistant message outside it.
    insertFamilyV1Message(dbPath, "root", FAMILY_BASE + 30, v1FamilyData("ignored", "ignored", 99, 9999, 9999, 999, 999, "user"))
    insertFamilyV1Message(dbPath, "other", FAMILY_BASE + 3010, v1FamilyData("other", "other", 9, 900, 900))
  }

  function seedV2FamilyMessages(dbPath: string) {
    insertFamilyV2Message(dbPath, "root", FAMILY_BASE + 10, "assistant", v2FamilyData("gpt-4", "copilot", 0.1, 100, 50, 10, 5))
    insertFamilyV2Message(dbPath, "child", FAMILY_BASE + 1010, "assistant", v2FamilyData("gpt-4", "copilot", 0.2, 200, 100, 20, 10))
    insertFamilyV2Message(dbPath, "grand", FAMILY_BASE + 2010, "assistant", v2FamilyData("claude-3", "anthropic", 0.3, 10, 5, 1, 1))
    insertFamilyV2Message(dbPath, "root", FAMILY_BASE + 30, "user", v2FamilyData("ignored", "ignored", 99, 9999, 9999, 999, 999))
    insertFamilyV2Message(dbPath, "other", FAMILY_BASE + 3010, "assistant", v2FamilyData("other", "other", 9, 900, 900))
  }

  it("groups assistant usage by model across the whole family", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)
    seedV1FamilyMessages(setup.dbPath)

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows).toHaveLength(2) // gpt-4 row + claude row; noise excluded

    const gpt = rows[0]
    expect(gpt.providerID).toBe("copilot")
    expect(gpt.modelID).toBe("gpt-4")
    expect(gpt.cost).toBeCloseTo(0.6, 6)
    expect(gpt.tokensInput).toBe(350)
    expect(gpt.tokensOutput).toBe(175)
    expect(gpt.tokensCacheRead).toBe(35)
    expect(gpt.tokensCacheWrite).toBe(17)
    expect(gpt.messages).toBe(3)
    expect(gpt.tokens).toBe(577)

    const claude = rows[1]
    expect(claude.providerID).toBe("anthropic")
    expect(claude.modelID).toBe("claude-3")
    expect(claude.cost).toBeCloseTo(0.5, 6)
    expect(claude.tokensInput).toBe(10)
    expect(claude.tokensOutput).toBe(5)
    expect(claude.tokensCacheRead).toBe(1)
    expect(claude.tokensCacheWrite).toBe(1)
    expect(claude.messages).toBe(1)
    expect(claude.tokens).toBe(17)
  })

  it("orders rows by raw token total descending (cache included)", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)
    seedV1FamilyMessages(setup.dbPath)

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows[0].tokens).toBeGreaterThan(rows[1].tokens)
    expect(rows.map((r) => r.modelID)).toEqual(["gpt-4", "claude-3"])
  })

  it("applies the half-open message time window", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)
    seedV1FamilyMessages(setup.dbPath)

    // Excludes both root messages at FAMILY_BASE + 10 / +20.
    const rows = expectRows(
      queryFamilyModelBreakdown(setup.dbPath, "root", FAMILY_BASE + 1000, FAMILY_BASE + FAMILY_DAY),
    )
    expect(rows).toHaveLength(2)
    expect(rows[0].modelID).toBe("gpt-4")
    expect(rows[0].messages).toBe(1)
    expect(rows[0].tokens).toBe(82) // 50 + 25 + 5 + 2
    expect(rows[1].modelID).toBe("claude-3")
    expect(rows[1].messages).toBe(1)
    expect(rows[1].tokens).toBe(17)
  })

  it("returns an empty array for an unknown session", () => {
    setup = setupFamilyV1Db()
    seedV1FamilyMessages(setup.dbPath)

    expect(expectRows(queryFamilyModelBreakdown(setup.dbPath, "nope"))).toEqual([])
  })

  it("reads v2 messages via data.model.id / data.model.providerID and cache tokens", () => {
    setup = setupFamilyV2Db()
    seedV2Family(setup.dbPath)
    seedV2FamilyMessages(setup.dbPath)

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows).toHaveLength(2)

    const gpt = rows[0]
    expect(gpt.providerID).toBe("copilot")
    expect(gpt.modelID).toBe("gpt-4")
    expect(gpt.cost).toBeCloseTo(0.3, 6)
    expect(gpt.tokensInput).toBe(300)
    expect(gpt.tokensOutput).toBe(150)
    expect(gpt.tokensCacheRead).toBe(30)
    expect(gpt.tokensCacheWrite).toBe(15)
    expect(gpt.messages).toBe(2)
    expect(gpt.tokens).toBe(495)
  })

  it("excludes non-assistant v2 `type` rows", () => {
    setup = setupFamilyV2Db()
    seedV2Family(setup.dbPath)
    seedV2FamilyMessages(setup.dbPath)

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows.some((r) => r.modelID === "ignored")).toBe(false)
  })

  it("hybrid: reads only the newest message family (never sums v1 + v2)", () => {
    setup = setupFamilyHybridDb()
    seedV1Family(setup.dbPath)
    seedV2Family(setup.dbPath, FAMILY_BASE + 10_000)
    // v1 message is older → v2 is the newest message dataset.
    insertFamilyV1Message(setup.dbPath, "root", FAMILY_BASE + 10, v1FamilyData("gpt-4", "copilot", 0.1, 10, 5))
    insertFamilyV2Message(setup.dbPath, "root", FAMILY_BASE + 20, "assistant", v2FamilyData("gpt-4", "copilot", 0.9, 90, 45))

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.9, 6) // not 1.0
    expect(rows[0].tokensInput).toBe(90) // not 100
    expect(rows[0].messages).toBe(1)
  })

  it("hybrid: falls back to v1 when the newest family has no rows for the session", () => {
    setup = setupFamilyHybridDb()
    seedV1Family(setup.dbPath)
    seedV2Family(setup.dbPath, FAMILY_BASE + 10_000)
    insertFamilyV1Message(setup.dbPath, "root", FAMILY_BASE + 10, v1FamilyData("gpt-4", "copilot", 0.66, 66, 33))
    // v2 is globally newest (primary) but only has a message for another session.
    insertFamilyV2Message(setup.dbPath, "other", FAMILY_BASE + 5000, "assistant", v2FamilyData("gpt-4", "copilot", 0.99, 99, 99))

    const rows = expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))
    expect(rows).toHaveLength(1)
    expect(rows[0].cost).toBeCloseTo(0.66, 6)
    expect(rows[0].tokensInput).toBe(66)
  })

  it("returns an empty array (no throw) for an unsupported schema", () => {
    setup = setupCustomDb([`CREATE TABLE unrelated (id INTEGER)`])
    expect(expectRows(queryFamilyModelBreakdown(setup.dbPath, "root"))).toEqual([])
  })
})

describe("queryTopSessions family aggregation", () => {
  let setup: TestDb

  afterEach(() => {
    setup?.cleanup()
  })

  function expectSessions(result: { sessions: TopSession[] } | { error: string }): TopSession[] {
    if ("error" in result) throw new Error(`expected sessions result, got ${result.error}`)
    return result.sessions
  }

  it("attributes subagent cost and tokens to the root session", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const sessions = expectSessions(queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + FAMILY_DAY, "cost"))
    expect(sessions.map((s) => s.id)).toEqual(["root", "other"])

    const root = sessions[0]
    expect(root.cost).toBeCloseTo(7, 6) // 1 + 2 + 4
    expect(root.tokensInput).toBe(700)
    expect(root.tokensOutput).toBe(350)
    expect(root.tokensCacheRead).toBe(70)
    expect(root.tokensCacheWrite).toBe(35)
    expect(root.tokensReasoning).toBe(31)
    // Raw total: input + output + cache read + cache write (reasoning excluded).
    expect(root.tokens).toBe(1155)
  })

  it("sorts by family token totals when sort is 'tokens'", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const sessions = expectSessions(queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + FAMILY_DAY, "tokens"))
    expect(sessions[0].id).toBe("root")
    expect(sessions[0].tokens).toBe(1155)
  })

  it("counts direct children only in subagentCount", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    const sessions = expectSessions(queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + FAMILY_DAY, "cost"))
    expect(sessions.find((s) => s.id === "root")?.subagentCount).toBe(1) // child only, not grandchild
    expect(sessions.find((s) => s.id === "other")?.subagentCount).toBe(0)
  })

  it("filters roots by their own time but still sums descendants outside the window", () => {
    setup = setupFamilyV1Db()
    seedV1Family(setup.dbPath)

    // Window excludes the grandchild and sibling root, but root's family sum is complete.
    const sessions = expectSessions(
      queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + 1500, "cost"),
    )
    expect(sessions.map((s) => s.id)).toEqual(["root"])
    expect(sessions[0].cost).toBeCloseTo(7, 6)
    expect(sessions[0].tokens).toBe(1155)
  })

  it("reads a pure v2 database and sums the session_v2 family", () => {
    setup = setupFamilyV2Db()
    seedV2Family(setup.dbPath)

    const sessions = expectSessions(queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + FAMILY_DAY, "cost"))
    expect(sessions.map((s) => s.id)).toEqual(["root", "other"])
    expect(sessions[0].cost).toBeCloseTo(63, 6)
    // 6300 input + 3150 output + 945 cache read/write.
    expect(sessions[0].tokens).toBe(10_395)
    expect(sessions[0].tokensCacheRead).toBe(630)
    expect(sessions[0].tokensCacheWrite).toBe(315)
    expect(sessions[0].tokensReasoning).toBe(630)
    expect(sessions[0].subagentCount).toBe(1)
  })

  it("hybrid: leaderboard uses only the newest session family (no v1 + v2 sum)", () => {
    setup = setupFamilyHybridDb()
    seedV1Family(setup.dbPath)
    insertFamilySession(setup.dbPath, "session", "legacy-root", null, FAMILY_BASE + 4000, {
      title: "legacy", cost: 100, tokensInput: 1000, tokensOutput: 1000,
    })
    // v2 is newer: root + child only, with larger values.
    insertFamilySession(setup.dbPath, "session_v2", "root", null, FAMILY_BASE + 10_000, {
      title: "root", cost: 9, tokensInput: 900, tokensOutput: 450,
    })
    insertFamilySession(setup.dbPath, "session_v2", "child", "root", FAMILY_BASE + 11_000, {
      title: "child", cost: 18, tokensInput: 1800, tokensOutput: 900,
    })

    const sessions = expectSessions(queryTopSessions(setup.dbPath, FAMILY_BASE, FAMILY_BASE + 2 * FAMILY_DAY, "cost"))
    expect(sessions.map((s) => s.id)).toEqual(["root"])
    expect(sessions[0].cost).toBeCloseTo(27, 6) // 9 + 18, not 30 (v1 excluded)
    expect(sessions[0].tokens).toBe(4050)
    expect(sessions[0].subagentCount).toBe(1)
  })

  it("returns an empty leaderboard when no session tables exist", () => {
    setup = setupCustomDb([`CREATE TABLE unrelated (id INTEGER)`])
    expect(expectSessions(queryTopSessions(setup.dbPath, 0, FAMILY_DAY, "cost"))).toEqual([])
  })
})

// ─── Introspection cache ─────────────────────────────────────────────────────
//
// `db.ts` memoises schema/columns/MAX(time_created) per open Database handle in a
// WeakMap. These tests pin that contract behaviourally: a handle keeps its first
// observation even after the file changes, while separate handles are independent.

describe("introspection cache", () => {
  let setup: TestDb

  afterEach(() => {
    setup?.cleanup()
  })

  it("memoises detectUsageSchema for a handle (same object, later tables unseen)", () => {
    setup = setupFamilyV1Db()
    const db = new Database(setup.dbPath)
    try {
      const first = detectUsageSchema(db)
      expect(first.kind).toBe("v1")

      // Add the v2 tables *after* the first detection on the same handle.
      db.run(`CREATE TABLE session_message (type TEXT, time_created INTEGER, session_id TEXT, data TEXT)`)
      db.run(`CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`)

      const second = detectUsageSchema(db)
      expect(second).toBe(first) // memoised object identity
      expect(second.kind).toBe("v1")
    } finally {
      db.close()
    }
  })

  it("memoises table columns per handle (a cache column added later stays invisible)", () => {
    setup = setupCustomDb([
      `CREATE TABLE session (
        id TEXT, parent_id TEXT, time_created INTEGER, title TEXT,
        cost REAL, tokens_input INTEGER, tokens_output INTEGER
      )`,
      `CREATE TABLE message (time_created INTEGER, session_id TEXT, data TEXT)`,
    ])
    const db = new Database(setup.dbPath)
    try {
      db.run(
        `INSERT INTO session (id, parent_id, time_created, title, cost, tokens_input, tokens_output)
         VALUES ('r', NULL, ?, 'r', 1, 10, 20)`,
        [FAMILY_BASE],
      )
      const first = queryFamilyTotals(db, "r") as FamilyTotals
      expect(first.tokensCacheRead).toBe(0)
      expect(first.tokens).toBe(30)

      // The cached column set predates this ALTER, so the query SQL is unchanged.
      db.run(`ALTER TABLE session ADD COLUMN tokens_cache_read INTEGER DEFAULT 0`)
      db.run(`UPDATE session SET tokens_cache_read = 500 WHERE id = 'r'`)

      const second = queryFamilyTotals(db, "r") as FamilyTotals
      expect(second.tokensCacheRead).toBe(0)
      expect(second.tokens).toBe(30)
    } finally {
      db.close()
    }
  })

  it("keeps independent caches for separate handles", () => {
    setup = setupFamilyV1Db()
    insertFamilySession(setup.dbPath, "session", "root", null, FAMILY_BASE, { cost: 1 })

    const dbA = new Database(setup.dbPath)
    const dbB = new Database(setup.dbPath)
    try {
      const firstA = detectUsageSchema(dbA)
      expect(firstA.kind).toBe("v1")

      dbB.run(`CREATE TABLE session_message (type TEXT, time_created INTEGER, session_id TEXT, data TEXT)`)
      dbB.run(`CREATE TABLE session_v2 ${SESSION_TABLE_SQL}`)

      expect(detectUsageSchema(dbB).kind).toBe("hybrid")
      // dbA's cached observation is untouched by dbB's schema change.
      expect(detectUsageSchema(dbA)).toBe(firstA)
      expect(detectUsageSchema(dbA).kind).toBe("v1")
    } finally {
      dbA.close()
      dbB.close()
    }
  })

  it("memoises MAX(time_created): a newer v2 session added later does not flip the primary", () => {
    setup = setupFamilyHybridDb()
    insertFamilySession(setup.dbPath, "session", "v1-root", null, FAMILY_BASE, {
      title: "v1", cost: 1, tokensInput: 10, tokensOutput: 10,
    })

    const db = new Database(setup.dbPath)
    try {
      const first = queryTopSessions(db, FAMILY_BASE, FAMILY_BASE + 100_000, "cost")
      if ("error" in first) throw new Error(first.error)
      expect(first.sessions.map((s) => s.id)).toEqual(["v1-root"])

      // A newer v2 session appears after the handle cached its MAX(time_created).
      insertFamilySession(setup.dbPath, "session_v2", "v2-root", null, FAMILY_BASE + 50_000, {
        title: "v2", cost: 9, tokensInput: 90, tokensOutput: 90,
      })

      const second = queryTopSessions(db, FAMILY_BASE, FAMILY_BASE + 100_000, "cost")
      if ("error" in second) throw new Error(second.error)
      // Cached ordering keeps v1 primary; without the cache this would be v2-root.
      expect(second.sessions.map((s) => s.id)).toEqual(["v1-root"])
    } finally {
      db.close()
    }
  })
})
