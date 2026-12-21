import { useEffect, useMemo, useState } from 'react'
import { Marked } from '@/components/marked'
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { ago, count } from '@/lib/format'
import { FIELD_LABEL, markTerms, rankSessions, searchTerms } from '@shared/search'
import type { ProjectSummary, SessionMatch } from '@shared/types'

interface SearchPaletteProps {
  open: boolean
  projects: ProjectSummary[] | null
  onOpenChange: (open: boolean) => void
  /** With a search, the session opens on that request with the same words found on the page. */
  onOpen: (sessionId: string, entryId?: string, query?: string) => void
}

export function SearchPalette({ open, projects, onOpenChange, onOpen }: SearchPaletteProps) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ text: string; matches: SessionMatch[] } | null>(null)
  const text = query.trim()
  const terms = useMemo(() => searchTerms(text), [text])
  const searching = terms.join('').length >= 2

  useEffect(() => {
    if (!open || !searching) return
    let stopped = false
    const timer = setTimeout(() => {
      window.buildlog.search(text).then((matches) => !stopped && setFound({ text, matches }), () => !stopped && setFound({ text, matches: [] }))
    }, 80)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [open, text, searching])

  const sessions = useMemo(() => projects?.flatMap((p) => p.sessions).sort((a, b) => b.updatedAt - a.updatedAt) ?? [], [projects])
  // Names match as you type. Requests join in when the search comes back, so the list does not empty out in between.
  const ranked = useMemo(() => (searching ? rankSessions(sessions, found?.matches ?? [], terms) : []), [searching, sessions, found, terms])
  const settled = found?.text === text
  const go = (sessionId: string, entryId?: string, words?: string) => {
    onOpenChange(false)
    onOpen(sessionId, entryId, words)
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search" description="Search session names, your requests, assistant replies, files and commands." className="top-[12vh] w-[min(46rem,calc(100vw-2rem))] max-w-none sm:max-w-none">
      <Command shouldFilter={false} loop>
        <CommandInput value={query} onValueChange={setQuery} placeholder="Search sessions, requests and replies" />
        <CommandList className="max-h-[62vh]">
          {searching && settled && !ranked.length && <CommandEmpty>Nothing matches “{text}”. Every word has to be there.</CommandEmpty>}
          {!searching && (
            <CommandGroup heading="Recent sessions">
              {sessions.slice(0, 7).map((s) => (
                <CommandItem key={s.id} value={`session:${s.id}`} onSelect={() => go(s.id)}>
                  <span className="truncate">{s.title}</span>
                  <span className="max-w-[35%] truncate text-muted-foreground">{s.projectName}</span>
                  <span className="ml-auto shrink-0 text-xs text-subtle">{ago(s.updatedAt)}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {ranked.map(({ session: s, match }) => {
            const best = match?.hits[0]
            const more = match ? match.total - match.hits.length : 0
            return (
              <CommandGroup key={s.id} className="border-b border-border/60 last:border-b-0">
                <CommandItem value={`session:${s.id}`} onSelect={() => go(s.id, best?.entryId, best ? text : undefined)}>
                  <span className="min-w-0 truncate font-medium"><Marked text={markTerms(s.title, terms)} /></span>
                  <span className="max-w-[30%] shrink truncate text-muted-foreground"><Marked text={markTerms(s.projectName, terms)} /></span>
                  <span className="ml-auto shrink-0 text-xs text-subtle">{match ? count(match.total, 'match', 'matches') : 'Name matches'}</span>
                  <span className="w-20 shrink-0 text-right text-xs text-subtle">{ago(s.updatedAt)}</span>
                </CommandItem>
                {match?.hits.map((hit) => (
                  <CommandItem key={hit.entryId} value={`request:${s.id}:${hit.entryId}`} onSelect={() => go(s.id, hit.entryId, text)} className="ml-3 items-start gap-3 py-1.5 pl-3">
                    <span className="w-20 shrink-0 text-xs leading-5 text-muted-foreground">{FIELD_LABEL[hit.field]}</span>
                    <span className={hit.field === 'file' || hit.field === 'command' ? 'min-w-0 flex-1 truncate font-mono text-xs leading-5' : 'line-clamp-2 min-w-0 flex-1 leading-5'}><Marked text={hit.snippet} /></span>
                    <span className="shrink-0 text-xs leading-5 text-subtle tabular-nums">#{hit.seq}</span>
                  </CommandItem>
                ))}
                {more > 0 && <p className="ml-3 py-1 pl-3 text-xs text-subtle">{count(more, 'more match', 'more matches')} in this session</p>}
              </CommandGroup>
            )
          })}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
