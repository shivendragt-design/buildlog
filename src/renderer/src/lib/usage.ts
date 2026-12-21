import { AGENTS, AGENT_NAMES } from '@shared/chat'
import { addTokens, NO_TOKENS, usedTokens, type T3Bucket, type TokenUse, type UsageRow } from '@shared/usage'

/** When each of the last `n` days began, today last. Counted on the calendar, as some days have 23 or 25 hours. */
export function lastDays(n: number, now = Date.now()): number[] {
  return Array.from({ length: n }, (_, i) => {
    const day = new Date(now)
    day.setHours(0, 0, 0, 0)
    day.setDate(day.getDate() - (n - 1 - i))
    return day.getTime()
  })
}

/** All 24 hourly bucket starts (00:00–23:00) for a single calendar day. */
export function lastHours(dayStart: number): number[] {
  return Array.from({ length: 24 }, (_, hour) => {
    const d = new Date(dayStart)
    d.setHours(hour, 0, 0, 0)
    return d.getTime()
  })
}

export interface DayUse {
  ts: number
  requests: number
  tokens: TokenUse
}

/** A request counts in the latest bucket at or before its timestamp. */
export function perBucket(rows: UsageRow[], starts: number[], end?: number): DayUse[] {
  const list = starts.map((ts): DayUse => ({ ts, requests: 0, tokens: NO_TOKENS }))
  for (const row of rows) {
    if (end !== undefined && row.ts >= end) continue
    const bucket = list.findLast((d) => d.ts <= row.ts)
    if (!bucket) continue
    bucket.requests++
    bucket.tokens = addTokens(bucket.tokens, row.tokens)
  }
  return list
}

/** A request counts on the day it was sent. */
export const perDay = (rows: UsageRow[], days: number[]): DayUse[] => perBucket(rows, days)

/** A request counts in the hour (00:00–23:00) it was sent. */
export function perHour(rows: UsageRow[], hours: number[]): DayUse[] {
  if (!hours.length) return []
  const next = new Date(hours[0]!)
  next.setDate(next.getDate() + 1)
  next.setHours(0, 0, 0, 0)
  return perBucket(rows, hours, next.getTime())
}

export function providerBuckets(rows: UsageRow[], starts: number[], provider: (id: string) => string, hourly = false) {
  const groups = new Map<string, UsageRow[]>(AGENTS.map((id) => [id, []]))
  for (const row of rows) {
    const raw = provider(row.sessionId)
    const id = raw === 'codex' ? 'chatgpt' : raw
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)!.push(row)
  }
  const bucket = hourly ? perHour : perDay
  return [...groups].filter(([, data]) => data.length > 0).map(([id, data]) => ({
    id,
    name: AGENT_NAMES[id as keyof typeof AGENT_NAMES] ?? id,
    values: bucket(data, starts).map((d) => usedTokens(d.tokens)),
  }))
}

export const providerDays = (rows: UsageRow[], days: number[], provider: (id: string) => string) =>
  providerBuckets(rows, days, provider, false)

export const providerHours = (rows: UsageRow[], hours: number[], provider: (id: string) => string) =>
  providerBuckets(rows, hours, provider, true)

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export function estimatedCost(tokens: TokenUse): string {
  if (!tokens.pricedTokens || tokens.costUsd == null) return '—'
  const amount = tokens.costUsd > 0 && tokens.costUsd < 0.01 ? '<$0.01' : usd.format(tokens.costUsd)
  return tokens.pricedTokens < usedTokens(tokens) ? amount + '*' : amount
}

/** Readable model label for compact tables, e.g. claude-opus-5-5 -> Opus 5.5, gpt-6.3-astra -> GPT-6.3-Astra. */
export function formatModelName(model: string): string {
  const clean = model.replace(/\[.*?\]$/, '').replace(/-\d{8}$/, '').trim()
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-[a-z0-9]+)?$/i.exec(clean)
  if (claude) {
    const family = `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)}`
    return claude[3] ? `${family} ${claude[2]}.${claude[3]}` : `${family} ${claude[2]}`
  }
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z-]+)$/i.exec(clean)
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2]!.split('-').map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ')}`
  if (/^gpt-/i.test(clean)) return clean.replace(/^gpt-/i, 'GPT-').replace(/-([a-z])/g, (_, c: string) => '-' + c.toUpperCase())
  return clean
}

/** The session that used the most comes first. */
export function perSession(rows: UsageRow[], updatedAt?: (id: string) => number, sort = 'recent'): { sessionId: string; requests: number; tokens: TokenUse; models: string[] }[] {
  const map = new Map<string, { sessionId: string; requests: number; tokens: TokenUse; weights: Map<string, number> }>()
  const latest = new Map<string, number>()
  for (const { sessionId, tokens, ts, models } of rows) {
    if (!updatedAt) latest.set(sessionId, Math.max(latest.get(sessionId) ?? 0, ts))
    const known = map.get(sessionId)
    const weights = known?.weights ?? new Map<string, number>()
    const used = usedTokens(tokens)
    for (const m of models ?? []) weights.set(m, (weights.get(m) ?? 0) + Math.max(1, used))
    map.set(sessionId, { sessionId, requests: (known?.requests ?? 0) + 1, tokens: known ? addTokens(known.tokens, tokens) : tokens, weights })
  }
  const activity = updatedAt ?? ((id: string) => latest.get(id)!)
  return [...map.values()].map(({ sessionId, requests, tokens, weights }) => ({
    sessionId,
    requests,
    tokens,
    models: [...weights.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m),
  })).sort((a, b) =>
    (sort === 'cost' ? (b.tokens.costUsd ?? -1) - (a.tokens.costUsd ?? -1) : 0) ||
    activity(b.sessionId) - activity(a.sessionId)
  )
}

/** A round number that fits the highest bar within two steps. */
export function axisStep(most: number): number {
  for (let size = 1_000; ; size *= 10) for (const n of [1, 2, 2.5, 5]) if (n * size * 2 >= most) return n * size
}

export function usageTotals(buckets: T3Bucket[]) {
  const tokens = buckets.reduce((sum, b) => addTokens(sum, b.tokens), NO_TOKENS)
  const input = tokens.read + tokens.reused
  const sum = (key: 'cacheWrite' | 'thinking' | 'cost' | 'savings') => buckets.reduce((n, b) => n + (b[key] ?? 0), 0)
  return {
    tokens, total: usedTokens(tokens), cacheWrite: sum('cacheWrite'), thinking: sum('thinking'),
    cacheRate: input ? tokens.reused / input : null,
    cost: buckets.some((b) => b.cost !== null) ? sum('cost') : null,
    savings: buckets.some((b) => b.savings !== null) ? sum('savings') : null,
    partial: buckets.some((b) => b.partial || b.cost === null),
  }
}
