import { useState, type DragEvent } from 'react'
import { ChevronRightIcon, ChartColumnIcon, ClockArrowDownIcon, GitForkIcon, LayoutListIcon, ListTodoIcon, SearchIcon, SquarePenIcon, SettingsIcon } from 'lucide-react'
import { useChatState } from '@/hooks/use-chat'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Kbd } from '@/components/ui/kbd'
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarMenuSkeleton, SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem,
  SidebarTrigger, useSidebar,
} from '@/components/ui/sidebar'
import { Spinner } from '@/components/ui/spinner'
import { Hint, isMac, mod } from '@/components/hint'
import { RowMenu } from '@/components/row-menu'
import { LiveDot } from '@/components/sync-badge'
import { useReorder } from '@/hooks/use-reorder'
import { LimitRings } from '@/components/usage/limit-rings'
import { AppLogo } from '@/components/app-logo'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ago, fullDate, whole } from '@/lib/format'
import { isLatestFirst, keepHidden } from '@/lib/reorder'
import { cn } from '@/lib/utils'
import type { DeleteTarget } from '@/components/delete-dialog'
import type { RenameTarget } from '@/components/rename-dialog'
import { APP_NAMES, type ProjectSummary, type SessionApp, type SessionSummary, type SyncStatus } from '@shared/types'

interface AppSidebarProps {
  shown: ProjectSummary[] | null
  apps: Set<SessionApp>
  app: SessionApp | 'all'
  pick: (next: SessionApp | 'all') => void
  projects: ProjectSummary[] | null
  activeSession: string | null
  activeProject: string | null
  plansActive: boolean
  planTasksCount: number
  home: boolean
  starting: boolean
  onNew: () => void
  sync: SyncStatus | null
  onPlans: () => void
  onHome: () => void
  onOpen: (sessionId: string) => void
  onOpenProject: (projectId: string) => void
  /** The list of projects when `projectId` is null, otherwise the sessions of that project. */
  onArrange: (projectId: string | null, ids: string[]) => void
  onRename: (target: RenameTarget) => void
  onDelete: (target: DeleteTarget) => void
  onSearch: () => void
  onSettings: () => void
  usage: boolean
  onUsage: () => void
}

const SHOWN = 3
/** Projects worked on in this time start open. The rest start folded. */
const RECENT = 7 * 24 * 60 * 60 * 1000
const AGENT_TAB = '-mb-px min-w-0 flex-auto rounded-none border-b-2 border-transparent px-1.5 text-sidebar-foreground/75 hover:bg-transparent hover:text-foreground aria-pressed:border-foreground aria-pressed:bg-transparent aria-pressed:font-semibold aria-pressed:text-foreground'

export function AppSidebar({ shown, apps, app, pick, projects, activeSession, activeProject, plansActive, planTasksCount, home, starting, onNew, sync, onPlans, onHome, onOpen, onOpenProject, onArrange, onRename, onDelete, onSearch, onSettings, usage, onUsage }: AppSidebarProps) {
  const ids = shown?.map((p) => p.id) ?? []
  // Moving what is shown keeps the hidden ones where they were.
  const order = useReorder(ids, (next) => onArrange(null, keepHidden(projects?.map((p) => p.id) ?? [], next)))
  const { isMobile, setOpenMobile } = useSidebar()
  const then = (run: () => void) => () => {
    run()
    if (isMobile) setOpenMobile(false)
  }
  return (
    <Sidebar>
      <SidebarHeader className="gap-2 p-0">
        <div className={cn('titlebar flex h-13 shrink-0 items-center gap-2 pr-2 pl-4', isMac && !isMobile && 'pl-21')}>
          <Hint label="Hide sidebar" keys={`${mod}B`}>
            <SidebarTrigger className="ml-auto text-muted-foreground" />
          </Hint>
        </div>
        <LimitRings onOpen={then(onUsage)} />
        <SidebarMenu className="px-2">
          <SidebarMenuItem>
            <SidebarMenuButton isActive={starting} aria-current={starting ? 'page' : undefined} onClick={then(onNew)}>
              <SquarePenIcon />
              <span>New session</span>
              <Kbd className="ml-auto bg-transparent">{mod}N</Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={then(onSearch)}>
              <SearchIcon />
              <span>Search</span>
              <Kbd className="ml-auto bg-transparent">{mod}K</Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton isActive={plansActive} aria-current={plansActive ? 'page' : undefined} onClick={then(onPlans)}>
              <ListTodoIcon />
              <span>Plans</span>
              {planTasksCount > 0 && <span className="ml-auto text-xs text-subtle tabular-nums">{whole(planTasksCount)}</span>}
              {planTasksCount === 0 && <Kbd className="ml-auto bg-transparent">{mod}L</Kbd>}
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton isActive={home} aria-current={home ? 'page' : undefined} onClick={then(onHome)}>
              <LayoutListIcon />
              <span>All sessions</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        {apps.size > 1 && (
          <div className="@container px-2 pb-1">
            <ToggleGroup aria-label="Show sessions from" size="sm" spacing={1} value={[app]} onValueChange={(v) => v[0] && pick(v[0] as SessionApp | 'all')} className={cn('w-full rounded-none border-b border-sidebar-border data-[size=sm]:rounded-none', apps.size > 2 && 'grid grid-cols-2')}>
              <ToggleGroupItem value="all" className={AGENT_TAB}>All</ToggleGroupItem>
              {(Object.keys(APP_NAMES) as SessionApp[]).filter((id) => apps.has(id)).map((id) => (
                <ToggleGroupItem key={id} value={id} aria-label={APP_NAMES[id]} title={`Only ${APP_NAMES[id]} sessions`} className={cn(AGENT_TAB, 'gap-1.5')}>
                  <AppLogo app={id} />
                  <span className="truncate">{id === 'claude' ? 'Claude' : APP_NAMES[id]}</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        )}
      </SidebarHeader>
      <SidebarContent className="scroll-area [scrollbar-gutter:auto]">
        <SidebarGroup>
          <SidebarGroupLabel className="mb-1">Projects</SidebarGroupLabel>
          {shown && !isLatestFirst(shown) && (
            <Hint label="Sort by latest">
              <Button variant="ghost" size="icon-xs" aria-label="Sort projects by latest" className="absolute top-3 right-2.5 text-subtle" onClick={() => onArrange(null, [])}><ClockArrowDownIcon /></Button>
            </Hint>
          )}
          <SidebarGroupContent>
            <SidebarMenu ref={order.list} className="relative gap-2.5 data-dragging:[&_[data-slot=collapsible-content]]:hidden data-dragging:[&_[data-slot=collapsible-trigger]_svg]:rotate-0">
              {shown === null && Array.from({ length: 5 }, (_, i) => <SidebarMenuItem key={i}><SidebarMenuSkeleton /></SidebarMenuItem>)}
              {shown?.map((project, index) => (
                <ProjectItem
                  key={project.id}
                  project={project}
                  activeSession={activeSession}
                  active={project.id === activeProject}
                  startOpen={Date.now() - project.updatedAt < RECENT}
                  onDragStart={order.start(project.id)}
                  onUp={index > 0 ? () => void order.place(project.id, ids[index - 1]!, false) : undefined}
                  onDown={index < ids.length - 1 ? () => void order.place(project.id, ids[index + 1]!, true) : undefined}
                  onArrange={(next) => onArrange(project.id, keepHidden(projects?.find((p) => p.id === project.id)?.sessions.map((s) => s.id) ?? [], next))}
                  onRename={onRename}
                  onDelete={onDelete}
                  onOpen={(id) => then(() => onOpen(id))()}
                  onOpenProject={then(() => onOpenProject(project.id))}
                />
              ))}
              {projects?.length === 0 && <p className="px-2 py-1 text-xs text-subtle">No sessions yet.</p>}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="gap-0 border-t border-sidebar-border">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton isActive={usage} aria-current={usage ? 'page' : undefined} onClick={then(onUsage)}>
              <ChartColumnIcon />
              <span>Usage</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={then(onSettings)}>
              <SettingsIcon />
              <span>Settings</span>
              <Kbd className="ml-auto bg-transparent">{mod},</Kbd>
              <SyncDot sync={sync} />
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  )
}

interface RowProps {
  onDragStart: (event: DragEvent) => void
  onUp?: () => void
  onDown?: () => void
}

interface ProjectItemProps extends RowProps {
  project: ProjectSummary
  activeSession: string | null
  active: boolean
  startOpen: boolean
  onArrange: (ids: string[]) => void
  onRename: (target: RenameTarget) => void
  onDelete: (target: DeleteTarget) => void
  onOpen: (id: string) => void
  onOpenProject: () => void
}

function ProjectItem({ project, activeSession, active, startOpen, onDragStart, onUp, onDown, onArrange, onRename, onDelete, onOpen, onOpenProject }: ProjectItemProps) {
  const holdsActive = project.sessions.some((s) => s.id === activeSession)
  const [choice, setChoice] = useState<boolean | null>(null)
  // Decided once, so moving a project up or down does not open or close it.
  const [opened] = useState(startOpen)
  const [all, setAll] = useState(false)
  const [menu, setMenu] = useState(false)
  const open = choice ?? (opened || holdsActive)
  const sessions = all ? project.sessions : project.sessions.filter((s, i) => i < SHOWN || s.id === activeSession)
  const ids = project.sessions.map((s) => s.id)
  const order = useReorder(ids, onArrange)
  return (
    <Collapsible open={open} onOpenChange={setChoice} render={<SidebarMenuItem data-row={project.id} />}>
      <div className="group/row relative" onContextMenu={(e) => { e.preventDefault(); setMenu(true) }}>
        <SidebarMenuButton size="sm" draggable onDragStart={onDragStart} title={project.path} isActive={active} aria-current={active ? 'page' : undefined} className="pl-7 text-sm" onClick={onOpenProject}>
          <span dir="auto" className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
          <span className={cn('ml-auto shrink-0 text-xs text-subtle tabular-nums group-hover/row:invisible', menu && 'invisible')}>{whole(project.sessions.length)}</span>
        </SidebarMenuButton>
        <CollapsibleTrigger aria-label={`${open ? 'Hide' : 'Show'} the sessions in ${project.name}`} className="group/project absolute top-0.5 left-0.5 flex size-6 items-center justify-center rounded-md text-subtle outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring">
          <ChevronRightIcon className="size-3.5 transition-transform duration-150 ease-out group-data-panel-open/project:rotate-90" />
        </CollapsibleTrigger>
        <RowMenu name={project.name} open={menu} onOpenChange={setMenu} onUp={onUp} onDown={onDown} onLatest={isLatestFirst(project.sessions) ? undefined : () => onArrange([])} onRename={() => onRename({ project })} deleteLabel="Delete project" onDelete={() => onDelete({ project })} />
      </div>
      <CollapsibleContent>
        <SidebarMenuSub ref={order.list} className="relative mr-0 ml-[0.9rem] gap-px border-sidebar-border pr-0 pl-2">
          {sessions.map((session) => {
            const at = ids.indexOf(session.id)
            return (
              <SessionItem
                key={session.id}
                session={session}
                active={session.id === activeSession}
                onDragStart={order.start(session.id)}
                onUp={at > 0 ? () => void order.place(session.id, ids[at - 1]!, false) : undefined}
                onDown={at < ids.length - 1 ? () => void order.place(session.id, ids[at + 1]!, true) : undefined}
                onRename={() => onRename({ session })}
                onDelete={() => onDelete({ session })}
                onOpen={() => onOpen(session.id)}
              />
            )
          })}
          {sessions.length < project.sessions.length && (
            <SidebarMenuSubItem>
              <SidebarMenuSubButton size="sm" render={<button type="button" onClick={() => setAll(true)} />} className="w-full text-subtle">
                Show {project.sessions.length - sessions.length} more
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          )}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  )
}

interface SessionItemProps extends RowProps {
  session: SessionSummary
  active: boolean
  onRename: () => void
  onDelete: () => void
  onOpen: () => void
}

function SessionItem({ session, active, onDragStart, onUp, onDown, onRename, onDelete, onOpen }: SessionItemProps) {
  const [menu, setMenu] = useState(false)
  const chat = useChatState(session.id)
  return (
    <SidebarMenuSubItem data-row={session.id} className="group/row" onContextMenu={(e) => { e.preventDefault(); setMenu(true) }}>
      <SidebarMenuSubButton
        isActive={active}
        aria-current={active ? 'page' : undefined}
        render={<button type="button" draggable onDragStart={onDragStart} onClick={onOpen} title={`${session.title}${session.agent !== 'claude' ? '\n' + APP_NAMES[session.agent] : ''}\nLast activity ${fullDate(session.updatedAt)}`} />}
        className={cn('w-full text-left group-hover/row:pr-7', menu && 'pr-7')}
      >
        {chat === 'waiting' ? <span aria-hidden className={cn('mx-[3px] size-1.5 shrink-0 rounded-full', active ? 'bg-current' : 'bg-tone-fix')} /> : chat === 'working' ? <Spinner className="size-3" /> : session.syncState === 'live' && <LiveDot />}
        {session.syncState === 'syncing' && !chat && <Spinner className="size-3" />}
        {session.forkedFrom && <GitForkIcon aria-label="Fork" className="size-3! text-subtle!" />}
        {session.agent !== 'claude' && <AppLogo app={session.agent} className="size-3" />}
        <span dir="auto" className="min-w-0 flex-1 truncate">{session.title}</span>
        {chat === 'waiting' && !active && <span className="ml-auto shrink-0 text-xs text-tone-fix">Needs you</span>}
      </SidebarMenuSubButton>
      <RowMenu name={session.title} open={menu} onOpenChange={setMenu} onUp={onUp} onDown={onDown} onRename={onRename} deleteLabel="Delete session" onDelete={onDelete} />
    </SidebarMenuSubItem>
  )
}

function SyncDot({ sync }: { sync: SyncStatus | null }) {
  if (!sync) return null
  const busy = sync.phase !== 'idle'
  const found = sync.roots.some((r) => r.exists)
  const text = sync.progress && sync.progress.total > 1 ? `Reading session ${Math.min(sync.progress.done + 1, sync.progress.total)} of ${sync.progress.total}` : busy ? 'Syncing' : !found ? 'Session data not found' : sync.mode === 'watching' ? 'Watching for changes' : `Last checked ${sync.lastScanAt ? ago(sync.lastScanAt) : 'never'}`
  return (
    <span role="status" title={text} className="flex size-4 shrink-0 items-center justify-center">
      {busy ? <Spinner className="size-3 text-subtle" /> : <span aria-hidden className={cn('size-1.5 rounded-full', found ? 'bg-tone-ship' : 'bg-tone-fix')} />}
      <span className="sr-only">{text}</span>
    </span>
  )
}
