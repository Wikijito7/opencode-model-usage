/**
 * Test-only `@model-usage/quota` double.
 *
 * The quota store imports its fetchers at module load, so they must be replaced
 * before `quota-store` is evaluated. `bun test` shares one module registry
 * across files and the first `mock.module` registration wins, so the state is
 * published on `globalThis`: every file that installs this mock shares the same
 * counters and implementations.
 *
 * Outside an intercepting test (`intercept === false`, e.g. when the real
 * `quota.test.ts` runs later in the process) every export delegates to the real
 * module, including `getGoAuth` / `withGuard` via the spread.
 */

import { mock } from "bun:test"
import { join } from "node:path"
import type { GoAuth } from "@model-usage/quota"

export interface QuotaMockState {
  intercept: boolean
  copilotImpl: () => Promise<unknown>
  goImpl: () => Promise<unknown>
  goAuth: GoAuth | null
  copilotCalls: number
  goCalls: number
}

declare global {
  // eslint-disable-next-line no-var
  var __quotaMockState: QuotaMockState | undefined
}

export const quotaState: QuotaMockState = (globalThis.__quotaMockState ??= {
  intercept: false,
  copilotImpl: async () => null,
  goImpl: async () => null,
  goAuth: null,
  copilotCalls: 0,
  goCalls: 0,
})

export function resetQuotaMockState() {
  quotaState.intercept = false
  quotaState.copilotImpl = async () => null
  quotaState.goImpl = async () => null
  quotaState.goAuth = null
  quotaState.copilotCalls = 0
  quotaState.goCalls = 0
}

let realQuota: Record<string, unknown> | null = null

function loadRealQuota(): Record<string, unknown> {
  if (realQuota === null) {
    // A distinct query URL bypasses the `@model-usage/quota` mock registration.
    const realPath = join(import.meta.dir, "..", "..", "..", "..", "model-usage", "quota.ts") + "?real"
    realQuota = require(realPath) as Record<string, unknown>
  }
  return realQuota
}

export function installQuotaMock() {
  mock.module("@model-usage/quota", () => {
    const real = loadRealQuota()
    return {
      ...real,
      fetchQuotaInfo: async (token: string) => {
        if (!quotaState.intercept) {
          return (real.fetchQuotaInfo as (t: string) => Promise<unknown>)(token)
        }
        quotaState.copilotCalls++
        return quotaState.copilotImpl()
      },
      fetchGoQuota: async (auth?: GoAuth | null) => {
        if (!quotaState.intercept) {
          return (real.fetchGoQuota as (auth?: GoAuth | null) => Promise<unknown>)(auth)
        }
        quotaState.goCalls++
        return quotaState.goImpl()
      },
      getGoAuthCached: (force?: boolean) => {
        if (quotaState.intercept) return quotaState.goAuth
        return (real.getGoAuthCached as (f?: boolean) => unknown)(force)
      },
      clearGoAuthCache: () => {
        ;(real.clearGoAuthCache as () => void)()
      },
    }
  })
}
