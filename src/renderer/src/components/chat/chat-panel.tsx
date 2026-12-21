import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckIcon, ChevronRightIcon, FileTextIcon, GlobeIcon, ImageIcon, PencilIcon, SearchIcon, SquareTerminalIcon, WrenchIcon, XIcon, BotIcon } from 'lucide-react'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Message, MessageContent } from '@/components/ui/message'
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport, useMessageScroller } from '@/components/ui/message-scroller'
import { Spinner } from '@/components/ui/spinner'
import { toast } from '@/components/ui/toast'
import { Markdown } from '@/components/markdown'
import { LiveDot } from '@/components/sync-badge'
import { Counts } from '@/components/session/entry-details'
import { DiffView } from '@/components/session/diff-view'
import { Composer } from '@/components/chat/composer'
import { SideTimeline } from '@/components/chat/side-timeline'
import { ContextRing } from '@/components/usage/context-ring'
import { errorText } from '@/hooks/use-ai-job'
import { useChat, useElsewhere } from '@/hooks/use-chat'
import { count } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useProvider } from '@/hooks/use-provider'
import { AGENT_NAMES, pairTurns, type ChatAnswer, type ChatAsk, type ChatBlock, type ChatImage, type ChatMode, type ChatModel, type ChatOptions, type ChatStep, type ChatTurn } from '@shared/chat'
import { NO_PROJECT, type ClaudeStatus, type EntryDetail, type EntrySummary, type SessionSummary } from '@shared/types'

const api = window.buildlog
/** Older messages load when you ask for them. */
const PAGE = 20

interface ChatPanelProps {
  session: SessionSummary
  entries: EntrySummary[]
  beside: boolean
  claude: ClaudeStatus | null
  options: ChatOptions
  models: ChatModel[]
  onOptions: (options: ChatOptions) => void
  onCheckClaude: () => void
  onTimeline: () => void
  onUsage: () => void
}

export function ChatPanel(props: ChatPanelProps) {
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <ChatBody {...props} />
    </MessageScrollerProvider>
  )
}

function ChatBody({ session, entries, beside, claude, options: saved, models, onOptions, onCheckClaude, onTimeline, onUsage }: ChatPanelProps) {
  const chat = useChat(session.id)
  const { scrollToMessage } = useMessageScroller()
  const [draft, setDraft] = useState('')
  const [shown, setShown] = useState(PAGE)
  const [here, setHere] = useState(false)
  const [target, setTarget] = useState<string | null>(null)
  const isClaude = session.agent === 'claude'
  const name = AGENT_NAMES[session.agent]
  const provider = useProvider(session.agent, session.id)
  const providerModels = chat?.reasoning ? provider.models.map((model) => ({ ...model, ...chat.reasoning })) : provider.models
  const options = isClaude ? chat?.options ?? saved : chat?.options ?? provider.options
  const prompts = useMemo(() => entries.filter((e) => e.counted && e.kind === 'prompt'), [entries])
  const recent = prompts.slice(-shown)
  const details = useDetails(session.id, recent)
  const live = chat?.turns ?? []
  const turns = useMemo(() => merge(recent, details, live), [recent, details, live])
  const last = live.at(-1)
  const busy = last?.status === 'working' || last?.status === 'waiting'
  const elsewhere = useElsewhere(session.id, session.updatedAt)

  useEffect(() => {
    if (!target) return
    if (!turns.some((t) => t.id === target)) return
    const timer = setTimeout(() => scrollToMessage(target, { align: 'start' }), 30)
    setTarget(null)
    return () => clearTimeout(timer)
  }, [target, turns, scrollToMessage])

  const pick = (entryId: string) => {
    const at = prompts.findIndex((e) => e.id === entryId)
    if (at !== -1 && prompts.length - at > shown) setShown(prompts.length - at)
    setTarget(entryId)
  }
  const changeOptions = (next: ChatOptions) => {
    if (isClaude) onOptions(next)
    else provider.selectOptions(next)
    void api.setChatOptions(session.id, next)
  }
  const send = async (text: string, images: ChatImage[]) => {
    setDraft('')
    try {
      await api.sendChat(session.id, text, images, options)
    } catch (e) {
      setDraft(text)
      toast.add({ title: 'That was not sent', description: errorText(e), type: 'error' })
    }
  }

  // Another app may have carried on since the last message sent here.
  const context = (chat?.context?.at ?? 0) >= (session.context?.at ?? 0) ? (chat?.context ?? session.context) : session.context
  const meter = context && <ContextRing context={context} sessionId={session.id} onUsage={onUsage} />
  const ready = claude?.state === 'ready'
  const gone = session.syncState === 'archived'
  const blocked = !busy && (elsewhere === 'busy' || (elsewhere === 'idle' && !here))
  const where = session.projectId === NO_PROJECT ? 'its folder' : session.projectName

  return (
    <div className="flex min-h-0 flex-1 border-t">
      <div className="flex min-w-0 flex-1 flex-col">
        <MessageScroller className="flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent className="mx-auto w-full max-w-3xl px-5 py-6 md:px-8">
              {prompts.length > shown && (
                <div className="flex justify-center pb-4"><Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setShown(shown + PAGE)}>Show earlier messages</Button></div>
              )}
              {turns.length === 0 && <p className="py-10 text-center text-sm text-muted-foreground">Nothing was asked in this session yet.</p>}
              {turns.map((turn) => <TurnView key={turn.id} turn={turn} sessionId={session.id} live={live.some((t) => t.id === turn.id)} options={options} onMode={(mode) => changeOptions({ ...options, mode })} />)}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
        <div className="scroll-area-header shrink-0"><div className="mx-auto w-full max-w-3xl px-5 pt-1 pb-4 md:px-8">
          {provider.error && !busy ? (
            <Notice title={name + ' is unavailable'} text={provider.error} action={
              <div className="flex items-center gap-2">
                {provider.signedOut && (
                  <Button size="sm" disabled={provider.connecting} onClick={() => void provider.connect()}>
                    {provider.connecting ? 'Signing in…' : `Sign in to ${name}`}
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={provider.connecting} onClick={provider.retry}>Check again</Button>
              </div>
            } />
          ) : provider.loading && !busy ? <Spinner /> : isClaude && !claude ? null : isClaude && claude && !ready ? (
            <Notice title="Claude Code is not ready" text={claude.message} action={<Button variant="outline" size="sm" onClick={onCheckClaude}>Check again</Button>} />
          ) : gone ? (
            <Notice meter={meter} title="This session cannot be continued" text="The original transcript is unavailable. Start a new session instead." />
          ) : blocked ? (
            <Notice live meter={meter} title={elsewhere === 'busy' ? 'Another app is working in this session' : 'This session is open in another app'}
              text={elsewhere === 'busy' ? 'Wait until it is done there. You can carry on here once it finishes.' : 'If you continue here, the other app will not see the new messages until you open the session there again.'}
              action={elsewhere === 'idle' ? <Button variant="outline" size="sm" onClick={() => setHere(true)}>Continue here</Button> : undefined} />
          ) : (
            <Composer agent={session.agent} claude={isClaude} meter={meter} options={options} models={isClaude ? models : providerModels} onOptions={changeOptions} running={busy} waiting={last?.status === 'waiting'} draft={draft} onDraft={setDraft} onSend={(text, images) => void send(text, images)} onStop={() => void api.stopChat(session.id)}
              placeholder={busy ? name + ' is working. Stop it to send something else' : 'Ask for a change, or ask a question'}
              note={<>{name} can change files in {where}. {isClaude && 'Uses your Claude plan.'}</>} />
          )}
        </div></div>
      </div>
      {beside && <SideTimeline entries={entries} live={live} onPick={pick} onTimeline={onTimeline} />}
    </div>
  )
}

function Notice({ title, text, action, live, meter }: { title: string; text: string; action?: React.ReactNode; live?: boolean; meter?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border px-3 py-2.5">
      <div className="min-w-56 flex-1">
        <p className="flex items-center gap-2 text-sm font-medium">{live && <LiveDot />}{title}</p>
        <p className="text-sm text-muted-foreground">{text}</p>
      </div>
      {(action || meter) && <div className="flex flex-wrap items-center gap-2">{meter}{action}</div>}
    </div>
  )
}

/** Each request's details, for the ones on screen. A request that changes is read again. */
function useDetails(sessionId: string, entries: EntrySummary[]): Map<string, EntryDetail | null> {
  const cache = useRef(new Map<string, { key: string; detail: EntryDetail | null }>())
  const [, setVersion] = useState(0)
  useEffect(() => {
    let stopped = false
    const wanted = entries.filter((e) => cache.current.get(e.id)?.key !== `${e.endTs}:${e.status}`)
    if (!wanted.length) return
    void Promise.all(wanted.map((e) => api.getEntry(sessionId, e.id).then((detail) => [e, detail] as const, () => [e, null] as const))).then((list) => {
      if (stopped) return
      // Requests no longer shown take their diffs and output with them.
      const shown = new Set(entries.map((e) => e.id))
      for (const id of cache.current.keys()) if (!shown.has(id)) cache.current.delete(id)
      for (const [e, detail] of list) cache.current.set(e.id, { key: `${e.endTs}:${e.status}`, detail })
      setVersion((v) => v + 1)
    })
    return () => {
      stopped = true
    }
  }, [sessionId, entries])
  return new Map(entries.map((e) => [e.id, cache.current.get(e.id)?.detail ?? null]))
}

/** A request from the transcript, shown the way a chat would have shown it. */
function pastTurn(e: EntrySummary, d: EntryDetail | null): ChatTurn {
  const blocks: ChatBlock[] = []
  for (const [i, q] of (d?.decisions ?? []).entries()) blocks.push({ id: `${e.id}:q${i}`, type: 'ask', ask: { kind: 'question', questions: [{ question: q.question, header: '', options: [], multiSelect: false }] }, outcome: 'answered', reply: q.answer })
  for (const f of d?.files ?? []) blocks.push({ id: `${e.id}:${f.id}`, type: 'step', step: { kind: 'edit', label: f.kind === 'created' ? 'Created' : f.kind === 'deleted' ? 'Deleted' : 'Edited', detail: f.displayPath, code: true, status: 'done', patch: f.patch, additions: f.additions, deletions: f.deletions, output: null } })
  for (const a of (d?.activities ?? []).filter((a) => !a.routine)) blocks.push({ id: `${e.id}:${a.id}`, type: 'step', step: { kind: a.tool === 'Bash' ? 'run' : a.kind === 'web' ? 'web' : a.kind === 'agent' ? 'agent' : 'tool', label: a.tool === 'Bash' ? 'Ran' : a.kind === 'agent' ? 'Asked an agent to' : 'Used', detail: a.title, code: a.tool === 'Bash', status: a.outcome === 'error' ? 'error' : a.outcome === 'denied' ? 'denied' : 'done', patch: null, additions: null, deletions: null, output: a.output } })
  const text = d?.report ?? e.summary
  if (text) blocks.push({ id: `${e.id}:report`, type: 'text', text })
  const status = e.status === 'working' ? 'working' : e.status === 'interrupted' ? 'stopped' : e.status === 'failed' ? 'failed' : 'done'
  return { id: e.id, ts: e.ts, prompt: d?.prompt ?? e.prompt, images: e.imageCount, blocks, status }
}

/** What Claude Code saved, with what this app saw live in its place. The live version has the approvals and questions. */
function merge(entries: EntrySummary[], details: Map<string, EntryDetail | null>, live: ChatTurn[]): ChatTurn[] {
  const pairs = pairTurns(entries, live)
  const used = new Set([...pairs.values()].map((t) => t.id))
  const list = entries.map((e) => pairs.get(e.id) ?? pastTurn(e, details.get(e.id) ?? null))
  const first = entries[0]?.ts ?? 0
  // A live message older than the first one shown belongs to the earlier messages that are not loaded.
  return [...list, ...live.filter((t) => !used.has(t.id) && (t.ts >= first || entries.length === 0))].sort((a, b) => a.ts - b.ts)
}

function TurnView({ turn, sessionId, live, options, onMode }: { turn: ChatTurn; sessionId: string; live: boolean; options: ChatOptions; onMode: (mode: ChatMode) => void }) {
  // Once you stop Claude, the question it was waiting on goes without saying.
  const groups = group(turn.status === 'stopped' ? turn.blocks.filter((b) => !(b.type === 'ask' && b.outcome === 'withdrawn')) : turn.blocks)
  const lastBlock = turn.blocks.at(-1)
  const thinking = turn.status === 'working' && live && lastBlock?.type !== 'text'
  const failed = turn.status === 'failed' && !turn.blocks.some((b) => b.type === 'note' && b.tone === 'error')
  return (
    <>
      <MessageScrollerItem messageId={turn.id} scrollAnchor>
        <Message align="end">
          <MessageContent>
            {turn.images > 0 && <span className="inline-flex items-center gap-1 text-xs text-subtle"><ImageIcon className="size-3" />{count(turn.images, 'image')}</span>}
            <Bubble variant="muted" align="end"><BubbleContent className="text-base leading-6 whitespace-pre-wrap wrap-break-word">{turn.prompt}</BubbleContent></Bubble>
          </MessageContent>
        </Message>
      </MessageScrollerItem>
      <MessageScrollerItem messageId={`${turn.id}:reply`}>
        <Message>
          <MessageContent className="min-w-0 gap-3">
            {groups.map((g) => (Array.isArray(g) ? <Steps key={g[0]!.id} steps={g} /> : <BlockView key={g.id} block={g} sessionId={sessionId} live={live && turn.status === 'waiting'} options={options} onMode={onMode} />))}
            {thinking && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />{turn.blocks.length ? 'Working' : 'Thinking'}</p>}
            {turn.status === 'working' && !live && <p className="flex items-center gap-2 text-sm text-muted-foreground"><LiveDot />Claude is working on this in another app.</p>}
            {turn.status === 'stopped' && <p className="text-sm text-muted-foreground">{live ? 'You stopped this response.' : 'This stopped before the reply finished.'}</p>}
            {failed && <p className="text-sm text-tone-fix">The agent could not finish this.</p>}
          </MessageContent>
        </Message>
      </MessageScrollerItem>
    </>
  )
}

type StepBlock = Extract<ChatBlock, { type: 'step' }>
function group(blocks: ChatBlock[]): (ChatBlock | StepBlock[])[] {
  const out: (ChatBlock | StepBlock[])[] = []
  for (const block of blocks) {
    const last = out.at(-1)
    if (block.type === 'step' && Array.isArray(last)) last.push(block)
    else out.push(block.type === 'step' ? [block] : block)
  }
  return out
}

const answer = (sessionId: string, blockId: string, value: ChatAnswer) =>
  void api.answerChat(sessionId, blockId, value).catch((e) => toast.add({ title: 'Your answer was not sent', description: errorText(e), type: 'error' }))

function BlockView({ block, sessionId, live, options, onMode }: { block: ChatBlock; sessionId: string; live: boolean; options: ChatOptions; onMode: (mode: ChatMode) => void }) {
  if (block.type === 'text') return <Markdown className="text-base leading-6">{block.text}</Markdown>
  if (block.type === 'note') return <p className={cn('text-sm', block.tone === 'error' ? 'text-tone-fix' : 'text-muted-foreground')}>{block.text}</p>
  if (block.type !== 'ask') return null
  const { ask } = block
  if (block.outcome || !live) return <Answered ask={ask} outcome={block.outcome} reply={block.reply} />
  if (ask.kind === 'tool') {
    return (
      <section aria-label={ask.title} className="rounded-lg border border-input p-3">
        <h3 className="text-base font-medium">{ask.title}</h3>
        {ask.why && <p className="text-sm text-muted-foreground">{ask.why}</p>}
        <pre className={cn('mt-2.5 max-h-64 overflow-auto rounded-md bg-muted px-2.5 py-2 text-xs whitespace-pre-wrap wrap-break-word', ask.code ? 'font-mono' : 'font-sans text-sm')}>{ask.detail}</pre>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => answer(sessionId, block.id, { kind: 'allow', remember: false })}>Allow once</Button>
          {ask.canRemember && <Button size="sm" variant="outline" onClick={() => answer(sessionId, block.id, { kind: 'allow', remember: true })}>Allow for this session</Button>}
          <Button size="sm" variant="ghost" onClick={() => answer(sessionId, block.id, { kind: 'deny' })}>Deny</Button>
        </div>
      </section>
    )
  }
  if (ask.kind === 'plan') return <PlanCard plan={ask.plan} onAnswer={(value) => { if (value.kind === 'plan' && value.approve && value.mode) onMode(value.mode); answer(sessionId, block.id, value) }} mode={options.mode} />
  return <Questions ask={ask} onAnswer={(answers) => answer(sessionId, block.id, { kind: 'answers', answers })} />
}

function Answered({ ask, outcome, reply }: { ask: ChatAsk; outcome: Extract<ChatBlock, { type: 'ask' }>['outcome']; reply: string | null }) {
  if (ask.kind === 'question') {
    return (
      <div className="text-sm">
        {ask.questions.map((q) => <p key={q.question} className="text-muted-foreground">{q.question}</p>)}
        <p className="font-medium">{outcome === 'withdrawn' ? 'Not answered' : (reply ?? 'Not answered')}</p>
      </div>
    )
  }
  const ok = outcome === 'allowed'
  return (
    <p className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
      {outcome === 'withdrawn' ? null : ok ? <CheckIcon className="size-3.5 shrink-0 text-tone-ship" /> : <XIcon className="size-3.5 shrink-0 text-removed" />}
      <span className="min-w-0 truncate">
        {outcome === 'withdrawn' ? 'Claude moved on without an answer' : ask.kind === 'plan' ? (ok ? 'You approved the plan' : reply ? `You asked for changes: ${reply}` : 'You asked for changes to the plan') : <>{ok ? 'You allowed' : 'You said no to'} <code className={cn(ask.code && 'font-mono text-xs')}>{ask.detail.split('\n')[0]}</code>{ok && reply ? ` ${reply}` : ''}</>}
      </span>
    </p>
  )
}

function PlanCard({ plan, mode, onAnswer }: { plan: string; mode: ChatMode; onAnswer: (answer: ChatAnswer) => void }) {
  const [text, setText] = useState('')
  const next: ChatMode = mode === 'plan' ? 'auto' : mode
  return (
    <section aria-label="Claude’s plan" className="rounded-lg border border-input p-3">
      <h3 className="text-base font-medium">Claude’s plan</h3>
      <p className="text-sm text-muted-foreground">Nothing has changed yet. Start building, or say what to change.</p>
      <div className="scroll-area mt-2.5 max-h-96 rounded-md bg-muted px-3 py-2"><Markdown className="text-sm">{plan}</Markdown></div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onAnswer({ kind: 'plan', approve: true, mode: next })}>Start building</Button>
      </div>
      <form className="mt-2 flex items-center gap-2 border-t pt-2" onSubmit={(e) => { e.preventDefault(); onAnswer({ kind: 'plan', approve: false, feedback: text }) }}>
        <input value={text} onChange={(e) => setText(e.target.value)} aria-label="What to change in the plan" placeholder="Or tell Claude what to change" className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle" />
        <Button type="submit" size="xs" variant="ghost">Keep planning</Button>
      </form>
    </section>
  )
}

function Questions({ ask, onAnswer }: { ask: Extract<ChatAsk, { kind: 'question' }>; onAnswer: (answers: Record<string, string>) => void }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [own, setOwn] = useState<Record<string, string>>({})
  const quick = ask.questions.length === 1 && !ask.questions[0]!.multiSelect
  const value = (q: string) => own[q]?.trim() || (picked[q] ?? []).join(', ')
  const complete = ask.questions.every((q) => value(q.question))
  const submit = () => complete && onAnswer(Object.fromEntries(ask.questions.map((q) => [q.question, value(q.question)])))
  return (
    <section aria-label={ask.questions.length === 1 ? ask.questions[0]!.question : 'Claude’s questions'} className="flex flex-col gap-3 rounded-lg border border-input p-1.5">
      {ask.questions.map((q) => (
        <div key={q.question}>
          <h3 className="px-2 pt-1.5 pb-2 text-base font-medium">{q.question}</h3>
          <ul>
            {q.options.map((o) => {
              const on = (picked[q.question] ?? []).includes(o.label)
              return (
                <li key={o.label}>
                  <button type="button" aria-pressed={quick ? undefined : on}
                    onClick={() => {
                      if (quick) return onAnswer({ [q.question]: o.label })
                      const now = picked[q.question] ?? []
                      setPicked({ ...picked, [q.question]: q.multiSelect ? (on ? now.filter((l) => l !== o.label) : [...now, o.label]) : [o.label] })
                    }}
                    className={cn('flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring', on && 'bg-muted')}>
                    {!quick && <span className={cn('mt-1 grid size-3.5 shrink-0 place-items-center border border-input', q.multiSelect ? 'rounded-[4px]' : 'rounded-full', on && 'border-primary bg-primary text-primary-foreground')}>{on && <CheckIcon className="size-2.5" />}</span>}
                    <span className="flex flex-col"><span className="text-sm font-medium">{o.label}</span>{o.description && <span className="text-sm text-muted-foreground">{o.description}</span>}</span>
                  </button>
                </li>
              )
            })}
          </ul>
          <form className="mt-1 flex items-center gap-2 border-t px-2 pt-1.5" onSubmit={(e) => { e.preventDefault(); if (quick && own[q.question]?.trim()) onAnswer({ [q.question]: own[q.question]!.trim() }) }}>
            <input value={own[q.question] ?? ''} onChange={(e) => setOwn({ ...own, [q.question]: e.target.value })} aria-label={`Your own answer to: ${q.question}`} placeholder="Or write your own answer" className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle" />
            {quick && <Button type="submit" size="xs" variant="ghost" disabled={!own[q.question]?.trim()}>Answer</Button>}
          </form>
        </div>
      ))}
      {!quick && <div className="px-2 pb-1.5"><Button size="sm" disabled={!complete} onClick={submit}>Send answers</Button></div>}
    </section>
  )
}

const ICON = { read: FileTextIcon, edit: PencilIcon, run: SquareTerminalIcon, search: SearchIcon, web: GlobeIcon, agent: BotIcon, tool: WrenchIcon }

function Steps({ steps }: { steps: StepBlock[] }) {
  const [open, setOpen] = useState(false)
  const list = steps.map((s) => s.step)
  const files = new Set(list.filter((s) => s.kind === 'edit').map((s) => s.detail)).size
  const runs = list.filter((s) => s.kind === 'run').length
  const reads = list.filter((s) => s.kind === 'read' || s.kind === 'search' || s.kind === 'web').length
  const others = list.length - list.filter((s) => s.kind === 'edit').length - runs - reads
  const label = [files && `changed ${count(files, 'file')}`, runs && `ran ${count(runs, 'command')}`, reads && `looked at ${count(reads, 'thing')}`, others && `took ${count(others, 'other step')}`].filter(Boolean).join(', ')
  const running = list.findLast((s) => s.status === 'running')
  const failed = list.filter((s) => s.status === 'error').length
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
      <CollapsibleTrigger className="flex max-w-full items-center gap-2 rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150 ease-out', open && 'rotate-90')} />
        <span className="truncate">{label[0]?.toUpperCase()}{label.slice(1)}</span>
        <Counts additions={list.reduce((n, s) => n + (s.additions ?? 0), 0)} deletions={list.reduce((n, s) => n + (s.deletions ?? 0), 0)} />
        {failed > 0 && <span className="shrink-0 text-xs text-tone-fix">{count(failed, 'error')}</span>}
      </CollapsibleTrigger>
      {running && !open && <p className="mt-1.5 flex min-w-0 items-center gap-2 pl-5.5 text-sm text-muted-foreground"><Spinner className="size-3.5" /><span className="shrink-0">{running.label}</span><span className={cn('min-w-0 truncate', running.code && 'font-mono text-xs')}>{running.detail}</span></p>}
      <CollapsibleContent>
        <ul className="mt-2 overflow-hidden rounded-lg border">{steps.map((s) => <StepRow key={s.id} step={s.step} />)}</ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

function StepRow({ step }: { step: ChatStep }) {
  const [open, setOpen] = useState(false)
  const Icon = ICON[step.kind]
  const more = step.patch || step.output
  return (
    <li className="border-b last:border-b-0">
      <button type="button" disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm outline-none enabled:hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        {step.status === 'running' ? <Spinner className="size-3.5 shrink-0" /> : <Icon className={cn('size-3.5 shrink-0 text-subtle', step.status === 'error' && 'text-tone-fix')} />}
        <span className="shrink-0 text-muted-foreground">{step.label}</span>
        <span className={cn('min-w-0 flex-1 truncate', step.code ? 'font-mono text-xs' : 'text-sm')}>{step.detail}</span>
        {step.status === 'error' && <span className="text-xs text-tone-fix">Failed</span>}
        {step.status === 'denied' && <span className="text-xs text-subtle">Not run</span>}
        <Counts additions={step.additions} deletions={step.deletions} />
        {more && <ChevronRightIcon className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150 ease-out', open && 'rotate-90')} />}
      </button>
      {open && <div className="px-3 pb-3">{step.patch ? <DiffView patch={step.patch} truncated={false} /> : <pre className="max-h-80 overflow-auto rounded-md bg-muted px-2.5 py-2 font-mono text-xs whitespace-pre-wrap">{step.output}</pre>}</div>}
    </li>
  )
}
