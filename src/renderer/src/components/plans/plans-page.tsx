import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRightIcon, CheckIcon, ChevronRightIcon, ClipboardCopyIcon, FolderOpenIcon, FolderPlusIcon, ListFilterIcon, PencilIcon, PlayIcon, PlusIcon, SearchIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toast } from '@/components/ui/toast'
import { Message } from '@/components/home'
import { copyForClaude } from '@/components/project/plan-copy'
import { TitleBar, TitleBarRow } from '@/components/title-bar'
import { errorText } from '@/hooks/use-ai-job'
import { ago, count, date, fullDate, middleTruncate, whole } from '@/lib/format'
import { cn } from '@/lib/utils'
import { addTaskToDoc, EMPTY_PLAN, itemDetails, itemTitle, matchingTask, planRequest, planTasks, restoreDoneInDoc, toggleTaskInDoc, updateTaskInDoc, type DoneItem, type PlanDoc, type PlanTaskItem } from '@shared/plan'
import { NO_PROJECT, type ProjectPlan, type ProjectSummary } from '@shared/types'

interface PlansPageProps {
  plans: ProjectPlan[] | null
  error: string | null
  projects: ProjectSummary[] | null
  onOpenProjectPlan: (projectId: string) => void
  onStartWithPlan: (target: { projectId: string; folder: string; draft: string }) => void
}

export function PlansPage({ plans, error, projects, onOpenProjectPlan, onStartWithPlan }: PlansPageProps) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'open' | 'all' | 'unmapped'>('open')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [focusId, setFocusId] = useState<string | null>(null)
  // Undo survives a filtered card disappearing, but must not interrupt the project editor.
  const undoToasts = useRef(new Set<string>())
  useEffect(() => {
    const active = undoToasts.current
    return () => { for (const id of active) toast.close(id) }
  }, [])
  const newNameInput = useRef<HTMLInputElement>(null)

  const existingWithoutPlan = useMemo(() => {
    const have = new Set((plans ?? []).map((p) => p.projectId))
    return (projects ?? []).filter((p) => p.id !== NO_PROJECT && !have.has(p.id))
  }, [plans, projects])

  const parsed = useMemo(() => (plans ?? []).map((plan) => ({
    plan,
    tasks: planTasks(plan.doc),
    done: plan.doc.attrs?.done ?? [],
  })), [plans])

  const totalOpen = useMemo(() => parsed.reduce((sum, p) => sum + p.tasks.filter((t) => !t.checked).length, 0), [parsed])
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

  const shown = useMemo(() => parsed.filter(({ plan, tasks, done }) => {
    if (filter === 'unmapped' && plan.mapped) return false
    const openTasks = tasks.filter((t) => !t.checked)
    if (filter === 'open' && !openTasks.length && plan.projectId !== focusId) return false
    if (!words.length) return true
    const haystack = [
      plan.projectName,
      plan.projectPath ?? '',
      ...tasks.flatMap((t) => [t.title, t.details, t.heading ?? '', ...t.within]),
      ...done.map((d) => itemTitle(d.item)),
    ].join(' ').toLowerCase()
    return words.every((w) => haystack.includes(w))
  }), [parsed, filter, words, focusId])

  const createDraft = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const clean = newName.trim()
    if (!clean) return
    try {
      const created = await window.buildlog.createDraftPlan(clean)
      setNewName('')
      setCreating(false)
      setQuery('')
      setFilter('all')
      setFocusId(created.projectId)
    } catch (err) {
      toast.add({ title: 'Could not create project plan', description: errorText(err), type: 'error' })
    }
  }

  const startExistingPlan = async (project: ProjectSummary) => {
    try {
      await window.buildlog.savePlan(project.id, EMPTY_PLAN, null)
      setQuery('')
      setFilter('all')
      setFocusId(project.id)
    } catch (err) {
      toast.add({ title: 'Could not open plan', description: errorText(err), type: 'error' })
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TitleBar
        title="Plans"
        actions={
          <div className="flex items-center gap-2">
            {existingWithoutPlan.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}><FolderPlusIcon data-icon="inline-start" />Add existing project</DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-80 w-72">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Projects without a plan yet</DropdownMenuLabel>
                    {existingWithoutPlan.map((p) => (
                      <DropdownMenuItem key={p.id} onClick={() => void startExistingPlan(p)}>
                        <span className="truncate">{p.name}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button size="sm" onClick={() => { setCreating(true); setTimeout(() => newNameInput.current?.focus(), 0) }}>
              <PlusIcon data-icon="inline-start" />New project plan
            </Button>
          </div>
        }
      />
      <TitleBarRow>
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="h-7 w-56">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput
              value={query}
              aria-label="Filter plans and tasks"
              placeholder="Filter plans and tasks"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
            />
            {query && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear filter" onClick={() => setQuery('')}><XIcon /></InputGroupButton></InputGroupAddon>}
          </InputGroup>
          <ToggleGroup aria-label="Filter projects" variant="outline" size="sm" spacing={0} value={[filter]} onValueChange={(v) => v[0] && setFilter(v[0] as typeof filter)}>
            <ToggleGroupItem value="open">Ready to work</ToggleGroupItem>
            <ToggleGroupItem value="all">All plans</ToggleGroupItem>
            <ToggleGroupItem value="unmapped">Unmapped</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {plans ? `${whole(totalOpen)} open ${totalOpen === 1 ? 'task' : 'tasks'} across ${count(plans.length, 'project')}` : 'Loading…'}
        </span>
      </TitleBarRow>

      <div className="scroll-area min-h-0 flex-1 border-t">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-5 pt-5 pb-16 md:px-8">
          {creating && (
            <form onSubmit={(e) => void createDraft(e)} className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
              <InputGroup className="min-w-56 flex-1">
                <InputGroupInput
                  ref={newNameInput}
                  value={newName}
                  placeholder="Project name (you can map a folder later)…"
                  aria-label="New project plan name"
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && (setCreating(false), setNewName(''))}
                />
              </InputGroup>
              <Button type="submit" size="sm" disabled={!newName.trim()}>Create</Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => { setCreating(false); setNewName('') }}>Cancel</Button>
            </form>
          )}

          {error ? (
            <Message title="Could not load plans" text={error} />
          ) : !plans ? (
            <div className="flex flex-col gap-4 pt-4" aria-busy="true" aria-label="Loading plans">
              {Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-32 w-full rounded-xl" />)}
            </div>
          ) : shown.length === 0 ? (
            <Empty className="min-h-80">
              <EmptyHeader>
                <EmptyMedia variant="icon"><ListFilterIcon /></EmptyMedia>
                <EmptyTitle>{plans.length === 0 ? 'No project plans yet' : 'No matching tasks'}</EmptyTitle>
                <EmptyDescription>
                  {plans.length === 0
                    ? 'Create a project plan here and start writing your checklist. You can map it to a folder whenever you are ready to build.'
                    : filter === 'open'
                      ? 'Nothing open right now. Switch to “All plans” or create a new project plan.'
                      : 'Try clearing the search or filter.'}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex gap-2">
                {plans.length > 0 && filter !== 'all' && <Button variant="outline" size="sm" onClick={() => { setFilter('all'); setQuery('') }}>Show all plans</Button>}
                <Button size="sm" onClick={() => { setCreating(true); setTimeout(() => newNameInput.current?.focus(), 0) }}><PlusIcon data-icon="inline-start" />New project plan</Button>
              </EmptyContent>
            </Empty>
          ) : (
            shown.map(({ plan, tasks, done }) => (
              <ProjectPlanCard
                key={plan.projectId}
                plan={plan}
                tasks={tasks}
                done={done}
                undoToasts={undoToasts.current}
                autoFocusAdd={plan.projectId === focusId}
                onOpenProjectPlan={onOpenProjectPlan}
                onStartWithPlan={onStartWithPlan}
              />
            ))
          )}
        </div>
      </div>
    </div>
  )
}

interface CardProps {
  plan: ProjectPlan
  tasks: PlanTaskItem[]
  done: DoneItem[]
  undoToasts: Set<string>
  autoFocusAdd: boolean
  onOpenProjectPlan: (projectId: string) => void
  onStartWithPlan: (target: { projectId: string; folder: string; draft: string }) => void
}

function ProjectPlanCard({ plan, tasks, done, undoToasts, autoFocusAdd, onOpenProjectPlan, onStartWithPlan }: CardProps) {
  const [newTask, setNewTask] = useState('')
  const [newDetails, setNewDetails] = useState('')
  const [showDetails, setShowDetails] = useState(false)
  const [edit, setEdit] = useState<{ task: PlanTaskItem; doc: PlanDoc } | null>(null)
  const editingId = edit && (edit.doc === plan.doc ? edit.task.id : matchingTask(tasks, edit.task)?.id)
  const [editTitle, setEditTitle] = useState('')
  const [editDetails, setEditDetails] = useState('')
  const [doneOpen, setDoneOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [nameDraft, setNameDraft] = useState(plan.projectName)

  const openTasks = tasks.filter((t) => !t.checked)

  const save = async (next: PlanDoc, expected = plan.doc): Promise<boolean> => {
    try {
      await window.buildlog.savePlan(plan.projectId, next, expected)
      return true
    } catch (e) {
      toast.add({ title: 'Could not save plan', description: errorText(e), type: 'error' })
      return false
    }
  }

  const toggle = async (task: PlanTaskItem) => {
    const now = Date.now()
    const doneId = `${now}-${Math.random().toString(36).slice(2, 8)}`
    const next = toggleTaskInDoc(plan.doc, task.id, now, doneId)
    if (!(await save(next))) return
    const undo = async () => {
      try {
        const current = await window.buildlog.getPlan(plan.projectId)
        if (!current) throw new Error('This plan was moved or deleted.')
        if (task.depth === 0) {
          if (current.attrs?.done?.some((d) => d.id === doneId)) await save(restoreDoneInDoc(current, doneId), current)
        } else {
          const match = JSON.stringify(current) === JSON.stringify(next)
            ? task : matchingTask(planTasks(current), { ...task, checked: true })
          if (!match) throw new Error('The subtask changed. Check its status in the project plan.')
          await save(toggleTaskInDoc(current, match.id), current)
        }
      } catch (e) {
        toast.add({ title: 'Could not undo completion', description: errorText(e), type: 'error' })
      }
    }
    const id = toast.add({
      onClose: () => { undoToasts.delete(id) },
      title: `Completed “${task.title}”`,
      type: 'success',
      actionProps: {
        children: 'Undo',
        onClick: () => {
          toast.close(id)
          void undo()
        },
      },
    })
    undoToasts.add(id)
  }

  const add = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!newTask.trim()) return
    const next = addTaskToDoc(plan.doc, newTask, showDetails ? newDetails : undefined)
    if (!(await save(next))) return
    setNewTask('')
    setNewDetails('')
    setShowDetails(false)
  }

  const saveEdit = async (task: PlanTaskItem) => {
    if (!editTitle.trim() || !edit || task.id !== editingId) return
    const next = updateTaskInDoc(plan.doc, task.id, editTitle, editDetails, edit.task.title)
    if (!(await save(next))) return
    setEdit(null)
  }

  const mapFolder = async (): Promise<ProjectPlan | null> => {
    const folder = await window.buildlog.chooseFolder()
    if (!folder) return null
    try {
      const mapped = await window.buildlog.mapPlanProject(plan.projectId, folder)
      toast.add({ title: `Mapped plan to ${mapped.projectName}`, type: 'success' })
      return mapped
    } catch (e) {
      toast.add({ title: 'Could not map folder', description: errorText(e), type: 'error' })
      return null
    }
  }

  const launch = async (pickedIds: string[]) => {
    const ids = new Set(pickedIds)
    const sourceDoc = plan.doc
    let targetId = plan.projectId
    let targetName = plan.projectName
    let folder = plan.projectPath
    if (!plan.mapped || !folder) {
      const mapped = await mapFolder()
      if (!mapped || !mapped.projectPath) return
      targetId = mapped.projectId
      targetName = mapped.projectName
      folder = mapped.projectPath
    }
    const draft = ids.size ? planRequest(targetName, sourceDoc, ids) : ''
    onStartWithPlan({ projectId: targetId, folder, draft })
  }

  const renameDraft = async () => {
    const clean = nameDraft.trim()
    setRenaming(false)
    if (!clean || clean === plan.projectName) return
    try {
      await window.buildlog.renamePlanProject(plan.projectId, clean)
    } catch (e) {
      toast.add({ title: 'Could not rename project', description: errorText(e), type: 'error' })
    }
  }

  const deleteDraft = async () => {
    try {
      await window.buildlog.deleteDraftPlan(plan.projectId)
      toast.add({ title: `Deleted draft plan “${plan.projectName}”`, type: 'success' })
    } catch (e) {
      toast.add({ title: 'Could not delete draft plan', description: errorText(e), type: 'error' })
    }
  }

  return (
    <section className="rounded-xl border bg-card text-card-foreground">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {renaming ? (
            <form onSubmit={(e) => { e.preventDefault(); void renameDraft() }} className="flex items-center gap-1.5">
              <input
                autoFocus
                aria-label="Project plan name"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => void renameDraft()}
                onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
                className="rounded border bg-background px-2 py-0.5 text-base font-semibold outline-none focus:ring-2 focus:ring-ring"
              />
            </form>
          ) : plan.mapped ? (
            <button type="button" onClick={() => onOpenProjectPlan(plan.projectId)} className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left text-base font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring">
              <span className="truncate">{plan.projectName}</span>
              <ArrowUpRightIcon className="size-3.5 shrink-0 text-subtle" />
            </button>
          ) : (
            <button type="button" onClick={() => { setNameDraft(plan.projectName); setRenaming(true) }} className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left text-base font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring" title="Click to rename draft plan">
              <span className="truncate">{plan.projectName}</span>
            </button>
          )}
          {!plan.mapped && <Badge variant="secondary">Draft · Unmapped</Badge>}
          {plan.projectPath && <span className="hidden truncate font-mono text-xs text-subtle md:inline" title={plan.projectPath}>{middleTruncate(plan.projectPath, 38)}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="pr-1 text-xs text-subtle tabular-nums" title={fullDate(plan.updatedAt)}>Updated {ago(plan.updatedAt)}</span>
          {!plan.mapped && (
            <Button variant="outline" size="xs" onClick={() => void mapFolder()}>
              <FolderOpenIcon data-icon="inline-start" />Map to folder
            </Button>
          )}
          {openTasks.length > 0 && (
            <Button variant="outline" size="xs" onClick={() => void copyForClaude(plan.projectName, plan.doc, new Set(openTasks.map((t) => t.id)))}>
              <ClipboardCopyIcon data-icon="inline-start" />Copy
            </Button>
          )}
          <Button size="xs" onClick={() => void launch(openTasks.map((t) => t.id))}>
            <PlayIcon data-icon="inline-start" />{plan.mapped ? 'Start session' : 'Start project'}
          </Button>
          {!plan.mapped && (confirmingDelete ? (
            <div className="flex items-center gap-1">
              <Button variant="destructive" size="xs" onClick={() => { setConfirmingDelete(false); void deleteDraft() }}>Delete</Button>
              <Button variant="ghost" size="xs" onClick={() => setConfirmingDelete(false)}>Cancel</Button>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Delete ${plan.projectName}`}
              onClick={() => {
                if (openTasks.length > 0 || done.length > 0) setConfirmingDelete(true)
                else void deleteDraft()
              }}
            >
              <Trash2Icon className="text-subtle" />
            </Button>
          ))}
        </div>
      </header>

      <div className="divide-y">
        {openTasks.length > 0 && (
          <ul className="divide-y px-4">
            {openTasks.map((task) => {
              const editing = editingId === task.id
              return (
                <li key={task.id} className="group/task py-2.5" style={{ paddingLeft: task.depth ? `${task.depth * 1.25}rem` : undefined }}>
                  {editing ? (
                    <div className="flex flex-col gap-2">
                      <input
                        autoFocus
                        aria-label="Task title"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void saveEdit(task) }
                          else if (e.key === 'Escape') setEdit(null)
                        }}
                        className="w-full rounded-md border bg-background px-2.5 py-1 text-sm outline-none focus:ring-2 focus:ring-ring"
                      />
                      <Textarea
                        rows={2}
                        value={editDetails}
                        placeholder="Details (optional)"
                        onChange={(e) => setEditDetails(e.target.value)}
                        className="text-xs"
                      />
                      <div className="flex gap-1.5">
                        <Button size="xs" onClick={() => void saveEdit(task)}><CheckIcon data-icon="inline-start" />Save</Button>
                        <Button variant="ghost" size="xs" onClick={() => setEdit(null)}>Cancel</Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2.5">
                      <span className="flex h-5 items-center">
                        <Checkbox checked={false} onCheckedChange={() => void toggle(task)} aria-label={`Complete: ${task.title}`} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="text-sm leading-5 font-medium wrap-break-word">{task.title}</span>
                          {task.heading && <span className="text-xs text-subtle">{task.heading}</span>}
                        </div>
                        {task.details && <p className="mt-0.5 text-xs leading-5 whitespace-pre-wrap text-muted-foreground">{task.details}</p>}
                      </div>
                      <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within/task:opacity-100 group-hover/task:opacity-100">
                        <Button variant="ghost" size="icon-xs" aria-label={`Edit: ${task.title}`} onClick={() => { setEdit({ task, doc: plan.doc }); setEditTitle(task.title); setEditDetails(task.details) }}>
                          <PencilIcon />
                        </Button>
                        <Button variant="outline" size="xs" onClick={() => void launch([task.id])}>
                          Work on this
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        <form onSubmit={(e) => void add(e)} className="flex flex-col gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2 rounded-md px-1 py-0.5 focus-within:ring-2 focus-within:ring-ring">
            <PlusIcon className="size-3.5 shrink-0 text-subtle" />
            <input
              autoFocus={autoFocusAdd}
              value={newTask}
              placeholder="Add a checkbox item… (Enter to save, Shift+Enter for details)"
              aria-label={`Add task to ${plan.projectName}`}
              onChange={(e) => setNewTask(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); setShowDetails(true) }
              }}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle"
            />
            {newTask.trim() && <Button type="submit" variant="secondary" size="xs">Add</Button>}
          </div>
          {showDetails && (
            <div className="pl-5.5">
              <Textarea
                rows={2}
                value={newDetails}
                placeholder="Optional details…"
                onChange={(e) => setNewDetails(e.target.value)}
                className="text-xs"
              />
            </div>
          )}
        </form>

        {done.length > 0 && (
          <Collapsible open={doneOpen} onOpenChange={setDoneOpen} className="px-4 py-2">
            <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="-ml-1.5 text-muted-foreground" />}>
              <ChevronRightIcon data-icon="inline-start" className={cn('transition-transform duration-150', doneOpen && 'rotate-90')} />
              Done <span className="tabular-nums">{whole(done.length)}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul className="pt-1 pb-1">
                {done.map((entry) => {
                  const title = itemTitle(entry.item)
                  const details = itemDetails(entry.item)
                  return (
                    <li key={entry.id} className="flex items-start gap-2.5 py-1 text-sm text-muted-foreground">
                      <span className="flex h-5 items-center">
                        <Checkbox checked onCheckedChange={() => void save(restoreDoneInDoc(plan.doc, entry.id))} aria-label={`Restore: ${title}`} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="line-through wrap-break-word">{title}</p>
                        {details && <p className="text-xs text-subtle">{details}</p>}
                      </div>
                      <time className="shrink-0 text-xs text-subtle tabular-nums">{date(entry.at)}</time>
                    </li>
                  )
                })}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </section>
  )
}
