import type { ContextUse } from './usage'

/** The coding agents Buildlog can talk to. Each session remembers which one made it. */
export const AGENTS = ['claude', 'antigravity', 'chatgpt'] as const
export type AgentId = (typeof AGENTS)[number]
export const AGENT_NAMES: Record<AgentId, string> = { claude: 'Claude', antigravity: 'Antigravity', chatgpt: 'ChatGPT' }

/** How much Claude may do without asking. */
export const CHAT_MODES = ['ask', 'edits', 'plan', 'auto'] as const
export type ChatMode = (typeof CHAT_MODES)[number]

export interface ChatEffortOption {
  id: string
  name: string
  description: string
}

export interface ChatModel {
  /** What the agent is given, such as "opus". */
  id: string
  name: string
  description: string
  efforts?: ChatEffortOption[]
  defaultEffort?: string
  isDefault?: boolean
}

export interface ChatOptions {
  mode: ChatMode
  model: string
  effort?: string
}

export const PROVIDER_MODES: Record<AgentId, [ChatMode, string, string][]> = {
  claude: [
    ['ask', 'Ask first', 'Claude asks before it edits files or runs commands'],
    ['edits', 'Accept edits', 'Edits files, and asks before running commands'],
    ['plan', 'Plan', 'Reads and suggests a plan. Changes nothing'],
    ['auto', 'Auto', 'Works on its own, and stops for risky steps'],
  ],
  antigravity: [
    ['ask', 'Sandbox', 'Runs with terminal restrictions enabled'],
    ['edits', 'Accept edits', 'Edits files without asking on each write'],
    ['plan', 'Plan', 'Explores and plans without making edits'],
    ['auto', 'Auto', 'Works autonomously within the project folder'],
  ],
  chatgpt: [
    ['ask', 'Read-only', 'Inspects files and answers without writing changes'],
    ['auto', 'Workspace write', 'Can edit files and run commands inside the project workspace'],
  ],
}

export const DEFAULT_CHAT: ChatOptions = { mode: 'auto', model: 'opus' }

/** Used until Claude Code itself says which models it has. */
export const DEFAULT_MODELS: ChatModel[] = [
  { id: 'fable', name: 'Fable 5.2', description: 'For your toughest challenges' },
  { id: 'opus', name: 'Opus 5.5', description: 'For complex work and everyday tasks' },
  { id: 'sonnet', name: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { id: 'haiku', name: 'Haiku 5.5', description: 'Fastest for quick answers' },
]

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export const IMAGE_LIMIT = 5 * 1024 * 1024
export const IMAGE_COUNT = 10

export interface ChatImage {
  name: string
  mediaType: (typeof IMAGE_TYPES)[number]
  /** Base64, without the data: prefix. */
  data: string
}

export type StepKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'agent' | 'tool'

/** One thing Claude did: read a file, changed one, ran a command. */
export interface ChatStep {
  kind: StepKind
  label: string
  detail: string
  /** Paths and commands are shown in the code font. */
  code: boolean
  status: 'running' | 'done' | 'error' | 'denied'
  patch: string | null
  additions: number | null
  deletions: number | null
  output: string | null
}

export interface ChatQuestion {
  question: string
  header: string
  options: { label: string; description: string }[]
  multiSelect: boolean
}

export type ChatAsk =
  | { kind: 'tool'; title: string; detail: string; code: boolean; why: string | null; canRemember: boolean }
  | { kind: 'question'; questions: ChatQuestion[] }
  | { kind: 'plan'; plan: string }

export type ChatBlock =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'step'; step: ChatStep }
  | { id: string; type: 'ask'; ask: ChatAsk; outcome: 'allowed' | 'denied' | 'answered' | 'withdrawn' | null; reply: string | null }
  | { id: string; type: 'note'; text: string; tone: 'info' | 'error' }

export type TurnStatus = 'working' | 'waiting' | 'done' | 'stopped' | 'failed'

/** One message you sent and everything that came back. Its id is the request's id in the transcript. */
export interface ChatTurn {
  id: string
  ts: number
  prompt: string
  images: number
  blocks: ChatBlock[]
  status: TurnStatus
}

export interface ChatSnapshot {
  /** Reasoning choices negotiated for this ACP session only. */
  reasoning?: Pick<ChatModel, 'efforts' | 'defaultEffort'>
  sessionId: string
  projectId: string
  agent: AgentId
  forkOf: string | null
  options: ChatOptions
  /** Null until Claude has replied. */
  context: ContextUse | null
  turns: ChatTurn[]
}

export type ChatEvent =
  | { type: 'chat'; chat: Omit<ChatSnapshot, 'turns'> }
  | { type: 'turn'; sessionId: string; turn: ChatTurn }
  | { type: 'block'; sessionId: string; turnId: string; block: ChatBlock }
  | { type: 'drop'; sessionId: string; turnId: string; blockId: string }
  | { type: 'status'; sessionId: string; turnId: string; status: TurnStatus }

export type ChatAnswer =
  | { kind: 'allow'; remember: boolean }
  | { kind: 'deny' }
  | { kind: 'answers'; answers: Record<string, string> }
  | { kind: 'plan'; approve: boolean; mode?: ChatMode; feedback?: string }

/** Another app has this session open: working on it right now, or waiting for its next message. */
export type Elsewhere = 'busy' | 'idle' | null

export const chatState = (turns: ChatTurn[] | undefined): 'working' | 'waiting' | null => {
  const status = turns?.at(-1)?.status
  return status === 'working' || status === 'waiting' ? status : null
}

/**
 * Pairs each live turn with the saved request it became. The id is the same once saved; a turn
 * whose id was lost is matched by its words and time, once only, and never to a request that has its own turn.
 */
export function pairTurns<E extends { id: string; prompt: string; ts: number }, T extends { id: string; prompt: string; ts: number }>(entries: E[], live: T[]): Map<string, T> {
  const pairs = new Map<string, T>()
  const used = new Set<string>()
  for (const e of entries) {
    const turn = live.find((t) => t.id === e.id)
    if (turn) {
      pairs.set(e.id, turn)
      used.add(turn.id)
    }
  }
  for (const e of entries) {
    if (pairs.has(e.id)) continue
    const turn = live.find((t) => !used.has(t.id) && t.prompt.trim() === e.prompt.trim() && Math.abs(t.ts - e.ts) < 120_000)
    if (turn) {
      pairs.set(e.id, turn)
      used.add(turn.id)
    }
  }
  return pairs
}
