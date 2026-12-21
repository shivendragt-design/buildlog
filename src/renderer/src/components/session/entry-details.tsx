import type { ReactNode } from 'react'
import { BanIcon, CheckIcon, ChevronRightIcon, CircleDashedIcon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { Hint } from '@/components/hint'
import { Markdown } from '@/components/markdown'
import { DiffView } from '@/components/session/diff-view'
import { useKept } from '@/hooks/use-kept'
import { useEntryDetail } from '@/hooks/use-data'
import { count, duration, groupFiles, groupRoutine, middleTruncate, shortCommand, splitPath, whole, type FileGroup } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { Activity, Decision, EntrySummary, Evidence, FileChangeKind, PointKind } from '@shared/types'

const POINTS: [PointKind, string][] = [
  ['feature', 'Added'],
  ['improvement', 'Improved'],
  ['fix', 'Fixed'],
  ['decision', 'Decisions'],
]

/** Options are stored as "Label: description". The label is enough here. */
const notChosen = (d: Decision) => (d.options ?? []).map((o) => o.split(': ')[0]!).filter((label) => !d.answer.includes(label))

export function EntryDetails({ entry, onRequest, promptShown = false }: { entry: EntrySummary; onRequest: (seq: number) => void; /** The whole of `entry.prompt` is already on screen. */ promptShown?: boolean }) {
  const detail = useEntryDetail(entry.sessionId, entry.id, `${entry.endTs}:${entry.fileCount}:${entry.commandCount}:${entry.status}`)
  const [full, setFull] = useKept('full')
  if (detail === 'error') return <p className="py-3 text-sm text-destructive">The details of this request could not be loaded.</p>
  if (!detail)
    return (
      <div className="flex flex-col gap-2 py-3" aria-busy="true">
        <Skeleton className="h-3.5 w-3/5" />
        <Skeleton className="h-3.5 w-2/5" />
      </div>
    )

  const files = groupFiles(detail.files)
  const commands = detail.activities.filter((a) => !a.routine)
  const routine = groupRoutine(detail.activities.filter((a) => a.routine))
  const points = detail.points ?? []
  const decisions = detail.decisions ?? []
  const groups = POINTS.map(([kind, label]) => ({ label, points: points.filter((p) => p.kind === kind) })).filter((g) => g.points.length)
  const longReport = !!detail.report && detail.report.trim().length > entry.summary.length + 40
  const guessed = files.filter((f) => f.evidence === 'inferred').length
  const longPrompt = entry.promptTruncated || detail.prompt.length > 220 || detail.prompt.includes('\n')

  return (
    <div className="animate-reveal flex flex-col gap-6 pt-4 pb-3">
      {longPrompt && !(promptShown && detail.prompt.trim() === entry.prompt.trim()) && (
        <Section title="Your request">
          <div dir="auto" className="max-h-80 overflow-y-auto rounded-lg border bg-muted/40 px-3 py-2.5 text-sm whitespace-pre-wrap wrap-break-word [scrollbar-width:thin]">{detail.prompt}</div>
        </Section>
      )}

      {(groups.length > 0 || longReport) && (
        <Section title="What happened" aside={<Hint side="top" label="Taken word for word from the closing reply. Buildlog only sorts it."><span>From the reply</span></Hint>}>
          {groups.length > 0 && !full && (
            <dl className="flex flex-col gap-3">
              {groups.map(({ label, points }) => (
                <div key={label} className="grid gap-x-4 gap-y-1 sm:grid-cols-[4.75rem_1fr]">
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd>
                    <ul className="flex flex-col gap-1.5">
                      {points.map((p) => <li key={p.text} className="text-sm wrap-break-word">{p.text}</li>)}
                    </ul>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {detail.report && (full || !groups.length) && <Markdown onRequest={onRequest}>{detail.report}</Markdown>}
          {groups.length > 0 && (
            <button type="button" onClick={() => setFull(!full)} className="mt-2.5 rounded-sm text-sm text-link underline-offset-2 hover:underline">
              {full ? 'Show the short version' : 'Show full reply'}
            </button>
          )}
        </Section>
      )}

      {decisions.length > 0 && (
        <Section title="What you decided">
          <dl className="flex flex-col gap-2.5 text-sm">
            {decisions.map((d) => (
              <div key={d.question} className="flex flex-col gap-0.5">
                <dt className="text-muted-foreground">{d.question}</dt>
                <dd className="font-medium">{d.answer}</dd>
                {notChosen(d).length > 0 && <dd className="text-muted-foreground">Not chosen: {notChosen(d).join(', ')}</dd>}
              </div>
            ))}
          </dl>
        </Section>
      )}

      {files.length > 0 && (
        <Section title="Files changed" count={files.length} aside={guessed === 0 ? <Hint side="top" label="Every change is proven by a recorded tool result or by Claude Code’s own file backups."><span className="inline-flex items-center gap-1"><CheckIcon className="size-3" />All verified</span></Hint> : null}>
          <ul className="overflow-hidden rounded-lg border">
            {files.map((file) => <FileRow key={file.path} file={file} />)}
          </ul>
        </Section>
      )}

      {(commands.length > 0 || routine.length > 0) && (
        <Section title="Commands and results" count={commands.length || undefined}>
          {commands.length > 0 && (
            <ul className="overflow-hidden rounded-lg border">
              {commands.map((a) => <CommandRow key={a.id} activity={a} all={detail.activities} />)}
            </ul>
          )}
          {routine.length > 0 && <RoutineSteps groups={routine} />}
        </Section>
      )}

      {!files.length && !commands.length && !routine.length && !detail.report && <p className="text-sm text-muted-foreground">The transcript has no recorded work for this request.</p>}
    </div>
  )
}

function Section({ title, count: n, aside, children }: { title: string; count?: number; aside?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-baseline gap-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        {n !== undefined && <span className="text-xs text-subtle tabular-nums">{n}</span>}
        {aside && <span className="ml-auto text-xs text-subtle">{aside}</span>}
      </div>
      {children}
    </section>
  )
}

const KIND: Record<FileChangeKind, { letter: string; label: string; tone: string }> = {
  created: { letter: 'A', label: 'Created', tone: 'text-added' },
  modified: { letter: 'M', label: 'Modified', tone: 'text-tone-fix' },
  deleted: { letter: 'D', label: 'Deleted', tone: 'text-removed' },
}

export function KindMark({ kind }: { kind: FileChangeKind }) {
  const { letter, label, tone } = KIND[kind]
  return <abbr title={label} aria-label={label} className={cn('w-3 shrink-0 text-center font-mono text-xs leading-5 no-underline', tone)}>{letter}</abbr>
}

export function Counts({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (additions === null || (!additions && !deletions)) return null
  return (
    <span className="inline-flex shrink-0 gap-1.5 font-mono text-xs tabular-nums">
      {!!additions && <span className="text-added">+{whole(additions)}</span>}
      {!!deletions && <span className="text-removed">−{whole(deletions)}</span>}
    </span>
  )
}

const EVIDENCE_HELP: Record<Evidence, string> = {
  verified: 'Proven by the recorded tool result.',
  snapshot: 'Proven by Claude Code’s file backups from before and after this request. Edits you made by hand in between would be included.',
  inferred: 'Worked out from the text of a shell command. The transcript does not prove what ended up in the file.',
}

function FileRow({ file }: { file: FileGroup }) {
  const [open, setOpen] = useKept(`file:${file.changes[0]?.id ?? file.path}`)
  const { dir, base } = splitPath(file.displayPath)
  const patches = file.changes.filter((c) => c.patch)
  const row = (
    <>
      <ChevronRightIcon className={cn('size-3.5 shrink-0 self-start text-subtle transition-transform duration-150 ease-out group-data-panel-open/row:rotate-90 mt-[3px]', !patches.length && 'invisible')} />
      <KindMark kind={file.kind} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 pr-2">
        <span className="flex min-w-0 font-mono text-xs leading-5" title={file.path}>
          <span className="min-w-0 shrink truncate text-muted-foreground">{dir}</span>
          <span className="shrink-0">{middleTruncate(base, 44)}</span>
        </span>
        {file.note && <span className="text-sm text-muted-foreground">{file.note}</span>}
      </span>
      {file.evidence === 'inferred' && (
        <Hint side="top" label={EVIDENCE_HELP.inferred}>
          <Badge variant="outline" className="self-start border-dashed font-normal text-muted-foreground">Inferred</Badge>
        </Hint>
      )}
      <span className="self-start leading-5"><Counts additions={file.additions} deletions={file.deletions} /></span>
    </>
  )
  const style = 'group/row flex w-full items-start gap-2 px-2.5 py-1.5 text-left'
  return (
    <li className="border-b last:border-b-0">
      {patches.length ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className={cn(style, 'outline-none transition-colors duration-100 hover:bg-muted/60 focus-visible:bg-muted')}>{row}</CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-2 px-2.5 pb-2.5">
            <p className="text-xs text-subtle">{EVIDENCE_HELP[file.evidence]}</p>
            {patches.map((c) => <DiffView key={c.id} id={c.id} patch={c.patch!} truncated={c.patchTruncated} />)}
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <div className={style}>{row}</div>
      )}
    </li>
  )
}

const OUTCOME = {
  ok: { icon: CheckIcon, label: 'Succeeded', tone: 'text-tone-ship' },
  error: { icon: XIcon, label: 'Failed', tone: 'text-destructive' },
  denied: { icon: BanIcon, label: 'Not allowed', tone: 'text-tone-fix' },
  interrupted: { icon: BanIcon, label: 'Interrupted', tone: 'text-tone-fix' },
  unknown: { icon: CircleDashedIcon, label: 'Result not recorded', tone: 'text-subtle' },
} as const

function CommandRow({ activity, all }: { activity: Activity; all: Activity[] }) {
  const { icon: Icon, label, tone } = OUTCOME[activity.outcome]
  const [open, setOpen] = useKept(`step:${activity.id}`)
  const shell = activity.tool === 'Bash' || activity.tool === 'PowerShell' || activity.tool === 'You'
  const command = shell ? shortCommand(activity.title) : activity.title
  const fixedBy = all.find((a) => a.id === activity.resolvedBy)
  return (
    <li className="border-b last:border-b-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group/row flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left outline-none transition-colors duration-100 hover:bg-muted/60 focus-visible:bg-muted">
          <ChevronRightIcon className="size-3.5 shrink-0 translate-y-[3px] self-start text-subtle transition-transform duration-150 ease-out group-data-panel-open/row:rotate-90" />
          <Icon aria-label={label} className={cn('size-3.5 shrink-0 translate-y-[3px] self-start', tone)} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={cn('truncate', shell && !activity.description ? 'font-mono text-xs leading-5' : 'text-sm')}>{activity.description ?? command}</span>
            {activity.description && <span className="truncate font-mono text-xs text-muted-foreground">{command}</span>}
            {activity.outcome === 'error' && (
              <span className="text-sm text-muted-foreground">
                {activity.result && <span className="wrap-break-word text-destructive">{activity.result}. </span>}
                {activity.resolvedBy ? (
                  <Hint side="top" label="Inferred: a later attempt at the same thing worked.">
                    <span className="underline decoration-dotted underline-offset-2">{fixedBy ? 'Resolved, a later run succeeded' : 'Resolved, a later edit succeeded'}</span>
                  </Hint>
                ) : (
                  'No later success was recorded.'
                )}
              </span>
            )}
          </span>
          {activity.outcome !== 'error' && activity.result && <span className="max-w-[45%] shrink-0 truncate text-xs leading-5 text-muted-foreground">{activity.result}</span>}
          {activity.durationMs !== null && activity.durationMs > 1_000 && <span className="hidden shrink-0 text-xs leading-5 text-subtle tabular-nums sm:block">{duration(activity.durationMs)}</span>}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-2 px-2.5 pb-2.5">
          <Output label={shell ? 'Command' : 'Step'} text={activity.title} />
          {activity.output ? <Output label="Output" text={activity.output} /> : <p className="text-xs text-subtle">No output was recorded.</p>}
        </CollapsibleContent>
      </Collapsible>
    </li>
  )
}

function Output({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <p className="mb-1 text-xs text-subtle">{label}</p>
      <pre className="max-h-72 overflow-auto rounded-lg border bg-muted/50 px-3 py-2 font-mono text-xs leading-5 wrap-break-word whitespace-pre-wrap [scrollbar-width:thin]">{text}</pre>
    </div>
  )
}

function RoutineSteps({ groups }: { groups: { title: string; count: number }[] }) {
  const total = groups.reduce((n, g) => n + g.count, 0)
  const [open, setOpen] = useKept('routine')
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-2">
      <CollapsibleTrigger className="group/row inline-flex items-center gap-1.5 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className="size-3.5 transition-transform duration-150 ease-out group-data-panel-open/row:rotate-90" />
        {count(total, 'routine step')}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="grid gap-x-6 gap-y-0.5 py-1.5 pl-5 text-sm text-muted-foreground sm:grid-cols-2">
          {groups.map((g) => (
            <li key={g.title} className="flex min-w-0 gap-2">
              <span className="truncate">{g.title}</span>
              {g.count > 1 && <span className="shrink-0 text-subtle tabular-nums">{g.count}</span>}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}
