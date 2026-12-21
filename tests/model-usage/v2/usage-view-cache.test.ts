import { expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LedgerPeriodRequest } from "@model-usage/v2/ledger-history"
import { createUsageViewCache, readCachedUsageView, usageViewKey, type CachedUsageView } from "@model-usage/v2/usage-view-cache"

const DAY = 86_400_000
const START = Date.UTC(2026, 11, 1)

function request(offset = 0): LedgerPeriodRequest {
  const startMs = START + offset * DAY
  return { startMs, endMs: startMs + DAY, previousStartMs: startMs - DAY, referenceNow: startMs,
    granularity: "day", sessionSort: "tokens", trendsMode: "follow" }
}

const view: CachedUsageView = {
  kind: "ready", usage: { models: [], totalInput: 0, totalOutput: 0, totalCacheRead: 0, totalCacheWrite: 0, totalReasoning: 0, totalCost: 0 },
  stats: { messages: 0, sessions: 0 }, previousTokens: null, earliestTs: null, sessions: [],
  trends: { values: [], labels: [], peakWeekday: null },
}

function withCache(run: (db: Database, path: string, cache: ReturnType<typeof createUsageViewCache>) => void) {
  const dir = mkdtempSync(join(tmpdir(), "mu-history-cache-"))
  const path = join(dir, "usage.db")
  const db = new Database(path)
  try { run(db, path, createUsageViewCache(db)) }
  finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
}

it("keeps only the 48 newest complete history views", () => withCache((db, path, cache) => {
  let time = START
  const now = spyOn(Date, "now").mockImplementation(() => ++time)
  try {
    cache.save(request(100), { ...view, refreshing: true })
    expect(cache.has(request(100))).toBe(false)
    for (let day = 0; day < 49; day++) cache.save(request(day), view)
    expect(db.query("SELECT COUNT(*) AS count FROM usage_view").get()).toEqual({ count: 48 })
    expect(readCachedUsageView(path, request(0))).toBeNull()
    expect(readCachedUsageView(path, request(1))).toEqual(view)
    expect(readCachedUsageView(path, request(48))).toEqual(view)
  } finally { now.mockRestore() }
}))

it("rejects oversized UTF-8 views on both write and read", () => withCache((db, path, cache) => {
  const period = request()
  const wide = { ...view, trends: { ...view.trends, labels: ["€".repeat(65_000)] } }
  cache.save(period, wide)
  expect(cache.has(period)).toBe(false)
  db.query("INSERT INTO usage_view VALUES (?, ?, ?)").run(usageViewKey(period), JSON.stringify(wide), START)
  expect(readCachedUsageView(path, period)).toBeNull()
}))
