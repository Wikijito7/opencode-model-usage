/**
 * Test-only `@model-usage/v2/sidebar-domain` double.
 *
 * Only the expensive `computeV2SidebarTotals` pass is counted; every other
 * export (and the totals maths itself) delegates to the real module. That keeps
 * the mock harmless if the first-registration-wins registry ends up serving the
 * pure domain test file, while still letting the component test observe how
 * often the throttled effect recomputes.
 */

import { mock } from "bun:test"
import { join } from "node:path"

declare global {
  // eslint-disable-next-line no-var
  var __sidebarDomainComputeCalls: number | undefined
}

export function getComputeCalls(): number {
  return globalThis.__sidebarDomainComputeCalls ?? 0
}

export function resetComputeCalls() {
  globalThis.__sidebarDomainComputeCalls = 0
}

export function installDomainMock() {
  const realPath = join(import.meta.dir, "..", "..", "..", "..", "model-usage", "v2", "sidebar-domain.ts") + "?real"
  const real = require(realPath) as typeof import("@model-usage/v2/sidebar-domain")

  mock.module("@model-usage/v2/sidebar-domain", () => ({
    ...real,
    computeV2SidebarTotals: (...args: Parameters<typeof real.computeV2SidebarTotals>) => {
      globalThis.__sidebarDomainComputeCalls = (globalThis.__sidebarDomainComputeCalls ?? 0) + 1
      return real.computeV2SidebarTotals(...args)
    },
  }))
}
