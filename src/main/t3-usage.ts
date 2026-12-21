import { priceReply } from './pricing'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { findConversations, readConversation } from './sync/antigravity'
import { readLines } from './transcript/reader'
import { addTokens, type T3Bucket, type T3HourBucket, type T3Summary, type TokenUse } from '@shared/usage'

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const amount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
const day = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s))
const readAt = (entry: { summary?: { readAt: string } }) => Date.parse(entry.summary?.readAt ?? '')

function makeHourFormatter(zone: string): (ts: number) => { day: string; hour: number } | null {
  let fmt: Intl.DateTimeFormat | null = null
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    })
  } catch { fmt = null }
  return (ts: number) => {
    if (fmt) {
      const parts = fmt.formatToParts(ts)
      let y = '', m = '', d = '', h = NaN
      for (const p of parts) {
        if (p.type === 'year') y = p.value
        else if (p.type === 'month') m = p.value
        else if (p.type === 'day') d = p.value
        else if (p.type === 'hour') h = Number(p.value)
      }
      if (y && m && d && Number.isFinite(h)) return { day: `${y}-${m}-${d}`, hour: h % 24 }
    }
    const dt = new Date(ts)
    if (!Number.isFinite(dt.getTime())) return null
    const pad = (n: number) => String(n).padStart(2, '0')
    return { day: `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`, hour: dt.getHours() }
  }
}

function localHourTs(dayText: string, hour: number): number {
  const [y, m, d] = dayText.split('-').map(Number)
  return new Date(y!, m! - 1, d!, hour, 0, 0, 0).getTime()
}

// Only expose aggregate fields. A summary can also contain local paths and device identifiers.
export function t3Summary(dir: string): T3Summary | null {
  try {
    const cache = JSON.parse(readFileSync(join(dir, 'usage-summary-cache-v1.json'), 'utf8'))
    if (cache.version !== 1 || !Array.isArray(cache.entries)) return null
    const entries = [...cache.entries].sort((a, b) => readAt(b) - readAt(a))
    let result: T3Summary | undefined
    snapshots: for (const entry of entries) {
      const s = entry.summary
      let key
      try { key = JSON.parse(entry.key) } catch { continue }
      if (!Array.isArray(key)) continue
      const [, , , interval, filter] = key
      if (interval !== 'day' || filter != null || !s || !Array.isArray(s.buckets) ||
        !day(s.sinceDay) || !day(s.untilDay) || s.sinceDay > s.untilDay || typeof s.timeZone !== 'string' || !Number.isFinite(Date.parse(s.readAt))) continue
      // Extend the freshest snapshot only with contiguous earlier days in its own time zone.
      if (result && (s.timeZone !== result.zone || s.sinceDay >= result.since ||
        Date.parse(s.untilDay) + 86_400_000 < Date.parse(result.since))) continue
      const buckets: T3Bucket[] = []
      for (const b of s.buckets) {
        const t = b?.totals
        if (!day(b?.day) || typeof b.provider !== 'string' || typeof b.model !== 'string' || !t ||
          ![t.uncachedInputTokens, t.cachedInputTokens, t.cacheCreationTokens, t.outputTokens].every(count)) continue snapshots
        buckets.push({
          day: b.day, provider: b.provider, model: b.model,
          tokens: { read: t.uncachedInputTokens + t.cacheCreationTokens, reused: t.cachedInputTokens, written: t.outputTokens },
          cacheWrite: t.cacheCreationTokens, thinking: Math.min(t.outputTokens, count(t.reasoningTokens) ? t.reasoningTokens : 0),
          cost: amount(b.costUsd), savings: amount(b.cacheSavingsUsd), partial: b.unpricedRecords > 0,
        })
      }
      if (result) {
        const cutoff = result.since
        result.buckets = [...buckets.filter(b => b.day < cutoff && b.day >= s.sinceDay && b.day <= s.untilDay), ...result.buckets]
        result.since = s.sinceDay
        continue
      }
      const dayHours = t3DayHours(dir, s.untilDay, s.timeZone)
      result = { since: s.sinceDay, until: s.untilDay, at: Date.parse(s.readAt), zone: s.timeZone, buckets, ...(dayHours.length && { dayHours }) }
    }
    return result ?? null
  } catch { /* T3 is absent, replacing the cache, or using another format. */ }
  return null
}

export interface Sample { ts: number; tokens: TokenUse; model?: string }

// v21 rows use [time, model, session, input, cache read, cache write, output, reasoning, response key].
// The changes journal replaces whole file records. A rollout and a sample can share a response.
let previous: { key: string; files: Map<string, { file: any; models: string[] }> } | undefined

function scanCacheFiles(dir: string): Map<string, { file: any; models: string[] }> {
  const path = join(dir, 'usage-scan-cache-v21.json')
  const files = new Map<string, { file: any; models: string[] }>()
  if (!existsSync(path)) return files
  try {
    const stamp = (file: string) => {
      const stat = statSync(file, { throwIfNoEntry: false })
      return stat && [stat.size, stat.mtimeMs, stat.ino]
    }
    const key = JSON.stringify([path, stamp(path), stamp(path + '.changes')])
    if (previous?.key === key) return previous.files
    const cache = JSON.parse(readFileSync(path, 'utf8'))
    if (cache.version !== 21) return files
    // Journal rows use the model table from their own record.
    const apply = (record: typeof cache) => {
      for (const [name, file] of Object.entries(record.files)) files.set(name, { file, models: record.models ?? [] })
    }
    apply(cache)
    if (existsSync(path + '.changes')) {
      for (const line of readLines(path + '.changes')) {
        if (!line.trim()) continue
        const delta = JSON.parse(line)
        if (delta.version !== 21 || delta.baseId !== cache.baseId) continue
        apply(delta)
      }
    }
    previous = { key, files }
  } catch { return new Map() }
  return files
}

let prevHours: { key: string; rows: T3HourBucket[] } | undefined

export function t3DayHours(dir: string, untilDay: string, zone: string): T3HourBucket[] {
  const path = join(dir, 'usage-scan-cache-v21.json')
  const providers = join(dir, 'providers', 'antigravity')
  const stamp = (file: string) => {
    const stat = statSync(file, { throwIfNoEntry: false })
    return stat && [stat.size, stat.mtimeMs, stat.ino]
  }
  let conversations: ReturnType<typeof findConversations> = []
  if (existsSync(providers)) {
    try {
      const minTs = Date.parse(untilDay + 'T00:00:00Z') - 2 * 86_400_000
      const roots = readdirSync(providers, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => ({ path: join(providers, e.name, 'antigravity-acp'), exists: true, source: 'T3 Code' }))
      conversations = findConversations(roots).filter((conv) => conv.mtimeMs >= minTs)
    } catch { /* optional local ACP logs */ }
  }
  const cacheKey = JSON.stringify([dir, untilDay, zone, stamp(path), stamp(path + '.changes'), conversations.map((c) => [c.path, c.size, c.mtimeMs])])
  if (prevHours?.key === cacheKey) return prevHours.rows

  const hourly = new Map<string, T3HourBucket>()
  const zonedHour = makeHourFormatter(zone)
  const dayUtc = Date.parse(untilDay + 'T00:00:00Z')
  const winStart = Number.isFinite(dayUtc) ? dayUtc - 86_400_000 : -Infinity
  const winEnd = Number.isFinite(dayUtc) ? dayUtc + 2 * 86_400_000 : Infinity

  const add = (ts: number, provider: string, tokens: TokenUse) => {
    if (ts < winStart || ts > winEnd) return
    const z = zonedHour(ts)
    if (!z || z.day !== untilDay) return
    const key = `${provider}:${z.hour}`
    const prev = hourly.get(key)
    hourly.set(key, { ts: prev?.ts ?? localHourTs(untilDay, z.hour), provider, tokens: prev ? addTokens(prev.tokens, tokens) : tokens })
  }

  const files = scanCacheFiles(dir)
  const seen = new Set<string>()
  for (const { file } of files.values()) {
    const provider = file?.p
    if ((provider !== 'claude' && provider !== 'codex') || !Array.isArray(file.r)) continue
    for (const row of file.r) {
      if (!Array.isArray(row)) continue
      const [ts, , , input, reused, write, written, , key] = row
      if (![ts, input, reused, write, written].every(count) || typeof key !== 'string' || seen.has(key)) continue
      seen.add(key)
      add(ts, provider, { read: input + write, reused, written })
    }
  }

  for (const conv of conversations) {
    try {
      const parsed = readConversation(conv)
      if (parsed.entries.length) {
        for (const entry of parsed.entries) {
          if (entry.tokens.read || entry.tokens.reused || entry.tokens.written) add(entry.ts, 'antigravity', entry.tokens)
        }
      } else if (parsed.helper && (parsed.tokens.read || parsed.tokens.reused || parsed.tokens.written) && parsed.firstTs !== null) {
        add(parsed.firstTs, 'antigravity', parsed.tokens)
      }
    } catch { /* optional local ACP logs */ }
  }

  const rows = [...hourly.values()].sort((a, b) => a.ts - b.ts || a.provider.localeCompare(b.provider))
  prevHours = { key: cacheKey, rows }
  return rows
}

let prevSamples: { key: string; samples: Map<string, Sample[]> } | undefined

export function codexSamples(dir: string): Map<string, Sample[]> {
  const path = join(dir, 'usage-scan-cache-v21.json')
  const result = new Map<string, Sample[]>()
  if (!existsSync(path)) return result
  try {
    const stamp = (file: string) => {
      const stat = statSync(file, { throwIfNoEntry: false })
      return stat && [stat.size, stat.mtimeMs, stat.ino]
    }
    const key = JSON.stringify([path, stamp(path), stamp(path + '.changes')])
    if (prevSamples?.key === key) return prevSamples.samples
    const files = scanCacheFiles(dir)
    const seen = new Set<string>()
    for (const { file, models } of files.values()) {
      if (file?.p !== 'codex' || !Array.isArray(file.r)) continue
      for (const row of file.r) {
        if (!Array.isArray(row)) continue
        const [ts, model, , input, reused, write, written, , key] = row
        if (![ts, input, reused, write, written].every(count) || typeof key !== 'string' || seen.has(key)) continue
        let ref
        try { ref = JSON.parse(key) } catch { continue }
        if (!Array.isArray(ref) || ref[0] !== 'codex' || typeof ref[1] !== 'string' || !ref[2]) continue
        seen.add(key)
        const list = result.get(ref[1]) ?? []
        const modelName = typeof models[model] === 'string' ? models[model] : undefined
        list.push({ ts, tokens: priceReply({ read: input + write, reused, written }, modelName, write), model: modelName })
        result.set(ref[1], list)
      }
    }
    prevSamples = { key, samples: result }
  } catch { return new Map() }
  return result
}
