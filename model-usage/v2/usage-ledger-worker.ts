import { parentPort } from "node:worker_threads"
import { Database } from "bun:sqlite"
import { closeSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { createUsageLedger, type LedgerTotals } from "./usage-ledger"
import { readCatalogPrices, type UsagePrice } from "./usage-prices"
import type { FamilyTotals } from "./host-usage"
import type { ModelStat } from "../helpers/models"
import { readLedgerHistory, type LedgerHistoryResult, type LedgerPeriodRequest } from "./ledger-history"
import { createUsageViewCache } from "./usage-view-cache"

type PriceSnapshot = readonly { providerID: string; modelID: string; cost: readonly UsagePrice[] }[]

export type LedgerWorkerCommand =
  | { type: "open"; hostPath: string; ledgerPath: string; models?: PriceSnapshot }
  | { type: "prices"; models: PriceSnapshot }
  | { type: "refresh"; sessionID: string }
  | { type: "family"; id: number; root: string; includeModels?: boolean }
  | { type: "history"; id: number; request: LedgerPeriodRequest }
  | { type: "rescan"; force?: boolean }
  | { type: "totals"; id: number; sessionIDs: readonly string[] }
  | { type: "close" }

export type LedgerWorkerEvent =
  | { type: "ready" }
  | { type: "changed"; sessionIDs: string[] }
  | { type: "totals"; id: number; totals: LedgerTotals | null; complete: boolean }
  | { type: "family"; id: number; snapshot: LedgerFamilySnapshot | null }
  | { type: "history"; id: number; result: LedgerHistoryResult | null }
  | { type: "unavailable"; retryable?: true }

export type LedgerFamilySnapshot = {
  totals: FamilyTotals
  attribution: LedgerTotals | null
  models?: ModelStat[]
  sessionIDs?: string[]
}

function retryableLedgerError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: string; message?: string }
  return code === "ENOENT" || code === "SQLITE_CANTOPEN" || code?.startsWith("SQLITE_BUSY") === true
    || code?.startsWith("SQLITE_LOCKED") === true || message === "OpenCode usage tables are missing"
}

/** One connection to the host (read-only) and one writer to the private ledger. */
function openLedger(hostPath: string, ledgerPath: string) {
  if (hostPath === ":memory:") throw new Error("An in-memory host database cannot be shared with a worker")
  const hostFile = realpathSync(hostPath)
  const target = resolve(ledgerPath)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const expectedTarget = join(realpathSync(dirname(target)), basename(target))
  let actualTarget = expectedTarget
  try { actualTarget = realpathSync(target) } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error
  }
  if (actualTarget === hostFile) throw new Error("The usage ledger must be separate from the host database")

  const host = new Database(hostFile, { readonly: true })
  let db: Database | undefined
  try {
    // Busy waits are bounded and occur only in this worker, not in the TUI.
    host.exec("PRAGMA busy_timeout = 1500")
    closeSync(openSync(target, "a", 0o600))
    const hostStat = statSync(hostFile)
    const ledgerStat = statSync(target)
    if (hostStat.dev === ledgerStat.dev && hostStat.ino === ledgerStat.ino) {
      throw new Error("The usage ledger must be separate from the host database")
    }
    db = new Database(target)
    const catalog = readCatalogPrices(host)
    const prices = new Map<string, readonly UsagePrice[]>()
    const ledger = createUsageLedger(host, db, (provider, model) => prices.get(JSON.stringify([provider, model])) ?? catalog(provider, model))
    const viewCache = createUsageViewCache(db)
    return {
      ledger,
      history(request: LedgerPeriodRequest) { return readLedgerHistory(db!, ledger.sessions(), request) },
      viewCache,
      earliestUsage: () => db!.query<{ start: number | null }, []>("SELECT MIN(created) AS start FROM usage_message").get()?.start ?? null,
      family(sessionID: string, hasSnapshot: boolean, includeModels: boolean, prioritize: (ids: Iterable<string>) => void): LedgerFamilySnapshot | null {
        const sessions = ledger.sessions()
        const children = new Map<string, string[]>()
        const parents = new Map<string, string>()
        for (const row of sessions) {
          if (row.parent === null) continue
          parents.set(row.id, row.parent)
          const siblings = children.get(row.parent) ?? []
          siblings.push(row.id)
          children.set(row.parent, siblings)
        }
        const includingAncestors = new Set([sessionID])
        let root = sessionID
        for (const id of includingAncestors) {
          const parent = parents.get(id)
          if (!parent || includingAncestors.has(parent)) break
          root = parent
          includingAncestors.add(parent)
        }
        const family = new Set([root])
        // Set iteration includes values appended during the walk, and skips cycles.
        for (const id of family) for (const child of children.get(id) ?? []) family.add(child)
        prioritize(family)
        const ids = [...family]
        const totals = ledger.hostFamilyTotals(root, ids)
        if (!totals) return null
        return includeModels ? { totals, attribution: null, sessionIDs: ids, ...(hasSnapshot ? { models: ledger.models(ids) } : {}) }
          : { totals, attribution: hasSnapshot ? ledger.totals(ids) : null }
      },
      updatePrices(models: PriceSnapshot) {
        for (const model of models) prices.set(JSON.stringify([model.providerID, model.modelID]), model.cost)
      },
      close() { try { db!.close() } finally { host.close() } },
    }
  } catch (error) {
    try { db?.close() } finally { host.close() }
    throw error
  }
}

if (parentPort) {
  const port = parentPort
  let handles: ReturnType<typeof openLedger> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined
  let nextWarmMonth = 1
  let candidates: Iterator<string> | undefined
  let hasSnapshot = false
  let scanned = false
  let scannedAt = 0
  const priority = new Set<string>()
  const checked = new Set<string>()

  function close() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    clearTimeout(prewarmTimer)
    prewarmTimer = undefined
    nextWarmMonth = 1
    candidates = undefined
    hasSnapshot = false
    scanned = false
    scannedAt = 0
    priority.clear()
    checked.clear()
    const opened = handles
    handles = undefined
    opened?.close()
  }

  function send(event: LedgerWorkerEvent) { port.postMessage(event) }

  function reportFailure(error: unknown) {
    try { close() } finally {
      send(retryableLedgerError(error) ? { type: "unavailable", retryable: true } : { type: "unavailable" })
    }
  }

  function scheduleScan(force = false) {
    if (!handles || timer !== undefined || (!force && scanned && Date.now() - scannedAt < 30_000)) return
    const plan = handles.ledger.reconciliationCandidates()
    clearTimeout(prewarmTimer)
    prewarmTimer = undefined
    candidates = plan.candidates
    hasSnapshot ||= plan.hasSnapshot
    scanned = false
    checked.clear()
    timer = setTimeout(runBatch, 0)
  }

  function prewarmClosedMonths() {
    prewarmTimer = undefined
    if (!handles || !scanned) return
    let earliest: number | null
    try { earliest = handles.earliestUsage() } catch { return }
    if (earliest === null) return
    const now = new Date()
    while (nextWarmMonth <= 12) {
      const month = now.getUTCMonth() - nextWarmMonth++
      const year = now.getUTCFullYear()
      const endMs = Date.UTC(year, month + 1, 1)
      if (earliest >= endMs) { nextWarmMonth = 13; return }
      const request: LedgerPeriodRequest = {
        startMs: Date.UTC(year, month, 1), endMs, previousStartMs: Date.UTC(year, month - 1, 1),
        granularity: "month", referenceNow: now.getTime(), trendsMode: "follow", sessionSort: "tokens",
      }
      try {
        if (handles.viewCache.has(request)) continue
        handles.viewCache.save(request, handles.history(request))
      }
      catch { /* Prefetch is optional. The normal read can still retry. */ }
      if (nextWarmMonth <= 12) prewarmTimer = setTimeout(prewarmClosedMonths, 100)
      return
    }
  }

  function runBatch() {
    timer = undefined
    if (!handles) return
    const start = performance.now()
    const updated: string[] = []
    try {
      // Even checking the revisions of an already-built ledger can take
      // seconds. Batch both the metadata checks and the writes, not just writes.
      for (let i = 0; i < 32; i++) {
        const preferred = priority.values().next().value
        const id = preferred ?? candidates?.next().value
        if (id === undefined) { candidates = undefined; break }
        priority.delete(id)
        if (!checked.has(id)) {
          checked.add(id)
          if (handles.ledger.sessionNeedsRebuild(id)) {
            handles.ledger.rebuildSession(id)
            updated.push(id)
          }
        }
        if (performance.now() - start >= 12) break
      }
      if (updated.length) send({ type: "changed", sessionIDs: updated })
      if (candidates || priority.size) timer = setTimeout(runBatch, 0)
      else {
        handles.ledger.markComplete()
        hasSnapshot = true
        scanned = true
        scannedAt = Date.now()
        checked.clear()
        send({ type: "ready" })
        if (nextWarmMonth <= 12) prewarmTimer = setTimeout(prewarmClosedMonths, 750)
      }
    } catch (error) {
      reportFailure(error)
    }
  }

  port.on("message", (command: LedgerWorkerCommand) => {
    if (!command || typeof command !== "object") return
    try {
      switch (command.type) {
        case "open":
          close()
          handles = openLedger(command.hostPath, command.ledgerPath)
          if (command.models) handles.updatePrices(command.models)
          scheduleScan()
          break
        case "prices":
          handles?.updatePrices(command.models)
          break
        case "refresh":
          if (!handles) break
          handles.ledger.rebuildSession(command.sessionID)
          if (!scanned) checked.add(command.sessionID)
          send({ type: "changed", sessionIDs: [command.sessionID] })
          break
        case "totals":
          send({ type: "totals", id: command.id, totals: handles?.ledger.totals(command.sessionIDs) ?? null, complete: scanned })
          break
        case "family": {
          const snapshot = handles?.family(command.root, hasSnapshot, command.includeModels ?? false, (ids) => {
            if (!scanned) for (const id of ids) if (!checked.has(id)) priority.add(id)
          }) ?? null
          send({ type: "family", id: command.id, snapshot })
          break
        }
        case "rescan":
          scheduleScan(command.force)
          break
        case "history": {
          const result = !handles ? null : hasSnapshot
            ? { ...handles.history(command.request), ...(!scanned ? { refreshing: true as const } : {}) }
            : { kind: "indexing" as const }
          send({ type: "history", id: command.id, result })
          if (result) handles?.viewCache.save(command.request, result)
          break
        }
        case "close":
          close()
          port.close()
          break
      }
    } catch (error) {
      if (command.type === "totals") send({ type: "totals", id: command.id, totals: null, complete: false })
      if (retryableLedgerError(error)) reportFailure(error)
      else if (command.type === "family") send({ type: "family", id: command.id, snapshot: null })
      else if (command.type === "history") send({ type: "history", id: command.id, result: null })
      else if (command.type !== "totals") reportFailure(error)
    }
  })
}
