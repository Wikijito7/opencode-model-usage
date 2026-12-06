/** @jsxImportSource @opentui/solid */
/**
 * model-usage — DB-backed family totals for the v2 sidebar.
 *
 * The sidebar renders whatever `SidebarTotals` it is given. This wrapper loads
 * the authoritative family aggregates from OpenCode's SQLite database
 * (`queryFamilyTotals` + `queryFamilyModelBreakdown`) and injects them as the
 * base. When the DB is unavailable/unsupported the injected value is `null`,
 * so `UsageSidebar` falls back to its in-memory message aggregation unchanged.
 *
 * Stale-while-revalidate on the TUI thread:
 *
 *   - The effect paints from the module-level snapshot cache (or `null`) and
 *     returns. It never opens/queries SQLite during render, so entering a large
 *     family shows the sidebar immediately.
 *   - The DB refresh is deferred (200 ms debounce) and cancelled when the root
 *     session changes or the component unmounts. Bursts of streaming activity
 *     collapse into one refresh.
 *   - Refreshes are memoized by root session + family message-count fingerprint
 *     and gated by a 30 s TTL, so an unchanged family is not re-queried on every
 *     reactive tick.
 *   - `family-data` keeps the read-only SQLite handle open across refreshes.
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"
import type { SemanticThemePalette } from "../wlib/src/core/theme"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import UsageSidebar from "./sidebar"
import { loadFamilyUsageShared, type FamilyUsageSnapshot } from "./family-data"
import {
  buildPricingLookup,
  sidebarTotalsFromFamily,
  toPricing,
  type PricingLookup,
  type SidebarTotals,
} from "./sidebar-domain"

/** Wait one frame-ish before touching SQLite, so the sidebar paints first. */
const DB_REFRESH_DEFER_MS = 200

/** Re-query an unchanged family at most this often. */
const DB_REFRESH_TTL_MS = 30_000

interface CachedFamilyUsage {
  snapshot: FamilyUsageSnapshot | null
  fingerprint: string
  loadedAt: number
}

/**
 * Module-level SWR cache: survives session switches and remounts, so going back
 * to a recently-viewed family paints its DB totals synchronously.
 */
const familyUsageCache = new Map<string, CachedFamilyUsage>()

/** Bound the module cache so a long TUI session does not accumulate families. */
const FAMILY_CACHE_LIMIT = 32

function cacheFamilyUsage(root: string, entry: CachedFamilyUsage): void {
  familyUsageCache.set(root, entry)
  if (familyUsageCache.size <= FAMILY_CACHE_LIMIT) return

  let oldestKey: string | undefined
  let oldestAt = Number.POSITIVE_INFINITY
  for (const [key, value] of familyUsageCache) {
    if (key === root) continue
    if (value.loadedAt < oldestAt) {
      oldestAt = value.loadedAt
      oldestKey = key
    }
  }
  if (oldestKey !== undefined) familyUsageCache.delete(oldestKey)
}

export interface FamilyUsageSidebarProps {
  context: Plugin.Context
  host: WlibHost<SemanticThemePalette>
  session_id: string
}

function safeRoot(context: Plugin.Context, sessionID: string): string {
  try {
    return context.data.session.root(sessionID)
  } catch {
    return sessionID
  }
}

function familyMessageCount(context: Plugin.Context, sessionID: string): number {
  try {
    const family = context.data.session.family(sessionID)
    const ids = family.length > 0 ? family : [sessionID]
    let count = 0
    for (const id of ids) {
      count += context.data.session.message.list(id)?.length ?? 0
    }
    return count
  } catch {
    return 0
  }
}

export default function FamilyUsageSidebar(props: FamilyUsageSidebarProps) {
  const [familyTotals, setFamilyTotals] = createSignal<SidebarTotals | null>(null)

  const pricing = createMemo<PricingLookup>(() =>
    buildPricingLookup(toPricing(props.context.data.location.model.list(props.context.location))),
  )

  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  // Incremented on every effect run; a deferred callback from an older root is
  // discarded instead of painting another session's totals.
  let generation = 0

  function paint(snapshot: FamilyUsageSnapshot | null, lookup: PricingLookup): void {
    setFamilyTotals(
      snapshot ? sidebarTotalsFromFamily(snapshot.totals, snapshot.breakdown, lookup) : null,
    )
  }

  function cancelRefresh(): void {
    if (refreshTimer !== undefined) {
      clearTimeout(refreshTimer)
      refreshTimer = undefined
    }
  }

  function scheduleRefresh(root: string, fingerprint: string, gen: number): void {
    cancelRefresh()
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (disposed || gen !== generation) return

      const snapshot = loadFamilyUsageShared(root)
      if (disposed || gen !== generation) return

      cacheFamilyUsage(root, { snapshot, fingerprint, loadedAt: Date.now() })
      // The memo is read outside the reactive effect: painting a late result
      // must not subscribe this callback to the pricing catalog.
      paint(snapshot, pricing())
    }, DB_REFRESH_DEFER_MS)
  }

  createEffect(() => {
    // Track identity + cheap change signals; the DB read is the heavy part.
    const root = safeRoot(props.context, props.session_id)
    const fingerprint = String(familyMessageCount(props.context, props.session_id))
    const lookup = pricing()

    const gen = ++generation
    const cached = familyUsageCache.get(root)

    untrack(() => {
      // SWR: paint what we already know (possibly nothing) without touching the
      // database. `null` makes the sidebar use the live in-memory aggregation.
      paint(cached?.snapshot ?? null, lookup)

      const fresh =
        cached !== undefined &&
        cached.fingerprint === fingerprint &&
        Date.now() - cached.loadedAt < DB_REFRESH_TTL_MS
      if (!fresh) scheduleRefresh(root, fingerprint, gen)
    })
  })

  onCleanup(() => {
    disposed = true
    generation++
    cancelRefresh()
  })

  return (
    <UsageSidebar
      context={props.context}
      host={props.host}
      session_id={props.session_id}
      familyTotals={familyTotals}
    />
  )
}
