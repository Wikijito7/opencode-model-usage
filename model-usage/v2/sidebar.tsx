/** @jsxImportSource @opentui/solid */
/**
 * model-usage — v2 usage sidebar.
 *
 * Reads the OpenCode 2.0.27 TUI data API (`context.data`) reactively instead of
 * the v1 `api.state`/`api.client` pair: session model, session family, message
 * list, and model pricing all come from the host's projected stores. Token/cost
 * math lives in the pure `sidebar-domain` module.
 *
 * Cost estimation + provider quota (GitHub Copilot, opencode-go) are unchanged
 * from v1 apart from the data source. Quota lives in the module-level
 * `quota-store` (SWR + TTL + single-flight + one global interval) so switching
 * sessions no longer drops the cache and refetches on every mount.
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"
import type { SemanticThemePalette, ThemeColorValue } from "../wlib/src/core/theme"
import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import type { GoQuotaBar } from "../types"
import { log as logFn } from "../helpers/debug"
import { isCopilotModel, isOpencodeGoModel, buildUsageHeaderLabel, type ActiveModelInfo } from "../helpers/model"
import { buildProgressBar, getQuotaLabel, formatDuration } from "../helpers/format"
import { projectBurnRate, MIN_ELAPSED_DAYS } from "../helpers/projection"
import { getDaysInMonth, getDayOfMonth, getMonthEndLabel } from "../helpers/dates"
import { PLUGIN_VERSION } from "../version"
import {
  quotaInfo,
  quotaLoading,
  quotaError,
  goQuota,
  goQuotaLoading,
  goQuotaError,
  goAuthAvailable,
  setActiveQuotaKind,
  refreshCopilotQuota,
  refreshGoQuota,
  retainQuotaRefresh,
  QUOTA_EVENT_MIN_INTERVAL_MS,
} from "./quota-store"
import {
  EMPTY_SIDEBAR_TOTALS,
  toPricing,
  buildPricingLookup,
  computeV2SidebarTotals,
  sumSidebarTotals,
  getUsageThemeColor,
  getProjectionThemeColor,
  type PricingLookup,
  type SidebarTotals,
  type UsageStatusColors,
} from "./sidebar-domain"

const log = logFn

// Optional timing instrumentation for the slow 20k→32k→90M family climb.
// Off by default: the helper stays, the forced logging does not run hot paths.
const FORCE_DEBUG_FAMILY_TIMING = false

function familyTiming(label: string, detail?: unknown): void {
  if (!FORCE_DEBUG_FAMILY_TIMING) return
  const stamp = `[family-timing] t=${Date.now()} perf=${performance.now().toFixed(1)}ms`
  if (detail === undefined) {
    log(`${stamp} ${label}`)
    return
  }
  let serialized: string
  try {
    serialized = JSON.stringify(detail)
  } catch {
    serialized = String(detail)
  }
  log(`${stamp} ${label}`, serialized)
}

function totalsDetail(totals: SidebarTotals): Record<string, number> {
  return {
    peakInput: totals.peakInputTokens,
    nonCachedInput: totals.nonCachedInput,
    output: totals.outputTokens,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    inputCost: +totals.inputCost.toFixed(6),
    outputCost: +totals.outputCost.toFixed(6),
  }
}

/** How often the (cheap) telemetry fingerprint may trigger a totals rebuild. */
const TOTALS_THROTTLE_MS = 200

log(`=== usage-sidebar(v2) v${PLUGIN_VERSION} loaded ===`)

/**
 * Parse a v1-style `provider/model` config string.
 *
 * v2's plugin `Context` intentionally does not expose the merged config, so
 * config.model is read defensively: a future host that adds it gets the v1
 * precedence for free. When it is unavailable, the session's own model is the
 * authoritative source (better than v1 for historical sessions).
 */
function parseConfigModel(ref: unknown): ActiveModelInfo | null {
  if (typeof ref !== "string") return null
  const trimmed = ref.trim()
  if (trimmed.length === 0) return null
  const slash = trimmed.indexOf("/")
  if (slash > 0) {
    return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) }
  }
  return { providerID: null, modelID: trimmed }
}

/**
 * Resolve the active model for display.
 *
 * Precedence: (defensive) config.model → session.model → prompt model → last
 * assistant message. v1 gave config.model top priority; v2 has no config on the
 * context, so session.model is used instead of the old last-assistant fallback
 * (a subagent/resumed session's model is more accurate than its transcript).
 */
function getActiveModel(
  context: Plugin.Context,
  sessionID: string,
): ActiveModelInfo | null {
  try {
    const config = (context as Plugin.Context & { config?: { model?: string } }).config
    const fromConfig = parseConfigModel(config?.model)
    if (fromConfig) return fromConfig

    const session = context.data.session.get(sessionID)
    const sessionModel = session?.model
    if (sessionModel) {
      return { providerID: sessionModel.providerID, modelID: sessionModel.id }
    }

    const prompt = context.ui.model.current()
    if (prompt) {
      return { providerID: prompt.providerID, modelID: prompt.modelID }
    }

    const messages = context.data.session.message.list(sessionID) ?? []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { type?: string; model?: { providerID: string; id: string } }
      if (m.type === "assistant" && m.model) {
        return { providerID: m.model.providerID, modelID: m.model.id }
      }
    }
  } catch (err) {
    log("getActiveModel error:", String(err))
  }
  return null
}

function safeRoot(context: Plugin.Context, sessionID: string): string {
  try {
    return context.data.session.root(sessionID)
  } catch {
    return sessionID
  }
}

// ─── Rendering helpers ────────────────────────────────────────────────────────

function renderProjectionLine(usedPct: number, muted: ThemeColorValue, statusColors: UsageStatusColors) {
  if (usedPct <= 0) return null
  const elapsedDays = getDayOfMonth()
  const totalDays = getDaysInMonth()
  const endLabel = getMonthEndLabel()
  if (elapsedDays < MIN_ELAPSED_DAYS) {
    const n = MIN_ELAPSED_DAYS - elapsedDays
    return <text fg={muted}>calculating projection... {n} {n === 1 ? "day" : "days"} to show</text>
  }
  const proj = projectBurnRate(usedPct, elapsedDays, totalDays)
  return proj
    ? <text fg={getProjectionThemeColor(proj.pct, statusColors)}>{Math.round(proj.pct)}% projected by {endLabel}</text>
    : null
}

/**
 * Render a single Go quota window. A missing window (null bar) is shown as
 * explicitly unavailable — never as a fake `0%` with an empty bar.
 */
function GoQuotaWindow(props: { label: string; bar: GoQuotaBar | null; muted: ThemeColorValue; statusColors: UsageStatusColors }) {
  if (!props.bar) {
    return (
      <>
        <text fg={props.muted}>{props.label}</text>
        <text fg={props.muted}>Unavailable</text>
      </>
    )
  }
  const color = getUsageThemeColor(props.bar.usagePercent, props.statusColors)
  return (
    <>
      <text fg={props.muted}>{props.label}</text>
      <text fg={color}>
        {props.bar.usagePercent}% · resets in {formatDuration(props.bar.resetInSec)}
      </text>
      <text fg={color}>{buildProgressBar(props.bar.usagePercent)}</text>
    </>
  )
}

export interface UsageSidebarProps {
  context: Plugin.Context
  host: WlibHost<SemanticThemePalette>
  session_id: string
  /**
   * Authoritative family totals from the persistent-message DB, injected by
   * `sidebar-data.tsx` (stale-while-revalidate). When set, the sidebar renders
   * these instead of aggregating the in-memory `message.list` window (which
   * only holds the newest ~20 messages). A plain value or a Solid accessor is
   * accepted; `null`/omitted — including the first paint before the deferred
   * DB refresh lands — falls back to the in-memory aggregation below.
   */
  familyTotals?: SidebarTotals | (() => SidebarTotals | null) | null
  /**
   * Price index built once by the DB wrapper from the same model catalog. When
   * provided, the in-memory fallback reuses it instead of rebuilding an
   * identical Map on every catalog change.
   */
  pricingLookup?: PricingLookup | (() => PricingLookup) | null
}

function readProvidedPricing(value: UsageSidebarProps["pricingLookup"]): PricingLookup | null {
  if (typeof value === "function") return value()
  return value ?? null
}

function readInjectedTotals(value: UsageSidebarProps["familyTotals"]): SidebarTotals | null {
  if (typeof value === "function") return value()
  return value ?? null
}

function UsageSidebar(props: UsageSidebarProps) {
  log("UsageSidebar(v2): rendering! session_id:", props.session_id)

  const activeModelInfo = createMemo(() => getActiveModel(props.context, props.session_id))
  const currentModel = createMemo(() => activeModelInfo()?.modelID ?? null)
  const currentProvider = createMemo(() => activeModelInfo()?.providerID ?? null)

  const isCopilotActive = createMemo(
    () => isCopilotModel(currentModel() ?? "") || isCopilotModel(currentProvider() ?? ""),
  )
  const isOpenCodeGoActive = createMemo(
    () => isOpencodeGoModel(currentModel() ?? "") || isOpencodeGoModel(currentProvider() ?? ""),
  )

  // Pricing is built only when the location's model catalog changes, never per
  // streaming delta, and only when the wrapper did not hand us its index. The
  // lookup is a Map so per-message resolution is O(1).
  const pricing = createMemo<PricingLookup>(() => {
    const provided = readProvidedPricing(props.pricingLookup)
    if (provided) return provided
    return buildPricingLookup(toPricing(props.context.data.location.model.list(props.context.location)))
  })

  const familyIDs = createMemo(() => {
    const family = props.context.data.session.family(props.session_id)
    return family.length > 0 ? family : [props.session_id]
  })

  /**
   * Cheap reactive fingerprint of everything that can change the totals.
   *
   * Streaming text/tool deltas mutate a message's `content`, which totals do
   * not read; only token/cost numbers, the per-message model identity (pricing
   * input) and the message count are touched here. This keeps the expensive
   * aggregation from re-running on every delta.
   */
  function totalsFingerprint(): string {
    let count = 0
    let input = 0
    let output = 0
    let read = 0
    let write = 0
    let cost = 0
    const modelKeys: string[] = []
    for (const id of familyIDs()) {
      const messages = props.context.data.session.message.list(id) ?? []
      count += messages.length
      for (const raw of messages) {
        if (!raw || typeof raw !== "object") continue
        const m = raw as {
          type?: string
          tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } }
          cost?: number
          model?: { id?: string; providerID?: string }
        }
        if (m.type !== "assistant" || !m.tokens) continue
        input += m.tokens.input ?? 0
        output += m.tokens.output ?? 0
        read += m.tokens.cache?.read ?? 0
        write += m.tokens.cache?.write ?? 0
        cost += m.cost ?? 0
        // Pricing is resolved per message, so a model swap must invalidate the
        // totals even when every token/cost counter is unchanged.
        modelKeys.push(`${m.model?.providerID ?? ""}/${m.model?.id ?? ""}`)
      }
    }
    return `${count}:${input}:${output}:${read}:${write}:${cost}:${modelKeys.join(",")}`
  }

  const [totals, setTotals] = createSignal<SidebarTotals>(EMPTY_SIDEBAR_TOTALS)

  function computeTotalsNow() {
    const injected = readInjectedTotals(props.familyTotals)
    if (injected) {
      familyTiming("setTotals injected", totalsDetail(injected))
      setTotals(injected)
      return
    }
    // Reads run outside the reactive effect (timer / leading edge untracked),
    // so they observe the current store without subscribing the effect to it.
    const lookup = pricing()
    const perSession: SidebarTotals[] = []
    for (const id of familyIDs()) {
      const messages = props.context.data.session.message.list(id) ?? []
      perSession.push(computeV2SidebarTotals(messages, lookup))
    }
    const totals = sumSidebarTotals(perSession)
    familyTiming("setTotals in-memory", { sessions: perSession.length, ...totalsDetail(totals) })
    setTotals(totals)
  }

  let totalsTimer: ReturnType<typeof setTimeout> | undefined
  let lastTotalsAt = 0

  function scheduleTotals() {
    const now = Date.now()
    const elapsed = now - lastTotalsAt
    if (elapsed >= TOTALS_THROTTLE_MS) {
      lastTotalsAt = now
      computeTotalsNow()
      return
    }
    if (totalsTimer !== undefined) return
    totalsTimer = setTimeout(() => {
      totalsTimer = undefined
      lastTotalsAt = Date.now()
      computeTotalsNow()
    }, TOTALS_THROTTLE_MS - elapsed)
  }

  createEffect(() => {
    props.session_id
    // Read the injected accessor first: while the DB family totals are present
    // they are authoritative, so the expensive in-memory scan (fingerprint over
    // every assistant message + pricing resolution) is skipped entirely. When
    // they become `null` (first paint, session switch, DB gone) this effect
    // re-runs through the accessor and falls back to the aggregation below.
    const injected = readInjectedTotals(props.familyTotals)
    if (injected) {
      familyTiming("setTotals injected (effect)", totalsDetail(injected))
      setTotals(injected)
      return
    }

    // Track the cheap inputs only; the heavy work is scheduled untracked.
    totalsFingerprint()
    pricing()
    familyIDs()
    props.session_id
    untrack(scheduleTotals)
  })

  onCleanup(() => {
    if (totalsTimer !== undefined) {
      clearTimeout(totalsTimer)
      totalsTimer = undefined
    }
  })

  // Reactive quota: a model that resolves after mount (or a mid-session model
  // switch) immediately points the store at the right quota source. The store
  // itself enforces TTL/single-flight, so repeated runs are cheap.
  createEffect(() => {
    if (isCopilotActive()) setActiveQuotaKind("copilot")
    else if (isOpenCodeGoActive()) setActiveQuotaKind("go")
    else setActiveQuotaKind(null)
  })

  onMount(() => {
    const releaseRefresh = retainQuotaRefresh()
    onCleanup(releaseRefresh)

    // Compaction can move quota usage; refresh on both boundaries when the
    // event belongs to this session family. The handler reads the *current*
    // `props.session_id` (not a stale mount-time capture) and the *current*
    // model memos, so a mid-session switch is respected.
    const onCompaction = (event: { data: { sessionID: string } }) => {
      const eventSessionID = event.data?.sessionID
      if (!eventSessionID) return
      if (safeRoot(props.context, eventSessionID) !== safeRoot(props.context, props.session_id)) return
      if (isCopilotActive()) {
        void refreshCopilotQuota({ minIntervalMs: QUOTA_EVENT_MIN_INTERVAL_MS })
      }
      if (isOpenCodeGoActive()) {
        void refreshGoQuota({ minIntervalMs: QUOTA_EVENT_MIN_INTERVAL_MS })
      }
    }

    // v2 emits `started` (pre) and `ended` (post, with final usage). Listening
    // to both catches a compaction that was already running when the sidebar
    // mounted; `ended` is the authoritative refresh.
    const offStarted = props.context.data.on("session.compaction.started", onCompaction)
    const offEnded = props.context.data.on("session.compaction.ended", onCompaction)
    onCleanup(offStarted)
    onCleanup(offEnded)
  })

  const { fg, muted, success, warning, red } = props.host.theme()
  const statusColors: UsageStatusColors = { success, warning, red }

  const usagePercentage = createMemo(() => {
    const quota = quotaInfo()
    if (!quota || quota.unlimited) return 0
    const used = quota.entitlement * (1 - quota.percentRemaining / 100) + quota.overageCount
    if (quota.entitlement === 0) return 0
    return (used / quota.entitlement) * 100
  })

  const usageColor = createMemo(() => getUsageThemeColor(usagePercentage(), statusColors))
  const hasActiveModel = createMemo(() => !!activeModelInfo())

  const providerLabel = createMemo(() => {
    const info = activeModelInfo()
    if (!info) return "Usage"
    return buildUsageHeaderLabel(info.providerID, info.modelID)
  })

  const cacheHitRate = createMemo(() => {
    const cacheRead = totals().cacheRead ?? 0
    const nonCached = totals().nonCachedInput ?? 0
    const total = cacheRead + nonCached
    if (total === 0) return null
    return Math.round((cacheRead / total) * 100)
  })

  return (
    <box flexDirection="column" gap={0}>
      {hasActiveModel() ? (
        <>
          <text fg={fg}><strong>{providerLabel()}</strong></text>
          <text fg={muted}>Cost estimation</text>
          {/*
            ↑ is billed (non-cached) input. Cache-read tokens are the cached
            context re-sent on every call, so their family-wide sum is not a
            measure of how much the user typed; showing it as ↑ inflated the
            line by orders of magnitude (191M vs ~2M billed). Cache read is
            reported on its own ◎ line, matching the /usage dialog. The $
            shard stays input-side (billed + cache pricing); tokens are
            billed-only.
          */}
          <text fg={fg}>{("↑ " + (totals().nonCachedInput ?? 0).toLocaleString() + " tokens").padEnd(26) + "$" + totals().inputCost.toFixed(2)}</text>
          <text fg={fg}>{("↓ " + totals().outputTokens.toLocaleString() + " tokens").padEnd(26) + "$" + totals().outputCost.toFixed(2)}</text>
          {(totals().reasoningTokens ?? 0) > 0 ? (
            <text fg={muted}>{"✦ " + (totals().reasoningTokens ?? 0).toLocaleString() + " reasoning"}</text>
          ) : null}
          {(totals().cacheRead ?? 0) > 0 ? (
            <text fg={muted}>{"◎ " + (totals().cacheRead ?? 0).toLocaleString() + " cache read"}</text>
          ) : null}
          {(totals().cacheWrite ?? 0) > 0 ? (
            <text fg={muted}>{"✎ " + (totals().cacheWrite ?? 0).toLocaleString() + " cache write"}</text>
          ) : null}
          {cacheHitRate() !== null ? (
            <text fg={fg}>{cacheHitRate() + "% cache hit"}</text>
          ) : null}
          <text fg={fg}>
            {"Total".padEnd(26) + "$" + ((totals().inputCost ?? 0) + (totals().outputCost ?? 0)).toFixed(2)}
          </text>
          {isCopilotActive() ? (
            <>
              <text fg={muted}>Monthly quota</text>
              {!process.env.GITHUB_TOKEN ? (
                // Warning state: the v2 palette exposes a semantic warning token.
                <text fg={warning}>No token provided (set GITHUB_TOKEN)</text>
              ) : quotaInfo()?.unlimited ? (
                <text fg={success}>Unlimited</text>
              ) : quotaInfo() ? (
                <box flexDirection="column" gap={0}>
                  <text fg={usageColor()}>{usagePercentage().toFixed(1)}% used</text>
                  <text fg={usageColor()}>{buildProgressBar(usagePercentage())}</text>
                  <text fg={fg}>
                    {(quotaInfo()!.entitlement - quotaInfo()!.remaining).toLocaleString()} / {quotaInfo()!.entitlement.toLocaleString()} {getQuotaLabel(quotaInfo()!)}
                  </text>
                  {renderProjectionLine(usagePercentage(), muted, statusColors)}
                </box>
              ) : quotaLoading() ? (
                <text fg={muted}>Loading...</text>
              ) : (
                <text fg={muted}>{quotaError() ?? "Unable to fetch quota"}</text>
              )}
            </>
          ) : isOpenCodeGoActive() ? (
            <>
              <text fg={muted}>Quota</text>
              {!goQuota() && goQuotaLoading() ? (
                <text fg={muted}>Loading...</text>
              ) : goQuota() ? (
                <box flexDirection="column" gap={0}>
                  <GoQuotaWindow label="Rolling (5h)" bar={goQuota()!.rolling} muted={muted} statusColors={statusColors} />
                  <GoQuotaWindow label="Weekly" bar={goQuota()!.weekly} muted={muted} statusColors={statusColors} />
                  <GoQuotaWindow label="Monthly" bar={goQuota()!.monthly} muted={muted} statusColors={statusColors} />
                  {goQuota()!.monthly ? renderProjectionLine(goQuota()!.monthly!.usagePercent, muted, statusColors) : null}
                </box>
              ) : (
                <box flexDirection="column" gap={0}>
                  <text fg={muted}>
                    {goAuthAvailable() ? (goQuotaError() ?? "Unable to fetch Go quota") : "No Go credentials configured"}
                  </text>
                  <text fg={muted}>Set OPENCODE_GO_API_KEY (or run opencode auth)</text>
                  <text fg={muted}>Legacy: OPENCODE_GO_AUTH_COOKIE + OPENCODE_GO_WORKSPACE_ID</text>
                </box>
              )}
            </>
          ) : null}
        </>
      ) : null}
    </box>
  )
}

export default UsageSidebar
