import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDefaultHostDatabase, legacyModelUsageDir, modelUsageProfileCacheDir, resolveHostDatabasePath } from "./helpers/paths"
import { log } from "./helpers/debug"
import type { ModelUsage } from "./types"
export { MS_PER_DAY } from "./helpers/dates"

// ─── Constants ───────────────────────────────────────────────────────────────

export const CACHE_TTL_MS = 60_000
export const CACHE_VERSION = 6
export const PREFETCH_DELAY_MS = 100

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CachePeriod {
  startMs: number
  endMs: number
  /** Non-cached (billed) input tokens. */
  inputTokens: number
  outputTokens: number
  /** Cache-read input tokens (cached input). */
  cacheReadTokens: number
  /** Cache-write input tokens. */
  cacheWriteTokens: number
  /** Reasoning tokens (a subset of output for most providers). */
  reasoningTokens: number
  totalCost: number
  /**
   * Accounting-model version this period was aggregated with. Missing on
   * periods migrated/zero-filled by an older plugin; see `ACCOUNTING_VERSION`
   * in `usage-domain.ts`.
   */
  accountingVersion?: number
  messageCount: number | null
  sessionCount: number | null
  change: number | null
  lastUpdated: number
  weeks: CachePeriod[] | null
  days: CachePeriod[] | null
  models: ModelUsage[] | null
}

export interface UsageCache {
  version: number
  earliestTs: number | null
  months: Record<string, CachePeriod>
}

// ─── Module-private state ────────────────────────────────────────────────────

const CACHE_NAME = ".usage-cache.json"
let cacheFile: string | undefined

let usageCache: UsageCache = { version: CACHE_VERSION, months: {}, earliestTs: null }

let saveTimer: ReturnType<typeof setTimeout> | null = null
const SAVE_DEBOUNCE_MS = 2000

// The disk cache is loaded on first access, not at module import: importing
// this module happens while the TUI builds its command table, and a synchronous
// JSON parse of the whole cache belongs after the first frame.
let cacheLoaded = false

// ─── Private helpers ─────────────────────────────────────────────────────────

function loadDiskCache() {
  const file = (cacheFile ??= join(modelUsageProfileCacheDir(), CACHE_NAME))
  try {
    // The old file has no database identity. Only the original default database
    // may use it, and the watched plugin directory remains read-only.
    const source = existsSync(file) || !isDefaultHostDatabase(resolveHostDatabasePath())
      ? file : join(legacyModelUsageDir(), CACHE_NAME)
    if (existsSync(source)) {
      const raw = readFileSync(source, "utf-8")
      const data = JSON.parse(raw)
      let migrated = source !== file
      if (data.version === CACHE_VERSION && data.months) {
        usageCache = { ...data, earliestTs: typeof data.earliestTs === "number" ? data.earliestTs : null } as UsageCache
      } else if (data.version === 5 && data.months) {
        usageCache = migrateV5Cache(data)
        migrated = true
      } else if (data.version === 4 && data.months) {
        usageCache = migrateV4Cache(data)
        migrated = true
      } else if (data.version === 3 && data.months) {
        usageCache = migrateV3Cache(data)
        migrated = true
      } else if (data.version === 2 && data.months) {
        usageCache = migrateV2Cache(data)
        migrated = true
      } else return // Unknown version: leave it alone until there's new data.
      if (migrated) saveDiskCache()
    }
  } catch { log("Could not load the usage cache") }
}

function saveDiskCache() {
  if (!cacheFile) return
  const tmp = `${cacheFile}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(tmp, JSON.stringify(usageCache, null, 2), { flag: "wx", mode: 0o600 })
    renameSync(tmp, cacheFile)
  } catch {
    try { unlinkSync(tmp) } catch { /* file may not have been created */ }
    log("Could not save the usage cache")
  }
}

/** Load the on-disk cache once, on first use rather than at import time. */
function ensureCacheLoaded(): void {
  if (cacheLoaded) return
  cacheLoaded = true
  loadDiskCache()
}

// ─── Public functions ────────────────────────────────────────────────────────

function fillNumber(target: Record<string, any>, key: string): void {
  if (typeof target[key] !== "number") target[key] = 0
}

function normalizeUsageModels(models: any[] | null | undefined): void {
  if (!Array.isArray(models)) return
  for (const m of models) {
    if (!m || typeof m !== "object") continue
    fillNumber(m, "totalCacheRead")
    fillNumber(m, "totalCacheWrite")
    fillNumber(m, "totalReasoning")
  }
}

/**
 * Backfill the cache-accounting fields introduced in CACHE_VERSION 6.
 *
 * Older snapshots only tracked input/output, so every new counter starts at
 * zero. Mutates the cloned structure in place; callers pass a deep clone.
 */
function normalizeCacheAccounting(months: Record<string, any>): void {
  const visit = (period: any) => {
    if (!period || typeof period !== "object") return
    fillNumber(period, "cacheReadTokens")
    fillNumber(period, "cacheWriteTokens")
    fillNumber(period, "reasoningTokens")
    // A migrated period was only zero-filled, never recomputed from raw rows;
    // drop any accounting stamp so the dialog queues it for a real rescan.
    delete period.accountingVersion
    normalizeUsageModels(period.models)
    if (Array.isArray(period.weeks)) for (const w of period.weeks) visit(w)
    if (Array.isArray(period.days)) for (const d of period.days) visit(d)
  }
  for (const key of Object.keys(months)) visit(months[key])
}

export function migrateV2Cache(data: any): UsageCache {
  const cloned = JSON.parse(JSON.stringify(data))
  const months = cloned.months || {}
  for (const key of Object.keys(months)) {
    const month = months[key]
    if (!month) continue

    function normalizeModels(models: any[] | null | undefined) {
      if (!models) return
      for (const m of models) {
        if (m.providerId !== undefined && m.providerID === undefined) {
          m.providerID = m.providerId
          delete m.providerId
        }
        if (m.modelId !== undefined && m.modelID === undefined) {
          m.modelID = m.modelId
          delete m.modelId
        }
      }
    }

    normalizeModels(month.models)
    if (month.weeks) {
      for (const w of month.weeks) {
        normalizeModels(w.models)
        if (w.days) {
          for (const d of w.days) {
            normalizeModels(d.models)
          }
        }
      }
    }
    if (month.days) {
      for (const d of month.days) {
        normalizeModels(d.models)
      }
    }
  }
  normalizeCacheAccounting(months)
  return { version: CACHE_VERSION, months, earliestTs: null }
}

export function migrateV3Cache(data: any): UsageCache {
  const cloned = JSON.parse(JSON.stringify(data))
  const months = cloned.months || {}
  normalizeCacheAccounting(months)
  return { version: CACHE_VERSION, months, earliestTs: null }
}

export function migrateV4Cache(data: any): UsageCache {
  const cloned = JSON.parse(JSON.stringify(data))
  const months = cloned.months || {}
  for (const key of Object.keys(months)) {
    const month = months[key]
    if (!month) continue
    month.messageCount = null
    month.sessionCount = null
    if (month.weeks) {
      for (const w of month.weeks) {
        w.messageCount = null
        w.sessionCount = null
        if (w.days) {
          for (const d of w.days) {
            d.messageCount = null
            d.sessionCount = null
          }
        }
      }
    }
    if (month.days) {
      for (const d of month.days) {
        d.messageCount = null
        d.sessionCount = null
      }
    }
  }
  normalizeCacheAccounting(months)
  return {
    version: CACHE_VERSION,
    months,
    earliestTs: typeof data.earliestTs === "number" ? data.earliestTs : null,
  }
}

/** v5 → v6: add cache-accounting fields (zero-filled). */
export function migrateV5Cache(data: any): UsageCache {
  const cloned = JSON.parse(JSON.stringify(data))
  const months = cloned.months || {}
  normalizeCacheAccounting(months)
  return {
    version: CACHE_VERSION,
    months,
    earliestTs: typeof data.earliestTs === "number" ? data.earliestTs : null,
  }
}

export function getMonthCache(startMs: number): CachePeriod | undefined {
  ensureCacheLoaded()
  return usageCache.months[String(startMs)]
}

export function getCachedMonths(): Record<string, CachePeriod> {
  ensureCacheLoaded()
  return { ...usageCache.months }
}

/** Months whose session/message counts are still null or undefined (e.g. after a v4→v5 migration, or absent in v2/v3). */
export function findNullCountMonths(months: Record<string, CachePeriod>): CachePeriod[] {
  const result: CachePeriod[] = []
  for (const key of Object.keys(months)) {
    const month = months[key]
    if (month && (month.sessionCount == null || month.messageCount == null)) {
      result.push(month)
    }
  }
  return result
}

export function getPrevMonthStartMs(ms: number): number {
  const d = new Date(ms)
  let m = d.getUTCMonth() - 1
  let y = d.getUTCFullYear()
  if (m < 0) { m = 11; y-- }
  return Date.UTC(y, m, 1)
}

function periodTokenTotal(period: CachePeriod): number {
  return (
    (period.inputTokens ?? 0) +
    (period.outputTokens ?? 0) +
    (period.cacheReadTokens ?? 0) +
    (period.cacheWriteTokens ?? 0)
  )
}

export function updateMonthCache(period: CachePeriod) {
  ensureCacheLoaded()
  const key = String(period.startMs)

  const prevMonthStartMs = getPrevMonthStartMs(period.startMs)
  const prevEntry = usageCache.months[String(prevMonthStartMs)]
  if (prevEntry) {
    const prevTotal = periodTokenTotal(prevEntry)
    const currTotal = periodTokenTotal(period)
    if (prevTotal > 0) {
      period.change = Math.round(((currTotal - prevTotal) / prevTotal) * 100)
    }
  }

  if (period.weeks && period.weeks.length > 0) {
    const firstWeek = period.weeks[0]
    if (firstWeek.change === null && prevEntry?.weeks?.length) {
      const lastWeek = prevEntry.weeks[prevEntry.weeks.length - 1]
      const lastWeekTotal = periodTokenTotal(lastWeek)
      const firstWeekTotal = periodTokenTotal(firstWeek)
      if (lastWeekTotal > 0) {
        firstWeek.change = Math.round(((firstWeekTotal - lastWeekTotal) / lastWeekTotal) * 100)
      }
    }
  }

  usageCache.months[key] = period

  const prevDate = new Date(period.startMs)
  let nextMonth = prevDate.getUTCMonth() + 1
  let nextYear = prevDate.getUTCFullYear()
  if (nextMonth > 11) { nextMonth = 0; nextYear++ }
  const nextMonthStartMs = Date.UTC(nextYear, nextMonth, 1)
  const nextEntry = usageCache.months[String(nextMonthStartMs)]
  if (nextEntry) {
    const currTotal = periodTokenTotal(period)
    const nextTotal = periodTokenTotal(nextEntry)
    if (currTotal > 0) {
      nextEntry.change = Math.round(((nextTotal - currTotal) / currTotal) * 100)
    }
  }

  scheduleDiskSave()
}

export function scheduleDiskSave() {
  ensureCacheLoaded()
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveDiskCache()
  }, SAVE_DEBOUNCE_MS)
}

export function flushDiskSave() {
  // Never write an unloaded (empty) cache over the real file.
  if (!cacheLoaded) return
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
    saveDiskCache()
  }
}

export function getCachedEarliestTs(): number | null {
  ensureCacheLoaded()
  return usageCache.earliestTs ?? null
}

export function setCachedEarliestTs(ts: number | null) {
  ensureCacheLoaded()
  if (usageCache.earliestTs === ts) return
  usageCache.earliestTs = ts
  scheduleDiskSave()
}

// ─── Module init ─────────────────────────────────────────────────────────────
//
// Intentionally no disk read here: `ensureCacheLoaded()` runs on first access
// so importing this module never blocks the first paint.
