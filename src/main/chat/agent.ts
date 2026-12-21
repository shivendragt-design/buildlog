import type { ContextUse, PlanLimits } from '@shared/usage'
import type { AgentId, ChatAnswer, ChatAsk, ChatImage, ChatModel, ChatOptions, ChatStep } from '@shared/chat'

/**
 * What the chat needs from a coding agent. The chat screen and the chat manager only know this,
 * so adding another agent means writing another of these, and nothing else.
 */
export interface Agent {
  id: AgentId
  /** Starts the agent in a project folder. Nothing is sent until `send`. */
  start(options: AgentStart, emit: (event: AgentEvent) => void): Promise<AgentRun>
}

export interface AgentStart {
  cwd: string
  /** The session this run writes to. New sessions and copies get theirs from Buildlog. */
  sessionId: string
  /** Continue this saved session. */
  resume: string | null
  /** With resume: continue in a copy, under `sessionId`. */
  fork: boolean
  options: ChatOptions
  /** Extra environment, such as which data folder the session lives in. */
  env?: Record<string, string>
}

export interface AgentRun {
  readonly reasoning?: Pick<ChatModel, 'efforts' | 'defaultEffort'>
  readonly pid: number | null
  send(id: string, prompt: string, images: ChatImage[]): void
  answer(key: string, answer: ChatAnswer): void
  stop(): void
  setOptions(options: ChatOptions): void
  /** Ends the process once it is quiet. */
  close(): void
}

/** Keys tie updates to the block they change: a message part, a tool call, a question. */
export type AgentEvent =
  | { type: 'text'; key: string; text: string; append: boolean }
  | { type: 'step'; key: string; step: ChatStep }
  | { type: 'ask'; key: string; ask: ChatAsk; hides: string | null }
  | { type: 'withdrawn'; key: string }
  | { type: 'note'; text: string; tone: 'info' | 'error' }
  /** Work arrived without a message from you, such as a background task finishing. */
  | { type: 'working' }
  | { type: 'done'; outcome: 'done' | 'stopped' | 'failed'; error: string | null; text: string | null }
  | { type: 'models'; models: ChatModel[] }
  | { type: 'context'; model: string; context: ContextUse }
  | { type: 'limits'; limits: PlanLimits }
  | { type: 'exit'; error: string | null }
