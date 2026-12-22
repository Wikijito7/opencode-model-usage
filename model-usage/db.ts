import { Database } from "bun:sqlite"
import type { ModelUsage, UsageRow, UsageData } from "./types"
import { modelTokenTotal } from "./helpers/models"
import { V2_USAGE_COMPONENTS } from "./helpers/usage-accounting"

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
  /** Total in the view's requested token basis. */
  tokens: number
  subagentCount: number
  timeCreated: number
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
/** Borrowed handles stay open; handles opened here are always read-only. */
function withReadDb<T, F>(dbOrPath: Database | string, read: (db: Database) => T, onError: (error: unknown) => F): T | F {
  let owned: Database | undefined
  try {
    if (typeof dbOrPath !== "string") return read(dbOrPath)
    owned = new Database(dbOrPath, { readonly: true })
    return read(owned)
  } catch (error) {
    return onError(error)
  } finally {
    try { owned?.close() } catch { /* Preserve the original query outcome. */ }
  }
}

function queryError(error: unknown): { error: string } {
  return { error: error instanceof Error ? error.message : String(error) }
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
function topSessionsSql(db: Database, source: Source, orderBy: string, tokenTotal: string): string {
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
        (${tokenTotal}) AS tokens,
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
 * @param sort - order by family cost or the displayed family token total.
 * @param basis - v2 shares the sidebar basis; v1 keeps the legacy total.
 * @returns `{ sessions: TopSession[] }` on success, or `{ error: string }` on
 *   failure.
 */
export function queryTopSessions(
  dbOrPath: Database | string,
  startMs: number,
  endMs: number,
  sort: "cost" | "tokens",
  basis: "v1" | "v2" = "v1",
): { sessions: TopSession[] } | { error: string } {
  return withReadDb(dbOrPath, (db) => {
    const column = { input: "tokens_input", output: "tokens_output", cacheWrite: "tokens_cache_write", reasoning: "tokens_reasoning" }
    const total = basis === "v2"
      ? V2_USAGE_COMPONENTS.map((part) => `COALESCE(family.${column[part]}, 0)`).join(" + ")
      : "family.tokens_input + family.tokens_output + family.tokens_cache_read + family.tokens_cache_write"
    const orderBy = sort === "cost" ? "family.cost" : "tokens"
    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<TopSession>(
      db,
      sessionSources(db, schema),
      (source) => topSessionsSql(db, source, orderBy, total),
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
  }, queryError)
}

export function fetchRootSessionTimestamps(dbOrPath: Database | string, startMs: number, endMs: number): number[] | { error: string } {
  return withReadDb(dbOrPath, (db) => {
    const schema = detectUsageSchema(db)
    const rows = firstNonEmpty<{ time_created: number }>(
      db,
      sessionSources(db, schema),
      rootSessionTimestampsSql,
      [startMs, endMs],
    )

    return (rows ?? []).map((r) => r.time_created)
  }, queryError)
}

export function queryUsage(dbOrPath: Database | string, startMs: number, endMs: number): UsageData | { error: string } {
  return withReadDb(dbOrPath, (db) => {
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
  }, queryError)
}

export function fetchRawRows(dbOrPath: Database | string, startMs: number, endMs: number): RawUsageRow[] | { error: string } {
  return withReadDb(dbOrPath, (db) => {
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
  }, queryError)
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
  return withReadDb(dbOrPath, (db) => {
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
  }, queryError)
}

export function getEarliestUsageDate(dbOrPath: Database | string): number | null {
  return withReadDb(dbOrPath, (db) => {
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
  }, () => null)
}
