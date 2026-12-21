import { useEnabledProviders } from '@/components/providers'
import { useState } from 'react'
import type { T3Summary } from '@shared/usage'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { fullDate, tokenCount, whole } from '@/lib/format'
import { lastDays, lastHours, usageTotals } from '@/lib/usage'
import { Days } from './usage-days'

const providerName = (name: string) => ({ codex: 'ChatGPT (Codex)', antigravity: 'Antigravity', claude: 'Claude' }[name] ?? name)
const dollars = (n: number | null) => n === null ? '—' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const localDay = (s: string) => new Date(s + 'T00:00:00').getTime()

export function T3Overview({ summary }: { summary: T3Summary }) {
  const enabled = useEnabledProviders()
  const visible = (row: { provider: string }) => enabled.some(id => row.provider === id || (id === 'chatgpt' && row.provider === 'codex'))
  const [picked, setPicked] = useState('all')
  const [span, setSpan] = useState('full')
  const providers = [...new Set(summary.buckets.filter(visible).map((b) => b.provider))].sort()
  const provider = providers.includes(picked) ? picked : 'all'
  const end = localDay(summary.until)
  const length = 1 + Math.round((end - localDay(summary.since)) / 86_400_000)
  const hourly = span === '1' || (span === 'full' && length === 1)
  const days = hourly ? lastHours(end) : lastDays(span === 'full' ? length : Math.min(length, Number(span)), end)
  const from = hourly ? end : days[0]!
  const buckets = summary.buckets.filter(visible).filter((b) => (provider === 'all' || provider === b.provider) && localDay(b.day) >= from && localDay(b.day) <= end)
  const totals = usageTotals(buckets)
  const rows = hourly
    ? (summary.dayHours ?? []).filter(visible).filter((b) => provider === 'all' || b.provider === provider).map((b) => ({ sessionId: b.provider, ts: b.ts, tokens: b.tokens }))
    : buckets.map((b) => ({ sessionId: b.provider, ts: localDay(b.day), tokens: b.tokens }))
  const groups = new Map<string, typeof buckets>()
  for (const bucket of buckets) {
    const key = JSON.stringify([bucket.provider, bucket.model])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(bucket)
  }
  const models = [...groups.values()]
    .map((group) => ({ ...usageTotals(group), model: group[0]!.model, provider: group[0]!.provider }))
    .sort((a, b) => b.total - a.total)
  const metrics = [
    ['Total tokens', whole(totals.total)],
    ['Estimated cost', dollars(totals.cost)],
    ['Cache savings', dollars(totals.savings)],
    ['Cache hit rate', totals.cacheRate === null ? '—' : (totals.cacheRate * 100).toFixed(1) + '%'],
  ]
  const categories = [
    ['Input', totals.tokens.read - totals.cacheWrite], ['Cache read', totals.tokens.reused],
    ['Cache write', totals.cacheWrite], ['Thinking', totals.thinking], ['Other output', totals.tokens.written - totals.thinking],
  ] as const
  return (
    <div className="scroll-area min-h-0 flex-1 border-t">
      <div className="max-w-5xl space-y-6 px-5 pt-5 pb-12 md:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ToggleGroup aria-label="T3 provider" variant="outline" size="sm" spacing={0} value={[provider]} onValueChange={(v) => v[0] && setPicked(String(v[0]))}>
            <ToggleGroupItem value="all">All providers</ToggleGroupItem>
            {providers.map((id) => <ToggleGroupItem key={id} value={id}>{providerName(id)}</ToggleGroupItem>)}
          </ToggleGroup>
          <ToggleGroup aria-label="T3 period" variant="outline" size="sm" spacing={0} value={[span === 'full' && [1,7,30,90].includes(length) ? String(length) : span]} onValueChange={(v) => v[0] && setSpan(String(v[0]))}>
            {[1, 7, 30, 90].map((n) => <ToggleGroupItem key={n} value={String(n)}>{n === 1 ? 'Last day' : n + ' days'}</ToggleGroupItem>)}
            {![1,7,30,90].includes(length) && <ToggleGroupItem value="full">{length} days</ToggleGroupItem>}
          </ToggleGroup>
        </div>
        <div className="text-xs text-muted-foreground">{new Date(from).toLocaleDateString()} – {new Date(end).toLocaleDateString()} {Number(span) > length && `· Only ${length} ${length === 1 ? 'day' : 'days'} available`} · {summary.zone} · T3 snapshot from {fullDate(summary.at)}</div>
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {metrics.map(([label, value]) => <div key={label}><h2 className="text-sm text-muted-foreground">{label}</h2><p className="mt-1 text-xl font-semibold tabular-nums">{value}</p></div>)}
        </div>
        <Days rows={rows} days={days} unit={hourly ? 'hour' : 'day'} aggregate />
        {hourly && totals.total > 0 && rows.length === 0 && (
          <p className="text-xs text-muted-foreground">Hourly detail is not available for this day (local usage cache entries were not found).</p>
        )}
        <div className="grid grid-cols-3 gap-3 rounded-lg border p-4 text-sm sm:grid-cols-5">
          {categories.map(([label, n]) => <div key={label}><div className="text-xs text-muted-foreground">{label}</div><div className="mt-1 font-medium tabular-nums">{whole(n)}</div></div>)}
        </div>
        <table className="w-full text-right text-sm tabular-nums">
          <thead className="text-xs text-muted-foreground"><tr><th className="pb-2 text-left font-medium">Model</th><th>Cache read</th><th>Output</th><th>Total tokens</th><th>Est. cost</th></tr></thead>
          <tbody>{models.map((m) => <tr key={JSON.stringify([m.provider, m.model])} className="border-t">
            <td className="py-3 text-left"><div className="font-medium">{m.model}</div><span className="text-xs text-muted-foreground">{providerName(m.provider)}</span></td>
            <td>{tokenCount(m.tokens.reused)}</td><td>{tokenCount(m.tokens.written)}</td><td>{whole(m.total)}</td><td>{dollars(m.cost)}</td>
          </tr>)}</tbody>
        </table>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {totals.partial && 'Some records have no price. '}Estimates use T3 Code’s saved prices. Thinking is included in output. This snapshot can include usage from deleted threads and helpers. Open Usage in T3 Code to refresh its snapshot. Choose Sessions for project and thread totals.
        </p>
      </div>
    </div>
  )
}
