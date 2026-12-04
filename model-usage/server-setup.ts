/**
 * model-usage — OpenCode v2 server **setup helper** (non-entrypoint).
 *
 * Target: OpenCode `2.0.27` (`@opencode/plugin` Promise API). This module is
 * NOT a plugin entrypoint: it exports a plain `setup(context)` function and has
 * **no default export**, so OpenCode v2's directory resolution does not load it
 * as a second server plugin. The actual combined entrypoint is the root
 * `../model-usage-server.ts`, whose default object carries `{ id, server, setup }`.
 * The `setup` export here is threaded into that object by the root file.
 *
 * This module deliberately does not import `Plugin.define` (or any other
 * runtime `@opencode/plugin` value): the root v1 entrypoint imports it, so it
 * must stay loadable by OpenCode v1. The `@opencode/plugin` reference below is
 * a **type-only** import (erased at runtime).
 *
 * ## Hook: `session.hook("context")`
 *
 * In v1 the server observed `experimental.chat.system.transform` for the
 * system prompt and a separate `tool.definition` hook for tool schemas. In v2
 * both arrive together, immediately before provider dispatch, on the session
 * `context` hook (`SessionContext`):
 *
 * - `event.system: Array<SystemPart>` — the assembled system parts
 *   (`{ type: "text", text }`), captured pre-mutation exactly like v1.
 * - `event.tools: Record<name, { description, input }>` — the effective tool
 *   definitions for this request.
 *
 * `session.hook("context")` fires for the **primary** agent loop only; title
 * generation uses the separate `session.hook("title")`, so title-generator
 * calls are structurally excluded. `isTitleGenerator()` is kept as a defensive
 * guard (the tiny title system must never pollute the stored snapshot).
 *
 * ## Preserved v1 behaviour
 *
 * - Title-generator skip (defensive).
 * - Drift throttling: only flush to disk when the token count moved by more
 *   than `DRIFT_THRESHOLD` (32); refresh the timestamp at most every 5 min.
 * - Compaction detection: a measurement < 70% of the previous one is treated as
 *   a post-compaction replacement and overwrites the smaller value.
 * - FIFO purge (1000-entry cap / 100 eviction) and rawText/fragment backfill.
 * - Persistence paths are unchanged (`system-tokens.json`, `tool-defs.json`) so
 *   the persona-injector system-snapshot contract and the `/analyze` reader
 *   keep working: the sidecar (`readSystemSnapshot`) still wins at analyze time
 *   for the final post-injection system.
 * - Tool-definition snapshots retain their `ToolDefSnapshot` shape and are
 *   rebuilt from the complete effective tool set on every qualifying call. An
 *   empty set is **not** treated as authoritative: it keeps the last known set
 *   (matching v1 accumulate semantics) so a no-tool request (compaction,
 *   generate, an MCP-less turn) cannot erase the session's definitions. Callers
 *   that genuinely need to clear a session pass `{ clearOnEmpty: true }`.
 *
 * ## Memory + disk hygiene
 *
 * The in-memory write-through caches are the same objects that get persisted:
 * eviction mutates them **in place** (never reassigns the caller's object) so a
 * long-lived server process cannot grow without bound. A recency map gives LRU
 * eviction keyed by last activity; `ts` is the fallback for entries loaded from
 * disk. Disk writes are debounced and merged with foreign writes: both
 * generations share this plugin directory, so the v1 plugin may add entries
 * between our load and our persist, and a whole-map overwrite would drop them.
 *
 * No TUI/JSX imports — this module is server-only.
 */

import type { Plugin } from "@opencode/plugin"
import { homedir } from "node:os"
import { mkdirSync, existsSync, readFileSync, writeFileSync, statSync } from "node:fs"
import { estimateTokens } from "./helpers/tokens"
import { log } from "./helpers/debug"
import { splitSystemFragments } from "./helpers/fragments"
import type { SystemSnapshot, ToolDefSnapshot } from "./types"

export const PLUGIN_ID = "model-usage"

const TOKENS_DIR = `${homedir()}/.config/opencode/plugins/model-usage`
const TOKENS_FILE = `${TOKENS_DIR}/system-tokens.json`
const TOOL_DEFS_FILE = `${TOKENS_DIR}/tool-defs.json`
const MAX_ENTRIES = 1000
const PURGE_COUNT = 100
// Only flush to disk if the token count drifted by this many tokens since the
// last persisted value — avoids re-writing the file when nothing material
// changed (e.g. identical system on a cached re-fire).
const DRIFT_THRESHOLD = 32
// Refresh a timestamp at most this often when nothing material changed.
const TIMESTAMP_REFRESH_MS = 5 * 60 * 1000
// Both OpenCode generations watch this plugin directory and re-reconcile the
// whole plugin on every source/data file change. Coalesce a burst of writes
// (system + tool defs from one request, overlapping subagent calls) into one
// write per file so the watcher is not thrashed. Paths stay unchanged because
// `/analyze` and the persona-injector contract read these exact files.
const WRITE_DEBOUNCE_MS = 500

// Serialized writes to prevent race conditions from concurrent API calls.
let writeQueue: Promise<void> = Promise.resolve()
let tokensWriteTimer: ReturnType<typeof setTimeout> | null = null
let toolDefsWriteTimer: ReturnType<typeof setTimeout> | null = null

// Stamp (`mtimeMs:size`) of the file contents this process last read or wrote.
// A changed stamp means another writer (the v1 plugin shares this directory)
// touched the file; its new entries are merged before our next persist.
let tokensStamp: string | null = null
let toolDefsStamp: string | null = null

// In-memory cache of tool-def snapshots (disk is source of truth), so a chatty
// session does not re-read the file on every context call.
let toolDefsCache: Record<string, ToolDefSnapshot> | null = null

function ensureDir() {
  try { mkdirSync(TOKENS_DIR, { recursive: true }) } catch { /* ignore */ }
}

/** Cheap content stamp used to detect writes by another process. */
function fileStamp(file: string): string | null {
  try {
    const st = statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

function readJsonRecord<T>(file: string): Record<string, T> | null {
  try {
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, "utf-8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, T>
    }
  } catch { /* ignore — missing or malformed */ }
  return null
}

function serialize(value: unknown): string | null {
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/**
 * Fold entries written by another process into our write-through cache.
 *
 * Only keys we do not have, or whose disk `ts` is newer, are taken; local
 * edits win otherwise. Returns the stamp observed (or the previous one when the
 * file is absent/unchanged). This keeps a whole-map persist from erasing a
 * concurrently written session snapshot.
 */
function mergeExternalEntries<T extends { ts?: number }>(
  file: string,
  data: Record<string, T>,
  knownStamp: string | null,
): string | null {
  const current = fileStamp(file)
  if (current === null || current === knownStamp) return knownStamp
  const disk = readJsonRecord<T>(file)
  if (disk) {
    for (const [key, value] of Object.entries(disk)) {
      const local = data[key]
      if (local === undefined || (typeof value?.ts === "number" && value.ts > (local.ts ?? 0))) {
        data[key] = value
      }
    }
  }
  return current
}

/**
 * Evict the least-recently-used entries **in place**.
 *
 * Never reassigns the caller's object: the caller holds this exact reference as
 * its write-through cache, so a reassignment would leave the old (unbounded)
 * map alive. Recency comes from the caller's touch map; entries missing from it
 * (e.g. loaded from disk) fall back to their own `ts`.
 */
function evictInPlace<T extends { ts: number }>(
  data: Record<string, T>,
  recency: Map<string, number>,
  limit: number,
  purge: number,
): boolean {
  const size = Object.keys(data).length
  if (size <= limit) return false

  const remove = Math.min(purge, size)
  const ordered = Object.keys(data).sort((a, b) => {
    const ra = recency.get(a) ?? data[a].ts
    const rb = recency.get(b) ?? data[b].ts
    return ra - rb
  })
  let removed = 0
  for (const key of ordered) {
    if (removed >= remove) break
    delete data[key]
    recency.delete(key)
    removed++
  }
  return removed > 0
}

/** Mark a key as recently used (delete+set moves it to the end of the Map). */
function touch(recency: Map<string, number>, key: string, now = Date.now()) {
  recency.delete(key)
  recency.set(key, now)
}

function loadTokens(): Record<string, SystemSnapshot> {
  ensureDir()
  tokensStamp = fileStamp(TOKENS_FILE)
  return readJsonRecord<SystemSnapshot>(TOKENS_FILE) ?? {}
}

function saveTokens(
  data: Record<string, SystemSnapshot>,
  recency: Map<string, number>,
): void {
  // Debounced: coalesce a burst into one write. The latest cache state is
  // serialized at flush time, so mid-burst mutations are not lost.
  if (tokensWriteTimer !== null) return
  tokensWriteTimer = setTimeout(() => {
    tokensWriteTimer = null
    tokensStamp = mergeExternalEntries(TOKENS_FILE, data, tokensStamp)
    evictInPlace(data, recency, MAX_ENTRIES, PURGE_COUNT)
    const payload = serialize(data)
    if (payload === null) return
    writeQueue = writeQueue.then(() => {
      ensureDir()
      try {
        writeFileSync(TOKENS_FILE, payload)
        tokensStamp = fileStamp(TOKENS_FILE)
      } catch { /* ignore */ }
    })
  }, WRITE_DEBOUNCE_MS)
}

function loadToolDefs(): Record<string, ToolDefSnapshot> {
  ensureDir()
  toolDefsStamp = fileStamp(TOOL_DEFS_FILE)
  const data = readJsonRecord<ToolDefSnapshot>(TOOL_DEFS_FILE) ?? {}
  log("loadToolDefs: loaded", Object.keys(data).length, "sessions from tool-defs.json")
  return data
}

function saveToolDefs(
  data: Record<string, ToolDefSnapshot>,
  recency: Map<string, number>,
): void {
  if (toolDefsWriteTimer !== null) return
  toolDefsWriteTimer = setTimeout(() => {
    toolDefsWriteTimer = null
    // Reload/merge first: the v1 plugin may have written new sessions since
    // our last load, and a whole-map persist must not clobber them.
    toolDefsStamp = mergeExternalEntries(TOOL_DEFS_FILE, data, toolDefsStamp)
    evictInPlace(data, recency, MAX_ENTRIES, PURGE_COUNT)
    const payload = serialize(data)
    if (payload === null) return
    writeQueue = writeQueue.then(() => {
      ensureDir()
      try {
        writeFileSync(TOOL_DEFS_FILE, payload)
        toolDefsStamp = fileStamp(TOOL_DEFS_FILE)
      } catch { /* ignore */ }
    })
  }, WRITE_DEBOUNCE_MS)
}

/**
 * Title-generation calls carry a tiny "You are a title generator" system.
 * Under v2 they use a separate `title` hook, but keep this defensive guard so
 * the stored session snapshot can never be clobbered by one.
 */
export function isTitleGenerator(system: string): boolean {
  return system.toLowerCase().includes("title generator")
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
  const entries = Object.entries(tools ?? {})
  if (entries.length === 0) return null
  const fragments: ToolDefSnapshot["fragments"] = []
  const texts: string[] = []
  for (const [name, def] of entries) {
    const text = buildToolDefText(name, def)
    fragments.push({ label: name, tokens: estimateTokens(text) })
    texts.push(text)
  }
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
 * Persistence semantics stay v1-compatible: the same `ToolDefSnapshot` shape,
 * file path and FIFO purge are used.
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
  store: Record<string, SystemSnapshot>,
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
  // Load the persisted system snapshots once; the map is the write-through
  // cache and disk remains the source of truth. Recency seeds LRU eviction in
  // place (no unbounded growth, no caller-object reassignment).
  const cache: Record<string, SystemSnapshot> = loadTokens()
  const tokensRecency = new Map<string, number>()
  for (const [id, snap] of Object.entries(cache)) tokensRecency.set(id, snap.ts)

  let toolDefsRecency = new Map<string, number>()

  await ctx.session.hook("context", async (event) => {
    const sessionID = event.sessionID
    log("model-usage-server(v2): session.hook context for", sessionID,
      "system parts:", (event.system ?? []).length,
      "tools:", Object.keys(event.tools ?? {}).length)
    if (!sessionID) return

    const parts = (event.system ?? []) as readonly SystemPartLike[]
    const allText = parts.map((p) => p.text ?? "").join("\n")
    if (isTitleGenerator(allText)) return
    if (allText.trim().length === 0) return

    const now = Date.now()
    const changed = mergeSystemSnapshot(cache, sessionID, allText, now)
    touch(tokensRecency, sessionID, now)
    if (changed) {
      // Fire-and-forget: the write is debounced and serialized internally, so
      // the context hook never waits on disk I/O.
      saveTokens(cache, tokensRecency)
    } else if (evictInPlace(cache, tokensRecency, MAX_ENTRIES, PURGE_COUNT)) {
      // Nothing to persist for this request, but the cache shrank: persist it.
      saveTokens(cache, tokensRecency)
    }

    // Tool definitions: v2 delivers the complete effective set for this
    // request, so replace (not accumulate) the session's snapshot. An empty
    // set retains the last known definitions (v1 semantics); only an explicit
    // clear removes them. Only persist on an actual change.
    if (toolDefsCache === null) {
      toolDefsCache = loadToolDefs()
      toolDefsRecency = new Map<string, number>()
      for (const [id, snap] of Object.entries(toolDefsCache)) toolDefsRecency.set(id, snap.ts)
    }
    const defsChanged = applyToolDefSnapshot(toolDefsCache, sessionID, event.tools)
    touch(toolDefsRecency, sessionID, now)
    if (defsChanged) {
      saveToolDefs(toolDefsCache, toolDefsRecency)
      log("model-usage-server(v2): tool defs updated for", sessionID,
        "tools:", Object.keys(event.tools ?? {}).length,
        "stored sessions:", Object.keys(toolDefsCache).length)
    } else if (evictInPlace(toolDefsCache, toolDefsRecency, MAX_ENTRIES, PURGE_COUNT)) {
      saveToolDefs(toolDefsCache, toolDefsRecency)
    }
  })
}
