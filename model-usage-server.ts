/**
 * model-usage — combined OpenCode v1/v2 server entrypoint (flat root file).
 *
 * This flat root `.ts` file is admitted by BOTH generations' auto-discovery
 * (v1 convention discovery; v2 core discovery admits bare `.ts` children). Its
 * single default export carries the official dual-generation shape:
 *
 *   default = { id: "model-usage", server: <v1 server>, setup: <v2 setup> }
 *
 * - OpenCode **v1 (1.19)** reads the `server` property (`@opencode-ai/plugin`
 *   `PluginModule`/`Plugin`: `(input, options?) => Promise<Hooks>`).
 * - OpenCode **v2 (2.0.27)** reads `id` + `setup` (`@opencode/plugin` promise
 *   `Plugin`), and ignores the extra `server` key per the host schema.
 *
 * Each generation ignores the other's field, so one file serves both. The v2
 * setup is imported from the non-entrypoint helper `./model-usage/server-setup`
 * (plain `setup` function, no default export — so the plugin directory does not
 * load a second server). That helper uses only a **type-only**
 * `@opencode/plugin` import, so loading this file never evaluates a runtime
 * `@opencode/plugin` import that v1 cannot resolve.
 *
 * The v1 and v2 host APIs are never mixed: `ModelUsageServerPlugin` (below) is
 * the v1 implementation; `v2Setup` is the v2 implementation.
 */
import type { Model } from "@opencode-ai/sdk/v2"
import { importLegacySnapshots, updateSessionSnapshots } from "./model-usage/helpers/snapshot-store"
import {
  buildToolDefSnapshotFromTexts, buildToolDefText, isTitleGenerator, mergeSystemSnapshot, PLUGIN_ID, setup as v2Setup,
} from "./model-usage/server-setup"

const MAX_V1_TOOL_SESSIONS = 64
const V1_TOOL_BATCH_MS = 50

type ToolBatch = { definitions: Map<string, string>; dirty: boolean; timer?: ReturnType<typeof setTimeout> }

export const ModelUsageServerPlugin = async () => {
  importLegacySnapshots()
  // The v1 tool-definition hook has no session ID. Keep the existing
  // best-effort attribution per activation, never across title requests.
  let currentSessionID: string | null = null
  const toolsBySession = new Map<string, ToolBatch>()

  function flushTools(sessionID: string, batch: ToolBatch) {
    clearTimeout(batch.timer)
    batch.timer = undefined
    if (!batch.dirty) return
    const snapshot = buildToolDefSnapshotFromTexts(batch.definitions)
    if (!snapshot) return
    batch.dirty = !updateSessionSnapshots(sessionID, (previous) =>
      snapshot.rawText === previous.tools?.rawText ? {} : { tools: snapshot },
    )
  }

  return {
    "experimental.chat.system.transform": async (
      input: { sessionID?: string; model: Model },
      output: { system: string[] },
    ) => {
      const text = (output.system ?? []).join("\n")
      currentSessionID = null
      const sessionID = input.sessionID
      if (!sessionID || !text.trim() || isTitleGenerator(text)) return
      currentSessionID = sessionID
      updateSessionSnapshots(sessionID, (previous) => {
        const system = { [sessionID]: previous.system }
        return mergeSystemSnapshot(system, sessionID, text, Date.now()) ? { system: system[sessionID] } : {}
      })
    },
    "tool.definition": async (
      input: { toolID: string },
      output: { description: string; parameters: unknown },
    ) => {
      const sessionID = currentSessionID
      if (!sessionID) return
      const batch: ToolBatch = toolsBySession.get(sessionID) ?? { definitions: new Map(), dirty: false }
      let text: string
      try { text = buildToolDefText(input.toolID, { description: output.description, input: output.parameters }) }
      catch { return /* Malformed definitions must not interrupt the request. */ }
      if (text !== batch.definitions.get(input.toolID)) {
        batch.definitions.set(input.toolID, text)
        batch.dirty = true
      }
      toolsBySession.delete(sessionID)
      toolsBySession.set(sessionID, batch)
      if (toolsBySession.size > MAX_V1_TOOL_SESSIONS) {
        const oldest = toolsBySession.entries().next().value
        if (oldest) {
          flushTools(...oldest)
          toolsBySession.delete(oldest[0])
        }
      }
      if (batch.dirty && batch.timer === undefined) {
        // v1 invokes this hook once per tool. Write the burst as one snapshot.
        batch.timer = setTimeout(() => flushTools(sessionID, batch), V1_TOOL_BATCH_MS)
        const timer = batch.timer as unknown as { unref?: () => void }
        timer.unref?.()
      }
    },
  }
}

/**
 * Combined OpenCode dual-generation default export.
 *
 * - v1 reads `server` and ignores `setup`.
 * - v2 reads `id` + `setup` and ignores `server`.
 *
 * Keep the property set exactly `{ id, server, setup }`: v1's `PluginModule`
 * declares `tui?: never`, and v2's module schema requires `id` plus a `setup`
 * (or `effect`) function.
 */
const plugin = {
  id: PLUGIN_ID,
  server: ModelUsageServerPlugin,
  setup: v2Setup,
}

export default plugin
