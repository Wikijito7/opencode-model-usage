import type { Database } from "bun:sqlite"
import { nonnegative, type TokenCounts } from "./usage-prices"

export type Generation = 1 | 2
export type HostUsageSession = {
  id: string; parent: string | null; generation: Generation; fork: string | null; updated: number | null
  title: string | null; created: number | null
}
export interface FamilyTotals {
  sessionID: string
  sessionCount: number
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
}
export type HostUsageMessage = TokenCounts & {
  id: string
  generation: Generation
  created: number
  model: string | null
  provider: string | null
  cost: number
}

const DIALECTS = [
  { generation: 1, session: "session", message: "message", assistant: "json_extract(data, '$.role') = 'assistant'", model: "$.modelID", provider: "$.providerID" },
  { generation: 2, session: "session_v2", message: "session_message", assistant: "type = 'assistant'", model: "$.model.id", provider: "$.model.providerID" },
] as const

type MessageRow = {
  id: string; time_created: number; seq: number | null; model: unknown; provider: unknown; cost: unknown; tokens: string | null
}

type SessionUsageRow = Pick<FamilyTotals, "cost" | "tokensInput" | "tokensOutput" | "tokensReasoning" | "tokensCacheRead" | "tokensCacheWrite"> & { id: string }

function parseTokens(value: string | null): TokenCounts {
  let tokens: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } | null = null
  try { tokens = value ? JSON.parse(value) : null } catch { /* Preserve cost when token telemetry is malformed. */ }
  return {
    input: nonnegative(tokens?.input), output: nonnegative(tokens?.output), reasoning: nonnegative(tokens?.reasoning),
    cacheRead: nonnegative(tokens?.cache?.read), cacheWrite: nonnegative(tokens?.cache?.write),
  }
}

function availableColumns(db: Database, table: string): Set<string> {
  return new Set(db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(table).map((row) => row.name))
}

/** Read both generations from one host snapshot. Owns no connection and never writes to the host. */
export function createHostUsageReader(db: Database) {
  const sources = DIALECTS.flatMap((source) => {
    const sessions = availableColumns(db, source.session)
    const messages = availableColumns(db, source.message)
    if (sessions.size === 0 && messages.size === 0) return []
    if (!sessions.has("id") || !["id", "session_id", "time_created", "data"].every((key) => messages.has(key))
      || (source.generation === 2 && !["type", "seq"].every((key) => messages.has(key)))) {
      throw new Error(`Unsupported OpenCode usage schema: ${source.message}`)
    }
    const columns = `id, ${sessions.has("parent_id") ? "parent_id" : "NULL"} AS parent,
      ${sessions.has("fork_session_id") ? "fork_session_id" : "NULL"} AS fork,
      ${sessions.has("title") ? "title" : "NULL"} AS title,
      ${sessions.has("time_created") ? "time_created" : "NULL"} AS created,
      ${sessions.has("time_updated") ? "time_updated" : "NULL"} AS updated, ${source.generation} AS generation`
    function numberColumn(name: string, alias: string) {
      return sessions.has(name) ? `COALESCE(${name}, 0) AS ${alias}` : `0 AS ${alias}`
    }
    return [{
      generation: source.generation,
      list: db.query<HostUsageSession, []>(`SELECT ${columns} FROM ${source.session}`),
      session: db.query<HostUsageSession, [string]>(`SELECT ${columns} FROM ${source.session} WHERE id = ?`),
      usage: db.query<SessionUsageRow, [string]>(`SELECT id, ${numberColumn("cost", "cost")},
        ${numberColumn("tokens_input", "tokensInput")}, ${numberColumn("tokens_output", "tokensOutput")},
        ${numberColumn("tokens_reasoning", "tokensReasoning")}, ${numberColumn("tokens_cache_read", "tokensCacheRead")},
        ${numberColumn("tokens_cache_write", "tokensCacheWrite")}
        FROM ${source.session} WHERE id IN (SELECT value FROM json_each(?))`),
      messages: db.query<MessageRow, [string]>(`SELECT id, time_created, ${source.generation === 2 ? "seq" : "NULL"} AS seq,
        json_extract(data, '${source.model}') AS model, json_extract(data, '${source.provider}') AS provider,
        json_extract(data, '$.cost') AS cost, json_extract(data, '$.tokens') AS tokens
        FROM ${source.message} WHERE session_id = ? AND ${source.assistant}`),
      stamp: db.query<{ count: number; latest: number | null; sum: string }, [string]>(`
        SELECT COUNT(*) AS count, MAX(${messages.has("time_updated") ? "time_updated" : "time_created"}) AS latest,
          CAST(SUM(${messages.has("time_updated") ? "time_updated" : "time_created"}) AS TEXT) AS sum
        FROM ${source.message} WHERE session_id = ?`),
    }]
  })
  if (!sources.length) throw new Error("OpenCode usage tables are missing")

  function revision(id: string): string {
    // Use independent stamps per table, not a message timestamp compared with
    // a session watermark. Keep display metadata out of the persisted stamp so
    // adding a title/created field doesn't force a full ledger rebuild.
    return JSON.stringify(sources.map((source) => {
      const session = source.session.get(id)
      return [source.generation, session && {
        // Key order matches the deployed revision encoding as well as its fields.
        id: session.id, parent: session.parent, fork: session.fork, updated: session.updated, generation: session.generation,
      }, source.stamp.get(id)]
    }))
  }

  return {
    revision,
    hasSession: (id: string) => sources.some((source) => source.session.get(id) !== null),
    sessions(): HostUsageSession[] {
      return [...new Map(sources.flatMap((source) => source.list.all()).map((row) => [row.id, row])).values()]
    },
    familyTotals(root: string, ids: readonly string[]): FamilyTotals | null {
      const members = new Map<string, SessionUsageRow>()
      const filter = JSON.stringify(ids)
      // Prefer v2 counters for a migrated session, but don't discard legacy-only children.
      for (const source of sources) for (const row of source.usage.iterate(filter)) members.set(row.id, row)
      if (members.size === 0) return null
      const totals: FamilyTotals = { sessionID: root, sessionCount: members.size, cost: 0,
        tokensInput: 0, tokensOutput: 0, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0 }
      for (const row of members.values()) {
        totals.cost += row.cost
        totals.tokensInput += row.tokensInput
        totals.tokensOutput += row.tokensOutput
        totals.tokensReasoning += row.tokensReasoning
        totals.tokensCacheRead += row.tokensCacheRead
        totals.tokensCacheWrite += row.tokensCacheWrite
      }
      return totals
    },
    session(id: string) {
      const current = sources.map((source) => source.session.get(id)).filter((row) => row !== null)
      const session = current.at(-1)
      if (!session) return null
      const rows = new Map<string, HostUsageMessage>()
      for (const source of sources) {
        const owner = current.find((item) => item.generation === source.generation)
        if (!owner) continue
        for (const row of source.messages.iterate(id)) {
          // Both audited v2 releases copy fork rows as msg_<fork-event-id>_<seq>.
          // Their IDs still identify copies after the parent or boundary is deleted.
          if (owner.fork && row.seq !== null && row.id.startsWith("msg_") && row.id.endsWith(`_${row.seq}`)) continue
          rows.set(row.id, {
            id: row.id, generation: source.generation, created: row.time_created,
            provider: typeof row.provider === "string" ? row.provider : null,
            model: typeof row.model === "string" ? row.model : null,
            cost: typeof row.cost === "number" && Number.isFinite(row.cost) ? row.cost : 0,
            ...parseTokens(row.tokens),
          })
        }
      }
      return { session, rows: [...rows.values()], revision: revision(id) }
    },
  }
}
