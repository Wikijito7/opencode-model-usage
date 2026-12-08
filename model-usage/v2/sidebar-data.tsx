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
 *   - Tier 0 is the plugin-side SQLite aggregate cache
 *     (`./sidebar-aggregates`). It is seeded from the host database by the
 *     family worker (off the TUI thread; the first pass reads the history, later
 *     passes are incremental and skipped when the host has not moved) and then
 *     maintained by host events; its read path is a handful of integer/real
 *     column SELECTs (top 4 model rows). When enabled and seeded
 *     it paints synchronously and the host-database refresh below is skipped.
 *   - Two fallback cache tiers. L1 is the module-level 32-entry snapshot map below: it
 *     survives session switches and remounts inside one process. L2 is the
 *     disk cache (`./sidebar-cache`), which survives a TUI restart. The effect
 *     paints L1 first, then L2, and only then `null`; it never opens/queries
 *     SQLite during render, so entering a large family shows the sidebar
 *     immediately — even on a cold process.
 *   - A disk paint is still a stale paint: its `savedAt` is reused as the
 *     `loadedAt` stamp, so the normal 30 s TTL decides whether a background
 *     refresh is needed. A cold entry from a previous run therefore paints
 *     instantly and is patched by the worker afterwards.
 *   - The DB refresh is deferred (200 ms debounce) and cancelled when the root
 *     session changes or the component unmounts. Bursts of streaming activity
 *     collapse into one refresh.
 *   - Refreshes are memoized by root session + family message-count fingerprint
 *     and gated by a 30 s TTL, so an unchanged family is not re-queried on every
 *     reactive tick.
 *   - Every applied snapshot is written back to L2 (disk writes are debounced
 *     and best-effort, never on the paint path).
 *   - The SQLite work itself runs in `family-data`'s worker (when the TUI
 *     entrypoint enabled it), which keeps the read-only handle open across
 *     refreshes. The TUI thread only sends a root id and receives a snapshot, so
 *     a slow family scan cannot block paint. When the worker is unavailable the
 *     wrapper transparently uses the synchronous cached loader.
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"
import type { SemanticThemePalette } from "../wlib/src/core/theme"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { log } from "../helpers/debug"
import UsageSidebar from "./sidebar"
import * as familyData from "./family-data"
import type { FamilyUsageSnapshot } from "./family-data"
import { loadSidebarCacheEntry, saveSidebarCacheEntry } from "./sidebar-cache"
import { loadFamilyAggregate } from "./sidebar-aggregates"
import {
  buildPricingLookup,
  sidebarTotalsFromFamily,
  toPricing,
  type PricingLookup,
  type SidebarTotals,
} from "./sidebar-domain"

// Optional timing instrumentation for the slow 20k→32k→90M family climb.
// Off by default: the helper stays, the forced logging does not run hot paths.
const FORCE_DEBUG_FAMILY_TIMING = false

function familyTiming(label: string, detail?: unknown): void {
  if (!FORCE_DEBUG_FAMILY_TIMING) return
  const stamp = `[family-timing] t=${Date.now()} perf=${performance.now().toFixed(1)}ms`
  if (detail === undefined) {
    log(`${stamp} ${label}`)
    return
  }
  let serialized: string
  try {
    serialized = JSON.stringify(detail)
  } catch {
    serialized = String(detail)
  }
  log(`${stamp} ${label}`, serialized)
}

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

/**
 * L2 lookup: hydrate the in-memory SWR entry from the disk snapshot.
 *
 * `savedAt` becomes `loadedAt`, so a cold disk paint reuses the same TTL check
 * as an L1 hit: fresh entries skip the refresh, stale ones repaint + refresh.
 * Returns `null` when the disk cache is disabled/absent/corrupt.
 */
function cachedFamilyUsageFromDisk(root: string): CachedFamilyUsage | null {
  const entry = loadSidebarCacheEntry(root)
  if (entry === null) return null
  return { snapshot: entry.snapshot, fingerprint: entry.fingerprint, loadedAt: entry.savedAt }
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
  // Incremented whenever a refresh actually starts. A worker round-trip makes
  // overlapping requests possible (a streaming fingerprint change while the
  // previous scan is still in flight), so only the newest one may paint/cache.
  let refreshSeq = 0

  function paint(snapshot: FamilyUsageSnapshot | null, lookup: PricingLookup): void {
    familyTiming("paint", {
      snapshot: snapshot === null ? "null" : "cached",
      sessions: snapshot ? snapshot.totals.sessionCount : 0,
      models: snapshot ? snapshot.breakdown.length : 0,
      tokens: snapshot ? snapshot.totals.tokens : 0,
      cost: snapshot ? snapshot.totals.cost : 0,
    })
    setFamilyTotals(
      snapshot ? sidebarTotalsFromFamily(snapshot.totals, snapshot.breakdown, lookup) : null,
    )
  }

  function cancelRefresh(): void {
    if (refreshTimer !== undefined) {
      familyTiming("debounce cancelled")
      clearTimeout(refreshTimer)
      refreshTimer = undefined
    }
  }

  function scheduleRefresh(root: string, fingerprint: string, gen: number): void {
    cancelRefresh()
    familyTiming("debounce scheduled", { root, fingerprint, gen, delay: DB_REFRESH_DEFER_MS })
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      familyTiming("debounce fired", { root, fingerprint, gen })
      if (disposed || gen !== generation) {
        familyTiming("debounce stale", { gen, generation, disposed })
        return
      }
      const seq = ++refreshSeq

      const settle = (snapshot: FamilyUsageSnapshot | null) => {
        // A root switch, unmount, or a newer refresh (worker round-trips can
        // overlap) invalidates both the paint and the cache seed.
        if (disposed || gen !== generation || seq !== refreshSeq) {
          familyTiming("snapshot discarded", {
            seq,
            refreshSeq,
            gen,
            generation,
            disposed,
          })
          return
        }

        familyTiming("snapshot apply", {
          root,
          sessions: snapshot ? snapshot.totals.sessionCount : 0,
          models: snapshot ? snapshot.breakdown.length : 0,
          tokens: snapshot ? snapshot.totals.tokens : 0,
          cost: snapshot ? snapshot.totals.cost : 0,
        })
        const appliedAt = Date.now()
        cacheFamilyUsage(root, { snapshot, fingerprint, loadedAt: appliedAt })
        // L2: the freshest authoritative result replaces the last-known disk
        // snapshot (debounced + best effort; null results keep the old entry).
        if (snapshot) saveSidebarCacheEntry(root, { snapshot, fingerprint, savedAt: appliedAt })
        // The memo is read outside the reactive effect: painting a late result
        // must not subscribe this callback to the pricing catalog.
        paint(snapshot, pricing())
      }

      const request = (familyData as { requestFamilyUsage?: (id: string) => Promise<FamilyUsageSnapshot | null> })
        .requestFamilyUsage
      if (typeof request === "function") {
        // Off-thread: the worker owns the read-only handle. `requestFamilyUsage`
        // never rejects, but guard anyway so a transport failure degrades to a
        // null snapshot instead of an unhandled rejection.
        familyTiming("requestFamilyUsage dispatch", { root, seq })
        request(root).then(settle, () => settle(null))
        return
      }

      // Synchronous fallback (worker disabled / mocked boundary): same contract
      // the wrapper has always had.
      familyTiming("sync loadFamilyUsageShared start", { root, seq })
      settle(familyData.loadFamilyUsageShared(root))
    }, DB_REFRESH_DEFER_MS)
  }

  createEffect(() => {
    const effectStart = performance.now()
    familyTiming("effect start", { sessionID: props.session_id })

    // Track identity + cheap change signals; the DB read is the heavy part.
    const root = safeRoot(props.context, props.session_id)
    const fingerprint = String(familyMessageCount(props.context, props.session_id))
    const lookup = pricing()

    familyTiming("effect root/fingerprint/pricing done", {
      root,
      fingerprint,
      pricingEntries: lookup.exact.size,
      ms: +(performance.now() - effectStart).toFixed(1),
    })

    const gen = ++generation

    // Tier 0: the plugin-side aggregate database. It is maintained incrementally
    // by host events and read with integer/real column SELECTs only (no
    // json_extract, no message walk), so it can be painted synchronously on the
    // effect tick. When it has a row for this family it is authoritative; the
    // L1/L2/worker path below remains the fallback for a missing/disabled cache.
    const aggregate = loadFamilyAggregate(root)
    if (aggregate) {
      cancelRefresh()
      untrack(() => {
        familyTiming("aggregate paint", {
          root,
          sessions: aggregate.snapshot.totals.sessionCount,
          models: aggregate.snapshot.breakdown.length,
          tokens: aggregate.snapshot.totals.tokens,
          cost: aggregate.snapshot.totals.cost,
          updated: aggregate.updated,
        })
        // Promote into L1 so a later read with the aggregate store disabled (or
        // its file removed) still paints this process's last known totals.
        cacheFamilyUsage(root, {
          snapshot: aggregate.snapshot,
          fingerprint,
          loadedAt: Date.now(),
        })
        paint(aggregate.snapshot, lookup)
      })
      return
    }

    // L1 first, then L2 (disk), then `null`. A disk hit is promoted into L1 so
    // later remounts in this process paint without touching the filesystem.
    let cached = familyUsageCache.get(root)
    let fromDisk = false
    if (cached === undefined) {
      const diskEntry = cachedFamilyUsageFromDisk(root)
      if (diskEntry !== null) {
        cacheFamilyUsage(root, diskEntry)
        cached = diskEntry
        fromDisk = true
      }
    }

    untrack(() => {
      // SWR: paint what we already know (possibly nothing) without touching the
      // database. `null` makes the sidebar use the live in-memory aggregation.
      familyTiming("effect paint cached", {
        root,
        hasCached: cached !== undefined,
        fromDisk,
        cachedFingerprint: cached?.fingerprint,
        fingerprint,
        ageMs: cached ? Date.now() - cached.loadedAt : -1,
      })
      paint(cached?.snapshot ?? null, lookup)

      const fresh =
        cached !== undefined &&
        cached.fingerprint === fingerprint &&
        Date.now() - cached.loadedAt < DB_REFRESH_TTL_MS
      familyTiming("freshness", { root, fresh, cached: cached !== undefined, fingerprint })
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
      // One price index for both the DB paint and the in-memory fallback;
      // otherwise the sidebar rebuilds the same Map from the catalog.
      pricingLookup={pricing}
    />
  )
}
