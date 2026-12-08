import { describe, it, expect } from "bun:test"
import { join } from "node:path"

/**
 * Runs the TUI setup-wiring suite in a fresh `bun` process.
 *
 * `bun test` keeps one module registry (and one `mock.module` registry) for the
 * whole run. Other suites already virtualize `v2/family-data.ts` with partial
 * factories, and a later `mock.module` for the same path does not replace the
 * first one — so importing `tui.tsx` in-process resolves whichever partial mock
 * happened to register first and fails on a missing export.
 *
 * The runner lives outside the `*.test.ts` glob, so the main run does not
 * collect it directly; this wrapper asserts the isolated run is green and
 * surfaces its output on failure.
 */

const repoRoot = join(import.meta.dir, "..", "..", "..")
const runnerPath = join(import.meta.dir, "support", "tui-setup-runner.ts")

describe("tui setup wiring", () => {
  it(
    "passes in an isolated process (module-mock registry hygiene)",
    () => {
      const result = Bun.spawnSync({
        cmd: [process.execPath, "test", runnerPath],
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      })

      const output = `${result.stdout?.toString() ?? ""}\n${result.stderr?.toString() ?? ""}`.trim()
      expect(result.exitCode, output).toBe(0)
    },
    30_000,
  )
})
