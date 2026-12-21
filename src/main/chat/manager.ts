import { randomUUID } from 'node:crypto'
import type { AgentId, ChatAnswer, ChatBlock, ChatEvent, ChatImage, ChatModel, ChatOptions, ChatSnapshot, ChatTurn, TurnStatus } from '@shared/chat'
import type { ContextUse, PlanLimits } from '@shared/usage'
import { redact } from '@shared/redact'
import type { Agent, AgentEvent, AgentRun } from './agent'

/** A session that is quiet this long is closed. Sending again picks it up where it was. */
const IDLE_CLOSE = 15 * 60_000
/** Streamed text is sent to the window at most this often. */
const FLUSH_MS = 60

export interface ChatPlace {
  /** The folder Claude works in. */
  cwd: string
  /** The project it is filed under in Buildlog. */
  projectId: string
  env?: Record<string, string>
}

interface Chat {
  sessionId: string
  projectId: string
  agent: AgentId
  forkOf: string | null
  options: ChatOptions
  context: ContextUse | null
  turns: ChatTurn[]
  place: ChatPlace
  run: AgentRun | null
  starting: Promise<AgentRun> | null
  /** Saved by Claude Code at least once, so later runs continue it. */
  saved: boolean
  /** The newest text of each block, before secrets are removed. */
  raw: Map<string, string>
  hidden: Map<string, ChatBlock>
  /** Steps you said no to. The no is shown instead. */
  refused: Set<string>
  idle: NodeJS.Timeout | null
  startedAt: number
}

/** What Claude Code says about itself and your plan, for the app to remember. */
interface Learned {
  models?: (models: ChatModel[]) => void
  limits?: (limits: PlanLimits) => void
  window?: (model: string, size: number) => void
}

export class ChatManager {
  private readonly chats = new Map<string, Chat>()
  private readonly due = new Map<string, ChatEvent & { type: 'block' }>()
  private flushTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly agents: Partial<Record<AgentId, Agent>>,
    private readonly emit: (event: ChatEvent) => void,
    private readonly learned: Learned = {},
  ) {}

  has(sessionId: string): boolean {
    return this.chats.has(sessionId)
  }

  place(sessionId: string): ChatPlace | null {
    return this.chats.get(sessionId)?.place ?? null
  }

  forkOf(sessionId: string): string | null {
    return this.chats.get(sessionId)?.forkOf ?? null
  }

  list(): ChatSnapshot[] {
    return [...this.chats.values()].map((chat) => this.snapshot(chat))
  }

  /** Processes this app started, so they are not mistaken for another app holding the session. */
  pids(): Set<number> {
    return new Set([...this.chats.values()].map((c) => c.run?.pid).filter((pid): pid is number => typeof pid === 'number'))
  }

  /** Sessions Claude is working on, or waiting in, right now. */
  busy(): number {
    return [...this.chats.values()].filter((c) => ['working', 'waiting'].includes(c.turns.at(-1)?.status ?? '')).length
  }

  /** Every chat in this app run. Those Buildlog has not read yet are shown from this. */
  starting(): { sessionId: string; projectId: string; forkOf: string | null; title: string; startedAt: number; agent: AgentId }[] {
    return [...this.chats.values()].map((c) => ({ sessionId: c.sessionId, projectId: c.projectId, forkOf: c.forkOf, title: c.turns[0]?.prompt ?? '', startedAt: c.startedAt, agent: c.agent }))
  }

  /** A new session. Returns its id at once; Claude starts in the background. */
  create(place: ChatPlace, prompt: string, images: ChatImage[], options: ChatOptions, agent: AgentId = 'claude', sessionId: string = agent === 'chatgpt' ? 'codex:' + randomUUID() : randomUUID()): string {
    const chat = this.add(sessionId, place, options, agent, null)
    void this.send(chat.sessionId, prompt, images, options)
    return chat.sessionId
  }

  /** Continues any session, started here or anywhere else. */
  async send(sessionId: string, prompt: string, images: ChatImage[], options: ChatOptions, place?: ChatPlace, agent: AgentId = 'claude'): Promise<void> {
    const chat = this.chats.get(sessionId) ?? (place ? this.add(sessionId, place, options, agent, null, true) : null)
    if (!chat) throw new Error('That session is not in Buildlog any more.')
    if (['working', 'waiting'].includes(chat.turns.at(-1)?.status ?? '')) throw new Error('The agent is still working on your last message.')
    if (place) chat.place = { ...place, env: place.env }
    chat.options = options
    this.emit({ type: 'chat', chat: this.meta(chat) })
    if (chat.idle) clearTimeout(chat.idle)
    const turn: ChatTurn = { id: randomUUID(), ts: Date.now(), prompt, images: images.length, blocks: [], status: 'working' }
    chat.turns.push(turn)
    this.emit({ type: 'turn', sessionId, turn })
    try {
      const run = await this.ensureRun(chat)
      if (turn.status !== 'working' || chat.turns.at(-1) !== turn) return
      run.setOptions(options)
      run.send(turn.id, prompt, images)
      chat.saved = true
    } catch (error) {
      this.finish(chat, 'failed', error instanceof Error ? error.message : String(error))
    }
  }

  answer(sessionId: string, blockId: string, answer: ChatAnswer): void {
    const chat = this.chats.get(sessionId)
    const turn = chat?.turns.at(-1)
    const at = turn?.blocks.findIndex((b) => b.id === blockId) ?? -1
    const block = turn?.blocks[at]
    if (!chat || !turn || block?.type !== 'ask' || block.outcome) return
    chat.run?.answer(blockId, answer)
    const reply = answer.kind === 'answers' ? Object.values(answer.answers).join(', ') : answer.kind === 'plan' ? (answer.approve ? null : answer.feedback?.trim() || null) : null
    const outcome = answer.kind === 'deny' || (answer.kind === 'plan' && !answer.approve) ? 'denied' : answer.kind === 'answers' ? 'answered' : 'allowed'
    this.put(chat, turn, { ...block, outcome, reply: answer.kind === 'allow' && answer.remember ? 'for this session' : reply })
    if (answer.kind === 'plan' && answer.approve && answer.mode) {
      chat.options = { ...chat.options, mode: answer.mode }
      this.emit({ type: 'chat', chat: this.meta(chat) })
    }
    // The step it was about comes back, now that it may run.
    const hidden = chat.hidden.get(blockId)
    chat.hidden.delete(blockId)
    if (hidden && outcome === 'allowed') this.put(chat, turn, hidden)
    else if (hidden) chat.refused.add(hidden.id)
    this.setStatus(chat, turn, turn.blocks.some((b) => b.type === 'ask' && !b.outcome) ? 'waiting' : 'working')
  }

  stop(sessionId: string): void {
    const chat = this.chats.get(sessionId)
    if (!chat) return
    if (chat.run) chat.run.stop()
    else if (chat.turns.at(-1)?.status === 'working') this.finish(chat, 'stopped', null)
  }

  setOptions(sessionId: string, options: ChatOptions): void {
    const chat = this.chats.get(sessionId)
    if (!chat) return
    chat.options = options
    chat.run?.setOptions(options)
    this.emit({ type: 'chat', chat: this.meta(chat) })
  }

  closeAll(): void {
    for (const chat of this.chats.values()) {
      if (chat.idle) clearTimeout(chat.idle)
      chat.run?.close()
    }
  }

  private add(sessionId: string, place: ChatPlace, options: ChatOptions, agent: AgentId, forkOf: string | null, saved = false): Chat {
    const chat: Chat = { sessionId, projectId: place.projectId, agent, forkOf, options, context: null, turns: [], place, run: null, starting: null, saved, raw: new Map(), hidden: new Map(), refused: new Set(), idle: null, startedAt: Date.now() }
    this.chats.set(sessionId, chat)
    this.emit({ type: 'chat', chat: this.meta(chat) })
    return chat
  }

  private ensureRun(chat: Chat): Promise<AgentRun> {
    if (chat.run) return Promise.resolve(chat.run)
    if (chat.starting) return chat.starting
    let run: AgentRun | null = null
    const agent = this.agents[chat.agent]
    if (!agent) throw new Error('This provider is unavailable.')
    chat.starting = agent
      .start({ cwd: chat.place.cwd, sessionId: chat.sessionId, resume: chat.saved ? chat.sessionId : chat.forkOf, fork: !chat.saved && chat.forkOf !== null, options: chat.options, env: chat.place.env }, (event) => this.onEvent(chat, run, event))
      .then((started) => {
        run = started
        chat.run = started
        if (started.reasoning || chat.agent === 'antigravity') this.emit({ type: 'chat', chat: this.meta(chat) })
        return started
      })
      .finally(() => (chat.starting = null))
    return chat.starting
  }

  private onEvent(chat: Chat, run: AgentRun | null, event: AgentEvent): void {
    if (run && chat.run && run !== chat.run) return
    if (event.type === 'models') return this.learned.models?.(event.models)
    if (event.type === 'limits') return this.learned.limits?.(event.limits)
    if (event.type === 'context') {
      chat.context = event.context
      if (event.context.parts.length) this.learned.window?.(event.model, event.context.size)
      this.emit({ type: 'chat', chat: this.meta(chat) })
      return
    }
    if (event.type === 'exit') {
      chat.run = null
      if (['working', 'waiting'].includes(chat.turns.at(-1)?.status ?? '')) this.finish(chat, 'failed', event.error ?? 'The agent ended unexpectedly.')
      return
    }
    let turn = chat.turns.at(-1)
    if (event.type === 'working') {
      // A background task finished after the reply. Its work belongs to the last message.
      if (turn && !['working', 'waiting'].includes(turn.status)) this.setStatus(chat, turn, 'working')
      return
    }
    if (!turn) return
    switch (event.type) {
      case 'text': {
        const text = event.append ? (chat.raw.get(event.key) ?? '') + event.text : event.text
        chat.raw.set(event.key, text)
        this.put(chat, turn, { id: event.key, type: 'text', text: redact(text) }, true)
        break
      }
      case 'step': {
        const step = { ...event.step, detail: redact(event.step.detail), output: event.step.output && redact(event.step.output) }
        if (chat.refused.has(event.key)) break
        const block: ChatBlock = { id: event.key, type: 'step', step }
        const asked = [...chat.hidden.entries()].find(([, b]) => b.id === event.key)
        if (asked) chat.hidden.set(asked[0], block)
        else this.put(chat, turn, block)
        break
      }
      case 'ask': {
        if (event.hides) {
          const at = turn.blocks.findIndex((b) => b.id === event.hides)
          if (at !== -1) {
            chat.hidden.set(event.key, turn.blocks[at]!)
            turn.blocks = turn.blocks.filter((b) => b.id !== event.hides)
            this.emit({ type: 'drop', sessionId: chat.sessionId, turnId: turn.id, blockId: event.hides })
          }
        }
        const ask = event.ask.kind === 'tool' ? { ...event.ask, detail: redact(event.ask.detail) } : event.ask
        this.put(chat, turn, { id: event.key, type: 'ask', ask, outcome: null, reply: null })
        this.setStatus(chat, turn, 'waiting')
        break
      }
      case 'withdrawn': {
        const block = turn.blocks.find((b) => b.id === event.key)
        if (block?.type === 'ask' && !block.outcome) this.put(chat, turn, { ...block, outcome: 'withdrawn' })
        chat.hidden.delete(event.key)
        if (turn.status === 'waiting' && !turn.blocks.some((b) => b.type === 'ask' && !b.outcome)) this.setStatus(chat, turn, 'working')
        break
      }
      case 'note':
        this.put(chat, turn, { id: randomUUID(), type: 'note', text: event.text, tone: event.tone })
        break
      case 'done':
        if (event.text) this.put(chat, turn, { id: randomUUID(), type: 'text', text: redact(event.text) })
        this.finish(chat, event.outcome, event.error)
        break
    }
  }

  private finish(chat: Chat, status: Extract<TurnStatus, 'done' | 'stopped' | 'failed'>, error: string | null): void {
    const turn = chat.turns.at(-1)
    if (!turn) return
    if (error) this.put(chat, turn, { id: randomUUID(), type: 'note', text: redact(error), tone: 'error' })
    for (const block of turn.blocks) if (block.type === 'ask' && !block.outcome) this.put(chat, turn, { ...block, outcome: 'withdrawn' })
    for (const block of turn.blocks) if (block.type === 'step' && block.step.status === 'running') this.put(chat, turn, { ...block, step: { ...block.step, status: status === 'done' ? 'done' : 'denied' } })
    chat.hidden.clear()
    // Only needed while text is still being added.
    chat.raw.clear()
    this.flush()
    this.setStatus(chat, turn, status)
    if (chat.idle) clearTimeout(chat.idle)
    chat.idle = setTimeout(() => {
      chat.run?.close()
      chat.run = null
    }, IDLE_CLOSE)
    chat.idle.unref?.()
  }

  private setStatus(chat: Chat, turn: ChatTurn, status: TurnStatus): void {
    if (turn.status === status) return
    this.flush()
    turn.status = status
    this.emit({ type: 'status', sessionId: chat.sessionId, turnId: turn.id, status })
  }

  /** Adds or replaces a block. Streamed text waits a moment, so the window is not flooded. */
  private put(chat: Chat, turn: ChatTurn, block: ChatBlock, later = false): void {
    const at = turn.blocks.findIndex((b) => b.id === block.id)
    turn.blocks = at === -1 ? [...turn.blocks, block] : turn.blocks.map((b, i) => (i === at ? block : b))
    const event = { type: 'block' as const, sessionId: chat.sessionId, turnId: turn.id, block }
    if (!later) {
      this.due.delete(block.id)
      this.flush()
      this.emit(event)
      return
    }
    this.due.set(block.id, event)
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS)
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    const events = [...this.due.values()]
    this.due.clear()
    for (const event of events) this.emit(event)
  }

  private meta(chat: Chat): Omit<ChatSnapshot, 'turns'> {
    return { sessionId: chat.sessionId, projectId: chat.projectId, agent: chat.agent, forkOf: chat.forkOf, options: chat.options, context: chat.context, reasoning: chat.run?.reasoning }
  }

  private snapshot(chat: Chat): ChatSnapshot {
    return { ...this.meta(chat), turns: chat.turns }
  }
}
