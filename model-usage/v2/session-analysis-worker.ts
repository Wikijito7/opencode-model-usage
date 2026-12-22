import { parentPort } from "node:worker_threads"
import { openUsageDatabase } from "./backend"
import { analyzeStoredSession } from "./session-analysis"
import type { AnalysisRequest, AnalysisReply } from "./session-analysis-client"

if (parentPort) {
  const port = parentPort
  let hostPath: string | undefined
  let db: ReturnType<typeof openUsageDatabase>["db"] = null
  port.on("message", (request: AnalysisRequest) => {
    if (!request?.sessionID || !request.dbPath) return
    try {
      if (hostPath !== request.dbPath || !db) {
        db?.close()
        hostPath = request.dbPath
        db = openUsageDatabase(hostPath).db
      }
      const result = db ? analyzeStoredSession(db, request.sessionID, request.revision) : null
      port.postMessage({ id: request.id, result } satisfies AnalysisReply)
    } catch {
      try { db?.close() } finally { db = null }
      port.postMessage({ id: request.id, result: null } satisfies AnalysisReply)
    }
  })
}
