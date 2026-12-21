import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { readCachedUsageView } from "@model-usage/v2/usage-view-cache"

const modelUsageRoot = join(import.meta.dir, "..", "..", "..", "model-usage")
const workerEntry = join(modelUsageRoot, "v2", "session-analysis-worker.ts")

// ─── Host database fixture ──────────────────────────────────────────────────

const HOST_TIME = 1_700_000_000_000

function createHostDatabase(path: string): void {
  const db = new Database(path)
  try {
    db.exec(`
      CREATE TABLE session (
        id                 TEXT PRIMARY KEY,
        parent_id          TEXT,
        time_created       INTEGER,
        time_updated       INTEGER,
        title              TEXT,
        model              TEXT,
        cost               REAL,
        tokens_input       INTEGER,
        tokens_output      INTEGER,
        tokens_reasoning   INTEGER,
        tokens_cache_read  INTEGER,
        tokens_cache_write INTEGER
      );
      CREATE TABLE message (
        id           TEXT PRIMARY KEY,
        time_created INTEGER,
        session_id   TEXT,
        data         TEXT
      );
    `)

    const session = db.query(
      `INSERT INTO session (
         id, parent_id, time_created, time_updated, title, model, cost,
         tokens_input, tokens_output, tokens_reasoning,
         tokens_cache_read, tokens_cache_write
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    session.run(
      "root",
      null,
      HOST_TIME,
      HOST_TIME,
      "",
      JSON.stringify({ providerID: "anthropic", id: "claude" }),
      1,
      100,
      50,
      10,
      20,
      5,
    )
    session.run(
      "child",
      "root",
      HOST_TIME,
      HOST_TIME,
      "",
      JSON.stringify({ providerID: "anthropic", id: "claude" }),
      0.5,
      40,
      20,
      4,
      8,
      2,
    )

    const message = db.query(
      "INSERT INTO message (id, time_created, session_id, data) VALUES (?, ?, ?, ?)",
    )
    for (const [sessionID, cost, input, output, reasoning, cacheRead, cacheWrite] of [
      ["root", 1, 90, 45, 9, 18, 4],
      ["child", 0.5, 40, 20, 4, 8, 2],
    ] as const) {
      message.run(
        `msg_${sessionID}`,
        HOST_TIME,
        sessionID,
        JSON.stringify({
          role: "assistant",
          providerID: "anthropic",
          modelID: "claude",
          cost,
          tokens: {
            input,
            output,
            reasoning,
            cache: { read: cacheRead, write: cacheWrite },
          },
        }),
      )
    }
  } finally {
    db.close()
  }
}

// ─── Worker harness ─────────────────────────────────────────────────────────

interface WorkerReply {
  type?: string
  id?: number
  result?: { revision?: string } | null
}

let dir: string
let hostDbPath: string
let worker: Worker

/** Await the next message, failing fast instead of hanging the suite. */
function nextMessage(timeoutMs = 5_000, accepts: (message: WorkerReply) => boolean = () => true): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.off("message", onMessage)
      reject(new Error("timed out waiting for a worker reply"))
    }, timeoutMs)
    function onMessage(message: WorkerReply): void {
      if (!accepts(message)) return
      worker.off("message", onMessage)
      clearTimeout(timer)
      resolve(message)
    }
    worker.on("message", onMessage)
  })
}

function send(message: unknown): void {
  worker.postMessage(message)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-usage-worker-"))
  hostDbPath = join(dir, "opencode.db")
  worker = new Worker(workerEntry, { env: { ...process.env, HOME: dir, XDG_CACHE_HOME: dir, OPENCODE_DB: hostDbPath } })
})

describe("usage ledger worker", () => {
  it("builds a private ledger and answers a totals request across sessions", async () => {
    await worker.terminate()
    worker = new Worker(new URL("../../../model-usage/v2/usage-ledger-worker.ts", import.meta.url))
    createHostDatabase(hostDbPath)
    const ledgerPath = join(dir, "cache", "usage.db")
    const ready = nextMessage(5_000, (reply) => reply.type === "ready" || reply.type === "unavailable")
    send({ type: "open", hostPath: hostDbPath, ledgerPath })

    expect(await ready).toEqual({ type: "ready" })
    expect(existsSync(ledgerPath)).toBe(true)
    send({ type: "totals", id: 8, sessionIDs: ["root", "child"] })
    expect(await nextMessage()).toMatchObject({ type: "totals", id: 8, complete: true, totals: { messages: 2, cost: 1.5, input: 130 } })

    send({ type: "family", id: 10, root: "root" })
    expect(await nextMessage()).toMatchObject({ type: "family", id: 10, snapshot: {
      totals: { cost: 1.5, sessionCount: 2, tokensInput: 140 }, attribution: { cost: 1.5, messages: 2, input: 130 },
    } })

    send({ type: "family", id: 12, root: "child", includeModels: true })
    expect(await nextMessage()).toMatchObject({ type: "family", id: 12, snapshot: {
      totals: { sessionID: "root", cost: 1.5, sessionCount: 2 },
      sessionIDs: ["root", "child"],
      models: [{ providerID: "anthropic", modelID: "claude", msgCount: 2, inputTokens: 130, cost: 1.5 }],
    } })

    const request = {
      startMs: HOST_TIME, endMs: HOST_TIME + 1, previousStartMs: HOST_TIME - 1,
      granularity: "day", referenceNow: HOST_TIME + 1, trendsMode: "follow", sessionSort: "tokens",
    } as const
    send({ type: "history", id: 11, request })
    expect(await nextMessage()).toMatchObject({ type: "history", id: 11, result: {
      kind: "ready", usage: { totalInput: 130, totalCost: 1.5 }, stats: { sessions: 1, messages: 2 },
      previousTokens: null, sessions: [{ id: "root", tokens: 214 }],
    } })

    const host = new Database(hostDbPath)
    try { host.run("UPDATE message SET data = json_set(data, '$.cost', 2) WHERE session_id = 'root'") }
    finally { host.close() }
    send({ type: "refresh", sessionID: "root" })
    expect(await nextMessage()).toEqual({ type: "changed", sessionIDs: ["root"] })
    expect(readCachedUsageView(ledgerPath, request)?.usage.totalCost).toBe(1.5)
    send({ type: "totals", id: 9, sessionIDs: ["root", "child"] })
    expect(await nextMessage()).toMatchObject({ type: "totals", id: 9, complete: true, totals: { messages: 2, cost: 2.5 } })
  })

  it("rejects using the host database as the ledger instead of writing to it", async () => {
    await worker.terminate()
    worker = new Worker(new URL("../../../model-usage/v2/usage-ledger-worker.ts", import.meta.url))
    createHostDatabase(hostDbPath)
    send({ type: "open", hostPath: hostDbPath, ledgerPath: hostDbPath })
    expect(await nextMessage()).toEqual({ type: "unavailable" })
    const db = new Database(hostDbPath, { readonly: true })
    try { expect(db.query("SELECT name FROM sqlite_master WHERE name = 'usage_message'").get()).toBeNull() }
    finally { db.close() }
  })

  it("reports a not-yet-created host as retryable and can open it later", async () => {
    await worker.terminate()
    worker = new Worker(new URL("../../../model-usage/v2/usage-ledger-worker.ts", import.meta.url))
    const command = { type: "open", hostPath: hostDbPath, ledgerPath: join(dir, "usage.db") }
    const missing = nextMessage()
    send(command)
    expect(await missing).toEqual({ type: "unavailable", retryable: true })
    expect(existsSync(hostDbPath)).toBe(false)

    createHostDatabase(hostDbPath)
    const ready = nextMessage(5_000, (reply) => reply.type === "ready" || reply.type === "unavailable")
    send(command)
    expect(await ready).toEqual({ type: "ready" })
  })

  it("reports a busy read-only host as retryable and recovers after the lock is released", async () => {
    await worker.terminate()
    worker = new Worker(new URL("../../../model-usage/v2/usage-ledger-worker.ts", import.meta.url))
    createHostDatabase(hostDbPath)
    const host = new Database(hostDbPath)
    const command = { type: "open", hostPath: hostDbPath, ledgerPath: join(dir, "usage.db") }
    try {
      host.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE")
      const busy = nextMessage()
      send(command)
      expect(await busy).toEqual({ type: "unavailable", retryable: true })
    } finally { host.close() }

    const ready = nextMessage(5_000, (reply) => reply.type === "ready" || reply.type === "unavailable")
    send(command)
    expect(await ready).toEqual({ type: "ready" })
  })
})

afterEach(async () => {
  try {
    await worker.terminate()
  } catch {
    /* already gone */
  }
  rmSync(dir, { recursive: true, force: true })
})

describe("session analysis worker", () => {
  it("returns the stored session analysis and a reusable content revision", async () => {
    createHostDatabase(hostDbPath)
    send({ id: 8, sessionID: "root", dbPath: hostDbPath })
    const first = await nextMessage()
    expect(first).toMatchObject({ id: 8, result: { kind: "ready", messageCount: 1 } })
    expect(first.result?.revision).toBeDefined()

    send({ id: 9, sessionID: "root", dbPath: hostDbPath, revision: first.result?.revision })
    expect(await nextMessage()).toEqual({ id: 9, result: { kind: "unchanged" } })
  })
  it("reports an unavailable host database without creating it", async () => {
    send({ id: 1, sessionID: "root", dbPath: hostDbPath })
    expect(await nextMessage()).toEqual({ id: 1, result: null })
    expect(existsSync(hostDbPath)).toBe(false)
  })
})
