import type { AgentId } from './chat'

/** Provider token counts for one reply or aggregate. */
export interface TokenUse {
  /** Import-time pricing coverage, retained in usage rows. */
  costUsd?: number
  pricedTokens?: number
  /** Uncached input plus cache creation. */
  read: number
  /** Output, including reported reasoning. */
  written: number
  /** Cached input, counted once in total throughput. */
  reused: number
}

export const NO_TOKENS: TokenUse = { read: 0, written: 0, reused: 0 }
export function addTokens(a: TokenUse, b: TokenUse): TokenUse {
  const sum = { read: a.read + b.read, written: a.written + b.written, reused: a.reused + b.reused }
  const pricedTokens = (a.pricedTokens ?? 0) + (b.pricedTokens ?? 0)
  return pricedTokens ? { ...sum, pricedTokens, costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) } : sum
}
export const sumTokens = (list: (TokenUse | null)[]): TokenUse => list.reduce<TokenUse>((sum, one) => (one ? addTokens(sum, one) : sum), NO_TOKENS)
/** What counts as used. */
export const usedTokens = (t: TokenUse): number => t.read + t.reused + t.written

const whole = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0)

export function readTokens(usage: unknown): TokenUse | null {
  if (!usage || typeof usage !== 'object') return null
  const u = usage as Record<string, unknown>
  return { read: whole(u.input_tokens) + whole(u.cache_creation_input_tokens), written: whole(u.output_tokens), reused: whole(u.cache_read_input_tokens) }
}

/** How much of its context window a session fills. */
export interface ContextUse {
  used: number
  size: number
  /** Claude Code summarises older messages when this many are used. Only known from a chat. */
  compactAt: number | null
  /** What fills it, largest first. Only known from a chat. */
  parts: { name: string; tokens: number }[]
  at: number
}

/** Claude Code says how large a window is once you chat. Until then, go by the model. */
export const windowFor = (model: string, known: Record<string, number> = {}): number => known[model] ?? (/^claude-(?:fable|opus|sonnet|haiku)-5\b/.test(model) ? 1_000_000 : 200_000)

/** One request's tokens, for the Usage page. */
export interface UsageRow {
  sessionId: string
  ts: number
  tokens: TokenUse
  models?: string[]
}

export interface PlanLimit {
  id: string
  name: string
  /** From 0 to 1. */
  used: number
  resets: number | null
}

export interface PlanLimits {
  at: number
  limits: PlanLimit[]
}

/** The last known limits of each agent. */
export type ProviderLimits = Partial<Record<AgentId, PlanLimits>>

const LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit', seven_day_opus: 'Weekly Opus limit', seven_day_sonnet: 'Weekly Sonnet limit' }

export const limitIn = (id: string, used: number, resets: number | null): PlanLimit => ({ id, name: LIMIT_NAMES[id]!, used: Math.min(1, Math.max(0, used)), resets })

/** A reply can mention only one window. The others still hold. */
export const mergeLimits = (old: PlanLimits | null | undefined, next: PlanLimits): PlanLimits =>
  ({ at: next.at, limits: [...next.limits, ...(old?.limits.filter((o) => !next.limits.some((n) => n.id === o.id)) ?? [])] })

/** Reads the plan limits Claude Code passes on with a reply. Limits Buildlog has no name for are left out. */
export function readLimits(info: unknown, at: number): PlanLimits | null {
  if (!info || typeof info !== 'object') return null
  const { unifiedWindows, rateLimitType, utilization, resetsAt } = info as Record<string, any>
  const windows: Record<string, any> = unifiedWindows && typeof unifiedWindows === 'object' ? unifiedWindows : typeof rateLimitType === 'string' ? { [rateLimitType]: { utilization, resetsAt } } : {}
  const limits = Object.keys(LIMIT_NAMES).flatMap((id): PlanLimit[] => {
    const one = windows[id]
    if (typeof one?.utilization !== 'number' || !Number.isFinite(one.utilization)) return []
    return [limitIn(id, one.utilization, typeof one.resetsAt === 'number' ? one.resetsAt * 1000 : null)]
  })
  return limits.length ? { at, limits } : null
}

export interface T3Bucket {
  day: string
  provider: string
  model: string
  tokens: TokenUse
  cacheWrite: number
  thinking: number
  cost: number | null
  savings: number | null
  partial: boolean
}

export interface T3HourBucket {
  ts: number
  provider: string
  tokens: TokenUse
}

export interface T3Summary {
  since: string
  until: string
  zone: string
  at: number
  buckets: T3Bucket[]
  dayHours?: T3HourBucket[]
}
