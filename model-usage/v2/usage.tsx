/** @jsxImportSource @opentui/solid */
/** OpenCode v2 usage dialog. History is read by the usage ledger worker. */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"

import { onCleanup, createSignal, createEffect, createMemo } from "solid-js"
import { getMonthInfo, getWeekMonday, getWeekInfo, computeMinOffsets, getDaysInMonth, getDayOfMonth } from "../helpers/dates"
import { resolveProjection } from "../helpers/projection"
import { log } from "../helpers/debug"
import { fmt, fmtCost, fmtCostPerMillion, buildBar, fmtCompact, formatPercentDiff } from "../helpers/format"
import { MAX_MODELS } from "../db"
import { openAnalyze } from "./analyze"
import { sortModels, costPerMillion, type ModelSortKey } from "../helpers/models"
import { v2ModelTokenTotal } from "../helpers/usage-accounting"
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
import { MS_PER_DAY } from "../helpers/dates"
import { type Granularity, type TrendsMode, resolveTrendsMode } from "../usage-domain"
import type { LedgerHistoryResult, LedgerPeriodRequest } from "./ledger-history"
import type { UsageLedgerClient } from "./usage-ledger-client"
import { PLUGIN_NAME, PLUGIN_VERSION } from "../version"

const USAGE_LOADING_GRACE_MS = 500

export function registerUsageCommand(context: Plugin.Context, host: WlibHost,
  ledger: Pick<UsageLedgerClient, "cachedHistory" | "history" | "rescan" | "subscribe" | "conversationModels">,
) {
  registerSlashCommand(host, {
    // Namespaced id + slash: OpenCode v2 owns `usage.show` / `/usage` for its
    // native Console-limits dialog, and the keymap dedupes by id (first wins).
    name: USAGE_COMMAND.id,
    title: USAGE_COMMAND.title,
    slashName: USAGE_COMMAND.slash,
    key: { key: USAGE_COMMAND.key, desc: USAGE_COMMAND.description },
    async run() {
      const now = new Date()

      const { fg, muted, red, panel, primary } = host.theme()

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
      const [showTrends, setShowTrends] = createSignal(false)
      const [trendsMode, setTrendsMode] = createSignal<TrendsMode>(resolveTrendsMode(process.env.OPENCODE_MODEL_USAGE_TRENDS_MODE))
      // Follow mode must keep ending at the live clock, so the trends memo reads
      // this ticking signal instead of calling Date.now() once. Lock mode pins
      // the anchor to the instant lock was engaged (or the selected past
      // period's end) and ignores the tick, so the window stays frozen.
      const [trendsClock, setTrendsClock] = createSignal(Date.now())
      const [trendsLockAnchor, setTrendsLockAnchor] = createSignal(Date.now())
      let trendsTimer: ReturnType<typeof setTimeout> | undefined
      function scheduleTrendsTick() {
        trendsTimer = setTimeout(() => {
          if (cleanedUp) return
          if (showTrends() && trendsMode() === "follow") {
            setTrendsClock(Date.now())
            void loadData()
          }
          scheduleTrendsTick()
        }, 30_000)
      }
      const [showHelp, setShowHelp] = createSignal(false)
      const [sessionView, setSessionView] = createSignal(false)
      const [selectedSessionIdx, setSelectedSessionIdx] = createSignal(0)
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

      const offsetFor = (gran: Granularity) => gran === "month" ? monthOffset() : gran === "week" ? weekOffset() : dayOffset()
      const requestedWindow = () => ({ ...computeWindow(), gran: granularity(), offset: offsetFor(granularity()) })
      type ReadyHistory = Extract<LedgerHistoryResult, { kind: "ready" }>
      const [displayed, setDisplayed] = createSignal<{
        window: ReturnType<typeof requestedWindow>
        result: ReadyHistory
        sessionSort: "tokens" | "cost"
        trendsMode: TrendsMode
      }>()
      const visibleWindow = () => displayed()?.window ?? requestedWindow()
      const periodStats = () => displayed()?.result.stats
      const topSessions = () => displayed()?.result.sessions ?? []
      const [phase, setPhase] = createSignal<"loading" | "indexing" | "ready" | "error">("loading")
      const [showLoading, setShowLoading] = createSignal(false)
      let loadSeq = 0
      let requestedKey = ""
      let refreshTimer: ReturnType<typeof setTimeout> | undefined
      let loadingTimer: ReturnType<typeof setTimeout> | undefined
      let unsubscribeLedger: (() => void) | undefined

      function scheduleLedgerRefresh(ids: readonly string[] | null) {
        if (cleanedUp || (ids !== null && phase() === "indexing")) return
        clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => { void loadData() }, 100)
      }

      function historyRequest(window: ReturnType<typeof requestedWindow>): LedgerPeriodRequest {
        const { startMs, endMs, gran } = window
        const first = new Date(startMs)
        const previousStartMs = gran === "month" ? Date.UTC(first.getUTCFullYear(), first.getUTCMonth() - 1, 1)
          : startMs - (gran === "week" ? 7 : 1) * MS_PER_DAY
        const mode = trendsMode()
        return { startMs, endMs, previousStartMs, granularity: gran, trendsMode: mode,
          referenceNow: mode === "lock" ? trendsLockAnchor() : Math.max(trendsClock(), Date.now()),
          sessionSort: sortKey() === "tokens" ? "tokens" : "cost",
        }
      }

      function commitView(window: ReturnType<typeof requestedWindow>, request: LedgerPeriodRequest, result: ReadyHistory) {
        const previous = displayed()?.window
        const moved = previous && (previous.gran !== window.gran || previous.startMs !== window.startMs || previous.endMs !== window.endMs)
        // Publish the label, data, comparison, and chart together. A delayed or
        // failed request must never clear the previous period or relabel its totals.
        setDisplayed({ window, result, sessionSort: request.sessionSort ?? "tokens", trendsMode: request.trendsMode })
        if (moved) scroll.scrollToTop()
        setSelectedSessionIdx((idx) => moved ? 0 : Math.min(idx, Math.max(0, result.sessions.length - 1)))
        const offsets = computeMinOffsets(result.earliestTs, now)
        setMinMonthOffset(offsets.minMonthOffset)
        setMinWeekOffset(offsets.minWeekOffset)
        setMinDayOffset(offsets.minDayOffset)
      }

      async function loadData() {
        if (cleanedUp) return
        const seq = ++loadSeq
        const window = requestedWindow()
        const { startMs, endMs, gran } = window
        const request = historyRequest(window)
        const key = `${gran}:${startMs}:${endMs}`
        if (key !== requestedKey || phase() === "ready" || phase() === "error") {
          requestedKey = key
          clearTimeout(loadingTimer)
          setShowLoading(false)
          setPhase("loading")
          loadingTimer = setTimeout(() => {
            if (!cleanedUp && requestedKey === key) setShowLoading(true)
          }, USAGE_LOADING_GRACE_MS)
        }
        const onScreen = displayed()?.window
        const moved = !onScreen || onScreen.gran !== gran || onScreen.startMs !== startMs || onScreen.endMs !== endMs
        // Keep the current view until a week/day navigation has one settled
        // result. A saved or legacy preview here can cause a second visible swap.
        const waitForSettledPeriod = gran !== "month" && moved
        if (moved && !waitForSettledPeriod) {
          const cached = ledger.cachedHistory(request, !sessionView())
          if (cached) commitView(window, request, cached)
        }
        const result = await ledger.history(request)
        if (cleanedUp || seq !== loadSeq) return
        if (!result) {
          clearTimeout(loadingTimer)
          loadingTimer = undefined
          setPhase("error")
          return
        }
        if (result.kind === "indexing" || (waitForSettledPeriod && result.refreshing)) {
          setPhase("indexing")
          return
        }
        commitView(window, request, result)
        if (result.refreshing) setPhase("indexing")
        else {
          clearTimeout(loadingTimer)
          loadingTimer = undefined
          setPhase("ready")
        }
        scheduleOverflowCheck()
      }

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
          const current = displayed()
          if (!current) return ""
          const { usage: data, stats, trends } = current.result
          const currentSort = sortKey()
          const sortedModels = sortModels(data.models, currentSort, v2ModelTokenTotal).slice(0, MAX_MODELS)
          const { startMs, endMs, gran, offset } = current.window
          const period: ExportPeriod = {
            start: new Date(startMs).toISOString().slice(0, 10),
            end: new Date(endMs - 1).toISOString().slice(0, 10),
            granularity: gran,
          }
          const state = resolveProjection(data.totalCost, gran === "month" && offset === 0, getDayOfMonth(), getDaysInMonth())
          const projection = state.kind === "projected" ? state.projection : null
          const exportData = buildExportData({
            usage: data,
            v2TokenBasis: true,
            sortedModels,
            period,
            sortKey: currentSort,
            projection,
            periodStats: stats,
            trends,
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
          if (showTrends()) void loadData()
          else scheduleOverflowCheck()
          scroll.scrollToTop()
          return true
        }
        if (key === "l") {
          const next = trendsMode() === "follow" ? "lock" : "follow"
          if (next === "lock") setTrendsLockAnchor(Date.now())
          setTrendsMode(next)
          setTrendsClock(Date.now())
          if (showTrends()) void loadData()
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
          void loadData()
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
          void loadData()
          return true
        }
        if (key === "r") {
          ledger.rescan(true)
          void loadData()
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
          void loadData()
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
          void loadData()
          return true
        }
        if (key === "o") {
          if (sessionView()) {
            setSortKey(k => toggleSessionSort(k === "tokens" ? "tokens" : "cost"))
            void loadData()
          } else {
            setSortKey(k => k === "tokens" ? "cost" : k === "cost" ? "price" : "tokens")
            scheduleOverflowCheck()
          }
          return true
        }
        if (key === "s") {
          setSessionView(v => !v)
          scroll.scrollToTop()
          if (sessionView()) void loadData()
          else scheduleOverflowCheck()
          return true
        }
        if (key === "enter" && sessionView()) {
          const list = topSessions()
          const s = list[selectedSessionIdx()]
          if (s) openAnalyze(host, s.id, ledger)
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

      // The host owns the v2 key layer under the current Solid root. Keep that
      // root for the whole dialog, not just for a single render callback.
      const dialogOwner = createOwnedInstance(() => {
        scheduleTrendsTick()
        const releaseKeys = registerDialogKeyLayer(host, {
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
        unsubscribeLedger = ledger.subscribe(scheduleLedgerRefresh)
        const firstLoad = setTimeout(() => {
          if (cleanedUp) return
          ledger.rescan()
          void loadData()
        }, 0)
        onCleanup(() => {
          clearTimeout(firstLoad)
          releaseKeys()
        })
      })

      const initialWindow = requestedWindow()
      const initialRequest = historyRequest(initialWindow)
      const cached = ledger.cachedHistory(initialRequest, true)
      if (cached) commitView(initialWindow, initialRequest, cached)

      function usageStatus() {
        if (displayed()) {
          if (phase() === "error") return "Update unavailable · showing previous data"
          if (phase() !== "ready") {
            const gran = granularity()
            if (gran !== visibleWindow().gran) return `Updating ${gran === "month" ? "monthly" : gran === "week" ? "weekly" : "daily"} usage…`
            if (showLoading()) return "Updating usage…"
          }
        }
        return scroll.hasOverflow() && scroll.isScrolled() ? "▲ more above" : " "
      }

      host.dialog.show(() => {
        // Lazily create both roots beneath the host's dialog Keymap.Provider.
        exporter = exporterOwner.get()
        dialogOwner.get()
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

        function periodLabel() {
          const { label, gran, offset } = visibleWindow()
          const min = gran === "month" ? minMonthOffset() : gran === "week" ? minWeekOffset() : minDayOffset()
          const arrows = min === 0 ? "" : offset >= 0 ? " ←" : offset <= min ? " →" : " ← →"
          return `${gran === "week" ? "— " : ""}${label}${arrows}`
        }

        return (
          <>
          <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="column" gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <box flexDirection="row" gap={1}>
                <text fg={fg}><b>Usage{visibleWindow().gran === "week" ? " / weekly" : visibleWindow().gran === "day" ? " / daily" : ""}</b></text>
                <text fg={muted}>{periodLabel()}</text>
                {periodStats() && (
                  <text fg={muted}>{`\u00b7 ${periodStats()!.sessions} sessions \u00b7 ${periodStats()!.messages} messages`}</text>
                )}
              </box>
              <text fg={muted}>esc</text>
            </box>
            <text fg={muted}>{usageStatus()}</text>
            <scrollbox ref={(el) => scroll.scrollRef = el} maxHeight={dialogSizing().maxHeight} scrollbarOptions={{ visible: false }}>
              {!displayed() ? (
                phase() === "error" ? <box flexDirection="column" gap={1}>
                  <text fg={red}><b>Error Fetching Usage</b></text>
                  <text fg={muted}>The usage ledger is unavailable. Try reloading the configuration.</text>
                </box> : <text fg={muted}>{showLoading() ? `${phase() === "indexing" ? "Indexing usage history" : "Loading usage data"}…` : " "}</text>
              ) : sessionView() ? (
                (() => {
                  const list = topSessions()
                  const sortForSessions = displayed()!.sessionSort
                  if (list.length === 0) {
                    return <text fg={muted}>{"\u2014"} No root sessions for {visibleWindow().label}</text>
                  }
                  return (
                    <box paddingBottom={0} flexDirection="column" gap={0}>
                      <text fg={fg}><b>Top Sessions</b> (period usage · top {list.length} · sorted by {sortForSessions})</text>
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
                  const current = displayed()!
                  const { gran, label, offset } = current.window
                  const data = current.result.usage
                  const { models, totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalReasoning, totalCost } = data
                  const sortedModels = sortModels(models, sortKey(), v2ModelTokenTotal).slice(0, MAX_MODELS)
                  const totalTokens = v2ModelTokenTotal(data)
                  const moneySort = sortKey() === "cost" || sortKey() === "price"
                  const shareTotal = moneySort ? totalCost : totalTokens
                  const hasCost = totalCost > 0
                  const emptyResult = models.length === 0 && totalTokens === 0 && (totalCacheRead ?? 0) === 0 && !hasCost
                  const trends = showTrends() ? current.result.trends : null

                  const summary = (
                    <>
                      <text fg={fg}>Total: {fmt(totalTokens)} tokens{hasCost ? ` (${fmtCost(totalCost)})` : ""}{(() => {
                        const d = formatPercentDiff(totalTokens, current.result.previousTokens)
                        if (d.text === "\u2014") return ""
                        return `  ${d.arrow} ${d.text}`
                      })()}</text>
                      <text fg={muted}>  {"\u2191"} Non-cached input:  {fmt(totalInput)} tokens</text>
                      <text fg={muted}>  {"\u2193"} Visible output: {fmt(totalOutput)} tokens</text>
                      <text fg={muted}>  {"\u2726"} Reasoning:     {fmt(totalReasoning ?? 0)} tokens</text>
                      <text fg={muted}>  {"\u25ce"} Cached read:   {fmt(totalCacheRead ?? 0)} tokens</text>
                      <text fg={muted}>  {"\u270e"} Cache write:   {fmt(totalCacheWrite ?? 0)} tokens</text>
                      {totalTokens > 0 && !hasCost && (
                        // OpenCode v2 stores the endpoint-reported cost and
                        // treats a reported zero as authoritative, so
                        // subscription providers (OpenCode Go) record $0 for
                        // real usage. The plugin does NOT estimate a price;
                        // flag it so "free" is not misread as "no cost".
                        <text fg={muted}>  provider reported no cost {"\u2014"} token counts are reliable</text>
                      )}
                      {(() => {
                        const state = resolveProjection(totalCost, gran === "month" && offset === 0, getDayOfMonth(), getDaysInMonth())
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
                    const series = trends
                    const max = Math.max(...series.values)
                    const labelPad = Math.max(0, ...series.labels.map(l => l.length))
                    const windowDesc = `last ${series.values.length} ${gran === "month" ? "months" : gran === "week" ? "weeks" : "days"}`
                    return (
                      <box paddingBottom={1}>
                        {summary}
                        <text> </text>
                        <box flexDirection="row" gap={1}>
                          <text fg={fg}><b>Trends</b></text>
                          <text fg={muted}>· {windowDesc} · {current.trendsMode === "follow" ? "Live" : "Pinned to viewed period"}</text>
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
                      <text fg={fg}><b>Per Model</b> (top {sortedModels.length} · sorted by {sortKey()})</text>
                      <text> </text>
                      {sortedModels.map((m, i) => {
                        const modelTokens = v2ModelTokenTotal(m)
                        const shareValue = moneySort ? m.totalCost : modelTokens
                        const pct = shareTotal > 0 ? (shareValue / shareTotal) * 100 : 0
                        const displayName = `${m.providerID}/${m.modelID}`
                        const modelHasCost = m.totalCost > 0
                        const cpm = costPerMillion(m, v2ModelTokenTotal)
                        const eff = cpm === null ? "" : (m.totalCost === 0 ? " \u00b7 reported $0" : ` \u00b7 ${fmtCostPerMillion(cpm)}`)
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
            {displayed() && (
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
                    <text fg={muted}>{visibleWindow().gran}</text>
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
        unsubscribeLedger?.()
        clearTimeout(trendsTimer)
        clearTimeout(refreshTimer)
        clearTimeout(loadingTimer)
        try { dialogOwner.dispose() } catch { /* Already closed. */ }
      })
    },
  })
}
