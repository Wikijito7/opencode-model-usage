import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { SystemSnapshot, ToolDefSnapshot } from "../types"
import { log } from "./debug"
import { isDefaultHostDatabase, legacyModelUsageDir, modelUsageProfileCacheDir, resolveHostDatabasePath } from "./paths"

type Snapshots = { system?: SystemSnapshot; tools?: ToolDefSnapshot }
type Kind = keyof Snapshots
type Row = { kind: Kind; tokens: number; written: number; payload: string }
const DAY = 86_400_000
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS snapshot_blob (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS snapshot (
    session_id TEXT NOT NULL, kind TEXT NOT NULL, blob_id TEXT NOT NULL REFERENCES snapshot_blob(id),
    tokens INTEGER NOT NULL, written INTEGER NOT NULL, last_read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, kind)
  );
  CREATE INDEX IF NOT EXISTS snapshot_blob_ref ON snapshot(blob_id);
  CREATE TABLE IF NOT EXISTS snapshot_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  PRAGMA user_version = 1;
`

export function snapshotDatabasePath(): string {
  return join(modelUsageProfileCacheDir(), "snapshots.db")
}

function readRows(db: Database, sessionID: string): Snapshots {
  const rows = db.query<Row, [string]>(`
    SELECT kind, tokens, written, payload FROM snapshot JOIN snapshot_blob ON blob_id = id
    WHERE session_id = ?
  `).all(sessionID)
  const result: Snapshots = {}
  for (const row of rows) {
    const data = JSON.parse(row.payload)
    if (row.kind === "system") result.system = { ...data, t: row.tokens, ts: row.written }
    else if (row.kind === "tools") result.tools = { ...data, t: row.tokens, ts: row.written }
  }
  return result
}

function put(db: Database, sessionID: string, kind: Kind, snapshot: SystemSnapshot | ToolDefSnapshot): void {
  const payload = JSON.stringify({ fragments: snapshot.fragments, rawText: snapshot.rawText })
  const id = createHash("sha256").update(payload).digest("hex")
  db.query("INSERT OR IGNORE INTO snapshot_blob VALUES (?, ?)").run(id, payload)
  db.query(`INSERT INTO snapshot(session_id, kind, blob_id, tokens, written) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_id, kind) DO UPDATE SET blob_id=excluded.blob_id, tokens=excluded.tokens, written=excluded.written
    WHERE excluded.written >= snapshot.written`).run(sessionID, kind, id, snapshot.t, snapshot.ts)
}

function maintenance(db: Database, now: number): void {
  const last = db.query<{ value: number }, []>("SELECT value FROM snapshot_meta WHERE key = 'purge'").get()?.value
  if (last !== undefined && now - last < DAY) return
  db.query(`DELETE FROM snapshot WHERE session_id IN (
    SELECT session_id FROM snapshot GROUP BY session_id HAVING MAX(MAX(written, last_read)) < ?
  )`).run(now - 30 * DAY)
  db.run("DELETE FROM snapshot_blob WHERE NOT EXISTS (SELECT 1 FROM snapshot WHERE blob_id = snapshot_blob.id)")
  db.query("INSERT OR REPLACE INTO snapshot_meta VALUES ('purge', ?)").run(now)
}

function withWriter(path: string, run: (db: Database) => void): boolean {
  let db: Database | undefined
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    closeSync(openSync(path, "a", 0o600))
    db = new Database(path)
    db.exec("PRAGMA busy_timeout = 150; PRAGMA foreign_keys = ON;")
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version
    if (version === 0) {
      db.exec("PRAGMA journal_mode = WAL")
      db.transaction(() => db!.exec(SCHEMA)).immediate()
    } else if (version !== 1) return false
    run(db)
    return true
  } catch {
    // Snapshot capture is optional and must not interrupt a model request.
    log("Could not update model-usage snapshots")
    return false
  } finally {
    db?.close()
  }
}

export function updateSessionSnapshots(
  sessionID: string,
  update: (previous: Snapshots) => Snapshots,
  path = snapshotDatabasePath(),
  now = Date.now(),
): boolean {
  return withWriter(path, (db) => {
    db.transaction(() => {
      const next = update(readRows(db, sessionID))
      if (next.system) put(db, sessionID, "system", next.system)
      if (next.tools) put(db, sessionID, "tools", next.tools)
      maintenance(db, now)
    }).immediate()
  })
}

export function readSessionSnapshots(sessionID: string, path = snapshotDatabasePath(), now = Date.now()): Snapshots {
  let db: Database | undefined
  try {
    // Prefer a writable handle for throttled recency, but never create or wait
    // for a lock on the TUI read path. Read-only installs still show snapshots.
    try { db = new Database(path, { create: false }) } catch { db = new Database(path, { readonly: true }) }
    db.exec("PRAGMA busy_timeout = 0")
    const result = readRows(db, sessionID)
    if (result.system || result.tools) {
      try {
        db.query("UPDATE snapshot SET last_read = ? WHERE session_id = ? AND last_read < ?").run(now, sessionID, now - DAY)
      } catch { /* Recency is best-effort; do not discard a successful read. */ }
    }
    return result
  } catch {
    return {}
  } finally {
    db?.close()
  }
}

/** Import only for the DB profile that owned the old, unscoped snapshot files. */
export function importLegacySnapshots(
  path = snapshotDatabasePath(),
  legacy = isDefaultHostDatabase(resolveHostDatabasePath()) ? legacyModelUsageDir() : undefined,
): void {
  if (!legacy) return
  withWriter(path, (db) => {
    for (const [kind, name] of [["system", "system-tokens.json"], ["tools", "tool-defs.json"]] as const) {
      const key = `legacy-${kind}`
      if (db.query("SELECT 1 FROM snapshot_meta WHERE key = ?").get(key)) continue
      let data: Record<string, SystemSnapshot | ToolDefSnapshot>
      try {
        data = JSON.parse(readFileSync(join(legacy, name), "utf8"))
        if (!data || typeof data !== "object" || Array.isArray(data)) continue
      } catch { continue }
      db.transaction(() => {
        if (db.query("SELECT 1 FROM snapshot_meta WHERE key = ?").get(key)) return
        for (const [sessionID, snapshot] of Object.entries(data)) {
          if (!Number.isFinite(snapshot?.t) || !Number.isFinite(snapshot?.ts)) continue
          if (snapshot.rawText !== undefined && typeof snapshot.rawText !== "string") continue
          if (snapshot.fragments !== undefined && (!Array.isArray(snapshot.fragments) ||
            !snapshot.fragments.every((part) => typeof part?.label === "string" && Number.isFinite(part?.tokens)))) continue
          put(db, sessionID, kind, snapshot)
        }
        db.query("INSERT INTO snapshot_meta VALUES (?, 1)").run(key)
      }).immediate()
      // Keep the old file as a read-only rollback copy. Never touch the watched directory.
    }
  })
}
