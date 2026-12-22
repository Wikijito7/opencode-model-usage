import { describe, expect, it } from "bun:test"
import { modelUsageProfileCacheDir, opencodeDataDir, resolveHostDatabasePath } from "@model-usage/helpers/paths"

describe("OpenCode data paths", () => {
  const home = "/example/home"

  it("defaults to the shared database under the home data directory", () => {
    expect(opencodeDataDir({}, home)).toBe(`${home}/.local/share/opencode`)
    expect(resolveHostDatabasePath({}, home)).toBe(`${home}/.local/share/opencode/opencode.db`)
  })

  it("resolves relative overrides under XDG_DATA_HOME and preserves absolute overrides", () => {
    const env = { XDG_DATA_HOME: "/custom/data", OPENCODE_CHANNEL: "local" }
    expect(resolveHostDatabasePath({ ...env, OPENCODE_DB: "profiles/test.db" }, home))
      .toBe("/custom/data/opencode/profiles/test.db")
    expect(resolveHostDatabasePath({ ...env, OPENCODE_DB: "/another/test.db" }, home)).toBe("/another/test.db")
    expect(resolveHostDatabasePath({ ...env, OPENCODE_DB: ":memory:" }, home)).toBe(":memory:")
  })

  it("uses channel-specific names only for unshared channels unless disabled", () => {
    const env = { XDG_DATA_HOME: "/custom/data", OPENCODE_CHANNEL: "local/dev" }
    expect(resolveHostDatabasePath(env, home)).toBe("/custom/data/opencode/opencode-local-dev.db")
    expect(resolveHostDatabasePath({ ...env, OPENCODE_CHANNEL: "beta" }, home)).toBe("/custom/data/opencode/opencode.db")
    expect(resolveHostDatabasePath({ ...env, OPENCODE_DISABLE_CHANNEL_DB: "1" }, home))
      .toBe("/custom/data/opencode/opencode.db")
  })

  it("keeps alternate database caches isolated from the default cache and each other", () => {
    const env = { XDG_CACHE_HOME: "/custom/cache" }
    const base = "/custom/cache/opencode/model-usage"
    expect(modelUsageProfileCacheDir(env, home)).toBe(base)
    const first = modelUsageProfileCacheDir({ ...env, OPENCODE_DB: "first.db" }, home)
    expect(first).toStartWith(`${base}/profiles/`)
    expect(first).not.toBe(modelUsageProfileCacheDir({ ...env, OPENCODE_DB: "second.db" }, home))
  })
})
