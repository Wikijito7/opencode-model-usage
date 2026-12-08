/**
 * model-usage — v2 sidebar disk cache (L2).
 *
 * The sidebar's DB family snapshots are already memoized in RAM by
 * `sidebar-data.tsx` (a 32-entry L1 map) but that cache dies with the TUI
 * process. On a cold start the first paint therefore has nothing to show and
 * the sidebar either renders `null` or waits ~200 ms for the worker to scan
 * SQLite. This module persists the same snapshots to
 * `$XDG_CACHE_HOME/opencode/model-usage/.sidebar-cache.json` so a restart can
 * paint the last known totals immediately and patch them when the worker
 * answers (stale-while-revalidate across processes).
 *
 * Contract:
 *
 *   - **Best effort only.** Every filesystem/JSON failure is swallowed: a
 *     missing, truncated, or corrupt file loads as an empty cache and is
 *     rewritten by the next save. Nothing here may throw into the render path.
 *   - **Opt-in.** Disk I/O is disabled until `enableSidebarCache()` is called
 *     by the TUI entrypoint (mirroring `family-data`'s worker opt-in). Without
 *     the opt-in every read is `null` and every write is a no-op, so unit tests
 *     and non-TUI consumers never touch a developer's real cache file.
 *   - **Bounded.** At most {@link SIDEBAR_CACHE_LIMIT} roots are kept; the
 *     oldest `savedAt` entries are evicted (LRU by write time).
 *   - **Versioned.** Entries carry the token-accounting version that produced
 *     them. A mismatch (semantics changed) or a structurally invalid entry is
 *     dropped instead of painted with a stale split.
 *   - **Atomic writes.** The JSON is written to a sibling temp file and renamed
 *     over the target, so a crash mid-write cannot leave a truncated cache.
 *     Saves are debounced because refreshes can arrive in bursts.
 *
 * This module is host-free: it imports only `node:fs`/`node:path`, the pure
 * domain types, and the shared cache-dir resolver. It never opens SQLite and
 * never touches SolidJS.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { FamilyModelUsage, FamilyTotals } from "../db"
import { ACCOUNTING_VERSION } from "../usage-domain"
import type { FamilyUsageSnapshot } from "./family-data"
import { sidebarAggregatesDir } from "./sidebar-aggregates"

/** Shape version of `.sidebar-cache.json` (independent of the accounting model). */
export const SIDEBAR_CACHE_VERSION = 1

/** Maximum persisted roots. Matches the bounded spirit of the L1 (32) cache. */
export const SIDEBAR_CACHE_LIMIT = 50

/** Coalesce bursty refresh applies into one disk write. */
const SIDEBAR_CACHE_SAVE_DEBOUNCE_MS = 500

/** Refuse to parse a pathologically large cache on the paint path. */
const SIDEBAR_CACHE_MAX_BYTES = 4 * 1024 * 1024

/** One persisted family snapshot, keyed by root session id. */
export interface SidebarCacheEntry {
  snapshot: FamilyUsageSnapshot
  /** Family message-count fingerprint at the time the snapshot was read. */
  fingerprint: string
  /** Wall-clock write time; also the L2 freshness stamp (SWR TTL). */
  savedAt: number
  /** Token-accounting model the snapshot was computed with. */
  accountingVersion: number
}

/** Value accepted by {@link saveSidebarCacheEntry}. */
export interface SidebarCacheWrite {
  snapshot: FamilyUsageSnapshot
  fingerprint: string
  /** Defaults to `Date.now()`; the sidebar passes the apply time. */
  savedAt?: number
}

/** Options for {@link enableSidebarCache}. */
export interface SidebarCacheOptions {
  /** Override the cache file (isolated profile / tests). Defaults to the shared cache dir. */
  filePath?: string
}

interface SidebarCacheFile {
  version: number
  entries: Record<string, SidebarCacheEntry>
}

// ─── Module-private state ────────────────────────────────────────────────────

let enabled = false
let fileOverride: string | null = null
let loaded = false
let entries = new Map<string, SidebarCacheEntry>()

let saveTimer: ReturnType<typeof setTimeout> | null = null

// ─── Public configuration ────────────────────────────────────────────────────

/**
 * Opt in to the disk cache. Called once by the v2 TUI entrypoint at setup.
 *
 * Idempotent for the same profile; switching to a different `filePath` drops
 * the in-memory entries so one profile's snapshots cannot leak into another.
 * The file is read lazily on the first lookup (never during module import).
 */
export function enableSidebarCache(options: SidebarCacheOptions = {}): void {
  const next = options.filePath ?? null
  if (enabled && next !== fileOverride) {
    entries.clear()
    loaded = false
  }
  fileOverride = next
  enabled = true
}

/**
 * Turn the disk cache off and forget everything loaded (hot reload / tests).
 * Does not delete the file; a later {@link enableSidebarCache} re-reads it.
 */
export function disableSidebarCache(): void {
  enabled = false
  cancelSave()
  entries.clear()
  loaded = false
}

/** Whether disk persistence is currently enabled. */
export function isSidebarCacheEnabled(): boolean {
  return enabled
}

/** Resolved cache file path (honours an {@link enableSidebarCache} override). */
export function sidebarCacheFilePath(): string {
  // Runtime state must stay OUTSIDE the watched plugins directory: every write
  // there makes OpenCode reconcile and re-activate the plugin. Shares the
  // aggregates cache dir so the DB and the JSON fallback live side by side and
  // one `$XDG_CACHE_HOME` / profile switch moves both.
  return fileOverride ?? join(sidebarAggregatesDir(), ".sidebar-cache.json")
}

// ─── Validation ──────────────────────────────────────────────────────────────
//
// The file lives outside the process (editable, partially written by older
// versions, or generated by a different release), so every field is validated
// before it reaches the UI instead of trusting `JSON.parse`.

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

const TOTALS_NUMERIC_FIELDS = [
  "sessionCount",
  "cost",
  "tokensInput",
  "tokensOutput",
  "tokensReasoning",
  "tokensCacheRead",
  "tokensCacheWrite",
  "tokens",
] as const

const BREAKDOWN_NUMERIC_FIELDS = [
  "cost",
  "tokensInput",
  "tokensOutput",
  "tokensCacheRead",
  "tokensCacheWrite",
  "tokensReasoning",
  "tokens",
  "messages",
] as const

function readTotals(raw: unknown): FamilyTotals | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (typeof value.sessionID !== "string") return null
  for (const field of TOTALS_NUMERIC_FIELDS) {
    if (!isFiniteNumber(value[field])) return null
  }
  return raw as FamilyTotals
}

function readBreakdownRow(raw: unknown): FamilyModelUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  for (const field of BREAKDOWN_NUMERIC_FIELDS) {
    if (!isFiniteNumber(value[field])) return null
  }
  // Provider/model are nullable in the DB aggregate, never arbitrary types.
  if (value.providerID !== null && typeof value.providerID !== "string") return null
  if (value.modelID !== null && typeof value.modelID !== "string") return null
  return raw as FamilyModelUsage
}

function readSnapshot(raw: unknown): FamilyUsageSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const totals = readTotals(value.totals)
  if (!totals) return null
  if (!Array.isArray(value.breakdown)) return null
  const breakdown: FamilyModelUsage[] = []
  for (const item of value.breakdown) {
    const row = readBreakdownRow(item)
    // One corrupt row invalidates the entry: a partial breakdown would skew
    // the price-weighted input/output cost split.
    if (!row) return null
    breakdown.push(row)
  }
  return { totals, breakdown }
}

function readEntry(raw: unknown): SidebarCacheEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  // Aggregation semantics changed since this entry was written.
  if (value.accountingVersion !== ACCOUNTING_VERSION) return null
  const fingerprint = value.fingerprint
  if (typeof fingerprint !== "string") return null
  const savedAt = value.savedAt
  if (!isFiniteNumber(savedAt)) return null
  const snapshot = readSnapshot(value.snapshot)
  if (!snapshot) return null
  return { snapshot, fingerprint, savedAt, accountingVersion: ACCOUNTING_VERSION }
}

// ─── Load / save ─────────────────────────────────────────────────────────────

/** Drop the oldest entries until the cap holds, never evicting `keep`. */
function trimEntries(map: Map<string, SidebarCacheEntry>, keep?: string): void {
  while (map.size > SIDEBAR_CACHE_LIMIT) {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, value] of map) {
      if (key === keep) continue
      if (value.savedAt < oldestAt) {
        oldestAt = value.savedAt
        oldestKey = key
      }
    }
    if (oldestKey === undefined) return
    map.delete(oldestKey)
  }
}

/**
 * Read and validate the cache file once per process.
 *
 * Any failure yields an empty map; a malformed file is simply overwritten by
 * the next successful save. Never throws.
 */
function ensureLoaded(): Map<string, SidebarCacheEntry> {
  if (loaded) return entries
  loaded = true

  try {
    const file = sidebarCacheFilePath()
    if (!existsSync(file)) return entries
    if (statSync(file).size > SIDEBAR_CACHE_MAX_BYTES) return entries

    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return entries
    const document = parsed as Record<string, unknown>
    if (document.version !== SIDEBAR_CACHE_VERSION) return entries
    const source = document.entries
    if (!source || typeof source !== "object" || Array.isArray(source)) return entries

    for (const [root, raw] of Object.entries(source)) {
      if (root.length === 0) continue
      const entry = readEntry(raw)
      if (entry) entries.set(root, entry)
    }
    trimEntries(entries)
  } catch {
    // Corrupt / unreadable / unparsable: behave as an empty cache.
    entries = new Map()
  }

  return entries
}

/**
 * Last known snapshot for a root session, or `null`.
 *
 * `savedAt` is the freshness stamp: the caller treats an old entry as stale and
 * repaints it while a background refresh runs. Returns `null` when the cache is
 * disabled, absent, or the stored entry failed validation.
 */
export function loadSidebarCacheEntry(root: string): SidebarCacheEntry | null {
  if (!enabled || !root) return null
  try {
    return ensureLoaded().get(root) ?? null
  } catch {
    return null
  }
}

/**
 * Persist a snapshot for a root session and schedule a debounced write.
 *
 * A `null` snapshot is never persisted: the last known-good totals stay on disk
 * so a temporarily unavailable database does not wipe the cache. Callers are
 * expected to stamp `savedAt` with the apply time.
 */
export function saveSidebarCacheEntry(root: string, value: SidebarCacheWrite): void {
  if (!enabled || !root || !value || !value.snapshot) return
  try {
    const map = ensureLoaded()
    const savedAt = value.savedAt
    map.set(root, {
      snapshot: value.snapshot,
      fingerprint: value.fingerprint,
      savedAt: isFiniteNumber(savedAt) ? savedAt : Date.now(),
      accountingVersion: ACCOUNTING_VERSION,
    })
    trimEntries(map, root)
    scheduleSave()
  } catch {
    // Cache writes must never surface as UI errors.
  }
}

/** Flush any pending debounced write (tests / orderly shutdown). */
export function flushSidebarCache(): void {
  cancelSave()
  if (!enabled || !loaded) return
  writeDisk()
}

// ─── Disk I/O ────────────────────────────────────────────────────────────────

function scheduleSave(): void {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeDisk()
  }, SIDEBAR_CACHE_SAVE_DEBOUNCE_MS)
}

function cancelSave(): void {
  if (saveTimer === null) return
  clearTimeout(saveTimer)
  saveTimer = null
}

function writeDisk(): void {
  if (!enabled || !loaded) return

  try {
    const file = sidebarCacheFilePath()
    mkdirSync(dirname(file), { recursive: true })

    const document: SidebarCacheFile = {
      version: SIDEBAR_CACHE_VERSION,
      entries: Object.fromEntries(entries),
    }
    // Rename is atomic on the same filesystem: readers see the old file or the
    // new one, never a half-written document.
    const temp = `${file}.tmp`
    writeFileSync(temp, JSON.stringify(document))
    renameSync(temp, file)
  } catch {
    // Best effort: keep serving from memory.
  }
}
