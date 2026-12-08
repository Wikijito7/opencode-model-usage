import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Worker } from "node:worker_threads"

/**
 * Boundary tests for the family aggregate worker's message loop.
 *
 * The worker module is only the thread boundary: it maps `warm` / `seed` /
 * `family` messages to the shared loaders and posts a reply. It is exercised
 * over a **real worker thread** (no `node:worker_threads` mock) because module
 * mocks are process-global in `bun test` and another suite already virtualizes
 * that module. The host and aggregate databases are real temp files, so the
 * seed path must genuinely write the cache.
 *
 * Timing contracts under test:
 *
 *   - a `seed` is deferred one turn, so a `warm`/`family` request queued by the
 *     same setup tick is answered first (the TUI is never blocked by the seed);
 *   - every handler replies even on failure (`ok: false`), never throwing out of
 *     the message listener.
 */

const modelUsageRoot = join(import.meta.dir, "..", "..", "..", "model-usage")
const workerEntry = join(modelUsageRoot, "v2", "family-worker.ts")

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
      "INSERT INTO message (time_created, session_id, data) VALUES (?, ?, ?)",
    )
    for (const [sessionID, cost, input, output, reasoning, cacheRead, cacheWrite] of [
      ["root", 1, 90, 45, 9, 18, 4],
      ["child", 0.5, 40, 20, 4, 8, 2],
    ] as const) {
      message.run(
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

interface FamilyTotalsRow {
  root_id: string
  sessions: number
  cost: number
  tokens_input: number
  tokens_output: number
}

interface FamilyModelRow {
  root_id: string
  provider: string
  model: string
  messages: number
}

function readAggregate(path: string): { totals: FamilyTotalsRow[]; models: FamilyModelRow[] } {
  const db = new Database(path, { readonly: true })
  try {
    return {
      totals: db
        .query(
          "SELECT root_id, sessions, cost, tokens_input, tokens_output FROM family_totals",
        )
        .all() as FamilyTotalsRow[],
      models: db
        .query("SELECT root_id, provider, model, messages FROM family_models")
        .all() as FamilyModelRow[],
    }
  } finally {
    db.close()
  }
}

// ─── Worker harness ─────────────────────────────────────────────────────────

interface WorkerReply {
  type: string
  id?: number
  ok: boolean
  snapshot?: { totals: { sessionCount: number; cost: number }; breakdown: unknown[] } | null
}

let dir: string
let hostDbPath: string
let aggregateDbPath: string
let worker: Worker

/**
 * Real `Worker`, bypassing the `node:worker_threads` module mock another suite
 * installs process-wide. `process.getBuiltinModule` reads the builtin directly.
 */
const RealWorker = (
  process as unknown as { getBuiltinModule(id: string): { Worker: typeof Worker } }
).getBuiltinModule("worker_threads").Worker

/** Await the next message, failing fast instead of hanging the suite. */
function nextMessage(timeoutMs = 5_000): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.off("message", onMessage)
      reject(new Error("timed out waiting for a worker reply"))
    }, timeoutMs)
    function onMessage(message: WorkerReply): void {
      clearTimeout(timer)
      resolve(message)
    }
    worker.once("message", onMessage)
  })
}

function send(message: unknown): void {
  worker.postMessage(message)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-family-worker-"))
  hostDbPath = join(dir, "opencode.db")
  aggregateDbPath = join(dir, "cache", "sidebar-aggregates.db")
  worker = new RealWorker(workerEntry)
})

afterEach(async () => {
  try {
    await worker.terminate()
  } catch {
    /* already gone */
  }
  rmSync(dir, { recursive: true, force: true })
})

describe("family worker message loop", () => {
  it("seeds the plugin-side aggregate cache and replies ok", async () => {
    createHostDatabase(hostDbPath)

    send({ type: "seed", aggregateDbPath, dbPath: hostDbPath })
    const reply = await nextMessage()

    expect(reply).toEqual({ type: "seed", ok: true })
    expect(existsSync(aggregateDbPath)).toBe(true)

    // The whole family history landed in the cache: root + child.
    const { totals, models } = readAggregate(aggregateDbPath)
    const root = totals.find((row) => row.root_id === "root")
    expect(root).toBeDefined()
    expect(root!.sessions).toBe(2)
    expect(root!.cost).toBeCloseTo(1.5, 6)
    expect(root!.tokens_input).toBe(140)
    expect(root!.tokens_output).toBe(70)

    const claude = models.find((row) => row.root_id === "root")
    expect(claude).toBeDefined()
    expect(claude!.model).toBe("claude")
    expect(claude!.messages).toBe(2)
  })

  it("defers the seed one turn so a queued warm is answered first", async () => {
    createHostDatabase(hostDbPath)

    // Same setup tick: seed posted, then warm.
    send({ type: "seed", aggregateDbPath, dbPath: hostDbPath })
    send({ type: "warm", dbPath: hostDbPath })

    // Warm is handled synchronously; the deferred seed replies second.
    expect(await nextMessage()).toEqual({ type: "warm", ok: true })
    expect(await nextMessage()).toEqual({ type: "seed", ok: true })
  })

  it("reports ok:false when the host database is unavailable", async () => {
    send({ type: "seed", aggregateDbPath, dbPath: join(dir, "missing.db") })

    expect(await nextMessage()).toEqual({ type: "seed", ok: false })
    if (existsSync(aggregateDbPath)) {
      expect(readAggregate(aggregateDbPath).totals).toEqual([])
    }
  })

  it("answers a family request with the snapshot from the host database", async () => {
    createHostDatabase(hostDbPath)

    send({ type: "family", id: 7, sessionID: "root", dbPath: hostDbPath })
    const reply = await nextMessage()

    expect(reply.type).toBe("family")
    expect(reply.id).toBe(7)
    expect(reply.ok).toBe(true)
    expect(reply.snapshot).not.toBeNull()
    expect(reply.snapshot!.totals.sessionCount).toBe(2)
    expect(reply.snapshot!.totals.cost).toBeCloseTo(1.5, 6)
    expect(reply.snapshot!.breakdown).toHaveLength(1)
  })

  it("answers an empty/unknown session with a null snapshot, still ok:true", async () => {
    createHostDatabase(hostDbPath)

    send({ type: "family", id: 1, sessionID: "", dbPath: hostDbPath })
    send({ type: "family", id: 2, sessionID: "nope", dbPath: hostDbPath })

    expect(await nextMessage()).toEqual({ type: "family", id: 1, ok: true, snapshot: null })
    expect(await nextMessage()).toEqual({ type: "family", id: 2, ok: true, snapshot: null })
  })

  it("defaults a missing family id to 0 so the reply stays routable", async () => {
    createHostDatabase(hostDbPath)

    send({ type: "family", sessionID: "root", dbPath: hostDbPath })
    const reply = await nextMessage()

    expect(reply).toMatchObject({ type: "family", id: 0, ok: true })
  })

  it("ignores malformed messages and keeps serving", async () => {
    createHostDatabase(hostDbPath)

    send(null)
    send("seed")
    send(42)
    send({})
    send({ type: "unknown" })

    // The malformed traffic must not kill the listener.
    send({ type: "warm", dbPath: hostDbPath })
    expect(await nextMessage()).toEqual({ type: "warm", ok: true })
  })

  it("replies ok:false for the warm handler when the database cannot be opened", async () => {
    send({ type: "warm", dbPath: join(dir, "missing.db") })
    expect(await nextMessage()).toEqual({ type: "warm", ok: false })
  })

  it("keeps the thread alive after a seed failure so family requests still answer", async () => {
    createHostDatabase(hostDbPath)

    send({ type: "seed", aggregateDbPath, dbPath: join(dir, "missing.db") })
    expect(await nextMessage()).toEqual({ type: "seed", ok: false })

    send({ type: "family", id: 3, sessionID: "root", dbPath: hostDbPath })
    const reply = await nextMessage()
    expect(reply).toMatchObject({ type: "family", id: 3, ok: true })
    expect(reply.snapshot).not.toBeNull()
  })
})
