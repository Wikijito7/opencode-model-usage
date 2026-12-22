/** OpenCode host database validation and read-only access. */
import { closeSync, openSync, readSync, statSync } from "node:fs"
import { Database } from "bun:sqlite"
import { resolveHostDatabasePath } from "../helpers/paths"

/** SQLite file magic: every valid database starts with these 16 bytes. */
const SQLITE_MAGIC = "SQLite format 3\u0000"

/**
 * Why the retained SQLite fallback is (or is not) usable. Distinguishing these
 * lets the UI render an accurate empty state instead of blaming every failure
 * on a "missing" database.
 * - `available`  — a readable regular file whose first 16 bytes are the magic.
 * - `missing`    — nothing exists at the path (`ENOENT`).
 * - `malformed`  — the path exists but is not a SQLite database (a directory,
 *                  an empty/truncated file, or a file with the wrong header).
 * - `unreadable` — the file looks like a database but cannot be read
 *                  (permissions, I/O error, or a race with a concurrent writer).
 */
export type SqliteDbStatus = "available" | "missing" | "malformed" | "unreadable"

/**
 * Classify the OpenCode SQLite database at `dbPath`.
 *
 * Never throws: filesystem/read failures are folded into `missing`,
 * `malformed`, or `unreadable`. This is the single source of truth for both
 * UI diagnostics and `openUsageDatabase`, so the availability check and
 * the open path can never disagree about what counts as a database.
 */
export function sqliteDbStatus(dbPath = resolveHostDatabasePath()): SqliteDbStatus {
  if (dbPath === ":memory:") return "missing"
  try {
    const stat = statSync(dbPath)
    if (!stat.isFile() || stat.size < SQLITE_MAGIC.length) return "malformed"
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unreadable"
  }

  let fd: number
  try {
    fd = openSync(dbPath, "r")
  } catch {
    return "unreadable"
  }
  try {
    const header = Buffer.alloc(SQLITE_MAGIC.length)
    const read = readSync(fd, header, 0, SQLITE_MAGIC.length, 0)
    if (read !== SQLITE_MAGIC.length) return "malformed"
    return header.toString("latin1") === SQLITE_MAGIC ? "available" : "malformed"
  } catch {
    return "unreadable"
  } finally {
    closeSync(fd)
  }
}

/** Result of opening the historical SQLite fallback. */
export interface UsageDatabaseHandle {
  /** The opened read-only database, or `null` when opening failed. */
  readonly db: Database | null
  /** Human-readable failure reason when `db` is `null`. */
  readonly error?: string
}

/**
 * Open OpenCode's SQLite database read-only for the historical fallback.
 *
 * The SQLite header is validated here, inside the open path itself, rather than
 * trusting the caller's prior `sqliteDbStatus` check: the file can be
 * deleted, replaced, or corrupted between the check and the open. A file that
 * is not a valid database is rejected up front, and a header that passes the
 * check but has since changed is caught by forcing SQLite to validate the
 * on-disk schema immediately (otherwise the failure surfaces lazily on the
 * first real query, far from this boundary).
 *
 * Never throws: a failure is returned as `{ db: null, error }` so the UI can
 * render an explicit message. Keeping this here means the TUI never imports
 * `bun:sqlite` or constructs a `Database` directly.
 */
export function openUsageDatabase(dbPath = resolveHostDatabasePath()): UsageDatabaseHandle {
  const status = sqliteDbStatus(dbPath)
  if (status !== "available") {
    return { db: null, error: `Not a usable SQLite database (${status}): ${dbPath}` }
  }

  let db: Database | null = null
  try {
    db = new Database(dbPath, { readonly: true })
    // Force SQLite to validate the on-disk header/schema now (guards the
    // validation/open race); a swapped or corrupt file fails here.
    db.query("PRAGMA schema_version").get()
    return { db }
  } catch (err) {
    try { db?.close() } catch { /* ignore */ }
    return { db: null, error: err instanceof Error ? err.message : String(err) }
  }
}
