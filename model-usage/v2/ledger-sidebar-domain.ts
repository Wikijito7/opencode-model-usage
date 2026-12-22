import type { SidebarTotals, ModelLike } from "./sidebar-domain"
import type { LedgerFamilySnapshot } from "./usage-ledger-worker"

export function ledgerSidebarTotals({ totals, attribution }: LedgerFamilySnapshot): SidebarTotals {
  const buckets = attribution?.buckets
  const cost = attribution?.cost ?? 0
  const usable = buckets !== undefined && cost > 0 && cost > buckets.unallocated
  // Keep the denominator inclusive: cache reads and unattributed cost belong
  // to Total, but aren't charged again to either displayed direction.
  const scale = usable ? totals.cost / cost : 0
  return {
    nonCachedInput: totals.tokensInput,
    outputTokens: totals.tokensOutput,
    cacheRead: totals.tokensCacheRead,
    cacheWrite: totals.tokensCacheWrite,
    reasoningTokens: totals.tokensReasoning,
    inputCost: buckets ? (buckets.input + buckets.cacheWrite) * scale : 0,
    outputCost: buckets ? (buckets.output + buckets.reasoning) * scale : 0,
    ledger: { totalCost: totals.cost, pending: totals.cost !== 0 && !usable, projected: false },
  }
}

export function effectiveLedgerPrices(models: readonly ModelLike[] | undefined) {
  return (models ?? []).flatMap((model) => {
    const modelID = model.id ?? model.modelID
    if (!model.providerID || !modelID || !model.cost?.length) return []
    // OpenCode's reactive data store returns proxies, including nested price
    // arrays, cache rates and tiers. Worker messages must carry plain values.
    return [{
      providerID: model.providerID,
      modelID,
      cost: model.cost.map(({ input, output, cache, tier }) => ({
        input, output,
        ...(cache ? { cache: { read: cache.read, write: cache.write } } : {}),
        ...(tier ? { tier: { type: tier.type, size: tier.size } } : {}),
      })),
    }]
  })
}
