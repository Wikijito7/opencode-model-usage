import { Worker } from "node:worker_threads"
import { resolveHostDatabasePath } from "../helpers/paths"
import type { SessionAnalysisResult } from "./session-analysis"

export type AnalysisRequest = { id: number; sessionID: string; dbPath: string; revision?: string }
export type AnalysisReply = { id: number; result: SessionAnalysisResult | null }
type Pending = { finish: (result: SessionAnalysisResult | null) => void; timer: ReturnType<typeof setTimeout> }

let enabled = false
let worker: Worker | undefined
let nextID = 0
const pending = new Map<number, Pending>()

function stopWorker() {
  const old = worker
  worker = undefined
  for (const request of pending.values()) {
    clearTimeout(request.timer)
    request.finish(null)
  }
  pending.clear()
  if (old) {
    try { void old.terminate().catch(() => {}) } catch { /* Already stopped. */ }
  }
}

function ensureWorker(): Worker | undefined {
  if (worker) return worker
  try {
    const handle = new Worker(new URL("./session-analysis-worker.ts", import.meta.url))
    worker = handle
    const failed = () => { if (worker === handle) stopWorker() }
    handle.on("error", failed)
    handle.on("exit", failed)
    handle.on("message", (reply: AnalysisReply) => {
      if (worker !== handle || !reply) return
      const request = pending.get(reply.id)
      if (!request) return
      pending.delete(reply.id)
      clearTimeout(request.timer)
      request.finish(reply.result)
    })
    handle.unref()
    return handle
  } catch {
    stopWorker()
    return undefined
  }
}

export function enableSessionAnalysisWorker() { enabled = true }

export function disposeSessionAnalysisWorker() {
  enabled = false
  stopWorker()
}

export function requestSessionAnalysis(sessionID: string, revision?: string, dbPath = resolveHostDatabasePath()): Promise<SessionAnalysisResult | null> {
  if (!enabled || !sessionID) return Promise.resolve(null)
  const handle = ensureWorker()
  if (!handle) return Promise.resolve(null)
  return new Promise((finish) => {
    const id = ++nextID
    const timer = setTimeout(stopWorker, 15_000)
    const unreferencedTimer = timer as unknown as { unref?: () => void }
    unreferencedTimer.unref?.()
    pending.set(id, { finish, timer })
    try { handle.postMessage({ id, sessionID, dbPath, revision } satisfies AnalysisRequest) }
    catch { stopWorker() }
  })
}
