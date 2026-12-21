import { memo } from 'react'
import { AppLogo } from '@/components/app-logo'
import { ArrowUpRightIcon, ChevronRightIcon, ImageIcon, SquareTerminalIcon, TriangleAlertIcon } from 'lucide-react'
import { Spinner } from '@/components/ui/spinner'
import { Marked } from '@/components/marked'
import { Counts, EntryDetails, KindMark } from '@/components/session/entry-details'
import { KeptIn } from '@/hooks/use-kept'
import { LABEL_META } from '@/lib/change-types'
import { count, duration, fullDate, middleTruncate, requestTitle, splitPath, time, tokenCount } from '@/lib/format'
import { cn } from '@/lib/utils'
import { FIELD_LABEL, isMarked, markTerms } from '@shared/search'
import { usedTokens } from '@shared/usage'
import { APP_NAMES, type EntrySummary, type ProjectEntry, type SearchHit, type SessionSummary } from '@shared/types'

export interface EntrySource {
  entry: ProjectEntry
  session?: SessionSummary
  onOpen: (sessionId: string, entryId: string) => void
}

interface EntryProps {
  source?: EntrySource
  entry: EntrySummary
  open: boolean
  focused: boolean
  arrived: boolean
  first: boolean
  last: boolean
  onToggle: (id: string) => void
  onRequest?: (seq: number) => void
  /** Set when this request matches the words being found on the page. */
  find?: SearchHit
  terms?: string[]
  /** The match the page is on. */
  current?: boolean
}

export const Entry = memo(function Entry({ entry, source, open, focused, arrived, first, last, onToggle, onRequest, find, terms, current }: EntryProps) {
  const original = source ? { ...entry, id: source.entry.sourceId, seq: source.entry.sourceSeq } : entry
  const follow = async (seq: number) => {
    if (!source) return onRequest?.(seq)
    const target = (await window.buildlog.listEntries(entry.sessionId)).find((item) => item.seq === seq)
    if (target) source.onOpen(entry.sessionId, target.id)
  }
  // "/compact" and friends changed a setting, not the project. One quiet line is enough.
  if (!entry.counted && entry.kind === 'command')
    return (
      <div data-entry={entry.id} className="grid grid-cols-[var(--time-column)_1.5rem_minmax(0,1fr)] text-xs text-subtle">
        <time className="pr-3 text-right tabular-nums">{time(entry.ts)}</time>
        <Spine first={first} last={last}><span className="size-1.5 rounded-full bg-border" /></Spine>
        <p className="truncate pb-6 pl-3">You ran <span className="font-mono">{entry.prompt}</span></p>
      </div>
    )

  const { icon: TypeIcon, name, text } = LABEL_META[entry.label]
  const hidden = entry.fileCount - Math.min(3, entry.files.length)
  const working = entry.status === 'working'
  const { skill, title } = requestTitle(entry)
  const Icon = entry.kind === 'shell' ? SquareTerminalIcon : TypeIcon
  const shownTitle = title || 'Sent an image'
  const reply = entry.summary || (working ? 'Agent is working on this.' : entry.status === 'interrupted' ? 'You stopped this before Agent made any changes.' : entry.kind === 'shell' ? 'Run by you. Agent did not act on it.' : 'No reply was recorded.')
  const markedTitle = find && terms ? markTerms(shownTitle, terms) : null
  const markedReply = find && terms && entry.summary ? markTerms(reply, terms) : null
  // The words may be further into the request, deeper in Claude's reply, or in a file. Say where, with the words around them.
  const elsewhere = find && !(markedTitle && isMarked(markedTitle)) && !(markedReply && isMarked(markedReply)) ? find : null

  return (
    <article data-entry={entry.id} aria-label={`Request ${entry.seq}`} className="grid grid-cols-[var(--time-column)_1.5rem_minmax(0,1fr)]">
      <div className="flex flex-col items-end pt-2.5 pr-3">
        <time dateTime={new Date(entry.ts).toISOString()} title={fullDate(entry.ts)} className="text-sm leading-5 text-muted-foreground tabular-nums">{time(entry.ts)}</time>
        <span className="text-xs text-subtle tabular-nums">#{entry.seq}</span>
      </div>
      <Spine first={first} last={last}>
        <span data-entry-mark className={cn('mt-2 grid size-6 place-items-center rounded-full border bg-background [&_svg]:size-3.5', working ? 'text-tone-ship' : text)}>
          {working ? <Spinner /> : <Icon aria-hidden />}
        </span>
      </Spine>
      <div className="min-w-0 pb-5 pl-1">
        <div data-current-match={current || undefined} className={cn('rounded-lg transition-colors duration-100', current ? 'bg-mark/30 ring-1 ring-mark' : open ? 'bg-transparent' : 'hover:bg-muted/60', (focused || arrived) && 'animate-arrive')}>
          {source?.session && (
            <button type="button" className="mx-2 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-sm pt-2 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => source.onOpen(entry.sessionId, original.id)} title={`Open ${source.session.title} at request #${original.seq}`}>
              <AppLogo app={source.session.agent} />
              <span className="shrink-0 font-medium">{APP_NAMES[source.session.agent]}</span>
              <span aria-hidden>·</span>
              <span className="truncate">{source.session.title}</span>
              <span className="shrink-0 tabular-nums">#{original.seq}</span>
              <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden />
            </button>
          )}
          <button type="button" data-entry-button={entry.id} aria-expanded={open} onClick={() => onToggle(entry.id)} className="group/head block w-full rounded-lg px-2 pt-2 pb-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <span className="flex items-start gap-3">
              <h3 dir="auto" className={cn('line-clamp-2 min-w-0 flex-1 text-base font-medium wrap-break-word', entry.rewound && 'text-muted-foreground line-through decoration-subtle/60', entry.kind === 'shell' && 'font-mono text-sm font-normal leading-5.5')}>
                {entry.kind === 'shell' && <span className="text-subtle">! </span>}
                {skill && <span className="mr-2 font-mono text-xs font-normal text-subtle">{skill}</span>}
                {markedTitle ? <Marked text={markedTitle} /> : shownTitle}
              </h3>
              <ChevronRightIcon aria-hidden className={cn('mt-1 size-4 shrink-0 text-subtle opacity-0 transition-[transform,opacity] duration-150 ease-out group-hover/head:opacity-100 group-focus-visible/head:opacity-100', open && 'rotate-90 opacity-100')} />
            </span>
            <span dir="auto" className={cn('mt-1 block max-w-[46rem] text-sm wrap-break-word', !open && 'line-clamp-3', entry.status === 'failed' ? 'text-destructive' : working ? 'animate-shimmer w-fit' : 'text-muted-foreground')}>
              {markedReply ? <Marked text={markedReply} /> : reply}
            </span>
            {elsewhere && (
              <span dir="auto" className={cn('mt-1.5 block max-w-[46rem] text-sm text-muted-foreground', elsewhere.field === 'file' || elsewhere.field === 'command' ? 'truncate font-mono text-xs leading-5' : 'line-clamp-2')}>
                <span className="mr-1.5 font-sans text-xs text-subtle">{FIELD_LABEL[elsewhere.field]}</span>
                <Marked text={elsewhere.snippet} />
              </span>
            )}
            <span className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtle empty:hidden">
              {/* Until something has happened there is nothing to name. */}
              {!(working && entry.label === 'discussion') && <span className={cn('font-medium', text)}>{name}</span>}
              {working && <span className="text-tone-ship">Working now</span>}
              {entry.status === 'interrupted' && <span className="text-tone-fix">Stopped early</span>}
              {entry.status === 'failed' && <span className="text-destructive">Failed</span>}
              {entry.rewound && <span className="text-tone-fix">Rewound later</span>}
              {entry.queued && <span>Sent while the assistant was working</span>}
              {entry.imageCount > 0 && <span className="inline-flex items-center gap-1"><ImageIcon className="size-3" />{count(entry.imageCount, 'image')}</span>}
              {!open && entry.files.slice(0, 3).map((f) => (
                <span key={f.displayPath} title={f.displayPath} className="inline-flex max-w-56 items-baseline gap-1 text-muted-foreground"><KindMark kind={f.kind} /><span className="truncate font-mono">{middleTruncate(splitPath(f.displayPath).base, 28)}</span></span>
              ))}
              {!open && hidden > 0 && <span>{hidden} more {hidden === 1 ? 'file' : 'files'}</span>}
              {open && entry.fileCount > 0 && <span>{count(entry.fileCount, 'file')}</span>}
              <Counts additions={entry.additions} deletions={entry.deletions} />
              {entry.unresolvedErrorCount > 0 && <span className="inline-flex items-center gap-1 text-tone-fix"><TriangleAlertIcon className="size-3" />{count(entry.unresolvedErrorCount, 'unresolved error')}</span>}
              {open && entry.endTs - entry.ts > 5_000 && <span>Took {duration(entry.endTs - entry.ts)}</span>}
              {entry.tokens && <span>{tokenCount(usedTokens(entry.tokens))} tokens{open && `: ${tokenCount(entry.tokens.read)} input, ${tokenCount(entry.tokens.reused)} cached, ${tokenCount(entry.tokens.written)} output`}</span>}
            </span>
          </button>
          {open && <div className="px-2"><KeptIn value={entry.id}><EntryDetails entry={original} onRequest={follow} /></KeptIn></div>}
        </div>
      </div>
    </article>
  )
})

function Spine({ first, last, children }: { first: boolean; last: boolean; children: React.ReactNode }) {
  return (
    <div className="relative flex justify-center">
      {!(first && last) && <span aria-hidden className={cn('absolute w-px bg-border', first ? 'top-5' : 'top-0', last ? 'h-5' : 'bottom-0')} />}
      <div className="relative">{children}</div>
    </div>
  )
}
