/** Presentation inputs from the v2 usage ledger or a labeled host projection. */
import type { UsagePrice } from "./usage-prices"
import type { CopilotQuotaInfo } from "../types"

/** Use the same count for the Copilot numerator, percentage, bar and projection. */
export function copilotQuotaUsage(quota: CopilotQuotaInfo | null) {
  if (!quota || quota.unlimited || !Number.isFinite(quota.entitlement) || quota.entitlement <= 0) return { used: 0, percent: 0 }
  // Remaining can go negative when overage is reported. The base share cannot
  // exceed the entitlement; count the provider's overage separately, once.
  const remaining = Number.isFinite(quota.remaining) ? quota.remaining : quota.entitlement
  const consumed = Math.max(0, Math.min(quota.entitlement, quota.entitlement - remaining))
  const used = consumed + (Number.isFinite(quota.overageCount) ? Math.max(0, quota.overageCount) : 0)
  return { used, percent: used / quota.entitlement * 100 }
}

export interface ModelLike {
  providerID?: string
  modelID?: string
  id?: string
  cost?: readonly UsagePrice[]
}

export interface SidebarTotals {
  outputTokens: number
  cacheRead: number
  cacheWrite: number
  reasoningTokens: number
  nonCachedInput: number
  inputCost: number
  outputCost: number
  /** The grand total is independent of the displayed shards. */
  ledger: { totalCost: number | null; pending: boolean; projected: boolean; unavailable?: boolean }
}

export const EMPTY_SIDEBAR_TOTALS: SidebarTotals = {
  outputTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoningTokens: 0,
  nonCachedInput: 0,
  inputCost: 0,
  outputCost: 0,
  ledger: { totalCost: null, pending: true, projected: true },
}
