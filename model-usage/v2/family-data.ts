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
 *
 * ## Off-thread transport
 *
 * Opening SQLite validates the header/schema and the family aggregates walk a
 * recursive CTE over every message in the family — doing that on the TUI thread
 * stalls paint on large sessions. The TUI entrypoint therefore opts in at setup
 * (`enableFamilyUsageWorker` + a deferred `warmFamilyUsageWorker`) and the UI
 * asks for snapshots through `requestFamilyUsage`, which round-trips a worker
 * thread that owns the read-only handle for the lifetime of the process.
 *
 * The worker is strictly an optimization: when it is disabled, unavailable, or
 * dies, `requestFamilyUsage` falls back to the synchronous (but still cached)
 * `loadFamilyUsageShared` on the calling thread, so behaviour never changes,
 * only the thread the query runs on. Tests and non-TUI consumers keep the plain
 * synchronous path because enabling is explicit.
 */

import type { Database } from "bun:sqlite"
import { Worker } from "node:worker_threads"
import { openUsageDatabase, SQLITE_DB_PATH } from "./backend"
import {
  queryFamilyModelBreakdown,
  queryFamilyTotals,
  type FamilyModelUsage,
  type FamilyTotals,
} from "../db"
import type { ModelStat } from "../helpers/models"
import { log } from "../helpers/debug"

// Optional timing instrumentation for the slow 20k→32k→90M family climb.
// Off by default: the helper stays, the forced logging does not run hot paths.
const FORCE_DEBUG_FAMILY_TIMING = false

function familyTiming(label: string, detail?: unknown): void {
  if (!FORCE_DEBUG_FAMILY_TIMING) return
  const stamp = `[family-timing] t=${Date.now()} perf=${performance.now().toFixed(1)}ms`
  if (detail === undefined) {
    log(`${stamp} ${label}`)
    return
  }
  let serialized: string
  try {
    serialized = JSON.stringify(detail)
  } catch {
    serialized = String(detail)
  }
  log(`${stamp} ${label}`, serialized)
}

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
  const totalsStart = performance.now()
  familyTiming("queryFamilyTotals start", { sessionID })
  const totals = queryFamilyTotals(db, sessionID)
  familyTiming("queryFamilyTotals end", {
    sessionID,
    ms: +(performance.now() - totalsStart).toFixed(1),
    sessions: totals && !("error" in totals) ? totals.sessionCount : 0,
    error: totals && "error" in totals ? totals.error : undefined,
  })
  if (!totals || "error" in totals || totals.sessionCount === 0) return null

  const breakdownStart = performance.now()
  familyTiming("queryFamilyModelBreakdown start", { sessionID })
  const breakdownResult = queryFamilyModelBreakdown(db, sessionID)
  familyTiming("queryFamilyModelBreakdown end", {
    sessionID,
    ms: +(performance.now() - breakdownStart).toFixed(1),
    rows: "error" in breakdownResult ? 0 : breakdownResult.length,
    error: "error" in breakdownResult ? breakdownResult.error : undefined,
  })
  const breakdown = "error" in breakdownResult ? [] : breakdownResult
  const snapshot = { totals, breakdown }
  familyTiming("snapshot assembled", {
    sessionID,
    sessions: totals.sessionCount,
    models: breakdown.length,
    tokens: totals.tokens,
    cost: totals.cost,
  })
  return snapshot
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

/**
 * Open and validate the read-only handle for `dbPath` without querying.
 *
 * Used by the idle warm-up so the first sidebar refresh does not pay the
 * open/`PRAGMA schema_version` cost. Returns whether a usable handle exists;
 * never throws. A failed open is not cached (see {@link sharedDatabase}).
 */
export function warmSharedFamilyDatabase(dbPath: string = SQLITE_DB_PATH): boolean {
  try {
    return sharedDatabase(dbPath) !== null
  } catch {
    return false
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

// ─── Off-thread transport (worker_threads) ───────────────────────────────────
//
// Protocol (structured-clone only, no live handles cross the boundary):
//
//   main → worker: { type: "warm", dbPath }
//                  { type: "family", id, sessionID, dbPath }
//                  { type: "seed", aggregateDbPath, dbPath }
//   worker → main: { type: "warm", ok }
//                  { type: "family", id, ok: true, snapshot: FamilyUsageSnapshot | null }
//                  { type: "family", id, ok: false, error }
//                  { type: "seed", ok }
//
// The worker owns the read-only handle (via `sharedHandles` in its own module
// instance), so a refresh is a message round-trip instead of a TUI-thread
// recursive SQLite scan. The sidebar aggregate seed (the whole-history pass
// into the plugin-side cache) also runs there: it is the most expensive host
// read the plugin performs and must never block setup or paint. Requests are
// id-tagged, so concurrent sidebar + analyze loads can share one worker
// without mixing results.

/** Request the worker accepts. Mirrors the main-thread postMessage payload. */
export interface FamilyWorkerRequest {
  readonly type: "warm" | "family" | "seed"
  readonly id?: number
  readonly sessionID?: string
  readonly dbPath?: string
  /** Plugin-side aggregate DB to seed (seed requests only). */
  readonly aggregateDbPath?: string
}

/** Reply the worker sends. Mirrors the worker's postMessage payload. */
export type FamilyWorkerResponse =
  | { readonly type: "warm"; readonly ok: boolean }
  | { readonly type: "seed"; readonly ok: boolean }
  | {
      readonly type: "family"
      readonly id: number
      readonly ok: true
      readonly snapshot: FamilyUsageSnapshot | null
    }
  | { readonly type: "family"; readonly id: number; readonly ok: false; readonly error: string }

interface PendingFamilyRequest {
  readonly sessionID: string
  readonly dbPath: string
  resolve(snapshot: FamilyUsageSnapshot | null): void
}

/** Worker is created lazily and only after the TUI entrypoint opts in. */
let familyWorker: Worker | null = null
/** Set once the worker cannot be used; every later request uses the sync path. */
let familyWorkerUnavailable = false
/** Whether the TUI entrypoint requested off-thread loading. */
let familyWorkerEnabled = false
let familyRequestSeq = 0
const familyRequests = new Map<number, PendingFamilyRequest>()

/**
 * Opt in to off-thread family loading. Called by the TUI entrypoint at setup;
 * without it `requestFamilyUsage` stays synchronous (tests, non-TUI callers).
 * Idempotent and safe before any request.
 */
export function enableFamilyUsageWorker(): void {
  familyWorkerEnabled = true
}

/**
 * Resolve every in-flight request through the synchronous path and stop using
 * the worker. The worker's cached handle dies with its thread, so the main
 * thread reopens lazily (only ever as a degradation, never on the happy path).
 */
function failFamilyWorker(): void {
  const pending = [...familyRequests.values()]
  familyRequests.clear()
  familyWorker = null
  familyWorkerUnavailable = true
  for (const request of pending) {
    request.resolve(loadFamilyUsageShared(request.sessionID, request.dbPath))
  }
}

function ensureFamilyWorker(): Worker | null {
  if (familyWorker) {
    familyTiming("worker reuse", { ready: true })
    return familyWorker
  }
  if (familyWorkerUnavailable) return null

  let worker: Worker
  try {
    familyTiming("worker open start")
    worker = new Worker(new URL("./family-worker.ts", import.meta.url))
    familyTiming("worker open end")
  } catch (err) {
    familyTiming("worker open failed", { error: err instanceof Error ? err.message : String(err) })
    familyWorkerUnavailable = true
    return null
  }

  const owned = worker
  worker.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return
    const reply = message as FamilyWorkerResponse
    if (reply.type !== "family") return
    const request = familyRequests.get(reply.id)
    if (!request) return
    familyRequests.delete(reply.id)
    familyTiming("worker reply", {
      id: reply.id,
      ok: reply.ok,
      sessions: reply.ok && reply.snapshot ? reply.snapshot.totals.sessionCount : 0,
      models: reply.ok && reply.snapshot ? reply.snapshot.breakdown.length : 0,
    })
    request.resolve(reply.ok ? reply.snapshot ?? null : null)
  })
  worker.on("error", () => {
    if (familyWorker === owned) failFamilyWorker()
  })
  worker.on("exit", (code) => {
    if (familyWorker !== owned) return
    familyWorker = null
    // Never leave a caller waiting on a dead thread: answer pending requests
    // through the synchronous path (same null/contract guarantees).
    const pending = [...familyRequests.values()]
    familyRequests.clear()
    for (const request of pending) {
      request.resolve(loadFamilyUsageShared(request.sessionID, request.dbPath))
    }
    if (code !== 0) familyWorkerUnavailable = true
  })

  // A background data worker must never keep the host process alive.
  try { worker.unref() } catch { /* not supported on every runtime */ }

  familyWorker = worker
  return worker
}

/**
 * Warm the worker's read-only handle off the paint path.
 *
 * The TUI entrypoint schedules this on an idle tick at setup. Failures are
 * silent: the next real request either warms it again or falls back.
 */
export function warmFamilyUsageWorker(dbPath: string = SQLITE_DB_PATH): void {
  if (!familyWorkerEnabled) return
  const worker = ensureFamilyWorker()
  if (!worker) return
  const request: FamilyWorkerRequest = { type: "warm", dbPath }
  familyTiming("worker warm post", { dbPath })
  try { worker.postMessage(request) } catch { failFamilyWorker() }
}

/**
 * Seed the plugin-side sidebar aggregate cache off the TUI thread.
 *
 * This is the whole-history read that used to run on the setup tick and could
 * block for seconds on a large host database. It is posted to the family
 * worker, which enables the aggregate store for its own database file and runs
 * `warmSidebarAggregates` there. Returns `false` when the worker is disabled or
 * cannot be created, so the caller can defer a synchronous fallback instead of
 * blocking the tick it is on.
 */
export function requestSidebarAggregatesSeed(
  aggregateDbPath: string,
  hostDbPath: string = SQLITE_DB_PATH,
): boolean {
  if (!familyWorkerEnabled) return false
  const worker = ensureFamilyWorker()
  if (!worker) return false
  const request: FamilyWorkerRequest = { type: "seed", aggregateDbPath, dbPath: hostDbPath }
  familyTiming("worker seed post", { aggregateDbPath, hostDbPath })
  try {
    worker.postMessage(request)
    return true
  } catch {
    failFamilyWorker()
    return false
  }
}

/**
 * Load a family's aggregates, preferring the worker when enabled.
 *
 * Always resolves (never rejects) with the same contract as
 * {@link loadFamilyUsageShared}: `null` for an absent session, a missing DB, an
 * unsupported schema, or a failed query. When the worker is disabled or has
 * failed, the synchronous cached loader answers instead.
 */
export function requestFamilyUsage(
  sessionID: string,
  dbPath: string = SQLITE_DB_PATH,
): Promise<FamilyUsageSnapshot | null> {
  familyTiming("requestFamilyUsage start", { sessionID, enabled: familyWorkerEnabled })
  if (!sessionID) return Promise.resolve(null)
  if (!familyWorkerEnabled) return Promise.resolve(loadFamilyUsageShared(sessionID, dbPath))

  const worker = ensureFamilyWorker()
  if (!worker) return Promise.resolve(loadFamilyUsageShared(sessionID, dbPath))

  return new Promise<FamilyUsageSnapshot | null>((resolve) => {
    const id = ++familyRequestSeq
    familyRequests.set(id, { sessionID, dbPath, resolve })
    const request: FamilyWorkerRequest = { type: "family", id, sessionID, dbPath }
    try {
      worker.postMessage(request)
    } catch {
      familyRequests.delete(id)
      resolve(loadFamilyUsageShared(sessionID, dbPath))
    }
  })
}

/**
 * Tear the worker down (orderly shutdown / tests). A later
 * `enableFamilyUsageWorker` + request spawns a fresh one, which reopens the
 * handle.
 */
export function disposeFamilyUsageWorker(): void {
  const worker = familyWorker
  familyWorker = null
  familyWorkerUnavailable = false
  const pending = [...familyRequests.values()]
  familyRequests.clear()
  for (const request of pending) {
    request.resolve(loadFamilyUsageShared(request.sessionID, request.dbPath))
  }
  if (!worker) return
  try { void worker.terminate() } catch { /* already gone */ }
}
