import { describe, expect, it } from "bun:test"
import {
  buildMarkdown,
  buildCsv,
  buildJson,
  buildText,
  buildExport,
  buildExportData,
  type ExportData,
  type ExportRow,
  type ExportPeriod,
} from "@model-usage/helpers/export/usage"
import { EXPORT_FORMATS, type ExportFormat } from "@model-usage/wlib/src/core/export"
import type { ModelSortKey } from "@model-usage/helpers/models"
import type { ModelUsage, UsageData } from "@model-usage/types"

// ─── Fixtures ────────────────────────────────────────────────────────────────

function makeData(): ExportData {
  return {
    period: { start: "2026-01-01", end: "2026-01-31", granularity: "month" },
    sortMode: "tokens",
    rows: [
      {
        provider: "Anthropic",
        model: "claude-3-5-sonnet",
        input: 1234,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 5678,
        totalTokens: 6912,
        sharePct: 62.5,
        cost: 0.5,
        costPerMillion: 2.5,
      },
      {
        provider: "OpenAI",
        model: "gpt-4o",
        input: 200,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 300,
        totalTokens: 500,
        sharePct: 37.5,
        cost: 0.25,
        costPerMillion: 0,
      },
      {
        provider: "OpenAI",
        model: "gpt-4o-mini",
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 0,
        totalTokens: 0,
        sharePct: 0,
        cost: 0,
        costPerMillion: null,
      },
    ],
    totalInput: 1434,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalReasoning: 0,
    totalOutput: 5978,
    totalTokens: 7412,
    totalCost: 0.75,
    projection: null,
    periodStats: null,
    trends: null,
  }
}

function makeEmptyData(): ExportData {
  return {
    period: { start: "2026-02-01", end: "2026-02-28", granularity: "month" },
    sortMode: "tokens",
    rows: [],
    totalInput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalReasoning: 0,
    totalOutput: 0,
    totalTokens: 0,
    totalCost: 0,
    projection: null,
    periodStats: null,
    trends: null,
  }
}

function makeProjectedData(): ExportData {
  return {
    ...makeData(),
    projection: { projectedCost: 1.25, elapsedDays: 21, totalDays: 31 },
  }
}

function makeStatsData(): ExportData {
  return {
    ...makeData(),
    periodStats: { sessions: 42, messages: 1337 },
  }
}

function makeTrendsData(): ExportData {
  return {
    ...makeData(),
    trends: {
      values: [6912, 500],
      labels: ["Jan 31", "Jan 30"],
      peakWeekday: "Wednesday",
    },
  }
}

function makeTrendsNoPeakData(): ExportData {
  const data = makeTrendsData()
  return {
    ...data,
    trends: { ...data.trends!, peakWeekday: null },
  }
}

// ─── buildMarkdown ───────────────────────────────────────────────────────────

describe("buildMarkdown", () => {
  it("renders metadata, header, per-row values, and totals row", () => {
    const out = buildMarkdown(makeData())
    const expected = [
      "## Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens",
      "",
      "| Provider | Model | Billed input | Cached read | Cache write | Reasoning | Output | Total tokens | Share % | Cost | Cost/1M |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| Anthropic | claude-3-5-sonnet | 1,234 | 0 | 0 | 0 | 5,678 | 6,912 | 62.5% | $0.50 | $2.50/1M |",
      "| OpenAI | gpt-4o | 200 | 0 | 0 | 0 | 300 | 500 | 37.5% | $0.25 | free |",
      "| OpenAI | gpt-4o-mini | 0 | 0 | 0 | 0 | 0 | 0 | 0% | $0.00 |  |",
      "|  | **Total** | 1,434 | 0 | 0 | 0 | 5,978 | 7,412 | 100% | $0.75 |  |",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("renders Cost/1M cell as free, $X.XX/1M, or blank appropriately", () => {
    const out = buildMarkdown(makeData())
    const lines = out.split("\n")

    // Header and separator include the Cost/1M column.
    expect(lines[2]).toBe(
      "| Provider | Model | Billed input | Cached read | Cache write | Reasoning | Output | Total tokens | Share % | Cost | Cost/1M |"
    )
    // Paid model → $X.XX/1M.
    expect(lines[4]).toContain("| $2.50/1M |")
    // Free (zero-cost) model → free.
    expect(lines[5]).toContain("| free |")
    // Zero-token model → blank cell.
    expect(lines[6]).toContain("| $0.00 |  |")
    // Totals row leaves Cost/1M blank.
    expect(lines[7]).toContain("| $0.75 |  |")
  })

  it("escapes pipes, backslashes, and newlines in provider/model cells", () => {
    const data = makeData()
    data.rows = [
      {
        provider: "Pipe|Co",
        model: "back\\slash\nmodel",
        input: 1,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 2,
        totalTokens: 3,
        sharePct: 100,
        cost: 1,
        costPerMillion: 3,
      },
    ]
    data.totalInput = 1
    data.totalOutput = 2
    data.totalTokens = 3
    data.totalCost = 1

    const out = buildMarkdown(data)
    const expected = [
      "## Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens",
      "",
      "| Provider | Model | Billed input | Cached read | Cache write | Reasoning | Output | Total tokens | Share % | Cost | Cost/1M |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| Pipe\\|Co | back\\\\slash\\nmodel | 1 | 0 | 0 | 0 | 2 | 3 | 100% | $1.00 | $3.00/1M |",
      "|  | **Total** | 1 | 0 | 0 | 0 | 2 | 3 | 100% | $1.00 |  |",
    ].join("\n")
    expect(out).toBe(expected)

    // The whole table must be a single markdown block: the escaped newline must
    // not create an extra physical line in the output.
    expect(out.split("\n")).toHaveLength(expected.split("\n").length)
  })

  it("emits metadata, header, and zeroed totals row when there are no rows", () => {
    const out = buildMarkdown(makeEmptyData())
    const expected = [
      "## Usage · 2026-02-01 → 2026-02-28 (month) · sorted by tokens",
      "",
      "| Provider | Model | Billed input | Cached read | Cache write | Reasoning | Output | Total tokens | Share % | Cost | Cost/1M |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "|  | **Total** | 0 | 0 | 0 | 0 | 0 | 0 | 100% | $0.00 |  |",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("appends an On pace line only when a projection is present", () => {
    const without = buildMarkdown(makeData())
    expect(without).not.toContain("On pace:")

    const withProjection = buildMarkdown(makeProjectedData())
    expect(withProjection).toContain(
      "On pace: $1.25 by end of month"
    )
  })

  it("omits sessions/messages suffix when periodStats is null", () => {
    expect(buildMarkdown(makeData())).not.toContain("sessions")
    expect(buildMarkdown(makeData())).not.toContain("messages")
    expect(buildMarkdown(makeData()).split("\n")[0]).toBe(
      "## Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens"
    )
  })

  it("appends sessions/messages suffix when periodStats is present", () => {
    const meta = buildMarkdown(makeStatsData()).split("\n")[0]
    expect(meta).toBe(
      "## Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens · 42 sessions · 1,337 messages"
    )
  })

  it("omits the Trends section when trends is null", () => {
    const out = buildMarkdown(makeData())
    expect(out).not.toContain("## Trends")
    expect(out).not.toContain("Most used on:")
    expect(out).not.toContain("| Period | Tokens |")
  })

  it("renders the Trends section with header, rows, and Most used line when present", () => {
    const out = buildMarkdown(makeTrendsData())
    const expected = [
      "## Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens",
      "",
      "| Provider | Model | Billed input | Cached read | Cache write | Reasoning | Output | Total tokens | Share % | Cost | Cost/1M |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| Anthropic | claude-3-5-sonnet | 1,234 | 0 | 0 | 0 | 5,678 | 6,912 | 62.5% | $0.50 | $2.50/1M |",
      "| OpenAI | gpt-4o | 200 | 0 | 0 | 0 | 300 | 500 | 37.5% | $0.25 | free |",
      "| OpenAI | gpt-4o-mini | 0 | 0 | 0 | 0 | 0 | 0 | 0% | $0.00 |  |",
      "|  | **Total** | 1,434 | 0 | 0 | 0 | 5,978 | 7,412 | 100% | $0.75 |  |",
      "",
      "## Trends · last 2 months",
      "",
      "| Period | Tokens |",
      "| --- | ---: |",
      "| Jan 31 | 6,912 |",
      "| Jan 30 | 500 |",
      "",
      "Most used on: Wednesday",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("omits the Most used on line when trends.peakWeekday is null", () => {
    const out = buildMarkdown(makeTrendsNoPeakData())
    expect(out).toContain("## Trends · last 2 months")
    expect(out).toContain("| Jan 31 | 6,912 |")
    expect(out).toContain("| Jan 30 | 500 |")
    expect(out).not.toContain("Most used on:")
  })

  it("renders cache read/write and reasoning as separate columns", () => {
    const data = makeData()
    data.rows = [
      {
        provider: "P",
        model: "M",
        input: 100,
        cacheRead: 30,
        cacheWrite: 20,
        reasoning: 10,
        output: 50,
        totalTokens: 200,
        sharePct: 100,
        cost: 1,
        costPerMillion: 5000,
      },
    ]
    data.totalInput = 100
    data.totalCacheRead = 30
    data.totalCacheWrite = 20
    data.totalReasoning = 10
    data.totalOutput = 50
    data.totalTokens = 200
    data.totalCost = 1

    const out = buildMarkdown(data)
    expect(out).toContain("| P | M | 100 | 30 | 20 | 10 | 50 | 200 | 100% | $1.00 | $5000.00/1M |")
    expect(out).toContain("|  | **Total** | 100 | 30 | 20 | 10 | 50 | 200 | 100% | $1.00 |  |")
  })
})

// ─── buildCsv ────────────────────────────────────────────────────────────────

describe("buildCsv", () => {
  it("emits header, raw-number data rows, and TOTAL row", () => {
    const out = buildCsv(makeData())
    const expected = [
      "period_start,period_end,provider,model,billed_input,cached_read,cache_write,reasoning,output,total_tokens,share_pct,sort_mode,cost,cost_per_1m,projected_cost,sessions,messages,peak_weekday",
      "2026-01-01,2026-01-31,Anthropic,claude-3-5-sonnet,1234,0,0,0,5678,6912,62.5,tokens,0.50,2.50,,,,",
      "2026-01-01,2026-01-31,OpenAI,gpt-4o,200,0,0,0,300,500,37.5,tokens,0.25,0,,,,",
      "2026-01-01,2026-01-31,OpenAI,gpt-4o-mini,0,0,0,0,0,0,0,tokens,0.00,,,,,",
      "2026-01-01,2026-01-31,,TOTAL,1434,0,0,0,5978,7412,100,tokens,0.75,,,,,",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("emits cost_per_1m as 0 for free, X.XX for positive, empty for null", () => {
    const out = buildCsv(makeData())
    const lines = out.split("\n")
    // Paid model → two-decimal CPM.
    expect(lines[1]).toContain("2.50,")
    expect(lines[1]).not.toContain('"2.50"')
    // Free (zero-cost) model → 0.
    expect(lines[2]).toContain("0.25,0,")
    // Zero-token model → empty cost_per_1m.
    expect(lines[3]).toContain("0.00,,")
    // Totals row → empty cost_per_1m and empty projected_cost.
    expect(lines[4]).toContain("0.75,,")
  })

  it("fills projected_cost on the totals row when a projection is present", () => {
    const out = buildCsv(makeProjectedData())
    const lines = out.split("\n")
    // Data rows keep projected_cost empty.
    expect(lines[1]).toMatch(/,\s*$/)
    // Totals row carries the projected cost (cost_per_1m is empty before it).
    expect(lines[4]).toContain("0.75,,1.25")
    // Without a projection the totals row projected_cost stays empty.
    expect(buildCsv(makeData()).split("\n")[4]).toContain("0.75,,")
  })

  it("RFC 4180 quotes fields containing comma, double-quote, or newline", () => {
    const data = makeData()
    data.rows = [
      {
        provider: "Co, Inc.",
        model: 'he said "hi"\nbye',
        input: 10,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 20,
        totalTokens: 30,
        sharePct: 50,
        cost: 0.1,
        costPerMillion: 1.5,
      },
    ]
    data.totalInput = 10
    data.totalOutput = 20
    data.totalTokens = 30
    data.totalCost = 0.1

    const out = buildCsv(data)
    const expected = [
      "period_start,period_end,provider,model,billed_input,cached_read,cache_write,reasoning,output,total_tokens,share_pct,sort_mode,cost,cost_per_1m,projected_cost,sessions,messages,peak_weekday",
      // The model field contains an actual newline inside the quoted field (valid RFC 4180).
      '2026-01-01,2026-01-31,"Co, Inc.","he said ""hi""\nbye",10,0,0,0,20,30,50,tokens,0.10,1.50,,,,',
      "2026-01-01,2026-01-31,,TOTAL,10,0,0,0,20,30,100,tokens,0.10,,,,,",
    ].join("\n")
    expect(out).toBe(expected)
    // Quoted fields must start and end with a double quote and have doubled inner quotes.
    expect(out).toContain('"Co, Inc."')
    expect(out).toContain('"he said ""hi""')
  })

  it("never quotes raw numeric fields", () => {
    const out = buildCsv(makeData())
    const dataLine = out.split("\n")[1]
    expect(dataLine).toContain("1234")
    expect(dataLine).not.toContain('"1234"')
    expect(dataLine).not.toContain('"0.50"')
    expect(dataLine).not.toContain('"62.5"')
  })

  it("emits cache/reasoning columns for data and totals rows", () => {
    const data = makeData()
    data.rows = [
      {
        provider: "P",
        model: "M",
        input: 100,
        cacheRead: 30,
        cacheWrite: 20,
        reasoning: 10,
        output: 50,
        totalTokens: 200,
        sharePct: 100,
        cost: 1,
        costPerMillion: 5000,
      },
    ]
    data.totalInput = 100
    data.totalCacheRead = 30
    data.totalCacheWrite = 20
    data.totalReasoning = 10
    data.totalOutput = 50
    data.totalTokens = 200
    data.totalCost = 1

    const lines = buildCsv(data).split("\n")
    expect(lines[1]).toBe(
      "2026-01-01,2026-01-31,P,M,100,30,20,10,50,200,100,tokens,1.00,5000.00,,,,"
    )
    expect(lines[2]).toBe(
      "2026-01-01,2026-01-31,,TOTAL,100,30,20,10,50,200,100,tokens,1.00,,,,,"
    )
  })

  it("emits header and TOTAL row when there are no rows", () => {
    const out = buildCsv(makeEmptyData())
    const expected = [
      "period_start,period_end,provider,model,billed_input,cached_read,cache_write,reasoning,output,total_tokens,share_pct,sort_mode,cost,cost_per_1m,projected_cost,sessions,messages,peak_weekday",
      "2026-02-01,2026-02-28,,TOTAL,0,0,0,0,0,0,100,tokens,0.00,,,,,",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("header ends with sessions,messages,peak_weekday; model rows leave them empty", () => {
    const lines = buildCsv(makeStatsData()).split("\n")
    expect(lines[0]).toBe(
      "period_start,period_end,provider,model,billed_input,cached_read,cache_write,reasoning,output,total_tokens,share_pct,sort_mode,cost,cost_per_1m,projected_cost,sessions,messages,peak_weekday"
    )
    expect(lines[0]).toMatch(/peak_weekday$/)
    // Model rows keep sessions, messages, and peak_weekday empty.
    expect(lines[1]).toMatch(/2\.50,,,,$/)
    expect(lines[2]).toMatch(/0,,,,$/)
  })

  it("totals row fills sessions and messages when periodStats is present", () => {
    const out = buildCsv(makeStatsData())
    const totalLine = out.split("\n")[4]
    expect(totalLine).toBe(
      "2026-01-01,2026-01-31,,TOTAL,1434,0,0,0,5978,7412,100,tokens,0.75,,,42,1337,"
    )
    // When null, the totals row keeps sessions/messages/peak_weekday empty.
    const nullTotal = buildCsv(makeData()).split("\n")[4]
    expect(nullTotal).toBe(
      "2026-01-01,2026-01-31,,TOTAL,1434,0,0,0,5978,7412,100,tokens,0.75,,,,,"
    )
  })

  it("leaves peak_weekday empty on model rows and fills it on the totals row when trends is non-null", () => {
    const lines = buildCsv(makeTrendsData()).split("\n")
    // Header ends with the peak_weekday column.
    expect(lines[0]).toMatch(/peak_weekday$/)
    // Model rows leave peak_weekday empty.
    expect(lines[1]).toMatch(/2\.50,,,,$/)
    expect(lines[2]).toMatch(/0,,,,$/)
    // Totals row fills peak_weekday from trends.peakWeekday.
    expect(lines[4]).toBe(
      "2026-01-01,2026-01-31,,TOTAL,1434,0,0,0,5978,7412,100,tokens,0.75,,,,,Wednesday"
    )
    // When trends is null, the totals row leaves peak_weekday empty.
    expect(buildCsv(makeData()).split("\n")[4]).toMatch(/0\.75,,,,,$/)
  })
})

// ─── buildJson ───────────────────────────────────────────────────────────────

describe("buildJson", () => {
  it("produces valid JSON with period, totals, and models incl. costPerMillion", () => {
    const parsed = JSON.parse(buildJson(makeData())) as {
      period: { start: string; end: string; granularity: string }
      sortMode: string
      totals: { billedInput: number; cachedRead: number; cacheWrite: number; reasoning: number; output: number; tokens: number; cost: number }
      projection: unknown
      periodStats: unknown
      trends: unknown
      models: Array<Record<string, unknown>>
    }
    expect(parsed.sortMode).toBe("tokens")
    expect(parsed.period).toEqual({
      start: "2026-01-01",
      end: "2026-01-31",
      granularity: "month",
    })
    expect(parsed.totals).toEqual({
      billedInput: 1434,
      cachedRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      output: 5978,
      tokens: 7412,
      cost: 0.75,
    })
    expect(parsed.projection).toBeNull()
    expect(parsed.periodStats).toBeNull()
    expect(parsed.trends).toBeNull()
    expect(parsed.models).toHaveLength(3)
    expect(parsed.models[0]).toEqual({
      provider: "Anthropic",
      model: "claude-3-5-sonnet",
      billedInput: 1234,
      cachedRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      output: 5678,
      totalTokens: 6912,
      sharePct: 62.5,
      cost: 0.5,
      costPerMillion: 2.5,
    })
    expect(parsed.models[1]).toMatchObject({ costPerMillion: 0 })
    expect(parsed.models[2]).toMatchObject({ costPerMillion: null })
  })

  it("emits cache/reasoning per model and in totals", () => {
    const data = makeData()
    data.rows = [
      {
        provider: "P",
        model: "M",
        input: 100,
        cacheRead: 30,
        cacheWrite: 20,
        reasoning: 10,
        output: 50,
        totalTokens: 200,
        sharePct: 100,
        cost: 1,
        costPerMillion: 5000,
      },
    ]
    data.totalInput = 100
    data.totalCacheRead = 30
    data.totalCacheWrite = 20
    data.totalReasoning = 10
    data.totalOutput = 50
    data.totalTokens = 200
    data.totalCost = 1

    const parsed = JSON.parse(buildJson(data)) as {
      totals: Record<string, number>
      models: Array<Record<string, number>>
    }
    expect(parsed.totals).toEqual({
      billedInput: 100,
      cachedRead: 30,
      cacheWrite: 20,
      reasoning: 10,
      output: 50,
      tokens: 200,
      cost: 1,
    })
    expect(parsed.models[0]).toMatchObject({
      billedInput: 100,
      cachedRead: 30,
      cacheWrite: 20,
      reasoning: 10,
      output: 50,
      totalTokens: 200,
    })
  })

  it("emits costPerMillion as number/0/null and projection as object/null", () => {
    const parsed = buildJson(makeData())
    const parsedJson = JSON.parse(parsed) as {
      projection: unknown
      periodStats: unknown
      trends: unknown
      models: Array<{ costPerMillion: number | null }>
    }
    // Without projection → null.
    expect(parsedJson.projection).toBeNull()
    // Without periodStats → null.
    expect(parsedJson.periodStats).toBeNull()
    // Without trends → null.
    expect(parsedJson.trends).toBeNull()
    // Paid → rounded number.
    expect(parsedJson.models[0].costPerMillion).toBe(2.5)
    // Free → 0.
    expect(parsedJson.models[1].costPerMillion).toBe(0)
    // Zero-token → null.
    expect(parsedJson.models[2].costPerMillion).toBeNull()

    const withProjection = JSON.parse(buildJson(makeProjectedData())) as {
      projection: {
        projectedCost: number
        elapsedDays: number
        totalDays: number
      } | null
      periodStats: unknown
    }
    expect(withProjection.projection).toEqual({
      projectedCost: 1.25,
      elapsedDays: 21,
      totalDays: 31,
    })
    expect(withProjection.periodStats).toBeNull()
  })

  it("returns empty models array but keeps totals when no rows exist", () => {
    const parsed = JSON.parse(buildJson(makeEmptyData())) as {
      sortMode: string
      models: unknown[]
      projection: unknown
      periodStats: unknown
      trends: unknown
      totals: { billedInput: number; cachedRead: number; cacheWrite: number; reasoning: number; output: number; tokens: number; cost: number }
    }
    expect(parsed.sortMode).toBe("tokens")
    expect(parsed.models).toEqual([])
    expect(parsed.projection).toBeNull()
    expect(parsed.periodStats).toBeNull()
    expect(parsed.trends).toBeNull()
    expect(parsed.totals).toEqual({ billedInput: 0, cachedRead: 0, cacheWrite: 0, reasoning: 0, output: 0, tokens: 0, cost: 0 })
  })

  it("emits periodStats as null when absent and object when present", () => {
    expect(
      (JSON.parse(buildJson(makeData())) as { periodStats: unknown }).periodStats
    ).toBeNull()

    const withStats = JSON.parse(buildJson(makeStatsData())) as {
      periodStats: { sessions: number; messages: number }
    }
    expect(withStats.periodStats).toEqual({ sessions: 42, messages: 1337 })
  })

  it("emits trends as null when absent and as object when present", () => {
    const absent = JSON.parse(buildJson(makeData())) as {
      trends: { values: number[]; labels: string[]; peakWeekday: string | null } | null
    }
    expect(absent.trends).toBeNull()

    const present = JSON.parse(buildJson(makeTrendsData())) as {
      trends: { values: number[]; labels: string[]; peakWeekday: string | null } | null
    }
    expect(present.trends).toEqual({
      values: [6912, 500],
      labels: ["Jan 31", "Jan 30"],
      peakWeekday: "Wednesday",
    })

    const noPeak = JSON.parse(buildJson(makeTrendsNoPeakData())) as {
      trends: { values: number[]; labels: string[]; peakWeekday: string | null } | null
    }
    expect(noPeak.trends).toEqual({
      values: [6912, 500],
      labels: ["Jan 31", "Jan 30"],
      peakWeekday: null,
    })
  })
})

// ─── buildText ───────────────────────────────────────────────────────────────

describe("buildText", () => {
  it("renders period line, totals lines, and one line per model", () => {
    const out = buildText(makeData())
    const expected = [
      "Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens",
      "Total: 7,412 tokens · $0.75",
      "↑ Billed input 1,434",
      "◎ Cached read  0",
      "✎ Cache write  0",
      "✦ Reasoning    0",
      "↓ Output       5,978",
      "Anthropic/claude-3-5-sonnet — 6,912 tokens · 62.5% · $0.50 · $2.50/1M",
      "OpenAI/gpt-4o — 500 tokens · 37.5% · $0.25 · free",
      "OpenAI/gpt-4o-mini — 0 tokens · 0% · $0.00",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("renders header + totals only when there are no rows", () => {
    const out = buildText(makeEmptyData())
    const expected = [
      "Usage · 2026-02-01 → 2026-02-28 (month) · sorted by tokens",
      "Total: 0 tokens · $0.00",
      "↑ Billed input 0",
      "◎ Cached read  0",
      "✎ Cache write  0",
      "✦ Reasoning    0",
      "↓ Output       0",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("renders cache/reasoning totals as separate lines", () => {
    const data = makeData()
    data.totalCacheRead = 30
    data.totalCacheWrite = 20
    data.totalReasoning = 10
    data.totalTokens = 7412

    const out = buildText(data)
    expect(out).toContain("↑ Billed input 1,434")
    expect(out).toContain("◎ Cached read  30")
    expect(out).toContain("✎ Cache write  20")
    expect(out).toContain("✦ Reasoning    10")
    expect(out).toContain("↓ Output       5,978")
  })

  it("appends an On pace line only when a projection is present", () => {
    expect(buildText(makeData())).not.toContain("On pace:")
    expect(buildText(makeProjectedData())).toContain(
      "On pace: $1.25 by end of month"
    )
  })

  it("omits sessions/messages suffix when periodStats is null", () => {
    expect(buildText(makeData())).not.toContain("sessions")
    expect(buildText(makeData())).not.toContain("messages")
    expect(buildText(makeData()).split("\n")[0]).toBe(
      "Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens"
    )
  })

  it("appends sessions/messages suffix when periodStats is present", () => {
    const first = buildText(makeStatsData()).split("\n")[0]
    expect(first).toBe(
      "Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens · 42 sessions · 1,337 messages"
    )
  })

  it("omits the Trends section when trends is null", () => {
    const out = buildText(makeData())
    expect(out).not.toContain("Trends ·")
    expect(out).not.toContain("Most used on:")
  })

  it("renders the Trends section with header, rows, and Most used line when present", () => {
    const out = buildText(makeTrendsData())
    const expected = [
      "Usage · 2026-01-01 → 2026-01-31 (month) · sorted by tokens",
      "Total: 7,412 tokens · $0.75",
      "↑ Billed input 1,434",
      "◎ Cached read  0",
      "✎ Cache write  0",
      "✦ Reasoning    0",
      "↓ Output       5,978",
      "Anthropic/claude-3-5-sonnet — 6,912 tokens · 62.5% · $0.50 · $2.50/1M",
      "OpenAI/gpt-4o — 500 tokens · 37.5% · $0.25 · free",
      "OpenAI/gpt-4o-mini — 0 tokens · 0% · $0.00",
      "",
      "Trends · last 2 months",
      "Jan 31  6,912",
      "Jan 30  500",
      "",
      "Most used on: Wednesday",
    ].join("\n")
    expect(out).toBe(expected)
  })

  it("omits the Most used on line when trends.peakWeekday is null", () => {
    const out = buildText(makeTrendsNoPeakData())
    expect(out).toContain("Trends · last 2 months")
    expect(out).toContain("Jan 31  6,912")
    expect(out).toContain("Jan 30  500")
    expect(out).not.toContain("Most used on:")
  })
})

// ─── sortMode "cost" vs "tokens" vs "price" ─────────────────────────────────

describe("sortMode reflection", () => {
  function makeSortedData(mode: "tokens" | "cost" | "price"): ExportData {
    const data = makeData()
    data.sortMode = mode
    return data
  }

  it("CSV sort_mode column reflects the mode", () => {
    for (const mode of ["tokens", "cost", "price"] as const) {
      const lines = buildCsv(makeSortedData(mode)).split("\n")
      expect(lines).toContain(
        `2026-01-01,2026-01-31,Anthropic,claude-3-5-sonnet,1234,0,0,0,5678,6912,62.5,${mode},0.50,2.50,,,,`
      )
      expect(lines).toContain(
        `2026-01-01,2026-01-31,,TOTAL,1434,0,0,0,5978,7412,100,${mode},0.75,,,,,`
      )
    }
  })

  it("JSON sortMode field reflects the mode", () => {
    for (const mode of ["tokens", "cost", "price"] as const) {
      expect(JSON.parse(buildJson(makeSortedData(mode)))).toMatchObject({
        sortMode: mode,
      })
    }
  })

  it("Markdown and Text sorted-by lines reflect the mode", () => {
    for (const mode of ["tokens", "cost", "price"] as const) {
      expect(buildMarkdown(makeSortedData(mode))).toContain(
        `sorted by ${mode}`
      )
      expect(buildText(makeSortedData(mode))).toContain(`sorted by ${mode}`)
    }
  })
})

// ─── Rounding ────────────────────────────────────────────────────────────────

describe("rounding to two decimals", () => {
  function makeRoundingData(): ExportData {
    const data = makeEmptyData()
    data.rows = [
      {
        provider: "Anthropic",
        model: "claude-round",
        input: 1,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        output: 1,
        totalTokens: 100,
        sharePct: 62.525,
        cost: 0.0102,
        costPerMillion: 5.345,
      },
    ]
    data.totalInput = 1
    data.totalOutput = 1
    data.totalTokens = 100
    data.totalCost = 0.0102
    return data
  }

  it("buildMarkdown rounds cost and sharePct to two decimals", () => {
    const out = buildMarkdown(makeRoundingData())
    expect(out).toContain("| 62.53% |")
    expect(out).toContain("| $0.01 |")
    expect(out).toContain("| $5.35/1M |")
  })

  it("buildCsv rounds cost, sharePct, and cost_per_1m to two decimals", () => {
    const out = buildCsv(makeRoundingData())
    expect(out).toContain(",100,62.53,tokens,0.01,5.35,")
  })

  it("buildJson rounds cost, sharePct, and costPerMillion to two decimals", () => {
    const parsed = JSON.parse(buildJson(makeRoundingData())) as {
      models: Array<{ cost: number; sharePct: number; costPerMillion: number }>
      totals: { cost: number }
    }
    expect(parsed.models[0]).toMatchObject({
      cost: 0.01,
      sharePct: 62.53,
      costPerMillion: 5.35,
    })
    expect(parsed.totals.cost).toBe(0.01)
  })

  it("buildText rounds cost and sharePct to two decimals", () => {
    const out = buildText(makeRoundingData())
    expect(out).toContain("· 62.53% · $0.01 · $5.35/1M")
  })
})

// ─── buildExport dispatcher ──────────────────────────────────────────────────

describe("buildExport dispatcher", () => {
  const data = makeData()

  it("dispatches markdown to buildMarkdown", () => {
    expect(buildExport("markdown", data)).toBe(buildMarkdown(data))
  })

  it("dispatches csv to buildCsv", () => {
    expect(buildExport("csv", data)).toBe(buildCsv(data))
  })

  it("dispatches json to buildJson", () => {
    expect(buildExport("json", data)).toBe(buildJson(data))
  })

  it("dispatches text to buildText", () => {
    expect(buildExport("text", data)).toBe(buildText(data))
  })

  it("throws for an unsupported format", () => {
    expect(() => buildExport("xml" as never, data)).toThrow()
  })
})

// ─── EXPORT_FORMATS ──────────────────────────────────────────────────────────

describe("EXPORT_FORMATS", () => {
  it("contains 4 entries", () => {
    expect(EXPORT_FORMATS).toHaveLength(4)
  })

  it("has the expected ids in order", () => {
    expect(EXPORT_FORMATS.map((f) => f.id)).toEqual([
      "markdown",
      "csv",
      "json",
      "text",
    ])
  })

  it("has the expected labels in order", () => {
    expect(EXPORT_FORMATS.map((f) => f.label)).toEqual([
      "Markdown",
      "CSV",
      "JSON",
      "Plain text",
    ])
  })
})

// ─── buildExportData ─────────────────────────────────────────────────────────

const PERIOD: ExportPeriod = {
  start: "2026-08-01",
  end: "2026-08-16",
  granularity: "month",
}

const TOKENS: ModelSortKey = "tokens"
const COST: ModelSortKey = "cost"
const PRICE: ModelSortKey = "price"

function makeModel(partial: Partial<ModelUsage>): ModelUsage {
  return {
    providerID: "provider",
    modelID: "model",
    totalCost: 0,
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalReasoning: 0,
    ...partial,
  }
}

function makeUsage(
  models: ModelUsage[],
  totalInput: number,
  totalOutput: number,
  totalCost: number,
  totalCacheRead = 0,
  totalCacheWrite = 0,
  totalReasoning = 0,
): UsageData {
  return { models, totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalReasoning, totalCost }
}

describe("buildExportData", () => {
  it("exports v2 model and period totals on the sidebar's basis", () => {
    const models = [makeModel({
      totalInput: 100, totalOutput: 50, totalCacheRead: 300, totalCacheWrite: 20, totalReasoning: 10, totalCost: 0,
    })]
    const usage = makeUsage(models, 100, 50, 0, 300, 20, 10)
    const result = buildExportData({
      usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null,
      v2TokenBasis: true,
    })

    expect(result.totalTokens).toBe(180)
    expect(result.rows[0]).toMatchObject({ totalTokens: 180, cacheRead: 300, sharePct: 100 })
    expect(buildText(result)).toContain("reported $0")
    expect(buildMarkdown(result)).toContain("reported $0")
  })

  it("maps provider/model/input/output/totalTokens/cost for each model", () => {
    const models: ModelUsage[] = [
      makeModel({
        providerID: "anthropic",
        modelID: "claude-3-5-sonnet",
        totalInput: 1200,
        totalOutput: 300,
        totalCost: 1.25,
      }),
      makeModel({
        providerID: "openai",
        modelID: "gpt-4o",
        totalInput: 500,
        totalOutput: 100,
        totalCost: 0.4,
      }),
    ]
    const usage = makeUsage(models, 1700, 400, 1.65)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(2)
    expect(result.sortMode).toBe("tokens")
    expect(result.rows[0]).toEqual({
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      input: 1200,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      output: 300,
      totalTokens: 1500,
      sharePct: expect.any(Number),
      cost: 1.25,
      costPerMillion: expect.any(Number),
    })
    expect(result.rows[1]).toEqual({
      provider: "openai",
      model: "gpt-4o",
      input: 500,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      output: 100,
      totalTokens: 600,
      sharePct: expect.any(Number),
      cost: 0.4,
      costPerMillion: expect.any(Number),
    })
  })

  it("maps cache/reasoning and includes cache in totalTokens and the grand total", () => {
    const models: ModelUsage[] = [
      makeModel({
        providerID: "anthropic",
        modelID: "claude",
        totalInput: 100,
        totalOutput: 50,
        totalCacheRead: 30,
        totalCacheWrite: 20,
        totalReasoning: 10,
        totalCost: 1,
      }),
    ]
    const usage = makeUsage(models, 100, 50, 1, 30, 20, 10)

    const result = buildExportData({
      usage,
      sortedModels: models,
      period: PERIOD,
      sortKey: TOKENS,
      projection: null,
      periodStats: null,
      trends: null,
    })

    expect(result.rows[0]).toMatchObject({
      input: 100,
      cacheRead: 30,
      cacheWrite: 20,
      reasoning: 10,
      output: 50,
      totalTokens: 200,
      sharePct: 100,
    })
    expect(result.totalCacheRead).toBe(30)
    expect(result.totalCacheWrite).toBe(20)
    expect(result.totalReasoning).toBe(10)
    expect(result.totalTokens).toBe(200)
    // costPerMillion uses the cache-inclusive raw total: 1 / 200 * 1e6.
    expect(result.rows[0].costPerMillion).toBe(5000)
  })

  it("computes sharePct as the model's token share of the grand total (tokens sort)", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 1500, totalOutput: 500 }), // 2000 tokens
      makeModel({ totalInput: 800, totalOutput: 200 }), // 1000 tokens
    ]
    const usage = makeUsage(models, 2300, 700, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.rows[0].totalTokens).toBe(2000)
    expect(result.rows[1].totalTokens).toBe(1000)
    expect(result.rows[0].sharePct).toBeCloseTo(66.67, 2)
    expect(result.rows[1].sharePct).toBeCloseTo(33.33, 2)
  })

  it("computes sharePct as the model's cost share of total cost (cost sort)", () => {
    const models: ModelUsage[] = [
      makeModel({
        providerID: "anthropic",
        modelID: "claude-3-5-sonnet",
        totalInput: 1000,
        totalOutput: 500,
        totalCost: 3.0,
      }),
      makeModel({
        providerID: "openai",
        modelID: "gpt-4o",
        totalInput: 500,
        totalOutput: 100,
        totalCost: 1.0,
      }),
    ]
    const usage = makeUsage(models, 1500, 600, 4.0) // totalCost = 4.0

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: COST, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(2)
    expect(result.sortMode).toBe("cost")
    expect(result.rows[0].sharePct).toBeCloseTo((3.0 / 4.0) * 100, 2) // 75
    expect(result.rows[1].sharePct).toBeCloseTo((1.0 / 4.0) * 100, 2) // 25
  })

  it("computes sharePct as the model's cost share of total cost (price sort)", () => {
    const models: ModelUsage[] = [
      makeModel({
        providerID: "anthropic",
        modelID: "claude-3-5-sonnet",
        totalInput: 1000,
        totalOutput: 500,
        totalCost: 3.0,
      }),
      makeModel({
        providerID: "openai",
        modelID: "gpt-4o",
        totalInput: 500,
        totalOutput: 100,
        totalCost: 1.0,
      }),
    ]
    const usage = makeUsage(models, 1500, 600, 4.0) // totalCost = 4.0

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: PRICE, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(2)
    expect(result.sortMode).toBe("price")
    expect(result.rows[0].sharePct).toBeCloseTo((3.0 / 4.0) * 100, 2)
    expect(result.rows[1].sharePct).toBeCloseTo((1.0 / 4.0) * 100, 2)
  })

  it("sets sortMode to the sort key for tokens, cost, and price sorting", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 1000, totalOutput: 500, totalCost: 3.0 }),
    ]
    const usage = makeUsage(models, 1000, 500, 3.0)

    expect(buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null }).sortMode).toBe("tokens")
    expect(buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: COST, projection: null, periodStats: null, trends: null }).sortMode).toBe("cost")
    expect(buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: PRICE, projection: null, periodStats: null, trends: null }).sortMode).toBe("price")
  })

  it("returns sharePct 0 (no NaN) for every row when total cost is zero in cost mode", () => {
    // Why this fixture looks contradictory: the model rows carry nonzero
    // totalCost (2.0 and 1.0) while usage.totalCost is 0. This is a deliberate,
    // valid defensive edge case. usage.totalCost is the ground-truth denominator
    // in cost mode, and this guards against a future refactor where the usage
    // totals and the model rows diverge (stale/partial data). In that situation
    // the function must not divide by zero or produce NaN — every row must still
    // yield sharePct 0.
    const models: ModelUsage[] = [
      makeModel({
        providerID: "anthropic",
        modelID: "claude-3-5-sonnet",
        totalInput: 1000,
        totalOutput: 500,
        totalCost: 2.0,
      }),
      makeModel({
        providerID: "openai",
        modelID: "gpt-4o",
        totalInput: 500,
        totalOutput: 100,
        totalCost: 1.0,
      }),
    ]
    const usage = makeUsage(models, 1500, 600, 0) // totalCost = 0

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: COST, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(2)
    for (const row of result.rows) {
      expect(row.sharePct).toBe(0)
      expect(Number.isNaN(row.sharePct)).toBe(false)
    }
  })

  it("includes totals fields matching the input usage", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 2000, totalOutput: 500, totalCost: 2.0 }),
    ]
    const usage = makeUsage(models, 2000, 500, 2.0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.sortMode).toBe("tokens")
    expect(result.totalInput).toBe(2000)
    expect(result.totalOutput).toBe(500)
    expect(result.totalTokens).toBe(2500)
    expect(result.totalCost).toBe(2.0)
  })

  it("returns an empty rows list for empty models but still populates totals", () => {
    const usage = makeUsage([], 0, 0, 0)

    const result = buildExportData({ usage, sortedModels: [], period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.sortMode).toBe("tokens")
    expect(result.rows).toEqual([])
    expect(result.totalInput).toBe(0)
    expect(result.totalOutput).toBe(0)
    expect(result.totalTokens).toBe(0)
    expect(result.totalCost).toBe(0)
  })

  it("returns sharePct 0 for every row when the grand total is zero", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 0, totalOutput: 0 }),
      makeModel({ totalInput: 0, totalOutput: 0 }),
    ]
    const usage = makeUsage(models, 0, 0, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(2)
    for (const row of result.rows) {
      expect(row.sharePct).toBe(0)
      expect(Number.isNaN(row.sharePct)).toBe(false)
    }
  })

  it("computes sharePct against the usage grand total, not the sum of model tokens", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 1500, totalOutput: 500 }), // 2000 tokens
      makeModel({ totalInput: 800, totalOutput: 200 }), // 1000 tokens
    ]
    // usage totals exceed the sum of the model rows (e.g. truncated/partial rows)
    const usage = makeUsage(models, 6000, 2000, 0) // grand total = 8000

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    const modelTokenSum = 2000 + 1000 // 3000, != grand total 8000
    expect(modelTokenSum).not.toBe(usage.totalInput + usage.totalOutput)
    expect(result.rows[0].sharePct).toBeCloseTo((2000 / 8000) * 100, 2)
    expect(result.rows[1].sharePct).toBeCloseTo((1000 / 8000) * 100, 2)
    // sums to < 100% because rows are partial relative to the grand total
    expect(result.rows[0].sharePct + result.rows[1].sharePct).toBeCloseTo(37.5, 2)
  })

  it("passes the period object through unchanged", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.period).toBe(PERIOD)
    expect(result.period).toEqual(PERIOD)
  })

  it("computes costPerMillion per row for paid, free, and zero-token models", () => {
    const models: ModelUsage[] = [
      // paid: 3 / (600 + 400) * 1_000_000 = 3000
      makeModel({
        providerID: "anthropic",
        modelID: "claude-3-5-sonnet",
        totalInput: 600,
        totalOutput: 400,
        totalCost: 3,
      }),
      // free: cost 0 with tokens > 0 → 0
      makeModel({
        providerID: "openai",
        modelID: "gpt-4o-mini",
        totalInput: 1000,
        totalOutput: 500,
        totalCost: 0,
      }),
      // zero-token: no tokens at all → null
      makeModel({
        providerID: "meta",
        modelID: "llama-3",
        totalInput: 0,
        totalOutput: 0,
        totalCost: 0,
      }),
    ]
    const usage = makeUsage(models, 1600, 900, 3)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.rows).toHaveLength(3)
    expect(result.rows[0].costPerMillion).toBe(3000)
    expect(result.rows[1].costPerMillion).toBe(0)
    expect(result.rows[2].costPerMillion).toBeNull()
  })

  it("passes a non-null projection through unchanged", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)
    const projection = {
      projectedCost: 12.5,
      elapsedDays: 5,
      totalDays: 16,
    }

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection, periodStats: null, trends: null })

    expect(result.projection).toEqual(projection)
  })

  it("sets projection to null when null is passed", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.projection).toBeNull()
  })

  it("passes a non-null periodStats object through unchanged", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)
    const periodStats = {
      sessions: 42,
      messages: 1337,
    }

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats, trends: null })

    expect(result.periodStats).toEqual(periodStats)
  })

  it("sets periodStats to null when null is passed", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.periodStats).toBeNull()
  })

  it("passes a non-null trends object through unchanged", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)
    const trends = {
      values: [10, 20, 30, 40],
      labels: ["2026-08-13", "2026-08-14", "2026-08-15", "2026-08-16"],
      peakWeekday: "Wednesday",
    }

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends })

    expect(result.trends).toEqual(trends)
  })

  it("sets trends to null when null is passed", () => {
    const models: ModelUsage[] = [
      makeModel({ totalInput: 100, totalOutput: 50 }),
    ]
    const usage = makeUsage(models, 100, 50, 0)

    const result = buildExportData({ usage, sortedModels: models, period: PERIOD, sortKey: TOKENS, projection: null, periodStats: null, trends: null })

    expect(result.trends).toBeNull()
  })
})
