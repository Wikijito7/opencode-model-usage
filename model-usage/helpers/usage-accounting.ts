/** The v2 display basis. Cache reads and provider cost are tracked separately. */
const INPUT_COMPONENTS = ["input", "cacheWrite"] as const
const OUTPUT_COMPONENTS = ["output", "reasoning"] as const
export const V2_USAGE_COMPONENTS = [...INPUT_COMPONENTS, ...OUTPUT_COMPONENTS] as const

type UsageComponents = Partial<Record<(typeof V2_USAGE_COMPONENTS)[number], number | null>>

export function summarizeV2Usage(usage: UsageComponents) {
  const input = INPUT_COMPONENTS.reduce((total, key) => total + (usage[key] ?? 0), 0)
  const output = OUTPUT_COMPONENTS.reduce((total, key) => total + (usage[key] ?? 0), 0)
  return { input, output, total: input + output }
}

export function v2ModelTokenTotal(usage: {
  totalInput?: number; totalOutput?: number; totalCacheWrite?: number; totalReasoning?: number
}): number {
  return summarizeV2Usage({ input: usage.totalInput, output: usage.totalOutput,
    cacheWrite: usage.totalCacheWrite, reasoning: usage.totalReasoning }).total
}

export function summarizeV2SessionUsage(usage: {
  tokensInput?: number; tokensOutput?: number; tokensCacheWrite?: number; tokensReasoning?: number
}) {
  return summarizeV2Usage({ input: usage.tokensInput, output: usage.tokensOutput,
    cacheWrite: usage.tokensCacheWrite, reasoning: usage.tokensReasoning })
}

export function summarizeV2ModelStat(usage: {
  inputTokens?: number; outputTokens?: number; cacheWrite?: number; reasoningTokens?: number
}) {
  return summarizeV2Usage({ input: usage.inputTokens, output: usage.outputTokens,
    cacheWrite: usage.cacheWrite, reasoning: usage.reasoningTokens })
}
