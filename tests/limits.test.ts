import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './transcript'
import { Store } from '../src/main/db'
import { antigravityLimits, claudeLimits, codexLimits, LimitReader } from '../src/main/limits'
import { mergeLimits, readLimits, type ProviderLimits } from '../src/shared/usage'

const five = (used: number, resets: number | null) => ({ id: 'five_hour', name: '5-hour limit', used, resets })
const week = (used: number, resets: number | null) => ({ id: 'seven_day', name: 'Weekly limit', used, resets })
const when = '2026-12-20T12:00:00Z'
const ts = Date.parse(when)

describe('plan limits', () => {
  it("reads Claude's, which count to 100", () => {
    const rate_limits = { five_hour: { utilization: 94, utilization_precise: 93.5, resets_at: when }, seven_day: { utilization: 50, resets_at: null }, seven_day_opus: null, extra_usage: { utilization: null } }
    expect(claudeLimits({ rate_limits }, 1)).toEqual({ at: 1, limits: [five(0.935, ts), week(0.5, null)] })
  })

  it("tells Codex's windows apart by their length", () => {
    const weekly = { usedPercent: 25, windowDurationMins: 10_080, resetsAt: ts / 1000 }
    expect(codexLimits({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: ts / 1000 }, secondary: weekly } }, 1)).toEqual({ at: 1, limits: [five(1, ts), week(0.25, ts)] })
    expect(codexLimits({ rateLimits: { primary: weekly, secondary: null } }, 1)!.limits).toEqual([week(0.25, ts)])
  })

  it("turns what Antigravity has left into what is used, for the fullest group", () => {
    const bucket = (window: string, remaining_fraction: number) => ({ window, remaining_fraction, reset_time: when })
    const groups = [{ buckets: [bucket('weekly', 0.75), bucket('5h', 0.5)] }, { buckets: [bucket('weekly', 0.25), bucket('5h', 1)] }]
    expect(antigravityLimits({ command: { data: { groups } } }, 1)).toEqual({ at: 1, limits: [five(0.5, ts), week(0.75, ts)] })
  })

  it('ignores answers it cannot read', () => {
    for (const read of [claudeLimits, codexLimits, antigravityLimits]) for (const odd of [undefined, null, {}, 'x']) expect(read(odd, 1)).toBeNull()
  })

  it('keeps the week when a reply only mentions the 5 hours', () => {
    const old = { at: 1, limits: [five(0.1, ts), week(0.5, ts)] }
    expect(mergeLimits(old, readLimits({ rateLimitType: 'five_hour', utilization: 0.25 }, 2)!)).toEqual({ at: 2, limits: [five(0.25, null), week(0.5, ts)] })
  })

  it('saves each agent on its own', () => {
    const store = new Store(join(tempDir(), 'test.db'))
    const one = (used: number) => ({ at: 1, limits: [five(used, ts)] })
    expect(store.providerLimits()).toEqual({})
    store.saveProviderLimits({ chatgpt: one(0.1) })
    store.saveProviderLimits({ antigravity: one(0.2) })
    store.saveProviderLimits({ claude: one(0.3) })
    expect(store.providerLimits()).toEqual({ chatgpt: one(0.1), antigravity: one(0.2), claude: one(0.3) })
    expect(store.limits()).toEqual(one(0.3))
    store.close()
  })

  it('asks once for quick repeats, and one that fails does not hold up the others', async () => {
    const told: ProviderLimits[] = []
    let asked = 0
    const answer = { at: 1, limits: [five(0.1, ts)] }
    const reader = new LimitReader('/', (l) => told.push(l), { claude: async () => { asked++; throw new Error('no') }, chatgpt: async () => null, antigravity: async () => answer })
    reader.refresh()
    reader.refresh()
    await new Promise((r) => setTimeout(r, 0))
    expect(asked).toBe(1)
    expect(told).toEqual([{ antigravity: answer }])
  })
})

it('only checks limits for selected providers, including an empty selection', () => {
  const asked: string[] = []
  const probe = (id: string) => async () => { asked.push(id); return null }
  const reader = new LimitReader('/', () => {}, {
    claude: probe('claude'), chatgpt: probe('chatgpt'), antigravity: probe('antigravity'),
  })
  reader.refresh(true, [])
  reader.refresh(true, ['chatgpt'])
  expect(asked).toEqual(['chatgpt'])
})
