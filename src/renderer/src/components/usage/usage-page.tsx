import { useEffect, useMemo, useState } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { AppLogo } from '@/components/app-logo'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { T3Overview } from './t3-overview'
import { Days } from './usage-days'
import { TitleBar, TitleBarRow } from '@/components/title-bar'
import { PlanLimitsSection } from '@/components/usage/meter'
import { useUsage } from '@/hooks/use-usage'
import { count, tokenCount, whole } from '@/lib/format'
import { estimatedCost, formatModelName, lastDays, lastHours, perSession } from '@/lib/usage'
import { whileVisible } from '@/lib/visible'
import { cn } from '@/lib/utils'
import { sumTokens, usedTokens, type T3Summary } from '@shared/usage'
import { APP_NAMES, type ProjectSummary, type SessionApp } from '@shared/types'

const SPANS = ['1', '7', '30', '90'] as const
const COLUMNS = 'grid grid-cols-[minmax(0,1fr)_4rem_6rem] gap-x-3 lg:grid-cols-[minmax(0,1fr)_4.5rem_4.5rem_4.5rem_4.5rem_4.5rem_6rem]'

export function UsagePage({ projects, onOpen }: { projects: ProjectSummary[] | null; onOpen: (sessionId: string) => void }) {
  const [summary, setSummary] = useState<T3Summary | null>(null)
  const [mode, setMode] = useState('t3')
  useEffect(() => {
    let stopped = false
    const read = () => void window.buildlog.getT3Usage().then((next) => {
      if (!stopped) setSummary(next)
    })
    read()
    const timer = whileVisible(read, 15_000)
    return () => { stopped = true; timer() }
  }, [])
  return (
    <div className="flex h-full min-h-0 flex-col">
      <TitleBar title="Usage" actions={summary && (
        <ToggleGroup aria-label="Usage source" variant="outline" size="sm" spacing={0} value={[mode]} onValueChange={(v) => v[0] && setMode(String(v[0]))}>
          <ToggleGroupItem value="t3">T3 Code</ToggleGroupItem>
          <ToggleGroupItem value="sessions">Sessions</ToggleGroupItem>
        </ToggleGroup>
      )} />
      {summary && mode === 't3' ? <T3Overview summary={summary} /> : <SessionUsage projects={projects} onOpen={onOpen} />}
    </div>
  )
}

function SessionUsage({ projects, onOpen }: { projects: ProjectSummary[] | null; onOpen: (sessionId: string) => void }) {
  const { rows, error } = useUsage()
  const [span, setSpan] = useState('30')
  const [picked, setPicked] = useState('all')
  const [pickedApp, setApp] = useState<SessionApp | 'all'>('all')
  const project = projects?.find((p) => p.id === picked) ?? null
  const sessions = useMemo(() => new Map((projects ?? []).flatMap((p) => p.sessions).map((s) => [s.id, s])), [projects])
  const days = lastDays(Number(span))
  const hourly = span === '1'
  const hours = useMemo(() => (hourly ? lastHours(days[0]!) : days), [hourly, days])
  const from = days[0]!
  const apps = useMemo(() => new Set([...sessions.values()].map((s) => s.agent)), [sessions])
  const app = pickedApp !== 'all' && apps.has(pickedApp) ? pickedApp : 'all'
  const shown = useMemo(() => (rows ?? []).filter((r) => {
    const session = sessions.get(r.sessionId)
    return r.ts >= from && !!session && (!project || session.projectId === project.id) && (app === 'all' || session.agent === app)
  }), [rows, from, project, app, sessions])
  const total = sumTokens(shown.map((r) => r.tokens))
  const [sort, setSort] = useState('recent')
  const bySession = useMemo(() => perSession(shown, (id) => sessions.get(id)!.updatedAt, sort), [shown, sessions, sort])

  return (
    <>
      <TitleBarRow>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup aria-label="Time" variant="outline" size="sm" spacing={0} value={[span]} onValueChange={(v) => v[0] && setSpan(v[0] as string)}>
            {SPANS.map((n) => <ToggleGroupItem key={n} value={n}>{n === '1' ? 'Last day' : `${n} days`}</ToggleGroupItem>)}
          </ToggleGroup>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="max-w-56" />}><span className="truncate">{project?.name ?? 'All projects'}</span><ChevronDownIcon data-icon="inline-end" className="text-subtle" /></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuRadioGroup value={project?.id ?? 'all'} onValueChange={(v) => setPicked(v as string)}>
                <DropdownMenuRadioItem value="all" closeOnClick>All projects</DropdownMenuRadioItem>
                {projects?.map((p) => <DropdownMenuRadioItem key={p.id} value={p.id} closeOnClick><span className="truncate">{p.name}</span></DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          {apps.size > 1 && (
            <ToggleGroup aria-label="App" variant="outline" size="sm" spacing={0} value={[app]} onValueChange={(v) => v[0] && setApp(v[0] as SessionApp | 'all')}>
              <ToggleGroupItem value="all">All apps</ToggleGroupItem>
              {(Object.keys(APP_NAMES) as SessionApp[]).filter((id) => apps.has(id)).map((id) => <ToggleGroupItem key={id} value={id} className="gap-1.5"><AppLogo app={id} />{APP_NAMES[id]}</ToggleGroupItem>)}
            </ToggleGroup>
          )}
        </div>
      </TitleBarRow>
      <div className="scroll-area min-h-0 flex-1 border-t">
        <div className="w-full max-w-5xl px-5 pb-16 md:px-8">
          <div className="grid gap-x-12 gap-y-8 pt-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
            <section aria-label="Tokens used" className="min-w-0">
              <div className="flex flex-wrap gap-x-10 gap-y-2">
                <div>
                  <h2 className="text-sm text-muted-foreground">Tokens used</h2>
                  <p className="mt-0.5 text-2xl font-semibold tabular-nums">{rows ? tokenCount(usedTokens(total)) : '—'}</p>
                </div>
                <div>
                  <h2 className="text-sm text-muted-foreground">Estimated cost (USD)</h2>
                  <p className="mt-0.5 text-2xl font-semibold tabular-nums">{estimatedCost(total)}</p>
                </div>
              </div>
              <p className="mt-1 text-sm text-muted-foreground tabular-nums">
                {error ? `The tokens could not be read. ${error}` : !rows ? <>&nbsp;</> : shown.length === 0 ? 'No token counts are available for these days.' : `${tokenCount(total.read)} input including cache writes, ${tokenCount(total.reused)} cached, ${tokenCount(total.written)} output.`}
              </p>
              <Days rows={shown} days={hours} unit={hourly ? 'hour' : 'day'} provider={(id) => sessions.get(id)!.agent} />
            </section>
            <div className="text-sm">
              <PlanLimitsSection agent={app === 'all' ? undefined : app} />
            </div>
          </div>
          {bySession.length > 0 && (
            <section aria-label="Sessions" className="pt-8">
              <div className={cn(COLUMNS, 'sticky top-0 z-10 border-b bg-background py-2 text-xs text-subtle')}>
                <span className="flex flex-wrap items-center gap-2">{count(bySession.length, 'session')}
                  <select aria-label="Sort sessions" className="bg-background text-foreground" value={sort} onChange={(e) => setSort(e.target.value)}>
                    <option value="recent">Last activity</option><option value="cost">Highest cost</option>
                  </select>
                </span>
                <span className="hidden text-right lg:block">Requests</span>
                <span className="hidden text-right lg:block">Input</span>
                <span className="hidden text-right lg:block">Cached</span>
                <span className="hidden text-right lg:block">Output</span>
                <span className="text-right">Used</span>
                <span className="text-right">Est. cost</span>
              </div>
              <ul className="pt-2">
                {bySession.map(({ sessionId, requests, tokens, models }) => {
                  const session = sessions.get(sessionId)!
                  const primary = models[0] ? formatModelName(models[0]) : null
                  const modelLabel = primary ? (models.length > 1 ? `${primary} +${models.length - 1}` : primary) : null
                  return (
                    <li key={sessionId} className="-mx-3">
                      <button type="button" onClick={() => onOpen(sessionId)} className={cn(COLUMNS, 'w-full items-baseline rounded-lg px-3 py-2 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset')}>
                        <span className="flex min-w-0 items-baseline gap-2">
                          {session.agent !== 'claude' && <AppLogo app={session.agent} className="self-center" />}
                          <span className="truncate text-base font-medium">{session.title}</span>
                          {!project && <span className="max-w-[30%] shrink-0 truncate text-muted-foreground">{session.projectName}</span>}
                          {modelLabel && (
                            <span title={models.map(formatModelName).join(', ')} className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground sm:inline-block">
                              {modelLabel}
                            </span>
                          )}
                        </span>
                        <span className="hidden text-right text-muted-foreground tabular-nums lg:block">{whole(requests)}</span>
                        <span className="hidden text-right text-muted-foreground tabular-nums lg:block">{tokenCount(tokens.read)}</span>
                        <span className="hidden text-right text-muted-foreground tabular-nums lg:block">{tokenCount(tokens.reused)}</span>
                        <span className="hidden text-right text-muted-foreground tabular-nums lg:block">{tokenCount(tokens.written)}</span>
                        <span className="text-right font-medium tabular-nums">{tokenCount(usedTokens(tokens))}</span>
                        <span className="text-right font-medium tabular-nums" title={tokens.pricedTokens ? `Priced ${whole(tokens.pricedTokens)} of ${whole(usedTokens(tokens))} tokens` : 'No matching rate available'}>{estimatedCost(tokens)}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
              <p className="pt-4 text-xs text-subtle">Estimates use standard model rates for input, cache reads, cache writes and output. Your subscription or bill may differ. * Partial estimate. A dash means pricing is unavailable.</p>
              <p className="pt-2 text-xs text-subtle">Totals include cache reads. Missing usage records are excluded.</p>
            </section>
          )}
        </div>
      </div>
    </>
  )
}
