/**
 * model-usage — v2 sidebar domain (pure).
 *
 * Aggregates per-session token/cost tallies from the legacy-mapped message
 * list (`message-adapter.toLegacyMessages`) so the v2 sidebar reads the v2 data
 * API reactively while the maths stays testable and host-free.
 *
 * Semantics:
 * - `nonCachedInput` = sum of billed input tokens (the sidebar's ↑ line).
 * - `cacheRead` = sum of cached input tokens, shown on its own ◎ line: the
 *   cache read is the full cached context re-sent every call, so folding it
 *   into ↑ inflates the count by orders of magnitude.
 * - `peakInputTokens` = max per-call context (input + cache read) in the
 *   in-memory path; the DB family aggregate can only sum the session columns.
 * - `outputTokens` = sum of assistant output tokens.
 * - cost is split price-weighted using the v2 `ModelInfo.cost` tiers, falling
 *   back to a token-proportional split when no pricing is found.
 */

import type { LegacyMessage } from "./message-adapter"
import type { FamilyModelUsage, FamilyTotals } from "../db"
import {
  getUsageColor,
  getProjectionColor,
  type UsageStatusColors,
} from "../helpers/format"

// ─── Quota status theme colors (pure) ─────────────────────────────────────────
//
// Maps a quota percentage to a semantic theme token so the v2 sidebar follows
// the active theme instead of hardcoding hex values. The threshold logic lives
// in the shared `helpers/format.ts` color helpers (strict `>`): healthy ≤75,
// warning >75 through 90, danger >90.
//
// Colors are `ThemeColorValue`s (`string | RGBA`) and are always passed through
// untouched — never string-coerced — so the host's RGBA objects survive.

export type { UsageStatusColors }
export { USAGE_WARNING_THRESHOLD, USAGE_DANGER_THRESHOLD } from "../helpers/format"

/**
 * Map a usage percentage to its semantic status token.
 *
 * Mirrors `helpers/format.ts:getUsageColor`'s strict thresholds:
 * `>90` red, `>75` warning, otherwise success.
 */
export const getUsageThemeColor = getUsageColor

/**
 * Map a projected month-end percentage to a semantic status token.
 *
 * Mirrors the v1 projection line: success while the projection stays within
 * the quota (≤100), red when it overshoots it.
 */
export const getProjectionThemeColor = getProjectionColor

/** Structural view of a v2 `ModelInfo` (only pricing is consumed). */
export interface ModelLike {
  providerID?: string
  modelID?: string
  id?: string
  cost?: ReadonlyArray<{
    /** Context-tier marker. An entry without a tier is the model's base price. */
    tier?: { type: string; size: number }
    input: number
    output: number
    cache?: { read?: number; write?: number }
  }>
}

export interface PricingEntry {
  providerID?: string
  modelID: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface SidebarTotals {
  /**
   * Largest context (input + cache read) observed in a session. The DB-derived
   * family aggregate has no per-call maximum, so it falls back to the summed
   * context there — never render this as "input tokens": cache read is the
   * full context re-sent every call and its sum dwarfs the billed input. The
   * sidebar's ↑ line uses `nonCachedInput` and shows `cacheRead` separately.
   */
  peakInputTokens: number
  /** Assistant output tokens (reasoning, when reported, is a subset). */
  outputTokens: number
  /** Cached input (cache read) tokens. */
  cacheRead: number
  /** Cache-write tokens. */
  cacheWrite: number
  /** Reasoning tokens (reported separately; overlaps output). */
  reasoningTokens: number
  /** Non-cached (billed) input tokens. */
  nonCachedInput: number
  inputCost: number
  outputCost: number
}

export const EMPTY_SIDEBAR_TOTALS: SidebarTotals = {
  peakInputTokens: 0,
  outputTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoningTokens: 0,
  nonCachedInput: 0,
  inputCost: 0,
  outputCost: 0,
}

/**
 * Flatten v2 model definitions into a price lookup keyed by provider+model id.
 *
 * The v2 catalog describes a model's price as an array of cost tiers. The
 * untiered entry (`tier` absent) is the model's base price and must win over a
 * context-tier entry: `cost[0]` is not guaranteed to be the base price (a
 * context tier may be listed first). Fall back to `cost[0]` for catalogs that
 * only publish tiered entries.
 */
export function toPricing(models: readonly ModelLike[] | undefined): PricingEntry[] {
  const out: PricingEntry[] = []
  for (const m of models ?? []) {
    const modelID = m.modelID ?? m.id
    if (!modelID) continue
    const costs = m.cost
    if (!costs || costs.length === 0) continue
    const tier = costs.find((c) => c.tier === undefined) ?? costs[0]
    if (!tier) continue
    out.push({
      providerID: m.providerID,
      modelID,
      input: tier.input ?? 0,
      output: tier.output ?? 0,
      cacheRead: tier.cache?.read ?? 0,
      cacheWrite: tier.cache?.write ?? 0,
    })
  }
  return out
}

/**
 * Indexed price lookup. Building this once per pricing snapshot removes the
 * per-message linear `find` from the totals loop, which runs over every
 * assistant message in a session family.
 */
export interface PricingLookup {
  /** provider-id + model-id → entry (exact match, first wins). */
  readonly exact: ReadonlyMap<string, PricingEntry>
  /** model-id → first entry (provider-agnostic fallback). */
  readonly byModel: ReadonlyMap<string, PricingEntry>
}

function pricingKey(providerID: string, modelID: string): string {
  // NUL cannot appear in a provider/model id, so the key cannot collide.
  return `${providerID}\u0000${modelID}`
}

export function buildPricingLookup(pricing: readonly PricingEntry[]): PricingLookup {
  const exact = new Map<string, PricingEntry>()
  const byModel = new Map<string, PricingEntry>()
  for (const entry of pricing) {
    if (!byModel.has(entry.modelID)) byModel.set(entry.modelID, entry)
    if (entry.providerID !== undefined) {
      const key = pricingKey(entry.providerID, entry.modelID)
      if (!exact.has(key)) exact.set(key, entry)
    }
  }
  return { exact, byModel }
}

/**
 * Resolve a pricing entry for a model.
 *
 * Identity is provider **plus** model id where the data supports it: two
 * providers can expose the same model id (e.g. `claude`) at different prices,
 * so an exact provider+model match wins. When the caller has no provider, or no
 * exact match exists, fall back to the previous model-id-only lookup so
 * existing behaviour is preserved.
 */
function findPricingInLookup(
  lookup: PricingLookup,
  modelID: string | undefined,
  providerID: string | undefined,
): PricingEntry | undefined {
  if (!modelID) return undefined
  if (providerID !== undefined) {
    const exact = lookup.exact.get(pricingKey(providerID, modelID))
    if (exact) return exact
  }
  return lookup.byModel.get(modelID)
}

/** Price-weighted input/output split; token-proportional when unpriced. */
function splitAssistantCostWithLookup(
  deltaInput: number,
  deltaCacheRead: number,
  deltaOutput: number,
  deltaCost: number,
  modelID: string | undefined,
  lookup: PricingLookup,
  providerID?: string,
  deltaCacheWrite = 0,
): { inputCost: number; outputCost: number } {
  const entry = findPricingInLookup(lookup, modelID, providerID)
  const inputPrice = entry?.input ?? 0
  const outputPrice = entry?.output ?? 0
  const cacheReadPrice = entry?.cacheRead ?? 0
  const cacheWritePrice = entry?.cacheWrite ?? 0

  // Fall back to a token-proportional split only when the tier carries no
  // pricing at all. A zero input/output price with a non-zero cache price
  // (cache-only tier) is still pricing and must flow through the
  // price-weighted split so its share is not silently ignored.
  if (inputPrice === 0 && outputPrice === 0 && cacheReadPrice === 0 && cacheWritePrice === 0) {
    const totalTok = deltaInput + deltaCacheRead + deltaCacheWrite + deltaOutput
    if (totalTok === 0) return { inputCost: 0, outputCost: 0 }
    return {
      inputCost: (deltaCost * (deltaInput + deltaCacheRead + deltaCacheWrite)) / totalTok,
      outputCost: (deltaCost * deltaOutput) / totalTok,
    }
  }

  const inputWeight =
    (deltaInput * inputPrice + deltaCacheRead * cacheReadPrice + deltaCacheWrite * cacheWritePrice) / 1_000_000
  const outputWeight = (deltaOutput * outputPrice) / 1_000_000
  const totalWeight = inputWeight + outputWeight
  if (totalWeight === 0) return { inputCost: 0, outputCost: 0 }

  return {
    inputCost: (deltaCost * inputWeight) / totalWeight,
    outputCost: (deltaCost * outputWeight) / totalWeight,
  }
}

/**
 * Price-weighted input/output split; token-proportional when unpriced.
 *
 * Kept as the array-taking public entry point for callers that have not built
 * a `PricingLookup`. The sidebar's hot path uses `buildPricingLookup` once and
 * `computeV2SidebarTotals` so this is not rebuilt per message.
 */
export function splitAssistantCost(
  deltaInput: number,
  deltaCacheRead: number,
  deltaOutput: number,
  deltaCost: number,
  modelID: string | undefined,
  pricing: readonly PricingEntry[],
  providerID?: string,
  deltaCacheWrite = 0,
): { inputCost: number; outputCost: number } {
  return splitAssistantCostWithLookup(
    deltaInput,
    deltaCacheRead,
    deltaOutput,
    deltaCost,
    modelID,
    buildPricingLookup(pricing),
    providerID,
    deltaCacheWrite,
  )
}

/** Aggregate one session's assistant telemetry into sidebar totals. */
export function computeSidebarTotals(
  messages: readonly LegacyMessage[],
  pricing: readonly PricingEntry[],
): SidebarTotals {
  const lookup = buildPricingLookup(pricing)
  let peakInputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoningTokens = 0
  let nonCachedInput = 0
  let inputCost = 0
  let outputCost = 0

  for (const msg of messages) {
    const info = msg.info
    if (info.role !== "assistant") continue
    const tokens = info.tokens
    if (!tokens) continue
    const input = tokens.input ?? 0
    const read = tokens.cache?.read ?? 0
    const write = tokens.cache?.write ?? 0
    const out = tokens.output ?? 0
    const reasoning = tokens.reasoning ?? 0
    const cost = info.cost ?? 0

    const contextSize = input + read
    if (contextSize > peakInputTokens) peakInputTokens = contextSize

    outputTokens += out
    cacheRead += read
    cacheWrite += write
    reasoningTokens += reasoning
    nonCachedInput += input

    if (cost > 0) {
      const split = splitAssistantCostWithLookup(
        input,
        read,
        out,
        cost,
        info.modelID,
        lookup,
        info.providerID,
        write,
      )
      inputCost += split.inputCost
      outputCost += split.outputCost
    }
  }

  return {
    peakInputTokens,
    outputTokens,
    cacheRead,
    cacheWrite,
    reasoningTokens,
    nonCachedInput,
    inputCost,
    outputCost,
  }
}

/**
 * Minimal structural view of a v2 assistant message: only the telemetry the
 * sidebar totals need. Deliberately excludes `content` so a 20-message window
 * full of tool output / base64 attachments is never traversed.
 */
export interface V2TelemetryMessage {
  readonly type?: string
  readonly tokens?: {
    readonly input?: number
    readonly output?: number
    readonly reasoning?: number
    readonly cache?: { readonly read?: number; readonly write?: number }
  }
  readonly cost?: number
  readonly model?: { readonly id?: string; readonly providerID?: string }
}

/**
 * Aggregate v2 messages directly, without mapping them through
 * `toLegacyMessages`.
 *
 * The v1-shaped adapter maps every text/reasoning/tool `content` entry and every
 * user file (including base64 payloads). That work is irrelevant to totals, so
 * doing it per streaming update over the whole family was quadratic. This loop
 * reads only assistant token/cost numbers.
 *
 * Pricing is a prebuilt `PricingLookup` so model resolution is O(1) per message.
 *
 * The `readonly PricingEntry[]` overload is deprecated: it rebuilds the lookup
 * on every call (`buildPricingLookup`). New callers must pass a `PricingLookup`;
 * the array form only remains for legacy call sites.
 */
export function computeV2SidebarTotals(
  messages: readonly unknown[],
  pricing: readonly PricingEntry[] | PricingLookup,
): SidebarTotals {
  const lookup = "exact" in pricing ? pricing : buildPricingLookup(pricing)
  let peakInputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoningTokens = 0
  let nonCachedInput = 0
  let inputCost = 0
  let outputCost = 0

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const msg = raw as V2TelemetryMessage
    if (msg.type !== "assistant") continue
    const tokens = msg.tokens
    if (!tokens) continue
    const input = tokens.input ?? 0
    const read = tokens.cache?.read ?? 0
    const write = tokens.cache?.write ?? 0
    const out = tokens.output ?? 0
    const reasoning = tokens.reasoning ?? 0
    const cost = msg.cost ?? 0

    const contextSize = input + read
    if (contextSize > peakInputTokens) peakInputTokens = contextSize

    outputTokens += out
    cacheRead += read
    cacheWrite += write
    reasoningTokens += reasoning
    nonCachedInput += input

    if (cost > 0) {
      const split = splitAssistantCostWithLookup(
        input,
        read,
        out,
        cost,
        msg.model?.id,
        lookup,
        msg.model?.providerID,
        write,
      )
      inputCost += split.inputCost
      outputCost += split.outputCost
    }
  }

  return {
    peakInputTokens,
    outputTokens,
    cacheRead,
    cacheWrite,
    reasoningTokens,
    nonCachedInput,
    inputCost,
    outputCost,
  }
}

/** Sum per-session totals (used across a root session's family). */
export function sumSidebarTotals(list: readonly SidebarTotals[]): SidebarTotals {
  return list.reduce<SidebarTotals>(
    (acc, t) => ({
      peakInputTokens: (acc.peakInputTokens ?? 0) + (t.peakInputTokens ?? 0),
      outputTokens: (acc.outputTokens ?? 0) + (t.outputTokens ?? 0),
      cacheRead: (acc.cacheRead ?? 0) + (t.cacheRead ?? 0),
      cacheWrite: (acc.cacheWrite ?? 0) + (t.cacheWrite ?? 0),
      reasoningTokens: (acc.reasoningTokens ?? 0) + (t.reasoningTokens ?? 0),
      nonCachedInput: (acc.nonCachedInput ?? 0) + (t.nonCachedInput ?? 0),
      inputCost: (acc.inputCost ?? 0) + (t.inputCost ?? 0),
      outputCost: (acc.outputCost ?? 0) + (t.outputCost ?? 0),
    }),
    { ...EMPTY_SIDEBAR_TOTALS },
  )
}

/**
 * Build sidebar totals from the authoritative DB family aggregates.
 *
 * `queryFamilyTotals` supplies billed/cached/cache-write/reasoning/output
 * counts and cost; `queryFamilyModelBreakdown` supplies the per-model split
 * used to divide cost into input vs output shards. Prices include cache-write
 * tiers. When the split cannot be reconciled with the session cost (e.g. a
 * family whose messages are not in the newer dataset), the cost is scaled to
 * the session total so the sidebar never under/over-counts.
 *
 * `nonCachedInput` is the billed input (`session.tokens_input` excludes
 * cache); `cacheRead` is exposed separately. `peakInputTokens` is the only
 * field the aggregation cannot derive: the session columns are cumulative
 * sums, so it receives `input + cache read` as a raw context aggregate. The
 * sidebar deliberately does not render it (see `SidebarTotals`).
 */
export function sidebarTotalsFromFamily(
  totals: FamilyTotals,
  breakdown: readonly FamilyModelUsage[],
  lookup: PricingLookup,
): SidebarTotals {
  let inputCost = 0
  let outputCost = 0

  for (const row of breakdown) {
    if (row.cost <= 0) continue
    const split = splitAssistantCostWithLookup(
      row.tokensInput,
      row.tokensCacheRead,
      row.tokensOutput,
      row.cost,
      row.modelID ?? undefined,
      lookup,
      row.providerID ?? undefined,
      row.tokensCacheWrite,
    )
    inputCost += split.inputCost
    outputCost += split.outputCost
  }

  const splitTotal = inputCost + outputCost
  if (totals.cost > 0) {
    if (splitTotal > 0) {
      const scale = totals.cost / splitTotal
      inputCost *= scale
      outputCost *= scale
    } else {
      const billedInput = totals.tokensInput + totals.tokensCacheRead + totals.tokensCacheWrite
      const denom = billedInput + totals.tokensOutput
      if (denom > 0) {
        inputCost = (totals.cost * billedInput) / denom
        outputCost = (totals.cost * totals.tokensOutput) / denom
      }
    }
  }

  return {
    peakInputTokens: totals.tokensInput + totals.tokensCacheRead,
    outputTokens: totals.tokensOutput,
    cacheRead: totals.tokensCacheRead,
    cacheWrite: totals.tokensCacheWrite,
    reasoningTokens: totals.tokensReasoning,
    nonCachedInput: totals.tokensInput,
    inputCost,
    outputCost,
  }
}
