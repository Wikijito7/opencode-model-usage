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

import type { Database } from "bun:sqlite"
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

/** Shared read-only handles, keyed by database path. */
const sharedHandles = new Map<string, Database>()

/**
 * Run the family aggregate queries against an already-open database.
 *
 * Shared by the synchronous one-shot loader (which owns the handle) and the
 * long-lived sidebar loader (which reuses a cached handle).
 */
function queryFamilySnapshot(db: Database, sessionID: string): FamilyUsageSnapshot | null {
  const totals = queryFamilyTotals(db, sessionID)
  if (!totals || "error" in totals || totals.sessionCount === 0) return null

  const breakdownResult = queryFamilyModelBreakdown(db, sessionID)
  const breakdown = "error" in breakdownResult ? [] : breakdownResult
  return { totals, breakdown }
}

/**
 * Load a session family's authoritative aggregates.
 *
 * Opens and closes its own read-only handle per call. Use this for one-shot
 * callers (the analyze dialog). The sidebar uses {@link loadFamilyUsageShared}
 * so repeated refreshes do not pay the open/validate cost on the TUI thread.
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
    return queryFamilySnapshot(db, sessionID)
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* already closed */ }
  }
}

/**
 * Return the cached read-only handle for `dbPath`, opening it on first use.
 *
 * A handle is intentionally kept open for the lifetime of the process: opening
 * SQLite validates the header and schema, which is exactly the cost the sidebar
 * must not pay on every refresh. A failed open is not cached, so a database
 * created later is picked up by the next refresh.
 */
function sharedDatabase(dbPath: string): Database | null {
  const existing = sharedHandles.get(dbPath)
  if (existing) return existing

  const { db } = openUsageDatabase(dbPath)
  if (!db) return null
  sharedHandles.set(dbPath, db)
  return db
}

/**
 * Drop a cached handle after a query failure (the file may have been rotated or
 * replaced) so the next refresh reopens and re-validates it.
 */
function releaseSharedDatabase(dbPath: string, db: Database): void {
  if (sharedHandles.get(dbPath) === db) sharedHandles.delete(dbPath)
  try { db.close() } catch { /* already closed */ }
}

/**
 * Load a session family's aggregates over a cached read-only handle.
 *
 * Same result contract as {@link loadFamilyUsage}, but never opens/closes on a
 * healthy handle. Callers that must not block the paint path are expected to
 * invoke this from a deferred callback (see `sidebar-data.tsx`).
 */
export function loadFamilyUsageShared(
  sessionID: string,
  dbPath: string = SQLITE_DB_PATH,
): FamilyUsageSnapshot | null {
  if (!sessionID) return null

  const db = sharedDatabase(dbPath)
  if (!db) return null

  try {
    return queryFamilySnapshot(db, sessionID)
  } catch {
    releaseSharedDatabase(dbPath, db)
    return null
  }
}

/** Close every cached read-only handle (tests / orderly shutdown). */
export function closeSharedFamilyDatabases(): void {
  for (const [dbPath, db] of sharedHandles) {
    sharedHandles.delete(dbPath)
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
