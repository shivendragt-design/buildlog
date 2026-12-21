import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react'
import { ClipboardCopyIcon, HeadingIcon, ListIcon, SquareCheckIcon, TriangleAlertIcon, TypeIcon } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/toast'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { isMac, mod } from '@/components/hint'
import { Message } from '@/components/home'
import { copyForClaude, PlanCopy } from '@/components/project/plan-copy'
import { PlanDone } from '@/components/project/plan-done'
import { PlanGrip } from '@/components/project/plan-grip'
import { PlanTaskItem } from '@/components/project/plan-item'
import { errorText } from '@/hooks/use-ai-job'
import { blockKind, doneItems, highlighted, planExtensions, restoreDone, setBlock, setDone, settleTicks, type BlockKind } from '@/lib/plan-editor'
import { planPicks, type PlanDoc } from '@shared/plan'
import type { ProjectSummary } from '@shared/types'

const FRESH: PlanDoc = { type: 'doc', content: [{ type: 'taskList', content: [{ type: 'taskItem', content: [{ type: 'paragraph' }] }] }, { type: 'paragraph' }] }
const KINDS: [BlockKind, string, typeof ListIcon][] = [['task', 'Checkbox', SquareCheckIcon], ['bullet', 'Bullet', ListIcon], ['heading', 'Heading', HeadingIcon], ['text', 'Text', TypeIcon]]

/** The plan belongs to the project. Its sessions open the same one. */
export type PlanOwner = Pick<ProjectSummary, 'id' | 'name'>

export function PlanPanel({ project }: { project: PlanOwner }) {
  const [plan, setPlan] = useState<PlanDoc | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    window.buildlog.getPlan(project.id).then((doc) => !stopped && setPlan(doc ?? FRESH), (e) => !stopped && setError(errorText(e)))
    return () => {
      stopped = true
    }
  }, [project.id])

  if (error) return <Message title="The plan could not be loaded" text={error} />
  if (!plan)
    return (
      <div className="flex w-full max-w-3xl flex-1 flex-col gap-4 border-t px-5 pt-16 md:px-8" aria-busy="true" aria-label="Loading the plan">
        {['w-1/2', 'w-2/3', 'w-2/5'].map((width) => <Skeleton key={width} className={`h-5 ${width}`} />)}
      </div>
    )
  return <PlanEditor project={project} plan={plan} />
}

/** Saves shortly after the last change, and at once when the page goes away. */
function useSaving(editor: Editor, projectId: string, lastWritten: React.MutableRefObject<string | null>) {
  const [failed, setFailed] = useState<string | null>(null)
  const [save, setSave] = useState<() => void>(() => () => {})
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let dirty = false
    const write = () => {
      clearTimeout(timer)
      dirty = false
      const doc = editor.getJSON() as PlanDoc
      lastWritten.current = JSON.stringify(doc)
      window.buildlog.savePlan(projectId, doc).then(() => setFailed(null), (e) => {
        dirty = true
        setFailed(errorText(e))
      })
    }
    const changed = () => {
      dirty = true
      clearTimeout(timer)
      timer = setTimeout(write, 300)
    }
    const closing = () => {
      settleTicks(editor)
      if (dirty) {
        const doc = editor.getJSON() as PlanDoc
        lastWritten.current = JSON.stringify(doc)
        if (window.buildlog.savePlanNow(projectId, doc)) dirty = false
      }
    }
    editor.on('update', changed)
    window.addEventListener('beforeunload', closing)
    setSave(() => write)
    return () => {
      settleTicks(editor)
      if (dirty) write()
      clearTimeout(timer)
      editor.off('update', changed)
      window.removeEventListener('beforeunload', closing)
    }
  }, [editor, projectId, lastWritten])
  return { failed, save }
}

function PlanEditor({ project, plan }: { project: PlanOwner; plan: PlanDoc }) {
  const page = useRef<HTMLDivElement>(null)
  const lastWritten = useRef<string | null>(null)
  const [copying, setCopying] = useState<PlanDoc | null>(null)
  const extensions = useMemo(() => planExtensions(PlanTaskItem), [])
  const editor = useEditor({
    extensions,
    content: plan,
    injectCSS: false,
    autofocus: plan === FRESH ? 'start' : false,
    editorProps: {
      attributes: { class: 'plan', 'aria-label': `Plan for ${project.name}`, role: 'textbox', 'aria-multiline': 'true' },
      handleClick: (_view, _pos, event) => {
        const link = (event.target as HTMLElement).closest?.('a')
        if (!link || !(event.metaKey || event.ctrlKey)) return false
        window.open(link.href)
        return true
      },
    },
  })
  useEffect(() => {
    return window.buildlog.onPlanChanged((event) => {
      if (event.projectId !== project.id || !event.doc || editor.isDestroyed) return
      const incoming = JSON.stringify(event.doc)
      if (incoming === lastWritten.current || incoming === JSON.stringify(editor.getJSON())) return
      editor.commands.setContent(event.doc, { emitUpdate: false })
    })
  }, [editor, project.id])
  const { kind, done, some, chosen } = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const picks = planPicks(e.state.doc.toJSON())
      return { kind: blockKind(e.state), done: doneItems(e.state.doc), some: picks.length > 0, chosen: highlighted(e.state, picks) }
    },
  })
  const { failed, save } = useSaving(editor, project.id, lastWritten)

  // Highlighted lines are copied at once. Otherwise the window asks what to take.
  const copy = () => {
    const doc = editor.state.doc.toJSON() as PlanDoc
    if (chosen.length) void copyForClaude(project.name, doc, new Set(chosen))
    else setCopying(doc)
  }
  const remove = (id: string) => {
    const at = done.findIndex((d) => d.id === id)
    const entry = done[at]
    if (!entry) return
    editor.commands.command(({ state, dispatch }) => setDone((now) => now.filter((d) => d.id !== id))(state, dispatch))
    const note = toast.add({
      title: 'Deleted from the plan',
      type: 'success',
      actionProps: {
        children: 'Undo',
        onClick: () => {
          toast.close(note)
          if (!editor.isDestroyed) editor.commands.command(({ state, dispatch }) => setDone((now) => now.toSpliced(at, 0, entry))(state, dispatch))
        },
      },
    })
  }

  return (
    <div className="@container flex min-h-0 flex-1 flex-col border-t">
      <div className="shrink-0 border-b">
        <div className="flex h-11 w-full items-center justify-between gap-3 pr-4 pl-5 md:pl-8" onMouseDown={(e) => e.preventDefault()}>
          <ToggleGroup size="sm" spacing={0.5} value={kind ? [kind] : []} aria-label="Kind of line" className="-ml-1.5">
            {KINDS.map(([id, label, Icon]) => (
              <ToggleGroupItem key={id} value={id} aria-label={label} title={label} className="text-muted-foreground" onClick={() => setBlock(editor, id)}>
                <Icon data-icon="inline-start" /><span className="hidden @xl:inline">{label}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Button variant="outline" size="sm" disabled={!some} onClick={copy} title={chosen.length ? 'Copy the highlighted lines for an agent' : 'Choose what to copy. You can also highlight lines first.'} className="tabular-nums">
            <ClipboardCopyIcon data-icon="inline-start" />{chosen.length ? `Copy ${chosen.length} selected` : 'Copy for Agent'}
          </Button>
        </div>
      </div>

      <div className="scroll-area min-h-0 flex-1">
        <div data-plan-page className="flex min-h-full w-full max-w-3xl flex-col px-5 pt-6 pb-16 md:px-8">
          {failed && (
            <Alert variant="destructive" className="mb-6">
              <TriangleAlertIcon />
              <AlertTitle>Your last changes are not saved</AlertTitle>
              <AlertDescription>{failed}</AlertDescription>
              <AlertAction><Button variant="outline" size="xs" onClick={save}>Try again</Button></AlertAction>
            </Alert>
          )}
          {/* Here ⌘B means bold. Elsewhere it hides the sidebar. */}
          <div ref={page} className="relative -ml-6 pl-6" onKeyDown={(e) => { if (e.key === 'b' && (e.metaKey || e.ctrlKey)) e.stopPropagation() }}>
            <EditorContent editor={editor} />
            <PlanGrip editor={editor} page={page} />
          </div>
          <PlanDone items={done} onRestore={(id) => editor.commands.command(({ state, dispatch }) => restoreDone(id)(state, dispatch))} onDelete={remove} />
          {/* A click on the empty part of the page starts writing at the end. */}
          <div className="flex-1 cursor-text" onMouseDown={(e) => { e.preventDefault(); editor.commands.focus('end') }} />
        </div>
      </div>

      <footer className="shrink-0 border-t">
        <div className="flex w-full items-center gap-x-5 py-2 pr-4 pl-5 text-xs text-subtle md:pl-8">
          <span className="hidden items-center gap-x-5 @2xl:flex">
            <Shortcut keys={['Shift', 'Enter']}>details</Shortcut>
            <Shortcut keys={['Tab']}>indent</Shortcut>
            <Shortcut keys={[mod.trim(), 'Enter']}>done</Shortcut>
            <Shortcut keys={[isMac ? '⌥' : 'Alt', '↑↓']}>move</Shortcut>
          </span>
          <span className="ml-auto whitespace-nowrap">Saved on this computer</span>
        </div>
      </footer>

      {copying && <PlanCopy project={project.name} doc={copying} onClose={() => setCopying(null)} />}
    </div>
  )
}

function Shortcut({ keys, children }: { keys: string[]; children: string }) {
  return <span className="flex items-center gap-1.5">{keys.map((key) => <Kbd key={key}>{key}</Kbd>)}{children}</span>
}
