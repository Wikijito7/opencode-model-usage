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
 * The query re-runs only when the root session, the family's message count, or
 * the model pricing catalog changes — never per streaming delta.
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"
import type { SemanticThemePalette } from "../wlib/src/core/theme"
import { createEffect, createMemo, createSignal, untrack } from "solid-js"
import UsageSidebar from "./sidebar"
import { loadFamilyUsage } from "./family-data"
import {
  buildPricingLookup,
  sidebarTotalsFromFamily,
  toPricing,
  type PricingLookup,
  type SidebarTotals,
} from "./sidebar-domain"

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

  createEffect(() => {
    // Track identity + cheap change signals; the DB read is the heavy part.
    const root = safeRoot(props.context, props.session_id)
    familyMessageCount(props.context, props.session_id)
    const lookup = pricing()

    untrack(() => {
      const snapshot = loadFamilyUsage(root)
      if (!snapshot) {
        setFamilyTotals(null)
        return
      }
      setFamilyTotals(sidebarTotalsFromFamily(snapshot.totals, snapshot.breakdown, lookup))
    })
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
