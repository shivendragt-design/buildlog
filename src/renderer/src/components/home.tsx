import { APP_NAMES, type SessionApp } from '@shared/types'
import { AppLogo } from '@/components/app-logo'
import type { ReactNode } from 'react'
import { FolderSearchIcon, GitForkIcon, RefreshCwIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { SyncBadge } from '@/components/sync-badge'
import { TitleBar } from '@/components/title-bar'
import { ago, count, date, dayKey, fullDate, whole } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ProjectSummary, SessionSummary, SyncStatus } from '@shared/types'

interface HomeProps {
  filter: SessionApp | 'all'
  projects: ProjectSummary[] | null
  error: string | null
  sync: SyncStatus | null
  syncing: boolean
  onSync: () => void
  onOpen: (id: string) => void
  onAddRoot: () => void
}

const COLUMNS = 'grid grid-cols-[minmax(0,1fr)_5.5rem] gap-x-4 md:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] xl:grid-cols-[minmax(0,1fr)_4.5rem_3.5rem_5rem_5.5rem_5.5rem]'

function groupByAge(sessions: SessionSummary[]): [string, SessionSummary[]][] {
  const now = Date.now()
  const label = (ts: number) => {
    if (dayKey(ts) === dayKey(now)) return 'Today'
    if (dayKey(ts) === dayKey(now - 86_400_000)) return 'Yesterday'
    if (now - ts < 7 * 86_400_000) return 'Past week'
    if (now - ts < 30 * 86_400_000) return 'Past month'
    return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(ts)
  }
  const groups = new Map<string, SessionSummary[]>()
  for (const session of sessions) groups.set(label(session.updatedAt), [...(groups.get(label(session.updatedAt)) ?? []), session])
  return [...groups]
}

export function Home({ filter, projects, error, sync, syncing, onSync, onOpen, onAddRoot }: HomeProps) {
  const sessions = projects?.flatMap((p) => p.sessions).sort((a, b) => b.updatedAt - a.updatedAt) ?? []
  const firstImport = sessions.length === 0 && sync?.phase !== 'idle'
  return (
    <div className="flex h-full min-h-0 flex-col">
      <TitleBar
        title={filter === 'all' ? 'All sessions' : `${APP_NAMES[filter]} sessions`}
        actions={
          <Button variant="outline" size="sm" onClick={onSync} disabled={syncing}>
            {syncing ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
            Sync now
          </Button>
        }
      />
      <div className="scroll-area min-h-0 flex-1">
        <div className="w-full max-w-[110rem] px-5 pt-2 pb-16 md:px-8">
          {error ? (
            <Message title="Buildlog could not open its database" text={error} />
          ) : projects === null || (firstImport && !sessions.length) ? (
            <div className="flex flex-col gap-4 pt-10" aria-busy="true" aria-label="Loading sessions">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="flex flex-col gap-2 py-1">
                  <Skeleton className="h-4 w-2/5" />
                  <Skeleton className="h-3.5 w-3/4" />
                </div>
              ))}
            </div>
          ) : sessions.length === 0 ? (
            <Empty className="min-h-[60vh]">
              <EmptyHeader>
                <EmptyMedia variant="icon"><FolderSearchIcon /></EmptyMedia>
                <EmptyTitle>{sync?.roots.some((r) => r.exists) ? 'No sessions yet' : 'Session data not found'}</EmptyTitle>
                <EmptyDescription>
                  {sync?.roots.some((r) => r.exists)
                    ? 'Start a session in any project. It will show up here within a few seconds.'
                    : 'Choose a data folder or add a provider in Settings.'}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button variant="outline" size="sm" onClick={onAddRoot}>Choose folder</Button>
              </EmptyContent>
            </Empty>
          ) : (
            <>
              <SessionHeadings>{count(sessions.length, 'session')} in {count(projects.length, 'project')}</SessionHeadings>
              {groupByAge(sessions).map(([label, group]) => (
                <section key={label} aria-label={label}>
                  <h2 className="pt-6 pb-1.5 text-sm font-medium text-muted-foreground">{label}</h2>
                  <ul>
                    {group.map((session) => <SessionRow key={session.id} session={session} onOpen={() => onOpen(session.id)} />)}
                  </ul>
                </section>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export function SessionHeadings({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn(COLUMNS, 'sticky top-0 z-10 border-b bg-background py-2 text-xs text-subtle', className)}>
      <span>{children}</span>
      <span className="hidden text-right md:block">Requests</span>
      <span className="hidden text-right xl:block">Files</span>
      <span className="hidden pl-4 xl:block">Started</span>
      <span className="text-right xl:text-left">Updated</span>
      <span className="hidden xl:block">Status</span>
    </div>
  )
}

export function SessionRow({ session, onOpen, project = true }: { session: SessionSummary; onOpen: () => void; project?: boolean }) {
  return (
    <li className="defer-paint -mx-3 rounded-lg [contain-intrinsic-size:auto_3.75rem]">
      <button
        type="button"
        onClick={onOpen}
        className={cn(COLUMNS, 'w-full items-baseline rounded-lg px-3 py-2.5 text-left text-sm outline-none transition-colors duration-100 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset')}
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 sm:flex-nowrap">
            <span className="inline-flex shrink-0 items-center gap-1 self-center text-xs text-muted-foreground"><AppLogo app={session.agent} />{APP_NAMES[session.agent]}</span>
            <span dir="auto" className="min-w-0 max-w-full truncate text-base font-medium">{session.title}</span>
            {session.forkedFrom && (
              <span className="inline-flex shrink-0 items-center gap-1 self-center text-xs text-subtle"><GitForkIcon className="size-3" />Fork</span>
            )}
            {project && <span className="max-w-full shrink-0 truncate text-muted-foreground sm:max-w-[40%]">{session.projectName}</span>}
          </span>
          <span dir="auto" className="truncate text-muted-foreground">{session.lastActivity ?? 'No activity recorded'}</span>
        </span>
        <span className="hidden text-right text-muted-foreground tabular-nums md:block">{whole(session.promptCount)}</span>
        <span className="hidden text-right text-muted-foreground tabular-nums xl:block">{session.fileCount ? whole(session.fileCount) : <span className="text-subtle">0</span>}</span>
        <span className="hidden truncate pl-4 text-muted-foreground xl:block" title={fullDate(session.startedAt)}>{date(session.startedAt)}</span>
        <span className="truncate text-right text-muted-foreground xl:text-left" title={fullDate(session.updatedAt)}>{ago(session.updatedAt)}</span>
        <span className="hidden xl:block"><SyncBadge session={session} /></span>
      </button>
    </li>
  )
}

export function Message({ title, text }: { title: string; text: string }) {
  return (
    <Empty className="min-h-[60vh]">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
