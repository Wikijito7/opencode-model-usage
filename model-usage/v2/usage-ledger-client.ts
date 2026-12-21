import { Worker } from "node:worker_threads"
import { join } from "node:path"
import { modelUsageProfileCacheDir, resolveHostDatabasePath } from "../helpers/paths"
import { log } from "../helpers/debug"
import type { LedgerFamilySnapshot, LedgerWorkerCommand, LedgerWorkerEvent } from "./usage-ledger-worker"
import type { LedgerHistoryResult, LedgerPeriodRequest } from "./ledger-history"
import { readCachedUsageView, readLegacyUsageView, usageViewKey, type CachedUsageView } from "./usage-view-cache"

type PriceModels = NonNullable<Extract<LedgerWorkerCommand, { type: "open" }>["models"]>
type QueryReply = Extract<LedgerWorkerEvent, { type: "family" | "history" }>
type Pending = { finish: (value: QueryReply | null) => void; timer: ReturnType<typeof setTimeout> }

type LedgerWorkerPort = {
  on(event: "error", receive: (error: Error) => void): void
  on(event: "exit", receive: (code: number) => void): void
  on(event: "message", receive: (event: LedgerWorkerEvent) => void): void
  postMessage(command: LedgerWorkerCommand): void
  terminate(): Promise<number>
  unref(): void
}

export function createUsageLedgerClient(models: PriceModels = [],
  startWorker: () => LedgerWorkerPort = () => new Worker(new URL("./usage-ledger-worker.ts", import.meta.url)),
) {
  const ledgerPath = join(modelUsageProfileCacheDir(), "usage.db")
  let worker: LedgerWorkerPort | undefined
  let unavailable = false
  let nextID = 0
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  const dirty = new Set<string>()
  const requests = new Map<number, Pending>()
  const listeners = new Set<(ids: readonly string[] | null) => void>()
  const recentViews = new Map<string, CachedUsageView>()

  function settle(id: number, reply: QueryReply | null) {
    const request = requests.get(id)
    if (!request) return
    requests.delete(id)
    clearTimeout(request.timer)
    request.finish(reply)
  }

  function stop() {
    const handle = worker
    worker = undefined
    clearTimeout(flushTimer)
    flushTimer = undefined
    dirty.clear()
    for (const id of requests.keys()) settle(id, null)
    if (handle) {
      try { void handle.terminate().catch(() => {}) } catch { /* Already stopped. */ }
      for (const notify of listeners) notify(null)
    }
  }

  function fail(reason: string) {
    unavailable = true
    log("Usage ledger worker unavailable:", reason)
    stop()
  }

  function post(command: LedgerWorkerCommand): void {
    if (!worker) return
    try { worker.postMessage(command) } catch { fail(`could not post ${command.type} message`) }
  }

  function request<T>(make: (id: number) => LedgerWorkerCommand, read: (reply: QueryReply | null) => T | null): Promise<T | null> {
    if (!worker) return Promise.resolve(null)
    return new Promise((finish) => {
      const id = ++nextID
      const timer = setTimeout(() => settle(id, null), 15_000)
      requests.set(id, { finish: (reply) => finish(read(reply)), timer })
      post(make(id))
    })
  }

  try {
    worker = startWorker()
    worker.on("error", (error) => { if (worker) fail(error.name) })
    worker.on("exit", (code) => { if (worker) fail(`worker exited (${code})`) })
    worker.on("message", (event: LedgerWorkerEvent) => {
      if (event.type === "family" || event.type === "history") settle(event.id, event)
      else if (event.type === "unavailable") fail("could not read or update usage")
      else if (event.type === "ready" || event.type === "changed") {
        for (const notify of listeners) notify(event.type === "changed" ? event.sessionIDs : null)
      }
    })
    worker.unref()
    post({ type: "open", models, hostPath: resolveHostDatabasePath(), ledgerPath })
  } catch { fail("could not start worker") }

  return {
    unavailable: () => unavailable,
    family(root: string): Promise<LedgerFamilySnapshot | null> {
      return request((id) => ({ type: "family", id, root }), (reply) => reply?.type === "family" ? reply.snapshot : null)
    },
    conversationModels(sessionID: string): Promise<LedgerFamilySnapshot | null> {
      return request((id) => ({ type: "family", id, root: sessionID, includeModels: true }),
        (reply) => reply?.type === "family" ? reply.snapshot : null)
    },
    cachedHistory(period: LedgerPeriodRequest, allowLegacy: boolean): CachedUsageView | null {
      const cached = recentViews.get(usageViewKey(period)) ?? readCachedUsageView(ledgerPath, period)
      return cached ? { ...cached, refreshing: true } : allowLegacy ? readLegacyUsageView(period) : null
    },
    async history(period: LedgerPeriodRequest): Promise<LedgerHistoryResult | null> {
      const result = await request((id) => ({ type: "history", id, request: period }), (reply) => reply?.type === "history" ? reply.result : null)
      if (result?.kind === "ready" && !result.refreshing) {
        const key = usageViewKey(period)
        recentViews.delete(key)
        recentViews.set(key, result)
        if (recentViews.size > 12) {
          const oldest = recentViews.keys().next().value
          if (oldest !== undefined) recentViews.delete(oldest)
        }
      }
      return result
    },
    rescan(force = false) { post({ type: "rescan", force }) },
    subscribe(notify: (ids: readonly string[] | null) => void): () => void {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    prices(models: PriceModels) { post({ type: "prices", models }) },
    refresh(sessionID: string) {
      if (!worker || !sessionID) return
      dirty.add(sessionID)
      if (flushTimer !== undefined) return
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        const ids = [...dirty]
        dirty.clear()
        for (const id of ids) post({ type: "refresh", sessionID: id })
      }, 300)
    },
    dispose() {
      listeners.clear()
      stop()
    },
  }
}

export type UsageLedgerClient = ReturnType<typeof createUsageLedgerClient>
