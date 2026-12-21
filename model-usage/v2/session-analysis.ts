import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { analyzeSessionMessages, loadFinalSystemOverride, loadSessionSnapshots, type AnalysisData } from "../analyze-domain"
import { toLegacyMessages, type LegacyMessage } from "./message-adapter"

export type SessionAnalysisResult =
  | { kind: "unchanged" }
  | { kind: "ready"; revision: string; messageCount: number; analysis: AnalysisData }

interface MessageRow { id: string; time_created: number; data: string }
interface PartRow { message_id: string; data: string }
interface V2MessageRow extends MessageRow { type: string; seq: number }
interface V2PartRow extends PartRow { type: string }
type StoredMessage = { created: number; order: number; message: LegacyMessage }
interface Transcript { legacy: MessageRow[]; legacyParts: PartRow[]; current: V2MessageRow[]; currentParts: V2PartRow[] }

function parseRecord(value: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(value)
    return data && typeof data === "object" && !Array.isArray(data) ? data : null
  } catch { return null }
}

function tables(db: Database): Set<string> {
  const rows: { name: string }[] = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return new Set(rows.map(({ name }) => name))
}

/** Host DB reads are session-scoped, snapshot-consistent, and performed only by the worker. */
function readTranscript(db: Database, sessionID: string): Transcript {
  return db.transaction(() => {
    const schema = tables(db)
    if (!schema.has("message") && !schema.has("session_message")) throw new Error("OpenCode message tables are missing")
    const legacy = schema.has("message") ? db.query<MessageRow, [string]>(`
      SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id`).all(sessionID) : []
    const legacyParts = legacy.length && schema.has("part") ? db.query<PartRow, [string]>(`
      SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id`).all(sessionID) : []
    const current = schema.has("session_message") ? db.query<V2MessageRow, [string]>(`
      SELECT id, time_created, type, seq, data FROM session_message WHERE session_id = ? ORDER BY seq`).all(sessionID) : []
    const currentParts = current.length && schema.has("session_part") ? db.query<V2PartRow, [string]>(`
      SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal`).all(sessionID) : []
    return { legacy, legacyParts, current, currentParts }
  }).deferred()
}

function groupParts(rows: PartRow[] | V2PartRow[]) {
  const grouped = new Map<string, Record<string, unknown>[]>()
  for (const row of rows) {
    const data = parseRecord(row.data)
    if (!data) continue
    const entries = grouped.get(row.message_id) ?? []
    entries.push("type" in row ? { ...data, type: row.type } : data)
    grouped.set(row.message_id, entries)
  }
  return grouped
}

function toAnalyzeTranscript(transcript: ReturnType<typeof readTranscript>): LegacyMessage[] {
  const messages = new Map<string, StoredMessage>()
  const currentIDs = new Set(transcript.current.map((row) => row.id))
  const legacyParts = groupParts(transcript.legacyParts)
  for (const [order, row] of transcript.legacy.entries()) {
    if (currentIDs.has(row.id)) continue
    const info = parseRecord(row.data)
    if (!info || typeof info.role !== "string") continue
    const parts = (legacyParts.get(row.id) ?? []).filter((p): p is LegacyMessage["parts"][number] => typeof p.type === "string")
    messages.set(row.id, { created: row.time_created, order, message: { id: row.id, info: { ...info, role: info.role }, parts } })
  }

  const currentParts = groupParts(transcript.currentParts)
  const current: StoredMessage[] = []
  for (const row of transcript.current) {
    const data = parseRecord(row.data)
    if (!data) continue
    const parts = currentParts.get(row.id)
    for (const message of toLegacyMessages([{ ...data, type: row.type, id: row.id, ...(parts ? { content: parts } : {}) }])) {
      current.push({ created: row.time_created, order: row.seq, message })
    }
  }

  if (!messages.size) return current.map(({ message }) => message)
  // v2 seq is authoritative. Insert unmatched v1 history by timestamp without
  // reordering v2 rows (some durable projections carry older created times).
  const v1 = [...messages.values()].sort((a, b) => a.created - b.created || a.order - b.order)
  const combined: LegacyMessage[] = []
  let pos = 0
  for (const item of current) {
    while (pos < v1.length && v1[pos].created < item.created) combined.push(v1[pos++].message)
    combined.push(item.message)
  }
  while (pos < v1.length) combined.push(v1[pos++].message)
  return combined
}

/** Full current transcript, not the sidebar's lifetime ledger or the TUI's loaded pages. */
export function analyzeStoredSession(
  db: Database,
  sessionID: string,
  previousRevision?: string,
  snapshots = { read: loadSessionSnapshots, finalSystem: loadFinalSystemOverride },
): SessionAnalysisResult {
  const transcript = readTranscript(db, sessionID)
  const { system = null, tools = null } = snapshots.read(sessionID)
  const override = snapshots.finalSystem(sessionID)
  // Hash actual stored content, not lengths or MAX(time_updated): edits and
  // split-part updates can leave both the message count and timestamps unchanged.
  const hash = createHash("sha256")
  for (const rows of Object.values(transcript)) {
    for (const { data, ...header } of rows) hash.update(JSON.stringify([header, data.length])).update(data)
    hash.update("\0")
  }
  const revision = hash.update(JSON.stringify([system, tools, override])).digest("hex")
  if (revision === previousRevision) return { kind: "unchanged" }
  const analysis = analyzeSessionMessages(toAnalyzeTranscript(transcript), tools, system, null, override, "v2")
  const ids = new Set([...transcript.legacy, ...transcript.current].map(({ id }) => id))
  return { kind: "ready", revision, messageCount: ids.size, analysis }
}
