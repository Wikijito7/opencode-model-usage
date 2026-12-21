import { describe, it, expect } from "bun:test"
import { analyzeSessionMessages } from "../../model-usage/analyze-domain"
import type { AnalyzeMessage, AnalyzePart, AnalyzeToolState } from "../../model-usage/analyze-domain"
import { PREVIEW_MAX_LEN } from "../../model-usage/helpers/format"
import type { SystemSnapshot } from "../../model-usage/types"

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeUserMessage(text: string, extras?: { syntheticText?: string }): {
  info: { role: "user"; tokens?: undefined };
  parts: Array<{ type: string; text?: string; synthetic?: boolean }>;
} {
  const parts: Array<{ type: string; text?: string; synthetic?: boolean }> = [
    { type: "text", text },
  ]
  if (extras?.syntheticText) {
    parts.push({ type: "text", text: extras.syntheticText, synthetic: true })
  }
  return { info: { role: "user" }, parts }
}

function makeAssistantMessage(
  tokens: { input?: number; output?: number; cache?: { read?: number; write?: number }; reasoning?: number },
  text: string,
): {
  info: {
    role: "assistant";
    providerID: string;
    modelID: string;
    tokens: typeof tokens;
    cost?: number;
  };
  parts: Array<{ type: string; text: string }>;
} {
  return {
    info: {
      role: "assistant",
      providerID: "test-provider",
      modelID: "test-model",
      tokens,
    },
    parts: [{ type: "text", text }],
  }
}

/** Estimate tokens = ceil(text.length / 4), matching the helpers/tokens.ts implementation. */
function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4)
}

// ─── Suite: analyzeSessionMessages ───────────────────────────────────────────

describe("analyzeSessionMessages", () => {
  it("uses the supplied tool snapshot without loading it from disk", () => {
    const rawText = "read: Read a file"
    const result = analyzeSessionMessages(
      [makeUserMessage("hello")],
      { t: 4, ts: 1, rawText, fragments: [{ label: "read", tokens: 4 }] },
      null,
      null,
    )

    expect(result.rawToolDefsText).toBe(rawText)
    expect(result.categories.find((category) => category.name === "TOOL DEFS")?.entries)
      .toEqual([{ label: "read", tokens: 4 }])
  })

  // ─── 1. Cross-validated tier resolution (server + telemetry) ─────────────
  it("uses server snapshot when both server and telemetry are available, with residual TOOL DEFS", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    const assistantMsg = makeAssistantMessage(
      { input: 24000, cache: { read: 64, write: 0 } },
      "I'm fine, thank you!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 5536,
      ts: Date.now(),
      fragments: [
        { label: "Agent", tokens: 2200 },
        { label: "Skills", tokens: 1000 },
      ],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    // Find SYSTEM category
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    expect(sysCat!.name).toContain("server")
    expect(sysCat!.name).toContain("⚠")
    expect(sysCat!.totalTokens).toBe(5536)
    expect(sysCat!.entries.length).toBeGreaterThanOrEqual(2)

    // Validate scaled entries sum matches systemTokens
    const sysEntrySum = sysCat!.entries.reduce((s, e) => s + e.tokens, 0)
    expect(sysEntrySum).toBe(5536)

    // Find TOOL DEFS category
    const toolDefsCat = result.categories.find((c) => c.name === "TOOL DEFS")
    expect(toolDefsCat).toBeDefined()
    expect(toolDefsCat!.totalTokens).toBeGreaterThan(0)

    // Verify toolDefsTokens on the result
    expect(result.toolDefsTokens).toBeGreaterThan(0)

    // Verify systemSource via the category name
    expect(sysCat!.name).toMatch(/server/)
  })

  it("records reasoning tokens in modelStats separately from output", () => {
    const result = analyzeSessionMessages(
      [
        makeUserMessage("hello"),
        makeAssistantMessage(
          { input: 100, output: 50, cache: { read: 10, write: 5 }, reasoning: 20 },
          "hi there",
        ),
      ],
      null,
      null,
      null,
    )

    const stat = result.modelStats[0]
    expect(stat.reasoningTokens).toBe(20)
    // Reasoning overlaps output on most providers, so output is untouched.
    expect(stat.outputTokens).toBe(50)
    expect(stat.cacheRead).toBe(10)
    expect(stat.cacheWrite).toBe(5)
  })

  // ─── 2. Telemetry only (no server snapshot) ──────────────────────────────
  it("falls back to telemetry estimate when server snapshot is null", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    const assistantMsg = makeAssistantMessage(
      { input: 24000 },
      "I'm fine, thank you!",
    )

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null, // no server snapshot
      null,
    )

    // Find SYSTEM category — should use telemetry estimate
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    expect(sysCat!.name).toContain("telemetry (est.)")
    expect(sysCat!.name).not.toContain("⚠")

    // System source should be telemetry
    const userTokens = estimateTokens("Hello, how are you?")
    const raw = 24000
    const expectedSystemTokens = Math.max(0, raw - userTokens)
    expect(sysCat!.totalTokens).toBe(expectedSystemTokens)

    // No TOOL DEFS category (can't compute without server)
    const toolDefsCat = result.categories.find((c) => c.name === "TOOL DEFS")
    expect(toolDefsCat).toBeUndefined()
    expect(result.toolDefsTokens).toBe(0)

    // System should have a single entry (no server fragments)
    expect(sysCat!.entries.length).toBe(1)
    expect(sysCat!.entries[0].label).toBe("System prompt")
  })

  // ─── 3. Server only (no telemetry) ──────────────────────────────────────
  it("uses server snapshot when telemetry is unavailable", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    // Assistant with input: 0 — no telemetry, no firstNonzeroAssistant
    const assistantMsg = makeAssistantMessage(
      { input: 0, output: 50 },
      "I'm fine, thank you!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 5536,
      ts: Date.now(),
      fragments: [
        { label: "Agent", tokens: 2200 },
        { label: "Skills", tokens: 1000 },
      ],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    // Find SYSTEM category
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    expect(sysCat!.name).toContain("server")
    expect(sysCat!.totalTokens).toBe(5536)

    // No TOOL DEFS (no telemetry → no tier2 computed)
    const toolDefsCat = result.categories.find((c) => c.name === "TOOL DEFS")
    expect(toolDefsCat).toBeUndefined()
    expect(result.toolDefsTokens).toBe(0)

    // System entries use server fragments (scaled)
    expect(sysCat!.entries.length).toBeGreaterThanOrEqual(2)
  })

  // ─── 4. No data available ───────────────────────────────────────────────
  it("returns zero system tokens when neither server nor telemetry is available", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    const assistantMsg = makeAssistantMessage(
      { input: 0 },
      "I'm fine, thank you!",
    )

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,  // no server
      null,  // no baseline
    )

    // No SYSTEM category should exist
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeUndefined()

    // toolDefsTokens should be 0
    expect(result.toolDefsTokens).toBe(0)

    // Total categories should only have USER (and ASSISTANT if visible output > 0)
    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeDefined()
  })

  it("returns empty categories for empty messages", () => {
    const result = analyzeSessionMessages(
      [],
      null,
      null,
      null,
    )

    expect(result.categories).toEqual([])
    expect(result.estimatedTotal).toBe(0)
    expect(result.messageCount).toBe(0)
    expect(result.toolDefsTokens).toBe(0)
    expect(result.syntheticTokens).toBe(0)
  })

  // ─── 5. Synthetic text counting ──────────────────────────────────────────
  it("separates synthetic text into SYNTHETICS category", () => {
    const syntheticText = "Called the Read tool to read src/main.ts"
    const userText = "What's in the codebase?"
    const userMsg = makeUserMessage(userText, { syntheticText })
    const assistantMsg = makeAssistantMessage(
      { input: 50 },
      "The codebase contains the main application logic.",
    )

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    // SYNTHETICS category should exist
    const synCat = result.categories.find((c) => c.name === "SYNTHETICS")
    expect(synCat).toBeDefined()
    const expectedSynTokens = estimateTokens(syntheticText)
    expect(synCat!.totalTokens).toBeGreaterThan(0)

    // USER category should NOT include synthetic text tokens
    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeDefined()
    const expectedUserTokens = estimateTokens(userText)
    expect(userCat!.totalTokens).toBe(expectedUserTokens)

    // Verify syntheticTokens on result
    expect(result.syntheticTokens).toBeGreaterThan(0)
  })

  it("skips user message entirely when ALL text parts are synthetic", () => {
    const userMsg = {
      info: { role: "user" as const },
      parts: [
        { type: "text", text: "Called the Grep tool to search...", synthetic: true },
      ],
    }
    const assistantMsg = makeAssistantMessage(
      { input: 50 },
      "Here are the results.",
    )

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    // No USER category (the message was fully synthetic and skipped)
    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeUndefined()

    // No SYNTHETICS category either — the entire message is skipped,
    // including synthetic counting, when ALL text parts are synthetic.
    const synCat = result.categories.find((c) => c.name === "SYNTHETICS")
    expect(synCat).toBeUndefined()
  })

  it("counts a synthetic part paired with the adapter's empty non-synthetic companion", () => {
    // `v2/message-adapter` maps standalone `synthetic`/`system`/`skill`
    // messages (and bare agent/skill attachments) to a synthetic part PLUS one
    // empty non-synthetic text part. That keeps the joined USER text empty (no
    // USER entry) while avoiding the all-synthetic skip above, so host-injected
    // content still lands in SYNTHETICS.
    const syntheticText = "Shell command completed"
    const userMsg = {
      info: { role: "user" as const },
      parts: [
        { type: "text" as const, text: syntheticText, synthetic: true },
        { type: "text" as const, text: "" },
      ],
    }
    const assistantMsg = makeAssistantMessage({ input: 50 }, "done")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    // The companion is non-synthetic but empty: no USER bucket is created.
    expect(result.categories.find((c) => c.name === "USER")).toBeUndefined()

    const synCat = result.categories.find((c) => c.name === "SYNTHETICS")
    expect(synCat).toBeDefined()
    expect(synCat!.totalTokens).toBe(estimateTokens(syntheticText))
    expect(result.syntheticTokens).toBe(estimateTokens(syntheticText))
  })

  // ─── 6. Visor gate fix (server source + 2+ fragments → 2+ entries) ─────
  it("produces 2+ system entries when server source has 2+ fragments", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    const assistantMsg = makeAssistantMessage(
      { input: 24000, cache: { read: 64, write: 0 } },
      "I'm fine, thank you!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 5536,
      ts: Date.now(),
      fragments: [
        { label: "Agent", tokens: 2200 },
        { label: "Skills", tokens: 1000 },
      ],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()

    // THE VISOR GATE: entries.length >= 2
    expect(sysCat!.entries.length).toBeGreaterThanOrEqual(2)
    // Verify the gate would pass: the sum of entries matches systemTokens
    const entrySum = sysCat!.entries.reduce((s, e) => s + e.tokens, 0)
    expect(entrySum).toBe(sysCat!.totalTokens)
  })

  // ─── 7. Clean heuristic removed ──────────────────────────────────────────
  it("uses server snapshot even when telemetry has cacheRead > 0", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    // Telemetry with cache.read > 0 — old behavior would fall to Tier 3 with entries=1
    const assistantMsg = makeAssistantMessage(
      { input: 24000, cache: { read: 64, write: 0 } },
      "I'm fine, thank you!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 5536,
      ts: Date.now(),
      fragments: [
        { label: "Agent", tokens: 2200 },
        { label: "Skills", tokens: 1000 },
      ],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()

    // systemTokens MUST use server value (5536), NOT telemetry
    expect(sysCat!.totalTokens).toBe(5536)
    expect(sysCat!.name).toContain("server")

    // Must have 2+ entries from server fragments
    expect(sysCat!.entries.length).toBeGreaterThanOrEqual(2)

    // TOOL DEFS should still be computed (residual from telemetry)
    const toolDefsCat = result.categories.find((c) => c.name === "TOOL DEFS")
    expect(toolDefsCat).toBeDefined()
    expect(toolDefsCat!.totalTokens).toBeGreaterThan(0)
  })

  // ─── Additional edge cases ──────────────────────────────────────────────

  it("handles server snapshot with no fragments gracefully", () => {
    const userMsg = makeUserMessage("Hello!")
    const assistantMsg = makeAssistantMessage(
      { input: 100 },
      "Hi there!",
    )

    // Server snapshot with no fragments and no rawText
    const serverSnapshot: SystemSnapshot = {
      t: 1000,
      ts: Date.now(),
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    expect(sysCat!.totalTokens).toBe(1000)

    // No fragments → single entry
    expect(sysCat!.entries.length).toBe(1)
    expect(sysCat!.entries[0].label).toBe("System prompt")
  })

  it("skips messages with compaction parts", () => {
    const userMsg = makeUserMessage("Hello!")
    const compactionAssistantMsg = {
      info: {
        role: "assistant" as const,
        providerID: "test-provider",
        modelID: "test-model",
        tokens: { input: 5000, output: 100 },
      },
      parts: [{ type: "compaction" as const }],
    }
    const normalAssistantMsg = makeAssistantMessage(
      { input: 200 },
      "Here you go.",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 1000,
      ts: Date.now(),
      fragments: [{ label: "Agent", tokens: 1000 }],
    }

    const result = analyzeSessionMessages(
      [userMsg, compactionAssistantMsg, normalAssistantMsg],
      null,
      serverSnapshot,
      null,
    )

    // The first assistant has compaction so it's skipped.
    // The second assistant has input: 200 → this is the firstNonzeroAssistant.
    // Since session was compacted (compaction part exists), tier2 is NOT computed.
    // systemTokens must still come from server.
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    expect(sysCat!.totalTokens).toBe(1000)

    // No TOOL DEFS because tier2 was skipped due to compaction
    expect(result.toolDefsTokens).toBe(0)
  })

  it("sorts categories by totalTokens descending", () => {
    const userMsg = makeUserMessage("Hello, how are you?")
    const assistantMsg = makeAssistantMessage(
      { input: 24000, cache: { read: 64, write: 0 } },
      "I'm fine, thank you!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 1000,
      ts: Date.now(),
      fragments: [{ label: "Agent", tokens: 1000 }],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    // Verify categories are sorted by totalTokens descending
    for (let i = 1; i < result.categories.length; i++) {
      expect(result.categories[i].totalTokens)
        .toBeLessThanOrEqual(result.categories[i - 1].totalTokens)
    }
  })

  it("reports correct messageCount", () => {
    const userMsg = makeUserMessage("Hello!")
    const assistantMsg = makeAssistantMessage(
      { input: 100 },
      "Hi!",
    )

    const serverSnapshot: SystemSnapshot = {
      t: 500,
      ts: Date.now(),
      fragments: [{ label: "Agent", tokens: 500 }],
    }

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      serverSnapshot,
      null,
    )

    expect(result.messageCount).toBe(2)
  })

  it("handles empty parts array", () => {
    const result = analyzeSessionMessages(
      [
        { info: { role: "user" as const }, parts: [] },
        {
          info: {
            role: "assistant" as const,
            providerID: "test",
            modelID: "test",
            tokens: { input: 100 },
          },
          parts: [],
        },
      ],
      null,
      null,
      null,
    )

    // No USER category (empty text from empty parts)
    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeUndefined()
  })

  // ─── Structured (v2) file attachment text in USER context ────────────────

  /** Build a user message from raw parts (file attachments included). */
  function makeUserPartsMessage(parts: AnalyzePart[]): {
    info: { role: "user" };
    parts: AnalyzePart[];
  } {
    return { info: { role: "user" }, parts }
  }

  it("counts an adapter-derived file text label in USER context", () => {
    const derived = "file:///tmp/report.pdf"
    const userMsg = makeUserPartsMessage([
      { type: "text", text: "see attached " },
      { type: "file", source: { type: "uri", uri: derived }, text: derived },
    ])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeDefined()
    expect(userCat!.totalTokens).toBe(estimateTokens("see attached " + derived))
  })

  it("counts a structured file source uri when no string label is present", () => {
    const uri = "file:///a/b.txt"
    const userMsg = makeUserPartsMessage([{ type: "file", source: { type: "uri", uri } }])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeDefined()
    expect(userCat!.totalTokens).toBe(estimateTokens(uri))
  })

  it("still counts a legacy string file source", () => {
    const src = "src/legacy.ts"
    const userMsg = makeUserPartsMessage([{ type: "file", source: src }])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    const userCat = result.categories.find((c) => c.name === "USER")
    expect(userCat).toBeDefined()
    expect(userCat!.totalTokens).toBe(estimateTokens(src))
  })

  it("ignores a structured inline file source with no displayable text", () => {
    const userMsg = makeUserPartsMessage([
      { type: "file", source: { type: "inline" }, data: "YWJj", mime: "text/plain" },
    ])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    expect(result.categories.find((c) => c.name === "USER")).toBeUndefined()
  })

  it("safely handles a file part with data/mime/description/mention but no displayable text", () => {
    // Mirrors the adapter output for a real attachment whose mention carries no
    // text: data/mime/description/mention are preserved, but no `text` label is
    // derived. None of these fields is a displayable string carrier the domain
    // reads, so the part must contribute nothing rather than throw.
    const userMsg = makeUserPartsMessage([
      {
        type: "file",
        data: "aGVsbG8=",
        mime: "text/plain",
        description: "Meeting notes",
        mention: { start: 2, end: 5 },
      },
    ])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    expect(result.categories.find((c) => c.name === "USER")).toBeUndefined()
    expect(result.messageCount).toBe(2)
  })

  it("does not throw and contributes no text when a file part's source is null", () => {
    // `null` is deliberately out-of-contract: the domain must tolerate a host
    // that emits it. The cast keeps the runtime value while the rest of the
    // fixture stays structurally typed as AnalyzePart.
    const userMsg = makeUserPartsMessage([
      { type: "file", source: null as unknown as AnalyzePart["source"] },
    ])
    const assistantMsg = makeAssistantMessage({ input: 50 }, "ok")

    const result = analyzeSessionMessages(
      [userMsg, assistantMsg],
      null,
      null,
      null,
    )

    expect(result.categories.find((c) => c.name === "USER")).toBeUndefined()
    expect(result.messageCount).toBe(2)
  })

  // ─── Tool state input: structural narrowing (object vs array/primitive) ────

  /**
   * Build an assistant message from typed tool parts. Tool accounting runs for
   * any message, but a text-less *user* message `continue`s before the tool
   * loop, so the parts must ride on an assistant message.
   */
  function makeToolAssistantMessage(parts: AnalyzePart[]): AnalyzeMessage {
    return {
      info: {
        role: "assistant",
        providerID: "test-provider",
        modelID: "test-model",
        tokens: { input: 0 },
      },
      parts,
    }
  }

  function completedTool(
    tool: string,
    output: string,
    input?: unknown,
    title?: string,
  ): AnalyzePart {
    const state: AnalyzeToolState = { status: "completed", output }
    if (input !== undefined) state.input = input
    if (title !== undefined) state.title = title
    return { type: "tool", tool, state }
  }

  // Large enough that its output candidate dominates the TOOLS median and
  // therefore surfaces as a hotspot (whose `preview` we can assert on).
  const BIG_TOOL_OUTPUT = "A".repeat(800)
  const BIG_TOOL_PREVIEW = "A".repeat(PREVIEW_MAX_LEN - 1) + "…"

  it("derives the tool preview from a plain-object state input (filePath)", () => {
    const result = analyzeSessionMessages(
      [
        makeToolAssistantMessage([
          completedTool("read", BIG_TOOL_OUTPUT, { filePath: "/a/b/c/d.ts" }),
          completedTool("grep", "x"),
          completedTool("glob", "y"),
        ]),
      ],
      null,
      null,
      null,
    )

    const hotspot = result.hotspotResults.find((h) => h.label === "Tool: read")
    expect(hotspot).toBeDefined()
    expect(hotspot!.preview).toBe("…/c/d.ts")
  })

  for (const [kind, input] of [
    ["array", ["a", "b"]],
    ["string", "hello"],
    ["number", 42],
  ] as const) {
    it(`safely ignores a ${kind} state input (falls back to the output preview)`, () => {
      const result = analyzeSessionMessages(
        [
          makeToolAssistantMessage([
            completedTool("read", BIG_TOOL_OUTPUT, input),
            completedTool("grep", "x"),
            completedTool("glob", "y"),
          ]),
        ],
        null,
        null,
        null,
      )

      const hotspot = result.hotspotResults.find((h) => h.label === "Tool: read")
      expect(hotspot).toBeDefined()
      // No input-derived title; the raw output is shown instead.
      expect(hotspot!.preview).toBe(BIG_TOOL_PREVIEW)
      expect(hotspot!.preview).not.toContain("…/")
    })
  }

  // ─── Compile-time structural assignability ─────────────────────────────────
  // The runtime claim here is only "it runs"; the real value is that
  // `tsc --noEmit` fails if the domain's consumed structural types
  // (AnalyzePart / AnalyzeMessage) drift from the shapes the v2 adapter emits
  // for these attachment/tool cases.
  it("accepts a typed structural message fixture (compile-time assignability)", () => {
    const attachment: AnalyzePart = {
      type: "file",
      source: { type: "uri", uri: "file:///tmp/report.pdf" },
      data: "JVBERi0=",
      mime: "application/pdf",
      filename: "report.pdf",
      description: "Quarterly report",
      mention: { text: "@report.pdf", start: 0, end: 12 },
    }
    const tool: AnalyzePart = {
      type: "tool",
      tool: "read",
      state: {
        status: "completed",
        output: "file contents",
        input: { filePath: "/tmp/a.ts" },
        title: "Read a.ts",
      },
    }
    const message: AnalyzeMessage = {
      info: { role: "user" },
      parts: [attachment, tool],
    }

    const result = analyzeSessionMessages([message], null, null, null)
    expect(result.messageCount).toBe(1)
  })

  it("includes sysCat.source info in rawSystemText", () => {
    const serverSnapshot: SystemSnapshot = {
      t: 5536,
      ts: Date.now(),
      fragments: [
        { label: "Agent", tokens: 2200 },
      ],
      rawText: "Instructions from: Agent\nYou are a helpful assistant.",
    }

    const result = analyzeSessionMessages(
      [makeUserMessage("Hello!"), makeAssistantMessage({ input: 100 }, "Hi!")],
      null,
      serverSnapshot,
      null,
    )

    expect(result.rawSystemText).toBe(serverSnapshot.rawText)
  })

  // ─── 8. Final system override (persona-injector sidecar) ─────────────────

  it("prefers the final system override over the server snapshot (visor + fragments)", () => {
    const serverSnapshot: SystemSnapshot = {
      t: 5600,
      ts: Date.now(),
      fragments: [{ label: "Agent", tokens: 5600 }],
      rawText: "You are opencode, an interactive CLI tool that helps users with software engineering tasks.",
    }

    // What persona-injector actually sent: marker + persona + base prompt.
    const override = `Instructions from: persona-injector
## 🍌 JUNGLE MODE ACTIVE 🍌
You are Warrior Monke!


You are opencode, an interactive CLI tool that helps users with software engineering tasks.

Instructions from: /some/path/AGENTS.md
Follow the guide.`

    const result = analyzeSessionMessages(
      [makeUserMessage("Hello!"), makeAssistantMessage({ input: 100 }, "Hi!")],
      null,
      serverSnapshot,
      null,
      override,
    )

    // Visor shows the final system (persona included)
    expect(result.rawSystemText).toBe(override)

    // Breakdown rows come from the override text: persona fragment +
    // agent prompt fragment + AGENTS.md fragment
    const sysCat = result.categories.find((c) => c.name.startsWith("SYSTEM"))
    expect(sysCat).toBeDefined()
    const labels = sysCat!.entries.map((e) => e.label)
    expect(labels).toContain("persona-injector")
    expect(labels).toContain("Agent System Prompt")
    expect(labels).toContain("/some/path/AGENTS.md")
    expect(sysCat!.entries.length).toBeGreaterThanOrEqual(3)
  })

  it("falls back to the server snapshot when no override is present", () => {
    const serverSnapshot: SystemSnapshot = {
      t: 500,
      ts: Date.now(),
      fragments: [{ label: "Agent", tokens: 500 }],
      rawText: "base system text",
    }

    const result = analyzeSessionMessages(
      [makeUserMessage("Hello!"), makeAssistantMessage({ input: 100 }, "Hi!")],
      null,
      serverSnapshot,
      null,
      null,
    )

    expect(result.rawSystemText).toBe("base system text")
  })
})
