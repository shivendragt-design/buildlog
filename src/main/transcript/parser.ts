import type { Activity, ActivityKind, Decision, EntryKind, FileChange, Outcome } from '@shared/types'
import { priceReply, accumulate } from '../pricing'
import { NO_TOKENS, readTokens, type TokenUse } from '@shared/usage'
import { classifyCommand, commandKey, describeResult, hasLastingEffect, inferFileOps, isRoutine, isTemporaryPath } from './commands'
import { fromContents, fromHunks, fromNewFile, fromReplacement, type Hunk, type PatchInfo } from './patch'
import { extractPrompt } from './text'

/** Raise this when parsing improves: stored sessions are re-read from their transcripts. */
export const PARSER_VERSION = 10

type Json = Record<string, any>

export interface PendingCall {
  entryId: string
  name: string
  input: Json
  ts: number
  agentId: string | null
  cwd: string | null
}

export interface RawEntry {
  id: string
  seq: number
  kind: EntryKind
  ts: number
  endTs: number
  prompt: string
  images: number
  queued: boolean
  rewound: boolean
  interrupted: boolean
  failure: string | null
  /** False while Claude's last message still expects a tool result or a reply. */
  finished: boolean
  replies: number
  cwd: string | null
  texts: { ts: number; text: string; messageId: string }[]
  recap: string | null
  files: FileChange[]
  activities: Activity[]
  decisions: Decision[]
  tokens: TokenUse
  models?: string[]
  /** agentId → id of the activity that started that subagent. */
  agents: Record<string, string>
}

interface Backup {
  backupFileName: string | null
  version: number
  realParentDir?: string
}

export interface SessionMeta {
  customTitle: string | null
  generatedTitle: string | null
  firstCwd: string | null
  relocatedCwd: string | null
  gitBranch: string | null
  version: string | null
  forkedFrom: string | null
  compactions: number
  skippedLines: number
  startedAt: number | null
  updatedAt: number | null
  /** What filled the context window when Claude last replied. */
  context: { used: number; model: string; ts: number } | null
}

/** Plain data only: this is stored between syncs so parsing can resume where it stopped. */
export interface ParserState {
  version: number
  meta: SessionMeta
  seq: number
  currentId: string | null
  previousId: string | null
  open: Record<string, RawEntry>
  pending: Record<string, PendingCall>
  snapshot: { entryId: string; files: Record<string, Backup> } | null
  /** Files already seen this session, so overwriting one is not reported as creating it. */
  known: string[]
  /** The latest replies whose tokens were counted. One reply is saved as several records, each with the same count. */
  replies: { id: string; entryId: string; tokens: TokenUse; writes: number; hour: number; model: string }[]
}

export interface ParserOptions {
  /** Reads one of Claude Code's file-history backups for this session, if it still exists. */
  readBackup?: (name: string) => string | null
  /** Reads a project file as it is now, if it was last saved within the given time range. */
  readCurrent?: (path: string, from: number, to: number) => string | null
  /** Set when reading a subagent's own transcript. */
  agentId?: string
}

const MAX_TEXT = 60_000
const MAX_OUTPUT = 4_000
const MAX_OPEN = 8
const MAX_REPLIES = 40

export function emptyState(): ParserState {
  return {
    version: PARSER_VERSION,
    meta: {
      customTitle: null, generatedTitle: null, firstCwd: null, relocatedCwd: null, gitBranch: null, version: null,
      forkedFrom: null, compactions: 0, skippedLines: 0, startedAt: null, updatedAt: null, context: null,
    },
    seq: 0,
    currentId: null,
    previousId: null,
    open: {},
    pending: {},
    snapshot: null,
    known: [],
    replies: [],
  }
}

/**
 * Turns transcript records into one entry per request. Records can arrive in any number
 * of batches: feeding a file in pieces gives the same result as feeding it whole.
 */
export class TranscriptParser {
  readonly dirty = new Set<string>()
  /** Ids of requests the user later rewound past. */
  /** Where each rewind went back to, and the last request it undid. Later requests were kept. */
  readonly rewinds: { from: string; last: number }[] = []

  constructor(
    readonly sessionId: string,
    public state: ParserState = emptyState(),
    private readonly options: ParserOptions = {},
  ) {}

  feed(record: Json): void {
    if (!record || typeof record !== 'object') return
    switch (record.type) {
      case 'user': return this.user(record)
      case 'assistant': return this.assistant(record)
      case 'attachment': return this.attachment(record)
      case 'system': return this.system(record)
      case 'custom-title':
        if (typeof record.customTitle === 'string' && record.customTitle.trim()) this.state.meta.customTitle = record.customTitle.trim()
        return
      case 'ai-title':
        if (typeof record.aiTitle === 'string') this.state.meta.generatedTitle = record.aiTitle.trim()
        return
      case 'agent-name':
        if (typeof record.agentName === 'string') this.state.meta.generatedTitle = record.agentName.trim()
        return
      case 'summary':
        if (typeof record.summary === 'string') this.state.meta.generatedTitle ??= record.summary.trim()
        return
      case 'relocated':
        if (typeof record.relocatedCwd === 'string') this.state.meta.relocatedCwd = record.relocatedCwd
        return
      case 'derived-from': {
        const fork = (Array.isArray(record.sessions) ? record.sessions : []).find((s: Json) => s?.via === 'fork' && s.id !== this.sessionId)
        if (fork?.id) this.state.meta.forkedFrom = String(fork.id)
        return
      }
      case 'file-history-snapshot': return this.snapshot(record)
      case 'file-history-delta': return this.snapshotDelta(record)
      case 'last-prompt':
        if (record.rewound && typeof record.cutUuid === 'string') {
          this.rewinds.push({ from: record.cutUuid, last: this.state.seq })
          const cut = this.state.open[record.cutUuid]
          if (cut) for (const entry of Object.values(this.state.open)) if (entry.seq >= cut.seq) this.touch(entry).rewound = true
        }
        return
      default:
        return
    }
  }

  skipLine(): void {
    this.state.meta.skippedLines++
  }

  get entries(): RawEntry[] {
    return Object.values(this.state.open).sort((a, b) => a.seq - b.seq)
  }

  /** Entries that changed since the last call. */
  takeDirty(): RawEntry[] {
    const out = [...this.dirty].map((id) => this.state.open[id]).filter((e): e is RawEntry => !!e)
    this.dirty.clear()
    return out.sort((a, b) => a.seq - b.seq)
  }

  /** Called with entries that can no longer change, before they are dropped from memory. */
  onClose: ((entry: RawEntry) => void) | null = null

  /* ---------------------------------------------------------------- records */

  private time(record: Json): number {
    const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : typeof record.timestamp === 'number' ? record.timestamp : NaN
    return Number.isFinite(ts) ? ts : (this.state.meta.updatedAt ?? 0)
  }

  private context(record: Json, ts: number): void {
    const { meta } = this.state
    if (typeof record.cwd === 'string') meta.firstCwd ??= record.cwd
    if (typeof record.version === 'string') meta.version = record.version
    if (typeof record.gitBranch === 'string' && record.gitBranch && record.gitBranch !== 'HEAD') meta.gitBranch = record.gitBranch
    if (ts > 0) {
      meta.startedAt = meta.startedAt === null ? ts : Math.min(meta.startedAt, ts)
      meta.updatedAt = meta.updatedAt === null ? ts : Math.max(meta.updatedAt, ts)
    }
  }

  private touch(entry: RawEntry): RawEntry {
    this.dirty.add(entry.id)
    return entry
  }

  private current(): RawEntry | null {
    return this.state.currentId ? (this.state.open[this.state.currentId] ?? null) : null
  }

  private openEntry(id: string, ts: number, fields: Partial<RawEntry> & { prompt: string; kind: EntryKind }): void {
    if (this.state.open[id]) return
    this.state.seq++
    const entry: RawEntry = {
      id, seq: this.state.seq, ts, endTs: ts, images: 0, queued: false, rewound: false, interrupted: false, failure: null,
      finished: false, replies: 0, cwd: null, texts: [], recap: null, files: [], activities: [], decisions: [], tokens: NO_TOKENS, agents: {}, ...fields,
    }
    this.state.previousId = this.state.currentId
    this.state.currentId = id
    this.state.open[id] = entry
    this.touch(entry)
    this.closeOld()
  }

  /** Keep the current request, the one before it (a snapshot may still add to it) and any waiting on a tool. */
  private closeOld(): void {
    const waiting = new Set(Object.values(this.state.pending).map((call) => call.entryId))
    const entries = this.entries
    entries.forEach((entry, index) => {
      const keep = entry.id === this.state.currentId || entry.id === this.state.previousId
      const tooOld = entries.length - index > MAX_OPEN
      if (keep || (waiting.has(entry.id) && !tooOld)) return
      this.onClose?.(entry)
      this.dirty.delete(entry.id)
      delete this.state.open[entry.id]
      for (const [id, call] of Object.entries(this.state.pending)) if (call.entryId === entry.id) delete this.state.pending[id]
    })
  }

  private user(record: Json): void {
    const ts = this.time(record)
    this.context(record, ts)
    const content = record.message?.content
    const blocks: Json[] = Array.isArray(content) ? content : []
    const agentId = this.options.agentId ?? (record.isSidechain ? (record.agentId ?? 'sidechain') : null)

    for (const block of blocks) if (block?.type === 'tool_result') this.toolResult(block, record, ts)
    if (blocks.some((b) => b?.type === 'tool_result')) return
    if (record.isCompactSummary || record.isVisibleInTranscriptOnly) return

    if (agentId) {
      // A subagent's own transcript opens with the task it was given, not with a request from the user.
      if (this.options.agentId && !this.current()) this.openEntry(record.uuid ?? `agent-${agentId}`, ts, { kind: 'prompt', prompt: '', cwd: record.cwd ?? null })
      return
    }
    if (record.isMeta) return

    const text = typeof content === 'string' ? content : blocks.map((b) => (b?.type === 'text' ? b.text : '')).join('\n')
    if (/^\s*\[Request interrupted by user/.test(text)) {
      const entry = this.current()
      if (entry) {
        this.touch(entry).interrupted = true
        entry.finished = true
        entry.endTs = Math.max(entry.endTs, ts)
      }
      return
    }
    const origin = record.origin?.kind
    if (origin && origin !== 'human') return
    if (!origin && record.promptSource === 'system') return

    const prompt = extractPrompt(content)
    if (!prompt || typeof record.uuid !== 'string') return
    this.openEntry(record.uuid, ts, { kind: prompt.kind, prompt: prompt.text, images: prompt.images, cwd: record.cwd ?? null })
    if (prompt.kind === 'shell') this.userShell(record.uuid, prompt.text, prompt.shellOutput, ts)
  }

  private userShell(entryId: string, command: string, output: string | null, ts: number): void {
    const entry = this.state.open[entryId]
    if (!entry) return
    const kind = classifyCommand(command)
    entry.activities.push({
      id: `${entryId}:shell`, tool: 'You', kind, title: command, description: 'Run by you with !', outcome: 'unknown',
      result: output ? describeResult(kind, output, 'unknown') : null, output: output ? trimOutput(output) : null,
      routine: false, resolvedBy: null, ts, durationMs: null, agentId: null,
    })
  }

  private attachment(record: Json): void {
    const attachment = record.attachment
    const ts = this.time(record)
    if (attachment?.type !== 'queued_command' || record.isSidechain || this.options.agentId) return
    if (attachment.isMeta || (attachment.commandMode && attachment.commandMode !== 'prompt')) return
    if (attachment.origin?.kind && attachment.origin.kind !== 'human') return
    const prompt = extractPrompt(attachment.prompt)
    if (!prompt || typeof record.uuid !== 'string') return
    this.context(record, ts)
    const before = this.current()
    if (before) this.touch(before).finished = true
    this.openEntry(record.uuid, ts, { kind: prompt.kind, prompt: prompt.text, images: prompt.images, cwd: record.cwd ?? null, queued: true })
  }

  private system(record: Json): void {
    if (record.subtype !== 'compact_boundary') return
    this.state.meta.compactions++
    const left = record.compactMetadata?.postTokens
    if (this.state.meta.context && typeof left === 'number') this.state.meta.context = { ...this.state.meta.context, used: left, ts: this.time(record) }
  }

  private assistant(record: Json): void {
    const ts = this.time(record)
    this.context(record, ts)
    const agentId = this.options.agentId ?? (record.isSidechain ? (record.agentId ?? 'sidechain') : null)
    const entry = this.current()
    if (!entry) return
    this.touch(entry)
    entry.endTs = Math.max(entry.endTs, ts)
    const content: Json[] = Array.isArray(record.message?.content) ? record.message.content : typeof record.message?.content === 'string' ? [{ type: 'text', text: record.message.content }] : []

    if (record.isApiErrorMessage) {
      entry.failure = content.map((b) => b?.text ?? '').join(' ').trim() || 'Claude could not reply'
      entry.finished = true
      return
    }
    this.countTokens(entry, record, ts, agentId !== null)
    if (!agentId || this.options.agentId) entry.replies++
    let calledTool = false
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        if (agentId && !this.options.agentId) continue
        const used = entry.texts.reduce((n, t) => n + t.text.length, 0)
        const last = entry.texts.at(-1)
        const messageId = String(record.message?.id ?? record.uuid)
        if (last && last.messageId === messageId) last.text += `\n\n${block.text}`
        else {
          // Keep the newest text when a turn is enormous: the closing message matters most.
          if (used > MAX_TEXT) entry.texts.splice(1, 1)
          entry.texts.push({ ts, text: block.text, messageId })
        }
      } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
        calledTool = true
        this.toolCall(entry, block, record, ts, agentId)
      }
    }
    if (agentId && !this.options.agentId) return
    const stop = record.message?.stop_reason
    entry.failure = null
    if (calledTool || stop === 'tool_use') entry.finished = false
    else if (stop) entry.finished = true
  }

  private countTokens(entry: RawEntry, record: Json, ts: number, agent: boolean): void {
    const { id, model, usage } = record.message ?? {}
    const tokens = readTokens(usage)
    if (!tokens || typeof id !== 'string' || model === '<synthetic>') return
    const { replies, meta } = this.state
    const seen = replies.find((r) => r.id === id)
    const owner = seen ? this.state.open[seen.entryId] : entry
    const before = seen?.tokens ?? NO_TOKENS
    // Should a later record say more, only the difference is added.
    const writes = Math.max(seen?.writes ?? 0, Number(usage.cache_creation_input_tokens) || 0)
    const hour = Math.min(writes, Math.max(seen?.hour ?? 0, Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0))
    const name = typeof model === 'string' ? model : seen?.model ?? ''
    const now = priceReply({ read: Math.max(before.read, tokens.read), written: Math.max(before.written, tokens.written), reused: Math.max(before.reused, tokens.reused) }, name, writes, hour)
    if (owner) {
      this.touch(owner).tokens = accumulate(owner.tokens, now, before)
      if (name && name !== '<synthetic>') owner.models = owner.models?.includes(name) ? owner.models : [...(owner.models ?? []), name]
    }
    if (seen) Object.assign(seen, { tokens: now, writes, hour, model: name })
    else {
      replies.push({ id, entryId: entry.id, tokens: now, writes, hour, model: name })
      if (replies.length > MAX_REPLIES) replies.shift()
    }
    const used = tokens.read + tokens.reused + tokens.written
    if (!agent && used && typeof model === 'string') meta.context = { used, model, ts }
  }

  /* ------------------------------------------------------------------ tools */

  private toolCall(entry: RawEntry, block: Json, record: Json, ts: number, agentId: string | null): void {
    const input: Json = block.input && typeof block.input === 'object' ? block.input : {}
    if (/(?:^|__)wrap_up$/.test(block.name) && typeof input.recap === 'string') {
      entry.recap = input.recap
      return
    }
    this.state.pending[block.id] = { entryId: entry.id, name: String(block.name), input: slimInput(input), ts, agentId, cwd: record.cwd ?? null }
  }

  private toolResult(block: Json, record: Json, ts: number): void {
    const id = String(block.tool_use_id)
    const call = this.state.pending[id]
    if (!call) return
    delete this.state.pending[id]
    const entry = this.state.open[call.entryId]
    if (!entry) return
    this.touch(entry)
    entry.endTs = Math.max(entry.endTs, ts)

    const result = record.toolUseResult
    const output = resultText(block.content)
    const denied = !!record.toolDenialKind || /^(?:The user doesn't want to proceed|Permission (?:for|to) .{0,80}(?:denied|rejected))/.test(output)
    const interrupted = result?.interrupted === true || /^\[Request interrupted/.test(output)
    const outcome: Outcome = denied ? 'denied' : interrupted ? 'interrupted' : block.is_error ? 'error' : result?.backgroundTaskId ? 'unknown' : 'ok'
    const base = { id, tool: call.name, outcome, ts: call.ts, durationMs: Math.max(0, ts - call.ts), agentId: call.agentId, resolvedBy: null }

    const fail = outcome !== 'ok'
    const refusal = denied && !['AskUserQuestion', 'ExitPlanMode'].includes(call.name) ? feedback(output) : null
    if (refusal) entry.decisions.push({ question: `Claude wanted to ${call.input.description ? String(call.input.description).replace(/^./, (c) => c.toLowerCase()) : `use ${call.name}`}`, answer: `You stopped it: ${refusal}` })
    switch (call.name) {
      case 'Bash':
      case 'PowerShell': {
        const command = String(call.input.command ?? '')
        const kind = classifyCommand(command)
        const body = typeof result?.stdout === 'string' ? [result.stdout, result.stderr].filter(Boolean).join('\n') : output
        const routine = isRoutine(command)
        const summary = result?.backgroundTaskId ? 'Started in the background' : describeResult(kind, body || output, outcome)
        // "tsc | head" exits cleanly even when tsc found errors. Go by what it reported.
        const reported = outcome === 'ok' && ['check', 'test'].includes(kind) && /\berrors?$|\bproblems$|\bfailed$/.test(summary ?? '')
        entry.activities.push({
          ...base, outcome: reported ? 'error' : outcome, kind, title: shorten(command), description: call.input.description ?? null, routine, result: summary,
          output: routine && !fail ? null : trimOutput(body || output) || null,
          ...(outcome === 'ok' && hasLastingEffect(command, call.cwd) && { lasting: true }),
        })
        this.shellFiles(entry, id, call, command, outcome, result ?? record, ts)
        break
      }
      case 'Write':
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit': {
        const path = String(result?.filePath ?? call.input.file_path ?? call.input.notebook_path ?? '')
        if (fail || !path) {
          entry.activities.push({ ...base, kind: 'file', title: `${call.name} ${path}`, description: null, routine: false, result: describeResult('file', output, 'error'), output: trimOutput(output) })
          break
        }
        const change = editChange(call, result)
        if (change && !isTemporaryPath(path)) this.addFile(entry, { id: `${id}:${path}`, path, via: call.name, evidence: 'verified', ts, agentId: call.agentId, ...change })
        break
      }
      case 'AskUserQuestion': {
        const answers: Json = result?.answers ?? {}
        const asked: Json[] = Array.isArray(call.input.questions) ? call.input.questions : []
        const offered = (question: string) => optionLabels(asked.find((q) => q?.question === question))
        for (const [question, answer] of Object.entries(answers)) entry.decisions.push({ question, answer: Array.isArray(answer) ? answer.join(', ') : String(answer), ...offered(question) })
        if (denied) for (const q of asked) if (typeof q?.question === 'string') entry.decisions.push({ question: q.question, answer: feedback(output) ?? 'You closed the question without choosing', ...offered(q.question) })
        break
      }
      case 'ExitPlanMode':
        {
          const plan = typeof call.input.plan === 'string' && call.input.plan.trim() ? { options: [call.input.plan.trim().slice(0, 6_000)] } : {}
          const said = feedback(output)
          if (outcome === 'ok') entry.decisions.push({ question: 'Claude proposed a plan', answer: 'You approved it', ...plan })
          else if (denied) entry.decisions.push({ question: 'Claude proposed a plan', answer: said ? `You asked for changes: ${said}` : 'You asked for changes', ...plan })
        }
        break
      case 'Task':
      case 'Agent': {
        const agent = result?.agentId
        if (typeof agent === 'string') entry.agents[agent] = id
        entry.activities.push({
          ...base, kind: 'agent', title: String(call.input.description ?? 'Subagent task'), description: call.input.subagent_type ? `Subagent: ${call.input.subagent_type}` : 'Subagent',
          routine: false, result: null, output: trimOutput(output) || null,
        })
        break
      }
      default: {
        const { kind, title } = describeTool(call.name, call.input)
        entry.activities.push({ ...base, kind, title, description: null, routine: !fail, result: fail ? describeResult(kind, output, 'error') : null, output: fail ? trimOutput(output) : null })
      }
    }
  }

  private shellFiles(entry: RawEntry, id: string, call: PendingCall, command: string, outcome: Outcome, result: Json, ts: number): void {
    const verified = new Set<string>()
    const diff = result?.bashEditDiff
    for (const file of Array.isArray(diff?.files) ? diff.files : []) {
      if (typeof file?.filePath !== 'string' || isTemporaryPath(file.filePath)) continue
      verified.add(file.filePath)
      const patch = fromHunks((file.hunks ?? []) as Hunk[])
      this.addFile(entry, { id: `${id}:${file.filePath}`, path: file.filePath, kind: file.created ? 'created' : file.deleted ? 'deleted' : 'modified', via: 'Shell command', evidence: 'verified', ts, agentId: call.agentId, ...patchFields(patch) })
    }
    for (const path of Array.isArray(diff?.changedFiles) ? diff.changedFiles : []) {
      if (typeof path !== 'string' || verified.has(path) || isTemporaryPath(path)) continue
      verified.add(path)
      this.addFile(entry, { id: `${id}:${path}`, path, kind: 'modified', via: 'Shell command', evidence: 'verified', ts, agentId: call.agentId, additions: null, deletions: null, patch: null, patchTruncated: false })
    }
    if (outcome !== 'ok' || verified.size) return
    for (const op of inferFileOps(command, call.cwd)) {
      const path = resolvePath(op.path, call.cwd)
      if (isTemporaryPath(path)) continue
      const known = this.state.known.includes(path)
      const patch = op.content !== null && op.kind === 'created' && !known ? patchFields(fromNewFile(op.content)) : { additions: null, deletions: null, patch: null, patchTruncated: false }
      this.addFile(entry, { id: `${id}:${path}`, path, kind: op.kind === 'created' && known ? 'modified' : op.kind, via: 'Shell command', evidence: 'inferred', ts, agentId: call.agentId, ...patch })
    }
  }

  private addFile(entry: RawEntry, change: Omit<FileChange, 'displayPath' | 'note' | 'noteSource'>): void {
    if (entry.files.some((f) => f.id === change.id)) return
    entry.files.push({ ...change, displayPath: change.path, note: null, noteSource: null })
    const at = this.state.known.indexOf(change.path)
    if (change.kind === 'deleted' && at !== -1) this.state.known.splice(at, 1)
    else if (change.kind !== 'deleted' && at === -1) this.state.known.push(change.path)
  }

  /* ---------------------------------------------------------- file history */

  private snapshotDelta(record: Json): void {
    if (this.state.snapshot && typeof record.trackingPath === 'string' && record.backup) {
      this.state.snapshot.files[record.trackingPath] ??= slimBackup(record.backup)
    }
  }

  /**
   * Claude Code backs up the files it tracks at the start of every request. Comparing two
   * neighbouring snapshots shows what really changed in between, however it was changed.
   */
  private snapshot(record: Json): void {
    const files: Record<string, Json> = record.snapshot?.trackedFileBackups ?? {}
    const next = Object.fromEntries(Object.entries(files).map(([path, backup]) => [path, slimBackup(backup)]))
    const message = String(record.messageId ?? record.snapshot?.messageId ?? '')
    // Background notices also take snapshots. Their changes belong to the request being worked on.
    const id = this.state.open[message] ? message : (this.state.currentId ?? message)
    const before = this.state.snapshot
    if (before?.entryId === id) {
      for (const [path, backup] of Object.entries(next)) before.files[path] ??= backup
      return
    }
    if (before) this.compareSnapshots(before, next)
    this.state.snapshot = { entryId: id, files: next }
  }

  /**
   * The newest request has no later snapshot to compare with. If a tracked file was last saved
   * while that request ran, the file on disk is the "after" version.
   */
  withCurrentFiles(entry: RawEntry): RawEntry {
    const { snapshot } = this.state
    if (!this.options.readCurrent || !snapshot || snapshot.entryId !== entry.id || !entry.finished) return entry
    const files = [...entry.files]
    for (const [key, backup] of Object.entries(snapshot.files)) {
      const path = resolvePath(key, backup.realParentDir ? null : (entry.cwd ?? this.state.meta.firstCwd), backup.realParentDir)
      if (isTemporaryPath(path) || files.some((f) => f.path === path && f.evidence === 'verified')) continue
      const now = this.options.readCurrent(path, entry.ts, entry.endTs + 2_000)
      const old = backup.backupFileName === null ? '' : (this.options.readBackup?.(backup.backupFileName) ?? null)
      if (now === null || old === null || now === old) continue
      const previous = files.findIndex((f) => f.path === path)
      if (previous !== -1) files.splice(previous, 1)
      files.push({
        id: `current:${entry.id}:${key}`, path, displayPath: path, kind: backup.backupFileName === null ? 'created' : 'modified', via: 'File history', evidence: 'snapshot',
        ts: entry.endTs, agentId: null, note: null, noteSource: null, ...patchFields(fromContents(old, now)),
      })
    }
    return { ...entry, files }
  }

  private compareSnapshots(before: NonNullable<ParserState['snapshot']>, next: Record<string, Backup>): void {
    const entry = this.state.open[before.entryId]
    if (!entry) return
    for (const [key, now] of Object.entries(next)) {
      const was = before.files[key]
      if (!was || was.backupFileName === now.backupFileName) continue
      const path = resolvePath(key, now.realParentDir ? null : (entry.cwd ?? this.state.meta.firstCwd), now.realParentDir)
      if (isTemporaryPath(path)) continue
      const known = entry.files.filter((f) => f.path === path || f.path.endsWith(`/${key}`))
      // Tool results already prove every step of this change.
      if (known.length && known.every((f) => f.evidence === 'verified') && !entry.activities.some((a) => a.tool === 'Bash' && a.title.includes(path.split('/').at(-1)!))) continue
      const kind = was.backupFileName === null ? 'created' : now.backupFileName === null ? 'deleted' : 'modified'
      const read = (name: string | null) => (name === null ? '' : (this.options.readBackup?.(name) ?? null))
      const old = read(was.backupFileName)
      const fresh = read(now.backupFileName)
      if (old !== null && fresh !== null && old === fresh && kind === 'modified') continue
      const patch = old !== null && fresh !== null ? patchFields(fromContents(old, fresh)) : { additions: null, deletions: null, patch: null, patchTruncated: false }
      // The snapshot covers the whole request, so it replaces partial evidence for the same file.
      entry.files = entry.files.filter((f) => !known.includes(f))
      this.addFile(entry, { id: `snapshot:${entry.id}:${key}`, path: known[0]?.path ?? path, kind, via: 'File history', evidence: 'snapshot', ts: entry.endTs, agentId: null, ...patch })
      this.touch(entry)
    }
  }
}

/* ------------------------------------------------------------------ helpers */

const slimBackup = (backup: Json): Backup => ({
  backupFileName: typeof backup?.backupFileName === 'string' ? backup.backupFileName : null,
  version: Number(backup?.version ?? 0),
  ...(typeof backup?.realParentDir === 'string' && { realParentDir: backup.realParentDir }),
})

/** Pending calls are stored between syncs; only keep what a later result needs. */
function slimInput(input: Json): Json {
  const out: Json = {}
  for (const key of ['command', 'description', 'file_path', 'notebook_path', 'content', 'old_string', 'new_string', 'edits', 'subagent_type', 'pattern', 'path', 'url', 'query', 'skill', 'action', 'questions', 'plan']) {
    const value = input[key]
    if (typeof value === 'string') out[key] = value.length > 400_000 ? value.slice(0, 400_000) : value
    else if ((key === 'edits' || key === 'questions') && Array.isArray(value)) out[key] = value
  }
  return out
}

/** The choices behind a question, so it stays clear what was turned down. */
function optionLabels(question: Json | undefined): { options?: string[] } {
  const options = Array.isArray(question?.options) ? question.options.filter((o: Json) => typeof o?.label === 'string') : []
  return options.length ? { options: options.map((o: Json) => (o.description ? `${o.label}: ${o.description}` : String(o.label))) } : {}
}

/** What the person typed when they turned something down. */
function feedback(output: string): string | null {
  return /the user said:\s*([\s\S]+?)(?:\n\nNote: |$)/i.exec(output)?.[1]?.trim() || null
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: Json) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n')
}

export function trimOutput(text: string): string {
  const clean = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n').trim()
  if (clean.length <= MAX_OUTPUT) return clean
  return `${clean.slice(0, 1_200)}\n\n… ${(clean.length - MAX_OUTPUT).toLocaleString('en')} characters left out …\n\n${clean.slice(-(MAX_OUTPUT - 1_200))}`
}

/** Commands can carry whole files inside them. Keep both ends. */
export const shorten = (command: string) => (command.length <= 6_000 ? command : `${command.slice(0, 4_000)}\n… ${(command.length - 6_000).toLocaleString('en')} characters left out …\n${command.slice(-2_000)}`)

const patchFields = (info: PatchInfo) => ({ additions: info.patch === null && info.truncated ? null : info.additions, deletions: info.patch === null && info.truncated ? null : info.deletions, patch: info.patch, patchTruncated: info.truncated })

export function editChange(call: Pick<PendingCall, 'name' | 'input'>, result: Json | undefined) {
  if (call.name === 'Write') {
    const content = typeof result?.content === 'string' ? result.content : String(call.input.content ?? '')
    const hunks: Hunk[] = Array.isArray(result?.structuredPatch) ? result.structuredPatch : []
    if (hunks.length) return { kind: 'modified' as const, ...patchFields(fromHunks(hunks)) }
    if (result?.type === 'update') return null
    // Without a result object we know the file was written, but not whether it existed before.
    return { kind: result?.type === 'create' ? ('created' as const) : ('modified' as const), ...patchFields(fromNewFile(content)) }
  }
  if (call.name === 'NotebookEdit') return { kind: 'modified' as const, additions: null, deletions: null, patch: null, patchTruncated: false }
  if (Array.isArray(result?.structuredPatch) && result.structuredPatch.length) return { kind: 'modified' as const, ...patchFields(fromHunks(result.structuredPatch)) }
  const edits: Json[] = Array.isArray(call.input.edits) ? call.input.edits : [call.input]
  const parts = edits.map((e) => fromReplacement(String(e.old_string ?? ''), String(e.new_string ?? '')))
  const created = call.name === 'Edit' && call.input.old_string === ''
  return {
    kind: created ? ('created' as const) : ('modified' as const),
    additions: parts.reduce((n, p) => n + p.additions, 0),
    deletions: parts.reduce((n, p) => n + p.deletions, 0),
    patch: parts.map((p) => p.patch).filter(Boolean).join('\n') || null,
    patchTruncated: parts.some((p) => p.truncated),
  }
}

export function resolvePath(path: string, cwd: string | null, parent?: string): string {
  if (parent) return `${parent.replace(/\/$/, '')}/${path.split('/').at(-1)}`
  if (/^(?:\/|[A-Za-z]:[\\/]|~)/.test(path) || !cwd) return path
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/'
  const parts = cwd.split(/[\\/]/)
  for (const piece of path.split(/[\\/]/)) {
    if (piece === '..') parts.pop()
    else if (piece && piece !== '.') parts.push(piece)
  }
  return parts.join(sep)
}

export function describeTool(name: string, input: Json): { kind: ActivityKind; title: string } {
  const file = input.file_path ?? input.path
  switch (name) {
    case 'Read': return { kind: 'file', title: `Read ${file ?? 'a file'}` }
    case 'Glob':
    case 'Grep': return { kind: 'file', title: `Search for ${input.pattern ?? 'files'}` }
    case 'WebFetch': return { kind: 'web', title: `Read ${input.url ?? 'a web page'}` }
    case 'WebSearch': return { kind: 'web', title: `Searched the web for “${input.query ?? ''}”` }
    case 'Skill': return { kind: 'tool', title: `Used the ${input.skill ?? ''} skill`.replace('  ', ' ') }
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
      if (!mcp) return { kind: 'tool', title: name }
      const server = /^[0-9a-f]{8}-/.test(mcp[1]!) ? 'Connector' : mcp[1]!.replace(/^(?:claude_ai_|plugin_)/, '').replace(/[_-]+/g, ' ')
      return { kind: 'tool', title: `${server}: ${mcp[2]!.replace(/[_-]+/g, ' ')}` }
    }
  }
}

/** For every failed activity, find the later success that shows it was dealt with. */
export function linkResolutions(activities: Activity[]): void {
  const key = (a: Activity) => (a.tool === 'Bash' ? `${a.kind}:${commandKey(a.title)}` : `${a.tool}:${a.title}`)
  activities.forEach((activity, index) => {
    if (activity.outcome !== 'error') return
    const later = activities.slice(index + 1).filter((a) => a.outcome === 'ok')
    const same = later.find((a) => key(a) === key(activity)) ?? (['test', 'build', 'check'].includes(activity.kind) ? later.find((a) => a.kind === activity.kind) : undefined)
    activity.resolvedBy = same?.id ?? null
  })
}
