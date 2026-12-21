import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowDownToLineIcon, ArrowUpToLineIcon, CalendarIcon, ChevronDownIcon, ChevronUpIcon, ListFilterIcon, SearchIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Hint } from '@/components/hint'
import { Entry, type EntrySource } from '@/components/session/entry'
import { ROW_OFFSET, SessionStrip } from '@/components/session/strip'
import { Kept } from '@/hooks/use-kept'
import { useOwnPlace, usePlaced, usePlacedRef, type Place } from '@/hooks/use-place'
import { useRows } from '@/hooks/use-rows'
import { LABEL_META } from '@/lib/change-types'
import { count, dayKey, dayLabel, whole } from '@/lib/format'
import { cn } from '@/lib/utils'
import { searchTerms } from '@shared/search'
import { projectEntryId, LABELS, type EntrySummary, type Label, type SearchHit } from '@shared/types'

const Calendar = lazy(() => import('@/components/ui/calendar').then((m) => ({ default: m.Calendar })))

export interface JumpTarget {
  entryId: string
  /** Changes on every jump, so the same request can be opened twice. */
  nonce: number
  /** Words to find on the page, from a search across every session. */
  query?: string
}

interface TimelineProps {
  scopeId: string
  sources?: Map<string, EntrySource>
  entries: EntrySummary[]
  jump: JumpTarget | null
  onRequest?: (seq: number) => void
  /** Shown above the strip. */
  summary?: ReactNode
  /** Given by a page that takes the timeline away and brings it back, so it returns to the same point. */
  place?: Place
}

export function Timeline({ scopeId, sources, entries, jump, onRequest, summary, place: given }: TimelineProps) {
  const place = useOwnPlace(given)
  const scroller = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [open, setOpen] = usePlaced<ReadonlySet<string>>(place, 'open', () => new Set())
  const [labels, setLabels] = usePlaced<Label[]>(place, 'labels', () => [])
  const [query, setQuery] = usePlaced(place, 'query', () => '')
  const [found, setFound] = usePlaced<{ text: string; hits: SearchHit[] } | null>(place, 'found', () => null)
  /** The match the page is on. Every other match is highlighted too. */
  const [current, setCurrent] = usePlaced<string | null>(place, 'current', () => null)
  /** A request opened from the search across every session, to land on once its matches arrive. */
  const pending = usePlacedRef<string | null>(place, 'pending', () => null)
  /** The words the current match was picked for, so a live session's new requests do not move it. */
  const picked = usePlacedRef(place, 'picked', () => '')
  const [activeId, setActiveId] = usePlaced<string | null>(place, 'active', () => entries.at(-1)?.id ?? null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [calendar, setCalendar] = useState(false)
  const seen = usePlacedRef(place, 'seen', () => new Set(entries.map((e) => e.id)))
  const [unseen, setUnseen] = usePlaced(place, 'unseen', () => 0)

  const text = query.trim()
  const terms = useMemo(() => searchTerms(text), [text])
  const finding = terms.join('').length >= 2
  // Searching again when entries change keeps results right while a session is live.
  const project = !!sources
  const searchLabel = project ? 'Find in this project' : 'Find in this session'
  const revision = project ? entries : entries.length ? `${entries.length}:${entries.at(-1)!.endTs}` : ''
  useEffect(() => {
    if (!finding) {
      setFound(null)
      return
    }
    let stopped = false
    const timer = setTimeout(async () => {
      const hits = project ? await window.buildlog.searchProject(scopeId, text) : await window.buildlog.searchSession(scopeId, text)
      if (!stopped) setFound({ text, hits: project ? hits.map((hit) => ({ ...hit, entryId: projectEntryId(hit.sessionId, hit.entryId) })) : hits })
    }, 60)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [scopeId, project, text, finding, revision])

  const counts = useMemo(() => {
    const map = new Map<Label, number>()
    for (const { counted, label } of entries) if (counted) map.set(label, (map.get(label) ?? 0) + 1)
    return map
  }, [entries])
  // Only the type filters hide requests. A search finds on the page and leaves every request in place.
  const filtering = labels.length > 0
  const shown = useMemo(() => (filtering ? entries.filter((e) => e.counted && labels.includes(e.label)) : entries), [entries, filtering, labels])
  const shownIds = useMemo(() => new Set(shown.map((e) => e.id)), [shown])
  const hits = useMemo(() => {
    if (!finding || !found) return []
    const matches = found.hits.filter((h) => shownIds.has(h.entryId))
    if (sources) matches.sort((a, b) => sources.get(b.entryId)!.entry.seq - sources.get(a.entryId)!.entry.seq)
    return matches
  }, [finding, found, shownIds, sources])
  const finds = useMemo(() => new Map(hits.map((h) => [h.entryId, h])), [hits])
  const at = current ? hits.findIndex((h) => h.entryId === current) : -1
  const settled = finding && found?.text === text
  // New results start at the top, where the count is.
  const asked = useRef({ filtering, labels })
  useEffect(() => {
    const before = asked.current
    asked.current = { filtering, labels }
    // Coming back from another tab runs this again with nothing new asked.
    if (before.filtering === filtering && before.labels === labels) return
    if (filtering && scroller.current) scroller.current.scrollTop = 0
  }, [filtering, labels])
  const matching = useMemo(() => (finding ? new Set(finds.keys()) : filtering ? shownIds : null), [finding, finds, filtering, shownIds])
  const days = useMemo(() => {
    const groups: { key: string; label: string; entries: EntrySummary[] }[] = []
    // Newest first, so the latest request is always at the top.
    for (const entry of [...shown].reverse()) {
      const key = dayKey(entry.ts)
      if (groups.at(-1)?.key === key) groups.at(-1)!.entries.push(entry)
      else groups.push({ key, label: dayLabel(entry.ts), entries: [entry] })
    }
    return groups
  }, [shown])
  const groups = useMemo(() => days.map((day) => ({ key: day.key, ids: day.entries.map((e) => e.id) })), [days])
  // An open request holds what was opened inside it, and a focused one is still drawing attention to itself.
  const keep = useMemo(() => (focusedId ? new Set(open).add(focusedId) : open), [open, focusedId])
  const { pieces, bring, remember } = useRows({ scroller, list, groups, guess: 112, keep, memory: place.rows })

  const node = (id: string) => scroller.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`) ?? null

  /** Rows off screen only have an estimated height, so settle the position once they are laid out. */
  const scrollTo = useCallback((id: string) => {
    const place = () => {
      const target = bring(id, ROW_OFFSET)
      const box = scroller.current
      if (!target || !box) return
      box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - ROW_OFFSET
      remember()
    }
    place()
    requestAnimationFrame(() => {
      place()
      requestAnimationFrame(place)
    })
    setActiveId(id)
  }, [bring, remember])

  const clear = useCallback(() => {
    setLabels([])
    setQuery('')
  }, [])

  const goToMatch = useCallback(
    (id: string) => {
      setCurrent(id)
      requestAnimationFrame(() => scrollTo(id))
    },
    [scrollTo],
  )

  /** Down the page is older, the way the timeline reads. Both ends wrap around. */
  const step = (by: 1 | -1) => {
    if (!hits.length) return
    const next = at < 0 ? (by > 0 ? 0 : hits.length - 1) : (at + by + hits.length) % hits.length
    goToMatch(hits[next]!.entryId)
  }

  // New words land on their first match, or on the request opened from the search across every session.
  useEffect(() => {
    if (!found || found.text !== text) return
    const wanted = pending.current
    if (wanted && hits.some((h) => h.entryId === wanted)) {
      pending.current = null
      picked.current = found.text
      setCurrent(wanted)
      return
    }
    if (picked.current === found.text) return
    picked.current = found.text
    if (hits[0]) goToMatch(hits[0].entryId)
    else setCurrent(null)
  }, [found, text, hits, goToMatch])

  const handled = usePlacedRef(place, 'handled', () => 0)
  useEffect(() => {
    if (!jump || handled.current === jump.nonce || !entries.some((e) => e.id === jump.entryId)) return
    handled.current = jump.nonce
    setLabels([])
    setQuery(jump.query ?? '')
    pending.current = jump.query ? jump.entryId : null
    if (jump.query) setCurrent(jump.entryId)
    setOpen((current) => new Set(current).add(jump.entryId))
    setFocusedId(jump.entryId)
    requestAnimationFrame(() => scrollTo(jump.entryId))
  }, [jump, entries, scrollTo])

  const jumpTo = useCallback(
    (id: string) => {
      if (filtering && !shownIds.has(id)) setLabels([])
      requestAnimationFrame(() => scrollTo(id))
    },
    [filtering, shownIds, scrollTo],
  )

  /** Follows the pointer while the strip is dragged, at most once a frame. */
  const scrub = useRef<{ id: string; part: number } | null>(null)
  const scrubTo = useCallback((id: string, part: number) => {
    const waiting = scrub.current !== null
    scrub.current = { id, part }
    if (waiting) return
    const place = () => {
      const to = scrub.current
      const box = scroller.current
      const target = to && bring(to.id, ROW_OFFSET)
      if (!target || !box) return
      const { top, height } = target.getBoundingClientRect()
      box.scrollTop += top - box.getBoundingClientRect().top - ROW_OFFSET + height * to.part
      remember()
    }
    requestAnimationFrame(() => {
      place()
      // The rows just reached now have their real height.
      requestAnimationFrame(() => {
        place()
        scrub.current = null
      })
    })
  }, [bring, remember])

  const toggle = useCallback((id: string) => {
    setFocusedId(null)
    setOpen((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  // Which request is at the top of the view. Rows are in order, so halving the list is enough.
  const onScroll = useCallback(() => {
    const box = scroller.current
    if (!box) return
    const rows = box.querySelectorAll<HTMLElement>('[data-entry]')
    const top = box.getBoundingClientRect().top + 72
    let low = 0
    let high = rows.length - 1
    while (low < high) {
      const mid = (low + high) >> 1
      if (rows[mid]!.getBoundingClientRect().bottom < top) low = mid + 1
      else high = mid
    }
    setActiveId(rows[low]?.dataset.entry ?? null)
    if (box.scrollTop < 80) setUnseen(0)
  }, [])
  // A long scroll reaches rows that are only drawn a moment later.
  const follow = useRef<(() => void) | null>(null)
  useEffect(() => {
    onScroll()
    follow.current?.()
  }, [pieces, onScroll])

  useEffect(() => {
    const fresh = entries.filter((e) => !seen.current.has(e.id))
    if (!fresh.length) return
    for (const entry of fresh) setTimeout(() => seen.current.add(entry.id), 1_500)
    const box = scroller.current
    if (box && box.scrollTop > 400) setUnseen((n) => n + fresh.length)
  }, [entries])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'f') {
        event.preventDefault()
        search.current?.focus()
        search.current?.select()
        return
      }
      const target = event.target as HTMLElement
      if (event.metaKey || event.ctrlKey || event.altKey || target.closest('input, textarea, [role=dialog], [contenteditable]')) return
      // In the order they are shown: newest first.
      const rows = shown.filter((e) => e.counted || e.kind === 'shell').reverse()
      const from = focusedId ?? (target.dataset.entryButton || activeId)
      const at = rows.findIndex((e) => e.id === from)
      let next: EntrySummary | undefined
      if (event.key === 'j') next = rows[focusedId || target.dataset.entryButton ? Math.min(rows.length - 1, at + 1) : Math.max(0, at)]
      else if (event.key === 'k') next = rows[Math.max(0, at - 1)]
      else if (event.key === 'Home') next = rows[0]
      else if (event.key === 'End') next = rows.at(-1)
      if (!next) return
      event.preventDefault()
      setFocusedId(null)
      scrollTo(next.id)
      node(next.id)?.querySelector<HTMLElement>('[data-entry-button]')?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shown, focusedId, activeId, scrollTo])

  const first = entries[0]
  const latest = entries.at(-1)
  if (!first || !latest) return null
  const activeDays = new Map(entries.map((e) => [dayKey(e.ts), e.id] as const).reverse())
  const today = new Date(entries.find((e) => e.id === activeId)?.ts ?? first.ts)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* No scrollbar room here, so the right edge matches the header above. */}
      <div className="relative z-20 shrink-0 overflow-hidden border-b">
        <div className="flex w-full flex-col gap-2 pt-3 pr-4 pb-2.5 pl-5 md:pl-8">
          {summary}
          {entries.length > 2 && <SessionStrip entries={entries} matching={matching} activeId={activeId} scroller={scroller} follower={follow} onJump={jumpTo} onScrub={scrubTo} />}
          <div className="flex items-center gap-2">
            <InputGroup className={cn('h-7 shrink-0', finding ? 'w-72' : 'w-44 xl:w-52')}>
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput
                ref={search}
                value={query}
                aria-label={searchLabel}
                placeholder={searchLabel}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    step(e.shiftKey ? -1 : 1)
                  } else if (e.key === 'Escape') {
                    setQuery('')
                    e.currentTarget.blur()
                  }
                }}
              />
              {query && (
                <InputGroupAddon align="inline-end" className="gap-0.5">
                  {settled && (
                    <span aria-live="polite" className={cn('mr-1 text-xs whitespace-nowrap tabular-nums', hits.length ? 'text-muted-foreground' : 'text-tone-fix')}>
                      {!hits.length ? 'No matches' : at >= 0 ? `${at + 1} of ${hits.length}` : count(hits.length, 'match', 'matches')}
                    </span>
                  )}
                  {settled && hits.length > 0 && (
                    <>
                      <Hint label="Previous match" keys="Shift Return"><InputGroupButton size="icon-xs" aria-label="Previous match" onClick={() => step(-1)}><ChevronUpIcon /></InputGroupButton></Hint>
                      <Hint label="Next match" keys="Return"><InputGroupButton size="icon-xs" aria-label="Next match" onClick={() => step(1)}><ChevronDownIcon /></InputGroupButton></Hint>
                    </>
                  )}
                  <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => setQuery('')}><XIcon /></InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
            <div className="no-scrollbar min-w-0 flex-1 scroll-fade-e scroll-fade-e-8 overflow-x-auto">
              <ToggleGroup multiple size="sm" spacing={1} value={labels} onValueChange={(value) => setLabels(value as Label[])} aria-label="Filter by label">
                {LABELS.filter((l) => counts.has(l)).map((label) => {
                  const { icon: Icon, name, help, text } = LABEL_META[label]
                  return (
                    <Hint key={label} label={help}>
                      <ToggleGroupItem value={label} className="gap-1.5 px-2 text-xs font-normal text-muted-foreground aria-pressed:font-medium aria-pressed:text-foreground">
                        <Icon data-icon="inline-start" className={labels.includes(label) ? text : undefined} />
                        {name}
                        <span className="text-subtle tabular-nums">{counts.get(label)}</span>
                      </ToggleGroupItem>
                    </Hint>
                  )
                })}
              </ToggleGroup>
            </div>
            <div className="ml-auto flex shrink-0 items-center">
              {activeDays.size > 1 && (
                <Popover open={calendar} onOpenChange={setCalendar}>
                  <PopoverTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Go to a date" className="text-muted-foreground" />}><CalendarIcon /></PopoverTrigger>
                  <PopoverContent align="end" className="w-auto p-0">
                    <Suspense fallback={<div className="h-72 w-64" />}><Calendar
                      mode="single"
                      selected={today}
                      defaultMonth={today}
                      startMonth={new Date(first.ts)}
                      endMonth={new Date(latest.ts)}
                      disabled={(d: Date) => !activeDays.has(dayKey(d.getTime()))}
                      onSelect={(d: Date | undefined) => {
                        const id = d && activeDays.get(dayKey(d.getTime()))
                        if (id) jumpTo(id)
                        setCalendar(false)
                      }}
                    /></Suspense>
                  </PopoverContent>
                </Popover>
              )}
              <Hint label="Latest request" keys="Home"><Button variant="ghost" size="icon-sm" aria-label="Latest request" className="text-muted-foreground" onClick={() => jumpTo(latest.id)}><ArrowUpToLineIcon /></Button></Hint>
              <Hint label="First request" keys="End"><Button variant="ghost" size="icon-sm" aria-label="First request" className="text-muted-foreground" onClick={() => jumpTo(first.id)}><ArrowDownToLineIcon /></Button></Hint>
            </div>
          </div>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} className="scroll-area h-full [overflow-anchor:none]">
          <div className="w-full max-w-5xl has-[>[data-slot=empty]]:max-w-none px-5 pb-24 md:px-8">
            {filtering && shown.length > 0 && (
              <p className="flex items-center gap-2 pt-3 text-sm text-muted-foreground">
                Showing {whole(shown.length)} of {count(entries.filter((e) => e.counted).length, 'request')}
                <Button variant="link" size="xs" className="px-0 text-link" onClick={clear}>Clear filters</Button>
              </p>
            )}
            {shown.length === 0 && (
              <Empty className="min-h-80">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><ListFilterIcon /></EmptyMedia>
                  <EmptyTitle>No matching requests</EmptyTitle>
                  <EmptyDescription>No request has these types of change.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent><Button variant="outline" size="sm" onClick={clear}>Clear filters</Button></EmptyContent>
              </Empty>
            )}
            <Kept value={place.kept}>
              <div ref={list}>
                {pieces.map((piece) => {
                  if ('gap' in piece) return <div key={piece.key} aria-hidden style={{ height: piece.gap }} />
                  const day = days[piece.group]!
                  return (
                    <section key={day.key} aria-label={day.label}>
                      <h2 data-heading className="sticky top-0 z-10 -mx-2 bg-background px-2 pt-4 pb-2 text-sm font-semibold">{day.label}</h2>
                      {piece.parts.map((part, at) => {
                        if ('gap' in part) return <div key={`gap:${at}`} aria-hidden style={{ height: part.gap }} />
                        const entry = day.entries[part.row]!
                        return (
                          <div key={entry.id} data-placed={entry.id}>
                            <Entry
                              entry={entry}
                              source={sources?.get(entry.id)}
                              open={open.has(entry.id)}
                              focused={focusedId === entry.id}
                              arrived={!seen.current.has(entry.id)}
                              first={part.row === 0}
                              last={piece.group === days.length - 1 && part.row === day.entries.length - 1}
                              onToggle={toggle}
                              onRequest={onRequest}
                              find={finds.get(entry.id)}
                              terms={finds.has(entry.id) ? terms : undefined}
                              current={current === entry.id && finds.has(entry.id)}
                            />
                          </div>
                        )
                      })}
                    </section>
                  )
                })}
              </div>
            </Kept>
          </div>
        </div>
        {unseen > 0 && (
          <Button size="sm" variant="outline" className="animate-reveal absolute top-12 left-[min(50%,32rem)] -translate-x-1/2 shadow-md" onClick={() => jumpTo(latest.id)}>
            <ArrowUpToLineIcon data-icon="inline-start" />
            {count(unseen, 'new request')}
          </Button>
        )}
      </div>
    </div>
  )
}
