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
import { createEffect, createMemo, onCleanup, onMount } from "solid-js"
import type { GoQuotaBar } from "../types"
import { log as logFn } from "../helpers/debug"
import { isCopilotModel, isOpencodeGoModel, buildUsageHeaderLabel, type ActiveModelInfo } from "../helpers/model"
import { buildProgressBar, getQuotaLabel, formatDuration, getUsageColor as getUsageThemeColor, getProjectionColor as getProjectionThemeColor, type UsageStatusColors } from "../helpers/format"
import { projectBurnRate, MIN_ELAPSED_DAYS } from "../helpers/projection"
import { getDaysInMonth, getDayOfMonth, getMonthEndLabel } from "../helpers/dates"
import { summarizeV2Usage } from "../helpers/usage-accounting"
import { PLUGIN_VERSION } from "../version"
import {
  quotaInfo,
  quotaLoading,
  quotaError,
  goQuota,
  goQuotaLoading,
  goQuotaError,
  setActiveQuotaKind,
  refreshCopilotQuota,
  refreshGoQuota,
  retainQuotaRefresh,
  QUOTA_EVENT_MIN_INTERVAL_MS,
} from "./quota-store"
import { copilotQuotaUsage, type SidebarTotals } from "./sidebar-domain"

const log = logFn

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
  familyTotals: () => SidebarTotals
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

  const totals = () => props.familyTotals()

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

  const quotaUsage = createMemo(() => copilotQuotaUsage(quotaInfo()))
  const usagePercentage = () => quotaUsage().percent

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

  const usageTokens = createMemo(() => {
    const t = totals()
    return summarizeV2Usage({ input: t.nonCachedInput, output: t.outputTokens, cacheWrite: t.cacheWrite, reasoning: t.reasoningTokens })
  })

  return (
    <box flexDirection="column" gap={0}>
      {hasActiveModel() ? (
        <>
          <text fg={fg}><strong>{providerLabel()}</strong></text>
          <text fg={muted}>{totals().ledger.unavailable ? "Loaded sessions · split unavailable" : totals().ledger.projected ? "Usage (loaded sessions)" : "Cost estimation"}</text>
          <text fg={fg}>{("↑ " + usageTokens().input.toLocaleString() + " tokens").padEnd(26)
            + (totals().ledger.pending ? (totals().ledger.unavailable ? "—" : "…") : "$" + totals().inputCost.toFixed(2))}</text>
          <text fg={fg}>{("↓ " + usageTokens().output.toLocaleString() + " tokens").padEnd(26)
            + (totals().ledger.pending ? (totals().ledger.unavailable ? "—" : "…") : "$" + totals().outputCost.toFixed(2))}</text>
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
            {"Total".padEnd(26) + (totals().ledger.totalCost === null ? "…" : "$" +
              (totals().ledger.totalCost ?? 0).toFixed(2))}
          </text>
          {totals().ledger.totalCost === 0 && isOpenCodeGoActive() ? <text fg={muted}>reported $0</text> : null}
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
                    {quotaUsage().used.toLocaleString()} / {quotaInfo()!.entitlement.toLocaleString()} {getQuotaLabel(quotaInfo()!)}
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
                    {goQuotaError() ?? "Unable to fetch Go quota"}
                  </text>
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
