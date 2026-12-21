import { useEffect, useId, useMemo, useState } from 'react'
import { GitForkIcon, HistoryIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Message } from '@/components/home'
import { errorText } from '@/hooks/use-ai-job'
import { count, date, range, whole } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ProjectSummary, StoryCandidate, StoryEstimate, StoryOptions, StorySetup } from '@shared/types'

interface StorySetupProps {
  project: ProjectSummary
  onCancel: () => void
  onGenerate: (options: StoryOptions) => void
}

export function StorySetupView({ project, onCancel, onGenerate }: StorySetupProps) {
  const [setup, setSetup] = useState<StorySetup | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [context, setContext] = useState('')
  const [includeInterview, setIncludeInterview] = useState(true)
  const [readAgain, setReadAgain] = useState(false)
  const [estimate, setEstimate] = useState<StoryEstimate | null>(null)

  useEffect(() => {
    window.buildlog.storySetup(project.id).then(
      (next) => {
        setSetup(next)
        setPicked(new Set(next.candidates.filter((c) => c.selected).map((c) => c.sessionId)))
        setContext(next.context)
        setIncludeInterview(next.includeInterview)
      },
      (e) => setError(errorText(e)),
    )
  }, [project.id])

  // The text you add does not change the estimate, so it is left out of what triggers a new one.
  const choice = useMemo(() => ({ sessionIds: [...picked], includeInterview, readAgain }), [picked, includeInterview, readAgain])
  useEffect(() => {
    if (!choice.sessionIds.length) return setEstimate(null)
    let stopped = false
    const timer = setTimeout(() => {
      window.buildlog.estimateStory(project.id, { ...choice, context: '' }).then((next) => !stopped && setEstimate(next), () => !stopped && setEstimate(null))
    }, 150)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [project.id, choice])

  if (error) return <Message title="The sessions could not be loaded" text={error} />
  if (!setup)
    return (
      <div className="flex w-full max-w-3xl flex-1 flex-col gap-5 border-t px-5 pt-8 md:px-8" aria-busy="true" aria-label="Loading sessions">
        <Skeleton className="h-5 w-1/3" />
        {Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-9 w-full" />)}
      </div>
    )

  const own = setup.candidates.filter((c) => c.relation === 'project')
  const related = setup.candidates.filter((c) => c.relation === 'related')
  const toggle = (id: string, on: boolean) => setPicked((now) => {
    const next = new Set(now)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })
  const all = own.length > 0 && own.every((c) => picked.has(c.sessionId))
  const some = own.some((c) => picked.has(c.sessionId))

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t">
      <div className="scroll-area min-h-0 flex-1">
        <div className="flex w-full max-w-3xl flex-col gap-9 px-5 pt-7 pb-10 md:px-8">
          <section aria-labelledby="pick">
            <h2 id="pick" className="text-lg font-semibold">Which sessions belong to this story?</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {own.length && !some && !setup.hasStory ? 'These sessions have no project folder in common, so nothing is picked for you.' : 'Claude reads the ones you pick from start to finish, in the order they happened.'}
            </p>
            <div className="mt-4">
              <label className="flex items-center gap-3 border-b px-2 pb-2 text-xs text-subtle">
                <Checkbox checked={all} indeterminate={some && !all} onCheckedChange={(on) => own.forEach((c) => toggle(c.sessionId, on))} />
                <span className="flex-1">{own.filter((c) => picked.has(c.sessionId)).length} of {count(own.length, 'session')} picked</span>
                <span>Requests</span>
              </label>
              <ul>{own.map((c) => <Candidate key={c.sessionId} candidate={c} checked={picked.has(c.sessionId)} onChange={(on) => toggle(c.sessionId, on)} />)}</ul>
            </div>
            {related.length > 0 && (
              <div className="mt-6">
                <h3 className="text-sm font-medium">Possibly related</h3>
                <p className="text-sm text-muted-foreground">From other folders. Pick them only if they were about {project.name}.</p>
                <ul className="mt-2 border-t">{related.map((c) => <Candidate key={c.sessionId} candidate={c} checked={picked.has(c.sessionId)} onChange={(on) => toggle(c.sessionId, on)} />)}</ul>
              </div>
            )}
          </section>

          {setup.gaps.length > 0 && (
            <section className="flex gap-3 rounded-lg border px-3.5 py-3">
              <HistoryIcon className="mt-0.5 size-4 shrink-0 text-tone-fix" />
              <div className="min-w-0">
                <h3 className="text-sm font-medium">Missing from the record</h3>
                <ul className="mt-1 flex flex-col gap-1.5 text-sm text-muted-foreground">{setup.gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
                <p className="mt-1.5 text-sm text-muted-foreground">The story will say so. You can fill in what you remember below.</p>
              </div>
            </section>
          )}

          <Extras {...{ context, setContext, includeInterview, setIncludeInterview, readAgain, setReadAgain, hasStory: setup.hasStory }} />
        </div>
      </div>
      <footer className="scroll-area-header shrink-0 border-t">
        <div className="flex w-full max-w-3xl flex-wrap items-center gap-x-6 gap-y-3 px-5 py-3 md:px-8">
          <p className="min-w-64 flex-1 text-sm text-pretty text-muted-foreground">
            {!picked.size ? 'Pick at least one session.' : !estimate ? 'Working out the size.' : <Cost estimate={estimate} />}
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
            <Button size="sm" disabled={!estimate?.requests} onClick={() => onGenerate({ ...choice, context })}>Generate story</Button>
          </div>
        </div>
      </footer>
    </div>
  )
}

function Cost({ estimate: e }: { estimate: StoryEstimate }) {
  return (
    <>
      {count(e.requests, 'request')}{e.reused > 0 && e.parts === 0 ? ', already read' : ''}. About {whole(Math.max(1, Math.round(e.approxTokens / 1000)))},000 tokens go to Anthropic through your own Claude Code account, in {count(e.runs, 'run')}.{' '}
      {e.redactions > 0 ? `${count(e.redactions, 'secret')} ${e.redactions === 1 ? 'was' : 'were'} removed.` : 'Keys and passwords Buildlog recognises are removed first.'}
    </>
  )
}

function Candidate({ candidate: c, checked, onChange }: { candidate: StoryCandidate; checked: boolean; onChange: (on: boolean) => void }) {
  const notes = [c.reason, c.repeated > 0 && `${count(c.repeated, 'request')} also in another session, counted once`, c.live && 'Still running', c.archived && 'Transcript deleted, kept in Buildlog'].filter(Boolean)
  return (
    <li className="defer-paint border-b [contain-intrinsic-size:auto_2.75rem]">
      <label className="flex items-start gap-3 rounded-md px-2 py-2.5 transition-colors duration-100 hover:bg-muted/60">
        <Checkbox className="mt-[3px]" checked={checked} onCheckedChange={onChange} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className={cn('truncate font-medium', !checked && 'text-muted-foreground')}>{c.title}</span>
            {c.repeated > 0 && <GitForkIcon aria-label="Fork" className="size-3 shrink-0 self-center text-subtle" />}
            {c.relation === 'related' && <span className="max-w-[40%] shrink-0 truncate text-sm text-muted-foreground">{c.projectName}</span>}
          </span>
          <span className="text-sm text-muted-foreground"><span className="tabular-nums">{date(c.startedAt) === date(c.updatedAt) ? date(c.startedAt) : range(c.startedAt, c.updatedAt)}</span>{notes.map((n) => `. ${n}`).join('')}</span>
        </span>
        <span className="text-sm leading-5.5 text-muted-foreground tabular-nums">{c.requests}</span>
      </label>
    </li>
  )
}

interface ExtrasProps {
  context: string
  setContext: (text: string) => void
  includeInterview: boolean
  setIncludeInterview: (on: boolean) => void
  readAgain: boolean
  setReadAgain: (on: boolean) => void
  hasStory: boolean
}

function Extras({ context, setContext, includeInterview, setIncludeInterview, readAgain, setReadAgain, hasStory }: ExtrasProps) {
  const id = useId()
  return (
    <section className="flex flex-col gap-6">
      <Field>
        <FieldLabel htmlFor={`${id}-context`}>Anything the sessions do not show? (optional)</FieldLabel>
        <Textarea id={`${id}-context`} value={context} onChange={(e) => setContext(e.target.value)} className="min-h-20" aria-describedby={`${id}-help`} />
        <FieldDescription id={`${id}-help`}>For example who it was for, or what happened after you shipped it. Claude takes this as fact.</FieldDescription>
      </Field>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel htmlFor={`${id}-interview`}>Interview notes</FieldLabel>
          <FieldDescription>Talking points from the history, and what you need to add yourself.</FieldDescription>
        </FieldContent>
        <Switch id={`${id}-interview`} checked={includeInterview} onCheckedChange={setIncludeInterview} />
      </Field>
      {hasStory && (
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor={`${id}-again`}>Read every session again</FieldLabel>
            <FieldDescription>Claude normally reuses its notes on sessions that have not changed. Turn this on if the last story misunderstood something.</FieldDescription>
          </FieldContent>
          <Switch id={`${id}-again`} checked={readAgain} onCheckedChange={setReadAgain} />
        </Field>
      )}
    </section>
  )
}
