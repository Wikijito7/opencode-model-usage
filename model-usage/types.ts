export interface CopilotQuotaInfo {
  percentRemaining: number
  entitlement: number
  remaining: number
  overageCount: number
  overagePermitted: boolean
  unlimited: boolean
  planType: "free" | "paid"
  quotaType: "premium" | "ai_credits"
}

export interface GoQuotaBar {
  usagePercent: number
  resetInSec: number
}

export interface GoQuotaInfo {
  rolling: GoQuotaBar | null
  weekly: GoQuotaBar | null
  monthly: GoQuotaBar | null
}

export interface ModelUsage {
  providerID: string
  modelID: string
  totalCost: number
  /** Non-cached (billed) input tokens. */
  totalInput: number
  totalOutput: number
  /** Cache-read input tokens (cached input). */
  totalCacheRead: number
  /** Cache-write input tokens. */
  totalCacheWrite: number
  /** Reasoning telemetry; v2 stores it separately from visible output. */
  totalReasoning: number
}

export interface UsageRow {
  model_id: string | null
  provider_id: string | null
  total_cost: number | null
  total_input: number | null
  total_output: number | null
  total_cache_read: number | null
  total_cache_write: number | null
  total_reasoning: number | null
}

/**
 * Aggregated usage for a window.
 *
 * `totalInput` is non-cached input. v2 shows input + cache writes + visible
 * output + reasoning as its headline and per-model total; cache reads are a
 * separate component. v1 retains its legacy presentation.
 */
export interface UsageData {
  models: ModelUsage[]
  totalInput: number
  totalOutput: number
  totalCacheRead: number
  totalCacheWrite: number
  totalReasoning: number
  totalCost: number
}

// ─── System token analysis (Tier 1-4) ─────────────────────────────────────────

export interface TokenEntry {
  label: string
  tokens: number
}

export interface SystemSnapshot {
  /** char/4 estimate of the full assembled system prompt */
  t: number
  /** ms timestamp of last measurement */
  ts: number
  /** per-fragment char/4 breakdown (top-N + "other"); absent on legacy entries */
  fragments?: TokenEntry[]
  /** raw assembled system prompt text; absent on legacy entries */
  rawText?: string
}

export interface ToolDefSnapshot {
  /** char/4 estimate of all assembled tool definitions */
  t: number
  /** ms timestamp of last measurement */
  ts: number
  /** per-tool char/4 breakdown */
  fragments: TokenEntry[]
  /** raw assembled tool definitions text */
  rawText: string
}

export type SystemSource = "telemetry (est.)" | "server" | "final system (est.)"
