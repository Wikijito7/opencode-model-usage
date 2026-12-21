import { expect, it, spyOn } from "bun:test"
import { createUsageLedgerClient } from "@model-usage/v2/usage-ledger-client"
import type { LedgerFamilySnapshot, LedgerWorkerCommand, LedgerWorkerEvent } from "@model-usage/v2/usage-ledger-worker"

class WorkerFixture {
  commands: LedgerWorkerCommand[] = []
  terminations = 0
  private receive?: (message: LedgerWorkerEvent) => void

  on(...args: ["error", (error: Error) => void] | ["exit", (code: number) => void] | ["message", (event: LedgerWorkerEvent) => void]) {
    if (args[0] === "message") this.receive = args[1]
  }
  reply(event: LedgerWorkerEvent) { this.receive?.(event) }
  postMessage(command: LedgerWorkerCommand) { this.commands.push(command) }
  async terminate() { return ++this.terminations }
  unref() {}
}

async function withClient(run: (
  client: ReturnType<typeof createUsageLedgerClient>, worker: WorkerFixture,
  timers: Map<ReturnType<typeof setTimeout>, { delay: number | undefined; run: () => void }>,
) => Promise<void>) {
  const timers = new Map<ReturnType<typeof setTimeout>, { delay: number | undefined; run: () => void }>()
  let nextTimer = 0
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number) => {
    const handle = ++nextTimer as unknown as ReturnType<typeof setTimeout>
    timers.set(handle, { delay, run: () => { timers.delete(handle); fn() } })
    return handle
  }) as typeof setTimeout)
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation((handle: Parameters<typeof clearTimeout>[0]) => {
    if (handle !== undefined) timers.delete(handle as ReturnType<typeof setTimeout>)
  })
  const worker = new WorkerFixture()
  const client = createUsageLedgerClient([], () => worker)
  try { await run(client, worker, timers) }
  finally {
    client.dispose()
    clear.mockRestore()
    set.mockRestore()
  }
}

it("times out only the unanswered request and ignores its late reply", () => withClient(async (client, worker, timers) => {
  const stuck = client.family("stuck")
  const first = worker.commands.at(-1)
  const timeout = [...timers.values()][0]
  expect(timeout.delay).toBe(15_000)
  timeout.run()
  expect(await stuck).toBeNull()
  expect(client.unavailable()).toBe(false)

  const next = client.family("next")
  const second = worker.commands.at(-1)
  if (first?.type !== "family" || second?.type !== "family") throw new Error("Expected family requests")
  worker.reply({ type: "family", id: first.id, snapshot: null })
  expect(timers.size).toBe(1)
  const snapshot: LedgerFamilySnapshot = { attribution: null, totals: {
    sessionID: "next", sessionCount: 1, cost: 0, tokensInput: 0, tokensOutput: 0,
    tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0,
  } }
  worker.reply({ type: "family", id: second.id, snapshot })
  expect(await next).toEqual(snapshot)
  expect(timers.size).toBe(0)
}))

it("settles outstanding requests and drops queued refreshes on teardown", () => withClient(async (client, worker, timers) => {
  const pending = client.family("root")
  client.refresh("root")
  expect(timers.size).toBe(2)
  const notifications: unknown[] = []
  client.subscribe((ids) => notifications.push(ids))

  client.dispose()
  client.dispose()
  worker.reply({ type: "changed", sessionIDs: ["root"] })
  expect(await pending).toBeNull()
  expect(await client.family("root")).toBeNull()
  expect(timers.size).toBe(0)
  expect(worker.commands.map((command) => command.type)).toEqual(["open", "family"])
  expect(worker.terminations).toBe(1)
  expect(notifications).toEqual([])
}))
