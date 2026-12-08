/**
 * Debug logging — plugin-scoped logger.
 *
 * Keeps model-usage's env var (`OPENCODE_COPILOT_DEBUG`) and log file naming so
 * call sites and existing log files don't change, but the file now lives in the
 * cache directory (like the sidebar aggregates) instead of inside the watched
 * plugins directory: every write into a plugin directory makes OpenCode
 * reconcile and re-activate the plugin.
 *
 * Lines are buffered per tick and flushed with a single append, so a hot path
 * that logs many lines does not pay one synchronous write per call.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

/**
 * Force switch. Kept as an explicit flag so a temporary debugging session can
 * flip it back on, but production runs must leave it `false`.
 */
const FORCE = false

export const DEBUG = FORCE || process.env.OPENCODE_COPILOT_DEBUG === "true"

/** Plugin-side runtime directory (outside the watched plugins dir). */
function logsCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, "opencode", "model-usage", "logs")
  return join(homedir(), ".cache", "opencode", "model-usage", "logs")
}

export const logsDir = logsCacheDir()
const LOG_FILE_NAME = `log_copilot_plugin_${Date.now()}.log`
export const logPath = `${logsDir}/${LOG_FILE_NAME}`

if (DEBUG) {
  try {
    mkdirSync(logsDir, { recursive: true })
  } catch {
    /* ignore */
  }
}

// ─── Buffered writer ────────────────────────────────────────────────────────
// `log()` only formats + queues; one deferred flush appends the whole batch.
// This keeps a per-message loop (analyze, sidebar ticks) off the syscall path.

let pending: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null

function flush(): void {
  flushTimer = null
  if (pending.length === 0) return
  const chunk = pending.join("")
  pending = []
  try {
    appendFileSync(logPath, chunk)
  } catch {
    /* ignore */
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) return
  flushTimer = setTimeout(flush, 0)
  // A debug line must never keep the host process alive.
  const timer = flushTimer as unknown as { unref?: () => void }
  if (typeof timer.unref === "function") timer.unref()
}

/** Append a debug line (no-op unless {@link DEBUG}); flushed on the next tick. */
export function log(...args: unknown[]): void {
  if (!DEBUG) return
  pending.push(`[${new Date().toISOString()}] ${args.map(String).join(" ")}\n`)
  scheduleFlush()
}
