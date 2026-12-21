import type { SessionApp } from '@shared/types'
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'
import { EnabledProviders, ProviderSetup } from '@/components/providers'
import { SidebarInset, SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { toast, Toaster } from '@/components/ui/toast'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AppSidebar } from '@/components/app-sidebar'
import { ErrorBoundary } from '@/components/error-boundary'
import { DeleteDialog, type DeleteTarget } from '@/components/delete-dialog'
import { RenameDialog, type RenameTarget } from '@/components/rename-dialog'
import { Home } from '@/components/home'
import type { ProjectTab } from '@/components/project/project-view'
import type { JumpTarget } from '@/components/session/timeline'
import { ResizeHandle, usePanelWidth } from '@/components/resize-handle'
import { errorText, onJobEnd, stopJob } from '@/hooks/use-ai-job'
import { getPref, setPref } from '@/lib/prefs'
import { useClaude, usePlans, useProjects, useSettings, useSyncStatus, useTheme, useTick } from '@/hooks/use-data'
import { planTasks } from '@shared/plan'

// Loaded the first time they are opened, so a window left on the list does not carry all of them.
const PlansPage = lazy(() => import('@/components/plans/plans-page').then((m) => ({ default: m.PlansPage })))
const SessionView = lazy(() => import('@/components/session/session-view').then((m) => ({ default: m.SessionView })))
const ProjectView = lazy(() => import('@/components/project/project-view').then((m) => ({ default: m.ProjectView })))
const UsagePage = lazy(() => import('@/components/usage/usage-page').then((m) => ({ default: m.UsagePage })))
const SettingsDialog = lazy(() => import('@/components/settings-dialog').then((m) => ({ default: m.SettingsDialog })))
const NewSession = lazy(() => import('@/components/chat/new-session').then((m) => ({ default: m.NewSession })))
const SearchPalette = lazy(() => import('@/components/search-palette').then((m) => ({ default: m.SearchPalette })))

const Dials = __DIALKIT__ ? lazy(() => import('@/dev/dials')) : null

export function App() {
  const { settings, update, addRoot, remember } = useSettings()
  const enabled = settings?.enabledProviders
  const { projects: raw, error, arrange, rename: saveName } = useProjects()
  const { plans, error: plansError } = usePlans()
  const projects = useMemo(() => raw && raw.map(p => ({ ...p, sessions: p.sessions.filter(s => enabled?.includes(s.agent)) })).filter(p => p.sessions.length), [raw, enabled])
  const apps = useMemo(() => new Set((projects ?? []).flatMap((p) => p.sessions.map((s) => s.agent))), [projects])
  const [picked, setPicked] = useState<SessionApp | 'all'>(() => (getPref('sidebar-app') as SessionApp | null) ?? 'all')
  const app = apps.size > 1 && apps.has(picked as SessionApp) ? picked : 'all'
  const pick = (next: SessionApp | 'all') => {
    setPicked(next)
    setPref('sidebar-app', next === 'all' ? null : next)
  }
  const shown = useMemo(() => (app === 'all' || !projects ? projects : projects.map((p) => ({ ...p, sessions: p.sessions.filter((s) => s.agent === app) })).filter((p) => p.sessions.length)), [projects, app])
  const sync = useSyncStatus()
  const { status: claude, check } = useClaude()
  const [homePage, setHomePage] = useState<'plans' | 'sessions' | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [projectTab, setProjectTab] = useState<ProjectTab>('sessions')
  const [starting, setStarting] = useState<{ project: string | null; folder?: string | null; draft?: string } | null>(null)
  const [startOn, setStartOn] = useState<'chat' | 'timeline'>('chat')
  const [usage, setUsage] = useState(false)
  const sidebar = usePanelWidth('sidebar', 268, 208, 420)
  const [jump, setJump] = useState<JumpTarget | null>(null)
  const [searching, setSearching] = useState(false)
  const [configuring, setConfiguring] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null)
  const [renaming, setRenaming] = useState<RenameTarget | null>(null)
  const searched = useOpened(searching)
  const configured = useOpened(configuring)
  useTheme(settings?.theme)
  useTick(30_000)

  const planTasksCount = useMemo(() => (plans ?? []).reduce((n, p) => n + planTasks(p.doc).filter((t) => !t.checked).length, 0), [plans])
  const effectiveHome = homePage ?? settings?.startPage

  const sessions = useMemo(() => new Map(projects?.flatMap((p) => p.sessions).map((s) => [s.id, s])), [projects])
  const session = sessionId ? sessions.get(sessionId) : undefined

  const project = useMemo(() => {
    if (session || !projectId) return undefined
    const real = projects?.find((p) => p.id === projectId)
    if (real) return real
    const mappedPlan = plans?.find((p) => p.projectId === projectId && p.mapped)
    if (!mappedPlan) return undefined
    return { id: mappedPlan.projectId, name: mappedPlan.projectName, path: mappedPlan.projectPath ?? mappedPlan.projectId, updatedAt: mappedPlan.updatedAt, sessions: [] }
  }, [session, projectId, projects, plans])
  const openProject = useCallback((id: string, tab?: ProjectTab) => {
    setUsage(false)
    setStarting(null)
    setSessionId(null)
    setProjectId(id)
    if (tab) setProjectTab(tab)
  }, [])

  // A story takes minutes, so people move on. Tell them when it is ready.
  useEffect(() => onJobEnd((key, phase) => {
    const id = key.startsWith('story:') ? key.slice(6) : null
    const owner = projects?.find((p) => p.id === id)
    if (!owner || project?.id === id) return
    toast.add({
      title: phase === 'done' ? `The story of ${owner.name} is ready` : `The story of ${owner.name} was not finished`,
      type: phase === 'done' ? 'success' : 'error',
      actionProps: { children: 'Open', onClick: () => openProject(owner.id, 'story') },
    })
  }), [projects, project?.id, openProject])

  const open = useCallback((id: string, entryId?: string, query?: string) => {
    setUsage(false)
    setStarting(null)
    setStartOn(entryId ? 'timeline' : 'chat')
    setSessionId(id)
    setJump(entryId ? { entryId, nonce: Date.now(), query } : null)
  }, [])

  const move = (id: string | null, ids: string[]) =>
    void arrange(id, ids).catch((e) => toast.add({ title: 'The new order was not saved', description: errorText(e), type: 'error' }))

  const rename = async (target: RenameTarget, name: string) => {
    try {
      await saveName('project' in target ? 'project' : 'session', 'project' in target ? target.project.id : target.session.id, name)
      toast.add({ title: 'project' in target ? 'Project renamed' : 'Session renamed', type: 'success' })
    } catch (e) {
      toast.add({ title: 'That was not renamed', description: errorText(e), type: 'error' })
    }
  }

  const remove = async (target: DeleteTarget) => {
    const gone = 'project' in target ? target.project.sessions : [target.session]
    const owner = 'project' in target ? target.project.id : target.session.projectId
    // Leave the page first. A plan saves its last words on the way out, and that has to come before the delete.
    flushSync(() => {
      if ('project' in target && projectId === owner) setProjectId(null)
      if (gone.some((s) => s.id === sessionId)) {
        setSessionId(null)
        setProjectId('project' in target ? null : owner)
      }
    })
    for (const s of gone) for (const kind of ['doc', 'ask']) stopJob(`${kind}:${s.id}`)
    if ('project' in target) stopJob(`story:${owner}`)
    try {
      await ('project' in target ? window.buildlog.deleteProject(owner) : window.buildlog.deleteSession(target.session.id))
      toast.add({ title: 'project' in target ? `${target.project.name} deleted` : 'Session deleted', type: 'success' })
    } catch (e) {
      toast.add({ title: 'That was not deleted', description: errorText(e), type: 'error' })
    }
  }

  const syncAll = async () => {
    setSyncing(true)
    try {
      await window.buildlog.syncNow()
      toast.add({ title: 'Everything is up to date', type: 'success' })
    } catch {
      toast.add({ title: 'Sync did not finish', description: 'Try again in a moment.', type: 'error' })
    } finally {
      setSyncing(false)
    }
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key === 'n') {
        setUsage(false)
        setStarting({ project: session?.projectId ?? project?.id ?? null, folder: project?.path })
      } else if (event.key === 'l') {
        setUsage(false)
        setStarting(null)
        setSessionId(null)
        setProjectId(null)
        setHomePage('plans')
      } else if (event.key === 'k') setSearching((v) => !v)
      else if (event.key === ',') setConfiguring(true)
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [session, project])

  return (
    <EnabledProviders.Provider value={enabled ?? []}>
    {settings && !enabled && <ProviderSetup projects={raw} onSave={enabledProviders => void update({ enabledProviders })} />}
    <TooltipProvider delay={450}>
      <SidebarProvider className="h-svh min-h-0" style={{ '--sidebar-width': `${sidebar.width}px` } as React.CSSProperties}>
        <SidebarEdge panel={sidebar} />
        <AppSidebar shown={shown} apps={apps} app={app} pick={pick} usage={usage} onUsage={() => setUsage(true)} projects={projects} activeSession={usage || starting ? null : (session?.id ?? null)} activeProject={usage || starting ? null : (project?.id ?? null)} plansActive={!usage && !starting && !session && !project && effectiveHome === 'plans'} planTasksCount={planTasksCount} home={!usage && !starting && !session && !project && effectiveHome === 'sessions'} starting={!usage && starting !== null} onNew={() => { setUsage(false); setStarting({ project: session?.projectId ?? project?.id ?? null, folder: project?.path }) }} sync={sync} onPlans={() => { setUsage(false); setStarting(null); setSessionId(null); setProjectId(null); setHomePage('plans') }} onHome={() => { setUsage(false); setStarting(null); setSessionId(null); setProjectId(null); setHomePage('sessions') }} onOpen={open} onOpenProject={openProject} onArrange={move} onRename={setRenaming} onDelete={target => setDeleting('project' in target ? { project: raw?.find(p => p.id === target.project.id) ?? target.project } : target)} onSearch={() => setSearching(true)} onSettings={() => setConfiguring(true)} />
        <SidebarInset className="h-svh min-w-0 overflow-hidden">
          <ErrorBoundary resetKey={usage ? 'usage' : starting ? 'new' : session ? `s:${session.id}` : project ? `p:${project.id}` : (effectiveHome ?? 'loading')}>
            <Suspense>{usage ? (
              <UsagePage projects={projects} onOpen={(id) => open(id)} />
            ) : starting && projects && settings ? (
              !enabled?.length ? <div className="p-8"><button onClick={() => setConfiguring(true)}>Choose a provider in Settings</button></div> : <NewSession projects={projects} projectId={starting.project} initialFolder={starting.folder} initialDraft={starting.draft} claude={claude} options={settings.chat} models={settings.chatModels} settings={settings} onOptions={(chat) => remember({ chat })} onCheckClaude={() => void check(true)} onStarted={(id) => open(id)} />
            ) : session ? (
              <SessionView key={session.id} onUsage={() => setUsage(true)} session={session} parentTitle={session.forkedFrom ? (sessions.get(session.forkedFrom)?.title ?? null) : null} jump={jump} claude={claude} startOn={startOn} settings={settings} onChatOptions={(chat) => remember({ chat })} onCheckClaude={() => void check(true)} onOpenSession={open} onOpenProject={() => openProject(session.projectId)} />
            ) : project ? (
              <ProjectView key={JSON.stringify([project.id, enabled])} project={project} tab={projectTab} onTab={setProjectTab} claude={claude} onCheckClaude={() => void check(true)} onNew={() => setStarting({ project: project.id, folder: project.path })} onOpen={open} />
            ) : effectiveHome === 'plans' ? (
              <PlansPage plans={plans} error={plansError} projects={projects} onOpenProjectPlan={(id) => openProject(id, 'plan')} onStartWithPlan={({ projectId: id, folder, draft }) => { setUsage(false); setSessionId(null); setProjectId(null); setStarting({ project: id, folder, draft }) }} />
            ) : effectiveHome === 'sessions' ? (
              <Home projects={shown} filter={app} error={error} sync={sync} syncing={syncing} onSync={() => void syncAll()} onOpen={open} onAddRoot={() => void addRoot()} />
            ) : null}</Suspense>
          </ErrorBoundary>
        </SidebarInset>
      </SidebarProvider>
      <Suspense>{searched && <SearchPalette open={searching} projects={projects} onOpenChange={setSearching} onOpen={open} />}</Suspense>
      <Suspense>{configured && <SettingsDialog open={configuring} onOpenChange={setConfiguring} settings={settings} onUpdate={(patch) => void update(patch)} onAddRoot={() => void addRoot()} sync={sync} claude={claude} onCheckClaude={() => void check(true)} />}</Suspense>
      <DeleteDialog target={deleting} onClose={() => setDeleting(null)} onDelete={(target) => void remove(target)} />
      <RenameDialog target={renaming} onClose={() => setRenaming(null)} onRename={(target, name) => void rename(target, name)} />
      <Toaster />
      {Dials && <Suspense><Dials /></Suspense>}
    </TooltipProvider>
    </EnabledProviders.Provider>
  )
}

/** True from the first time something is opened, so it can still close the way it always has. */
function useOpened(open: boolean): boolean {
  const [opened, setOpened] = useState(open)
  if (open && !opened) setOpened(true)
  return opened || open
}

/** Where the sidebar ends, while it is open beside the page. */
function SidebarEdge({ panel }: { panel: ReturnType<typeof usePanelWidth> }) {
  const { state, isMobile } = useSidebar()
  if (isMobile || state !== 'expanded') return null
  return <ResizeHandle label="Resize sidebar" panel={panel} side="left" className="fixed inset-y-0 -translate-x-1/2" style={{ left: 'var(--sidebar-width)' }} />
}
