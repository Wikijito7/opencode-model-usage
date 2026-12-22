/** @jsxImportSource @opentui/solid */
/**
 * model-usage — OpenCode v2 TUI entrypoint.
 *
 * Target: OpenCode `2.0.27` (`@opencode/plugin/tui`). This is the `model-usage/`
 * directory's only entrypoint — the v2 **TUI** entry. The v2 server lives in the
 * shared flat root entry (`../model-usage-server.ts`, default `{ id, server, setup }`),
 * so this directory has no package-root server. The v1 TUI entry is the flat
 * `../model-usage.tsx` (registered via v1 `tui.json`).
 *
 * Wiring:
 * - builds the wlib v2 host adapter **once** (`createV2Host`) and passes it to
 *   every helper, so commands/keymap/dialogs/theme/renderer share one adapter;
 * - claims the `sidebar.content` slot with the v2 sidebar;
 * - registers the `/usage` and `/analyze` commands through the host adapter.
 *
 * The v1 and v2 host APIs are never mixed: this module only imports the v2
 * adapter, and the v1 entrypoint only imports its own v1 modules.
 */

import { Plugin } from "@opencode/plugin/tui"
import { createV2Host } from "./wlib/src/host/v2"
import LedgerSidebar from "./v2/ledger-sidebar"
import { effectiveLedgerPrices } from "./v2/ledger-sidebar-domain"
import { createUsageLedgerClient } from "./v2/usage-ledger-client"
import { disposeSessionAnalysisWorker, enableSessionAnalysisWorker } from "./v2/session-analysis-client"
import { registerUsageCommand } from "./v2/usage"
import { clearRecentAnalysis, registerAnalyzeCommand } from "./v2/analyze"

export default Plugin.define({
  id: "model-usage",
  setup(context) {
    const host = createV2Host(context)

    enableSessionAnalysisWorker()
    const client = createUsageLedgerClient(effectiveLedgerPrices(context.data.location.model.list(context.location)))

    let disposed = false
    const unsubscribe = [
      context.data.on("session.created", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.step.ended", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.usage.updated", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.revert.committed", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.revert.cleared", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.forked", ({ data }) => client.refresh(data.sessionID)),
      context.data.on("session.deleted", ({ data }) => client.refresh(data.sessionID)),
    ]

    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <LedgerSidebar context={context} host={host} session_id={props.sessionID} client={client} />,
    })

    registerUsageCommand(context, host, client)
    registerAnalyzeCommand(context, host, client)

    return () => {
      if (disposed) return
      disposed = true
      for (const off of unsubscribe) {
        try { off() } catch { /* already disposed */ }
      }
      client.dispose()
      disposeSessionAnalysisWorker()
      clearRecentAnalysis()
    }
  },
})
