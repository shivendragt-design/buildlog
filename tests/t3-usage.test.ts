import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { codexSamples, t3Summary } from '../src/main/t3-usage'
import { usageTotals } from '../src/renderer/src/lib/usage'
import { usedTokens } from '@shared/usage'
import { tempDir } from './transcript'

let dir: string
beforeEach(() => { dir = tempDir() })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const save = (name: string, obj: unknown) => {
  const target = join(dir, name)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, typeof obj === 'string' ? obj : JSON.stringify(obj))
}

it('counts cached input and cache writes once, with thinking already inside output', () => {
  const summary = {
    readAt: '2026-12-20T10:00:00Z', timeZone: 'UTC', sinceDay: '2026-12-01', untilDay: '2026-12-20',
    buckets: [{
      day: '2026-12-19', provider: 'claude', model: 'test', costUsd: 1.2, cacheSavingsUsd: 2,
      totals: { uncachedInputTokens: 15, cachedInputTokens: 80, cacheCreationTokens: 5, outputTokens: 25, reasoningTokens: 10 },
    }],
  }
  const key = JSON.stringify(['UTC', summary.sinceDay, summary.untilDay, 'day', null])
  save('usage-summary-cache-v1.json', { version: 1, entries: [
    { key, summary: { ...summary, readAt: '2026-12-19T10:00:00Z', buckets: [] } }, { key, summary },
  ] })
  const totals = usageTotals(t3Summary(dir)!.buckets)
  expect(totals).toMatchObject({ total: 125, cacheRate: 0.8, thinking: 10, cacheWrite: 5, cost: 1.2, savings: 2 })
  expect(usedTokens(totals.tokens)).toBe(125)
})

it('replaces changed files, ignores unrelated journals and counts a sampled Codex response once', () => {
  const row = (ts: number) => [ts, 0, 0, 12, 50, 3, 8, 2, JSON.stringify(['codex', 'native', 'reply-' + ts])]
  const name = 'usage-scan-cache-v21.json'
  const base = { version: 21, baseId: 'a', models: ['claude-opus-5-5'] }
  save(name, { ...base, files: { rollout: { p: 'codex', r: [row(1)] }, sample: { p: 'codex', r: [row(3)] } } })
  const delta = { ...base, models: ['gpt-6.3-astra'], files: { rollout: { p: 'codex', r: [row(2), row(3)] } } }
  writeFileSync(join(dir, name + '.changes'), [delta, { ...delta, baseId: 'b', files: { rollout: null } }].map((d) => JSON.stringify(d)).join('\n'))
  expect(codexSamples(dir).get('native')).toEqual([2, 3].map((ts) => ({ ts, model: 'gpt-6.3-astra', tokens: { read: 15, reused: 50, written: 8, pricedTokens: 73, costUsd: 466 / 1e6 } })))
})

it('extracts 24-hour buckets on untilDay from scan cache records', () => {
  const summary = {
    readAt: '2026-12-20T18:00:00Z', timeZone: 'UTC', sinceDay: '2026-12-19', untilDay: '2026-12-20',
    buckets: [{
      day: '2026-12-20', provider: 'claude', model: 'claude-opus-5-5', costUsd: 1, cacheSavingsUsd: 0,
      totals: { uncachedInputTokens: 10, cachedInputTokens: 20, cacheCreationTokens: 0, outputTokens: 5, reasoningTokens: 0 },
    }],
  }
  save('usage-summary-cache-v1.json', { version: 1, entries: [{ key: JSON.stringify(['UTC', summary.sinceDay, summary.untilDay, 'day', null]), summary }] })
  const ts1 = Date.parse('2026-12-20T03:15:00Z')
  const ts2 = Date.parse('2026-12-20T14:40:00Z')
  const prevDay = Date.parse('2026-12-19T23:50:00Z')
  save('usage-scan-cache-v21.json', {
    version: 21, baseId: 'a', models: ['claude-opus-5-5'],
    files: {
      c: { p: 'claude', r: [[ts1, 0, 0, 10, 20, 0, 5, 0, 'k1'], [prevDay, 0, 0, 99, 0, 0, 0, 0, 'k0']] },
      x: { p: 'codex', r: [[ts2, 0, 0, 4, 6, 1, 3, 0, 'k2']] },
    },
  })
  const log = 'providers/antigravity/sess-h/antigravity-acp/brain/11111111-1111-4111-8111-111111111111/.system_generated/logs/transcript.jsonl'
  save(log, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-20T05:10:00Z', model: 'gemini-4-hydrogen', input_tokens: 40, output_tokens: 10, cache_read_tokens: 5 }),
  ].join('\n'))
  const parsed = t3Summary(dir)!
  expect(parsed.dayHours).toMatchObject([
    { ts: new Date(2026, 11, 20, 3).getTime(), provider: 'claude', tokens: { read: 10, reused: 20, written: 5 } },
    { ts: new Date(2026, 11, 20, 5).getTime(), provider: 'antigravity', tokens: { read: 40, reused: 5, written: 10, pricedTokens: 55 } },
    { ts: new Date(2026, 11, 20, 14).getTime(), provider: 'codex', tokens: { read: 5, reused: 6, written: 3 } },
  ])
  save(log, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-20T05:10:00Z', model: 'gemini-4-hydrogen', input_tokens: 1234, output_tokens: 10 }))
  expect(t3Summary(dir)!.dayHours![1]!.tokens.read).toBe(1234)
})

it('falls back to session usage when T3 data is absent or incompatible', () => {
  expect(t3Summary(dir)).toBeNull()
  save('usage-summary-cache-v1.json', { version: 999, entries: [] })
  expect(t3Summary(dir)).toBeNull()
  expect(codexSamples(dir).size).toBe(0)
})

it('extends the latest 30 days from a cached 90-day report without duplicating overlapping days', () => {
  const entry = (sinceDay: string, readAt: string, days: string[]) => ({
    key: JSON.stringify(['UTC', sinceDay, '2026-12-21', 'day', null]),
    summary: {
      sinceDay, untilDay: '2026-12-21', timeZone: 'UTC', readAt,
      buckets: days.map(day => ({
        day, provider: 'codex', model: 'test',
        totals: { uncachedInputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0 },
      })),
    },
  })
  save('usage-summary-cache-v1.json', { version: 1, entries: [
    entry('2026-09-23', '2026-12-21T08:00:00Z', ['2026-09-23', '2026-12-19', '2026-12-20']),
    entry('2026-11-22', '2026-12-21T09:00:00Z', ['2026-12-20']),
  ] })
  const result = t3Summary(dir)!
  expect(result.since).toBe('2026-09-23')
  expect(result.buckets.map(b => b.day)).toEqual(['2026-09-23', '2026-12-20'])
})
