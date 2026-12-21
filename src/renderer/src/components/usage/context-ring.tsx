import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { HIGH, Meter, PlanLimitsSection } from '@/components/usage/meter'
import { percent, tokenCount } from '@/lib/format'
import { cn } from '@/lib/utils'
import { sumTokens, usedTokens, type ContextUse } from '@shared/usage'

const R = 5.5
const ROUND = 2 * Math.PI * R

/** How full Claude's context window is in this session. */
export function ContextRing({ context, sessionId, onUsage }: { context: ContextUse; sessionId: string; onUsage: () => void }) {
  const part = Math.min(1, context.used / context.size)
  // Claude makes room before the window is completely full, so that is what "almost full" goes by.
  const high = context.used >= HIGH * (context.compactAt ?? context.size)
  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost" size="xs" aria-label={`Context window: ${percent(part)} used`} className="gap-1.5 font-normal text-muted-foreground tabular-nums" />}>
        <svg viewBox="0 0 14 14" className={cn('size-3.5! -rotate-90', high ? 'text-tone-fix' : 'text-primary')} fill="none" strokeWidth={2.25} aria-hidden>
          <circle cx={7} cy={7} r={R} className="stroke-foreground/15" />
          <circle cx={7} cy={7} r={R} stroke="currentColor" strokeLinecap="round" strokeDasharray={`${Math.max(0.01, part) * ROUND} ${ROUND}`} />
        </svg>
        {percent(part)}
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="scroll-area max-h-(--available-height) w-80 gap-0 p-0 [scrollbar-gutter:auto]">
        <section className="flex flex-col gap-2.5 p-4">
          <div className="flex items-baseline justify-between gap-3">
            <PopoverTitle>Context window</PopoverTitle>
            <span className="text-muted-foreground tabular-nums">{tokenCount(context.used)} of {tokenCount(context.size)}</span>
          </div>
          <Meter value={part} high={high} label="Context window" />
          {high && <p>{context.compactAt ? 'Almost full. Claude will soon summarise older messages to make room.' : 'Almost full.'}</p>}
          {context.parts.length > 0 ? (
            <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-muted-foreground tabular-nums">
              {[...context.parts, { name: 'Free space', tokens: Math.max(0, context.size - context.used) }].map((p) => (
                <div key={p.name} className="contents"><dt>{p.name}</dt><dd className="text-right text-foreground">{tokenCount(p.tokens)}</dd></div>
              ))}
            </dl>
          ) : <p className="text-muted-foreground">What fills it is shown after Claude replies here.</p>}
        </section>
        <Separator />
        <PlanLimitsSection agent="claude" className="p-4" />
        <Separator />
        <div className="flex items-center justify-between gap-3 py-2 pr-2 pl-4">
          <SessionTokens sessionId={sessionId} />
          <Button variant="ghost" size="sm" onClick={onUsage}>Open usage</Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Counted the same way as the Usage page, so the two always agree. */
function SessionTokens({ sessionId }: { sessionId: string }) {
  const [used, setUsed] = useState<number | null>(null)
  useEffect(() => {
    let stopped = false
    const load = () => void window.buildlog.getUsage().then((rows) => !stopped && setUsed(usedTokens(sumTokens(rows.filter((r) => r.sessionId === sessionId).map((r) => r.tokens)))), () => {})
    load()
    const off = window.buildlog.onChanged((ids) => ids.includes(sessionId) && load())
    return () => {
      stopped = true
      off()
    }
  }, [sessionId])
  return <span className="text-muted-foreground tabular-nums">{used !== null && `This session used ${tokenCount(used)} tokens`}</span>
}
