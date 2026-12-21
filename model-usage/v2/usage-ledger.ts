import type { Database } from "bun:sqlite"
import type { ModelStat } from "../helpers/models"
import { createHostUsageReader, type Generation, type HostUsageMessage } from "./host-usage"
import { splitMessageCost, type CostBuckets, type TokenCounts, type UsagePriceLookup } from "./usage-prices"

const VERSION = 1
const SCHEMA = `
  CREATE TABLE usage_session (
    id TEXT PRIMARY KEY, generation INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, revision TEXT
  );
  CREATE TABLE usage_message (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, generation INTEGER NOT NULL, created INTEGER NOT NULL,
    provider TEXT, model TEXT, input INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
    cacheRead INTEGER NOT NULL, cacheWrite INTEGER NOT NULL, cost REAL NOT NULL, reverted INTEGER NOT NULL,
    inputCost REAL NOT NULL, outputCost REAL NOT NULL, reasoningCost REAL NOT NULL,
    cacheReadCost REAL NOT NULL, cacheWriteCost REAL NOT NULL, unallocatedCost REAL NOT NULL
  );
  CREATE INDEX usage_message_by_session ON usage_message(session_id);
  CREATE INDEX usage_message_by_time ON usage_message(created);
`

type StoredMessage = HostUsageMessage & { reverted: number }
const MEASUREMENT_KEYS = ["generation", "created", "provider", "model", "input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"] as const

export type LedgerTotals = TokenCounts & { cost: number; messages: number; buckets: CostBuckets }
type BucketColumns = { inputCost: number; outputCost: number; reasoningCost: number; cacheReadCost: number; cacheWriteCost: number; unallocatedCost: number }
type TotalsRow = TokenCounts & BucketColumns & { cost: number; messages: number }

/** Writer boundary: writes only to the private ledger; caller owns both handles. */
export function createUsageLedger(host: Database, ledger: Database, lookupPrices?: UsagePriceLookup) {
  if (host === ledger || (host.filename !== ":memory:" && host.filename === ledger.filename)) {
    throw new Error("OpenCode's database cannot be used as the usage ledger")
  }
  const reader = createHostUsageReader(host)
  const version = ledger.query<{ user_version: number }, []>("PRAGMA user_version")
  ledger.exec("PRAGMA busy_timeout = 1500; PRAGMA journal_mode = WAL;")
  ledger.transaction(() => {
    const schema = version.get()?.user_version
    if (schema !== VERSION) {
      if (schema !== 0) throw new Error("Unsupported Model Usage ledger schema")
      ledger.exec(SCHEMA)
      ledger.exec(`PRAGMA user_version = ${VERSION}`)
    }
    ledger.exec("CREATE TABLE IF NOT EXISTS usage_meta (key TEXT PRIMARY KEY)")
  }).immediate()

  const loadSession = host.transaction((id: string) => reader.session(id))
  const sessionState = ledger.query<{ generation: Generation; deleted: number; revision: string | null }, [string]>(
    "SELECT generation, deleted, revision FROM usage_session WHERE id = ?",
  )
  const writeSession = ledger.query(`INSERT INTO usage_session VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, deleted = excluded.deleted, revision = excluded.revision`)
  const messages = ledger.query<StoredMessage, [string]>("SELECT * FROM usage_message WHERE session_id = ?")
  const markReverted = ledger.query("UPDATE usage_message SET reverted = ? WHERE id = ? AND session_id = ?")
  const removeRows = ledger.query("DELETE FROM usage_message WHERE session_id = ?")
  const put = ledger.query(`
    INSERT INTO usage_message VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, generation=excluded.generation, created=excluded.created,
      provider=excluded.provider, model=excluded.model, input=excluded.input, output=excluded.output,
      reasoning=excluded.reasoning, cacheRead=excluded.cacheRead, cacheWrite=excluded.cacheWrite, cost=excluded.cost,
      reverted=0, inputCost=excluded.inputCost, outputCost=excluded.outputCost, reasoningCost=excluded.reasoningCost,
      cacheReadCost=excluded.cacheReadCost, cacheWriteCost=excluded.cacheWriteCost, unallocatedCost=excluded.unallocatedCost
    WHERE excluded.generation >= usage_message.generation
  `)

  // Read the host only after reserving the ledger transaction so an older
  // projection can't land after a newer one from another OpenCode instance.
  const rebuild = ledger.transaction((id: string, prices: UsagePriceLookup | undefined, reprice: boolean) => {
    const state = sessionState.get(id)
    const view = loadSession.deferred(id)
    if (!view || (state?.generation === 2 && view.session.generation === 1)) {
      removeRows.run(id)
      if (state) writeSession.run(id, state.generation, 1, view?.revision ?? null)
      return
    }
    writeSession.run(id, view.session.generation, 0, view.revision)
    const before = new Map<string, StoredMessage>(messages.all(id).map((row: StoredMessage) => [row.id, row]))
    for (const row of view.rows) {
      const previous = before.get(row.id)
      if (previous && previous.generation > row.generation) continue
      before.delete(row.id)
      if (!reprice && previous && MEASUREMENT_KEYS.every((key) => previous[key] === row[key])) {
        // An idempotent retry preserves historical rate attribution.
        if (previous.reverted) markReverted.run(0, row.id, id)
        continue
      }
      const price = row.provider !== null && row.model !== null ? prices?.(row.provider, row.model) : undefined
      const cost = splitMessageCost(row, row.cost, price)
      put.run(row.id, id, row.generation, row.created, row.provider, row.model,
        row.input, row.output, row.reasoning, row.cacheRead, row.cacheWrite, row.cost,
        cost.input, cost.output, cost.reasoning, cost.cacheRead, cost.cacheWrite, cost.unallocated)
    }
    for (const [messageID, previous] of before) {
      if (!previous.reverted) markReverted.run(1, messageID, id)
    }
  })

  const totals = ledger.query<TotalsRow, [string]>(`
    SELECT COUNT(*) AS messages, COALESCE(SUM(cost), 0) AS cost,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
      COALESCE(SUM(reasoning), 0) AS reasoning, COALESCE(SUM(cacheRead), 0) AS cacheRead, COALESCE(SUM(cacheWrite), 0) AS cacheWrite,
      COALESCE(SUM(inputCost), 0) AS inputCost, COALESCE(SUM(outputCost), 0) AS outputCost,
      COALESCE(SUM(reasoningCost), 0) AS reasoningCost, COALESCE(SUM(cacheReadCost), 0) AS cacheReadCost,
      COALESCE(SUM(cacheWriteCost), 0) AS cacheWriteCost, COALESCE(SUM(unallocatedCost), 0) AS unallocatedCost
    FROM usage_message WHERE session_id IN (SELECT value FROM json_each(?))
  `)
  const groupedModels = ledger.query<TokenCounts & { provider: string; model: string; cost: number; messages: number }, [string]>(`
    SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(model, 'unknown') AS model,
      COUNT(*) AS messages, SUM(cost) AS cost,
      SUM(input) AS input, SUM(output) AS output, SUM(reasoning) AS reasoning,
      SUM(cacheRead) AS cacheRead, SUM(cacheWrite) AS cacheWrite
    FROM usage_message WHERE session_id IN (SELECT value FROM json_each(?))
    GROUP BY COALESCE(usage_message.provider, 'unknown'), COALESCE(usage_message.model, 'unknown')
  `)

  function reconciliationCandidates() {
    const current = reader.sessions()
    type KnownSession = { id: string; deleted: number }
    const known: KnownSession[] = ledger.query<KnownSession, []>("SELECT id, deleted FROM usage_session").all()
    const indexed = new Set(known.map(({ id }) => id))
    const candidates = new Set(current.map(({ id }) => id))
    for (const { id, deleted } of known) if (!deleted) candidates.add(id)
    // Older ledgers did not persist a completion marker. Recognize one only
    // when it already has a record for every host session, not by its row count.
    const hasSnapshot = ledger.query("SELECT 1 FROM usage_meta WHERE key = 'complete'").get() !== null
      || (current.length > 0 && current.every(({ id }) => indexed.has(id)))
    return { candidates: candidates.values(), hasSnapshot }
  }

  function sessionNeedsRebuild(id: string): boolean {
    const stored = sessionState.get(id)
    return !stored || (stored.deleted && stored.revision === null ? reader.hasSession(id) : stored.revision !== reader.revision(id))
  }

  return {
    sessions: reader.sessions,
    hostFamilyTotals: reader.familyTotals,
    reconciliationCandidates,
    sessionNeedsRebuild,
    markComplete() { ledger.run("INSERT OR IGNORE INTO usage_meta VALUES ('complete')") },
    /** Bulk helper for tests. The worker checks these candidates in short batches. */
    sessionsNeedingRebuild(): string[] {
      return [...reconciliationCandidates().candidates].filter(sessionNeedsRebuild)
    },
    rebuildSession(id: string, options?: { prices?: UsagePriceLookup; reprice?: boolean }) {
      rebuild.immediate(id, options?.prices ?? lookupPrices, options?.reprice ?? false)
    },
    /** The caller resolves the conversation's membership using current host parent links. */
    totals(sessionIDs: readonly string[]): LedgerTotals {
      const { inputCost, outputCost, reasoningCost, cacheReadCost, cacheWriteCost, unallocatedCost, ...row } = totals.get(JSON.stringify(sessionIDs))!
      return { ...row, buckets: {
        input: inputCost, output: outputCost, reasoning: reasoningCost, cacheRead: cacheReadCost,
        cacheWrite: cacheWriteCost, unallocated: unallocatedCost,
      } }
    },
    models(sessionIDs: readonly string[]): ModelStat[] {
      return groupedModels.all(JSON.stringify(sessionIDs)).map((row) => ({
        providerID: row.provider, modelID: row.model, msgCount: row.messages,
        inputTokens: row.input, outputTokens: row.output, reasoningTokens: row.reasoning,
        cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, cost: row.cost,
        visibleOutputTokens: row.output, peakInputTokens: 0,
      }))
    },
  }
}
