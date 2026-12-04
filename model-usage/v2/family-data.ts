/**
 * model-usage — v2 session-family data source.
 *
 * The v2 data API (`context.data`) only projects the current session's newest
 * messages into memory, so a long session or a subagent family can look
 * truncated. OpenCode's own SQLite database still holds every assistant
 * message, and `db.ts` already exposes read-only, schema-aware family
 * aggregates:
 *
 *   - `queryFamilyTotals` (session columns: cost + input/output/cache/reasoning)
 *   - `queryFamilyModelBreakdown` (assistant messages grouped by provider/model)
 *
 * This module is the single boundary that turns those into the shapes the UI
 * consumes. Every failure (missing DB, unsupported schema, SQL error) returns
 * `null` so callers fall back to the in-memory store rather than breaking.
 *
 * No SolidJS / JSX here: it stays importable from both the sidebar wrapper and
 * the analyze dialog, and is pure apart from the read-only DB open.
 */

import { openUsageDatabase, SQLITE_DB_PATH } from "./backend"
import {
  queryFamilyModelBreakdown,
  queryFamilyTotals,
  type FamilyModelUsage,
  type FamilyTotals,
} from "../db"
import type { ModelStat } from "../helpers/models"

export interface FamilyUsageSnapshot {
  totals: FamilyTotals
  breakdown: FamilyModelUsage[]
}

/**
 * Load a session family's authoritative aggregates.
 *
 * Returns `null` when the session is absent, the database is unavailable, or
 * the schema is unsupported. Never throws.
 */
export function loadFamilyUsage(
  sessionID: string,
  dbPath: string = SQLITE_DB_PATH,
): FamilyUsageSnapshot | null {
  if (!sessionID) return null

  const { db } = openUsageDatabase(dbPath)
  if (!db) return null

  try {
    const totals = queryFamilyTotals(db, sessionID)
    if (!totals || "error" in totals || totals.sessionCount === 0) return null

    const breakdownResult = queryFamilyModelBreakdown(db, sessionID)
    const breakdown = "error" in breakdownResult ? [] : breakdownResult
    return { totals, breakdown }
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* already closed */ }
  }
}

/**
 * Map the DB family breakdown onto the analyze dialog's `ModelStat` shape.
 *
 * `peakInputTokens` becomes the aggregate context (`input + cache read`)
 * because the DB aggregate has no per-call maximum; the Models tab uses it as
 * the input side of the token total, which is the accurate cumulative value.
 */
export function modelStatsFromBreakdown(breakdown: readonly FamilyModelUsage[]): ModelStat[] {
  return breakdown
    .filter((row) => row.providerID !== null || row.modelID !== null)
    .map((row) => ({
      providerID: row.providerID ?? "unknown",
      modelID: row.modelID ?? "unknown",
      msgCount: row.messages,
      inputTokens: row.tokensInput,
      outputTokens: row.tokensOutput,
      cacheRead: row.tokensCacheRead,
      cacheWrite: row.tokensCacheWrite,
      reasoningTokens: row.tokensReasoning,
      cost: row.cost,
      visibleOutputTokens: row.tokensOutput,
      peakInputTokens: row.tokensInput + row.tokensCacheRead,
    }))
}
