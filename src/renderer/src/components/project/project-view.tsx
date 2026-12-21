import { lazy, Suspense, useState } from 'react'
import { BookOpenTextIcon, CalendarIcon, LayersIcon, MessageSquareIcon, SquarePenIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SessionHeadings, SessionRow } from '@/components/home'
import { ProjectTimeline } from '@/components/project/project-timeline'
import { Fact, Facts, TitleBar, TitleBarRow } from '@/components/title-bar'
import { useAiJob } from '@/hooks/use-ai-job'
import { count, range } from '@/lib/format'
import { useEnabledProviders } from '@/components/providers'
import type { ClaudeStatus, ProjectSummary } from '@shared/types'

const WhatsNewPanel = lazy(() => import('@/components/project/whats-new-panel').then((m) => ({ default: m.WhatsNewPanel })))
const PlanPanel = lazy(() => import('@/components/project/plan-panel').then((m) => ({ default: m.PlanPanel })))
const StoryPanel = lazy(() => import('@/components/project/story-panel').then((m) => ({ default: m.StoryPanel })))

export type ProjectTab = 'sessions' | 'timeline' | 'story' | 'plan' | 'news'

interface ProjectViewProps {
  project: ProjectSummary
  tab: ProjectTab
  onTab: (tab: ProjectTab) => void
  claude: ClaudeStatus | null
  onCheckClaude: () => void
  onNew: () => void
  onOpen: (sessionId: string, entryId?: string) => void
}

export function ProjectView({ project, tab: selectedTab, onTab, claude, onCheckClaude, onNew, onOpen }: ProjectViewProps) {
  const ai = useEnabledProviders().includes('claude')
  const tab = !ai && selectedTab === 'story' ? 'sessions' : selectedTab
  const job = useAiJob(`story:${project.id}`)
  const [choosing, setChoosing] = useState(false)
  const running = job.state.phase === 'running'
  const requests = project.sessions.reduce((n, s) => n + s.promptCount, 0)
  return (
    <Tabs value={tab} onValueChange={(value) => onTab(value as ProjectTab)} className="flex h-full min-h-0 flex-col gap-0">
      <TitleBar
        title={project.name}
        actions={<>
          <Button size="sm" variant="outline" onClick={onNew}><SquarePenIcon data-icon="inline-start" />New session</Button>
          {ai && ((tab !== 'plan' && tab !== 'news') || running) &&
          <Button size="sm" onClick={() => { onTab('story'); if (!running) setChoosing(true) }} disabled={tab === 'story' && (choosing || running)}>
            {running ? <Spinner data-icon="inline-start" /> : <BookOpenTextIcon data-icon="inline-start" />}
            {running ? 'Generating story' : 'Generate project story'}
          </Button>}
        </>}
      />
      <TitleBarRow>
        <TabsList>
          <TabsTrigger value="sessions" className="px-2.5">Sessions</TabsTrigger>
          <TabsTrigger value="timeline" className="px-2.5">Timeline</TabsTrigger>
          {ai && <TabsTrigger value="story" className="px-2.5">Story</TabsTrigger>}
          <TabsTrigger value="plan" className="px-2.5">Plan</TabsTrigger>
          <TabsTrigger value="news" className="px-2.5">What’s new</TabsTrigger>
        </TabsList>
        <div className="text-sm text-muted-foreground">
          <Facts>
            {project.sessions.length > 0 && <Fact icon={<CalendarIcon aria-hidden />}>{range(Math.min(...project.sessions.map((s) => s.startedAt)), project.updatedAt)}</Fact>}
            <Fact icon={<LayersIcon aria-hidden />}>{count(project.sessions.length, 'session')}</Fact>
            <Fact icon={<MessageSquareIcon aria-hidden />}>{count(requests, 'request')}</Fact>
          </Facts>
        </div>
      </TitleBarRow>
      <Suspense>{tab === 'sessions' ? (
        <div className="scroll-area min-h-0 flex-1 border-t">
          <div className="w-full max-w-[110rem] px-5 pb-16 md:px-8">
            <SessionHeadings><span className="truncate" title={project.path}>{project.path}</span></SessionHeadings>
            <ul className="pt-2">
              {project.sessions.map((session) => <SessionRow key={session.id} session={session} project={false} onOpen={() => onOpen(session.id)} />)}
            </ul>
          </div>
        </div>
      ) : tab === 'timeline' ? (
        <ProjectTimeline project={project} onOpen={onOpen} />
      ) : tab === 'plan' ? (
        <PlanPanel project={project} />
      ) : tab === 'news' ? (
        <WhatsNewPanel project={project} onOpen={onOpen} />
      ) : (
        <StoryPanel project={project} job={job} choosing={choosing} onChoosing={setChoosing} claude={claude} onCheckClaude={onCheckClaude} onOpen={onOpen} />
      )}</Suspense>
    </Tabs>
  )
}
