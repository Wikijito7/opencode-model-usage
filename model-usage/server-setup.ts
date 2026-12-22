/** OpenCode v2 capture adapter; the shared root entry owns registration. */
import type { Plugin } from "@opencode/plugin"
import { estimateTokens } from "./helpers/tokens"
import { importLegacySnapshots, updateSessionSnapshots } from "./helpers/snapshot-store"
import { isTitleGenerator as isTitleSystem } from "./wlib/src/core/system"
import { splitSystemFragments } from "./helpers/fragments"
import type { SystemSnapshot, ToolDefSnapshot } from "./types"

export const PLUGIN_ID = "model-usage"

const DRIFT_THRESHOLD = 32
const TIMESTAMP_REFRESH_MS = 5 * 60 * 1000

/**
 * Title-generation calls carry a tiny "You are a title generator" system.
 * Under v2 they use a separate `title` hook, but keep this defensive guard so
 * the stored session snapshot can never be clobbered by one.
 */
export function isTitleGenerator(system: string): boolean {
  return isTitleSystem([system])
}

interface SystemPartLike {
  readonly text?: string
}

interface ToolDefLike {
  readonly description?: string
  readonly input?: unknown
}

/** Reconstruct the tool-definition text exactly as sent to the provider. */
export function buildToolDefText(name: string, def: ToolDefLike): string {
  const paramsText = def.input ? JSON.stringify(def.input) : ""
  return `Tool: ${name}\nDescription: ${def.description ?? ""}\nParameters: ${paramsText}`
}

/** Build a `ToolDefSnapshot` from the effective tool set of one request. */
export function buildToolDefSnapshot(tools: Record<string, ToolDefLike> | undefined): ToolDefSnapshot | null {
  return buildToolDefSnapshotFromTexts(Object.entries(tools ?? {}).map(([name, def]) => [name, buildToolDefText(name, def)]))
}

export function buildToolDefSnapshotFromTexts(entries: Iterable<readonly [string, string]>): ToolDefSnapshot | null {
  const fragments: ToolDefSnapshot["fragments"] = []
  const texts: string[] = []
  for (const [name, text] of entries) {
    fragments.push({ label: name, tokens: estimateTokens(text) })
    texts.push(text)
  }
  if (fragments.length === 0) return null
  return {
    t: fragments.reduce((sum, f) => sum + f.tokens, 0),
    ts: Date.now(),
    fragments,
    rawText: texts.join("\n\n"),
  }
}

/**
 * Fold one request's **complete** effective tool set into the persisted store,
 * applying v2 "replace, don't accumulate" semantics. Returns whether the store
 * changed.
 *
 * - A non-empty set replaces the session's snapshot; a write is only reported
 *   when the reconstructed `rawText` or summed total actually changed.
 * - An empty set (`{}` or `undefined`) is **not** authoritative: it keeps the
 *   last known set, matching v1 accumulate semantics. A no-tool request
 *   (compaction, generate, a turn where every tool was filtered out) must not
 *   erase definitions the session did receive. Pass `{ clearOnEmpty: true }`
 *   only when the caller genuinely knows the session now has no tools (e.g. an
 *   explicit reset).
 *
 */
export function applyToolDefSnapshot(
  store: Record<string, ToolDefSnapshot>,
  sessionID: string,
  tools: Record<string, ToolDefLike> | undefined,
  opts?: { clearOnEmpty?: boolean },
): boolean {
  const snapshot = buildToolDefSnapshot(tools)
  const prev = store[sessionID]

  if (snapshot) {
    if (!prev || prev.rawText !== snapshot.rawText || prev.t !== snapshot.t) {
      store[sessionID] = snapshot
      return true
    }
    return false
  }

  // Complete effective set is empty → retain the last known set by default.
  if (opts?.clearOnEmpty && prev) {
    delete store[sessionID]
    return true
  }
  return false
}

/**
 * Fold a fresh system measurement into the persisted store, applying the
 * drift/compaction/backfill policy. Returns whether the store changed.
 */
export function mergeSystemSnapshot(
  store: Partial<Record<string, SystemSnapshot>>,
  sessionID: string,
  allText: string,
  now: number,
): boolean {
  const tokens = estimateTokens(allText)
  const fragments = splitSystemFragments(allText)
  const prev = store[sessionID]

  if (prev) {
    // Compaction / major change: dramatically smaller system → replace.
    if (tokens < prev.t * 0.7) {
      store[sessionID] = { t: tokens, ts: now, fragments, rawText: allText }
      return true
    }
    // No material change → refresh timestamp occasionally, or backfill
    // rawText/fragments for legacy entries captured before they were stored.
    if (Math.abs(tokens - prev.t) <= DRIFT_THRESHOLD) {
      if (!prev.fragments || prev.fragments.length === 0) {
        prev.rawText = allText
        prev.fragments = fragments
        prev.ts = now
        return true
      }
      if (now - prev.ts >= TIMESTAMP_REFRESH_MS) {
        prev.ts = now
        return true
      }
      return false
    }
  }

  store[sessionID] = { t: tokens, ts: now, fragments, rawText: allText }
  return true
}

/**
 * OpenCode v2 server setup. Exported as a plain function so the combined root
 * entrypoint (`../model-usage-server.ts`) can expose it as the default object's
 * `setup` property without this module depending on `Plugin.define`.
 *
 * The v1 (`server`) and v2 (`setup`) implementations never share a host API:
 * this function only ever touches the v2 `context.session` surface.
 */
export async function setup(ctx: Plugin.Context): Promise<void> {
  importLegacySnapshots()
  await ctx.session.hook("context", (event) => {
    const sessionID = event.sessionID
    const parts = (event.system ?? []) as readonly SystemPartLike[]
    const text = parts.map((part) => part.text ?? "").join("\n")
    if (!sessionID || !text.trim() || isTitleGenerator(text)) return

    const tools = buildToolDefSnapshot(event.tools)
    updateSessionSnapshots(sessionID, (previous) => {
      const system = { [sessionID]: previous.system }
      return {
        system: mergeSystemSnapshot(system, sessionID, text, Date.now()) ? system[sessionID] : undefined,
        tools: tools && (
          !previous.tools || tools.rawText !== previous.tools.rawText || Date.now() - previous.tools.ts >= TIMESTAMP_REFRESH_MS
        ) ? tools : undefined,
      }
    })
  })
}
