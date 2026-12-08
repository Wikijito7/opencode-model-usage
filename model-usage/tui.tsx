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
import FamilyUsageSidebar from "./v2/sidebar-data"
import {
  enableFamilyUsageWorker,
  requestSidebarAggregatesSeed,
  warmFamilyUsageWorker,
} from "./v2/family-data"
import { enableSidebarCache } from "./v2/sidebar-cache"
import {
  disableSidebarAggregates,
  enableSidebarAggregates,
  forgetSession,
  recordSessionCreated,
  recordSessionUsage,
  recordStepModel,
  sidebarAggregatesDir,
  sidebarAggregatesFilePath,
  warmSidebarAggregates,
} from "./v2/sidebar-aggregates"
import { registerUsageCommand } from "./v2/usage"
import { registerAnalyzeCommand } from "./v2/analyze"

export default Plugin.define({
  id: "model-usage",
  setup(context) {
    const host = createV2Host(context)

    // Route family aggregates through the worker from the first sidebar paint,
    // then warm its read-only handle on an idle tick. Doing the warm-up here
    // (not in the component) keeps the DB open/validation off both the plugin
    // startup path and the render path.
    enableFamilyUsageWorker()
    // Runtime state lives in the cache directory, NOT in the watched plugins
    // directory: every write into a plugin directory makes OpenCode reconcile
    // and re-activate the plugin. The aggregate database is the primary
    // sidebar source; the JSON snapshot is the cross-restart fallback.
    const cacheDir = sidebarAggregatesDir()
    enableSidebarCache({ filePath: `${cacheDir}/.sidebar-cache.json` })
    enableSidebarAggregates({
      dbPath: sidebarAggregatesFilePath(),
      resolveRoot: (sessionID) => {
        try {
          return context.data.session.root(sessionID)
        } catch {
          return sessionID
        }
      },
    })

    setTimeout(() => {
      try { warmFamilyUsageWorker() } catch { /* worker unavailable → sync fallback */ }
      // Seed the aggregate cache OFF the TUI thread: the one-time whole-history
      // pass over the host database can take seconds on a large history, so the
      // family worker runs it and setup/paint stay responsive.
      let offThread = false
      try { offThread = requestSidebarAggregatesSeed(sidebarAggregatesFilePath()) } catch { /* fall through */ }
      if (!offThread) {
        // Worker unavailable: seed on a later idle tick rather than this one,
        // never on the setup path. `loadFamilyAggregate` keeps serving the L1/L2
        // tiers (and the family worker) until this completes.
        setTimeout(() => {
          try { warmSidebarAggregates() } catch { /* fall back to the family worker */ }
        }, 1500)
      }
    }, 0)

    // Incremental maintenance. `session.usage.updated` carries cumulative usage,
    // so replays are no-ops. `session.step.started` supplies the model for the
    // cost split (cumulative usage has no model field).
    const unsubscribe = [
      context.data.on("session.created", (event) =>
        recordSessionCreated(event.data.sessionID, event.data.parentID ?? null),
      ),
      context.data.on("session.step.started", (event) =>
        recordStepModel(event.data.sessionID, event.data.model),
      ),
      context.data.on("session.usage.updated", (event) =>
        recordSessionUsage(event.data.sessionID, event.data.cost, event.data.tokens),
      ),
      context.data.on("session.deleted", (event) => forgetSession(event.data.sessionID)),
    ]

    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <FamilyUsageSidebar context={context} host={host} session_id={props.sessionID} />,
    })

    registerUsageCommand(context, host)
    registerAnalyzeCommand(context, host)

    return () => {
      for (const off of unsubscribe) {
        try { off() } catch { /* already disposed */ }
      }
      disableSidebarAggregates()
    }
  },
})
