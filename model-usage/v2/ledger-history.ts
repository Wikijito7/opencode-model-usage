import type { Database } from "bun:sqlite"
import { MAX_MODELS, type DailyTotal, type PeriodStats, type TopSession } from "../db"
import { summarizeV2Usage, v2ModelTokenTotal } from "../helpers/usage-accounting"
import type { ModelUsage, UsageData } from "../types"
import { computeTrendSeries, type Granularity, type TrendsMode, type TrendSeries } from "../usage-domain"
import type { HostUsageSession } from "./host-usage"

export interface LedgerPeriodRequest {
  startMs: number
  endMs: number
  previousStartMs: number
  granularity: Granularity
  referenceNow: number
  trendsMode: TrendsMode
  sessionSort?: "tokens" | "cost"
}

export type LedgerHistoryResult = { kind: "indexing" } | {
  kind: "ready"
  refreshing?: true
  usage: UsageData
  stats: PeriodStats
  previousTokens: number | null
  earliestTs: number | null
  trends: TrendSeries
  sessions: TopSession[]
}

const SUM = `SUM(input) AS input, SUM(output) AS output, SUM(reasoning) AS reasoning,
             SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite, SUM(cost) AS cost`
const RANGE = "FROM usage_message WHERE created >= ? AND created < ?"

type Counts = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number }
type Group = Counts & { messages: number; owner: string; provider: string | null; model: string | null }

/** Use one SQLite read snapshot for the headline, rows, counts and comparisons. */
export function readLedgerHistory(db: Database, owners: readonly HostUsageSession[], request: LedgerPeriodRequest): LedgerHistoryResult {
  const { startMs, endMs, previousStartMs, referenceNow, granularity, trendsMode, sessionSort } = request
  if (![startMs, endMs, previousStartMs, referenceNow].every(Number.isFinite) || !(previousStartMs < startMs && startMs < endMs)) {
    throw new Error("Invalid usage window")
  }
  const metadata = new Map(owners.map((session) => [session.id, session]))
  const roots = new Map<string, string>()
  function rootOf(id: string): string {
    const seen = new Set([id])
    let node = id
    while (true) {
      const cached = roots.get(node)
      const parent = metadata.get(node)?.parent
      if (cached) { node = cached; break }
      if (!parent || !metadata.has(parent) || seen.has(parent)) break
      seen.add(parent)
      node = parent
    }
    for (const visited of seen) roots.set(visited, node)
    return node
  }

  return db.transaction((): LedgerHistoryResult => {
    const usage: UsageData = { models: [], totalInput: 0, totalOutput: 0, totalReasoning: 0, totalCacheRead: 0, totalCacheWrite: 0, totalCost: 0 }
    const counts: PeriodStats = { sessions: 0, messages: 0 }
    const models = new Map<string, ModelUsage>()
    const sessions = new Map<string, TopSession>()
    const children = new Map<string, number>()
    for (const session of owners) if (session.parent) children.set(session.parent, (children.get(session.parent) ?? 0) + 1)

    const groups = db.query<Group, [number, number]>(`SELECT session_id AS owner, provider, model, COUNT(*) AS messages, ${SUM}
      ${RANGE} GROUP BY session_id, provider, model`).iterate(startMs, endMs)
    for (const row of groups) {
      usage.totalInput += row.input
      usage.totalOutput += row.output
      usage.totalReasoning += row.reasoning
      usage.totalCacheRead += row.cacheRead
      usage.totalCacheWrite += row.cacheWrite
      usage.totalCost += row.cost
      counts.messages += row.messages

      // Include unattributed usage in a visible presentation row so its
      // recorded tokens/cost remain reconcilable with the period headline.
      const key = JSON.stringify([row.provider, row.model])
      let model = models.get(key)
      if (!model) {
        model = { providerID: row.provider ?? "unknown", modelID: row.model ?? "unknown", totalInput: 0,
          totalOutput: 0, totalReasoning: 0, totalCacheRead: 0, totalCacheWrite: 0, totalCost: 0 }
        models.set(key, model)
      }
      model.totalInput += row.input
      model.totalOutput += row.output
      model.totalReasoning += row.reasoning
      model.totalCacheRead += row.cacheRead
      model.totalCacheWrite += row.cacheWrite
      model.totalCost += row.cost

      const id = rootOf(row.owner)
      let session = sessions.get(id)
      if (!session) {
        const info = metadata.get(id)
        session = { id, title: info?.title ?? null, timeCreated: info?.created ?? startMs, cost: 0, tokens: 0,
          tokensInput: 0, tokensOutput: 0, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0,
          subagentCount: children.get(id) ?? 0 }
        sessions.set(id, session)
      }
      session.cost += row.cost
      session.tokens += summarizeV2Usage(row).total
      session.tokensInput += row.input
      session.tokensOutput += row.output
      session.tokensReasoning += row.reasoning
      session.tokensCacheRead += row.cacheRead
      session.tokensCacheWrite += row.cacheWrite
    }
    // Let the TUI sort the complete model set *before* applying its display cap.
    usage.models = [...models.values()].sort((a, b) => v2ModelTokenTotal(b) - v2ModelTokenTotal(a))
    counts.sessions = sessions.size
    const prior = db.query<Counts & { messages: number }, [number, number]>(`SELECT COUNT(*) AS messages, ${SUM} ${RANGE}`)
      .get(previousStartMs, startMs)
    const earliest = db.query<{ earliest: number | null }, []>("SELECT MIN(created) AS earliest FROM usage_message").get()?.earliest ?? null
    const daily = db.query<DailyTotal, [number, number]>(`SELECT (created / 86400000) * 86400000 AS day_start,
      SUM(input) AS input_tokens, SUM(output) AS output_tokens, SUM(cacheRead) AS cache_read_tokens,
      SUM(cacheWrite) AS cache_write_tokens, SUM(reasoning) AS reasoning_tokens, SUM(cost) AS cost
      ${RANGE} GROUP BY day_start`)
    const trends = computeTrendSeries(granularity, referenceNow, () => undefined, (start, end) => daily.all(start, end), {
      mode: trendsMode, periodStartMs: startMs, periodEndMs: endMs, v2TokenBasis: true,
    })
    return {
      kind: "ready", usage, stats: counts, earliestTs: earliest, trends,
      previousTokens: prior?.messages ? summarizeV2Usage(prior).total : null,
      sessions: sessionSort ? [...sessions.values()].sort((a, b) => b[sessionSort] - a[sessionSort] || a.id.localeCompare(b.id)).slice(0, MAX_MODELS) : [],
    }
  }).deferred()
}
