import type { PlanDoc } from './plan'
import type { ContextUse, PlanLimits, ProviderLimits, TokenUse, UsageRow, T3Summary } from './usage'
import type { ChatAnswer, ChatEvent, ChatImage, ChatModel, ChatOptions, ChatSnapshot, Elsewhere } from './chat'

/**
 * How we know something happened.
 *
 * verified  the transcript holds the tool result that proves it
 * snapshot  Claude Code's own file backups differ before and after the request
 * inferred  we worked it out (for example, from the text of a shell command)
 */
export type Evidence = 'verified' | 'snapshot' | 'inferred'

export const CHANGE_TYPES = [
  'feature',
  'fix',
  'ui',
  'refactor',
  'docs',
  'test',
  'config',
  'release',
  'discussion',
] as const
export type ChangeType = (typeof CHANGE_TYPES)[number]

/** What a request is filed under. Each has one. The finer types above only help to choose it. */
export const LABELS = ['new', 'design', 'fixed', 'discussion', 'other'] as const
export type Label = (typeof LABELS)[number]

export type FileChangeKind = 'created' | 'modified' | 'deleted'

export interface FileChange {
  id: string
  /** Absolute path as recorded. */
  path: string
  /** Path relative to the project when inside it. */
  displayPath: string
  kind: FileChangeKind
  evidence: Evidence
  /** Which tool produced it: Write, Edit, Bash, file history… */
  via: string
  additions: number | null
  deletions: number | null
  /** Unified-diff hunks, when before/after is known. */
  patch: string | null
  patchTruncated: boolean
  /** Short explanation of what changed. */
  note: string | null
  /** Where the note came from. */
  noteSource: 'claude' | 'diff' | null
  ts: number
  agentId: string | null
}

export type ActivityKind =
  | 'test'
  | 'build'
  | 'check'
  | 'install'
  | 'git'
  | 'deploy'
  | 'run'
  | 'file'
  | 'web'
  | 'agent'
  | 'tool'
export type Outcome = 'ok' | 'error' | 'denied' | 'interrupted' | 'unknown'

export interface Activity {
  id: string
  tool: string
  kind: ActivityKind
  /** The command, or a readable label for non-shell tools. */
  title: string
  description: string | null
  outcome: Outcome
  /** One line describing the result, such as "12 passed". */
  result: string | null
  /** Trimmed output, kept for commands that matter. */
  output: string | null
  /** Routine look-around commands (ls, cat, grep) are hidden by default. */
  routine: boolean
  /** The command changed something outside a temporary folder. Only known while a transcript is read. */
  lasting?: boolean
  /** For errors: id of the later activity that succeeded. */
  resolvedBy: string | null
  ts: number
  durationMs: number | null
  agentId: string | null
}

export interface Decision {
  question: string
  answer: string
  /** What else was on the table: every option Claude offered, or the plan it proposed. */
  options?: string[]
}

export type PointKind = 'feature' | 'improvement' | 'fix' | 'decision'
/** A statement lifted from Claude's own write-up of the turn. */
export interface Point {
  kind: PointKind
  text: string
}

export type EntryKind = 'prompt' | 'shell' | 'command'
export type EntryStatus = 'done' | 'working' | 'interrupted' | 'failed'
export type SummarySource = 'claude' | 'activity' | 'none'

/** Everything the timeline needs to draw a collapsed row. */
export interface EntrySummary {
  sessionId: string
  id: string
  seq: number
  kind: EntryKind
  /** False for slash commands that only changed a Claude Code setting. */
  counted: boolean
  ts: number
  endTs: number
  prompt: string
  promptTruncated: boolean
  imageCount: number
  status: EntryStatus
  rewound: boolean
  queued: boolean
  summary: string
  summarySource: SummarySource
  types: ChangeType[]
  label: Label
  files: { displayPath: string; kind: FileChangeKind; evidence: Evidence }[]
  fileCount: number
  additions: number
  deletions: number
  commandCount: number
  errorCount: number
  /** Null when the transcript did not say, or is no longer there to count. */
  tokens: TokenUse | null
  unresolvedErrorCount: number
}

export interface ProjectEntry extends EntrySummary {
  sourceId: string
  sourceSeq: number
}

export const projectEntryId = (session: string, entry: string) => JSON.stringify([session, entry])

export const CHANGE_KINDS = ['new', 'design', 'fixed', 'removed'] as const
export type ChangeKind = (typeof CHANGE_KINDS)[number]

/** One point under a change, with the few words Claude put in front of it. */
export interface NewsDetail {
  title: string | null
  text: string
}

/** One thing that is new in a project. */
export interface Change {
  sessionId: string
  sessionTitle: string
  entryId: string
  seq: number
  ts: number
  kind: ChangeKind
  text: string
  details: NewsDetail[]
  files: string[]
}

export interface GitCommitNews {
  hash: string
  shortHash: string
  author: string
  ts: number
  subject: string
  body: string
  kind: ChangeKind
  files: string[]
  additions: number
  deletions: number
  prNumbers: number[]
  sessionId: string | null
  sessionTitle: string | null
  entryId: string | null
}

export interface PullRequestNews {
  number: number
  title: string
  body: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  url: string
  author: string
  headBranch: string
  baseBranch: string
  createdAt: number
  updatedAt: number
  mergedAt: number | null
  ts: number
  kind: ChangeKind
  mergeCommitHash: string | null
  additions: number
  deletions: number
  changedFiles: number
  commits: GitCommitNews[]
  sessionId: string | null
  sessionTitle: string | null
  entryId: string | null
}

export interface ProjectNews {
  mode: 'git' | 'sessions'
  isGitRepo: boolean
  prs: PullRequestNews[]
  commits: GitCommitNews[]
  changes: Change[]
  hasMore?: boolean
  fetchedAt: number | null
  prError: string | null
}

export interface EntryDetail {
  id: string
  prompt: string
  report: string | null
  points: Point[]
  decisions: Decision[]
  files: FileChange[]
  activities: Activity[]
}

/** Sessions that ran outside any project are kept together under this name. */
export const NO_PROJECT = 'No project folder'

export type SyncState = 'live' | 'synced' | 'syncing' | 'archived' | 'error'

/** Coding agents whose sessions Buildlog shows. */
export type SessionApp = 'claude' | 'antigravity' | 'chatgpt'
export const APP_NAMES: Record<SessionApp, string> = { claude: 'Claude Code', antigravity: 'Antigravity', chatgpt: 'ChatGPT' }

export interface SessionSummary {
  id: string
  projectId: string
  projectName: string
  title: string
  titleSource: 'custom' | 'generated' | 'prompt'
  startedAt: number
  updatedAt: number
  promptCount: number
  fileCount: number
  lastActivity: string | null
  syncState: SyncState
  syncError: string | null
  lastSyncedAt: number
  sourcePath: string
  sourceBytes: number
  forkedFrom: string | null
  claudeVersion: string | null
  gitBranch: string | null
  compactions: number
  skippedLines: number
  hasDoc: boolean
  /** The coding agent that made it. */
  agent: SessionApp
  /** Null until Claude has replied. */
  context: ContextUse | null
}

export interface ProjectSummary {
  id: string
  name: string
  path: string
  updatedAt: number
  sessions: SessionSummary[]
}

export interface SyncStatus {
  phase: 'starting' | 'scanning' | 'idle'
  mode: 'watching' | 'polling'
  pollSeconds: number
  roots: { path: string; exists: boolean; source: string }[]
  lastScanAt: number | null
  progress: { done: number; total: number } | null
  errors: string[]
}

export const THEMES = ['system', 'light', 'dark', 'extra-dark', 'daylight', 'tiles'] as const
export type Theme = (typeof THEMES)[number]
/** Two themes were removed. Anyone still on one gets the plain theme it was built on. */
export const knownTheme = (saved: string): Theme => (THEMES.includes(saved as Theme) ? (saved as Theme) : saved === 'blueprint' ? 'dark' : saved === 'pad' ? 'light' : 'system')
/** The plain theme each one builds on. Menus and window controls follow it too. */
export const baseTheme = (theme: Theme): 'system' | 'light' | 'dark' => (theme === 'system' ? 'system' : theme === 'light' || theme === 'daylight' ? 'light' : 'dark')
/** These draw the window as separate panels, and can show a session's numbers above its timeline. */
export const isPanelTheme = (theme: Theme): theme is 'daylight' | 'tiles' => theme === 'daylight' || theme === 'tiles'

export interface ProjectPlan {
  projectId: string
  projectName: string
  projectPath: string | null
  mapped: boolean
  doc: PlanDoc
  updatedAt: number
}

export interface PlanChangeEvent {
  projectId: string
  doc?: PlanDoc
  updatedAt?: number
  removed?: boolean
}

export interface Settings {
  enabledProviders?: SessionApp[]
  theme: Theme
  /** Initial view when opening Buildlog. Defaults to 'plans'. */
  startPage?: 'plans' | 'sessions'
  /** The session's numbers above its timeline, in the themes that have them. */
  summary: boolean
  autoSync: boolean
  extraRoots: string[]
  /** The mode and model the chat starts with. Each change is remembered. */
  chat: ChatOptions
  /** As Claude Code last listed them. */
  chatModels: ChatModel[]
  /** Remembered options and cached models for non-Claude providers. */
  providerOptions?: Partial<Record<SessionApp, ChatOptions>>
  providerModelsCache?: Partial<Record<SessionApp, ChatModel[]>>
}

export interface ProviderStatus {
  agent: SessionApp
  state: 'ready' | 'missing' | 'signed-out' | 'error'
  message: string
}

export interface ClaudeStatus {
  state: 'ready' | 'missing' | 'signed-out' | 'outdated' | 'error'
  version: string | null
  path: string | null
  account: string | null
  message: string
}

export interface SessionDoc {
  sessionId: string
  markdown: string
  createdAt: number
  model: string | null
  entryCount: number
}

export interface Question {
  id: string
  sessionId: string
  question: string
  answer: string
  createdAt: number
}

/** Where a search matched: your request, Claude's short summary, the rest of its reply, a file or a command. */
export type SearchField = 'request' | 'summary' | 'reply' | 'file' | 'command'

export interface SearchHit {
  sessionId: string
  entryId: string
  seq: number
  ts: number
  /** Text with matches wrapped in \u0001 and \u0002. */
  snippet: string
  /** The best place that matched. */
  field: SearchField
}

/** One session's results, with its best requests first. */
export interface SessionMatch {
  sessionId: string
  /** The best place any of its requests matched. */
  best: SearchField
  /** Requests that match, not counting copies from the session it was forked from. */
  total: number
  hits: SearchHit[]
}

export interface AiEstimate {
  characters: number
  approxTokens: number
  parts: number
  redactions: number
}

export type AiEvent =
  | { jobId: string; type: 'status'; message: string }
  | { jobId: string; type: 'text'; text: string }
  | { jobId: string; type: 'progress'; progress: StoryProgress }
  | { jobId: string; type: 'done'; markdown: string }
  | { jobId: string; type: 'error'; message: string }
  | { jobId: string; type: 'cancelled' }

export interface DataInfo {
  databasePath: string
  databaseBytes: number
  sessionCount: number
  entryCount: number
  deletedCount: number
}

/* ---------------------------------------------------------------- project stories */

export const STORY_DOCS = ['journey', 'case', 'interview'] as const
export type StoryDocKind = (typeof STORY_DOCS)[number]

/** A request, numbered across every session in the story. "[#12]" in a document points at number 12. */
export interface StoryRef {
  n: number
  sessionId: string
  entryId: string
  sessionTitle: string
  /** The request's own number inside its session. */
  seq: number
  ts: number
  prompt: string
}

/** Who it came from. "you" is the person using Buildlog. */
export type Actor = 'you' | 'claude' | 'both'
/** said: you wrote it. shown: the conversation or a result demonstrates it. interpreted: Claude's reading of a pattern. */
export type Basis = 'said' | 'shown' | 'interpreted'
export const EVENT_KINDS = ['idea', 'request', 'suggestion', 'choice', 'build', 'iteration', 'problem', 'removal', 'lesson', 'release'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export interface StoryEvent {
  id: string
  title: string
  detail: string
  kind: EventKind
  by: Actor
  basis: Basis
  /** The feature or theme it belongs to, so the same thread can be followed across sessions. */
  topic: string
  /** Your own words, checked against the transcript. */
  quote: string | null
  refs: number[]
  ts: number
}

export interface StoryMilestone {
  title: string
  summary: string
  events: string[]
}

export interface StoryArc {
  title: string
  story: string
  events: string[]
}

export interface StoryDecision {
  title: string
  by: Actor
  reason: string | null
  alternatives: string[]
  /** tested: a recorded test or result backed it. judgement: you looked, tried it or went with a preference. */
  support: 'tested' | 'judgement' | 'unclear'
  basis: Basis
  refs: number[]
}

export interface StorySuggestion {
  title: string
  response: 'accepted' | 'changed' | 'rejected' | 'unanswered'
  reason: string | null
  refs: number[]
}

export interface StoryNote {
  text: string
  basis: Basis
  refs: number[]
}

export interface StoryAnalysis {
  milestones: StoryMilestone[]
  arcs: StoryArc[]
  decisions: StoryDecision[]
  suggestions: StorySuggestion[]
  struggles: StoryNote[]
  lessons: StoryNote[]
  /** Things a reader would ask that the history does not answer. */
  unknowns: string[]
  events: StoryEvent[]
}

export interface StoryCheck {
  id: string
  doc: StoryDocKind
  /** fixed: corrected before you saw it. open: worth a look. */
  status: 'fixed' | 'open'
  text: string
  problem: string
}

export interface StoryDoc {
  kind: StoryDocKind
  markdown: string
  /** Set once you change something by hand. */
  editedAt: number | null
  /** Headings of sections that hold your own edits. */
  editedSections: string[]
  canUndo: boolean
}

export interface StoryVersion {
  id: string
  createdAt: number
  edited: boolean
  sessionCount: number
}

export interface Story {
  id: string
  projectId: string
  createdAt: number
  model: string | null
  sessionIds: string[]
  context: string
  refs: StoryRef[]
  analysis: StoryAnalysis
  /** What could not be read, or was never recorded. */
  gaps: string[]
  checks: StoryCheck[]
  /** Null when the check itself could not finish. */
  checkedAt: number | null
  docs: StoryDoc[]
  versions: StoryVersion[]
  /** Work recorded since this was written. */
  newRequests: number
  newSessions: number
}

export interface StoryCandidate {
  sessionId: string
  title: string
  projectName: string
  startedAt: number
  updatedAt: number
  requests: number
  /** Requests that also appear in another session, because one was forked from the other. */
  repeated: number
  /** project: same folder. related: another folder, but it touches this project. */
  relation: 'project' | 'related'
  reason: string | null
  live: boolean
  archived: boolean
  selected: boolean
}

export interface StorySetup {
  candidates: StoryCandidate[]
  gaps: string[]
  context: string
  includeInterview: boolean
  hasStory: boolean
}

export interface StoryOptions {
  sessionIds: string[]
  /** Facts you add yourself. Treated as true. */
  context: string
  includeInterview: boolean
  /** Ignore what Claude noted last time and read every session again. */
  readAgain: boolean
}

export interface StoryEstimate {
  requests: number
  repeated: number
  approxTokens: number
  /** Parts of the history Claude still has to read. Parts it has already read are reused. */
  parts: number
  reused: number
  runs: number
  redactions: number
}

export interface StoryProgress {
  stage: 'read' | 'connect' | 'write' | 'check'
  done: number
  total: number
}

/** A cited request, with what the timeline needs to show it. */
export interface StorySource {
  ref: StoryRef
  entry: EntrySummary | null
}

export type StoryExport = { doc: StoryDocKind | 'all'; format: 'markdown' | 'json'; sources: boolean }

/** The whole surface the UI can reach. Nothing else crosses the bridge. */
export interface BuildlogApi {
  platform: string
  /** How this window was set up last time, such as panel widths. */
  prefs: Record<string, string>
  savePrefs(prefs: Record<string, string>): Promise<void>
  listProjects(): Promise<ProjectSummary[]>
  /** Keeps projects, or the sessions of one project, in this order. No ids means latest first again. */
  arrange(projectId: string | null, ids: string[]): Promise<void>
  renameSession(sessionId: string, name: string): Promise<void>
  renameProject(projectId: string, name: string): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  deleteProject(projectId: string): Promise<void>
  /** Reads deleted sessions again, as far as Claude Code still has them. */
  restoreDeleted(): Promise<void>
  listEntries(sessionId: string): Promise<EntrySummary[]>
  getEntry(sessionId: string, entryId: string): Promise<EntryDetail | null>
  /** The tokens of every request, each counted once. */
  getT3Usage(): Promise<T3Summary | null>
  getUsage(): Promise<UsageRow[]>
  /** Your Claude plan's limits, as Claude Code last passed them on. */
  getPlanLimits(): Promise<PlanLimits | null>
  /** Every agent's limits as last known. Newer ones follow through `onProviderLimits`. */
  getProviderLimits(): Promise<ProviderLimits>
  search(query: string): Promise<SessionMatch[]>
  /** Every matching request in the session, newest first. */
  searchSession(sessionId: string, query: string): Promise<SearchHit[]>
  getSyncStatus(): Promise<SyncStatus>
  syncNow(sessionId?: string): Promise<void>
  getSettings(): Promise<Settings>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  addRoot(): Promise<Settings | null>
  getDataInfo(): Promise<DataInfo>
  revealData(): Promise<void>
  revealTranscript(sessionId: string): Promise<void>
  getClaudeStatus(refresh?: boolean): Promise<ClaudeStatus>
  getDoc(sessionId: string): Promise<SessionDoc | null>
  estimateAi(sessionId: string): Promise<AiEstimate>
  generateDoc(sessionId: string, jobId: string): Promise<void>
  listQuestions(sessionId: string): Promise<Question[]>
  ask(sessionId: string, question: string, jobId: string): Promise<void>
  clearQuestions(sessionId: string): Promise<void>
  cancelAi(jobId: string): Promise<void>
  exportSession(sessionId: string, format: 'markdown' | 'json'): Promise<string | null>
  projectTimeline(projectId: string): Promise<ProjectEntry[]>
  searchProject(projectId: string, query: string): Promise<SearchHit[]>
  getWhatsNew(projectId: string, limit?: number): Promise<ProjectNews>
  syncWhatsNew(projectId: string, limit?: number): Promise<ProjectNews>
  getPlan(projectId: string): Promise<PlanDoc | null>
  getPlans(): Promise<ProjectPlan[]>
  savePlan(projectId: string, doc: PlanDoc, expected?: PlanDoc | null): Promise<void>
  createDraftPlan(name: string): Promise<ProjectPlan>
  renamePlanProject(projectId: string, name: string): Promise<void>
  deleteDraftPlan(projectId: string): Promise<void>
  mapPlanProject(draftId: string, folderPath: string): Promise<ProjectPlan>
  /** Blocks until it is saved. Only for when the window is closing. */
  savePlanNow(projectId: string, doc: PlanDoc): boolean
  storySetup(projectId: string): Promise<StorySetup>
  estimateStory(projectId: string, options: StoryOptions): Promise<StoryEstimate>
  generateStory(projectId: string, options: StoryOptions, jobId: string): Promise<void>
  /** The newest story of a project, or the version asked for. */
  getStory(projectId: string, storyId?: string): Promise<Story | null>
  getStorySources(storyId: string, refs: number[]): Promise<StorySource[]>
  saveStorySection(storyId: string, kind: StoryDocKind, index: number, before: string, after: string): Promise<void>
  undoStoryDoc(storyId: string, kind: StoryDocKind): Promise<void>
  rewriteStorySection(storyId: string, kind: StoryDocKind, index: number, instruction: string, jobId: string): Promise<void>
  writeInterviewNotes(storyId: string, jobId: string): Promise<void>
  dismissStoryCheck(storyId: string, checkId: string): Promise<void>
  deleteStory(storyId: string): Promise<void>
  exportStory(storyId: string, options: StoryExport): Promise<string | null>
  /** Every chat this app run has had, with what Claude has said so far. */
  listChats(): Promise<ChatSnapshot[]>
  /** Starts Claude in a project folder. Returns the new session's id. */
  providerStatus(agent: SessionApp): Promise<ProviderStatus>
  connectProvider(agent: SessionApp): Promise<ProviderStatus>
  providerModels(agent: SessionApp): Promise<ChatModel[]>
  startChat(projectPath: string, prompt: string, images: ChatImage[], options: ChatOptions, agent?: SessionApp): Promise<string>
  sendChat(sessionId: string, prompt: string, images: ChatImage[], options: ChatOptions): Promise<void>
  answerChat(sessionId: string, blockId: string, answer: ChatAnswer): Promise<void>
  stopChat(sessionId: string): Promise<void>
  setChatOptions(sessionId: string | null, options: ChatOptions): Promise<void>
  /** Whether another app has this session open. */
  chatElsewhere(sessionId: string): Promise<Elsewhere>
  /** Asks for a folder to start a new session in. */
  chooseFolder(): Promise<string | null>
  onChatEvent(listener: (event: ChatEvent) => void): () => void
  onPlanLimits(listener: (limits: PlanLimits) => void): () => void
  /** Only the agents that have something new. */
  onProviderLimits(listener: (limits: ProviderLimits) => void): () => void
  onChanged(listener: (sessionIds: string[]) => void): () => void
  onPlanChanged(listener: (event: PlanChangeEvent) => void): () => void
  onSyncStatus(listener: (status: SyncStatus) => void): () => void
  onAiEvent(listener: (event: AiEvent) => void): () => void
}
