import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { CopilotQuotaInfo, GoQuotaBar, GoQuotaInfo } from "./types"
import { log } from "./helpers/debug"
import { opencodeDataDir } from "./helpers/paths"

/** Canonical JSON usage endpoint (Bearer console API key, no workspace/cookie). */
const GO_USAGE_API_URL = "https://opencode.ai/zen/go/v1/usage"

/**
 * Creates a simple re-entrancy guard. Returns a wrapper that ensures only one
 * call to `fn` is in-flight at a time. Subsequent calls while a previous one is
 * pending are silently dropped.
 */
export function withGuard<T>(fn: () => Promise<T>): () => Promise<T | undefined> {
  let inFlight = false
  return async () => {
    if (inFlight) return undefined
    inFlight = true
    try {
      return await fn()
    } finally {
      inFlight = false
    }
  }
}

export type GoAuth = { type: "bearer"; value: string } | { type: "legacy" }

export const GO_QUOTA_RELOGIN_HINT = "Go quota needs re-login (opencode auth login)"

/** How long a resolved Go credential is reused by `getGoAuthCached`. */
const GO_AUTH_CACHE_MS = 60_000

type GoAuthCache = { readonly value: GoAuth | null; readonly at: number }

let goAuthCache: GoAuthCache | null = null

/**
 * Resolve Go credentials, in priority order:
 *  1. `OPENCODE_GO_API_KEY` (Console API key)
 *  2. `~/.local/share/opencode/auth.json` `opencode-go` entry with `type: "api"`
 *  3. A legacy cookie marker, used only to prompt the user to re-authenticate
 *
 * Credential values are never logged here.
 */
export function getGoAuth(): GoAuth | null {
  // 1. Explicit API key env var (preferred — works against the JSON usage API).
  // Trim first so a whitespace-only value is rejected rather than sent as a key.
  const apiKey = process.env.OPENCODE_GO_API_KEY?.trim()
  if (apiKey) return { type: "bearer", value: apiKey }

  let legacy = false
  // 2. opencode auth.json (opencode-go api entry)
  try {
    const authPath = join(opencodeDataDir(), "auth.json")
    if (existsSync(authPath)) {
      const raw = readFileSync(authPath, "utf8")
      const auth = JSON.parse(raw)
      const entry = auth?.["opencode-go"]
      legacy = entry?.type === "cookie"
      // Require both credential fields to be non-empty strings before use as a
      // Bearer value. Trim so a whitespace-only key is rejected; meaningful key
      // contents are otherwise preserved verbatim.
      if (entry?.type === "api" && typeof entry?.key === "string") {
        const key = entry.key.trim()
        if (key.length > 0) return { type: "bearer", value: key }
      }
    }
  } catch {
    // ignore unreadable/malformed auth file
  }

  return legacy || process.env.OPENCODE_GO_AUTH_COOKIE?.trim() ? { type: "legacy" } : null
}

/**
 * Memoized Go credential lookup for the reactive sidebar.
 *
 * `getGoAuth` is deliberately cheap to call but still stats/reads `auth.json`
 * on every invocation, so the sidebar's render path must not call it directly.
 * This wrapper caches both hits and misses for a short TTL so a hot render /
 * quota-recompute loop cannot repeatedly touch disk, while credential rotation
 * (env changes, `opencode auth`, or a re-login) is still picked up within a
 * minute. Pass `force` after a user-visible auth change.
 *
 * The uncached `getGoAuth` stays exported because live credential state is
 * observable (tests and CLI callers rely on it); this is an opt-in cache.
 */
export function getGoAuthCached(force = false): GoAuth | null {
  const now = Date.now()
  if (!force && goAuthCache && now - goAuthCache.at < GO_AUTH_CACHE_MS) {
    return goAuthCache.value
  }
  const value = getGoAuth()
  goAuthCache = { value, at: now }
  return value
}

/** Drop the memoized credential so the next `getGoAuthCached` re-reads disk. */
export function clearGoAuthCache(): void {
  goAuthCache = null
}

/** Coerce a usage percent; returns null for missing/non-finite/out-of-range values. */
function parsePercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null
  return value
}

/**
 * Convert an ISO reset timestamp into seconds-from-now, clamped to >= 0.
 * Returns null when `resetsAt` is missing or not a parseable date — callers
 * treat that as a malformed window (fail closed) since the API contract
 * requires a reset timestamp.
 */
function resetInSecFromIso(resetsAt: unknown): number | null {
  if (typeof resetsAt !== "string") return null
  const ts = Date.parse(resetsAt)
  if (!Number.isFinite(ts)) return null
  return Math.max(0, Math.round((ts - Date.now()) / 1000))
}

/** Window statuses the API contract considers valid. */
const VALID_WINDOW_STATUSES = new Set(["ok", "rate-limited"])

/**
 * Accepts a window's `status`. Absent status is tolerated for legacy-like
 * payloads; a present status must be one of the known-valid values so that a
 * malformed/unknown status is never treated as a usable window.
 */
function isAcceptableStatus(status: unknown): boolean {
  if (status === undefined) return true
  return typeof status === "string" && VALID_WINDOW_STATUSES.has(status)
}

/**
 * Parse a single `{ status, percent, resetsAt }` usage window into the
 * dashboard's `GoQuotaBar`. Returns null when the window is missing, its
 * status is malformed, its percent is out of range, or its reset timestamp is
 * missing/invalid.
 */
function parseUsageWindow(raw: unknown): GoQuotaBar | null {
  if (!raw || typeof raw !== "object") return null
  const window = raw as { status?: unknown; percent?: unknown; resetsAt?: unknown }
  if (!isAcceptableStatus(window.status)) return null
  const usagePercent = parsePercent(window.percent)
  if (usagePercent === null) return null
  const resetInSec = resetInSecFromIso(window.resetsAt)
  if (resetInSec === null) return null
  return { usagePercent, resetInSec }
}

/** Null means no usable credential or no quota. Transport and payload errors reject. */
export async function fetchGoQuota(auth = getGoAuthCached()): Promise<GoQuotaInfo | null> {
  if (auth?.type !== "bearer") return null
  const response = await fetch(GO_USAGE_API_URL, {
    headers: {
      Authorization: `Bearer ${auth.value}`,
      Accept: "application/json",
      "User-Agent": "opencode-model-usage-plugin",
    },
  })

  if (response.status === 401 || response.status === 403) return null
  if (!response.ok) throw new Error(`Go quota HTTP ${response.status}`)

  const data = await response.json()
  const usage = data?.usage
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    throw new Error("Go quota response is missing its usage object")
  }
  const info: GoQuotaInfo = {
    rolling: parseUsageWindow(usage.rolling),
    weekly: parseUsageWindow(usage.weekly),
    monthly: parseUsageWindow(usage.monthly),
  }
  if (info.rolling || info.weekly || info.monthly) return info
  if (usage.rolling != null || usage.weekly != null || usage.monthly != null) {
    throw new Error("Go quota response has no valid windows")
  }
  return null
}

export async function fetchQuotaInfo(token: string): Promise<CopilotQuotaInfo | null> {
  log("fetchQuotaInfo: fetching quota from github API")
  const response = await fetch("https://api.github.com/copilot_internal/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "X-GitHub-Api-Version": "2026-06-01",
      "User-Agent": "opencode-copilot-usage-plugin",
    },
  })

  log("fetchQuotaInfo: response status:", response.status)
  // GitHub also uses 403 for rate limits, so a 403 alone doesn't prove no quota.
  if (response.status === 401) return null
  if (!response.ok) throw new Error(`Copilot quota HTTP ${response.status}`)

  const data = await response.json()
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid Copilot quota response")
  }
  log("fetchQuotaInfo: copilot_plan:", data?.copilot_plan)

  // Paid plan: try premium_models first, fall back to premium_interactions.
  // AI Credits detection: check snapshot.token_based_billing or root token_based_billing flag
  // (GitHub migrated from count-based "premium requests" to token-based "AI Credits").
  const snapshot = data?.quota_snapshots?.premium_models ?? data?.quota_snapshots?.premium_interactions
  if (snapshot) {
    return {
      percentRemaining: snapshot.percent_remaining ?? 100,
      entitlement: snapshot.entitlement ?? 0,
      remaining: snapshot.remaining ?? 0,
      overageCount: snapshot.overage_count ?? 0,
      overagePermitted: snapshot.overage_permitted ?? false,
      unlimited: snapshot.unlimited ?? false,
      planType: "paid",
      quotaType: (data?.quota_snapshots?.premium_models || snapshot.token_based_billing || data?.token_based_billing) ? "ai_credits" : "premium",
    }
  }

  // Free plan: limited_user_quotas + monthly_quotas
  const chatRemaining = data?.limited_user_quotas?.chat
  const chatMonthly = data?.monthly_quotas?.chat
  if (chatRemaining != null && chatMonthly != null && chatMonthly > 0) {
    const percentRemaining = Math.round((chatRemaining / chatMonthly) * 1000) / 10
    log("fetchQuotaInfo: free plan, chat remaining:", chatRemaining, "/", chatMonthly, "=", percentRemaining.toFixed(1) + "%")
    return {
      percentRemaining,
      entitlement: chatMonthly,
      remaining: chatRemaining,
      overageCount: 0,
      overagePermitted: false,
      unlimited: false,
      planType: "free",
      quotaType: "premium",
    }
  }

  log("fetchQuotaInfo: no quota data found")
  return null
}
