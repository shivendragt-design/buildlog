import { useEnabledProviders } from '@/components/providers'
import { AppLogo } from '@/components/app-logo'
import { useProviderLimits } from '@/hooks/use-usage'
import { ago, dayKey, duration, percent, time, weekday } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useState } from 'react'
import { AGENT_NAMES, type AgentId } from '@shared/chat'
import type { PlanLimit, PlanLimits } from '@shared/usage'

/** From here on it is worth a warning. */
export const HIGH = 0.8

const BAR_COLOR: Record<AgentId, string> = {
  claude: 'bg-(--provider-claude)',
  antigravity: 'bg-(--provider-antigravity)',
  chatgpt: 'bg-(--provider-chatgpt)',
}

const LOGIN_HINT: Record<AgentId, string> = {
  claude: 'Sign in with “claude” in Terminal to see limits.',
  antigravity: 'Run “agy login” or connect Antigravity in Settings.',
  chatgpt: 'Run “codex login” in Terminal to see limits.',
}

/** How full something is. It turns red when there is little left. */
export function Meter({ value, high = value >= HIGH, label, color }: { value: number; high?: boolean; label: string; color?: string }) {
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)} className={cn('h-1.5 overflow-hidden rounded-full', high ? 'bg-destructive/15' : 'bg-primary/15')}>
      {value > 0 && <div className={cn('h-full rounded-full', high ? 'bg-destructive' : color ?? 'bg-primary')} style={{ width: `${Math.max(1.5, value * 100)}%` }} />}
    </div>
  )
}

export function resetText(ts: number): string {
  const left = Math.ceil((ts - Date.now()) / 60_000) * 60_000
  if (left < 12 * 3_600_000) return `Resets in ${duration(left)}, at ${time(ts)}`
  return dayKey(ts) === dayKey(Date.now() + 86_400_000) ? `Resets tomorrow at ${time(ts)}` : `Resets ${weekday(ts)} at ${time(ts)}`
}

function Limit({ limit, color }: { limit: PlanLimit; color?: string }) {
  // The tool last reported this before the reset, so its number no longer holds.
  const over = limit.resets !== null && limit.resets <= Date.now()
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3"><span>{limit.name}</span><span className="text-muted-foreground tabular-nums">{over ? 'Has reset' : `${percent(limit.used)} used`}</span></div>
      <Meter value={over ? 0 : limit.used} label={limit.name} color={color} />
      {limit.resets !== null && <span className="text-xs text-subtle">{over ? 'Not checked again yet' : resetText(limit.resets)}</span>}
    </div>
  )
}

function ProviderBlock({ id, limits }: { id: AgentId; limits: PlanLimits | undefined }) {
  const label = id === 'chatgpt' ? 'Codex' : AGENT_NAMES[id]
  return (
    <div data-provider-limits className="flex flex-col gap-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium"><AppLogo app={id} />{label}</span>
        {limits && <span className="text-xs text-subtle">Updated {ago(limits.at)}</span>}
      </div>
      {!limits ? (
        <p className="text-xs text-muted-foreground">{LOGIN_HINT[id]}</p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {limits.limits.map((limit) => <Limit key={limit.id} limit={limit} color={BAR_COLOR[id]} />)}
        </div>
      )}
    </div>
  )
}

export function PlanLimitsSection({ className, agent }: { className?: string; agent?: AgentId }) {
  const all = useProviderLimits()
  const enabled = useEnabledProviders()
  const [expanded, setExpanded] = useState(false)
  if (!enabled.length || (agent && !enabled.includes(agent))) return null
  if (agent) {
    const limits = all[agent] ?? null
    return (
      <section className={cn('flex flex-col gap-3', className)}>
        <div className="flex items-baseline justify-between gap-3"><h2 className="font-medium">Plan limits</h2>{limits && <span className="text-xs text-subtle">Updated {ago(limits.at)}</span>}</div>
        {limits === null && <p className="text-muted-foreground">{LOGIN_HINT[agent]}</p>}
        {limits?.limits.map((limit) => <Limit key={limit.id} limit={limit} color={BAR_COLOR[agent]} />)}
      </section>
    )
  }
  return (
    <section className={cn('flex flex-col gap-4', className)}>
      <div className="flex items-center justify-between">
        <h2 className="font-medium">Plan limits</h2>
        <button className="text-xs text-muted-foreground hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Brief' : 'Details'}</button>
      </div>
      {!expanded ? <div className="grid grid-cols-[1fr_auto_auto] items-center gap-x-3 gap-y-2 text-xs tabular-nums">
        <span>Used</span><span>5 hours</span><span>Week</span>
        {enabled.map(id => <div key={id} className="contents">
          <span className="flex items-center gap-1"><AppLogo app={id} />{AGENT_NAMES[id]}</span>
          {['five_hour', 'seven_day'].map(key => {
            const limit = all[id]?.limits.find(l => l.id === key)
            return <span className="text-right" key={key}>{limit && (!limit.resets || limit.resets > Date.now()) ? percent(limit.used) : '—'}</span>
          })}
        </div>)}
      </div> : <div className="flex max-h-80 flex-col gap-5 overflow-y-auto">
        {enabled.map((id) => <ProviderBlock key={id} id={id} limits={all[id]} />)}
      </div>}
    </section>
  )
}
