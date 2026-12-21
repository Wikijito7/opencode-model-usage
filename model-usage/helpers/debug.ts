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

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { modelUsageCacheDir } from "./paths"

/**
 * Force switch. Kept as an explicit flag so a temporary debugging session can
 * flip it back on, but production runs must leave it `false`.
 */
const FORCE = false

export const DEBUG = FORCE || process.env.OPENCODE_COPILOT_DEBUG === "true"

export const logsDir = join(modelUsageCacheDir(), "logs")
const logName = `log_copilot_plugin_${Date.now()}_${randomUUID().slice(0, 8)}`
export const logPath = join(logsDir, `${logName}.log`)
const previousPath = join(logsDir, `${logName}.prev.log`)
const LOG_LIMIT = 2 * 1024 * 1024
const BUFFER_LIMIT = 64 * 1024
const RETENTION_MS = 30 * 86_400_000
const GENERATED_LOG = /^log_copilot_plugin_\d+(?:_[a-f0-9]{8})?(?:\.prev)?\.log$/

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
let pendingBytes = 0
let dropped = 0
let writtenBytes = 0
let checkedRetention = false
let flushTimer: ReturnType<typeof setTimeout> | null = null

function pruneOldLogs(): void {
  if (checkedRetention) return
  checkedRetention = true
  const cutoff = Date.now() - RETENTION_MS
  try {
    for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !GENERATED_LOG.test(entry.name)) continue
      const path = join(logsDir, entry.name)
      if (path === logPath || path === previousPath) continue
      try { if (statSync(path).mtimeMs < cutoff) unlinkSync(path) } catch { /* Another process may have removed it. */ }
    }
  } catch { /* Logging stays best-effort. */ }
}

function flush(): void {
  flushTimer = null
  if (pending.length === 0) return
  const chunk = pending.join("") + (dropped ? `[${dropped} debug lines omitted from this batch]\n` : "")
  pending = []
  pendingBytes = 0
  dropped = 0
  pruneOldLogs()
  try {
    const bytes = Buffer.byteLength(chunk)
    if (writtenBytes + bytes > LOG_LIMIT) {
      try { renameSync(logPath, previousPath) } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") return
      }
      writtenBytes = 0
    }
    appendFileSync(logPath, chunk, { mode: 0o600 })
    writtenBytes += bytes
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
  const line = `[${new Date().toISOString()}] ${args.map(String).join(" ").slice(0, 8_192)}\n`
  const bytes = Buffer.byteLength(line)
  if (pendingBytes + bytes > BUFFER_LIMIT) {
    dropped++
    return
  }
  pending.push(line)
  pendingBytes += bytes
  scheduleFlush()
}
