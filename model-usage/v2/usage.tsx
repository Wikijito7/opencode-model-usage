/** @jsxImportSource @opentui/solid */
/**
 * model-usage — v2 `/usage` dialog.
 *
 * Port of the v1 usage dialog onto the OpenCode 2.0.27 TUI plugin API. All
 * host interaction goes through the wlib `WlibHost` adapter (commands, key
 * layers, dialogs, theme, renderer), so the dialog body is unchanged apart from
 * the adapter calls.
 *
 * ## Data backend
 *
 * `/usage` aggregates historical per-model usage over arbitrary month/week/day
 * periods. The v2 data API is current-session scoped and does not expose this
 * aggregation, so the retained read-only SQLite fallback (`db.ts`) is used. The
 * backend choice, availability, and database opening live in `./backend`; this
 * dialog degrades to an explicit "unavailable" view when no database is present
 * (never a silent break) and never imports `bun:sqlite` itself.
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"

import { onMount, onCleanup, createSignal, createEffect, createMemo } from "solid-js"
import { getMonthInfo, isCurrentMonth, getWeekMonday, getWeekInfo, computeMinOffsets, getDaysInMonth, getDayOfMonth } from "../helpers/dates"
import { resolveProjection } from "../helpers/projection"
import { log } from "../helpers/debug"
import { fmt, fmtCost, fmtCostPerMillion, buildBar, fmtCompact, formatPercentDiff } from "../helpers/format"
import type { UsageData } from "../types"
import { getEarliestUsageDate, fetchRawRows, queryUsage, queryDailyTotals, fetchRootSessionTimestamps, queryTopSessions, type PeriodStats, type TopSession } from "../db"
import { openAnalyze } from "./analyze"
import { sortModels, costPerMillion, modelTokenTotal, type ModelSortKey } from "../helpers/models"
import { makeScrollState } from "../wlib/src/core/scroll"
import { registerDialogKeyLayer, type KeyBinding } from "../wlib/src/core/keys"
import { registerSlashCommand } from "../wlib/src/core/command"
import { USAGE_COMMAND } from "./commands"
import { buildHelpRows } from "../wlib/src/core/help"
import { HelpOverlay } from "../wlib/src/ui/help-overlay"
import { EXPORT_FORMATS, type Exportable } from "../wlib/src/core/export"
import { createExportController, type ExportController } from "../wlib/src/ui/export-controller"
import { createOwnedInstance } from "../wlib/src/ui/owned-instance"
import { CopiedFlash } from "../wlib/src/ui/copied-flash"
import { buildExport, buildExportData, type ExportPeriod } from "../helpers/export/usage"
import { useDialogSizing } from "../wlib/src/ui/dialog"
import { toggleSessionSort, clampScrollTop } from "../helpers/session-sort"
import { SQLITE_DB_PATH, SQLITE_FALLBACK_NOTE, sqliteDbStatus, selectUsageBackend, openUsageDatabase } from "./backend"

import { MS_PER_DAY, CACHE_TTL_MS, PREFETCH_DELAY_MS, type CachePeriod, getMonthCache, flushDiskSave, updateMonthCache, getCachedEarliestTs, setCachedEarliestTs, getCachedMonths, findNullCountMonths } from "../cache"
import { type Granularity, type TrendsMode, buildHierarchy, computeUsageDataFromRows, findPreviousPeriodTotal, computeTrendSeries, modelCacheKey, prefetchTarget, resolveTrendsMode, usageDataBilledTokens, usageDataTotalTokens, findAccountingStaleMonths, isAccountingStale } from "../usage-domain"
import { PLUGIN_NAME, PLUGIN_VERSION } from "../version"

export function registerUsageCommand(context: Plugin.Context, host: WlibHost) {
  registerSlashCommand(host, {
    // Namespaced id + slash: OpenCode v2 owns `usage.show` / `/usage` for its
    // native Console-limits dialog, and the keymap dedupes by id (first wins).
    name: USAGE_COMMAND.id,
    title: USAGE_COMMAND.title,
    slashName: USAGE_COMMAND.slash,
    key: { key: USAGE_COMMAND.key, desc: USAGE_COMMAND.description },
    async run() {
      const dbPath = SQLITE_DB_PATH
      const now = new Date()

      const { fg, muted, red, panel, primary } = host.theme()

      // Historical aggregation is only available from the retained SQLite
      // fallback on 2.0.27; the v2 data API does not expose it. Availability
      // and opening are owned by the backend boundary, not this dialog.
      const dbStatus = sqliteDbStatus(dbPath)
      const backend = selectUsageBackend({ hasV2History: false, hasSqlite: dbStatus === "available" })
      log("[mu:usage] backend", backend, "dbStatus", dbStatus, "-", SQLITE_FALLBACK_NOTE)

      if (backend !== "sqlite") {
        // Distinguish a missing database from one that exists but is malformed
        // or unreadable, so the empty state tells the truth instead of always
        // blaming a missing file.
        const reason =
          dbStatus === "unreadable"
            ? "The OpenCode database exists but could not be read (permissions or I/O error)."
            : dbStatus === "malformed"
              ? "The OpenCode database file exists but is not a valid SQLite database."
              : "No OpenCode database was found at the expected location."
        host.dialog.show(() => (
          <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="column" gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <box flexDirection="row" gap={1}>
                <text fg={fg}><b>Usage</b></text>
                <text fg={muted}>{"\u2014"} Data unavailable</text>
              </box>
              <text fg={muted}>esc</text>
            </box>
            <box flexDirection="column" gap={1}>
              <text fg={red}><b>Usage Data Unavailable</b></text>
              <text fg={muted}>{reason}</text>
              <text fg={muted}>{`Looked for: ${dbPath}`}</text>
            </box>
          </box>
        ))
        host.dialog.set({ size: "medium" })
        return
      }

      // Opening SQLite validates the header and schema, and the first cache
      // read loads `.usage-cache.json` from disk. Both are deferred past the
      // first paint (see `onMount` below): the dialog renders its loading state
      // immediately and the database is opened on the next tick.
      let db: ReturnType<typeof openUsageDatabase>["db"] = null
      let dbOpenAttempted = false
      let dbOpenError: string | null = null
      function ensureDb(): boolean {
        if (db) return true
        if (dbOpenAttempted) return false
        dbOpenAttempted = true
        const opened = openUsageDatabase(dbPath)
        db = opened.db
        if (!db) dbOpenError = opened.error ?? "Unknown error"
        return db !== null
      }

      let cleanedUp = false

      // Offsets are corrected on the deferred tick, once the (lazy) disk cache
      // has been read. Starting at the current period avoids loading the cache
      // before the first paint; navigation simply cannot page into the past
      // until the correction lands.
      const initOffsets = computeMinOffsets(null, now)
      const [minMonthOffset, setMinMonthOffset] = createSignal(initOffsets.minMonthOffset)
      const [minWeekOffset, setMinWeekOffset] = createSignal(initOffsets.minWeekOffset)
      const [minDayOffset, setMinDayOffset] = createSignal(initOffsets.minDayOffset)

      const [granularity, setGranularity] = createSignal<Granularity>("month")
      const [monthOffset, setMonthOffset] = createSignal(0)
      const [weekOffset, setWeekOffset] = createSignal(0)
      const [dayOffset, setDayOffset] = createSignal(0)
      const [sortKey, setSortKey] = createSignal<ModelSortKey>("tokens")
      const [periodStats, setPeriodStats] = createSignal<PeriodStats | null>(null)
      const [showTrends, setShowTrends] = createSignal(false)
      const [trendsMode, setTrendsMode] = createSignal<TrendsMode>(resolveTrendsMode(process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE))
      // Follow mode must keep ending at the live clock, so the trends memo reads
      // this ticking signal instead of calling Date.now() once. Lock mode pins
      // the anchor to the instant lock was engaged (or the selected past
      // period's end) and ignores the tick, so the window stays frozen.
      const [trendsClock, setTrendsClock] = createSignal(Date.now())
      const [trendsLockAnchor, setTrendsLockAnchor] = createSignal(Date.now())
      const TRENDS_TICK_MS = 30_000
      const scheduleTrendsTick = () => {
        setTimeout(() => {
          if (cleanedUp) return
          setTrendsClock(Date.now())
          scheduleTrendsTick()
        }, TRENDS_TICK_MS)
      }
      const [showHelp, setShowHelp] = createSignal(false)
      const [sessionView, setSessionView] = createSignal(false)
      const [topSessions, setTopSessions] = createSignal<TopSession[]>([])
      const [selectedSessionIdx, setSelectedSessionIdx] = createSignal(0)
      const fetchDailyTotals = (s: number, e: number) => {
        if (!db) return []
        const r = queryDailyTotals(db, s, e)
        return "error" in r ? [] : r
      }
      const scroll = makeScrollState(createSignal)

      // Content height is only measurable after the scrollbox has rendered the
      // new view, so every content transition re-checks overflow on the next
      // tick (same 50ms cadence the analyze dialog uses). Without this the
      // more-above/more-below hints are derived from stale measurements.
      const scheduleOverflowCheck = () => {
        setTimeout(() => {
          if (cleanedUp) return
          scroll.checkOverflow()
        }, 50)
      }

      const scrollSessionIntoView = () => {
        const el = scroll.scrollRef
        if (!el) return
        const row = el.querySelector(`[data-session-idx="${selectedSessionIdx()}"]`) as HTMLElement | null
        if (!row) return
        const viewH = el.clientHeight || el.height || 0
        const scrollH = el.scrollHeight || el.height || 0
        const top = row.offsetTop
        const bottom = top + row.offsetHeight
        let scrollTop = el.scrollTop
        if (top < scrollTop) scrollTop = top
        else if (bottom > scrollTop + viewH) scrollTop = bottom - viewH
        el.scrollTop = clampScrollTop(scrollTop, scrollH, viewH)
      }

      const computeWindow = () => {
        if (granularity() === "month") {
          const m = now.getUTCMonth() + monthOffset()
          const y = now.getUTCFullYear() + Math.floor(m / 12)
          const month = ((m % 12) + 12) % 12
          const { startMs, endMs, label } = getMonthInfo(y, month)
          return { startMs, endMs, label }
        } else if (granularity() === "week") {
          const currentMonday = getWeekMonday(now)
          const targetMonday = new Date(currentMonday.getTime() + weekOffset() * 7 * MS_PER_DAY)
          const { startMs, endMs, label } = getWeekInfo(targetMonday)
          return { startMs, endMs, label }
        } else {
          const currentDayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
          const targetDayMs = currentDayStart + dayOffset() * MS_PER_DAY
          const startMs = targetDayMs
          const endMs = startMs + MS_PER_DAY
          const d = new Date(startMs)
          const label = d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
          return { startMs, endMs, label }
        }
      }

      // Trends follow the live clock by default; in "lock" mode the window is
      // anchored to the currently selected period so older periods rewind it.
      // Follow reads the ticking clock signal (live); lock reads the anchor
      // captured when the mode was engaged (frozen across ticks).
      const computeTrends = () => {
        const { startMs, endMs } = computeWindow()
        const referenceNow = trendsMode() === "lock" ? trendsLockAnchor() : Math.max(trendsClock(), Date.now())
        return computeTrendSeries(granularity(), referenceNow, getMonthCache, fetchDailyTotals, {
          mode: trendsMode(),
          periodStartMs: startMs,
          periodEndMs: endMs,
        })
      }
      const trendSeries = createMemo(() => {
        if (!showTrends()) return null
        return computeTrends()
      })

      const [viewState, setViewState] = createSignal<"loading" | "error" | UsageData>("loading")
      const [errorMsg, setErrorMsg] = createSignal<string>("")
      const [hasLoadedOnce, setHasLoadedOnce] = createSignal(false)
      const [diffInfo, setDiffInfo] = createSignal<{ arrow: string; text: string }>({ arrow: "\u2014", text: "\u2014" })

      const modelCache = new Map<string, UsageData>()
      // Week/day views are built directly from raw rows (no month hierarchy),
      // so their session/message counts are cached alongside the model data.
      const statsCache = new Map<string, PeriodStats>()
      const prefetching = new Set<string>()
      // Background refreshes already in flight, keyed by modelCacheKey, so a
      // stale closed month cannot queue duplicate DB scans on every repaint.
      const refreshing = new Set<string>()

      /**
       * Drop cached week/day views that fall inside a month that was just
       * recomputed, so the next load rebuilds them from the fresh hierarchy
       * instead of painting values derived from the stale (zero-filled) month.
       */
      function dropSubPeriodCache(monthStart: number, monthEnd: number) {
        for (const key of [...modelCache.keys()]) {
          if (!key.startsWith("week:") && !key.startsWith("day:")) continue
          const ms = Number(key.slice(key.indexOf(":") + 1))
          if (ms >= monthStart && ms < monthEnd) modelCache.delete(key)
        }
      }

      // One-at-a-time backfill queue: stale months (missing counts and months
      // aggregated by an older accounting model) must not all scan the DB in
      // the same tick (each build is a raw-row read + a session scan). The
      // queue drains sequentially across ticks.
      const backfillQueue: CachePeriod[] = []
      const backfillQueued = new Set<number>()
      let backfillRunning = false
      let backfillTimer: ReturnType<typeof setTimeout> | null = null

      function computeAndSetDiff(startMs: number, currentTotal: number) {
        const prev = findPreviousPeriodTotal(startMs, granularity(), getMonthCache)
        setDiffInfo(formatPercentDiff(currentTotal, prev))
      }

      function resolvePeriodStats(startMs: number, gran: Granularity): PeriodStats | null {
        if (gran === "month") {
          const mc = getMonthCache(startMs)
          if (mc && mc.sessionCount != null && mc.messageCount != null) {
            return { sessions: mc.sessionCount, messages: mc.messageCount }
          }
        } else {
          const monthStart = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), 1)
          const mc = getMonthCache(monthStart)
          const list = gran === "week" ? mc?.weeks : mc?.days
          const cached = list?.find(p => p.startMs === startMs)
          if (cached && cached.sessionCount != null && cached.messageCount != null) {
            return { sessions: cached.sessionCount, messages: cached.messageCount }
          }
        }
        return null
      }

      /**
       * Build one month from a SINGLE raw-row read plus one session scan.
       *
       * Returns the month's aggregated `UsageData` so a month view can reuse
       * the same rows for its model totals instead of issuing a separate
       * `queryUsage` scan over the identical window.
       */
      function buildMonthData(monthStart: number, monthEnd: number): UsageData | null {
        if (!db) return null
        const rowsResult = fetchRawRows(db, monthStart, monthEnd)
        if ("error" in rowsResult) return null
        const sessResult = fetchRootSessionTimestamps(db, monthStart, monthEnd)
        const sessionTimes = "error" in sessResult ? [] : sessResult
        const period = buildHierarchy(rowsResult, sessionTimes, monthStart, monthEnd)
        updateMonthCache(period)
        dropSubPeriodCache(monthStart, monthEnd)
        const stats = resolvePeriodStats(monthStart, "month")
        if (stats) statsCache.set(modelCacheKey("month", monthStart), stats)
        return usageDataFromPeriod(period)
      }

      /**
       * Convert a cached period (month, week or day) into the dialog's
       * `UsageData`, including the cache/reasoning accounting fields.
       */
      function usageDataFromPeriod(period: CachePeriod): UsageData {
        return {
          models: period.models ?? [],
          totalInput: period.inputTokens,
          totalOutput: period.outputTokens,
          totalCacheRead: period.cacheReadTokens ?? 0,
          totalCacheWrite: period.cacheWriteTokens ?? 0,
          totalReasoning: period.reasoningTokens ?? 0,
          totalCost: period.totalCost,
        }
      }

      /**
       * Build a week/day view from a SINGLE raw-row scan (plus one cheap
       * session scan). This replaces the old `queryUsage` + hierarchy build,
       * which scanned the same message rows twice.
       */
      function buildPeriodData(startMs: number, endMs: number, gran: Granularity): UsageData | null {
        if (!db) return null
        const rowsResult = fetchRawRows(db, startMs, endMs)
        if ("error" in rowsResult) return null
        const usage = computeUsageDataFromRows(rowsResult)
        const sessResult = fetchRootSessionTimestamps(db, startMs, endMs)
        const sessionTimes = "error" in sessResult ? [] : sessResult
        const stats = { sessions: sessionTimes.length, messages: rowsResult.length }
        statsCache.set(modelCacheKey(gran, startMs), stats)
        setPeriodStats(stats)
        return usage
      }

      function buildAndCacheMonth(monthStart: number, monthEnd: number): UsageData | null {
        return buildMonthData(monthStart, monthEnd)
      }

      function runNextBackfill() {
        if (backfillRunning || cleanedUp || !db) return
        const next = backfillQueue.shift()
        if (!next) return
        backfillRunning = true
        backfillTimer = setTimeout(() => {
          backfillTimer = null
          try {
            if (cleanedUp || !db) return
            const built = buildAndCacheMonth(next.startMs, next.endMs)
            if (built) {
              // Keep the in-memory view cache in sync so navigating to this
              // month later paints the recomputed split without a DB hit, and
              // refresh the visible frame if this month is the one on screen.
              const monthKey = modelCacheKey("month", next.startMs)
              modelCache.set(monthKey, built)
              const current = computeWindow()
              const gran = granularity()
              if (gran === "month" && current.startMs === next.startMs) {
                setViewState(built)
                computeAndSetDiff(next.startMs, usageDataBilledTokens(built))
              }
              const stats = resolvePeriodStats(current.startMs, gran) ?? statsCache.get(modelCacheKey(gran, current.startMs)) ?? null
              setPeriodStats(stats)
            }
          } finally {
            backfillQueued.delete(next.startMs)
            backfillRunning = false
            // Yield between months so the next scan cannot pile onto this tick.
            runNextBackfill()
          }
        }, 0)
      }

      /**
       * Queue every cached month that needs a rebuild from raw rows.
       *
       * Covers two independent sources of stale closed-month data:
       * - null/missing message+session counts (v4→v5 migration);
       * - months aggregated by an older accounting model, including the
       *   zero-filled ones a cache-version migration leaves behind. These are
       *   never refreshed by the current-month TTL, so without this they keep
       *   showing the old billed/cache split forever.
       *
       * Runs off the paint path (deferred caller + per-month setTimeout) and is
       * deduped against the in-flight queue.
       */
      function backfillStaleMonths() {
        if (!db) return
        const nowMs = Date.now()
        const earliest = getCachedEarliestTs()
        const months = getCachedMonths()
        const pending = [...findNullCountMonths(months), ...findAccountingStaleMonths(months)]
        for (const month of pending) {
          if (backfillQueued.has(month.startMs)) continue
          // Future months have no data; months ending before the first usage
          // row cannot have counts either. Skipping them avoids pointless scans.
          if (month.startMs > nowMs) continue
          if (earliest != null && month.endMs <= earliest) continue
          backfillQueued.add(month.startMs)
          backfillQueue.push(month)
        }
        runNextBackfill()
      }

      function schedulePrefetch(startMs: number, endMs: number, gran: Granularity) {
        setTimeout(() => {
          if (cleanedUp || !db) return
          const { nextStart, nextEnd, nextKey } = prefetchTarget(startMs, gran)
          if (modelCache.has(nextKey) || prefetching.has(nextKey)) return
          // A future period has no rows; don't spend a scan on it.
          if (nextStart > Date.now()) return
          const earliest = getCachedEarliestTs()
          if (earliest != null && nextEnd <= earliest) return
          prefetching.add(nextKey)
          try {
            const adjResult = queryUsage(db, nextStart, nextEnd)
            if (!("error" in adjResult)) {
              modelCache.set(nextKey, adjResult)
            }
          } finally {
            prefetching.delete(nextKey)
          }
        }, PREFETCH_DELAY_MS)
      }

      function runQueryPipeline(startMs: number, endMs: number, gran: Granularity, background: boolean = false) {
        if (!db) return

        // Month view: one row scan produces both the model totals and the
        // cached hierarchy (weeks/days/message+session counts). Week/day views
        // get the same single-scan treatment via `buildPeriodData` below
        // instead of `queryUsage` + a second hierarchy scan.
        const usageData = gran === "month"
          ? buildMonthData(startMs, endMs)
          : buildPeriodData(startMs, endMs, gran)

        if (usageData) {
          modelCache.set(modelCacheKey(gran, startMs), usageData)
          setViewState(usageData)
          if (gran === "month") {
            setPeriodStats(resolvePeriodStats(startMs, gran))
          }
          computeAndSetDiff(startMs, usageDataBilledTokens(usageData))
          if (!hasLoadedOnce()) setHasLoadedOnce(true)
          // Month prefetch is cheap and useful; week/day views intentionally
          // stay a single scan (no background `queryUsage` over the same rows).
          if (gran === "month") schedulePrefetch(startMs, endMs, gran)
          scheduleOverflowCheck()
          return
        }

        // Month build failed: `queryUsage` surfaces a readable error on failure.
        const usageResult = queryUsage(db, startMs, endMs)
        if ("error" in usageResult) {
          if (!background) {
            setErrorMsg(usageResult.error)
            setViewState("error")
            if (!hasLoadedOnce()) setHasLoadedOnce(true)
          }
          return
        }
        const fallbackData = usageResult
        modelCache.set(modelCacheKey(gran, startMs), fallbackData)
        setViewState(fallbackData)
        computeAndSetDiff(startMs, usageDataBilledTokens(fallbackData))
        if (!hasLoadedOnce()) setHasLoadedOnce(true)
        if (gran === "month") schedulePrefetch(startMs, endMs, gran)
        scheduleOverflowCheck()
      }

      function refreshInBackground(startMs: number, endMs: number, gran: Granularity) {
        const key = modelCacheKey(gran, startMs)
        if (refreshing.has(key)) return
        refreshing.add(key)
        setTimeout(() => {
          refreshing.delete(key)
          if (cleanedUp || !db) return
          runQueryPipeline(startMs, endMs, gran, true)
        }, 0)
      }

      /** A week/day period is stale when either it or its parent month is. */
      function periodIsAccountingStale(month: CachePeriod | undefined, period: CachePeriod): boolean {
        return isAccountingStale(period) || (!!month && isAccountingStale(month))
      }

      /** Whether the cached period for the current view predates the accounting model. */
      function cachedPeriodIsAccountingStale(startMs: number, gran: Granularity): boolean {
        if (gran === "month") {
          const cached = getMonthCache(startMs)
          return !!cached && isAccountingStale(cached)
        }
        const monthStart = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), 1)
        const month = getMonthCache(monthStart)
        const list = gran === "week" ? month?.weeks : month?.days
        const period = list?.find(p => p.startMs === startMs)
        return !!period && periodIsAccountingStale(month, period)
      }

      function loadData(forceRefresh: boolean = false) {
        const { startMs, endMs } = computeWindow()
        const gran = granularity()
        loadSessionData()
        const cacheKey = modelCacheKey(gran, startMs)
        const cachedStats = resolvePeriodStats(startMs, gran) ?? statsCache.get(cacheKey) ?? null
        setPeriodStats(cachedStats)

        if (!forceRefresh) {
          const cachedModelData = modelCache.get(cacheKey)
          if (cachedModelData) {
            setViewState(cachedModelData)
            const currentTotal = usageDataBilledTokens(cachedModelData)
            computeAndSetDiff(startMs, currentTotal)
            if (!hasLoadedOnce()) setHasLoadedOnce(true)
            // The in-memory entry may have been seeded from a stale closed
            // month (older accounting model). Don't block paint, but make sure
            // a recompute is queued so the split self-heals.
            if (cachedPeriodIsAccountingStale(startMs, gran)) {
              refreshInBackground(startMs, endMs, gran)
            }
            scheduleOverflowCheck()
            return
          }
        }

        if (!forceRefresh && gran === "month") {
          const fileCached = getMonthCache(startMs)
          if (fileCached) {
            const isCurrent = isCurrentMonth(startMs)
            const isStale = isCurrent && (Date.now() - fileCached.lastUpdated) >= CACHE_TTL_MS
            const isAccountingOutdated = isAccountingStale(fileCached)
            const data = usageDataFromPeriod(fileCached)
            setViewState(data)
            modelCache.set(cacheKey, data)

            const currentTotal = usageDataBilledTokens(data)
            computeAndSetDiff(startMs, currentTotal)

            if (!hasLoadedOnce()) setHasLoadedOnce(true)
            // Closed months keep their cached values until the background
            // rescan lands; the paint above is already visible.
            if (isStale || isAccountingOutdated) refreshInBackground(startMs, endMs, gran)
            scheduleOverflowCheck()
            return
          }
        } else if (!forceRefresh && (gran === "week" || gran === "day")) {
          const monthStart = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), 1)
          const monthCached = getMonthCache(monthStart)
          const periodList = gran === "week" ? monthCached?.weeks : monthCached?.days
          const period = periodList?.find(p => p.startMs === startMs)
          if (period) {
            const isCurrent = gran === "week" ? weekOffset() === 0 : dayOffset() === 0
            const isStale = isCurrent && (Date.now() - period.lastUpdated) >= CACHE_TTL_MS
            const isAccountingOutdated = periodIsAccountingStale(monthCached, period)
            const data = usageDataFromPeriod(period)
            setViewState(data)
            modelCache.set(cacheKey, data)

            const currentTotal = usageDataBilledTokens(data)
            computeAndSetDiff(startMs, currentTotal)

            const periodMs = gran === "week" ? 7 * MS_PER_DAY : MS_PER_DAY
            const nextStart = startMs + periodMs
            const nextKey = modelCacheKey(gran, nextStart)
            if (!modelCache.has(nextKey)) {
              let adjPeriod: CachePeriod | undefined
              adjPeriod = periodList?.find(p => p.startMs === nextStart)
              if (!adjPeriod) {
                const adjMonthStart = Date.UTC(new Date(nextStart).getUTCFullYear(), new Date(nextStart).getUTCMonth(), 1)
                const adjCached = getMonthCache(adjMonthStart)
                const adjList2 = gran === "week" ? adjCached?.weeks : adjCached?.days
                adjPeriod = adjList2?.find(p => p.startMs === nextStart)
              }
              if (adjPeriod) {
                modelCache.set(nextKey, usageDataFromPeriod(adjPeriod))
              }
            }

            if (!hasLoadedOnce()) setHasLoadedOnce(true)
            if (isStale || isAccountingOutdated) refreshInBackground(startMs, endMs, gran)
            scheduleOverflowCheck()
            return
          }
        }

        runQueryPipeline(startMs, endMs, gran)
      }

      function loadSessionData() {
        if (!sessionView() || !db) return
        const { startMs, endMs } = computeWindow()
        const sortForSessions: "cost" | "tokens" = sortKey() === "tokens" ? "tokens" : "cost"
        const r = queryTopSessions(db, startMs, endMs, sortForSessions)
        if ("error" in r) return
        setTopSessions(r.sessions)
        setSelectedSessionIdx(0)
      }

      let cleanupKeyLayer: (() => void) | null = null

      const usageBindings: KeyBinding[] = [
        { key: "left",     cmd: "usage.navLeft",     desc: "Previous" },
        { key: "right",    cmd: "usage.navRight",    desc: "Next" },
        { key: "r",        cmd: "usage.reload",      desc: "Reload" },
        { key: "t",        cmd: "usage.today",       desc: "Today" },
        { key: "m",        cmd: "usage.toggleMode",  desc: "Mode" },
        { key: "o",        cmd: "usage.toggleSort",  desc: "Sort" },
        { key: "g",        cmd: "usage.trends",      desc: "Trends" },
        { key: "l",        cmd: "usage.toggleTrendsLock", desc: "Pin trends" },
        { key: "s",        cmd: "usage.toggleSessionView", desc: "Session View" },
        { key: "enter",    cmd: "usage.openSession",  desc: "Open Session" },
        { key: "e",        cmd: "usage.export",      desc: "Export" },
        { key: "h",        cmd: "usage.help",        desc: "Help" },
        { key: "escape",   cmd: "usage.escape",      desc: "Close" },
        { key: "up",       cmd: "usage.scrollUp",    desc: "Scroll up" },
        { key: "down",     cmd: "usage.scrollDown",  desc: "Scroll down" },
        { key: "pageup",   cmd: "usage.pageUp",      desc: "Page up" },
        { key: "pagedown", cmd: "usage.pageDown",    desc: "Page down" },
      ]

      const exportable: Exportable = {
        formats: EXPORT_FORMATS,
        build: (format) => {
          const data = viewState()
          if (typeof data !== "object" || data === null) return ""
          const currentSort = sortKey()
          const sortedModels = sortModels(data.models, currentSort)
          const { startMs, endMs } = computeWindow()
          const period: ExportPeriod = {
            start: new Date(startMs).toISOString().slice(0, 10),
            end: new Date(endMs - 1).toISOString().slice(0, 10),
            granularity: granularity(),
          }
          const state = resolveProjection(data.totalCost, granularity() === "month" && monthOffset() === 0, getDayOfMonth(), getDaysInMonth())
          const projection = state.kind === "projected" ? state.projection : null
          const exportData = buildExportData({
            usage: data,
            sortedModels,
            period,
            sortKey: currentSort,
            projection,
            periodStats: periodStats(),
            trends: computeTrends(),
          })
          return buildExport(format, exportData)
        },
      }
      // The export controller must be materialized on the dialog's first
      // render, not here: it registers a createEffect that reads
      // `context.keymap.layer`, and that provider only exists inside the render
      // callback. The owner is constructed now but stays inert until `.get()`
      // runs inside the callback, where the standalone createRoot it creates
      // inherits the Keymap.Provider context and outlives render-callback
      // re-runs. `exporter` (assigned at the top of the callback) is the same
      // instance across re-runs. Disposed via the dialog's onClose.
      const exporterOwner = createOwnedInstance(() =>
        createExportController(host, exportable, { name: "usage" }),
      )
      let exporter!: ExportController

      function handleKey(key: string) {
        if (exporter.handleKey(key)) return true
        if (showHelp()) {
          if (key === "h" || key === "escape") {
            setShowHelp(false)
          }
          return true
        }
        if (key === "g") {
          setShowTrends(v => !v)
          scroll.scrollToTop()
          scheduleOverflowCheck()
          return true
        }
        if (key === "l") {
          const next = trendsMode() === "follow" ? "lock" : "follow"
          if (next === "lock") setTrendsLockAnchor(Date.now())
          setTrendsMode(next)
          // Force the trends memo to reload immediately (follow snaps to now,
          // lock snaps to the selected period) instead of waiting for a tick.
          setTrendsClock(Date.now())
          return true
        }
        if (key === "h") {
          setShowHelp(v => !v)
          return true
        }
        if (key === "e") {
          exporter.open()
          return true
        }
        if (key === "escape") {
          host.dialog.clear()
          return true
        }
        if (key === "left") {
          if (granularity() === "month") {
            if (monthOffset() <= minMonthOffset()) return true
            setMonthOffset(p => p - 1)
          } else if (granularity() === "week") {
            if (weekOffset() <= minWeekOffset()) return true
            setWeekOffset(p => p - 1)
          } else {
            if (dayOffset() <= minDayOffset()) return true
            setDayOffset(p => p - 1)
          }
          scroll.scrollToTop()
          loadData()
          return true
        }
        if (key === "right") {
          if (granularity() === "month") {
            if (monthOffset() >= 0) return true
            setMonthOffset(p => p + 1)
          } else if (granularity() === "week") {
            if (weekOffset() >= 0) return true
            setWeekOffset(p => p + 1)
          } else {
            if (dayOffset() >= 0) return true
            setDayOffset(p => p + 1)
          }
          scroll.scrollToTop()
          loadData()
          return true
        }
        if (key === "r") {
          const { startMs } = computeWindow()
          const gran = granularity()
          const isCurrent = gran === "month"
            ? isCurrentMonth(startMs)
            : gran === "week"
              ? weekOffset() === 0
              : dayOffset() === 0
          if (isCurrent) {
            modelCache.delete(modelCacheKey(gran, startMs))
            statsCache.delete(modelCacheKey(gran, startMs))
            loadData(true)
          }
          return true
        }
        if (key === "t") {
          if (granularity() === "month") {
            if (monthOffset() === 0) return true
            setMonthOffset(0)
          } else if (granularity() === "week") {
            if (weekOffset() === 0) return true
            setWeekOffset(0)
          } else {
            if (dayOffset() === 0) return true
            setDayOffset(0)
          }
          scroll.scrollToTop()
          loadData()
          return true
        }
        if (key === "m") {
          if (granularity() === "month") {
            setGranularity("week")
            if (monthOffset() !== 0) {
              const m = now.getUTCMonth() + monthOffset()
              const y = now.getUTCFullYear() + Math.floor(m / 12)
              const month = ((m % 12) + 12) % 12
              const monthStart = Date.UTC(y, month, 1)
              const targetMonday = getWeekMonday(new Date(monthStart + 7 * MS_PER_DAY)).getTime()
              const currentMonday = getWeekMonday(new Date()).getTime()
              const diffWeeks = Math.round((targetMonday - currentMonday) / (7 * MS_PER_DAY))
              setWeekOffset(diffWeeks > 0 ? Math.min(diffWeeks, 0) : Math.max(diffWeeks, minWeekOffset()))
            }
          } else if (granularity() === "week") {
            setGranularity("day")
            if (weekOffset() !== 0) {
              const currentMonday = getWeekMonday(new Date())
              const targetMonday = new Date(currentMonday.getTime() + weekOffset() * 7 * MS_PER_DAY + MS_PER_DAY)
              const currentDayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
              const targetDayStart = Date.UTC(targetMonday.getUTCFullYear(), targetMonday.getUTCMonth(), targetMonday.getUTCDate())
              const diffDays = Math.round((targetDayStart - currentDayStart) / MS_PER_DAY)
              setDayOffset(diffDays > 0 ? Math.min(diffDays, 0) : Math.max(diffDays, minDayOffset()))
            }
          } else {
            setGranularity("month")
            if (dayOffset() !== 0) {
              const currentDayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
              const targetDayMs = currentDayStart + dayOffset() * MS_PER_DAY
              const d = new Date(targetDayMs)
              const currentYear = now.getUTCFullYear()
              const currentMonth = now.getUTCMonth()
              const newMonthOffset = (d.getUTCFullYear() * 12 + d.getUTCMonth()) - (currentYear * 12 + currentMonth)
              setMonthOffset(newMonthOffset > 0 ? Math.min(newMonthOffset, 0) : Math.max(newMonthOffset, minMonthOffset()))
            }
          }
          scroll.scrollToTop()
          loadData()
          return true
        }
        if (key === "o") {
          if (sessionView()) {
            setSortKey(k => toggleSessionSort(k === "tokens" ? "tokens" : "cost"))
            loadSessionData()
          } else {
            setSortKey(k => k === "tokens" ? "cost" : k === "cost" ? "price" : "tokens")
          }
          scheduleOverflowCheck()
          return true
        }
        if (key === "s") {
          setSessionView(v => !v)
          scroll.scrollToTop()
          loadSessionData()
          scheduleOverflowCheck()
          return true
        }
        if (key === "enter" && sessionView()) {
          const list = topSessions()
          const s = list[selectedSessionIdx()]
          if (s) openAnalyze(context, host, s.id)
          return true
        }
        if (key === "up" && sessionView()) {
          const idx = selectedSessionIdx()
          if (idx > 0) {
            setSelectedSessionIdx(idx - 1)
            setTimeout(() => scrollSessionIntoView(), 50)
          }
          return true
        }
        if (key === "down" && sessionView()) {
          const idx = selectedSessionIdx()
          if (idx < topSessions().length - 1) {
            setSelectedSessionIdx(idx + 1)
            setTimeout(() => scrollSessionIntoView(), 50)
          }
          return true
        }
        if (key === "up") {
          return scroll.handleUp()
        }
        if (key === "down") {
          return scroll.handleDown()
        }
        if (key === "pageup")   { return scroll.handlePageUp() }
        if (key === "pagedown") { return scroll.handlePageDown() }
        return false
      }

      host.dialog.show(() => {
        // Materialize the export controller here, inside this render, so its
        // createRoot inherits the dialog's Keymap.Provider context; subsequent
        // re-runs reuse the same instance.
        exporter = exporterOwner.get()
        // Desired large/40 — falls back to fit the terminal (never cut off).
        const dialogSizing = useDialogSizing(host, { size: "large", maxHeight: 40 })
        const geom = host.renderer.read()
        log(
          "[mu:usage] dialog open",
          `renderer kind=${host.kind}`,
          `geometry w=${geom.width} h=${geom.height}`,
          `stdout w=${process.stdout.columns} h=${process.stdout.rows}`,
        )
        createEffect(() => {
          const fit = dialogSizing()
          host.dialog.set({ size: fit.size })
          log("[mu:usage] sizing", fit.size, fit.maxHeight)
        })

        const { label } = computeWindow()
        const gran = granularity()
        const offset = gran === "month" ? monthOffset() : gran === "week" ? weekOffset() : dayOffset()
        const minOffset = gran === "month" ? minMonthOffset() : gran === "week" ? minWeekOffset() : minDayOffset()

        let arrows: string
        if (minOffset === 0) {
          arrows = ""
        } else if (offset >= 0) {
          arrows = " \u2190"
        } else if (offset <= minOffset) {
          arrows = " \u2192"
        } else {
          arrows = " \u2190 \u2192"
        }

        onMount(() => {
          // Register the live-clock tick first so it never displaces the
          // delayed data load below as the last scheduled timer.
          scheduleTrendsTick()
          cleanupKeyLayer = registerDialogKeyLayer(host, {
            priority: 1,
            bindings: usageBindings,
            commands: [
              { name: "usage.navLeft",     title: "Previous",       run: async () => { handleKey("left") } },
              { name: "usage.navRight",    title: "Next",           run: async () => { handleKey("right") } },
              { name: "usage.reload",      title: "Reload Usage",   run: async () => { handleKey("r") } },
              { name: "usage.today",       title: "Today",          run: async () => { handleKey("t") } },
              { name: "usage.toggleMode",  title: "Toggle Mode",    run: async () => { handleKey("m") } },
              { name: "usage.toggleSort",  title: "Toggle Sort",    run: async () => { handleKey("o") } },
              { name: "usage.trends",      title: "Toggle Trends",    run: async () => { handleKey("g") } },
              { name: "usage.toggleTrendsLock", title: "Toggle Trends Lock", run: async () => { handleKey("l") } },
              { name: "usage.toggleSessionView", title: "Toggle Session View", run: async () => { handleKey("s") } },
              { name: "usage.openSession", title: "Open Session", run: async () => { handleKey("enter") } },
              { name: "usage.export",      title: "Export",         run: async () => { handleKey("e") } },
              { name: "usage.help",        title: "Toggle Help",    run: async () => { handleKey("h") } },
              { name: "usage.escape",      title: "Close",          run: async () => { handleKey("escape") } },
              { name: "usage.scrollUp",    title: "Scroll Up",      run: async () => { handleKey("up") } },
              { name: "usage.scrollDown",  title: "Scroll Down",    run: async () => { handleKey("down") } },
              { name: "usage.pageUp",   title: "Page Up",   run: async () => { handleKey("pageup") } },
              { name: "usage.pageDown", title: "Page Down", run: async () => { handleKey("pagedown") } },
            ],
          })
          // Paint-first: the dialog is already rendered with `Loading usage
          // data…`. Everything below (open + validate SQLite, lazy disk cache,
          // first query) runs on the next tick.
          setTimeout(() => {
            if (cleanedUp) return
            // Read-only fallback: never create an index or otherwise mutate /
            // lock OpenCode's database. The v2 path only reads.
            if (!ensureDb()) {
              setErrorMsg(dbOpenError ?? "Could not open database.")
              setViewState("error")
              setHasLoadedOnce(true)
              return
            }
            if (!db) return
            loadData()
            // Reuse the cached earliest timestamp when present: the query scans
            // the assistant rows, so re-running it on every dialog open is pure
            // waste. Only a cold cache triggers a DB read. The cache is lazy,
            // so this read (and the potential DB lookup) is post-paint.
            const cachedEarliest = getCachedEarliestTs()
            const earliestMs = cachedEarliest ?? getEarliestUsageDate(db)
            if (cachedEarliest == null && earliestMs != null) setCachedEarliestTs(earliestMs)
            if (earliestMs != null) {
              const off = computeMinOffsets(earliestMs, new Date())
              setMinMonthOffset(off.minMonthOffset)
              setMinWeekOffset(off.minWeekOffset)
              setMinDayOffset(off.minDayOffset)
            }
            backfillStaleMonths()
          }, 0)
        })
        onCleanup(() => {
          if (cleanupKeyLayer) {
            try { cleanupKeyLayer() } catch { /* ignore */ }
            cleanupKeyLayer = null
          }
        })

        return (
          <>
          <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="column" gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <box flexDirection="row" gap={1}>
                <text fg={fg}><b>Usage{gran === "week" ? " / weekly" : gran === "day" ? " / daily" : ""}</b></text>
                <text fg={muted}>{gran === "week" ? `\u2014 ${label}` : label}{arrows}</text>
                {periodStats() && (
                  <text fg={muted}>{`\u00b7 ${periodStats()!.sessions} sessions \u00b7 ${periodStats()!.messages} messages`}</text>
                )}
              </box>
              <text fg={muted}>esc</text>
            </box>
            <text fg={muted}>{scroll.hasOverflow() && scroll.isScrolled() ? "\u25b2 more above" : " "}</text>
            <scrollbox ref={(el) => scroll.scrollRef = el} maxHeight={dialogSizing().maxHeight} scrollbarOptions={{ visible: false }}>
              {viewState() === "loading" ? (
                <text fg={muted}>Loading usage data{"\u2026"}</text>
              ) : viewState() === "error" ? (
                <box flexDirection="column" gap={1}>
                  <text fg={red}><b>Error Fetching Usage</b></text>
                  <text fg={muted}>{errorMsg()}</text>
                </box>
              ) : sessionView() ? (
                (() => {
                  const list = topSessions()
                  const sortForSessions = sortKey() === "tokens" ? "tokens" : "cost"
                  if (list.length === 0) {
                    return <text fg={muted}>{"\u2014"} No root sessions for {label}</text>
                  }
                  return (
                    <box paddingBottom={0} flexDirection="column" gap={0}>
                      <text fg={fg}><b>Top Sessions</b> (top {list.length} · sorted by {sortForSessions})</text>
                      {list.map((s, i) => {
                        const selected = i === selectedSessionIdx()
                        const title = s.title || "(untitled)"
                        return (
                          <box key={s.id} data-session-idx={i} flexDirection="column" gap={0}>
                            <text fg={selected ? primary : fg}>{i + 1}. {title}</text>
                            <text fg={muted}>
                              {fmt(s.tokens)} tokens{s.cost > 0 ? ` \u2014 ${fmtCost(s.cost)}` : ""}{s.subagentCount > 0 ? ` \u00b7 ${s.subagentCount} subagents` : ""}
                            </text>
                          </box>
                        )
                      })}
                    </box>
                  )
                })()
              ) : (
                (() => {
                  const data = viewState() as UsageData
                  const { models, totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalReasoning, totalCost } = data
                  const sortedModels = sortModels(models, sortKey())
                  // Primary "Total" is BILLED tokens only: billed input + output,
                  // matching the sidebar's ↑ + ↓ lines. Folding cache reads in
                  // inflated it by orders of magnitude (~310M cached read vs
                  // ~11M billed here), so cache read/write and reasoning get
                  // their own lines below.
                  const billedTokens = usageDataBilledTokens(data)
                  // Raw (cache-inclusive) total is kept for the token-share
                  // denominator: per-model rows report raw token counts, so
                  // their share % must use the same base. This is NOT shown as
                  // the header Total.
                  const totalTokens = usageDataTotalTokens(data)
                  const moneySort = sortKey() === "cost" || sortKey() === "price"
                  const shareTotal = moneySort ? totalCost : totalTokens
                  const hasCost = totalCost > 0
                  const emptyResult = models.length === 0 && totalTokens === 0
                  const trends = showTrends()

                  const summary = (
                    <>
                      {/* User-priority order: BILLED Total first with the
                          period delta on its right side, then the breakdown
                          (billed input, billed output, reasoning, cache
                          block), the cache-inclusive reconciliation, and the
                          projection last. Token Total is billed; the $
                          figure stays the provider-reported cost, which
                          includes cache-price weighting. The two intentionally
                          use different bases. */}
                      <text fg={fg}>Total: {fmt(billedTokens)} tokens{hasCost ? ` (${fmtCost(totalCost)})` : ""}{(() => {
                        const d = diffInfo()
                        if (d.text === "\u2014") return ""
                        return `  ${d.arrow} ${d.text}`
                      })()}</text>
                      <text fg={muted}>  {"\u2191"} Billed input:  {fmt(totalInput)} tokens</text>
                      <text fg={muted}>  {"\u2193"} Billed output: {fmt(totalOutput)} tokens</text>
                      <text fg={muted}>  {"\u2726"} Reasoning:     {fmt(totalReasoning ?? 0)} tokens</text>
                      <text fg={muted}>  {"\u25ce"} Cached read:   {fmt(totalCacheRead ?? 0)} tokens</text>
                      <text fg={muted}>  {"\u270e"} Cache write:   {fmt(totalCacheWrite ?? 0)} tokens</text>
                      {/* Secondary reconciliation line: per-model rows report
                          raw (cache-inclusive) counts, so this is the total
                          they sum to. The primary Total above stays billed. */}
                      <text fg={muted}>  {"\u03a3"} Total incl. cache: {fmt(totalTokens)} tokens</text>
                      {totalTokens > 0 && !hasCost && (
                        // OpenCode v2 stores the endpoint-reported cost and
                        // treats a reported zero as authoritative, so
                        // subscription providers (OpenCode Go) record $0 for
                        // real usage. The plugin does NOT estimate a price;
                        // flag it so "free" is not misread as "no cost".
                        <text fg={muted}>  provider reported no cost {"\u2014"} token counts are reliable</text>
                      )}
                      {(() => {
                        const state = resolveProjection(totalCost, granularity() === "month" && monthOffset() === 0, getDayOfMonth(), getDaysInMonth())
                        switch (state.kind) {
                          case "calculating":
                            return <text fg={muted}>  calculating projection... {state.daysLeft} {state.daysLeft === 1 ? "day" : "days"} to show</text>
                          case "projected":
                            return <text fg={muted}>  on pace: {fmtCost(state.projection.projectedCost)} by end of month</text>
                          default:
                            return null
                        }
                      })()}
                    </>
                  )

                  if (trends) {
                    const series = trendSeries()!
                    const max = Math.max(...series.values)
                    const labelPad = Math.max(0, ...series.labels.map(l => l.length))
                    const windowDesc = `last ${series.values.length} ${gran === "month" ? "months" : gran === "week" ? "weeks" : "days"}`
                    return (
                      <box paddingBottom={1}>
                        {summary}
                        <text> </text>
                        <box flexDirection="row" gap={1}>
                          <text fg={fg}><b>Trends</b></text>
                          <text fg={muted}>· {windowDesc} · {trendsMode() === "follow" ? "Live" : "Pinned to viewed period"}</text>
                        </box>
                        <text> </text>
                        {series.values.map((v, i) => {
                          const pct = max > 0 ? (v / max) * 100 : 0
                          return (
                            <box flexDirection="row" gap={2}>
                              <text fg={fg}>{series.labels[i].padEnd(labelPad)}</text>
                              <text fg={fg}>{buildBar(pct, 30)}</text>
                              <text fg={muted}>{fmtCompact(v)}</text>
                            </box>
                          )
                        })}
                        <text> </text>
                        {series.peakWeekday && <text fg={muted}>Most used on: {series.peakWeekday}</text>}
                      </box>
                    )
                  }

                  return emptyResult ? (
                    <text fg={muted}>{"\u2014"} No activity for {label}</text>
                  ) : (
                    <box paddingBottom={1}>
                      {summary}
                      <text> </text>
                      <text fg={fg}><b>Per Model</b> (top {models.length} · sorted by {sortKey()})</text>
                      <text> </text>
                      {sortedModels.map((m, i) => {
                        const modelTokens = modelTokenTotal(m)
                        const shareValue = moneySort ? m.totalCost : modelTokens
                        const pct = shareTotal > 0 ? (shareValue / shareTotal) * 100 : 0
                        const displayName = `${m.providerID}/${m.modelID}`
                        const modelHasCost = m.totalCost > 0
                        const cpm = costPerMillion(m)
                        const eff = cpm === null ? "" : (m.totalCost === 0 ? " \u00b7 free" : ` \u00b7 ${fmtCostPerMillion(cpm)}`)
                        const breakdown = [
                          `↑ ${fmt(m.totalInput ?? 0)}`,
                          `◎ ${fmt(m.totalCacheRead ?? 0)}`,
                          `✎ ${fmt(m.totalCacheWrite ?? 0)}`,
                          `✦ ${fmt(m.totalReasoning ?? 0)}`,
                          `↓ ${fmt(m.totalOutput ?? 0)}`,
                        ].join("  ")
                        return (
                          <box key={m.providerID + "/" + m.modelID} flexDirection="column" gap={1}>
                            <text fg={fg}>{i + 1}. {displayName}</text>
                            <text fg={muted}>
                              {moneySort
                                ? `${fmt(modelTokens)} tokens${modelHasCost ? ` \u2014 ${fmtCost(m.totalCost)}` : ""} (${pct.toFixed(1)}%)${eff}`
                                : `${fmt(modelTokens)} tokens (${pct.toFixed(1)}%)${modelHasCost ? ` \u2014 ${fmtCost(m.totalCost)}` : ""}${eff}`}
                            </text>
                            <text fg={muted}>{breakdown}</text>
                            <text fg={fg}>{buildBar(pct, 50)}</text>
                            {i < models.length - 1 && <text> </text>}
                          </box>
                        )
                      })}
                    </box>
                  )
                })()
              )}
            </scrollbox>
            <text fg={muted}>{scroll.hasOverflow() && !scroll.isAtBottom() ? "\u25bc more below" : " "}</text>
            {hasLoadedOnce() && (
              <box flexDirection="row" gap={1}>
                {sessionView() ? (
                  <>
                    <text fg={muted}>↑↓</text>
                    <text fg={muted}>navigate</text>
                    <text fg={muted}>·</text>
                    <text fg={muted}>enter</text>
                    <text fg={muted}>analyze</text>
                  </>
                ) : (
                  <>
                    <text fg={muted}>← →</text>
                    <text fg={muted}>{gran}</text>
                    <text fg={muted}>·</text>
                    <text fg={muted}>↑↓</text>
                    <text fg={muted}>scroll</text>
                  </>
                )}
                <text fg={muted}>·</text>
                <CopiedFlash copied={exporter.copiedFlash()} hint="e export" muted={muted} primary={primary} />
                <text fg={muted}>·</text>
                <text fg={muted}>h</text>
                <text fg={muted}>help</text>
              </box>
            )}
          </box>
          {showHelp() && (
            <HelpOverlay rows={buildHelpRows(usageBindings)} fg={fg} muted={muted} bg={panel} title="Usage Shortcuts" name={PLUGIN_NAME} version={PLUGIN_VERSION} />
          )}
          {exporter.renderOverlay()}
          {exporter.renderResultOverlay()}
          </>
        )
      }, () => {
        // Tear down the stable export-controller owner exactly once, covering
        // escape, replacement (e.g. opening /analyze), and clear/close.
        exporterOwner.dispose()
        cleanedUp = true
        if (backfillTimer) {
          clearTimeout(backfillTimer)
          backfillTimer = null
        }
        backfillQueue.length = 0
        backfillQueued.clear()
        refreshing.clear()
        if (cleanupKeyLayer) {
          try { cleanupKeyLayer() } catch { /* ignore */ }
          cleanupKeyLayer = null
        }
        flushDiskSave()
        if (db) {
          try { db.close() } catch { /* ignore */ }
          db = null
        }
      })
    },
  })
}
