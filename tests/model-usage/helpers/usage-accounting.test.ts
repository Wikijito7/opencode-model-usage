import { expect, it } from "bun:test"
import type { AnalysisData } from "@model-usage/analyze-domain"
import { buildAnalyzeExport, buildAnalyzeExportData } from "@model-usage/helpers/export/analyze"
import { buildExportData } from "@model-usage/helpers/export/usage"
import { summarizeV2ModelStat, summarizeV2SessionUsage, summarizeV2Usage, v2ModelTokenTotal } from "@model-usage/helpers/usage-accounting"
import { ledgerSidebarTotals } from "@model-usage/v2/ledger-sidebar-domain"

it("agrees across sidebar, usage and Analyze for the same telemetry", () => {
  const model = { providerID: "provider", modelID: "model", totalInput: 100, totalOutput: 50,
    totalCacheRead: 300, totalCacheWrite: 20, totalReasoning: 10, totalCost: 1 }
  const counts = { sessionID: "root", sessionCount: 1, cost: 1, tokensInput: 100, tokensOutput: 50,
    tokensCacheRead: 300, tokensCacheWrite: 20, tokensReasoning: 10, tokens: 470 }
  const stat = { providerID: model.providerID, modelID: model.modelID, inputTokens: 100, outputTokens: 50,
    cacheRead: 300, cacheWrite: 20, reasoningTokens: 10, visibleOutputTokens: 50, peakInputTokens: 400, msgCount: 1, cost: 1 }

  const sidebar = ledgerSidebarTotals({ totals: counts, attribution: null })
  const fromSidebar = summarizeV2Usage({ input: sidebar.nonCachedInput, output: sidebar.outputTokens,
    cacheWrite: sidebar.cacheWrite, reasoning: sidebar.reasoningTokens })
  expect(fromSidebar).toEqual({ input: 120, output: 60, total: 180 })
  expect(v2ModelTokenTotal(model)).toBe(fromSidebar.total)
  expect(summarizeV2SessionUsage(counts)).toEqual(fromSidebar)
  expect(summarizeV2ModelStat(stat)).toEqual(fromSidebar)

  const usageExport = buildExportData({ usage: { ...model, models: [model] }, sortedModels: [model],
    v2TokenBasis: true, period: { start: "2026-12-01", end: "2026-12-31", granularity: "month" },
    sortKey: "tokens", projection: null, periodStats: null, trends: null })
  expect(usageExport).toMatchObject({ totalTokens: 180, totalCacheRead: 300 })
  expect(usageExport.rows[0]).toMatchObject({ totalTokens: 180, sharePct: 100, cacheRead: 300 })

  const analysis: AnalysisData = {
    modelStats: [stat], estimatedTotal: 970, categories: [], hasToolsSection: false, topContributors: [],
    messageCount: 1, switchesCount: 0, compactionSummary: null, sessionCost: 1, hotspotResults: [],
    rawSystemText: "", rawToolDefsText: "", toolDefsTokens: 0, syntheticTokens: 0,
  }
  const data = buildAnalyzeExportData(analysis, "root", { models: "conversation", cost: "conversation" })
  const exported = JSON.parse(buildAnalyzeExport("json", data))
  expect(exported.estimatedTotal).toBe(970) // An estimate, not the measured usage metric.
  expect(exported.modelStats[0]).toMatchObject({ totalTokens: 180, cacheRead: 300 })
  expect(exported.modelStats[0]).not.toHaveProperty("peakInputTokens")
  expect(buildAnalyzeExport("markdown", data)).toContain("| 180 | $1.00 |")
})
