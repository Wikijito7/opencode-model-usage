/**
 * model-usage — v2 quota store (module-level, Solid signals).
 *
 * The sidebar's quota data must outlive a single sidebar mount. The v2 host
 * unmounts/remounts the `sidebar.content` claim when the active session
 * changes, and the previous local-signal implementation therefore lost its
 * cache on every session switch and refetched in `onMount`. This store keeps
 * the cache at module scope instead:
 *
 * - **SWR:** a cached snapshot renders immediately; only a stale snapshot is
 *   revalidated in the background, so the UI never flashes "Loading".
 * - **TTL:** a snapshot younger than `QUOTA_REFRESH_MS` is reused without a
 *   request. Compaction-triggered refreshes can use a shorter interval.
 * - **Single-flight:** concurrent callers share one in-flight promise, so the
 *   per-mount effect + interval + compaction event cannot fan out.
 * - **One interval:** `retainQuotaRefresh` starts a single global timer (and
 *   stops it when the last sidebar releases it), never one timer per mount.
 *
 * This module is host-free apart from Solid signals: it does not import the
 * plugin context or JSX, so it can be unit-tested in isolation later. The
 * Solid import goes through `./solid-runtime` because only `.tsx` modules are
 * rewritten to the host's Solid runtime; a direct `solid-js` import in a plain
 * `.ts` file cannot be resolved from the deployed plugin directory.
 */

import { createSignal } from "./solid-runtime"
import type { CopilotQuotaInfo, GoQuotaInfo } from "../types"
import { clearGoAuthCache, fetchGoQuota, fetchQuotaInfo, getGoAuthCached } from "../quota"
import { log as logFn } from "../helpers/debug"

const log = logFn

/** Snapshot lifetime; also the global refresh cadence. */
export const QUOTA_REFRESH_MS = 5 * 60 * 1000

/** Minimum gap for event-driven (compaction) refreshes. */
export const QUOTA_EVENT_MIN_INTERVAL_MS = 2 * 60 * 1000

/**
 * Backoff after a rejected fetch. A thrown fetch is transient (network, parse),
 * so it must not pin the snapshot for the full TTL: keep the last good value
 * and retry shortly instead.
 */
export const QUOTA_FAILURE_BACKOFF_MS = 30 * 1000

export type ActiveQuotaKind = "copilot" | "go" | null

// ─── Reactive snapshot ───────────────────────────────────────────────────────

const [quotaInfo, setQuotaInfo] = createSignal<CopilotQuotaInfo | null>(null)
const [quotaLoading, setQuotaLoading] = createSignal(false)
const [quotaError, setQuotaError] = createSignal<string | null>(null)

const [goQuota, setGoQuota] = createSignal<GoQuotaInfo | null>(null)
const [goQuotaLoading, setGoQuotaLoading] = createSignal(false)
const [goQuotaError, setGoQuotaError] = createSignal<string | null>(null)
const [goAuthAvailable, setGoAuthAvailable] = createSignal(getGoAuthCached() !== null)

export {
  quotaInfo,
  quotaLoading,
  quotaError,
  goQuota,
  goQuotaLoading,
  goQuotaError,
  goAuthAvailable,
}

// ─── Fetch bookkeeping ───────────────────────────────────────────────────────

let lastCopilotFetchAt = 0
let lastGoFetchAt = 0
/** Last rejected attempt per family; drives the short failure backoff. */
let lastCopilotFailureAt = 0
let lastGoFailureAt = 0

let copilotInFlight: Promise<void> | null = null
let goInFlight: Promise<void> | null = null

let activeKind: ActiveQuotaKind = null
let refreshTimer: ReturnType<typeof setInterval> | null = null
let retained = 0

export interface RefreshOptions {
  /** Ignore the TTL and refresh now (still single-flight). */
  force?: boolean
  /** Override the minimum gap since the last attempt. */
  minIntervalMs?: number
}

function stale(lastAt: number, options: RefreshOptions): boolean {
  if (lastAt === 0) return true
  if (options.force) return true
  const min = options.minIntervalMs ?? QUOTA_REFRESH_MS
  return Date.now() - lastAt >= min
}

/**
 * True while a rejected fetch must suppress another attempt. `force` bypasses
 * the backoff just like it bypasses the TTL. A later successful (or
 * authoritative-null) fetch supersedes the failure, so it never lingers.
 */
function failureBackoffActive(lastAt: number, lastFailureAt: number, options: RefreshOptions): boolean {
  if (options.force || lastFailureAt === 0) return false
  if (lastAt >= lastFailureAt) return false
  return Date.now() - lastFailureAt < QUOTA_FAILURE_BACKOFF_MS
}

/**
 * Revalidate Copilot quota, sharing any in-flight request.
 *
 * Two outcomes, two behaviours:
 * - The fetcher **resolves null**: the provider authoritatively reports no
 *   quota, so the snapshot is cleared to `null` and the full TTL is stamped.
 * - The fetcher **throws** (network/parse): the last good snapshot is kept and
 *   only a short `QUOTA_FAILURE_BACKOFF_MS` is stamped, so a retry happens
 *   within 30s instead of after a full TTL.
 */
export function refreshCopilotQuota(options: RefreshOptions = {}): Promise<void> {
  if (copilotInFlight) return copilotInFlight
  if (failureBackoffActive(lastCopilotFetchAt, lastCopilotFailureAt, options)) return Promise.resolve()
  if (!stale(lastCopilotFetchAt, options)) return Promise.resolve()

  const token = process.env.GITHUB_TOKEN ?? ""
  if (!token) {
    // No credentials: surface the warning, but keep any old snapshot.
    setQuotaError("No token provided (set GITHUB_TOKEN)")
    if (!quotaInfo()) setQuotaLoading(false)
    return Promise.resolve()
  }

  // Only show the loading state when there is nothing cached to show (SWR).
  if (!quotaInfo()) setQuotaLoading(true)
  setQuotaError(null)

  const promise = (async () => {
    try {
      const info = await fetchQuotaInfo(token)
      lastCopilotFetchAt = Date.now()
      lastCopilotFailureAt = 0
      setQuotaInfo(info)
      if (!info) {
        setQuotaError("Unable to fetch quota")
        log("quota-store: Copilot quota unavailable")
      }
    } catch (err) {
      lastCopilotFailureAt = Date.now()
      setQuotaError("Unable to fetch quota")
      log("quota-store: Copilot quota error:", String(err))
    } finally {
      setQuotaLoading(false)
      copilotInFlight = null
    }
  })()

  copilotInFlight = promise
  return promise
}

/**
 * Revalidate OpenCode Go quota, sharing any in-flight request.
 *
 * Same contract as `refreshCopilotQuota`: a `null` result is authoritative and
 * clears the snapshot; a thrown error keeps the last good snapshot and stamps
 * only the short failure backoff.
 */
export function refreshGoQuota(options: RefreshOptions = {}): Promise<void> {
  if (goInFlight) return goInFlight
  if (failureBackoffActive(lastGoFetchAt, lastGoFailureAt, options)) return Promise.resolve()
  if (!stale(lastGoFetchAt, options)) return Promise.resolve()

  // Re-read credentials through the memoized accessor so a credential setup
  // performed after the TUI started is picked up.
  const auth = getGoAuthCached()
  setGoAuthAvailable(auth !== null)
  if (!auth) {
    setGoQuotaError("No Go credentials configured")
    if (!goQuota()) setGoQuotaLoading(false)
    return Promise.resolve()
  }

  if (!goQuota()) setGoQuotaLoading(true)
  setGoQuotaError(null)

  const promise = (async () => {
    try {
      const info = await fetchGoQuota()
      lastGoFetchAt = Date.now()
      lastGoFailureAt = 0
      setGoQuota(info)
      if (!info) {
        setGoQuotaError("Unable to fetch Go quota")
        log("quota-store: Go quota unavailable")
      }
    } catch (err) {
      lastGoFailureAt = Date.now()
      setGoQuotaError("Unable to fetch Go quota")
      log("quota-store: Go quota error:", String(err))
    } finally {
      setGoQuotaLoading(false)
      goInFlight = null
    }
  })()

  goInFlight = promise
  return promise
}

/** True when the quota snapshot for the given kind is older than the TTL. */
export function isQuotaStale(kind: "copilot" | "go", now = Date.now()): boolean {
  const last = kind === "copilot" ? lastCopilotFetchAt : lastGoFetchAt
  return last === 0 || now - last >= QUOTA_REFRESH_MS
}

/** Timestamp of the last Copilot fetch that produced a snapshot (or a null). */
export function getLastCopilotFetchAt(): number {
  return lastCopilotFetchAt
}

/** Timestamp of the last Go fetch that produced a snapshot (or a null). */
export function getLastGoFetchAt(): number {
  return lastGoFetchAt
}

/**
 * Point the store at the model family currently on screen and fetch its quota
 * if stale. Called from a reactive effect, so a mid-session model switch (or a
 * model that only resolves after mount) triggers a fetch immediately instead of
 * waiting for the 5-minute interval.
 */
export function setActiveQuotaKind(kind: ActiveQuotaKind): void {
  activeKind = kind
  if (kind === "copilot") void refreshCopilotQuota()
  else if (kind === "go") void refreshGoQuota()
}

export function getActiveQuotaKind(): ActiveQuotaKind {
  return activeKind
}

/**
 * Start the single global refresh interval, ref-counted across sidebar mounts.
 * Returns a release function suitable for `onCleanup`.
 */
export function retainQuotaRefresh(): () => void {
  retained++
  if (refreshTimer === null) {
    refreshTimer = setInterval(() => {
      if (activeKind === "copilot") void refreshCopilotQuota({ force: true })
      else if (activeKind === "go") void refreshGoQuota({ force: true })
    }, QUOTA_REFRESH_MS)
  }

  let released = false
  return () => {
    if (released) return
    released = true
    retained = Math.max(0, retained - 1)
    if (retained === 0 && refreshTimer !== null) {
      clearInterval(refreshTimer)
      refreshTimer = null
    }
  }
}

/**
 * Drop every cache and in-flight marker. Intended for plugin hot reloads and
 * tests; the live sidebar never needs it.
 */
export function resetQuotaStore(): void {
  setQuotaInfo(null)
  setQuotaLoading(false)
  setQuotaError(null)
  setGoQuota(null)
  setGoQuotaLoading(false)
  setGoQuotaError(null)
  lastCopilotFetchAt = 0
  lastGoFetchAt = 0
  lastCopilotFailureAt = 0
  lastGoFailureAt = 0
  copilotInFlight = null
  goInFlight = null
  activeKind = null
  clearGoAuthCache()
  setGoAuthAvailable(getGoAuthCached() !== null)
}
