/**
 * model-usage — v2 sidebar aggregate store (plugin-side SQLite).
 *
 * The sidebar's totals used to come from OpenCode's own SQLite database on
 * every refresh: a recursive CTE over the whole session family plus a
 * `json_extract` walk over every assistant message in it. That is accurate but
 * expensive, and it blocks/polls the TUI thread on large families.
 *
 * This module owns a small **plugin-side** SQLite database that stores only the
 * numbers the sidebar needs, already summed:
 *
 *   - `family_totals`  — one row per root session (cost + token columns)
 *   - `family_models`  — one row per root/provider/model (for the cost split)
 *   - `session_usage`  — one row per session (cumulative usage snapshot)
 *   - `session_roots`  — session → parent edge, used to resolve the family root
 *   - `aggregate_meta` — schema/backfill version
 *
 * Maintenance is incremental: the TUI subscribes to host session/message
 * events (`session.created`, `session.step.started`, `session.usage.updated`,
 * `session.deleted`). `session.usage.updated` carries the session's *cumulative*
 * usage, so a delta against the stored snapshot is applied to the family's
 * aggregate. Replays therefore produce a zero delta and cannot double count.
 * The model attribution comes from the latest `session.step.started` for that
 * session (cumulative usage has no model field).
 *
 * The first time the cache is used it is seeded from OpenCode's own database
 * (`queryFamilySessionUsageBackfill` + `queryFamilyModelBackfill`): SQLite does
 * the grouping, no JavaScript ever parses a message history. That seeding runs
 * off the TUI thread (the family worker owns it) and is incremental afterwards:
 * a later pass only reads sessions/messages newer than the stored
 * `backfill_at` stamp, so a restart never re-scans the whole history. After the
 * initial seed the aggregate tables are maintained by events only.
 *
 * The file lives **outside the watched plugins directory** (default:
 * `$XDG_CACHE_HOME/opencode/model-usage/sidebar-aggregates.db`), because writing
 * runtime state into a plugin directory makes OpenCode re-reconcile/re-activate
 * the plugin on every write.
 *
 * Host-free by design: this module imports `bun:sqlite`/`node:*` and the pure
 * data types only. It never imports `@opencode/plugin` or SolidJS, and it is
 * opt-in (`enableSidebarAggregates`) so tests and non-TUI consumers never touch
 * a developer's real cache.
 */

import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { Database } from "bun:sqlite"
import { openUsageDatabase } from "./backend"
import {
  queryFamilyModelBackfill,
  queryFamilySessionUsageBackfill,
  queryLatestSessionTimestamp,
  type FamilyModelBackfillRow,
  type FamilySessionUsageBackfillRow,
} from "../db"
import type { FamilyModelUsage, FamilyTotals } from "../db"
import type { FamilyUsageSnapshot } from "./family-data"

/** Version of the plugin-side schema + aggregation semantics. */
export const SIDEBAR_AGGREGATES_VERSION = 1

/** How many model rows the sidebar breakdown query reads. */
export const SIDEBAR_BREAKDOWN_LIMIT = 4

/** Structural model reference carried by `session.step.started`. */
export interface AggregateModelRef {
  readonly id?: string
  readonly providerID?: string
}

/** Options for {@link enableSidebarAggregates}. */
export interface SidebarAggregatesOptions {
  /** Override the database file (isolated profile / tests). */
  dbPath?: string
  /**
   * Fallback root resolver, used only when the session→parent map has no edge
   * for a session (e.g. a `session.created` event was missed). The TUI passes
   * `context.data.session.root`.
   */
  resolveRoot?: (sessionID: string) => string
}

/** A snapshot read from the aggregate database. */
export interface FamilyAggregate {
  snapshot: FamilyUsageSnapshot
  /** Wall-clock stamp of the latest aggregate update. */
  updated: number
}

// ─── Module-private state ────────────────────────────────────────────────────

let enabled = false
let dbPathOverride: string | null = null
let resolveRootOverride: ((sessionID: string) => string) | null = null
let database: Database | null = null

/** session → parent session (null for a root), lazily loaded from `session_roots`. */
const parentCache = new Map<string, string | null>()

/** Latest model seen for a session, used to attribute cumulative usage deltas. */
const currentModels = new Map<string, AggregateModelRef>()

interface UsageValues {
  cost: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

interface SessionUsageRecord extends UsageValues {
  sessionID: string
  rootID: string
  providerID: string | null
  modelID: string | null
}

// ─── Public configuration ────────────────────────────────────────────────────

/** Directory for plugin-side runtime caches (outside the watched plugins dir). */
export function sidebarAggregatesDir(): string {
  const xdg = process.env.XDG_CACHE_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, "opencode", "model-usage")
  return join(homedir(), ".cache", "opencode", "model-usage")
}

/** Resolved aggregate database path (honours an {@link enableSidebarAggregates} override). */
export function sidebarAggregatesFilePath(): string {
  return dbPathOverride ?? join(sidebarAggregatesDir(), "sidebar-aggregates.db")
}

/**
 * Opt in to the aggregate database. Called once by the v2 TUI entrypoint.
 *
 * Switching to a different database closes the current handle and clears the
 * in-memory caches so one profile's totals cannot leak into another. The file
 * is opened lazily; nothing touches the filesystem until the first read/write.
 */
export function enableSidebarAggregates(options: SidebarAggregatesOptions = {}): void {
  const next = options.dbPath ?? null
  if (enabled && next !== dbPathOverride) closeDatabase()
  dbPathOverride = next
  resolveRootOverride = options.resolveRoot ?? null
  enabled = true
}

/** Turn the aggregate store off and forget everything loaded (tests / reload). */
export function disableSidebarAggregates(): void {
  enabled = false
  closeDatabase()
  resolveRootOverride = null
}

/** Whether the aggregate database is currently enabled. */
export function isSidebarAggregatesEnabled(): boolean {
  return enabled
}

/** Flush/close the handle (orderly shutdown / tests). Safe to call repeatedly. */
export function closeSidebarAggregates(): void {
  closeDatabase()
}

function closeDatabase(): void {
  const current = database
  database = null
  parentCache.clear()
  currentModels.clear()
  try {
    current?.close()
  } catch {
    // Already closed.
  }
}

// ─── Schema ─────────────────────────────────────────────────────────────────

function schemaSql(): string {
  return `
    CREATE TABLE IF NOT EXISTS aggregate_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_roots (
      session_id TEXT PRIMARY KEY,
      parent_id  TEXT
    );

    CREATE TABLE IF NOT EXISTS session_usage (
      session_id         TEXT PRIMARY KEY,
      root_id            TEXT NOT NULL,
      provider           TEXT,
      model              TEXT,
      cost               REAL NOT NULL DEFAULT 0,
      tokens_input       INTEGER NOT NULL DEFAULT 0,
      tokens_output      INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning   INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      updated            INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_session_usage_root ON session_usage(root_id);

    CREATE TABLE IF NOT EXISTS family_totals (
      root_id            TEXT PRIMARY KEY,
      sessions           INTEGER NOT NULL DEFAULT 0,
      cost               REAL NOT NULL DEFAULT 0,
      tokens_input       INTEGER NOT NULL DEFAULT 0,
      tokens_output      INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning   INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      updated            INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS family_models (
      root_id            TEXT NOT NULL,
      provider           TEXT NOT NULL DEFAULT '',
      model              TEXT NOT NULL DEFAULT '',
      cost               REAL NOT NULL DEFAULT 0,
      tokens_input       INTEGER NOT NULL DEFAULT 0,
      tokens_output      INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning   INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read  INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      messages           INTEGER NOT NULL DEFAULT 0,
      updated            INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (root_id, provider, model)
    );
  `
}

function dropTables(db: Database): void {
  db.exec(`
    DROP TABLE IF EXISTS aggregate_meta;
    DROP TABLE IF EXISTS session_roots;
    DROP TABLE IF EXISTS session_usage;
    DROP TABLE IF EXISTS family_totals;
    DROP TABLE IF EXISTS family_models;
  `)
}

function openDatabase(): Database {
  if (database) return database

  const path = sidebarAggregatesFilePath()
  mkdirSync(dirname(path), { recursive: true })

  // Declared outside the `try` so the catch can always close the handle: a
  // block-scoped binding would be out of reach there and leak the descriptor.
  let db: Database | null = null
  try {
    db = new Database(path)
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA busy_timeout = 2000")
    db.exec("PRAGMA synchronous = NORMAL")

    const versionTable = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'aggregate_meta'")
      .get() as { name?: string } | undefined
    if (versionTable) {
      const stored = db
        .query("SELECT value FROM aggregate_meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined
      if (Number(stored?.value) !== SIDEBAR_AGGREGATES_VERSION) dropTables(db)
    }

    db.exec(schemaSql())
    db.query(
      "INSERT INTO aggregate_meta (key, value) VALUES ('schema_version', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(SIDEBAR_AGGREGATES_VERSION))
  } catch (err) {
    try { db?.close() } catch { /* already closed */ }
    throw err
  }

  database = db!
  return database
}

// ─── Small helpers ──────────────────────────────────────────────────────────

function toNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Token columns are stored as integers; cost stays a REAL. */
function toInt(value: unknown): number {
  return Math.max(0, Math.round(toNumber(value)))
}

function normalizeUsage(cost: unknown, tokens: unknown): UsageValues {
  const source = tokens && typeof tokens === "object" ? (tokens as Record<string, unknown>) : {}
  const cache =
    source.cache && typeof source.cache === "object"
      ? (source.cache as Record<string, unknown>)
      : {}
  return {
    cost: Math.max(0, toNumber(cost)),
    input: toInt(source.input),
    output: toInt(source.output),
    reasoning: toInt(source.reasoning),
    cacheRead: toInt(cache.read),
    cacheWrite: toInt(cache.write),
  }
}

function subtractUsage(next: UsageValues, previous: UsageValues): UsageValues {
  return {
    cost: next.cost - previous.cost,
    input: next.input - previous.input,
    output: next.output - previous.output,
    reasoning: next.reasoning - previous.reasoning,
    cacheRead: next.cacheRead - previous.cacheRead,
    cacheWrite: next.cacheWrite - previous.cacheWrite,
  }
}

function negateUsage(value: UsageValues): UsageValues {
  return {
    cost: -value.cost,
    input: -value.input,
    output: -value.output,
    reasoning: -value.reasoning,
    cacheRead: -value.cacheRead,
    cacheWrite: -value.cacheWrite,
  }
}

function isZeroUsage(value: UsageValues): boolean {
  return (
    value.cost === 0 &&
    value.input === 0 &&
    value.output === 0 &&
    value.reasoning === 0 &&
    value.cacheRead === 0 &&
    value.cacheWrite === 0
  )
}

function readSessionUsage(db: Database, sessionID: string): SessionUsageRecord | null {
  const row = db
    .query(
      `SELECT session_id, root_id, provider, model, cost, tokens_input, tokens_output,
              tokens_reasoning, tokens_cache_read, tokens_cache_write
         FROM session_usage
        WHERE session_id = ?`,
    )
    .get(sessionID) as
    | {
        session_id: string
        root_id: string
        provider: string | null
        model: string | null
        cost: number | null
        tokens_input: number | null
        tokens_output: number | null
        tokens_reasoning: number | null
        tokens_cache_read: number | null
        tokens_cache_write: number | null
      }
    | undefined
  if (!row) return null
  return {
    sessionID: row.session_id,
    rootID: row.root_id,
    providerID: row.provider ?? null,
    modelID: row.model ?? null,
    cost: row.cost ?? 0,
    input: row.tokens_input ?? 0,
    output: row.tokens_output ?? 0,
    reasoning: row.tokens_reasoning ?? 0,
    cacheRead: row.tokens_cache_read ?? 0,
    cacheWrite: row.tokens_cache_write ?? 0,
  }
}

function upsertSessionUsage(
  db: Database,
  sessionID: string,
  rootID: string,
  providerID: string | null,
  modelID: string | null,
  usage: UsageValues,
  updated: number,
): void {
  db.query(
    `INSERT INTO session_usage (
       session_id, root_id, provider, model, cost, tokens_input, tokens_output,
       tokens_reasoning, tokens_cache_read, tokens_cache_write, updated
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       root_id            = excluded.root_id,
       provider           = excluded.provider,
       model              = excluded.model,
       cost               = excluded.cost,
       tokens_input       = excluded.tokens_input,
       tokens_output      = excluded.tokens_output,
       tokens_reasoning   = excluded.tokens_reasoning,
       tokens_cache_read  = excluded.tokens_cache_read,
       tokens_cache_write = excluded.tokens_cache_write,
       updated            = excluded.updated`,
  ).run(
    sessionID,
    rootID,
    providerID,
    modelID,
    usage.cost,
    usage.input,
    usage.output,
    usage.reasoning,
    usage.cacheRead,
    usage.cacheWrite,
    updated,
  )
}

function upsertModelUsage(
  db: Database,
  rootID: string,
  providerID: string | null,
  modelID: string | null,
  delta: UsageValues,
  messageDelta: number,
  updated: number,
): void {
  db.query(
    `INSERT INTO family_models (
       root_id, provider, model, cost, tokens_input, tokens_output,
       tokens_reasoning, tokens_cache_read, tokens_cache_write, messages, updated
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(root_id, provider, model) DO UPDATE SET
       cost               = MAX(0, family_models.cost + excluded.cost),
       tokens_input       = MAX(0, family_models.tokens_input + excluded.tokens_input),
       tokens_output      = MAX(0, family_models.tokens_output + excluded.tokens_output),
       tokens_reasoning   = MAX(0, family_models.tokens_reasoning + excluded.tokens_reasoning),
       tokens_cache_read  = MAX(0, family_models.tokens_cache_read + excluded.tokens_cache_read),
       tokens_cache_write = MAX(0, family_models.tokens_cache_write + excluded.tokens_cache_write),
       messages           = MAX(0, family_models.messages + excluded.messages),
       updated            = excluded.updated`,
  ).run(
    rootID,
    providerID ?? "",
    modelID ?? "",
    delta.cost,
    delta.input,
    delta.output,
    delta.reasoning,
    delta.cacheRead,
    delta.cacheWrite,
    messageDelta,
    updated,
  )
}

function recomputeFamilyTotals(db: Database, rootID: string, updated: number): void {
  const row = db
    .query(
      `SELECT COUNT(*) AS sessions,
              COALESCE(SUM(cost), 0)               AS cost,
              COALESCE(SUM(tokens_input), 0)       AS tokens_input,
              COALESCE(SUM(tokens_output), 0)      AS tokens_output,
              COALESCE(SUM(tokens_reasoning), 0)   AS tokens_reasoning,
              COALESCE(SUM(tokens_cache_read), 0)  AS tokens_cache_read,
              COALESCE(SUM(tokens_cache_write), 0) AS tokens_cache_write
         FROM session_usage
        WHERE root_id = ?`,
    )
    .get(rootID) as
    | {
        sessions: number
        cost: number
        tokens_input: number
        tokens_output: number
        tokens_reasoning: number
        tokens_cache_read: number
        tokens_cache_write: number
      }
    | undefined

  if (!row || row.sessions === 0) {
    db.query("DELETE FROM family_totals WHERE root_id = ?").run(rootID)
    return
  }

  db.query(
    `INSERT INTO family_totals (
       root_id, sessions, cost, tokens_input, tokens_output,
       tokens_reasoning, tokens_cache_read, tokens_cache_write, updated
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(root_id) DO UPDATE SET
       sessions           = excluded.sessions,
       cost               = excluded.cost,
       tokens_input       = excluded.tokens_input,
       tokens_output      = excluded.tokens_output,
       tokens_reasoning   = excluded.tokens_reasoning,
       tokens_cache_read  = excluded.tokens_cache_read,
       tokens_cache_write = excluded.tokens_cache_write,
       updated            = excluded.updated`,
  ).run(
    rootID,
    row.sessions,
    row.cost,
    row.tokens_input,
    row.tokens_output,
    row.tokens_reasoning,
    row.tokens_cache_read,
    row.tokens_cache_write,
    updated,
  )
}

function parentOf(db: Database, sessionID: string): string | null {
  if (parentCache.has(sessionID)) return parentCache.get(sessionID) ?? null
  const row = db
    .query("SELECT parent_id FROM session_roots WHERE session_id = ?")
    .get(sessionID) as { parent_id: string | null } | undefined
  const parent = row?.parent_id ?? null
  parentCache.set(sessionID, parent)
  return parent
}

function resolveRoot(db: Database, sessionID: string): string {
  let current = sessionID
  const seen = new Set<string>([current])
  while (true) {
    const parent = parentOf(db, current)
    if (!parent || seen.has(parent)) break
    seen.add(parent)
    current = parent
  }

  // The parent map is authoritative for sessions created while this process was
  // running (and for the backfilled history). If an edge is missing, ask the
  // host resolver so a family is never split into two roots.
  if (current === sessionID && resolveRootOverride) {
    try {
      const resolved = resolveRootOverride(sessionID)
      if (resolved) return resolved
    } catch {
      // Fall through to the session id.
    }
  }
  return current
}

// ─── Event-driven maintenance ───────────────────────────────────────────────

/**
 * Record a session's parent edge (from `session.created`). Roots pass `null`.
 * Best effort: never throws into the event loop.
 */
export function recordSessionCreated(sessionID: string, parentID?: string | null): void {
  if (!enabled || !sessionID) return
  try {
    const db = openDatabase()
    db.query(
      `INSERT INTO session_roots (session_id, parent_id) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET parent_id = excluded.parent_id`,
    ).run(sessionID, parentID ?? null)
    parentCache.set(sessionID, parentID ?? null)
  } catch {
    // Aggregate maintenance must never surface as a host error.
  }
}

/**
 * Remember the model of the session's current step (`session.step.started`).
 *
 * `session.usage.updated` reports cumulative token/cost totals without a model,
 * so the next delta is attributed to the most recent step's model. If a usage
 * row already exists its stored attribution is updated too, so a process
 * restart keeps the last known model with the cached totals.
 */
export function recordStepModel(
  sessionID: string,
  model: AggregateModelRef | null | undefined,
): void {
  if (!enabled || !sessionID || !model) return
  const providerID = model.providerID ?? null
  const modelID = model.id ?? null
  if (!providerID && !modelID) return

  const known = currentModels.get(sessionID)
  if (
    known &&
    (known.providerID ?? null) === providerID &&
    (known.id ?? null) === modelID
  ) {
    // Same model as the previous step: no write needed, the stored attribution
    // is already current.
    return
  }

  currentModels.set(sessionID, { providerID: providerID ?? undefined, id: modelID ?? undefined })
  try {
    const db = openDatabase()
    db.query("UPDATE session_usage SET provider = ?, model = ? WHERE session_id = ?").run(
      providerID,
      modelID,
      sessionID,
    )
  } catch {
    // The in-memory map still lets the next usage delta attribute the model.
  }
}

/**
 * Apply a cumulative session usage snapshot (`session.usage.updated`).
 *
 * Stores the snapshot, applies the delta against the previous one to the
 * family's model split, then recomputes the family totals from the per-session
 * rows. Replayed events (same cumulative values) produce a zero delta.
 */
export function recordSessionUsage(
  sessionID: string,
  cost: unknown,
  tokens: unknown,
): void {
  if (!enabled || !sessionID) return

  try {
    const db = openDatabase()
    const rootID = resolveRoot(db, sessionID)
    const previous = readSessionUsage(db, sessionID)
    const next = normalizeUsage(cost, tokens)

    const remembered = currentModels.get(sessionID)
    const providerID = previous?.providerID ?? remembered?.providerID ?? null
    const modelID = previous?.modelID ?? remembered?.id ?? null
    const now = Date.now()

    const apply = db.transaction(() => {
      if (previous && previous.rootID !== rootID) {
        // The session was re-parented (or its parent was learned late): move
        // its whole contribution instead of just the new delta.
        const oldUsage: UsageValues = previous
        upsertModelUsage(db, previous.rootID, previous.providerID, previous.modelID, negateUsage(oldUsage), 0, now)
        upsertModelUsage(db, rootID, providerID, modelID, next, 0, now)
        upsertSessionUsage(db, sessionID, rootID, providerID, modelID, next, now)
        recomputeFamilyTotals(db, previous.rootID, now)
      } else {
        const delta = previous ? subtractUsage(next, previous) : next
        if (!isZeroUsage(delta)) upsertModelUsage(db, rootID, providerID, modelID, delta, 0, now)
        upsertSessionUsage(db, sessionID, rootID, providerID, modelID, next, now)
      }
      recomputeFamilyTotals(db, rootID, now)
    })
    apply()
  } catch {
    // Best effort; the next cumulative event (or a backfill) repairs the totals.
  }
}

/**
 * Drop a deleted session's contribution (`session.deleted`) and recompute the
 * family it belonged to. Best effort.
 */
export function forgetSession(sessionID: string): void {
  if (!enabled || !sessionID) return
  try {
    const db = openDatabase()
    const previous = readSessionUsage(db, sessionID)
    parentCache.delete(sessionID)
    currentModels.delete(sessionID)
    const apply = db.transaction(() => {
      db.query("DELETE FROM session_usage WHERE session_id = ?").run(sessionID)
      db.query("DELETE FROM session_roots WHERE session_id = ?").run(sessionID)
      if (previous) {
        upsertModelUsage(
          db,
          previous.rootID,
          previous.providerID,
          previous.modelID,
          negateUsage(previous),
          0,
          Date.now(),
        )
        recomputeFamilyTotals(db, previous.rootID, Date.now())
      }
    })
    apply()
  } catch {
    // Best effort.
  }
}

// ─── Backfill ───────────────────────────────────────────────────────────────

interface BackfillHostRows {
  sessions: FamilySessionUsageBackfillRow[]
  models: FamilyModelBackfillRow[]
}

function readHostBackfillRows(hostDbPath: string | undefined, since: number): BackfillHostRows | null {
  const { db } = openUsageDatabase(hostDbPath)
  if (!db) return null
  try {
    const sessions = queryFamilySessionUsageBackfill(db, since)
    if ("error" in sessions) return null
    const models = queryFamilyModelBackfill(db, since)
    if ("error" in models) return null
    return { sessions, models }
  } catch {
    return null
  } finally {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
}

/**
 * Write one backfill pass into the aggregate database.
 *
 * A full pass (fresh cache / schema bump) replaces every table. An incremental
 * pass only receives rows newer than `backfill_at`, so it upserts the session
 * snapshots, *adds* the new message deltas to `family_models`, and recomputes
 * the totals of the families it touched. Both paths derive `family_totals` from
 * `session_usage`, so the two can never disagree.
 */
function writeBackfill(
  db: Database,
  rows: BackfillHostRows,
  now: number,
  incremental: boolean,
): void {
  const sessionRoot = db.query(
    `INSERT INTO session_roots (session_id, parent_id) VALUES (?, ?)
     ON CONFLICT(session_id) DO UPDATE SET parent_id = excluded.parent_id`,
  )
  const sessionUsage = db.query(
    incremental
      ? `INSERT INTO session_usage (
           session_id, root_id, provider, model, cost, tokens_input, tokens_output,
           tokens_reasoning, tokens_cache_read, tokens_cache_write, updated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           root_id            = excluded.root_id,
           provider           = COALESCE(excluded.provider, session_usage.provider),
           model              = COALESCE(excluded.model, session_usage.model),
           cost               = excluded.cost,
           tokens_input       = excluded.tokens_input,
           tokens_output      = excluded.tokens_output,
           tokens_reasoning   = excluded.tokens_reasoning,
           tokens_cache_read  = excluded.tokens_cache_read,
           tokens_cache_write = excluded.tokens_cache_write,
           updated            = excluded.updated`
      : `INSERT INTO session_usage (
           session_id, root_id, provider, model, cost, tokens_input, tokens_output,
           tokens_reasoning, tokens_cache_read, tokens_cache_write, updated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const familyModel = db.query(
    incremental
      ? `INSERT INTO family_models (
           root_id, provider, model, cost, tokens_input, tokens_output,
           tokens_reasoning, tokens_cache_read, tokens_cache_write, messages, updated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(root_id, provider, model) DO UPDATE SET
           cost               = MAX(0, family_models.cost + excluded.cost),
           tokens_input       = MAX(0, family_models.tokens_input + excluded.tokens_input),
           tokens_output      = MAX(0, family_models.tokens_output + excluded.tokens_output),
           tokens_reasoning   = MAX(0, family_models.tokens_reasoning + excluded.tokens_reasoning),
           tokens_cache_read  = MAX(0, family_models.tokens_cache_read + excluded.tokens_cache_read),
           tokens_cache_write = MAX(0, family_models.tokens_cache_write + excluded.tokens_cache_write),
           messages           = MAX(0, family_models.messages + excluded.messages),
           updated            = excluded.updated`
      : `INSERT INTO family_models (
           root_id, provider, model, cost, tokens_input, tokens_output,
           tokens_reasoning, tokens_cache_read, tokens_cache_write, messages, updated
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  for (const row of rows.sessions) {
    sessionRoot.run(row.sessionID, row.parentID)
    sessionUsage.run(
      row.sessionID,
      row.rootID,
      row.providerID,
      row.modelID,
      row.cost,
      row.tokensInput,
      row.tokensOutput,
      row.tokensReasoning,
      row.tokensCacheRead,
      row.tokensCacheWrite,
      row.timeUpdated || now,
    )
  }

  for (const row of rows.models) {
    familyModel.run(
      row.rootID,
      row.providerID ?? "",
      row.modelID ?? "",
      row.cost,
      row.tokensInput,
      row.tokensOutput,
      row.tokensReasoning,
      row.tokensCacheRead,
      row.tokensCacheWrite,
      row.messages,
      now,
    )
  }

  if (incremental) {
    // Only the families this pass touched can have changed; recomputing them
    // from `session_usage` is a handful of index lookups, not a full scan.
    const touched = new Set<string>()
    for (const row of rows.sessions) touched.add(row.rootID)
    for (const row of rows.models) touched.add(row.rootID)
    for (const rootID of touched) recomputeFamilyTotals(db, rootID, now)
    return
  }

  // Full pass: rebuild every family's totals from the per-session rows.
  db.query(
    `INSERT INTO family_totals (
       root_id, sessions, cost, tokens_input, tokens_output,
       tokens_reasoning, tokens_cache_read, tokens_cache_write, updated
     )
     SELECT root_id, COUNT(*), COALESCE(SUM(cost), 0),
            COALESCE(SUM(tokens_input), 0), COALESCE(SUM(tokens_output), 0),
            COALESCE(SUM(tokens_reasoning), 0), COALESCE(SUM(tokens_cache_read), 0),
            COALESCE(SUM(tokens_cache_write), 0), ?
       FROM session_usage
      GROUP BY root_id`,
  ).run(now)
}

/**
 * Seed/refresh the aggregate database from OpenCode's database.
 *
 * The first pass (or a schema bump) reads the whole history; every later pass
 * is incremental: it only reads sessions/messages newer than the stored
 * `backfill_at` stamp, and is skipped entirely when the host has not moved.
 * Callers run this off the TUI thread (the family worker owns the seeding), so
 * the read-only host pass can never stall setup or paint.
 *
 * Returns `true` when the cache is ready (already seeded, just seeded, or
 * updated) and `false` when the host database is unavailable/unsupported
 * (callers keep using the normal family path).
 */
export function warmSidebarAggregates(hostDbPath?: string): boolean {
  if (!enabled) return false

  try {
    const db = openDatabase()
    const version = db
      .query("SELECT value FROM aggregate_meta WHERE key = 'backfill_version'")
      .get() as { value?: string } | undefined
    const backfilledAt = db
      .query("SELECT value FROM aggregate_meta WHERE key = 'backfill_at'")
      .get() as { value?: string } | undefined

    const previousStamp = backfilledAt?.value != null ? Number(backfilledAt.value) : null
    const incremental =
      Number(version?.value) === SIDEBAR_AGGREGATES_VERSION &&
      previousStamp !== null &&
      Number.isFinite(previousStamp)

    // Freshness gate: a restart only re-scans when the host actually moved on.
    const hostLatest = queryLatestSessionTimestamp(hostDbPath)
    if (incremental && (hostLatest === null || hostLatest <= previousStamp!)) return true

    const since = incremental ? previousStamp! : 0
    const rows = readHostBackfillRows(hostDbPath, since)
    if (!rows) return false

    const now = Date.now()
    // The stamp is a host timestamp (not wall clock) so the next incremental
    // WHERE can compare it directly against `time_updated`/`time_created`.
    let stamp = since
    for (const row of rows.sessions) {
      if (row.timeUpdated > stamp) stamp = row.timeUpdated
    }
    if (hostLatest !== null && hostLatest > stamp) stamp = hostLatest
    if (stamp <= 0) stamp = now

    const apply = db.transaction(() => {
      if (!incremental) {
        db.exec("DELETE FROM family_models")
        db.exec("DELETE FROM family_totals")
        db.exec("DELETE FROM session_usage")
        db.exec("DELETE FROM session_roots")
      }
      writeBackfill(db, rows, now, incremental)
      const meta = db.query(
        "INSERT INTO aggregate_meta (key, value) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      meta.run("backfill_version", String(SIDEBAR_AGGREGATES_VERSION))
      meta.run("backfill_at", String(stamp))
    })
    apply()

    parentCache.clear()
    currentModels.clear()
    return true
  } catch {
    return false
  }
}

// ─── Sidebar read path ──────────────────────────────────────────────────────

/**
 * Read a family's pre-aggregated totals and its top model rows.
 *
 * Pure integer/real column reads — no `json_extract`, no message-history walk,
 * no `toLegacyMessages`. Returns `null` when the cache is disabled, the file
 * does not exist yet, the root has no aggregate, or any read fails, so callers
 * fall back to the normal host-database family path.
 *
 * The breakdown is capped at {@link SIDEBAR_BREAKDOWN_LIMIT} rows, ordered by
 * raw token total.
 */
export function loadFamilyAggregate(root: string): FamilyAggregate | null {
  if (!enabled || !root) return null

  try {
    // Do not create an empty database from the paint path: a missing file means
    // "not seeded yet", not "an empty family".
    if (!database && !existsSync(sidebarAggregatesFilePath())) return null

    const db = openDatabase()

    // Never serve a partially maintained cache: until the one-time host
    // backfill transaction commits, `family_totals` holds at most the sessions
    // this process has seen events for. The normal family path is the correct
    // answer in that window.
    const backfill = db
      .query("SELECT value FROM aggregate_meta WHERE key = 'backfill_version'")
      .get() as { value?: string } | undefined
    if (Number(backfill?.value) !== SIDEBAR_AGGREGATES_VERSION) return null

    const totals = db
      .query(
        `SELECT sessions, cost, tokens_input, tokens_output, tokens_reasoning,
                tokens_cache_read, tokens_cache_write, updated
           FROM family_totals
          WHERE root_id = ?`,
      )
      .get(root) as
      | {
          sessions: number
          cost: number
          tokens_input: number
          tokens_output: number
          tokens_reasoning: number
          tokens_cache_read: number
          tokens_cache_write: number
          updated: number
        }
      | undefined
    if (!totals) return null

    const rows = db
      .query(
        `SELECT provider, model, cost, tokens_input, tokens_output,
                tokens_reasoning, tokens_cache_read, tokens_cache_write, messages
           FROM family_models
          WHERE root_id = ?
          ORDER BY (tokens_input + tokens_output + tokens_cache_read + tokens_cache_write) DESC
          LIMIT ?`,
      )
      .all(root, SIDEBAR_BREAKDOWN_LIMIT) as Array<{
        provider: string
        model: string
        cost: number
        tokens_input: number
        tokens_output: number
        tokens_reasoning: number
        tokens_cache_read: number
        tokens_cache_write: number
        messages: number
      }>

    const breakdown: FamilyModelUsage[] = rows.map((row) => {
      const tokensInput = toInt(row.tokens_input)
      const tokensOutput = toInt(row.tokens_output)
      const tokensCacheRead = toInt(row.tokens_cache_read)
      const tokensCacheWrite = toInt(row.tokens_cache_write)
      return {
        providerID: row.provider === "" ? null : row.provider,
        modelID: row.model === "" ? null : row.model,
        cost: toNumber(row.cost),
        tokensInput,
        tokensOutput,
        tokensCacheRead,
        tokensCacheWrite,
        tokensReasoning: toInt(row.tokens_reasoning),
        tokens: tokensInput + tokensOutput + tokensCacheRead + tokensCacheWrite,
        messages: toInt(row.messages),
      }
    })

    const familyTotals: FamilyTotals = {
      sessionID: root,
      sessionCount: toInt(totals.sessions),
      cost: toNumber(totals.cost),
      tokensInput: toInt(totals.tokens_input),
      tokensOutput: toInt(totals.tokens_output),
      tokensReasoning: toInt(totals.tokens_reasoning),
      tokensCacheRead: toInt(totals.tokens_cache_read),
      tokensCacheWrite: toInt(totals.tokens_cache_write),
      tokens:
        toInt(totals.tokens_input) +
        toInt(totals.tokens_output) +
        toInt(totals.tokens_cache_read) +
        toInt(totals.tokens_cache_write),
    }

    return {
      snapshot: { totals: familyTotals, breakdown },
      updated: toNumber(totals.updated),
    }
  } catch {
    return null
  }
}
