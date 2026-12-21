import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ChartNoAxesColumnIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { LABEL_META } from '@/lib/change-types'
import { count, range, time, whole } from '@/lib/format'
import { roughTime, sessionFacts, type SessionFacts } from '@/lib/session-facts'
import { cn } from '@/lib/utils'
import type { EntrySummary, Label } from '@shared/types'

interface SummaryProps {
  theme: 'daylight' | 'tiles'
  entries: EntrySummary[]
  fileCount: number
  onRequest: (seq: number) => void
}

interface LookProps {
  facts: SessionFacts
  files: number
  /** Opens the requests with unresolved errors, one after the other. */
  onTrouble: () => void
}

/** The session at a glance, above its timeline. Left out of short windows, where the timeline needs the room. */
export function Summary({ theme, entries, fileCount, onRequest }: SummaryProps) {
  const facts = useMemo(() => sessionFacts(entries), [entries])
  const next = useRef(0)
  if (!facts) return null
  const onTrouble = () => onRequest(facts.troubled[next.current++ % facts.troubled.length]!)
  const Look = theme === 'tiles' ? Tiles : Matcha
  return (
    <section aria-label="Session summary" className="@container pb-1 short:hidden">
      <Look facts={facts} files={fileCount} onTrouble={onTrouble} />
    </section>
  )
}

const day = (ts: number) => {
  const parts = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(ts)
  const weekday = parts.find((p) => p.type === 'weekday')!.value
  return { weekday, date: new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(ts) }
}

const errorText = (n: number) => (n ? count(n, 'unresolved error') : 'No unresolved errors')

function Tiles({ facts, files, onTrouble }: LookProps) {
  const last = day(facts.to)
  const errors = <Big><span className={facts.errors ? 'text-destructive' : undefined}>{whole(facts.errors)}</span> {facts.errors === 1 ? 'error' : 'errors'}</Big>
  return (
    <div className="grid h-38 grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-2 text-background tabular-nums @lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_minmax(0,1.5fr)] @3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.6fr)]">
      <Tile className="flex-col justify-between bg-tone-build">
        <span className="truncate text-base">{range(facts.from, facts.to)}</span>
        <span className="text-[4.25rem] leading-none tracking-tighter">{whole(facts.requests)}</span>
        <span className="truncate text-base">{facts.requests === 1 ? 'request' : 'requests'}{facts.days > 1 && ` in ${facts.days} days`}</span>
      </Tile>
      <Stack className="hidden @3xl:flex">
        <Tile className="items-center bg-tone-fix text-[1.4rem]/6.5 tracking-tight"><span className="truncate">{last.weekday}<br />{last.date}</span></Tile>
        <Tile className="bg-foreground"><Big>{count(files, 'file')}</Big></Tile>
      </Stack>
      <Stack className="hidden @lg:flex">
        <Tile className="bg-button"><Big size={2.5}>{whole(facts.lines)}</Big></Tile>
        <Tile dark><Big>{facts.lines === 1 ? 'line written' : 'lines written'}</Big></Tile>
      </Stack>
      <Stack>
        <Tile dark className="items-center justify-between py-0 pr-2">
          <span className="text-base leading-5">Last at<br />{time(facts.to)}</span>
          <Dial at={facts.to} />
        </Tile>
        <div className="flex min-h-0 flex-1 gap-2">
          <Tile className="hidden rounded-full bg-tone-look px-3 @lg:flex" title="Time spent on your requests"><Big>{roughTime(facts.worked)}</Big></Tile>
          {facts.errors ? (
            <button type="button" onClick={onTrouble} title="Show the request" aria-label={`${errorText(facts.errors)}. Show the request.`} className={cn(TILE, DARK, 'px-3 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98]')}>{errors}</button>
          ) : (
            <Tile dark className="px-3">{errors}</Tile>
          )}
        </div>
      </Stack>
    </div>
  )
}

const TILE = 'flex min-h-0 min-w-0 flex-1 rounded-[1.25rem] px-4 py-3'
const DARK = 'bg-card text-foreground inset-ring-[1.5px] inset-ring-input'

function Tile({ dark, className, title, children }: { dark?: boolean; className?: string; title?: string; children: ReactNode }) {
  return <div title={title} className={cn(TILE, dark && DARK, className)}>{children}</div>
}

const Stack = ({ className, children }: { className?: string; children: ReactNode }) => <div className={cn('flex min-w-0 flex-col gap-2', className)}>{children}</div>

/** Centred text that gets smaller when a long number would not fit its tile. */
function Big({ size = 1.5, children }: { size?: number; children: ReactNode }) {
  return (
    <span className="@container flex min-w-0 flex-1 items-center justify-center">
      <span className="fit-text leading-none tracking-tight whitespace-nowrap" style={{ '--size': `${size}rem`, '--letters': letters(children) } as CSSProperties}>{children}</span>
    </span>
  )
}

function letters(node: ReactNode): number {
  if (Array.isArray(node)) return node.reduce<number>((n, child) => n + letters(child), 0)
  if (typeof node === 'string' || typeof node === 'number') return String(node).length
  return node && typeof node === 'object' && 'props' in node ? letters((node.props as { children?: ReactNode }).children) : 0
}

function Dial({ at }: { at: number }) {
  const when = new Date(at)
  const minutes = when.getMinutes()
  const hand = (turn: number, y: number, width: number) => <line x1="50" y1="50" x2="50" y2={y} strokeWidth={width} strokeLinecap="round" transform={`rotate(${turn} 50 50)`} />
  return (
    <svg aria-hidden viewBox="0 0 100 100" className="size-14 shrink-0">
      <circle cx="50" cy="50" r="50" className="fill-foreground" />
      <g className="stroke-background">
        {Array.from({ length: 60 }, (_, i) => <line key={i} x1="50" y1="5" x2="50" y2={i % 5 ? 9 : 14} strokeWidth={i % 5 ? 1 : 2.5} opacity={i % 5 ? 0.5 : 1} transform={`rotate(${i * 6} 50 50)`} />)}
      </g>
      <g className="stroke-button">
        {hand((when.getHours() % 12) * 30 + minutes / 2, 27, 5.5)}
        {hand(minutes * 6, 15, 4)}
        <circle cx="50" cy="50" r="3" className="fill-button" />
      </g>
    </svg>
  )
}

const WORDS: Record<Label, [string, string]> = {
  new: ['new feature', 'new features'],
  design: ['design change', 'design changes'],
  fixed: ['fix', 'fixes'],
  discussion: ['discussion', 'discussions'],
  other: ['other', 'other'],
}

function Matcha({ facts, files, onTrouble }: LookProps) {
  const [open, setOpen] = useState(false)
  const pill = 'shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap'
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-3 tabular-nums">
      <p className="leading-none whitespace-nowrap">
        <span className="text-5xl font-extrabold tracking-tighter @2xl:text-[3.5rem]/none">{whole(facts.requests)}</span>
        <span className="ml-2 text-lg text-muted-foreground">{facts.requests === 1 ? 'request' : 'requests'}</span>
      </p>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={<Button variant="ghost" size="sm" className="ml-auto gap-1.5 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground" />}>
          <ChartNoAxesColumnIcon />
          Details
          {facts.errors > 0 && <span aria-label={errorText(facts.errors)} title={errorText(facts.errors)} className="size-1.5 rounded-full bg-removed" />}
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6} className="details-pop w-[22rem] gap-0 rounded-xl p-3.5 tabular-nums">
          <div className="flex items-center justify-between gap-3">
            <p className="truncate text-xs text-muted-foreground">
              <b className="font-semibold text-foreground">{whole(facts.lines)}</b> {facts.lines === 1 ? 'line' : 'lines'} written in <b className="font-semibold text-foreground">{whole(files)}</b> {files === 1 ? 'file' : 'files'}
            </p>
            {facts.errors ? (
              <button type="button" onClick={() => { setOpen(false); onTrouble() }} title="Show the request" aria-label={`${errorText(facts.errors)}. Show the request.`} className={cn(pill, 'bg-removed-soft text-removed outline-none hover:bg-[color-mix(in_oklab,var(--removed-soft),var(--removed)_12%)] focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98]')}>{errorText(facts.errors)}</button>
            ) : (
              <span className={cn(pill, 'bg-added-soft text-added')}>{errorText(0)}</span>
            )}
          </div>
          <div data-mix aria-hidden className="details-bar mt-3 flex h-1.75 gap-0.5 overflow-hidden rounded-full">
            {facts.mix.map(({ label, count }) => <span key={label} className={LABEL_META[label].bar} style={{ flex: count }} />)}
          </div>
          <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
            {facts.mix.map(({ label, count }, i) => (
              <li key={label} data-mix className="details-item flex items-center gap-1.5 whitespace-nowrap" style={{ '--i': i } as CSSProperties}>
                <span aria-hidden className={cn('size-1.5 rounded-full', LABEL_META[label].bar)} />
                <span><b className="text-sm font-bold tracking-tight text-foreground">{whole(count)}</b> {WORDS[label][count === 1 ? 0 : 1]}</span>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  )
}
