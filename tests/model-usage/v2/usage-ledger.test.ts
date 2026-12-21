import { Database } from "bun:sqlite"
import { describe, expect, it } from "bun:test"
import { createUsageLedger } from "@model-usage/v2/usage-ledger"
import { readCatalogPrices, splitMessageCost } from "@model-usage/v2/usage-prices"
import { effectiveLedgerPrices } from "@model-usage/v2/ledger-sidebar-domain"
import { readLedgerHistory } from "@model-usage/v2/ledger-history"

const tokens = { input: 100, output: 50, reasoning: 10, cacheRead: 300, cacheWrite: 20 }
const telemetry = {
  cost: 0.9,
  tokens: { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache: { read: tokens.cacheRead, write: tokens.cacheWrite } },
}
const price = { input: 2, output: 5, cache: { read: 1, write: 5 } }
const v1 = (cost = telemetry.cost) => JSON.stringify({ ...telemetry, cost, role: "assistant", providerID: "provider", modelID: "model" })
const v2 = (cost = telemetry.cost) => JSON.stringify({ ...telemetry, cost, model: { providerID: "provider", id: "model" } })

function withLedger(run: (host: Database, privateDb: Database) => void) {
  const host = new Database(":memory:")
  const privateDb = new Database(":memory:")
  try {
    host.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT,
        time_updated INTEGER DEFAULT 0);
    `)
    run(host, privateDb)
  } finally {
    privateDb.close()
    host.close()
  }
}

describe("usage ledger", () => {
  it("prefers current counters per host session without omitting legacy-only children", () => withLedger((host, store) => {
    host.exec(`
      ALTER TABLE session ADD COLUMN cost REAL;
      ALTER TABLE session ADD COLUMN tokens_input INTEGER;
      ALTER TABLE session_v2 ADD COLUMN cost REAL;
      ALTER TABLE session_v2 ADD COLUMN tokens_input INTEGER;
      ALTER TABLE session_v2 ADD COLUMN tokens_reasoning INTEGER;
      INSERT INTO session VALUES ('root', NULL, 10.0, 900), ('legacy-child', 'root', 2.0, 80);
      INSERT INTO session_v2 VALUES ('root', NULL, NULL, 0, 100, 25);
    `)
    const ledger = createUsageLedger(host, store)
    expect(ledger.hostFamilyTotals("root", ["root", "legacy-child"])).toMatchObject({
      sessionCount: 2, cost: 2, tokensInput: 180, tokensReasoning: 25,
    })
    expect(ledger.hostFamilyTotals("missing", ["missing"])).toBeNull()
  }))

  it("recognizes a previously complete snapshot without treating a partial first index as complete", () => withLedger((host, store) => {
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL), ('second', NULL, NULL)")
    const ledger = createUsageLedger(host, store)
    ledger.rebuildSession("root")
    expect(ledger.reconciliationCandidates().hasSnapshot).toBe(false)
    ledger.rebuildSession("second")
    expect(ledger.reconciliationCandidates().hasSnapshot).toBe(true)
    ledger.markComplete()
    host.run("INSERT INTO session_v2 VALUES ('new', NULL, NULL)")
    expect(ledger.reconciliationCandidates().hasSnapshot).toBe(true)
    expect(ledger.sessionNeedsRebuild("new")).toBe(true)
  }))

  it("merges v1 and v2 per message id, preferring v2, and keeps Go's stored zero", () => withLedger((host, store) => {
    host.run("INSERT INTO session VALUES ('root', NULL)")
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL), ('child', 'root', NULL)")
    host.run("INSERT INTO message VALUES ('same', 'root', 1, ?), ('legacy', 'root', 2, ?)", [v1(2), v1(3)])
    host.run("INSERT INTO session_message VALUES ('same', 'root', 'assistant', 1, 1, ?, 1), ('go', 'child', 'assistant', 1, 2, ?, 2)", [v2(1), v2(0)])
    const ledger = createUsageLedger(host, store, () => [price])
    for (const { id } of ledger.sessions()) ledger.rebuildSession(id)
    ledger.rebuildSession("root")

    expect(ledger.totals(["root", "child"])).toMatchObject({ messages: 3, input: 300, reasoning: 30, cacheWrite: 60, cost: 4 })
    expect(ledger.totals(["child"]).buckets).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, unallocated: 0 })
    expect(ledger.models(["root", "child"])).toMatchObject([{
      providerID: "provider", modelID: "model", msgCount: 3, inputTokens: 300, reasoningTokens: 30,
      cacheRead: 900, cacheWrite: 60, cost: 4,
    }])
  }))

  it("excludes native fork copies even after the fork source is gone", () => withLedger((host, store) => {
    host.run("INSERT INTO session_v2 VALUES ('fork', NULL, 'deleted-source')")
    host.run("INSERT INTO session_message VALUES ('msg_forkevent_3', 'fork', 'assistant', 3, 10, ?, 10), ('msg_new', 'fork', 'assistant', 4, 20, ?, 20)", [v2(8), v2(2)])
    const ledger = createUsageLedger(host, store)
    ledger.rebuildSession("fork")
    expect(ledger.totals(["fork"])).toMatchObject({ cost: 2, messages: 1 })
  }))

  it("retains reverted spend, does not revive the migrated v1 copy, and removes deleted sessions", () => withLedger((host, store) => {
    host.run("INSERT INTO session VALUES ('root', NULL)")
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL)")
    host.run("INSERT INTO message VALUES ('same', 'root', 1, ?)", [v1(90)])
    host.run("INSERT INTO session_message VALUES ('same', 'root', 'assistant', 1, 1, ?, 1)", [v2(1)])
    const ledger = createUsageLedger(host, store)
    ledger.rebuildSession("root")

    host.run("DELETE FROM session_message")
    ledger.rebuildSession("root")
    expect(ledger.totals(["root"])).toMatchObject({ cost: 1, messages: 1 })
    expect(store.query("SELECT reverted FROM usage_message").get()).toEqual({ reverted: 1 })

    host.run("DELETE FROM session_v2")
    ledger.rebuildSession("root")
    ledger.rebuildSession("root")
    expect(ledger.totals(["root"])).toMatchObject({ cost: 0, messages: 0 })
  }))

  it("replaces edited measurements without re-pricing unchanged rows", () => withLedger((host, store) => {
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL)")
    host.run("INSERT INTO session_message VALUES ('msg', 'root', 'assistant', 1, 1, ?, 1)", [v2(1)])
    const ledger = createUsageLedger(host, store, () => [price])
    ledger.rebuildSession("root")
    const changedPrice = () => [{ input: 900, output: 1 }]
    const before = ledger.totals(["root"])
    ledger.rebuildSession("root", { prices: changedPrice })
    expect(ledger.totals(["root"])).toEqual(before)
    host.run("UPDATE session_message SET data = ?", [v2(9)])
    ledger.rebuildSession("root", { prices: changedPrice })
    const after = ledger.totals(["root"])
    expect(after).toMatchObject({ cost: 9, messages: 1 })
    expect(after.buckets.input).toBeGreaterThan(8)
  }))

  it("detects a late update to an older message without trusting the session watermark", () => withLedger((host, store) => {
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL), ('other', NULL, NULL)")
    host.run("INSERT INTO session_message VALUES ('old', 'root', 'assistant', 1, 1, ?, 10), ('new', 'root', 'assistant', 2, 2, ?, 50)", [v2(1), v2(2)])
    const ledger = createUsageLedger(host, store)
    for (const id of ledger.sessionsNeedingRebuild()) ledger.rebuildSession(id)
    expect(ledger.sessionsNeedingRebuild()).toEqual([])

    host.run("UPDATE session_message SET data = ?, time_updated = 30 WHERE id = 'old'", [v2(4)])
    expect(ledger.sessionsNeedingRebuild()).toEqual(["root"])
    ledger.rebuildSession("root")
    expect(ledger.totals(["root"]).cost).toBe(6)
    expect(ledger.sessionsNeedingRebuild()).toEqual([])
  }))

  it("reports a complete cross-month week and prior week from deduplicated mixed history", () => withLedger((host, store) => {
    const start = Date.UTC(2026, 11, 28)
    const jan = Date.UTC(2027, 0, 1)
    const end = Date.UTC(2027, 0, 4)
    const previous = Date.UTC(2026, 11, 21)
    host.run("INSERT INTO session VALUES ('root', NULL)")
    host.run("INSERT INTO session_v2 VALUES ('root', NULL, NULL), ('child', 'root', NULL)")
    host.run("INSERT INTO message VALUES ('prior', 'root', ?, ?), ('shared', 'root', ?, ?), ('legacy', 'root', ?, ?)",
      [previous, v1(5), start, v1(9), start + 1, v1(2)])
    host.run("INSERT INTO session_message VALUES ('shared', 'root', 'assistant', 1, ?, ?, ?), ('jan', 'child', 'assistant', 1, ?, ?, ?)",
      [start, v2(1), start, jan, v2(3), jan])
    const ledger = createUsageLedger(host, store)
    for (const id of ledger.sessionsNeedingRebuild()) ledger.rebuildSession(id)

    const result = readLedgerHistory(store, ledger.sessions(), {
      startMs: start, endMs: end, previousStartMs: previous, granularity: "week", referenceNow: jan + 1,
      trendsMode: "follow", sessionSort: "tokens",
    })
    expect(result).toMatchObject({ kind: "ready", stats: { sessions: 1, messages: 3 }, previousTokens: 180,
      usage: { totalInput: 300, totalCacheRead: 900, totalCacheWrite: 60, totalOutput: 150, totalReasoning: 30, totalCost: 6 },
      sessions: [{ id: "root", tokens: 540 }],
    })
    if (result.kind === "ready") expect(result.trends.values.slice(0, 2)).toEqual([540, 180])
  }))
})

describe("per-message attribution", () => {
  it("unwraps nested reactive prices before posting them to a worker", () => {
    const tier = new Proxy({ type: "context", size: 400 }, {})
    const cache = new Proxy({ read: 1, write: 5 }, {})
    const cost = new Proxy([new Proxy({ input: 2, output: 5, cache, tier }, {})], {})
    const models = new Proxy([{ providerID: "provider", id: "model", cost }], {})
    expect(() => structuredClone(models)).toThrow()
    expect(structuredClone(effectiveLedgerPrices(models))).toEqual([{
      providerID: "provider", modelID: "model", cost: [{ ...price, tier: { type: "context", size: 400 } }],
    }])
  })

  it("uses the highest qualifying context tier and includes reasoning in cost", () => {
    const tier = (size: number, output: number) => ({ ...price, output, tier: { type: "context", size } })
    const total = splitMessageCost(tokens, 1.23, [tier(420, 99), tier(300, 10), price, tier(400, 20)])
    expect(total.reasoning).toBeCloseTo(total.output / 5)
    expect(total.output).toBeGreaterThan(total.input)
    expect(Object.values(total).reduce((sum, value) => sum + value, 0)).toBeCloseTo(1.23)
    const equality = splitMessageCost(tokens, 1.23, [price, tier(420, 99)])
    expect(equality).toEqual(splitMessageCost(tokens, 1.23, [price]))
  })

  it("keeps cost unallocated when there are no weights, rather than losing it", () => {
    const none = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    expect(splitMessageCost(none, 2).unallocated).toBe(2)
    expect(splitMessageCost(tokens, 0, [price]).unallocated).toBe(0)
    expect(splitMessageCost(tokens, 0, [price]).cacheRead).toBe(0)
  })

  it("parses both persisted catalogs and keeps v2 context overrides scoped to their provider", () => {
    const host = new Database(":memory:")
    try {
      host.exec("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      const old = { other: { models: { model: { cost: { input: 1, output: 2, cache_write: 3 } } } } }
      const modern = { provider: { models: { model: { cost: { text: {
        input: { price: 2, cache: { read: 1, write: { "5m": 4 } } },
        output: { price: 5, overrides: [{ when: { context: { gt: 200 } }, price: 9 }] },
      } } } } } }
      host.run("INSERT INTO kv VALUES ('models-dev:catalog', ?), ('models-dev:v2:catalog', ?)", [
        JSON.stringify({ body: JSON.stringify(old) }), JSON.stringify({ body: JSON.stringify(modern) }),
      ])
      const lookup = readCatalogPrices(host)
      expect(lookup("other", "model")?.[0].cache?.write).toBe(3)
      expect(lookup("provider", "model")).toEqual([
        { input: 2, output: 5, cache: { read: 1, write: 4 } },
        { input: 2, output: 9, cache: { read: 1, write: 4 }, tier: { type: "context", size: 200 } },
      ])
      expect(lookup("unlisted", "model")).toBeUndefined()
    } finally { host.close() }
  })
})
