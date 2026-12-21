import { lazy, Suspense, useCallback, useMemo, useState } from 'react'
import { BracesIcon, CalendarIcon, ClockIcon, DownloadIcon, FileTextIcon, FolderOpenIcon, GitForkIcon, MessageSquareIcon, MoreHorizontalIcon, PanelRightIcon, RefreshCwIcon } from 'lucide-react'
import { AppLogo } from '@/components/app-logo'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { Hint } from '@/components/hint'
import { Message } from '@/components/home'
import { ChatPanel } from '@/components/chat/chat-panel'
import { Timeline, type JumpTarget } from '@/components/session/timeline'
import { Summary } from '@/components/session/summary'
import { SyncBadge } from '@/components/sync-badge'
import { Fact, Facts, TitleBar, TitleBarRow } from '@/components/title-bar'
import { newPlace } from '@/hooks/use-place'
import { useAiJob } from '@/hooks/use-ai-job'
import { useEntries } from '@/hooks/use-data'
import { count, fullDate, range, whole } from '@/lib/format'
import { roughTime, sessionFacts } from '@/lib/session-facts'
import { cn } from '@/lib/utils'
import type { ChatOptions } from '@shared/chat'
import { isPanelTheme, NO_PROJECT, type AiEstimate, type ClaudeStatus, type SessionSummary, type Settings, APP_NAMES } from '@shared/types'

const PlanPanel = lazy(() => import('@/components/project/plan-panel').then((m) => ({ default: m.PlanPanel })))
const AskPanel = lazy(() => import('@/components/session/ask-panel').then((m) => ({ default: m.AskPanel })))
const DocPanel = lazy(() => import('@/components/session/doc-panel').then((m) => ({ default: m.DocPanel })))

export type SessionTab = 'chat' | 'timeline' | 'doc' | 'ask' | 'plan'

interface SessionViewProps {
  session: SessionSummary
  parentTitle: string | null
  jump: JumpTarget | null
  claude: ClaudeStatus | null
  settings: Settings | null
  onCheckClaude: () => void
  onOpenSession: (id: string) => void
  onOpenProject: () => void
  startOn: SessionTab
  onChatOptions: (options: ChatOptions) => void
  onUsage: () => void
}

export function SessionView({ session, parentTitle, jump, claude, settings, onCheckClaude, onOpenSession, onOpenProject, startOn, onChatOptions, onUsage }: SessionViewProps) {
  const { entries, error } = useEntries(session.id)
  const canChat = session.agent === 'claude' || session.id.startsWith('codex:') ||
    (session.agent === 'antigravity' && !session.id.startsWith('t3:') && (!session.sourcePath || session.sourcePath.includes('/antigravity-cli/')))
  const [selectedTab, setTab] = useState<SessionTab>(startOn === 'chat' && !canChat ? 'timeline' : startOn)
  const [place] = useState(newPlace)
  const [beside, setBeside] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [inner, setInner] = useState<JumpTarget | null>(null)
  const [confirm, setConfirm] = useState<AiEstimate | null>(null)
  const ai = settings?.enabledProviders?.includes('claude')
  const tab = !ai && (selectedTab === 'doc' || selectedTab === 'ask') ? 'timeline' : selectedTab
  const docJob = useAiJob(`doc:${session.id}`)
  const askJob = useAiJob(`ask:${session.id}`)
  // A search result opened while another tab is showing still has to land on the timeline.
  const [handledJump, setHandledJump] = useState(jump?.nonce)
  if (jump && jump.nonce !== handledJump) {
    setHandledJump(jump.nonce)
    setTab('timeline')
  }
  const target = (inner?.nonce ?? 0) > (jump?.nonce ?? 0) ? inner : jump

  const panels = settings?.summary && isPanelTheme(settings.theme) ? settings.theme : null
  const summed = panels !== null && tab === 'timeline' && !error && (!entries || entries.some((e) => e.counted))
  const facts = useMemo(() => (entries ? sessionFacts(entries) : null), [entries])
  const matchaDateRow = summed && panels === 'daylight' && facts !== null

  const openRequest = useCallback(
    (seq: number) => {
      const entry = entries?.find((e) => e.seq === seq)
      if (!entry) return
      setTab('timeline')
      setInner({ entryId: entry.id, nonce: Date.now() })
    },
    [entries],
  )

  const sync = async () => {
    setSyncing(true)
    try {
      await window.buildlog.syncNow(session.id)
      toast.add({ title: 'Session synced', type: 'success' })
    } catch {
      toast.add({ title: 'Sync did not finish', description: 'Try again in a moment.', type: 'error' })
    } finally {
      setSyncing(false)
    }
  }
  const save = async (format: 'markdown' | 'json') => {
    try {
      const path = await window.buildlog.exportSession(session.id, format)
      if (path) toast.add({ title: 'Session exported', description: path, type: 'success' })
    } catch (e) {
      toast.add({ title: 'Export failed', description: e instanceof Error ? e.message : undefined, type: 'error' })
    }
  }
  const generate = async () => {
    setTab('doc')
    if (docJob.state.phase === 'running' || (claude && claude.state !== 'ready')) return
    setConfirm(await window.buildlog.estimateAi(session.id))
  }

  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as SessionTab)} className="flex h-full min-h-0 flex-col gap-0">
      <TitleBar
        context={<button type="button" onClick={onOpenProject} className="max-w-full truncate rounded-sm align-baseline outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{session.projectName}</button>}
        title={session.title}
        actions={
          <>
            <div className="hidden items-center gap-3 pr-1 text-sm text-muted-foreground sm:flex">
              {session.forkedFrom && (
                <button type="button" disabled={!parentTitle} onClick={() => onOpenSession(session.forkedFrom!)} className="inline-flex items-center gap-1 rounded-sm outline-none enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" title={parentTitle ? `Open the original: ${parentTitle}` : 'The original session is not in Buildlog'}>
                  <GitForkIcon className="size-3" />Forked
                </button>
              )}
              {!canChat && <span className="inline-flex items-center gap-1.5" title={session.id.startsWith('t3:') ? 'Imported from T3 Code. Continue this conversation there.' : 'Read-only conversation'}><AppLogo app={session.agent} className="size-3" />{APP_NAMES[session.agent]}</span>}
              <SyncBadge session={session} className="text-sm" />
              <Separator orientation="vertical" className="h-3.5 bg-border data-vertical:self-center" />
            </div>
            {tab === 'chat' && <Hint label={beside ? 'Hide timeline' : 'Show timeline'}><Button variant="ghost" size="icon-sm" aria-pressed={beside} aria-label={beside ? 'Hide timeline' : 'Show timeline'} className="hidden text-muted-foreground lg:inline-flex" onClick={() => setBeside(!beside)}><PanelRightIcon /></Button></Hint>}
            <Hint label="Sync this session now">
              <Button variant="ghost" size="icon-sm" aria-label="Sync this session now" className="text-muted-foreground" onClick={() => void sync()} disabled={syncing}>{syncing ? <Spinner /> : <RefreshCwIcon />}</Button>
            </Hint>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Export and more" className="text-muted-foreground" />}><MoreHorizontalIcon className="sm:hidden" /><DownloadIcon className="hidden sm:block" /></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Export session</DropdownMenuLabel>
                  <DropdownMenuItem onClick={() => void save('markdown')}><FileTextIcon />Markdown</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void save('json')}><BracesIcon />JSON</DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem disabled={session.syncState === 'archived'} onClick={() => void window.buildlog.revealTranscript(session.id)}><FolderOpenIcon />{session.id.startsWith('codex:') ? 'Show project folder' : session.sourcePath.endsWith('statev2.sqlite') ? 'Show T3 Code database' : 'Show original transcript'}</DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <TitleBarRow>
        <div className="no-scrollbar max-w-full min-w-0 overflow-x-auto">
          <TabsList>
            {canChat && <TabsTrigger value="chat" className="px-2.5">Chat</TabsTrigger>}
            <TabsTrigger value="timeline" className="px-2.5">Timeline</TabsTrigger>
            {ai && <><TabsTrigger value="doc" className="px-2.5">Documentation</TabsTrigger>
            <TabsTrigger value="ask" className="px-2.5">Ask</TabsTrigger></>}
            {session.projectId !== NO_PROJECT && <TabsTrigger value="plan" className="px-2.5">Project plan</TabsTrigger>}
          </TabsList>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {matchaDateRow && (
            <div className="short:hidden">
              <Facts>
                <Fact icon={<CalendarIcon aria-hidden />}>{range(facts.from, facts.to)}</Fact>
                <Fact icon={<ClockIcon aria-hidden />} title="Time Agent spent on your requests">{roughTime(facts.worked)} of work</Fact>
              </Facts>
            </div>
          )}
          {/* The summary says the same, unless the window is too short for it. */}
          <div className={cn(summed && 'hidden short:block')}><Facts>
            <Fact icon={<CalendarIcon aria-hidden />} title={`Started ${fullDate(session.startedAt)}\nLast activity ${fullDate(session.updatedAt)}`}>{range(session.startedAt, session.updatedAt)}</Fact>
            <Fact icon={<MessageSquareIcon aria-hidden />}>{count(session.promptCount, 'request')}</Fact>
            <Fact icon={<FileTextIcon aria-hidden />}>{count(session.fileCount, 'file')}</Fact>
          </Facts></div>
        </div>
      </TitleBarRow>

      <Suspense>
      {/* `place` outlives the timeline, so coming back finds the same point, filters and open requests. */}
      {tab === 'timeline' && (error && !entries ? <Message title="This session could not be opened" text={error} /> : !entries ? <TimelineSkeleton /> : entries.length === 0 ? <Message title="Nothing recorded yet" text="Requests will appear here as soon as you send one." /> : <Timeline place={place} scopeId={session.id} entries={entries} jump={target} onRequest={openRequest} summary={panels && <Summary theme={panels} entries={entries} fileCount={session.fileCount} onRequest={openRequest} />} />)}
      {tab === 'chat' && settings && (entries ? <ChatPanel session={session} entries={entries} beside={beside} claude={claude} options={settings.chat} models={settings.chatModels} onOptions={onChatOptions} onCheckClaude={onCheckClaude} onTimeline={() => setTab('timeline')} onUsage={onUsage} /> : error ? <Message title="This session could not be opened" text={error} /> : <TimelineSkeleton />)}
      {tab === 'doc' && <DocPanel session={session} entryCount={entries?.length ?? 0} claude={claude} job={docJob.state} onGenerate={() => void generate()} onCancel={docJob.cancel} onCheckClaude={onCheckClaude} onRequest={openRequest} />}
      {tab === 'ask' && <AskPanel session={session} claude={claude} job={askJob} onCheckClaude={onCheckClaude} onRequest={openRequest} />}
      {tab === 'plan' && <PlanPanel project={{ id: session.projectId, name: session.projectName }} />}
      </Suspense>

      <AlertDialog open={confirm !== null} onOpenChange={(next) => !next && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send this session to Claude?</AlertDialogTitle>
            <AlertDialogDescription>
              Its history, about {confirm && `${whole(Math.max(1, Math.round(confirm.approxTokens / 1000)))},000`} tokens, goes to Anthropic through your own Claude Code account and counts towards its usage.
              {confirm && confirm.parts > 1 && ` It is long, so Claude reads it in ${confirm.parts} parts first.`}
              {confirm && confirm.redactions > 0 ? ` ${count(confirm.redactions, 'secret')} Buildlog found ${confirm.redactions === 1 ? 'has' : 'have'} been removed.` : ' Keys and passwords Buildlog recognises are removed first.'} Claude gets no tools, so it cannot touch your files.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirm(null)
                void docJob.start('Reading the session', session.title, (jobId) => window.buildlog.generateDoc(session.id, jobId))
              }}
            >
              Send and generate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Tabs>
  )
}

function TimelineSkeleton() {
  return (
    <div className="flex w-full max-w-5xl flex-col gap-8 border-t px-5 pt-8 md:px-8" aria-busy="true" aria-label="Loading timeline">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex gap-4">
          <Skeleton className="h-4 w-10" />
          <div className="flex flex-1 flex-col gap-2"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-3.5 w-11/12" /><Skeleton className="h-3.5 w-1/3" /></div>
        </div>
      ))}
    </div>
  )
}
