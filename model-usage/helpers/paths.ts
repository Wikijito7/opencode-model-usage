import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

const sharedDbChannels = new Set(["latest", "dev", "beta", "next", "prod"])

export function opencodeDataDir(env = process.env, home = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode")
}

export function legacyModelUsageDir(home = homedir()): string {
  return join(home, ".config", "opencode", "plugins", "model-usage")
}

export function modelUsageCacheDir(env = process.env, home = homedir()): string {
  const cache = env.XDG_CACHE_HOME
  return join(cache && isAbsolute(cache) ? cache : join(home, ".cache"), "opencode", "model-usage")
}

export function isDefaultHostDatabase(dbPath: string, home = homedir()): boolean {
  return dbPath === join(home, ".local", "share", "opencode", "opencode.db")
}

/** Preserve the normal cache location without mixing results from alternate host databases. */
export function modelUsageProfileCacheDir(env = process.env, home = homedir()): string {
  const base = modelUsageCacheDir(env, home)
  const dbPath = resolveHostDatabasePath(env, home)
  if (isDefaultHostDatabase(dbPath, home)) return base
  return join(base, "profiles", createHash("sha256").update(dbPath).digest("hex"))
}

export function resolveHostDatabasePath(env = process.env, home = homedir()): string {
  // OpenCode compiles its release channel into the CLI. An unexposed channel
  // must be supplied explicitly via OPENCODE_DB (or OPENCODE_CHANNEL here).
  const channel = env.OPENCODE_CHANNEL || "latest"
  const shared = sharedDbChannels.has(channel)
    || env.OPENCODE_DISABLE_CHANNEL_DB === "1"
    || env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  const filename = env.OPENCODE_DB ?? (shared ? "opencode.db" : `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : resolve(opencodeDataDir(env, home), filename)
}
