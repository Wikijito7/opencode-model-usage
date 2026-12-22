/**
 * Model stats helper module.
 * Utilities to aggregate model usage records.
 */

import { log } from "./debug"
import type { ModelUsage } from "../types"

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ModelUsageRecord {
  providerID: string
  modelID: string
  inputTokens: number
  outputTokens: number
  cacheRead: number
  cacheWrite: number
  /** Provider-reported reasoning tokens (a subset of output on most providers). */
  reasoningTokens?: number
  cost: number
  visibleOutputTokens: number
  lastCallRawPromptTokens?: number
  peakInputTokens: number
}

export interface ModelStat {
  providerID: string
  modelID: string
  msgCount: number
  inputTokens: number
  outputTokens: number
  cacheRead: number
  cacheWrite: number
  /** Provider-reported reasoning tokens (a subset of output on most providers). */
  reasoningTokens?: number
  cost: number
  visibleOutputTokens: number
  lastCallRawPromptTokens?: number
  peakInputTokens: number
}

// ─── Aggregation ─────────────────────────────────────────────────────────────

/**
 * Groups records by `${providerID}/${modelID}` and sums each numeric field per group.
 * msgCount is the number of records in that group.
 * Returns an unsorted array (one entry per distinct provider/model pair).
 */
export function aggregateModelStats(records: readonly ModelUsageRecord[]): ModelStat[] {
  log(`aggregateModelStats: starting aggregation for ${records.length} records`)
  const groups = new Map<string, ModelStat>()

  for (const r of records) {
    const key = `${r.providerID}/${r.modelID}`
    const existing = groups.get(key)

    if (existing) {
      const oldLastCallPrompt = existing.lastCallRawPromptTokens
      existing.msgCount += 1
      existing.inputTokens += r.inputTokens
      existing.outputTokens += r.outputTokens
      existing.cacheRead += r.cacheRead
      existing.cacheWrite += r.cacheWrite
      existing.reasoningTokens = (existing.reasoningTokens ?? 0) + (r.reasoningTokens ?? 0)
      existing.cost += r.cost
      existing.visibleOutputTokens += r.visibleOutputTokens
      existing.peakInputTokens = Math.max(existing.peakInputTokens, r.peakInputTokens)
      // Defense-in-depth: A degenerate/aborted trailing call (with zero real telemetry) must not erase
      // a real prior "last known good" prompt token value for this model. We only overwrite
      // with a newer value if that value is legitimately greater than 0.
      if (r.lastCallRawPromptTokens !== undefined && r.lastCallRawPromptTokens > 0) {
        existing.lastCallRawPromptTokens = r.lastCallRawPromptTokens
        log(`aggregateModelStats: updated ${key} - msgCount: ${existing.msgCount}, input: ${existing.inputTokens}, output: ${existing.outputTokens}, cacheRead: ${existing.cacheRead}, cacheWrite: ${existing.cacheWrite}, visibleOutput: ${existing.visibleOutputTokens}, cost: ${existing.cost}, lastCallRawPrompt updated from ${oldLastCallPrompt} to ${r.lastCallRawPromptTokens}`)
      } else {
        log(`aggregateModelStats: updated ${key} - msgCount: ${existing.msgCount}, input: ${existing.inputTokens}, output: ${existing.outputTokens}, cacheRead: ${existing.cacheRead}, cacheWrite: ${existing.cacheWrite}, visibleOutput: ${existing.visibleOutputTokens}, cost: ${existing.cost}, lastCallRawPrompt retained at ${existing.lastCallRawPromptTokens} (new was ${r.lastCallRawPromptTokens})`)
      }
    } else {
      groups.set(key, {
        providerID: r.providerID,
        modelID: r.modelID,
        msgCount: 1,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cacheRead: r.cacheRead,
        cacheWrite: r.cacheWrite,
        reasoningTokens: r.reasoningTokens ?? 0,
        cost: r.cost,
        visibleOutputTokens: r.visibleOutputTokens,
        lastCallRawPromptTokens: r.lastCallRawPromptTokens,
        peakInputTokens: r.peakInputTokens,
      })
      log(`aggregateModelStats: created new group ${key} - input: ${r.inputTokens}, output: ${r.outputTokens}, cacheRead: ${r.cacheRead}, cacheWrite: ${r.cacheWrite}, visibleOutput: ${r.visibleOutputTokens}, cost: ${r.cost}, lastCallRawPrompt: ${r.lastCallRawPromptTokens}`)
    }
  }

  const result = Array.from(groups.values())
  log(`aggregateModelStats: completed aggregation into ${result.length} unique model groups`)
  return result
}

// ─── Sorting ─────────────────────────────────────────────────────────────────

export type ModelSortKey = "tokens" | "cost" | "price"

/**
 * Legacy model ordering and v1 export basis: input + output + both cache types.
 * v2 display callers use the accounting helper instead.
 */
export function modelTokenTotal(m: Pick<ModelUsage, "totalInput" | "totalOutput" | "totalCacheRead" | "totalCacheWrite">): number {
  return (m.totalInput ?? 0) + (m.totalOutput ?? 0) + (m.totalCacheRead ?? 0) + (m.totalCacheWrite ?? 0)
}

/**
 * Cost per million tokens for a model (lower = cheaper).
 * Uses the raw token total (cache included) so cache-priced models are not
 * inflated. null when the model has zero tokens.
 */
export function costPerMillion(m: ModelUsage, countTokens: (m: ModelUsage) => number = modelTokenTotal): number | null {
  const total = countTokens(m)
  if (total === 0) return null
  return (m.totalCost / total) * 1_000_000
}

/**
 * Returns a NEW (non-mutating) array of models sorted.
 * - "tokens": by raw token total (input + output + cache read/write) descending.
 * - "cost":   by totalCost descending.
 * - "price":  by costPerMillion ascending (cheapest first); nulls (zero-token
 *   models) sort last.
 * Ties are broken deterministically by `providerID + "/" + modelID` ascending.
 *
 * Structured as a switch so a future "efficiency" key is a one-line addition.
 */
export function sortModels(models: readonly ModelUsage[], key: ModelSortKey, countTokens: (m: ModelUsage) => number = modelTokenTotal): ModelUsage[] {
  return [...models].sort((a, b) => {
    let diff: number
    switch (key) {
      case "cost":
        diff = b.totalCost - a.totalCost
        break
      case "price":
        diff = priceCompare(a, b, countTokens)
        break
      case "tokens":
      default:
        diff = countTokens(b) - countTokens(a)
        break
    }
    if (diff !== 0) return diff
    return `${a.providerID}/${a.modelID}`.localeCompare(`${b.providerID}/${b.modelID}`)
  })
}

function priceCompare(a: ModelUsage, b: ModelUsage, countTokens: (m: ModelUsage) => number): number {
  const pa = costPerMillion(a, countTokens)
  const pb = costPerMillion(b, countTokens)
  // Nulls (zero-token models) sort last, regardless of the other's value.
  if (pa === null && pb === null) return 0
  if (pa === null) return 1
  if (pb === null) return -1
  return pa - pb
}
