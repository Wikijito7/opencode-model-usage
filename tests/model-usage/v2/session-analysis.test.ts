import { Database } from "bun:sqlite"
import { expect, it } from "bun:test"
import { analyzeStoredSession } from "@model-usage/v2/session-analysis"

const snapshots = {
  read: () => ({ system: { t: 700, ts: 1, rawText: "old capture", fragments: [] } }),
  finalSystem: () => "abcd".repeat(12),
}

it("analyzes the full mixed transcript, dedupes migrated IDs, and loads split parts", () => {
  const db = new Database(":memory:")
  try {
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, type TEXT, ordinal INTEGER, data TEXT);
    `)
    const message = db.query("INSERT INTO session_message VALUES (?, 'session', ?, ?, ?, ?)")
    for (let i = 1; i <= 42; i++) {
      message.run(`user-${i}`, "user", i, i, JSON.stringify({ text: "hello world", ...(i === 1 ? {
        files: [{ uri: "media:photo", mime: "image/png", name: "photo.png" }],
      } : {}) }))
    }
    db.run("INSERT INTO message VALUES ('user-1', 'session', 1, ?), ('legacy', 'session', 0, ?)",
      [JSON.stringify({ role: "user" }), JSON.stringify({ role: "user" })])
    db.run("INSERT INTO part VALUES ('old', 'legacy', 'session', ?), ('copied', 'user-1', 'session', ?)",
      [JSON.stringify({ type: "text", text: "older message" }), JSON.stringify({ type: "text", text: "duplicate".repeat(100) })])
    message.run("assistant", "assistant", 43, 43,
      JSON.stringify({ model: { id: "model", providerID: "provider" }, tokens: { input: 100, output: 4, reasoning: 50, cache: {} }, content: [] }))
    db.run("INSERT INTO session_part VALUES ('assistant', 'session', 'reasoning', 0, ?), ('assistant', 'session', 'text', 1, ?), ('assistant', 'session', 'tool', 2, ?)", [
      JSON.stringify({ text: "" }), JSON.stringify({ text: "done" }), JSON.stringify({ name: "pdf", state: {
        status: "completed", content: [{ type: "file", mime: "application/pdf", uri: "media:pdf" }],
      } }),
    ])
    message.run("compact", "compaction", 44, 44, JSON.stringify({ status: "completed", summary: "short recap" }))
    message.run("shell", "shell", 45, 45, JSON.stringify({ command: "pwd", output: { output: "/work" } }))
    message.run("location", "location-switched", 46, 46, JSON.stringify({ location: { directory: "/work" } }))
    // A different session cannot leak into this transcript.
    db.run("INSERT INTO session_message VALUES ('outside', 'other', 'user', 1, 1, ?)", [JSON.stringify({ text: "outside" })])

    const result = analyzeStoredSession(db, "session", undefined, snapshots)
    if (result.kind !== "ready") throw new Error("analysis was not produced")
    const category = (name: string) => result.analysis.categories.find((entry) => entry.name.startsWith(name))
    expect(result.messageCount).toBe(47)
    expect(category("USER")?.entries).toHaveLength(43)
    expect(category("USER")?.totalTokens).toBe(42 * 3 + 3)
    expect(category("MEDIA")?.totalTokens).toBe(3500)
    expect(category("REASONING")?.entries).toEqual([{ label: "Hidden reasoning #1", tokens: 50 }])
    expect(category("SYSTEM")?.totalTokens).toBe(12)
    expect(category("COMPACTION")?.totalTokens).toBe(3)
    expect(category("SYNTHETICS")?.entries).toHaveLength(2)

    expect(analyzeStoredSession(db, "session", result.revision, snapshots)).toEqual({ kind: "unchanged" })
    // Same string length and unchanged message metadata/row counts.
    db.run("UPDATE session_part SET data = ? WHERE message_id = 'assistant' AND ordinal = 1", [JSON.stringify({ text: "okay" })])
    const edited = analyzeStoredSession(db, "session", result.revision, snapshots)
    expect(edited.kind).toBe("ready")
    if (edited.kind === "ready") expect(edited.revision).not.toBe(result.revision)
  } finally { db.close() }
})
