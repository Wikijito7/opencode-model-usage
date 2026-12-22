import { getWeekMonday } from "./helpers/dates"
import type { UsageData, ModelUsage } from "./types"
import { MAX_MODELS, type DailyTotal, type RawUsageRow } from "./db"
import { type CachePeriod, MS_PER_DAY, getPrevMonthStartMs } from "./cache"
import { modelTokenTotal } from "./helpers/models"
import { summarizeV2Usage } from "./helpers/usage-accounting"

// ─── Cache accounting model ─────────────────────────────────────────────────

/**
 * Version of the token-accounting model used to aggregate a month.
 *
 * `CACHE_VERSION` only says which JSON shape the cache file has; it cannot tell
 * a month that was *recomputed* under the current accounting model (billed
 * input vs cache read/write split) from one that was merely zero-filled during
 * a migration. {@link buildHierarchy} stamps every period it produces with this
 * value, so a month whose `accountingVersion` is missing (or lower) is known to
 * be stale and must be rebuilt from raw rows instead of being trusted as
 * closed historical data.
 *
 * Bump it whenever aggregation semantics change (e.g. moving "Total" from
 * cache-inclusive to billed input + output); closed months then re-scan once
 * each in the background.
 */
export const ACCOUNTING_VERSION = 1

/**
 * Whether a cached period was aggregated with the current accounting model.
 *
 * A period without `accountingVersion` was written by a plugin version that
 * either lacked the field or only zero-filled it during a cache migration, so
 * its billed/cache split cannot be trusted. Periods stamped with a lower
 * version are stale for the same reason.
 */
export function isAccountingStale(period: Pick<CachePeriod, "accountingVersion">): boolean {
  return (period.accountingVersion ?? 0) !== ACCOUNTING_VERSION
}

/**
 * Months whose aggregated tokens were produced by an older accounting model.
 *
 * These are typically closed months: they are never refreshed by the
 * current-month TTL, so without an explicit rescan they keep showing their old
 * (or zero-filled) billed/cache split forever. The usage dialog drains them
 * through the same sequential background backfill queue used for null-count
 * months.
 */
export function findAccountingStaleMonths(months: Record<string, CachePeriod>): CachePeriod[] {
  const result: CachePeriod[] = []
  for (const key of Object.keys(months)) {
    const month = months[key]
    if (month && isAccountingStale(month)) {
      result.push(month)
    }
  }
  return result
}

/**
 * Legacy v1 headline. v2 uses the measured basis in `helpers/usage-accounting`.
 */
export function usageDataBilledTokens(usage: Pick<UsageData, "totalInput" | "totalOutput">): number {
  return (usage.totalInput ?? 0) + (usage.totalOutput ?? 0)
}

/**
 * Legacy v1 headline for a cached period.
 */
export function periodBilledTokens(period: Pick<CachePeriod, "inputTokens" | "outputTokens">): number {
  return (period.inputTokens ?? 0) + (period.outputTokens ?? 0)
}

/**
 * Legacy v1 model-share and export basis, including cache reads and writes.
 */
export function usageDataTotalTokens(usage: Pick<UsageData, "totalInput" | "totalOutput" | "totalCacheRead" | "totalCacheWrite">): number {
  return (usage.totalInput ?? 0) + (usage.totalOutput ?? 0) + (usage.totalCacheRead ?? 0) + (usage.totalCacheWrite ?? 0)
}

/** Raw (cache-inclusive) token total for a cached period. See {@link usageDataTotalTokens}. */
export function periodTotalTokens(period: Pick<CachePeriod, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return (period.inputTokens ?? 0) + (period.outputTokens ?? 0) + (period.cacheReadTokens ?? 0) + (period.cacheWriteTokens ?? 0)
}

export function v2PeriodTokenTotal(period: CachePeriod): number {
  return summarizeV2Usage({ input: period.inputTokens, output: period.outputTokens,
    cacheWrite: period.cacheWriteTokens, reasoning: period.reasoningTokens }).total
}

// ─── Types ─────────────────────────────────────────────────────────────────

export type Granularity = "month" | "week" | "day"

// ─── Cache keys & prefetch target ───────────────────────────────────────────

export function modelCacheKey(gran: Granularity, startMs: number): string {
  return `${gran}:${startMs}`
}

export function prefetchTarget(
  startMs: number,
  gran: Granularity
): { nextStart: number; nextEnd: number; nextKey: string } {
  if (gran === "month") {
    const d = new Date(startMs)
    const nextStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
    const nextEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 1)
    return { nextStart, nextEnd, nextKey: modelCacheKey("month", nextStart) }
  }
  const periodMs = gran === "week" ? 7 * MS_PER_DAY : MS_PER_DAY
  const nextStart = startMs + periodMs
  return { nextStart, nextEnd: nextStart + periodMs, nextKey: modelCacheKey(gran, nextStart) }
}

// ─── Aggregation ────────────────────────────────────────────────────────────

/**
 * Aggregate raw assistant rows into per-model usage and window totals.
 *
 * `totalInput` is billed (non-cached) input and `totalOutput` is output; the
 * dialog's primary "Total" is their sum (see {@link usageDataBilledTokens}).
 * Cache read/write and reasoning are accumulated separately because they bill
 * differently / overlap output, so they must never be folded into that total.
 * `totalCost` remains the provider-reported cost, which does include cache-price
 * weighting.
 */
export function computeUsageDataFromRows(rows: RawUsageRow[], countTokens: (m: ModelUsage) => number = modelTokenTotal): UsageData {
  const modelMap = new Map<string, ModelUsage>()

  let totalInput = 0
  let totalOutput = 0
  let totalCacheRead = 0
  let totalCacheWrite = 0
  let totalReasoning = 0
  let totalCost = 0

  for (const row of rows) {
    const input = Math.max(0, row.input_tokens ?? 0)
    const output = Math.max(0, row.output_tokens ?? 0)
    const cacheRead = Math.max(0, row.cache_read_tokens ?? 0)
    const cacheWrite = Math.max(0, row.cache_write_tokens ?? 0)
    const reasoning = Math.max(0, row.reasoning_tokens ?? 0)
    const cost = Math.max(0, row.cost ?? 0)

    // Totals include every row, even one without a resolved provider/model.
    totalInput += input
    totalOutput += output
    totalCacheRead += cacheRead
    totalCacheWrite += cacheWrite
    totalReasoning += reasoning
    totalCost += cost

    if (!row.provider_id || !row.model_id) continue
    const key = `${row.provider_id}/${row.model_id}`
    let existing = modelMap.get(key)
    if (!existing) {
      existing = {
        providerID: row.provider_id,
        modelID: row.model_id,
        totalCost: 0,
        totalInput: 0,
        totalOutput: 0,
        totalCacheRead: 0,
        totalCacheWrite: 0,
        totalReasoning: 0,
      }
      modelMap.set(key, existing)
    }
    existing.totalCost += cost
    existing.totalInput += input
    existing.totalOutput += output
    existing.totalCacheRead += cacheRead
    existing.totalCacheWrite += cacheWrite
    existing.totalReasoning += reasoning
  }

  // Sort/limit only the DISPLAY list; totals above already cover every model.
  const models = [...modelMap.values()]
    .sort((a, b) => countTokens(b) - countTokens(a))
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
}

// ─── Hierarchy builder ──────────────────────────────────────────────────────

/** Add one raw assistant row into a provider/model aggregate map. */
function addModelUsage(map: Map<string, ModelUsage>, row: RawUsageRow): void {
  if (!row.provider_id || !row.model_id) return
  const key = `${row.provider_id}/${row.model_id}`
  let entry = map.get(key)
  if (!entry) {
    entry = {
      providerID: row.provider_id,
      modelID: row.model_id,
      totalCost: 0,
      totalInput: 0,
      totalOutput: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      totalReasoning: 0,
    }
    map.set(key, entry)
  }
  entry.totalCost += Math.max(0, row.cost ?? 0)
  entry.totalInput += Math.max(0, row.input_tokens ?? 0)
  entry.totalOutput += Math.max(0, row.output_tokens ?? 0)
  entry.totalCacheRead += Math.max(0, row.cache_read_tokens ?? 0)
  entry.totalCacheWrite += Math.max(0, row.cache_write_tokens ?? 0)
  entry.totalReasoning += Math.max(0, row.reasoning_tokens ?? 0)
}

export function buildHierarchy(rows: RawUsageRow[], rootSessionTimes: number[], monthStartMs: number, monthEndMs: number): CachePeriod {
  const dayMap = new Map<number, CachePeriod>()
  const dayModels = new Map<number, Map<string, ModelUsage>>()
  const weekModels = new Map<number, Map<string, ModelUsage>>()
  // Root-session counts per day (bucketed the same way as day rows).
  const sessionCounts = new Map<number, number>()
  for (const t of rootSessionTimes) {
    const bucket = Math.floor(t / MS_PER_DAY) * MS_PER_DAY
    sessionCounts.set(bucket, (sessionCounts.get(bucket) ?? 0) + 1)
  }
  for (const row of rows) {
    const dayMs = Math.floor(row.time_created / MS_PER_DAY) * MS_PER_DAY
    let day = dayMap.get(dayMs)
    if (!day) {
      day = {
        startMs: dayMs,
        endMs: dayMs + MS_PER_DAY,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalCost: 0,
        accountingVersion: ACCOUNTING_VERSION,
        messageCount: 0,
        sessionCount: sessionCounts.get(dayMs) ?? 0,
        change: null,
        lastUpdated: Date.now(),
        weeks: null,
        days: null,
        models: null,
      }
      dayMap.set(dayMs, day)
    }
    day.inputTokens += row.input_tokens ?? 0
    day.outputTokens += row.output_tokens ?? 0
    day.cacheReadTokens = (day.cacheReadTokens ?? 0) + (row.cache_read_tokens ?? 0)
    day.cacheWriteTokens = (day.cacheWriteTokens ?? 0) + (row.cache_write_tokens ?? 0)
    day.reasoningTokens = (day.reasoningTokens ?? 0) + (row.reasoning_tokens ?? 0)
    day.totalCost += row.cost ?? 0
    day.messageCount = (day.messageCount ?? 0) + 1

    if (row.provider_id && row.model_id) {
      let dm = dayModels.get(dayMs)
      if (!dm) {
        dm = new Map()
        dayModels.set(dayMs, dm)
      }
      addModelUsage(dm, row)
    }

    if (row.provider_id && row.model_id) {
      const wm = getWeekMonday(new Date(row.time_created)).getTime()
      let wmap = weekModels.get(wm)
      if (!wmap) { wmap = new Map(); weekModels.set(wm, wmap) }
      addModelUsage(wmap, row)
    }
  }

  const allDays: CachePeriod[] = []
  for (let dayMs = monthStartMs; dayMs < monthEndMs; dayMs += MS_PER_DAY) {
    const existing = dayMap.get(dayMs)
    if (existing) {
      allDays.push(existing)
    } else {
      allDays.push({
        startMs: dayMs,
        endMs: dayMs + MS_PER_DAY,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalCost: 0,
        accountingVersion: ACCOUNTING_VERSION,
        messageCount: 0,
        sessionCount: sessionCounts.get(dayMs) ?? 0,
        change: null,
        lastUpdated: Date.now(),
        weeks: null,
        days: null,
        models: [],
      })
    }
  }
  const sortedDays = allDays

  for (const day of sortedDays) {
    const dm = dayModels.get(day.startMs)
    if (dm) {
      day.models = [...dm.values()]
        .sort((a, b) => modelTokenTotal(b) - modelTokenTotal(a))
        .slice(0, MAX_MODELS)
    } else {
      day.models = []
    }
  }

  const weekMap = new Map<number, { weekMonday: number; days: CachePeriod[] }>()
  for (const day of sortedDays) {
    const wm = getWeekMonday(new Date(day.startMs)).getTime()
    let w = weekMap.get(wm)
    if (!w) {
      w = { weekMonday: wm, days: [] }
      weekMap.set(wm, w)
    }
    w.days.push(day)
  }

  const sortedWeekKeys = [...weekMap.keys()].sort((a, b) => a - b)
  const weeks: CachePeriod[] = sortedWeekKeys.map((wk, i) => {
    const w = weekMap.get(wk)!
    const inputTokens = w.days.reduce((s, d) => s + d.inputTokens, 0)
    const outputTokens = w.days.reduce((s, d) => s + d.outputTokens, 0)
    const cacheReadTokens = w.days.reduce((s, d) => s + (d.cacheReadTokens ?? 0), 0)
    const cacheWriteTokens = w.days.reduce((s, d) => s + (d.cacheWriteTokens ?? 0), 0)
    const reasoningTokens = w.days.reduce((s, d) => s + (d.reasoningTokens ?? 0), 0)
    const totalCost = w.days.reduce((s, d) => s + d.totalCost, 0)
    const messageCount = w.days.reduce((s, d) => s + (d.messageCount ?? 0), 0)
    const sessionCount = w.days.reduce((s, d) => s + (d.sessionCount ?? 0), 0)

    let change: number | null = null
    if (i > 0) {
      const prev = weekMap.get(sortedWeekKeys[i - 1])!
      const prevTotal = prev.days.reduce((s, d) => s + periodTotalTokens(d), 0)
      const currTotal = periodTotalTokens({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
      if (prevTotal > 0) {
        change = Math.round(((currTotal - prevTotal) / prevTotal) * 100)
      }
    }

    const wmap = weekModels.get(wk)
    const weekModelArr = wmap ? [...wmap.values()]
      .sort((a, b) => modelTokenTotal(b) - modelTokenTotal(a))
      .slice(0, MAX_MODELS) : []

    return {
      startMs: wk,
      endMs: wk + 7 * MS_PER_DAY,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalCost,
      accountingVersion: ACCOUNTING_VERSION,
      messageCount,
      sessionCount,
      change,
      lastUpdated: Date.now(),
      weeks: null,
      days: w.days,
      models: weekModelArr,
    }
  })

  const totalInput = weeks.reduce((s, w) => s + w.inputTokens, 0)
  const totalOutput = weeks.reduce((s, w) => s + w.outputTokens, 0)
  const totalCacheRead = weeks.reduce((s, w) => s + (w.cacheReadTokens ?? 0), 0)
  const totalCacheWrite = weeks.reduce((s, w) => s + (w.cacheWriteTokens ?? 0), 0)
  const totalReasoning = weeks.reduce((s, w) => s + (w.reasoningTokens ?? 0), 0)
  const totalCostW = weeks.reduce((s, w) => s + w.totalCost, 0)
  const totalMessageCount = weeks.reduce((s, w) => s + (w.messageCount ?? 0), 0)
  const totalSessionCount = weeks.reduce((s, w) => s + (w.sessionCount ?? 0), 0)

  const monthModelMap = new Map<string, ModelUsage>()
  for (const [, dm] of dayModels) {
    for (const [key, model] of dm) {
      const existing = monthModelMap.get(key)
      if (!existing) {
        monthModelMap.set(key, { ...model })
      } else {
        existing.totalCost += model.totalCost
        existing.totalInput += model.totalInput
        existing.totalOutput += model.totalOutput
        existing.totalCacheRead += model.totalCacheRead
        existing.totalCacheWrite += model.totalCacheWrite
        existing.totalReasoning += model.totalReasoning
      }
    }
  }
  const monthModels = [...monthModelMap.values()]
    .sort((a, b) => modelTokenTotal(b) - modelTokenTotal(a))
    .slice(0, MAX_MODELS)

  return {
    startMs: monthStartMs,
    endMs: monthEndMs,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheWriteTokens: totalCacheWrite,
    reasoningTokens: totalReasoning,
    totalCost: totalCostW,
    accountingVersion: ACCOUNTING_VERSION,
    messageCount: totalMessageCount,
    sessionCount: totalSessionCount,
    change: null,
    lastUpdated: Date.now(),
    weeks,
    days: sortedDays,
    models: monthModels,
  }
}

// ─── Previous-period lookup ─────────────────────────────────────────────────

/**
 * Billed token total for the period immediately before `startMs`, or `null`
 * when that period is not cached. Uses the same billed metric the dialog shows
 * as "Total" (input + output) so the period-over-period diff is computed on a
 * like-for-like basis instead of comparing billed against cache-inflated totals.
 */
export function findPreviousPeriodTotal(
  startMs: number,
  gran: Granularity,
  getCachedMonth: (ms: number) => CachePeriod | undefined,
  countTokens: (period: CachePeriod) => number = periodBilledTokens,
): number | null {
  let previousTotal: number | null = null

  if (gran === "month") {
    const prevStartMs = getPrevMonthStartMs(startMs)
    const prevCached = getCachedMonth(prevStartMs)
    if (prevCached) {
      previousTotal = countTokens(prevCached)
    }
  } else {
    const periodMs = gran === "week" ? 7 * MS_PER_DAY : MS_PER_DAY
    const prevStartMs = startMs - periodMs

    const currMonthStart = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), 1)
    const currCached = getCachedMonth(currMonthStart)
    const periodField: "weeks" | "days" = gran === "week" ? "weeks" : "days"
    const currList = currCached?.[periodField]
    const prevPeriod = currList?.find((p: CachePeriod) => p.startMs === prevStartMs)
    if (prevPeriod) {
      previousTotal = countTokens(prevPeriod)
    }

    if (previousTotal === null) {
      const prevMonthStart = Date.UTC(new Date(prevStartMs).getUTCFullYear(), new Date(prevStartMs).getUTCMonth(), 1)
      const prevCached = getCachedMonth(prevMonthStart)
      const prevList = prevCached?.[periodField]
      const prevP = prevList?.find((p: CachePeriod) => p.startMs === prevStartMs)
      if (prevP) {
        previousTotal = countTokens(prevP)
      }
    }
  }

  return previousTotal
}

// ─── Trend series ───────────────────────────────────────────────────────────

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const

/**
 * A time-series view of token usage over a trailing window.
 *
 * `values` holds one token total per bucket, ordered NEWEST → oldest (index 0
 * is the current month/week/day), and is always zero-filled so its length
 * exactly matches the requested granularity (12 for `"month"`/`"week"`, 30 for
 * `"day"`). `labels` is a parallel array with one display label per bucket
 * (also NEWEST → oldest). `peakWeekday` is the weekday name (e.g. `"Wednesday"`)
 * with the highest aggregated token total across the window, or `null` when
 * there is no data (every day's total is zero).
 */
export interface TrendSeries {
  values: number[]       // token totals per bucket, NEWEST first (index 0 = current)
  labels: string[]       // per-bucket labels, NEWEST first (parallel to values)
  peakWeekday: string | null // e.g. "Wednesday", or null when no data
}

/**
 * How the trend window's right edge is chosen.
 *
 * - `"follow"`: the window keeps sliding with the live clock (window ends at
 *   the current instant). This is the historical/default behavior.
 * - `"lock"`: the window is pinned to the period currently selected in the
 *   dialog, so navigating to an older month/week/day rewinds the whole series
 *   instead of showing the same trailing window every time.
 */
export type TrendsMode = "follow" | "lock"

export const DEFAULT_TRENDS_MODE: TrendsMode = "follow"

/**
 * Parses the `OPENCODE_MODEL_USAGE_TRENDS_MODE` environment value.
 * Anything that is not `"lock"` (case-insensitive) resolves to the safe default
 * `"follow"`, preserving the pre-existing behavior.
 */
export function resolveTrendsMode(raw?: string | null): TrendsMode {
  return raw?.trim().toLowerCase() === "lock" ? "lock" : DEFAULT_TRENDS_MODE
}

/**
 * Reference instant (ms epoch) used as the right edge of the trend window.
 *
 * - `"follow"` returns `now` unchanged (trailing window ending at the clock).
 * - `"lock"` returns the last instant of the selected period, clamped to `now`
 *   so the CURRENT period still behaves like `"follow"` instead of anchoring
 *   in the future.
 *
 * `periodStartMs` is optional and only used as a lower clamp.
 */
export function resolveTrendAnchor(
  mode: TrendsMode,
  now: number,
  periodEndMs: number,
  periodStartMs: number = Number.NEGATIVE_INFINITY,
): number {
  if (mode === "follow") return now
  // endMs is exclusive, so the last representable instant is endMs - 1.
  const pinned = Math.min(periodEndMs - 1, now)
  return Math.max(pinned, periodStartMs)
}

/**
 * Optional follow/lock configuration for {@link computeTrendSeries}.
 * When `periodEndMs` is omitted the series always ends at `now`.
 */
export interface TrendSeriesOptions {
  mode?: TrendsMode
  /** Exclusive end of the selected period (used as the lock anchor). */
  periodEndMs?: number
  /** Inclusive start of the selected period (lower clamp for the anchor). */
  periodStartMs?: number
  /** Match the v2 dialog headline instead of the legacy cache-inclusive trend. */
  v2TokenBasis?: boolean
}

/**
 * Computes a token-usage trend series over a granularity-defined trailing
 * window, preferring cached per-day data over on-demand DB fetches.
 *
 * Window selection:
 * - `"month"`: last 12 calendar months ending with the current month.
 * - `"week"`: last 12 Monday-aligned weeks ending with the current week.
 * - `"day"`: rolling last 30 days (`now - 30 * MS_PER_DAY`).
 *
 * For each calendar month overlapping the window, this function PREFERS the
 * cache: if `getCachedMonth(monthStartMs)` returns a period with a non-null
 * `days` array, those per-day raw totals (input + output + cache read/write)
 * are used. Only for months the cache does not cover does it fall back to
 * `fetchDaily(monthStartMs, monthEndMs)`, mapping each `DailyTotal`'s raw
 * token counters. A per-day series over the whole
 * window is then aggregated into the target buckets (zero-filled, NEWEST →
 * oldest) and the peak weekday is derived from the per-day totals.
 *
 * The function is pure given its injected `getCachedMonth`/`fetchDaily` params;
 * it performs no direct DB/cache access itself.
 *
 * @param gran - the bucketing granularity (`"month"` | `"week"` | `"day"`).
 * @param now - the reference ms-epoch (the window ends at `now`). Use
 *   `resolveTrendAnchor` to derive this from the follow/lock trends mode.
 * @param getCachedMonth - resolves a cached `CachePeriod` for a month start.
 * @param fetchDaily - fetches per-day DB totals for `[startMs, endMs)`.
 * @param modeOrOptions - `"follow"` (default) or `"lock"`, or an options object
 *   carrying the mode plus the selected period bounds. In `"lock"` mode the
 *   window is anchored to `periodEndMs` instead of `now`.
 * @param periodEndMs - optional exclusive end of the selected period when the
 *   fifth argument is a bare mode string.
 * @returns a `TrendSeries` with zero-filled bucketed values (NEWEST first),
 *   parallel labels, and peak weekday.
 */
export function computeTrendSeries(
  gran: Granularity,
  now: number,
  getCachedMonth: (ms: number) => CachePeriod | undefined,
  fetchDaily: (startMs: number, endMs: number) => DailyTotal[],
  modeOrOptions: TrendsMode | TrendSeriesOptions = DEFAULT_TRENDS_MODE,
  periodEndMs?: number,
): TrendSeries {
  const opts: TrendSeriesOptions =
    typeof modeOrOptions === "string"
      ? { mode: modeOrOptions, periodEndMs }
      : modeOrOptions
  const mode = opts.mode ?? DEFAULT_TRENDS_MODE
  if (opts.periodEndMs !== undefined) {
    now = resolveTrendAnchor(mode, now, opts.periodEndMs, opts.periodStartMs)
  }

  const nowDate = new Date(now)
  const currentYear = nowDate.getUTCFullYear()
  const currentMonth = nowDate.getUTCMonth()

  // Determine the window [startMs, now) by granularity.
  const startMs = gran === "month"
    ? Date.UTC(currentYear, currentMonth - 11, 1)
    : gran === "week"
      ? getWeekMonday(nowDate).getTime() - 11 * 7 * MS_PER_DAY
      : now - 30 * MS_PER_DAY

  const bucketCount = gran === "month" ? 12 : gran === "week" ? 12 : 30
  const buckets = new Array<number>(bucketCount).fill(0)
  const labels = new Array<string>(bucketCount)

  // Build a per-day token series over the window, preferring cached days.
  const dayMap = new Map<number, number>()
  const endMs = now
  let y = new Date(startMs).getUTCFullYear()
  let m = new Date(startMs).getUTCMonth()
  // Safety guard against infinite loops in the month-scan below.
  const MAX_MONTHS_TO_SCAN = 1000
  let guard = 0
  while (guard++ < MAX_MONTHS_TO_SCAN) {
    const monthStartMs = Date.UTC(y, m, 1)
    if (monthStartMs >= endMs) break
    const monthEndMs = Date.UTC(y, m + 1, 1)
    const cached = getCachedMonth(monthStartMs)
    if (cached && cached.days) {
      for (const d of cached.days) {
        if (d.startMs >= startMs && d.startMs < endMs) {
          dayMap.set(d.startMs, (dayMap.get(d.startMs) ?? 0) + (opts.v2TokenBasis ? v2PeriodTokenTotal(d) : periodTotalTokens(d)))
        }
      }
    } else {
      for (const r of fetchDaily(monthStartMs, monthEndMs)) {
        if (r.day_start >= startMs && r.day_start < endMs) {
          const tokens = opts.v2TokenBasis
            ? summarizeV2Usage({ input: r.input_tokens, output: r.output_tokens,
                cacheWrite: r.cache_write_tokens, reasoning: r.reasoning_tokens }).total
            : (r.input_tokens ?? 0) + (r.output_tokens ?? 0) + (r.cache_read_tokens ?? 0) + (r.cache_write_tokens ?? 0)
          dayMap.set(r.day_start, (dayMap.get(r.day_start) ?? 0) + tokens)
        }
      }
    }
    if (m === 11) { y++; m = 0 } else { m++ }
  }

  // Aggregate per-day totals into the target bucket (NEWEST → oldest; index 0 is the current period).
  if (gran === "month") {
    for (const [dayMs, tokens] of dayMap) {
      const d = new Date(dayMs)
      const offset = (currentYear - d.getUTCFullYear()) * 12 + (currentMonth - d.getUTCMonth())
      if (offset >= 0 && offset < 12) buckets[offset] += tokens
    }
  } else if (gran === "week") {
    const currentMonday = getWeekMonday(nowDate).getTime()
    for (const [dayMs, tokens] of dayMap) {
      const monday = getWeekMonday(new Date(dayMs)).getTime()
      const offset = Math.round((currentMonday - monday) / (7 * MS_PER_DAY))
      if (offset >= 0 && offset < 12) buckets[offset] += tokens
    }
  } else {
    for (const [dayMs, tokens] of dayMap) {
      const offset = Math.floor((now - dayMs) / MS_PER_DAY)
      if (offset >= 0 && offset < 30) buckets[offset] += tokens
    }
  }

  // Build a parallel label per bucket (NEWEST first: index 0 is the current period).
  if (gran === "month") {
    for (let i = 0; i < bucketCount; i++) {
      const m = currentMonth - i
      const y = currentYear + Math.floor(m / 12)
      const mm = ((m % 12) + 12) % 12
      labels[i] = new Date(Date.UTC(y, mm, 1)).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    }
  } else if (gran === "week") {
    const currentMonday = getWeekMonday(nowDate).getTime()
    for (let i = 0; i < bucketCount; i++) {
      const mondayMs = currentMonday - i * 7 * MS_PER_DAY
      labels[i] = new Date(mondayMs).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
    }
  } else {
    for (let i = 0; i < bucketCount; i++) {
      const dayMs = Math.floor((now - i * MS_PER_DAY) / MS_PER_DAY) * MS_PER_DAY
      labels[i] = new Date(dayMs).toLocaleString("en-US", { month: "short", day: "numeric", weekday: "short", timeZone: "UTC" })
    }
  }

  // Determine the peak weekday from the per-day totals.
  const weekdayTotals = [0, 0, 0, 0, 0, 0, 0]
  let hasData = false
  for (const [dayMs, tokens] of dayMap) {
    if (tokens <= 0) continue
    hasData = true
    weekdayTotals[new Date(dayMs).getUTCDay()] += tokens
  }
  let peakWeekday: string | null = null
  if (hasData) {
    let peak = 0
    for (let i = 1; i < 7; i++) {
      if (weekdayTotals[i] > weekdayTotals[peak]) peak = i
    }
    peakWeekday = WEEKDAY_NAMES[peak]
  }

  return { values: buckets, labels, peakWeekday }
}
