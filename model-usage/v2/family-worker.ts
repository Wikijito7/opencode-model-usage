/**
 * model-usage — family aggregate worker.
 *
 * Owns a read-only SQLite handle for the whole worker lifetime and answers the
 * TUI thread's `family`/`warm`/`seed` messages (see `family-data.ts` for the
 * protocol). All the SQL lives in `../db.ts`; this file is only the thread
 * boundary, so a long family scan — or the one-time whole-history seed into the
 * plugin-side aggregate cache — never blocks paint or input handling.
 *
 * This module is NOT a plugin entrypoint: it has no default export and is only
 * constructed by `family-data.ts` through `node:worker_threads`.
 */

import { parentPort } from "node:worker_threads"
import {
  loadFamilyUsageShared,
  warmSharedFamilyDatabase,
  type FamilyWorkerRequest,
  type FamilyUsageSnapshot,
} from "./family-data"
import { enableSidebarAggregates, warmSidebarAggregates } from "./sidebar-aggregates"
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

/**
 * Seed the plugin-side aggregate cache for this worker's aggregate DB.
 *
 * Enables the store against the per-thread database file, then runs the
 * (incremental after the first pass) read-only host scan. Never throws: the
 * reply is `ok: false` and the TUI keeps using the family path.
 */
function runSeed(request: FamilyWorkerRequest): void {
  const start = performance.now()
  familyTiming("worker seed handler start", {
    aggregateDbPath: request.aggregateDbPath,
    hostDbPath: request.dbPath,
  })
  let ok = false
  try {
    if (request.aggregateDbPath) {
      enableSidebarAggregates({ dbPath: request.aggregateDbPath })
    }
    ok = warmSidebarAggregates(request.dbPath)
  } catch {
    ok = false
  }
  familyTiming("worker seed handler end", {
    ok,
    ms: +(performance.now() - start).toFixed(1),
  })
  parentPort!.postMessage({ type: "seed", ok })
}

if (parentPort) {
  parentPort.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return
    const request = message as FamilyWorkerRequest

    if (request.type === "warm") {
      const start = performance.now()
      familyTiming("worker warm handler start", { dbPath: request.dbPath })
      let ok = false
      try {
        ok = warmSharedFamilyDatabase(request.dbPath)
      } catch {
        ok = false
      }
      familyTiming("worker warm handler end", {
        ok,
        ms: +(performance.now() - start).toFixed(1),
      })
      parentPort!.postMessage({ type: "warm", ok })
      return
    }

    if (request.type === "seed") {
      // Defer one turn so a `warm`/`family` request queued by the same setup
      // tick is answered first; the seed then runs on this thread, off the TUI.
      setTimeout(() => runSeed(request), 0)
      return
    }

    if (request.type === "family") {
      const id = request.id ?? 0
      const start = performance.now()
      familyTiming("worker family handler start", { id, sessionID: request.sessionID })
      let snapshot: FamilyUsageSnapshot | null = null
      let error: string | null = null
      try {
        snapshot = loadFamilyUsageShared(request.sessionID ?? "", request.dbPath)
      } catch (err) {
        // `loadFamilyUsageShared` never throws by contract, but the worker must
        // stay alive even if that invariant changes: report a null snapshot.
        error = err instanceof Error ? err.message : String(err)
      }
      familyTiming("worker family handler end", {
        id,
        ms: +(performance.now() - start).toFixed(1),
        sessions: snapshot ? snapshot.totals.sessionCount : 0,
        models: snapshot ? snapshot.breakdown.length : 0,
        error,
      })
      parentPort!.postMessage(
        error === null
          ? { type: "family", id, ok: true, snapshot }
          : { type: "family", id, ok: false, error },
      )
    }
  })
}
