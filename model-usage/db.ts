import { Database } from "bun:sqlite"
import type { ModelUsage, UsageRow, UsageData } from "./types"
import { log, DEBUG } from "./helpers/debug"
import { modelTokenTotal } from "./helpers/models"

export interface RawUsageRow {
  time_created: number
  model_id: string | null
  provider_id: string | null
  cost: number
  /** Non-cached (billed) input tokens. */
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
}

export const MAX_MODELS = 10

export interface PeriodStats {
  sessions: number
  messages: number
}

export interface TopSession {
  id: string
  title: string | null
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensCacheRead: number
  tokensCacheWrite: number
  tokensReasoning: number
  /** Raw total: input + output + cache read + cache write. */
  tokens: number
  subagentCount: number
  timeCreated: number
}

/**
 * Aggregate usage for a session and every descendant (subagent) in its family.
 * `tokens` is the raw total: `tokens.input` excludes cache, so cache read/write
 * are added explicitly.
 */
export interface FamilyTotals {
  sessionID: string
  /** Number of family sessions that contributed (root + descendants). */
  sessionCount: number
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
  /** input + output + cache read + cache write. */
  tokens: number
}

/** Per provider/model split of usage across a session family's assistant messages. */
export interface FamilyModelUsage {
  providerID: string | null
  modelID: string | null
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensCacheRead: number
  tokensCacheWrite: number
  /** Reasoning tokens (a subset of output for most providers). */
  tokensReasoning: number
  /** input + output + cache read + cache write. */
  tokens: number
  messages: number
}

interface FamilyTotalsRow {
  session_count: number
  total_cost: number | null
  total_input: number | null
  total_output: number | null
  total_reasoning: number | null
  total_cache_read: number | null
  total_cache_write: number | null
}

interface FamilyModelRow {
  provider_id: string | null
  model_id: string | null
  total_cost: number | null
  total_input: number | null
  total_output: number | null
  total_cache_read: number | null
  total_cache_write: number | null
  total_reasoning: number | null
  messages: number | null
}

// ─── Schema-aware historical query layer ─────────────────────────────────────
//
// OpenCode ships two database generations that both back `/usage`:
//
//   • v1 — `message` + `session`: assistant messages carry usage in
//     `data.modelID`, `data.providerID`, `data.cost`, `data.tokens.input|output`.
//   • v2 — `session_message` + `session_v2` (OpenCode 2.0.27): an assistant
//     message is `type = 'assistant'` and carries usage in `data.model.id`,
//     `data.model.providerID`, `data.cost`, `data.tokens.input|output`.
//
// A database may be pure v1, pure v2, or hybrid (both — e.g. after a v1→v2
// migration leaves the old tables in place). Detection is table/column based
// (`pragma_table_info` — a read, never DDL or a write), and each query picks
// the *newest* usage dataset as primary, falling back to the other only when
// the primary has no relevant rows. This keeps a hybrid DB from being
// double-counted, and lets a v2-only install work without touching v1 code.
//
// Missing / unrecognised tables degrade to empty results rather than surfacing
// a raw SQLite `no such table` error in the UI. All access stays read-only.

type Source = "v1" | "v2"

interface DbIntrospection {
  /** Memoised `detectUsageSchema` result for this open handle. */
  schema: UsageSchemaInfo | null
  /** Memoised `MAX(time_created)` per table, keyed by table name. */
  maxTime: Map<string, number | null>
  /** Memoised `pragma_table_info` column sets per table. */
  columns: Map<string, Set<string>>
}

/**
 * Per-open-handle introspection cache.
 *
 * `detectUsageSchema`, `pragma_table_info`, and `MAX(time_created)` are all
 * read-only but non-trivial to re-run on every query. The plugin (and its
 * callers) reuse a single read-only `Database` handle for a whole refresh, so
 * results are memoised against that handle. Keying by the `Database` object
 * (rather than a path) keeps separate connections independent and lets the GC
 * reclaim the cache when a handle is closed.
 */
const introspectionCache = new WeakMap<Database, DbIntrospection>()

function introspectionFor(db: Database): DbIntrospection {
  let entry = introspectionCache.get(db)
  if (!entry) {
    entry = { schema: null, maxTime: new Map(), columns: new Map() }
    introspectionCache.set(db, entry)
  }
  return entry
}

/** All column names for `table`, memoised per handle. Empty for a missing table. */
function tableColumns(db: Database, table: string): Set<string> {
  const cache = introspectionFor(db).columns
  const cached = cache.get(table)
  if (cached) return cached

  let columns = new Set<string>()
  try {
    const rows = db.query(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]
    columns = new Set((rows ?? []).map((r) => r.name))
  } catch {
    // Missing table or unsupported pragma → treat as exposing no columns.
  }
  cache.set(table, columns)
  return columns
}

/** Which generation(s) of the OpenCode historical schema a database exposes. */
export type UsageSchemaKind = "v1" | "v2" | "hybrid" | "unsupported"

export interface UsageSchemaInfo {
  readonly kind: UsageSchemaKind
  readonly v1Message: boolean
  readonly v1Session: boolean
  readonly v2Message: boolean
  readonly v2Session: boolean
}

const V1_MESSAGE_COLUMNS = ["time_created", "data"] as const
const V2_MESSAGE_COLUMNS = ["type", "time_created", "data"] as const
const SESSION_COLUMNS = [
  "id",
  "parent_id",
  "time_created",
  "title",
  "cost",
  "tokens_input",
  "tokens_output",
] as const

/**
 * Whether `table` exists and exposes every column in `required`.
 *
 * `pragma_table_info` is a table-valued function that yields zero rows for a
 * missing table, so a single read both detects existence and validates the
 * shape. Never throws.
 */
function hasColumns(db: Database, table: string, required: readonly string[]): boolean {
  const present = tableColumns(db, table)
  if (present.size === 0) return false
  return required.every((c) => present.has(c))
}

/**
 * Inspect an open database and classify its historical usage schema. Read-only:
 * only `pragma_table_info` lookups, no DDL. The result is memoised per handle
 * (see `introspectionCache`).
 */
export function detectUsageSchema(db: Database): UsageSchemaInfo {
  const cache = introspectionFor(db)
  if (cache.schema) return cache.schema

  const v1Message = hasColumns(db, "message", V1_MESSAGE_COLUMNS)
  const v1Session = hasColumns(db, "session", SESSION_COLUMNS)
  const v2Message = hasColumns(db, "session_message", V2_MESSAGE_COLUMNS)
  const v2Session = hasColumns(db, "session_v2", SESSION_COLUMNS)
  const anyV1 = v1Message || v1Session
  const anyV2 = v2Message || v2Session
  const kind: UsageSchemaKind = anyV1 && anyV2 ? "hybrid" : anyV2 ? "v2" : anyV1 ? "v1" : "unsupported"
  const info: UsageSchemaInfo = { kind, v1Message, v1Session, v2Message, v2Session }
  cache.schema = info
  return info
}

function maxTimeCreated(db: Database, table: string): number | null {
  const cache = introspectionFor(db).maxTime
  if (cache.has(table)) return cache.get(table) ?? null

  let value: number | null = null
  try {
    const row = db.query(`SELECT MAX(time_created) AS m FROM ${table}`).get() as { m: number | null } | undefined
    value = row?.m ?? null
  } catch {
    value = null
  }
  cache.set(table, value)
  return value
}

/**
 * Candidate sources for a table family, newest usage dataset first.
 *
 * When both generations are present the one with the later `MAX(time_created)`
 * is the active/newer dataset and is tried first; ties prefer v2. The second
 * entry is a pure fallback — it is only read when the primary yields no rows in
 * the requested window, so the two datasets are never summed together.
 */
function orderSources(
  db: Database,
  v1Available: boolean,
  v2Available: boolean,
  v1Table: string,
  v2Table: string,
): Source[] {
  const sources: Source[] = []
  if (v1Available) sources.push("v1")
  if (v2Available) sources.push("v2")
  if (sources.length <= 1) return sources

  const v1Max = maxTimeCreated(db, v1Table)
  const v2Max = maxTimeCreated(db, v2Table)
  return v2Max !== null && (v1Max === null || v2Max >= v1Max) ? ["v2", "v1"] : ["v1", "v2"]
}

function messageSources(db: Database, schema: UsageSchemaInfo): Source[] {
  return orderSources(db, schema.v1Message, schema.v2Message, "message", "session_message")
}

function sessionSources(db: Database, schema: UsageSchemaInfo): Source[] {
  return orderSources(db, schema.v1Session, schema.v2Session, "session", "session_v2")
}

/**
 * Run `buildSql(source)` over each candidate source and return the first
 * non-empty result. A source that errors (e.g. a table dropped mid-flight) is
 * skipped, so an unsupported schema degrades to an empty array.
 */
function firstNonEmpty<T>(
  db: Database,
  sources: Source[],
  buildSql: (source: Source) => string,
  params: readonly (number | string)[],
): T[] {
  for (const source of sources) {
    try {
      const rows = db.query(buildSql(source)).all(...params) as T[]
      if (rows && rows.length > 0) return rows
    } catch {
      // Unsupported/missing table for this source → try the next candidate.
    }
  }
  return []
}

/** Open a path read-only, or reuse an already-open handle. */
function openDb(dbOrPath: Database | string): { db: Database; ownConnection: boolean } {
  if (typeof dbOrPath === "string") {
    return { db: new Database(dbOrPath, { readonly: true }), ownConnection: true }
  }
  return { db: dbOrPath, ownConnection: false }
}

function closeDb(db: Database | null, ownConnection: boolean): void {
  if (ownConnection) {
    try { db?.close() } catch { /* already closed */ }
  }
}

// ─── SQL builders ────────────────────────────────────────────────────────────

/**
 * All provider/model aggregates for a window. Deliberately **no LIMIT**: the
 * totals every model's usage, and the display layer applies `MAX_MODELS` after
 * summing. Limiting here silently under-counted totals when more than
 * `MAX_MODELS` models were active.
 */
function groupedUsageSql(source: Source): string {
  if (source === "v2") {
    return `SELECT
       json_extract(data, '$.model.id')                            AS model_id,
       json_extract(data, '$.model.providerID')                    AS provider_id,
       SUM(CAST(json_extract(data, '$.cost') AS REAL))             AS total_cost,
       SUM(CAST(json_extract(data, '$.tokens.input')  AS INTEGER)) AS total_input,
       SUM(CAST(json_extract(data, '$.tokens.output') AS INTEGER)) AS total_output,
       SUM(CAST(json_extract(data, '$.tokens.cache.read')  AS INTEGER)) AS total_cache_read,
       SUM(CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER)) AS total_cache_write,
       SUM(CAST(json_extract(data, '$.tokens.reasoning')   AS INTEGER)) AS total_reasoning
     FROM session_message
     WHERE type = 'assistant'
       AND time_created >= ?
       AND time_created <  ?
     GROUP BY provider_id, model_id
     ORDER BY (total_input + total_output + total_cache_read + total_cache_write) DESC`
  }
  return `SELECT
       json_extract(data, '$.modelID')                            AS model_id,
       json_extract(data, '$.providerID')                         AS provider_id,
       SUM(CAST(json_extract(data, '$.cost') AS REAL))            AS total_cost,
       SUM(CAST(json_extract(data, '$.tokens.input')  AS INTEGER)) AS total_input,
       SUM(CAST(json_extract(data, '$.tokens.output') AS INTEGER)) AS total_output,
       SUM(CAST(json_extract(data, '$.tokens.cache.read')  AS INTEGER)) AS total_cache_read,
       SUM(CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER)) AS total_cache_write,
       SUM(CAST(json_extract(data, '$.tokens.reasoning')   AS INTEGER)) AS total_reasoning
     FROM message
     WHERE json_extract(data, '$.role') = 'assistant'
       AND time_created >= ?
       AND time_created <  ?
     GROUP BY provider_id, model_id
     ORDER BY (total_input + total_output + total_cache_read + total_cache_write) DESC`
}

function rawRowsSql(source: Source): string {
  if (source === "v2") {
    return `SELECT
       time_created,
       json_extract(data, '$.model.id')            AS model_id,
       json_extract(data, '$.model.providerID')    AS provider_id,
       CAST(json_extract(data, '$.cost') AS REAL)  AS cost,
       CAST(json_extract(data, '$.tokens.input')  AS INTEGER) AS input_tokens,
       CAST(json_extract(data, '$.tokens.output') AS INTEGER) AS output_tokens,
       CAST(json_extract(data, '$.tokens.cache.read')  AS INTEGER) AS cache_read_tokens,
       CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER) AS cache_write_tokens,
       CAST(json_extract(data, '$.tokens.reasoning')   AS INTEGER) AS reasoning_tokens
     FROM session_message
     WHERE type = 'assistant'
       AND time_created >= ?
       AND time_created < ?
     ORDER BY time_created ASC`
  }
  return `SELECT
       time_created,
       json_extract(data, '$.modelID')             AS model_id,
       json_extract(data, '$.providerID')          AS provider_id,
       CAST(json_extract(data, '$.cost') AS REAL)  AS cost,
       CAST(json_extract(data, '$.tokens.input')  AS INTEGER) AS input_tokens,
       CAST(json_extract(data, '$.tokens.output') AS INTEGER) AS output_tokens,
       CAST(json_extract(data, '$.tokens.cache.read')  AS INTEGER) AS cache_read_tokens,
       CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER) AS cache_write_tokens,
       CAST(json_extract(data, '$.tokens.reasoning')   AS INTEGER) AS reasoning_tokens
     FROM message
     WHERE json_extract(data, '$.role') = 'assistant'
       AND time_created >= ?
       AND time_created < ?
     ORDER BY time_created ASC`
}

function dailyTotalsSql(source: Source): string {
  if (source === "v2") {
    return `SELECT
       (time_created / 86400000) * 86400000 AS day_start,
       SUM(CAST(json_extract(data,'$.tokens.input')  AS INTEGER)) AS input_tokens,
       SUM(CAST(json_extract(data,'$.tokens.output') AS INTEGER)) AS output_tokens,
       SUM(CAST(json_extract(data,'$.tokens.cache.read')  AS INTEGER)) AS cache_read_tokens,
       SUM(CAST(json_extract(data,'$.tokens.cache.write') AS INTEGER)) AS cache_write_tokens,
       SUM(CAST(json_extract(data,'$.tokens.reasoning')   AS INTEGER)) AS reasoning_tokens,
       SUM(CAST(json_extract(data,'$.cost') AS REAL)) AS cost
     FROM session_message
     WHERE type = 'assistant'
       AND time_created >= ? AND time_created < ?
     GROUP BY day_start
     ORDER BY day_start ASC`
  }
  return `SELECT
       (time_created / 86400000) * 86400000 AS day_start,
       SUM(CAST(json_extract(data,'$.tokens.input')  AS INTEGER)) AS input_tokens,
       SUM(CAST(json_extract(data,'$.tokens.output') AS INTEGER)) AS output_tokens,
       SUM(CAST(json_extract(data,'$.tokens.cache.read')  AS INTEGER)) AS cache_read_tokens,
       SUM(CAST(json_extract(data,'$.tokens.cache.write') AS INTEGER)) AS cache_write_tokens,
       SUM(CAST(json_extract(data,'$.tokens.reasoning')   AS INTEGER)) AS reasoning_tokens,
       SUM(CAST(json_extract(data,'$.cost') AS REAL)) AS cost
     FROM message
     WHERE json_extract(data,'$.role') = 'assistant'
       AND time_created >= ? AND time_created < ?
     GROUP BY day_start
     ORDER BY day_start ASC`
}

function earliestUsageSql(source: Source): string {
  if (source === "v2") {
    return `SELECT MIN(time_created) AS earliest FROM session_message WHERE type = 'assistant'`
  }
  return `SELECT MIN(time_created) AS earliest FROM message WHERE json_extract(data, '$.role') = 'assistant'`
}

/**
 * Top root sessions, aggregating cost/tokens over each root's whole family.
 *
 * `fam` is a recursive CTE that expands every root (`parent_id IS NULL`) into
 * its transitive descendants; `family` then sums cost and token columns per
 * root, so subagent usage is attributed to the root instead of being dropped.
 * The leaderboard still contains roots only, filtered by their own
 * `time_created` in the caller's window, with `subagentCount` keeping its prior
 * meaning (direct children).
 */
function topSessionsSql(db: Database, source: Source, orderBy: string): string {
  const table = source === "v2" ? "session_v2" : "session"
  const columns = tableColumns(db, table)
  const reasoning = columns.has("tokens_reasoning") ? "s.tokens_reasoning" : "0"
  const cacheRead = columns.has("tokens_cache_read") ? "s.tokens_cache_read" : "0"
  const cacheWrite = columns.has("tokens_cache_write") ? "s.tokens_cache_write" : "0"
  return `WITH RECURSIVE fam(root_id, id) AS (
       SELECT s.id, s.id FROM ${table} s WHERE s.parent_id IS NULL
       UNION ALL
       SELECT fam.root_id, c.id
       FROM ${table} c
       JOIN fam ON c.parent_id = fam.id
     ),
     family AS (
       SELECT
         fam.root_id,
         SUM(s.cost)          AS cost,
         SUM(s.tokens_input)  AS tokens_input,
         SUM(s.tokens_output) AS tokens_output,
         SUM(${cacheRead})    AS tokens_cache_read,
         SUM(${cacheWrite})   AS tokens_cache_write,
         SUM(${reasoning})    AS tokens_reasoning
       FROM fam
       JOIN ${table} s ON s.id = fam.id
       GROUP BY fam.root_id
     )
     SELECT
       s.id,
       s.title,
       family.cost AS cost,
       family.tokens_input  AS tokensInput,
       family.tokens_output AS tokensOutput,
       family.tokens_cache_read  AS tokensCacheRead,
       family.tokens_cache_write AS tokensCacheWrite,
       family.tokens_reasoning   AS tokensReasoning,
       (family.tokens_input + family.tokens_output
         + family.tokens_cache_read + family.tokens_cache_write) AS tokens,
       (SELECT COUNT(*) FROM ${table} c WHERE c.parent_id = s.id) AS subagentCount,
       s.time_created AS timeCreated
     FROM ${table} s
     JOIN family ON family.root_id = s.id
     WHERE s.parent_id IS NULL
       AND s.time_created >= ?
       AND s.time_created < ?
     ORDER BY ${orderBy} DESC
     LIMIT 10`
}

function rootSessionTimestampsSql(source: Source): string {
  const table = source === "v2" ? "session_v2" : "session"
  return `SELECT time_created FROM ${table} WHERE parent_id IS NULL AND time_created >= ? AND time_created < ?`
}

/**
 * Returns the top root sessions within the half-open range `[startMs, endMs)`,
 * ordered by either total cost or total tokens and limited to 10.
 *
 * Each row is a root session (`parent_id IS NULL`) whose cost/token totals are
 * summed across its whole family (root + transitive subagents) via a recursive
 * CTE, with its subagent count computed via a correlated subquery over its
 * direct children. The session table is schema-aware: v1 `session` or v2
 * `session_v2` (see the schema notes above); a database with neither returns an
 * empty leaderboard rather than an error.
 *
 * @param dbOrPath - an already-open Database instance, or a filesystem path to
 *   open a read-only connection (closed automatically on exit).
 * @param startMs - inclusive start of the range as a ms-epoch.
 * @param endMs - exclusive end of the range as a ms-epoch.
 * @param sort - ordering key: "cost" orders by `cost DESC`, "tokens" orders by
 *   `(tokens_input + tokens_output) DESC`.
 * @returns `{ sessions: TopSession[] }` on success, or `{ error: string }` on
 *   failure.
 */
export function queryTopSessions(
  dbOrPath: Database | string,
  startMs: number,
  endMs: number,
  sort: "cost" | "tokens",
): { sessions: TopSession[] } | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const orderBy = sort === "cost"
      ? "family.cost"
      : "(family.tokens_input + family.tokens_output + family.tokens_cache_read + family.tokens_cache_write)"
    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<TopSession>(
      db,
      sessionSources(db, schema),
      (source) => topSessionsSql(db, source, orderBy),
      [startMs, endMs],
    )

    const sessions: TopSession[] = (rows ?? []).map((r: TopSession) => ({
      id: r.id,
      title: r.title ?? null,
      cost: r.cost ?? 0,
      tokensInput: r.tokensInput ?? 0,
      tokensOutput: r.tokensOutput ?? 0,
      tokensCacheRead: r.tokensCacheRead ?? 0,
      tokensCacheWrite: r.tokensCacheWrite ?? 0,
      tokensReasoning: r.tokensReasoning ?? 0,
      tokens: r.tokens ?? 0,
      subagentCount: r.subagentCount ?? 0,
      timeCreated: r.timeCreated,
    }))

    return { sessions }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

// ─── Session family (root + descendants) ─────────────────────────────────────
//
// A session family is one root session plus every transitive subagent session
// beneath it. Both the session tables and the message tables expose `parent_id`
// / `session_id`, so a `WITH RECURSIVE fam(id)` CTE walks the family once and
// every aggregate below reads only that family. As elsewhere, only one schema
// generation is read per query: the primary source is tried first and the other
// is used only when the primary has no matching rows (never UNIONed).

interface TimeFilter {
  sql: string
  params: number[]
}

/** Optional half-open `[startMs, endMs)` predicate on `${alias}.time_created`. */
function timeFilter(alias: string, startMs?: number, endMs?: number): TimeFilter {
  const clauses: string[] = []
  const params: number[] = []
  if (startMs !== undefined) {
    clauses.push(`${alias}.time_created >= ?`)
    params.push(startMs)
  }
  if (endMs !== undefined) {
    clauses.push(`${alias}.time_created < ?`)
    params.push(endMs)
  }
  return { sql: clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "", params }
}

/**
 * Family-wide session aggregate. Cache columns are optional for older builds,
 * so they are only referenced when present (they are part of neither schema
 * detection requirement list).
 */
function familyTotalsSql(db: Database, source: Source, filter: TimeFilter): string {
  const table = source === "v2" ? "session_v2" : "session"
  const columns = tableColumns(db, table)
  const reasoning = columns.has("tokens_reasoning") ? "s.tokens_reasoning" : "0"
  const cacheRead = columns.has("tokens_cache_read") ? "s.tokens_cache_read" : "0"
  const cacheWrite = columns.has("tokens_cache_write") ? "s.tokens_cache_write" : "0"
  return `WITH RECURSIVE fam(id) AS (
       SELECT ?
       UNION ALL
       SELECT c.id FROM ${table} c JOIN fam ON c.parent_id = fam.id
     )
     SELECT
       COUNT(*)                                          AS session_count,
       COALESCE(SUM(s.cost), 0)                          AS total_cost,
       COALESCE(SUM(s.tokens_input), 0)                  AS total_input,
       COALESCE(SUM(s.tokens_output), 0)                 AS total_output,
       COALESCE(SUM(${reasoning}), 0)                    AS total_reasoning,
       COALESCE(SUM(${cacheRead}), 0)                    AS total_cache_read,
       COALESCE(SUM(${cacheWrite}), 0)                   AS total_cache_write
     FROM fam
     JOIN ${table} s ON s.id = fam.id
     WHERE 1 = 1 ${filter.sql}`
}

/**
 * Per provider/model breakdown of assistant-message usage across a family.
 * Usage lives in the message family (`session_message` for v2, `message` for
 * v1); the recursive CTE must therefore walk the matching session table.
 */
function familyModelBreakdownSql(source: Source, filter: TimeFilter): string {
  if (source === "v2") {
    return `WITH RECURSIVE fam(id) AS (
         SELECT ?
         UNION ALL
         SELECT s.id FROM session_v2 s JOIN fam ON s.parent_id = fam.id
       )
       SELECT
         json_extract(m.data, '$.model.providerID')                       AS provider_id,
         json_extract(m.data, '$.model.id')                               AS model_id,
         SUM(CAST(json_extract(m.data, '$.cost') AS REAL))                AS total_cost,
         SUM(CAST(json_extract(m.data, '$.tokens.input') AS INTEGER))     AS total_input,
         SUM(CAST(json_extract(m.data, '$.tokens.output') AS INTEGER))    AS total_output,
         SUM(CAST(json_extract(m.data, '$.tokens.cache.read') AS INTEGER))  AS total_cache_read,
         SUM(CAST(json_extract(m.data, '$.tokens.cache.write') AS INTEGER)) AS total_cache_write,
         SUM(CAST(json_extract(m.data, '$.tokens.reasoning') AS INTEGER))   AS total_reasoning,
         COUNT(*)                                                         AS messages
       FROM session_message m
       WHERE m.type = 'assistant'
         AND m.session_id IN (SELECT id FROM fam)
         ${filter.sql}
       GROUP BY provider_id, model_id
       ORDER BY (total_input + total_output + total_cache_read + total_cache_write) DESC`
  }
  return `WITH RECURSIVE fam(id) AS (
       SELECT ?
       UNION ALL
       SELECT s.id FROM session s JOIN fam ON s.parent_id = fam.id
     )
     SELECT
       json_extract(m.data, '$.providerID')                             AS provider_id,
       json_extract(m.data, '$.modelID')                                AS model_id,
       SUM(CAST(json_extract(m.data, '$.cost') AS REAL))                AS total_cost,
       SUM(CAST(json_extract(m.data, '$.tokens.input') AS INTEGER))     AS total_input,
       SUM(CAST(json_extract(m.data, '$.tokens.output') AS INTEGER))    AS total_output,
       SUM(CAST(json_extract(m.data, '$.tokens.cache.read') AS INTEGER))  AS total_cache_read,
       SUM(CAST(json_extract(m.data, '$.tokens.cache.write') AS INTEGER)) AS total_cache_write,
       SUM(CAST(json_extract(m.data, '$.tokens.reasoning') AS INTEGER))   AS total_reasoning,
       COUNT(*)                                                         AS messages
     FROM message m
     WHERE json_extract(m.data, '$.role') = 'assistant'
       AND m.session_id IN (SELECT id FROM fam)
       ${filter.sql}
     GROUP BY provider_id, model_id
     ORDER BY (total_input + total_output + total_cache_read + total_cache_write) DESC`
}

/**
 * Aggregate cost and token usage for `sessionID` and every descendant session
 * in its family.
 *
 * Uses a recursive CTE so nested subagents are included. `tokens.input`
 * excludes cache, so `tokens` is reported as the raw total:
 * `input + output + cache read + cache write`. `tokensReasoning` is exposed
 * separately (it overlaps `tokensOutput` in some providers).
 *
 * Schema-aware across v1 `session` and v2 `session_v2`; on a hybrid DB the
 * primary generation is read first, falling back to the other only when the
 * session is absent there. The two generations are never summed.
 *
 * @param dbOrPath - an already-open Database instance, or a filesystem path to
 *   open a read-only connection (closed automatically on exit).
 * @param sessionID - the session at the top of the subtree to aggregate
 *   (normally the root; a subagent aggregates itself plus its descendants).
 * @param startMs - optional inclusive start of the range applied to each family
 *   session's `time_created`.
 * @param endMs - optional exclusive end of the range applied to each family
 *   session's `time_created`.
 * @returns the aggregate, `null` when the session is not present in any
 *   supported schema, or `{ error: string }` if the query fails.
 */
export function queryFamilyTotals(
  dbOrPath: Database | string,
  sessionID: string,
  startMs?: number,
  endMs?: number,
): FamilyTotals | null | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const filter = timeFilter("s", startMs, endMs)
    for (const source of sessionSources(db, schema)) {
      try {
        const row = db
          .query(familyTotalsSql(db, source, filter))
          .get(sessionID, ...filter.params) as FamilyTotalsRow | undefined
        if (!row || (row.session_count ?? 0) === 0) continue

        const tokensInput = row.total_input ?? 0
        const tokensOutput = row.total_output ?? 0
        const tokensCacheRead = row.total_cache_read ?? 0
        const tokensCacheWrite = row.total_cache_write ?? 0
        return {
          sessionID,
          sessionCount: row.session_count ?? 0,
          cost: row.total_cost ?? 0,
          tokensInput,
          tokensOutput,
          tokensReasoning: row.total_reasoning ?? 0,
          tokensCacheRead,
          tokensCacheWrite,
          tokens: tokensInput + tokensOutput + tokensCacheRead + tokensCacheWrite,
        }
      } catch {
        // Unsupported/missing table for this source → try the next candidate.
      }
    }
    return null
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

/**
 * Per provider/model usage split for `sessionID` and all of its descendants.
 *
 * Reads assistant messages only (`type = 'assistant'` for v2; JSON
 * `$.role = 'assistant'` for v1) and groups by model, summing cost plus
 * input/output/cache tokens. Schema-aware across `session_message`/`session_v2`
 * and `message`/`session`; on a hybrid DB the newer message dataset is tried
 * first and the other is only a fallback (never summed).
 *
 * @param dbOrPath - an already-open Database instance, or a filesystem path to
 *   open a read-only connection (closed automatically on exit).
 * @param sessionID - the session at the top of the subtree to aggregate
 *   (normally the root; a subagent aggregates itself plus its descendants).
 * @param startMs - optional inclusive start of the message time range.
 * @param endMs - optional exclusive end of the message time range.
 * @returns one row per provider/model pair (largest raw token total first), or
 *   `{ error: string }` if the query fails.
 */
export function queryFamilyModelBreakdown(
  dbOrPath: Database | string,
  sessionID: string,
  startMs?: number,
  endMs?: number,
): FamilyModelUsage[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const filter = timeFilter("m", startMs, endMs)
    const rows = firstNonEmpty<FamilyModelRow>(
      db,
      messageSources(db, schema),
      (source) => familyModelBreakdownSql(source, filter),
      [sessionID, ...filter.params],
    )

    return (rows ?? []).map((row: FamilyModelRow) => {
      const tokensInput = row.total_input ?? 0
      const tokensOutput = row.total_output ?? 0
      const tokensCacheRead = row.total_cache_read ?? 0
      const tokensCacheWrite = row.total_cache_write ?? 0
      return {
        providerID: row.provider_id ?? null,
        modelID: row.model_id ?? null,
        cost: row.total_cost ?? 0,
        tokensInput,
        tokensOutput,
        tokensCacheRead,
        tokensCacheWrite,
        tokensReasoning: row.total_reasoning ?? 0,
        tokens: tokensInput + tokensOutput + tokensCacheRead + tokensCacheWrite,
        messages: row.messages ?? 0,
      }
    })
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

export function fetchRootSessionTimestamps(dbOrPath: Database | string, startMs: number, endMs: number): number[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<{ time_created: number }>(
      db,
      sessionSources(db, schema),
      rootSessionTimestampsSql,
      [startMs, endMs],
    )

    return (rows ?? []).map((r) => r.time_created)
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

export function queryUsage(dbOrPath: Database | string, startMs: number, endMs: number): UsageData | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<UsageRow>(
      db,
      messageSources(db, schema),
      groupedUsageSql,
      [startMs, endMs],
    )

    let totalInput = 0
    let totalOutput = 0
    let totalCacheRead = 0
    let totalCacheWrite = 0
    let totalReasoning = 0
    let totalCost = 0

    // Totals are summed over EVERY row, including rows whose provider/model is
    // missing. The LIMIT belongs to the display list, never to the totals.
    const allModels: ModelUsage[] = []
    for (const r of rows ?? []) {
      const inp = Math.max(0, r.total_input ?? 0)
      const out = Math.max(0, r.total_output ?? 0)
      const cacheRead = Math.max(0, r.total_cache_read ?? 0)
      const cacheWrite = Math.max(0, r.total_cache_write ?? 0)
      const reasoning = Math.max(0, r.total_reasoning ?? 0)
      const cost = Math.max(0, r.total_cost ?? 0)

      totalInput += inp
      totalOutput += out
      totalCacheRead += cacheRead
      totalCacheWrite += cacheWrite
      totalReasoning += reasoning
      totalCost += cost

      if (!r.provider_id || !r.model_id) continue
      allModels.push({
        providerID: r.provider_id,
        modelID: r.model_id,
        totalCost: cost,
        totalInput: inp,
        totalOutput: out,
        totalCacheRead: cacheRead,
        totalCacheWrite: cacheWrite,
        totalReasoning: reasoning,
      })
    }

    const models = allModels
      .sort((a, b) => modelTokenTotal(b) - modelTokenTotal(a))
      .slice(0, MAX_MODELS)

    return {
      models,
      totalInput,
      totalOutput,
      totalCacheRead,
      totalCacheWrite,
      totalReasoning,
      totalCost,
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

export function fetchRawRows(dbOrPath: Database | string, startMs: number, endMs: number): RawUsageRow[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<RawUsageRow>(
      db,
      messageSources(db, schema),
      rawRowsSql,
      [startMs, endMs],
    )

    return (rows ?? []).map((r: RawUsageRow) => ({
      time_created: r.time_created,
      model_id: r.model_id ?? null,
      provider_id: r.provider_id ?? null,
      cost: r.cost ?? 0,
      input_tokens: r.input_tokens ?? 0,
      output_tokens: r.output_tokens ?? 0,
      cache_read_tokens: r.cache_read_tokens ?? 0,
      cache_write_tokens: r.cache_write_tokens ?? 0,
      reasoning_tokens: r.reasoning_tokens ?? 0,
    }))
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

export interface DailyTotal {
  day_start: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  cost: number
}

/**
 * Aggregates assistant message token usage and cost per calendar day over the
 * half-open range `[startMs, endMs)`.
 *
 * Each returned row represents one day, keyed by `day_start` (a non-negative
 * ms-epoch truncated to the start of its UTC day, i.e. `Math.floor(t / MS_PER_DAY) * MS_PER_DAY`).
 * `input_tokens`, `output_tokens`, and `cost` are summed per day via a single
 * SQL `GROUP BY` over the day expression. Schema-aware across v1 `message` and
 * v2 `session_message` (see the schema notes above).
 *
 * @param dbOrPath - an already-open Database instance, or a filesystem path to
 *   open a read-only connection (closed automatically on exit).
 * @param startMs - inclusive start of the range as a ms-epoch.
 * @param endMs - exclusive end of the range as a ms-epoch.
 * @returns an array of `DailyTotal` rows ordered by `day_start` ascending, or
 *   `{ error: string }` if the query fails.
 */
export function queryDailyTotals(
  dbOrPath: Database | string,
  startMs: number,
  endMs: number,
): DailyTotal[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<DailyTotal>(
      db,
      messageSources(db, schema),
      dailyTotalsSql,
      [startMs, endMs],
    )

    return (rows ?? []).map((r: DailyTotal) => ({
      day_start: r.day_start,
      input_tokens: r.input_tokens ?? 0,
      output_tokens: r.output_tokens ?? 0,
      cache_read_tokens: r.cache_read_tokens ?? 0,
      cache_write_tokens: r.cache_write_tokens ?? 0,
      reasoning_tokens: r.reasoning_tokens ?? 0,
      cost: r.cost ?? 0,
    }))
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

export function getEarliestUsageDate(dbOrPath: Database | string): number | null {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    for (const source of messageSources(db, schema)) {
      try {
        const row = db.query(earliestUsageSql(source)).get() as { earliest: number | null } | undefined
        if (row?.earliest != null) return row.earliest
      } catch {
        // Unsupported/missing table for this source → try the next candidate.
      }
    }
    return null
  } catch {
    return null
  } finally {
    closeDb(db, ownConnection)
  }
}

// ─── Whole-database backfill (plugin-side aggregate cache) ──────────────────
//
// The sidebar's plugin-side SQLite cache is seeded once from OpenCode's own
// database. Rather than walking every family with N one-shot queries, these
// helpers aggregate the *entire* history in one pass each:
//
//   - per session (`root_id` resolved through the same recursive CTE the
//     family queries use) → feeds `session_usage` + `session_roots`
//   - per root/provider/model (assistant messages) → feeds `family_models`
//
// Both are read-only and never parse message JSON in JavaScript: SQLite does
// the grouping. Callers fall back to the normal family queries when either
// result is unavailable.

/** One session row from the whole-history backfill, with its family root. */
export interface FamilySessionUsageBackfillRow {
  sessionID: string
  parentID: string | null
  rootID: string
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
  providerID: string | null
  modelID: string | null
  timeUpdated: number
}

/** One root/provider/model row from the whole-history backfill. */
export interface FamilyModelBackfillRow {
  rootID: string
  providerID: string | null
  modelID: string | null
  cost: number
  tokensInput: number
  tokensOutput: number
  tokensReasoning: number
  tokensCacheRead: number
  tokensCacheWrite: number
  messages: number
}

function familySessionUsageBackfillSql(db: Database, source: Source): string {
  const table = source === "v2" ? "session_v2" : "session"
  const columns = tableColumns(db, table)
  const reasoning = columns.has("tokens_reasoning") ? "COALESCE(s.tokens_reasoning, 0)" : "0"
  const cacheRead = columns.has("tokens_cache_read") ? "COALESCE(s.tokens_cache_read, 0)" : "0"
  const cacheWrite = columns.has("tokens_cache_write") ? "COALESCE(s.tokens_cache_write, 0)" : "0"
  const provider = columns.has("model") ? "json_extract(s.model, '$.providerID')" : "NULL"
  const model = columns.has("model") ? "json_extract(s.model, '$.id')" : "NULL"
  const updated = columns.has("time_updated")
    ? "COALESCE(s.time_updated, s.time_created, 0)"
    : "COALESCE(s.time_created, 0)"
  return `WITH RECURSIVE fam(root_id, id) AS (
       SELECT s.id, s.id FROM ${table} s WHERE s.parent_id IS NULL
       UNION ALL
       SELECT fam.root_id, c.id FROM ${table} c JOIN fam ON c.parent_id = fam.id
     )
     SELECT
       fam.root_id                                AS root_id,
       s.id                                       AS session_id,
       s.parent_id                                AS parent_id,
       COALESCE(s.cost, 0)                        AS cost,
       COALESCE(s.tokens_input, 0)                AS tokens_input,
       COALESCE(s.tokens_output, 0)               AS tokens_output,
       ${reasoning}                               AS tokens_reasoning,
       ${cacheRead}                               AS tokens_cache_read,
       ${cacheWrite}                              AS tokens_cache_write,
       ${provider}                                AS provider_id,
       ${model}                                   AS model_id,
       ${updated}                                 AS time_updated
     FROM fam
     JOIN ${table} s ON s.id = fam.id
     WHERE ${updated} > ?`
}

function familyModelBackfillSql(source: Source): string {
  if (source === "v2") {
    return `WITH RECURSIVE fam(root_id, id) AS (
         SELECT s.id, s.id FROM session_v2 s WHERE s.parent_id IS NULL
         UNION ALL
         SELECT fam.root_id, c.id FROM session_v2 c JOIN fam ON c.parent_id = fam.id
       )
       SELECT
         fam.root_id                                                        AS root_id,
         json_extract(m.data, '$.model.providerID')                         AS provider_id,
         json_extract(m.data, '$.model.id')                                 AS model_id,
         COALESCE(SUM(CAST(json_extract(m.data, '$.cost') AS REAL)), 0)     AS total_cost,
         COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.input') AS INTEGER)), 0)  AS total_input,
         COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.output') AS INTEGER)), 0) AS total_output,
         COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.cache.read') AS INTEGER)), 0)  AS total_cache_read,
         COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.cache.write') AS INTEGER)), 0) AS total_cache_write,
         COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.reasoning') AS INTEGER)), 0)   AS total_reasoning,
         COUNT(*)                                                           AS messages
       FROM session_message m
       JOIN fam ON m.session_id = fam.id
       WHERE m.type = 'assistant' AND m.time_created > ?
       GROUP BY fam.root_id, provider_id, model_id`
  }
  return `WITH RECURSIVE fam(root_id, id) AS (
       SELECT s.id, s.id FROM session s WHERE s.parent_id IS NULL
       UNION ALL
       SELECT fam.root_id, c.id FROM session c JOIN fam ON c.parent_id = fam.id
     )
     SELECT
       fam.root_id                                                        AS root_id,
       json_extract(m.data, '$.providerID')                               AS provider_id,
       json_extract(m.data, '$.modelID')                                  AS model_id,
       COALESCE(SUM(CAST(json_extract(m.data, '$.cost') AS REAL)), 0)     AS total_cost,
       COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.input') AS INTEGER)), 0)  AS total_input,
       COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.output') AS INTEGER)), 0) AS total_output,
       COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.cache.read') AS INTEGER)), 0)  AS total_cache_read,
       COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.cache.write') AS INTEGER)), 0) AS total_cache_write,
       COALESCE(SUM(CAST(json_extract(m.data, '$.tokens.reasoning') AS INTEGER)), 0)   AS total_reasoning,
       COUNT(*)                                                           AS messages
     FROM message m
     JOIN fam ON m.session_id = fam.id
     WHERE json_extract(m.data, '$.role') = 'assistant' AND m.time_created > ?
     GROUP BY fam.root_id, provider_id, model_id`
}

/**
 * Read every session (root + descendants) with its resolved family root.
 *
 * One recursive CTE over the whole session table. `since` filters the rows to
 * sessions whose activity stamp (`time_updated`, else `time_created`) is
 * strictly newer than the last seed, so an incremental pass only reads what
 * changed. Returns `{ error }` when no supported schema can answer; an empty
 * array when the database genuinely has no sessions. Read-only, no JavaScript
 * JSON parsing.
 */
export function queryFamilySessionUsageBackfill(
  dbOrPath: Database | string,
  since = 0,
): FamilySessionUsageBackfillRow[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    for (const source of sessionSources(db, schema)) {
      try {
        const rows = db.query(familySessionUsageBackfillSql(db, source)).all(since) as Array<{
          root_id: string
          session_id: string
          parent_id: string | null
          cost: number | null
          tokens_input: number | null
          tokens_output: number | null
          tokens_reasoning: number | null
          tokens_cache_read: number | null
          tokens_cache_write: number | null
          provider_id: string | null
          model_id: string | null
          time_updated: number | null
        }>
        if (!rows || rows.length === 0) continue
        return rows.map((row) => ({
          sessionID: row.session_id,
          parentID: row.parent_id ?? null,
          rootID: row.root_id,
          cost: row.cost ?? 0,
          tokensInput: row.tokens_input ?? 0,
          tokensOutput: row.tokens_output ?? 0,
          tokensReasoning: row.tokens_reasoning ?? 0,
          tokensCacheRead: row.tokens_cache_read ?? 0,
          tokensCacheWrite: row.tokens_cache_write ?? 0,
          providerID: row.provider_id ?? null,
          modelID: row.model_id ?? null,
          timeUpdated: row.time_updated ?? 0,
        }))
      } catch {
        // Unsupported/missing table for this source → try the next candidate.
      }
    }
    return []
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

/**
 * Read every family's per-provider/model assistant-message aggregate.
 *
 * One recursive CTE plus a single `GROUP BY` over the message table, restricted
 * to messages newer than `since` (incremental seeding). Returns `{ error }`
 * when no supported schema can answer; an empty array when there is no
 * assistant usage. Read-only, SQL-side JSON extraction only.
 */
export function queryFamilyModelBackfill(
  dbOrPath: Database | string,
  since = 0,
): FamilyModelBackfillRow[] | { error: string } {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    for (const source of messageSources(db, schema)) {
      try {
        const rows = db.query(familyModelBackfillSql(source)).all(since) as Array<{
          root_id: string
          provider_id: string | null
          model_id: string | null
          total_cost: number | null
          total_input: number | null
          total_output: number | null
          total_cache_read: number | null
          total_cache_write: number | null
          total_reasoning: number | null
          messages: number | null
        }>
        if (!rows || rows.length === 0) continue
        return rows.map((row) => ({
          rootID: row.root_id,
          providerID: row.provider_id ?? null,
          modelID: row.model_id ?? null,
          cost: row.total_cost ?? 0,
          tokensInput: row.total_input ?? 0,
          tokensOutput: row.total_output ?? 0,
          tokensReasoning: row.total_reasoning ?? 0,
          tokensCacheRead: row.total_cache_read ?? 0,
          tokensCacheWrite: row.total_cache_write ?? 0,
          messages: row.messages ?? 0,
        }))
      } catch {
        // Unsupported/missing table for this source → try the next candidate.
      }
    }
    return []
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    closeDb(db, ownConnection)
  }
}

/**
 * Newest session activity stamp (`time_updated`, else `time_created`).
 *
 * Used by the plugin-side aggregate cache to decide whether its last one-pass
 * backfill still covers the host database. Read-only; `null` when no supported
 * session table is available.
 */
export function queryLatestSessionTimestamp(dbOrPath: Database | string): number | null {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection

    const schema = detectUsageSchema(db)
    for (const source of sessionSources(db, schema)) {
      const table = source === "v2" ? "session_v2" : "session"
      const columns = tableColumns(db, table)
      const column = columns.has("time_updated") ? "time_updated" : "time_created"
      try {
        const row = db
          .query(`SELECT MAX(${column}) AS latest FROM ${table}`)
          .get() as { latest: number | null } | undefined
        if (row?.latest != null) return row.latest
      } catch {
        // Unsupported/missing table for this source → try the next candidate.
      }
    }
    return null
  } catch {
    return null
  } finally {
    closeDb(db, ownConnection)
  }
}

/**
 * Tier 1 system-token source: read the full assembled system baseline that the
 * V2 native runner persists to `session_context_epoch.baseline` on every turn
 * (written by `packages/core/src/session/context-epoch.ts`). Returns the raw
 * baseline string, or `null` if the table is empty for this session (V1 / AI
 * SDK path) or the table does not exist.
 *
 * The caller is responsible for tokenising the returned text (char/4).
 */
export function loadBaseline(dbOrPath: Database | string, sessionID: string): string | null {
  let db: Database | null = null
  let ownConnection = false
  try {
    const conn = openDb(dbOrPath)
    db = conn.db
    ownConnection = conn.ownConnection
    // Guard against older OpenCode builds that lack the table.
    const table = db
      .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='session_context_epoch'`)
      .get() as { name: string } | undefined
    if (!table) return null
    log("loadBaseline: session_context_epoch table exists, checking for session", sessionID)
    const row = db
      .query(`SELECT baseline FROM session_context_epoch WHERE session_id = ?`)
      .get(sessionID) as { baseline: string } | undefined
    log("loadBaseline: query result for session", sessionID, ":", row ? `baseline length=${row.baseline.length}` : "NOT FOUND")
    if (DEBUG) {
      try {
        const sessionRow = db.query(`SELECT version FROM session WHERE id = ?`).get(sessionID) as { version: string } | undefined
        log("loadBaseline: session version:", sessionRow?.version ?? "UNKNOWN")
      } catch { /* ignore */ }
      try {
        const countRow = db.query(`SELECT count(*) as c FROM session_context_epoch`).get() as { c: number } | undefined
        log("loadBaseline: total session_context_epoch rows:", countRow?.c ?? 0)
      } catch { /* ignore */ }
    }
    if (!row || typeof row.baseline !== "string" || row.baseline.length === 0) return null
    return row.baseline
  } catch {
    return null
  } finally {
    closeDb(db, ownConnection)
  }
}
