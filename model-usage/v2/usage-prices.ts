export interface TokenCounts {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface UsagePrice {
  readonly input: number
  readonly output: number
  readonly cache?: { readonly read?: number; readonly write?: number }
  readonly tier?: { readonly type: string; readonly size: number }
}

export type UsagePriceLookup = (providerID: string, modelID: string) => readonly UsagePrice[] | undefined
export type CostBuckets = TokenCounts & { unallocated: number }

type RecordLike = Record<string, unknown>
const object = (value: unknown): RecordLike | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordLike : undefined
const records = (value: unknown): RecordLike[] => Array.isArray(value)
  ? value.map(object).filter((entry): entry is RecordLike => entry !== undefined)
  : []

function parseCatalogCost(raw: unknown): UsagePrice[] {
  const cost = object(raw)
  if (!cost) return []
  const price = (value: RecordLike): UsagePrice => ({
    input: nonnegative(value.input), output: nonnegative(value.output),
    cache: { read: nonnegative(value.cache_read), write: nonnegative(value.cache_write) },
  })
  const text = object(cost.text)
  if (!text) {
    return [price(cost), ...records(cost.tiers).flatMap((entry) => {
      const tier = object(entry.tier)
      if (tier?.type !== "context" || typeof tier.size !== "number" || !Number.isFinite(tier.size)) return []
      return [{ ...price({ ...cost, ...entry }), tier: { type: "context", size: tier.size } }]
    })]
  }

  const input = object(text.input)
  const output = object(text.output)
  if (!input || !output || [input, output].some((entry) => entry.unit !== undefined && entry.unit !== "token")) return []
  function cacheWrite(cache: RecordLike | undefined): unknown {
    const raw = cache?.write ?? object(cache?.explicit)?.write
    return object(raw) ? Object.values(object(raw)!)[0] : raw
  }
  const cache = object(input.cache)
  const base = price({ input: input.price, output: output.price, cache_read: cache?.read, cache_write: cacheWrite(cache) })
  const tiers = new Map<number, UsagePrice>()
  for (const [component, entry] of [["input", input], ["output", output]] as const) {
    for (const override of records(entry.overrides)) {
      const when = object(override.when)
      const context = object(when?.context)
      const size = context?.gt ?? context?.gte
      if (!when || Object.keys(when).length !== 1 || typeof size !== "number" || !Number.isFinite(size)) continue
      const prior = tiers.get(size) ?? base
      const cacheOverride = object(override.cache)
      tiers.set(size, {
        ...prior, tier: { type: "context", size },
        [component]: override.price === undefined ? prior[component] : nonnegative(override.price),
        cache: component === "output" ? prior.cache : {
          read: cacheOverride?.read === undefined ? prior.cache?.read : nonnegative(cacheOverride.read),
          write: cacheWrite(cacheOverride) === undefined ? prior.cache?.write : nonnegative(cacheWrite(cacheOverride)),
        },
      })
    }
  }
  return [base, ...tiers.values()]
}

/** Base catalog only. Effective per-location UI pricing must take precedence. */
export function readCatalogPrices(db: Database): UsagePriceLookup {
  const providers: RecordLike[] = []
  try {
    const values = db.query<{ value: string }, []>(`SELECT value FROM kv
      WHERE key IN ('models-dev:catalog', 'models-dev:v2:catalog') ORDER BY key DESC`).all()
    for (const { value } of values) {
      try {
        const body = JSON.parse(value)?.body
        const catalog = object(typeof body === "string" ? JSON.parse(body) : body)
        if (catalog) providers.push(catalog)
      } catch { /* Missing or malformed cache is not a usage error. */ }
    }
  } catch { /* The host may not have a persisted catalog. */ }

  const memo = new Map<string, readonly UsagePrice[]>()
  return (providerID, modelID) => {
    const key = JSON.stringify([providerID, modelID])
    let prices = memo.get(key)
    if (!prices) {
      prices = []
      for (const catalog of providers) {
        const provider = object(catalog[providerID])
        const model = object(object(provider?.models)?.[modelID])
        prices = parseCatalogCost(model?.cost)
        if (prices.length) break
      }
      memo.set(key, prices)
    }
    return prices.length ? prices : undefined
  }
}

export function nonnegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** Host tiers use a strict context threshold and treat reasoning as output. */
export function splitMessageCost(tokens: TokenCounts, reportedCost: number, prices?: readonly UsagePrice[]): CostBuckets {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite
  const tier = prices?.reduce<UsagePrice | undefined>((best, price) => {
    if (price.tier?.type !== "context" || !Number.isFinite(price.tier.size) || prompt <= price.tier.size) return best
    return !best?.tier || price.tier.size > best.tier.size ? price : best
  }, undefined)
  const price = tier ?? prices?.find((item) => item.tier === undefined)
  const keys = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const
  const rates = [price?.input, price?.output, price?.output, price?.cache?.read, price?.cache?.write]
  let weights = keys.map((key, index) => nonnegative(tokens[key]) * nonnegative(rates[index]))
  let total = weights.reduce((sum, weight) => sum + weight, 0)
  if (!Number.isFinite(total) || total === 0) {
    weights = keys.map((key) => nonnegative(tokens[key]))
    total = weights.reduce((sum, weight) => sum + weight, 0)
  }

  const cost = Number.isFinite(reportedCost) ? reportedCost : 0
  const buckets: CostBuckets = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, unallocated: cost }
  if (total > 0 && Number.isFinite(total)) {
    for (const [index, key] of keys.entries()) buckets[key] = cost * (weights[index] / total)
    buckets.unallocated = 0
  }
  return buckets
}
import type { Database } from "bun:sqlite"
