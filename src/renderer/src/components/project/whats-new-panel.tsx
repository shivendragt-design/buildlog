import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  GitCommitHorizontalIcon,
  GitPullRequestIcon,
  ListFilterIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareMinusIcon,
  XIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Markdown } from '@/components/markdown'
import { Message } from '@/components/home'
import { useWhatsNew } from '@/hooks/use-data'
import { ago, count, dayKey, dayLabel, fullDate, time, whole } from '@/lib/format'
import { LABEL_META, type LabelMeta } from '@/lib/change-types'
import { cn } from '@/lib/utils'
import { CHANGE_KINDS, type Change, type ChangeKind, type GitCommitNews, type ProjectNews, type ProjectSummary, type PullRequestNews } from '@shared/types'

const KIND_META: Record<ChangeKind, LabelMeta> = {
  new: LABEL_META.new,
  design: LABEL_META.design,
  fixed: LABEL_META.fixed,
  removed: { name: 'Removed', help: 'Things taken out', icon: SquareMinusIcon, text: 'text-tone-quiet', bar: 'bg-tone-quiet' },
}

type SourceFilter = 'all' | 'prs' | 'commits'

interface Place {
  query: string
  kinds: ChangeKind[]
  source: SourceFilter
  top: number
}
/** Opening a change leaves this page. Coming back finds the same place and filters. */
const places = new Map<string, Place>()

interface WhatsNewPanelProps {
  project: ProjectSummary
  onOpen: (sessionId: string, entryId?: string) => void
}

export function WhatsNewPanel({ project, onOpen }: WhatsNewPanelProps) {
  const { news, error, syncing, sync, loadMore } = useWhatsNew(project.id)
  if (!news) {
    if (error) return <Message title="What’s new could not be loaded" text={error} />
    return (
      <div className="flex w-full max-w-3xl flex-1 flex-col gap-4 border-t px-5 pt-16 md:px-8" aria-busy="true" aria-label="Loading what’s new">
        {['w-1/2', 'w-2/3', 'w-2/5'].map((width) => <Skeleton key={width} className={`h-5 ${width}`} />)}
      </div>
    )
  }
  if (news.mode === 'sessions') {
    if (!news.changes.length) {
      return <div className="flex-1 border-t"><Message title="Nothing new yet" text="New features, design changes and fixes from sessions are listed here." /></div>
    }
    return <WhatsNewSessions projectId={project.id} changes={news.changes} onOpen={onOpen} />
  }
  return <WhatsNewGit projectId={project.id} news={news} loadError={error} syncing={syncing} onSync={sync} onLoadMore={loadMore} onOpen={onOpen} />
}

function WhatsNewGit({
  projectId, news, loadError, syncing, onSync, onLoadMore, onOpen,
}: {
  projectId: string
  news: ProjectNews
  loadError: string | null
  syncing: boolean
  onSync: () => void
  onLoadMore: () => void
  onOpen: WhatsNewPanelProps['onOpen']
}) {
  const before = places.get(projectId)
  const scroller = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState(before?.query ?? '')
  const [kinds, setKinds] = useState<ChangeKind[]>(before?.kinds ?? [])
  const [source, setSource] = useState<SourceFilter>(before?.source ?? 'all')
  const remember = (patch: Partial<Place>) => places.set(projectId, { query, kinds, source, top: 0, ...patch })

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = places.get(projectId)?.top ?? 0
  }, [projectId])

  const filter = (next: { query?: string; kinds?: ChangeKind[]; source?: SourceFilter }) => {
    if (next.query !== undefined) setQuery(next.query)
    if (next.kinds) setKinds(next.kinds)
    if (next.source) setSource(next.source)
    remember(next)
    if (scroller.current) scroller.current.scrollTop = 0
  }
  const clear = () => filter({ query: '', kinds: [], source: 'all' })

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== 'f') return
      event.preventDefault()
      search.current?.focus()
      search.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  type TimelineItem =
    | { type: 'pr'; ts: number; kind: ChangeKind; pr: PullRequestNews }
    | { type: 'commit'; ts: number; kind: ChangeKind; commit: GitCommitNews }

  const allItems = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [
      ...news.prs.map((pr): TimelineItem => ({ type: 'pr', ts: pr.ts, kind: pr.kind, pr })),
      ...news.commits.map((commit): TimelineItem => ({ type: 'commit', ts: commit.ts, kind: commit.kind, commit })),
    ]
    return items.sort((a, b) => b.ts - a.ts)
  }, [news.prs, news.commits])

  const counts = useMemo(() => {
    const map = new Map<ChangeKind, number>()
    for (const item of allItems) {
      if (source === 'prs' && item.type !== 'pr') continue
      if (source === 'commits' && item.type !== 'commit') continue
      map.set(item.kind, (map.get(item.kind) ?? 0) + 1)
    }
    return map
  }, [allItems, source])

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = allItems.filter((item) => {
    if (source === 'prs' && item.type !== 'pr') return false
    if (source === 'commits' && item.type !== 'commit') return false
    if (kinds.length && !kinds.includes(item.kind)) return false
    if (!words.length) return true
    const haystack = item.type === 'pr'
      ? `#${item.pr.number} ${item.pr.title} ${item.pr.body} ${item.pr.author} ${item.pr.headBranch} ${item.pr.commits.map((c) => `${c.shortHash} ${c.subject} ${c.files.join(' ')}`).join(' ')}`.toLowerCase()
      : `${item.commit.shortHash} ${item.commit.subject} ${item.commit.body} ${item.commit.author} ${item.commit.files.join(' ')}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })

  const filtering = kinds.length > 0 || words.length > 0 || source !== 'all'
  const days = new Map<string, TimelineItem[]>()
  for (const item of shown) days.set(dayKey(item.ts), [...(days.get(dayKey(item.ts)) ?? []), item])

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t">
      <div className="scroll-area-header shrink-0 border-b">
        <div className="flex min-h-11 w-full max-w-4xl flex-wrap items-center gap-2 px-5 py-1.5 md:px-8">
          <InputGroup className="h-7 w-44 shrink-0">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput
              ref={search}
              value={query}
              aria-label="Search changes"
              placeholder="Search PRs & commits"
              onChange={(e) => filter({ query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                filter({ query: '' })
                e.currentTarget.blur()
              }}
            />
            {query && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => filter({ query: '' })}><XIcon /></InputGroupButton></InputGroupAddon>}
          </InputGroup>

          <ToggleGroup
            size="sm"
            spacing={1}
            value={[source]}
            onValueChange={(values) => {
              const next = (values.find((v) => v !== source) ?? values[0] ?? 'all') as SourceFilter
              filter({ source: next })
            }}
            aria-label="Filter by source"
          >
            <ToggleGroupItem value="all" className="px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
              All
            </ToggleGroupItem>
            <ToggleGroupItem value="prs" className="gap-1 px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
              <GitPullRequestIcon className="size-3.5" />
              PRs
              <span className="text-subtle tabular-nums">{whole(news.prs.length)}</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="commits" className="gap-1 px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
              <GitCommitHorizontalIcon className="size-3.5" />
              Commits
              <span className="text-subtle tabular-nums">{whole(news.commits.length)}</span>
            </ToggleGroupItem>
          </ToggleGroup>

          <div className="no-scrollbar min-w-0 flex-1 scroll-fade-e scroll-fade-e-8 overflow-x-auto">
            <ToggleGroup multiple size="sm" spacing={1} value={kinds} onValueChange={(value) => filter({ kinds: value as ChangeKind[] })} aria-label="Filter by kind of change">
              {CHANGE_KINDS.filter((kind) => counts.has(kind)).map((kind) => {
                const { icon: Icon, name, text, help } = KIND_META[kind]
                return (
                  <ToggleGroupItem key={kind} value={kind} title={help} className="gap-1.5 px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
                    <Icon data-icon="inline-start" className={kinds.includes(kind) ? text : undefined} />
                    {name}
                    <span className="text-subtle tabular-nums">{counts.get(kind)}</span>
                  </ToggleGroupItem>
                )
              })}
            </ToggleGroup>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {news.fetchedAt !== null && (
              <span className="hidden text-xs text-muted-foreground sm:inline" title={fullDate(news.fetchedAt)}>
                PRs synced {ago(news.fetchedAt)}
              </span>
            )}
            <Button size="xs" variant="outline" className="gap-1.5" onClick={onSync} disabled={syncing}>
              <RefreshCwIcon className={cn('size-3.5', syncing && 'animate-spin')} />
              {syncing ? 'Syncing…' : 'Sync PRs'}
            </Button>
          </div>
        </div>
      </div>

      <div ref={scroller} onScroll={(e) => remember({ top: e.currentTarget.scrollTop })} className="scroll-area min-h-0 flex-1">
        <div className="@container w-full max-w-4xl has-[>[data-slot=empty]]:max-w-none px-5 pb-24 md:px-8">
          {(loadError || news.prError) && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <span>{loadError ?? news.prError}</span>
              <Button size="xs" variant="ghost" onClick={onSync} disabled={syncing}>Retry</Button>
            </div>
          )}

          {!allItems.length && !syncing && (
            <Empty className="min-h-80">
              <EmptyHeader>
                <EmptyMedia variant="icon"><GitCommitHorizontalIcon /></EmptyMedia>
                <EmptyTitle>No commits or pull requests yet</EmptyTitle>
                <EmptyDescription>Commit history for this repository will appear here, and you can sync pull requests from GitHub.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button variant="outline" size="sm" onClick={onSync}>Sync PRs</Button>
              </EmptyContent>
            </Empty>
          )}

          {filtering && allItems.length > 0 && shown.length > 0 && (
            <p className="flex items-center gap-2 pt-3 text-sm text-muted-foreground">
              Showing {whole(shown.length)} of {count(allItems.length, 'entry', 'entries')}
              <Button variant="link" size="xs" className="px-0 text-link" onClick={clear}>Clear filters</Button>
            </p>
          )}

          {allItems.length > 0 && shown.length === 0 && (
            <Empty className="min-h-80">
              <EmptyHeader>
                <EmptyMedia variant="icon"><ListFilterIcon /></EmptyMedia>
                <EmptyTitle>No matching changes</EmptyTitle>
                <EmptyDescription>{words.length ? `Nothing matches “${query.trim()}”.` : 'No commits or pull requests match these filters.'}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent><Button variant="outline" size="sm" onClick={clear}>Clear filters</Button></EmptyContent>
            </Empty>
          )}

          {[...days].map(([key, items]) => (
            <section key={key} aria-label={dayLabel(items[0]!.ts)}>
              <h2 className="sticky top-0 z-10 -mx-2 bg-background px-2 pt-5 pb-2 text-base font-semibold">{dayLabel(items[0]!.ts)}</h2>
              <div className="flex flex-col gap-2">
                {items.map((item) =>
                  item.type === 'pr'
                    ? <PrCard key={`pr:${item.pr.number}`} pr={item.pr} onOpen={onOpen} />
                    : <CommitCard key={`c:${item.commit.hash}`} commit={item.commit} onOpen={onOpen} />
                )}
              </div>
            </section>
          ))}
          {news.hasMore && (
            <div className="pt-5">
              <Button variant="outline" size="sm" onClick={onLoadMore}>Show more commits</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function PrCard({ pr, onOpen }: { pr: PullRequestNews; onOpen: WhatsNewPanelProps['onOpen'] }) {
  const kind = KIND_META[pr.kind]
  const stateLabel = pr.isDraft ? 'Draft' : pr.state === 'MERGED' ? 'Merged' : pr.state === 'CLOSED' ? 'Closed' : 'Open'
  const stateStyle = pr.state === 'MERGED'
    ? 'bg-added-soft text-added border-added/25'
    : pr.state === 'OPEN'
      ? 'bg-primary/10 text-primary border-primary/25'
      : 'bg-muted text-muted-foreground border-border'

  const cleanBody = pr.body
    .split('\n')
    .filter((l) => !l.trim().startsWith('<!--') && !l.trim().startsWith('🤖'))
    .join('\n')
    .trim()
  const hasDetails = Boolean(cleanBody) || pr.commits.length > 0

  return (
    <div className="rounded-lg border bg-card/60 px-3.5 py-2.5">
      <div className="flex flex-wrap items-start gap-2">
        <span className={cn('mt-0.5 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', stateStyle)}>
          <GitPullRequestIcon className="size-3" />
          {stateLabel}
        </span>
        <span className="mt-0.5 font-mono text-xs text-muted-foreground">#{pr.number}</span>
        <span className="min-w-0 flex-1 text-sm leading-6 font-medium wrap-break-word">{pr.title}</span>
        <span className={cn('mt-1 text-xs font-medium', kind.text)}>{kind.name}</span>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {pr.headBranch && pr.baseBranch && (
          <span className="font-mono text-[11px]">{pr.headBranch} → {pr.baseBranch}</span>
        )}
        {pr.author && <span>by {pr.author}</span>}
        <span title={fullDate(pr.ts)}>{time(pr.ts)}</span>
        {(pr.additions > 0 || pr.deletions > 0) && (
          <span className="tabular-nums">
            <span className="text-added">+{whole(pr.additions)}</span>{' '}
            <span className="text-removed">−{whole(pr.deletions)}</span>
            {pr.changedFiles > 0 ? ` · ${count(pr.changedFiles, 'file')}` : ''}
          </span>
        )}
        {pr.commits.length > 0 && <span>{count(pr.commits.length, 'commit')}</span>}
        <span className="ml-auto flex items-center gap-3">
          {pr.sessionId && (
            <button
              type="button"
              onClick={() => onOpen(pr.sessionId!, pr.entryId ?? undefined)}
              className="rounded-sm text-xs font-medium text-foreground/80 underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              title={pr.sessionTitle ?? 'Open linked session'}
            >
              {pr.entryId ? 'Open request' : 'Open session'}
            </button>
          )}
          {pr.url && (
            <button
              type="button"
              onClick={() => window.open(pr.url, '_blank', 'noopener,noreferrer')}
              className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              GitHub
              <ExternalLinkIcon className="size-3" />
            </button>
          )}
        </span>
      </div>

      {hasDetails && (
        <Collapsible className="mt-2">
          <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronDownIcon className="size-3.5 transition-transform duration-150 group-data-panel-open:rotate-180 motion-reduce:transition-none" />
            Details{pr.commits.length ? ` & ${count(pr.commits.length, 'commit')}` : ''}
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 flex flex-col gap-2.5 border-t pt-2.5 text-xs text-muted-foreground">
            {cleanBody && (
              <Markdown size="compact" className="text-foreground/85">{cleanBody}</Markdown>
            )}
            {pr.commits.length > 0 && (
              <ul className="flex flex-col gap-1.5">
                {pr.commits.map((c) => (
                  <li key={c.hash} className="flex flex-wrap items-baseline gap-2">
                    <span className="font-mono text-[11px] text-muted-foreground">{c.shortHash}</span>
                    <span className="min-w-0 flex-1 text-foreground/90 wrap-break-word">{c.subject}</span>
                    {c.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpen(c.sessionId!, c.entryId ?? undefined)}
                        className="text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                      >
                        {c.entryId ? 'Open request' : 'Open session'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
}

function CommitCard({ commit, onOpen }: { commit: GitCommitNews; onOpen: WhatsNewPanelProps['onOpen'] }) {
  const kind = KIND_META[commit.kind]
  const hasDetails = Boolean(commit.body || commit.files.length)
  const titleLine = (
    <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-2 text-left">
      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{commit.shortHash}</span>
      <span className="min-w-0 flex-1 text-sm leading-6 font-normal wrap-break-word">{commit.subject}</span>
      <span className={cn('text-xs font-medium', kind.text)}>{kind.name}</span>
      {(commit.additions > 0 || commit.deletions > 0) && (
        <span className="text-xs tabular-nums text-muted-foreground">
          <span className="text-added">+{whole(commit.additions)}</span>{' '}
          <span className="text-removed">−{whole(commit.deletions)}</span>
        </span>
      )}
      <span className="text-xs text-subtle" title={fullDate(commit.ts)}>{time(commit.ts)}</span>
    </div>
  )

  const sessionLink = commit.sessionId ? (
    <button
      type="button"
      title={commit.sessionTitle ?? 'Open linked session'}
      onClick={(e) => {
        e.stopPropagation()
        onOpen(commit.sessionId!, commit.entryId ?? undefined)
      }}
      className="shrink-0 rounded-sm text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {commit.entryId ? 'Open request' : 'Open session'}
    </button>
  ) : null

  if (!hasDetails) {
    return (
      <div className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-muted/50">
        {titleLine}
        {sessionLink}
      </div>
    )
  }

  return (
    <Collapsible className="rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/35">
      <div className="flex items-center gap-2">
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 text-left outline-none">
          {titleLine}
          <ChevronDownIcon className="size-4 shrink-0 text-subtle transition-transform duration-150 group-data-panel-open:rotate-180 motion-reduce:transition-none" />
        </CollapsibleTrigger>
        {sessionLink}
      </div>
      <CollapsibleContent className="pt-2 pl-2 text-xs text-muted-foreground">
        {commit.body && (
          <p className="mb-2 max-w-prose whitespace-pre-wrap leading-5 text-foreground/85 wrap-break-word">{commit.body}</p>
        )}
        {commit.files.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {commit.files.slice(0, 12).map((file) => (
              <span key={file} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{file}</span>
            ))}
            {commit.files.length > 12 && (
              <span className="px-1 py-0.5 text-[11px]">+{commit.files.length - 12} more</span>
            )}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

function WhatsNewSessions({ projectId, changes, onOpen }: { projectId: string; changes: Change[]; onOpen: WhatsNewPanelProps['onOpen'] }) {
  const before = places.get(projectId)
  const scroller = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState(before?.query ?? '')
  const [kinds, setKinds] = useState<ChangeKind[]>(before?.kinds ?? [])
  const remember = (patch: Partial<Place>) => places.set(projectId, { query, kinds, source: 'all', top: 0, ...patch })
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = places.get(projectId)?.top ?? 0
  }, [projectId])

  const filter = (next: { query?: string; kinds?: ChangeKind[] }) => {
    if (next.query !== undefined) setQuery(next.query)
    if (next.kinds) setKinds(next.kinds)
    remember(next)
    if (scroller.current) scroller.current.scrollTop = 0
  }
  const clear = () => filter({ query: '', kinds: [] })

  const counts = useMemo(() => {
    const map = new Map<ChangeKind, number>()
    for (const change of changes) map.set(change.kind, (map.get(change.kind) ?? 0) + 1)
    return map
  }, [changes])
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = changes.filter((c) => {
    if (kinds.length && !kinds.includes(c.kind)) return false
    const text = `${c.text} ${c.details.map((d) => `${d.title ?? ''} ${d.text}`).join(' ')} ${c.sessionTitle} ${c.files.join(' ')}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const filtering = kinds.length > 0 || words.length > 0
  const days = new Map<string, Change[]>()
  for (const change of shown) days.set(dayKey(change.ts), [...(days.get(dayKey(change.ts)) ?? []), change])

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t">
      <div className="scroll-area-header shrink-0 border-b">
        <div className="flex h-11 w-full max-w-3xl items-center gap-2 px-5 md:px-8">
          <InputGroup className="h-7 w-44 shrink-0">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput
              ref={search}
              value={query}
              aria-label="Search changes"
              placeholder="Search changes"
              onChange={(e) => filter({ query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                filter({ query: '' })
                e.currentTarget.blur()
              }}
            />
            {query && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => filter({ query: '' })}><XIcon /></InputGroupButton></InputGroupAddon>}
          </InputGroup>
          <div className="no-scrollbar min-w-0 flex-1 scroll-fade-e scroll-fade-e-8 overflow-x-auto">
            <ToggleGroup multiple size="sm" spacing={1} value={kinds} onValueChange={(value) => filter({ kinds: value as ChangeKind[] })} aria-label="Filter by kind of change">
              {CHANGE_KINDS.filter((kind) => counts.has(kind)).map((kind) => {
                const { icon: Icon, name, text, help } = KIND_META[kind]
                return (
                  <ToggleGroupItem key={kind} value={kind} title={help} className="gap-1.5 px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
                    <Icon data-icon="inline-start" className={kinds.includes(kind) ? text : undefined} />
                    {name}
                    <span className="text-subtle tabular-nums">{counts.get(kind)}</span>
                  </ToggleGroupItem>
                )
              })}
            </ToggleGroup>
          </div>
          <span className="ml-auto text-xs text-muted-foreground">Session summary (not a git repository)</span>
        </div>
      </div>

      <div ref={scroller} onScroll={(e) => remember({ top: e.currentTarget.scrollTop })} className="scroll-area min-h-0 flex-1">
        <div className="@container w-full max-w-3xl has-[>[data-slot=empty]]:max-w-none px-5 pb-24 md:px-8">
          {filtering && shown.length > 0 && (
            <p className="flex items-center gap-2 pt-3 text-sm text-muted-foreground">
              Showing {whole(shown.length)} of {count(changes.length, 'change')}
              <Button variant="link" size="xs" className="px-0 text-link" onClick={clear}>Clear filters</Button>
            </p>
          )}
          {shown.length === 0 && (
            <Empty className="min-h-80">
              <EmptyHeader>
                <EmptyMedia variant="icon"><ListFilterIcon /></EmptyMedia>
                <EmptyTitle>No matching changes</EmptyTitle>
                <EmptyDescription>{words.length ? `Nothing new matches “${query.trim()}”${kinds.length ? ' with these filters' : ''}.` : 'No change is of this kind.'}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent><Button variant="outline" size="sm" onClick={clear}>Clear filters</Button></EmptyContent>
            </Empty>
          )}
          {[...days].map(([key, day]) => (
            <section key={key} aria-label={dayLabel(day[0]!.ts)}>
              <h2 className="sticky top-0 z-10 -mx-2 bg-background px-2 pt-5 pb-2 text-base font-semibold">{dayLabel(day[0]!.ts)}</h2>
              {CHANGE_KINDS.map((kind) => {
                const group = day.filter((c) => c.kind === kind)
                return group.length > 0 && (
                  <div key={kind} className="grid grid-cols-[minmax(0,1fr)] pb-4 @lg:grid-cols-[5.5rem_minmax(0,1fr)]">
                    <h3 title={KIND_META[kind].help} className={cn('py-2 text-sm leading-6 font-medium', KIND_META[kind].text)}>{KIND_META[kind].name}</h3>
                    <ul>
                      {group.map((change) => <SessionChangeItem key={change.entryId} change={change} onOpen={onOpen} />)}
                    </ul>
                  </div>
                )
              })}
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}

function SessionChangeItem({ change, onOpen }: { change: Change; onOpen: WhatsNewPanelProps['onOpen'] }) {
  const { text, details } = change
  const title = <span className="min-w-0 flex-1 text-base leading-6 font-normal wrap-break-word">{text}</span>
  const source = (
    <button
      type="button"
      title={`${change.sessionTitle}, ${fullDate(change.ts)}`}
      onClick={() => onOpen(change.sessionId, change.entryId)}
      className="rounded-sm text-sm text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      Open the request
    </button>
  )
  if (!details.length) {
    return (
      <li className="flex items-baseline gap-4 py-2">
        {title}
        <span className="shrink-0">{source}</span>
      </li>
    )
  }
  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger className="group -mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-lg px-2 py-2 text-left outline-none transition-colors duration-100 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
          {title}
          <ChevronDownIcon className="mt-1 size-4 shrink-0 text-subtle transition-transform duration-150 group-data-panel-open:rotate-180 motion-reduce:transition-none" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="flex max-w-prose flex-col gap-2 pt-0.5 pr-7 pb-2 text-sm leading-5 text-muted-foreground">
            {details.map((detail) => (
              <li key={detail.text} className="wrap-break-word">
                {detail.title && <span className="font-medium text-foreground">{detail.title}. </span>}
                {detail.text}
              </li>
            ))}
            <li className="pt-1">{source}</li>
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}
