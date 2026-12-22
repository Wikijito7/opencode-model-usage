import { Database } from "bun:sqlite"
import type { LedgerHistoryResult, LedgerPeriodRequest } from "./ledger-history"
import { getCachedEarliestTs, getMonthCache } from "../cache"
import { computeTrendSeries, v2PeriodTokenTotal } from "../usage-domain"

export type CachedUsageView = Extract<LedgerHistoryResult, { kind: "ready" }>
const MAX_VIEWS = 48
const MAX_BYTES = 192_000

export function usageViewKey(request: LedgerPeriodRequest): string {
  return JSON.stringify([request.granularity, request.startMs, request.endMs, request.trendsMode, request.sessionSort ?? null])
}

/** Read a bounded presentation snapshot, never the host DB or any raw messages. */
export function readCachedUsageView(path: string, request: LedgerPeriodRequest): CachedUsageView | null {
  let db: Database | undefined
  try {
    db = new Database(path, { readonly: true })
    db.exec("PRAGMA busy_timeout = 0")
    const row = db.query<{ payload: string }, [string, number]>(
      "SELECT payload FROM usage_view WHERE key = ? AND length(CAST(payload AS BLOB)) <= ?",
    ).get(usageViewKey(request), MAX_BYTES)
    if (!row) return null
    const data = JSON.parse(row.payload) as CachedUsageView
    return data?.kind === "ready" && Array.isArray(data.usage?.models) ? data : null
  } catch {
    return null
  } finally { db?.close() }
}

/** Use the previous install's precomputed periods on the first ledger-view rollout. */
export function readLegacyUsageView(request: LedgerPeriodRequest): CachedUsageView | null {
  function readPeriod(start: number, end: number) {
    const date = new Date(start)
    const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
    if (end > Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)) return null
    const month = getMonthCache(monthStart)
    if (request.granularity === "month") return month
    return (request.granularity === "week" ? month?.weeks : month?.days)
      ?.find((period) => period.startMs === start && period.endMs === end)
  }

  const period = readPeriod(request.startMs, request.endMs)
  if (!period || period.sessionCount == null || period.messageCount == null) return null
  const previous = readPeriod(request.previousStartMs, request.startMs)
  return {
    kind: "ready", refreshing: true, earliestTs: getCachedEarliestTs(),
    usage: {
      models: period.models ?? [], totalInput: period.inputTokens, totalOutput: period.outputTokens,
      totalCacheRead: period.cacheReadTokens ?? 0, totalCacheWrite: period.cacheWriteTokens ?? 0,
      totalReasoning: period.reasoningTokens ?? 0, totalCost: period.totalCost,
    },
    stats: { sessions: period.sessionCount, messages: period.messageCount },
    previousTokens: previous ? v2PeriodTokenTotal(previous) : null,
    trends: computeTrendSeries(request.granularity, request.referenceNow, getMonthCache, () => [], {
      mode: request.trendsMode, periodStartMs: request.startMs, periodEndMs: request.endMs, v2TokenBasis: true,
    }),
    sessions: [],
  }
}

/** Only the worker saves complete presentation snapshots. The ledger remains authoritative. */
export function createUsageViewCache(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS usage_view (key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated INTEGER NOT NULL)")
  const put = db.query(`INSERT INTO usage_view VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET payload=excluded.payload, updated=excluded.updated
    WHERE usage_view.payload <> excluded.payload`)
  const prune = db.query("DELETE FROM usage_view WHERE key IN (SELECT key FROM usage_view ORDER BY updated DESC LIMIT -1 OFFSET ?)")
  const exists = db.query<{ hit: number }, [string]>("SELECT 1 AS hit FROM usage_view WHERE key = ?")
  return {
    has: (request: LedgerPeriodRequest) => exists.get(usageViewKey(request)) !== null,
    save(request: LedgerPeriodRequest, result: LedgerHistoryResult) {
      if (result.kind !== "ready" || result.refreshing) return
      const payload = JSON.stringify(result)
      if (Buffer.byteLength(payload) > MAX_BYTES) return
      try {
        if (put.run(usageViewKey(request), payload, Date.now()).changes) prune.run(MAX_VIEWS)
      } catch { /* A view cache write cannot turn a successful ledger read into an error. */ }
    },
  }
}
