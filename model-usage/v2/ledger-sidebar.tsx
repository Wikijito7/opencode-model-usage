/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import type { WlibHost } from "../wlib/src/host/types"
import type { SemanticThemePalette } from "../wlib/src/core/theme"
import UsageSidebar from "./sidebar"
import { EMPTY_SIDEBAR_TOTALS } from "./sidebar-domain"
import { effectiveLedgerPrices, ledgerSidebarTotals } from "./ledger-sidebar-domain"
import type { UsageLedgerClient } from "./usage-ledger-client"
import type { LedgerFamilySnapshot } from "./usage-ledger-worker"

export default function LedgerSidebar(props: {
  context: Plugin.Context
  host: WlibHost<SemanticThemePalette>
  session_id: string
  client: UsageLedgerClient
}) {
  const root = createMemo(() => {
    try { return props.context.data.session.root(props.session_id) || props.session_id }
    catch { return props.session_id }
  })
  const [snapshot, setSnapshot] = createSignal<{ root: string; value: LedgerFamilySnapshot }>()
  const [revision, setRevision] = createSignal(0)
  const unsubscribe = props.client.subscribe((ids) => {
    const activeRoot = root()
    if (ids === null || ids.includes(activeRoot) ||
      props.context.data.session.family(activeRoot).some((id) => ids.includes(id))) {
      setRevision((value) => value + 1)
    }
  })
  onCleanup(unsubscribe)

  createEffect(() => {
    props.client.prices(effectiveLedgerPrices(props.context.data.location.model.list(props.context.location)))
  })

  createEffect(() => {
    const id = root()
    revision()
    let active = true
    const timer = setTimeout(async () => {
      const value = await props.client.family(id)
      if (active) setSnapshot(value ? { root: id, value } : undefined)
    }, 75)
    onCleanup(() => {
      active = false
      clearTimeout(timer)
    })
  })

  const totals = createMemo(() => {
    revision() // Track worker availability even when no snapshot was returned.
    const previous = snapshot()
    const activeRoot = root()
    if (previous?.root === activeRoot) return ledgerSidebarTotals(previous.value)

    // The host's reactive projection paints immediately while the worker
    // loads the complete family. Label it, since loaded children can be partial.
    const members = props.context.data.session.family(activeRoot)
    const sessions = new Set([activeRoot, ...members])
    const projected = { ...EMPTY_SIDEBAR_TOTALS }
    let totalCost: number | null = null
    for (const id of sessions) {
      const session = props.context.data.session.get(id)
      if (!session) continue
      totalCost = (totalCost ?? 0) + (session.cost ?? 0)
      projected.nonCachedInput += session.tokens?.input ?? 0
      projected.outputTokens += session.tokens?.output ?? 0
      projected.reasoningTokens += session.tokens?.reasoning ?? 0
      projected.cacheRead += session.tokens?.cache?.read ?? 0
      projected.cacheWrite += session.tokens?.cache?.write ?? 0
    }
    return { ...projected, ledger: { totalCost, pending: true, projected: true, unavailable: props.client.unavailable() } }
  })

  return <UsageSidebar context={props.context} host={props.host} session_id={props.session_id} familyTotals={totals} />
}
