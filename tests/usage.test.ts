import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { SyncEngine } from '../src/main/sync/engine'
import { count, percent, tokenCount, whole } from '../src/renderer/src/lib/format'
import { priceReply } from '../src/main/pricing'
import { estimatedCost, axisStep, formatModelName, lastDays, lastHours, perDay, perHour, perSession, providerDays, providerHours } from '../src/renderer/src/lib/usage'
import { readLimits, windowFor } from '../src/shared/usage'
import { append, FakeTranscript, tempDir } from './transcript'

let dir: string
let root: string
let store: Store
let engine: SyncEngine

beforeEach(() => {
  dir = tempDir()
  root = join(dir, '.claude')
  store = new Store(join(dir, 'test.db'))
  engine = new SyncEngine(store, { home: dir, env: {}, autoSync: false })
})
afterEach(() => {
  engine.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const tokens = (id: string) => store.entries(id).map((e) => e.tokens)
const context = (id: string) => store.projects().flatMap((p) => p.sessions).find((s) => s.id === id)!.context
const soup = () => {
  const t = new FakeTranscript()
  t.ask('Add a soup page')
  t.reply('a', { read: 1_000, cached: 20_000, written: 300 }).reply('b', { read: 500, cached: 21_000, written: 200 })
  t.ask('Make it green')
  t.reply('c', { read: 100, cached: 22_000, written: 50 })
  return t
}

describe('counting tokens', () => {
  it('counts each reply once, for the request it answers', async () => {
    const t = soup()
    t.save(root)
    await engine.scan()
    expect(tokens(t.sessionId)).toEqual([{ read: 1_500, written: 500, reused: 41_000 }, { read: 100, written: 50, reused: 22_000 }])
    expect(context(t.sessionId)).toMatchObject({ used: 22_150, size: 1_000_000, parts: [], compactAt: null })
  })

  it('gives the same numbers however the file is cut up while it grows', async () => {
    const t = soup()
    for (let cut = 1; cut < t.records.length; cut++) {
      const copy = new FakeTranscript(`bbbbbbbb-0000-4000-8000-0000000000${String(cut).padStart(2, '0')}`)
      copy.records = t.records.slice(0, cut)
      const path = copy.save(root)
      await engine.scan()
      append(path, t.records.slice(cut))
      await engine.scan()
      expect(tokens(copy.sessionId), `cut at ${cut}`).toEqual([{ read: 1_500, written: 500, reused: 41_000 }, { read: 100, written: 50, reused: 22_000 }])
    }
  })

  it('leaves out what Claude Code wrote itself, and says so when nothing was counted', async () => {
    const t = new FakeTranscript()
    t.ask('Hello')
    t.reply('x', { read: 900, written: 900 }, {}, '<synthetic>').say('No numbers here.')
    t.save(root)
    await engine.scan()
    expect(tokens(t.sessionId)).toEqual([null])
    expect(context(t.sessionId)).toBeNull()
  })

  it('adds subagents to the request that started them, but not to the context window', async () => {
    const t = new FakeTranscript()
    t.ask('Check the links')
    t.reply('a', { read: 1_000, written: 100 })
    t.call('Agent', { description: 'Check links', prompt: 'Check', subagent_type: 'Explore' }, { output: 'done', data: { agentId: 'agent1', status: 'completed' } })
    const path = t.save(root)
    const folder = join(path.replace(/\.jsonl$/, ''), 'subagents')
    mkdirSync(folder, { recursive: true })
    const agent = new FakeTranscript(t.sessionId)
    agent.raw({ type: 'user', isSidechain: true, agentId: 'agent1', message: { role: 'user', content: 'Check' } })
    agent.reply('s1', { read: 5_000, cached: 100, written: 400 }, { isSidechain: true, agentId: 'agent1' })
    writeFileSync(join(folder, 'agent-agent1.jsonl'), agent.text())
    await engine.scan()
    expect(tokens(t.sessionId)).toEqual([{ read: 6_000, written: 500, reused: 100 }])
    expect(context(t.sessionId)!.used).toBe(1_100)
    // The subagent's file is read again as a whole each time it grows.
    append(join(folder, 'agent-agent1.jsonl'), new FakeTranscript(t.sessionId).reply('s2', { read: 10, written: 1 }, { isSidechain: true, agentId: 'agent1' }).records)
    await engine.scan()
    expect(tokens(t.sessionId)).toEqual([{ read: 6_010, written: 501, reused: 100 }])
  })

  it('knows the window has room again after older messages were summarised', async () => {
    const t = soup()
    t.raw({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 367_000, postTokens: 12_000 } })
    t.save(root)
    await engine.scan()
    expect(context(t.sessionId)!.used).toBe(12_000)
  })

  it('counts a request once when a copy of its session holds it too', async () => {
    const t = soup()
    t.save(root)
    const copy = new FakeTranscript('cccccccc-0000-4000-8000-000000000001')
    copy.records = t.records.map((r) => ({ ...r, sessionId: copy.sessionId, forkedFrom: { sessionId: t.sessionId, messageUuid: r.uuid } }))
    const more = new FakeTranscript(copy.sessionId, '/work/shop', '2026-03-02T12:00:00Z')
    more.ask('Now red')
    more.reply('d', { read: 40, written: 4 })
    copy.records.push(...more.records)
    copy.save(root)
    await engine.scan()
    const rows = store.usage()
    expect(rows.map((r) => [r.sessionId === t.sessionId, r.tokens.read])).toEqual([[true, 1_500], [true, 100], [false, 40]])
    // Each session's own timeline still shows all of its requests.
    expect(tokens(copy.sessionId)).toHaveLength(3)
  })

  it('forgets the numbers when a session is deleted', async () => {
    const t = soup()
    t.save(root)
    await engine.scan()
    store.deleteSession(t.sessionId)
    expect(store.usage()).toEqual([])
  })
})

describe('what Claude Code says about the account', () => {
  it('keeps the last plan limits and window sizes, apart from the settings', () => {
    const limits = readLimits({ rateLimitType: 'five_hour', utilization: 0.9, resetsAt: 100 }, 5)!
    expect(limits).toEqual({ at: 5, limits: [{ id: 'five_hour', name: '5-hour limit', used: 0.9, resets: 100_000 }] })
    expect(store.limits()).toBeNull()
    store.saveLimits(limits)
    store.saveWindow('claude-opus-5-5', 500_000)
    expect(store.limits()).toEqual(limits)
    expect(windowFor('claude-opus-5-5', store.windows())).toBe(500_000)
    expect(Object.keys(store.settings()).some((k) => k.includes('claude:'))).toBe(false)
  })

  it('ignores limits it cannot read', () => {
    for (const odd of [null, 'x', {}, { unifiedWindows: {} }, { unifiedWindows: { five_hour: { utilization: 'high' } } }]) expect(readLimits(odd, 1)).toBeNull()
  })
})

describe('the Usage page', () => {
  const row = (sessionId: string, ts: number, read: number) => ({ sessionId, ts, tokens: { read, written: 0, reused: 5 } })

  it('puts each request on the day it was sent', () => {
    const now = new Date(2026, 2, 30, 15).getTime()
    const days = lastDays(3, now)
    expect(days.map((d) => new Date(d).getDate())).toEqual([28, 29, 30])
    expect(days.every((d) => new Date(d).getHours() === 0)).toBe(true)
    const list = perDay([row('a', days[0]! - 1, 9), row('a', days[0]!, 1), row('a', days[2]! - 1, 2), row('b', now, 4)], days)
    expect(list.map((d) => [d.requests, d.tokens.read])).toEqual([[1, 1], [1, 2], [1, 4]])
  })

  it('lists sessions by latest request when thread activity is unavailable', () => {
    expect(perSession([row('a', 1, 10), row('b', 2, 30), row('a', 3, 10)]).map((s) => [s.sessionId, s.requests, s.tokens.read])).toEqual([['a', 2, 20], ['b', 1, 30]])
  })

  it('omits unused providers from usage legends', () => {
    expect(providerDays([row('codex', 1, 10)], [1], id => id).map(s => s.id)).toEqual(['chatgpt'])
    expect(providerDays([], [1], id => id)).toEqual([])
  })

  it('separates daily provider totals and treats Codex as ChatGPT', () => {
    const rows = [row('codex', 1, 10), row('chatgpt', 1, 20), row('antigravity', 2, 5), row('claude', 1, 4)]
    expect(providerDays(rows, [1, 2], (id) => id).map((s) => s.values)).toEqual([[9, 0], [0, 10], [40, 0]])
  })

  it('splits a single calendar day into 24 hourly provider buckets', () => {
    const dayStart = new Date(2026, 2, 30, 0, 0, 0, 0).getTime()
    const hours = lastHours(dayStart)
    expect(hours).toHaveLength(24)
    expect(new Date(hours[0]!).getHours()).toBe(0)
    expect(new Date(hours[23]!).getHours()).toBe(23)
    const h5 = hours[5]! + 15 * 60_000
    const h23 = hours[23]! + 59 * 60_000
    const nextDay = hours[23]! + 60 * 60_000
    const rows = [row('claude', h5, 10), row('chatgpt', h23, 20), row('claude', nextDay, 999)]
    const byHour = perHour(rows, hours)
    expect(byHour[5]!.tokens.read).toBe(10)
    expect(byHour[23]!.tokens.read).toBe(20)
    expect(byHour.reduce((s, h) => s + h.requests, 0)).toBe(2)
    const series = providerHours(rows, hours, (id) => id)
    expect(series.find((s) => s.id === 'claude')!.values[5]).toBe(15)
    expect(series.find((s) => s.id === 'chatgpt')!.values[23]).toBe(25)
  })

  it('uses the last thread activity by default and can order by price with unknowns last', () => {
    const rows = [row('unknown', 1, 999), ...[1, 2].map((costUsd) => ({ sessionId: String(costUsd), ts: 2, tokens: { read: 1, written: 0, reused: 0, pricedTokens: 1, costUsd } }))]
    const activity = (id: string) => id === 'unknown' ? 5 : 4 - Number(id)
    expect(perSession(rows, activity).map((s) => s.sessionId)).toEqual(['unknown', '1', '2'])
    expect(perSession(rows, activity, 'cost').map((s) => s.sessionId)).toEqual(['2', '1', 'unknown'])
  })

  it('writes numbers the short way and formats large totals with million-style commas', () => {
    expect([0, 950, 9_800, 182_400, 999_499, 999_600, 1_234_567, 12_400_000].map(tokenCount)).toEqual(['0', '950', '9.8k', '182k', '999k', '1M', '1.2M', '12M'])
    expect(whole(3_474_615)).toBe('3,474,615')
    expect(count(1_234_567, 'token')).toBe('1,234,567 tokens')
    expect([0, 0.001, 0.5, 0.999, 1].map(percent)).toEqual(['0%', '1%', '50%', '99%', '100%'])
    for (const most of [0, 900, 41_000, 3_200_000]) expect(axisStep(most) * 2).toBeGreaterThanOrEqual(most)
  })
})

describe('session price estimates', () => {
  it('prices mixed models once per response and distinguishes hour-long cache writes without T3', async () => {
    const t = new FakeTranscript()
    t.ask('Add a filter')
    t.reply('first', { read: 102, cached: 200, written: 30 }, {}, 'claude-sonnet-4-6')
    for (const record of t.records) {
      if (record.message?.usage) record.message.usage.cache_creation = { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 }
    }
    t.reply('second', { read: 2, written: 10 }, {}, 'claude-opus-5-5')
    t.save(root)
    await engine.scan()
    const [row] = store.usage()
    expect(row!.tokens.pricedTokens).toBe(344)
    expect(row!.models).toEqual(['claude-sonnet-4-6', 'claude-opus-5-5'])
    expect(row!.tokens.costUsd).toBeCloseTo((2 * 3 + 60 * 6 + 40 * 3.75 + 200 * 0.3 + 30 * 15 + 2 * 4 + 10 * 20) / 1e6, 10)
    expect(estimatedCost(row!.tokens)).toBe('<$0.01')
    expect(formatModelName('claude-sonnet-4-6')).toBe('Sonnet 4.6')
    expect(formatModelName('gpt-6.3-astra')).toBe('GPT-6.3-Astra')
    expect(formatModelName('gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen')
    expect(perSession([row!])[0]!.models).toEqual(['claude-sonnet-4-6', 'claude-opus-5-5'])
  })

  it('marks the known subtotal when another request uses an unknown model', async () => {
    const t = new FakeTranscript()
    t.ask('Write the docs')
    t.reply('a', { read: 2, written: 1000 })
    t.ask('Check the docs')
    t.reply('b', { read: 200 }, {}, 'unknown-model')
    t.save(root)
    await engine.scan()
    const rows = store.usage()
    expect(estimatedCost(rows[1]!.tokens)).toBe('—')
    expect(estimatedCost(perSession(rows)[0]!.tokens)).toBe('$0.02*')
    expect(estimatedCost(perSession(rows.slice(0, 1))[0]!.tokens)).toBe('$0.02')
  })

  it('applies long-context rates per reply and handles Antigravity model suffixes', () => {
    expect(priceReply({ read: 100000, reused: 200000, written: 1000 }, 'gpt-6.3-astra').costUsd).toBeCloseTo(1.82)
    expect(priceReply({ read: 100000, reused: 200000, written: 1000 }, 'gemini-4-hydrogen-high').costUsd).toBeCloseTo(0.1725, 6)
  })
})
