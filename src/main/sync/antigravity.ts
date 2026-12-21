import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Activity, ActivityKind, FileChange, Outcome } from '@shared/types'
import { priceReply } from '../pricing'
import { NO_TOKENS, addTokens, type TokenUse } from '@shared/usage'
import { classifyCommand, describeResult, hasLastingEffect, isRoutine, isTemporaryPath } from '../transcript/commands'
import { fromNewFile, fromReplacement, type PatchInfo } from '../transcript/patch'
import { emptyState, type RawEntry, type SessionMeta } from '../transcript/parser'
import { readLines } from '../transcript/reader'
import type { Root } from './discover'

/**
 * Antigravity, Google's coding agent, keeps each conversation as a readable transcript:
 * the desktop app under ~/.gemini/antigravity, the terminal tool under ~/.gemini/antigravity-cli.
 * Buildlog only ever reads them.
 */
export function findAntigravityRoots(home = homedir()): Root[] {
  return [
    { path: join(home, '.gemini', 'antigravity'), source: 'Antigravity app' },
    { path: join(home, '.gemini', 'antigravity-cli'), source: 'Antigravity terminal tool' },
  ].map((root) => ({ ...root, exists: isDir(join(root.path, 'brain')) }))
}

export interface Conversation {
  id: string
  path: string
  root: string
  size: number
  mtimeMs: number
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function findConversations(roots: Root[]): Conversation[] {
  const found = new Map<string, Conversation>()
  for (const root of roots) {
    if (!root.exists) continue
    let names: string[] = []
    try {
      names = readdirSync(join(root.path, 'brain'))
    } catch { /* gone */ }
    for (const id of names) {
      if (!ID.test(id)) continue
      const logs = join(root.path, 'brain', id, '.system_generated', 'logs')
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const path = join(logs, name)
        try {
          const { size, mtimeMs } = statSync(path)
          if (!size) continue
          const known = found.get(id)
          if (!known || known.mtimeMs < mtimeMs) found.set(id, { id, path, root: root.path, size, mtimeMs })
          break
        } catch { /* not there */ }
      }
    }
  }
  return [...found.values()]
}

export interface ConversationInfo {
  title: string | null
  folder: string | null
  parent: string | null
}

/** Titles, folders and which conversation started which, from Antigravity's own list. Opened so that it can never be written to. */
export function readConversationList(root: string): Map<string, ConversationInfo> {
  const out = new Map<string, ConversationInfo>()
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(`file:${encodeURI(join(root, 'conversation_summaries.db'))}?immutable=1`, { readOnly: true })
    for (const row of db.prepare('SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries').all() as Record<string, unknown>[]) {
      out.set(String(row.conversation_id), { title: String(row.title ?? '').trim() || null, folder: folderOf(String(row.workspace_uris ?? '')), parent: String(row.parent_conversation_id ?? '') || null })
    }
  } catch { /* missing, or a format we do not know: transcripts alone are enough */ } finally {
    db?.close()
  }
  return out
}

function folderOf(uris: string): string | null {
  const first = /file:\/\/[^\s",\]]+/.exec(uris)?.[0]
  if (!first) return null
  try {
    return decodeURIComponent(new URL(first).pathname).replace(/(?<=.)\/$/, '')
  } catch {
    return null
  }
}

type Json = Record<string, any>

export interface ParsedConversation {
  entries: RawEntry[]
  meta: SessionMeta
  /** Started by another conversation, not by you. */
  helper: boolean
  /** All tokens, for a helper whose work belongs to the conversation that started it. */
  tokens: TokenUse
  models: string[]
  /** When each helper was started, so its work goes to the right request. */
  firstTs: number | null
}

const MAX_OUTPUT = 4_000
const time = (value: unknown) => {
  const t = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(t) ? t : null
}
const whole = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0)
const trim = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}…` : text)

/** What you typed, without the notes Antigravity adds around it. */
export function requestText(content: string): string {
  const tagged = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)
  return (tagged ? tagged[1]! : content.replace(/<([A-Z_]+)>[\s\S]*?<\/\1>/g, '')).trim()
}

/** Tool results start with when they ran. */
function resultBody(content: string): string {
  return content.replace(/^(?:(?:Created|Completed) At: [^\n]*\n)+/, '').trim()
}

const fileOf = (args: Json): string => String(args.TargetFile ?? args.AbsolutePath ?? args.Path ?? args.FilePath ?? args.path ?? '')

function edit(name: string, args: Json): (PatchInfo & { kind: FileChange['kind'] }) | null {
  if (typeof args.Content === 'string' || typeof args.CodeContent === 'string') {
    const content = String(args.Content ?? args.CodeContent)
    return { kind: args.Overwrite ? 'modified' : 'created', ...(args.Overwrite ? fromReplacement('', content) : fromNewFile(content)) }
  }
  const chunks: Json[] = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : typeof args.TargetContent === 'string' ? [args] : []
  if (!chunks.length) return /delete|remove/i.test(name) ? { kind: 'deleted', patch: null, additions: 0, deletions: 0, truncated: false } : null
  const parts = chunks.map((c) => fromReplacement(String(c.TargetContent ?? ''), String(c.ReplacementContent ?? '')))
  return {
    kind: 'modified',
    patch: parts.map((p) => p.patch).filter(Boolean).join('\n') || null,
    additions: parts.reduce((n, p) => n + p.additions, 0),
    deletions: parts.reduce((n, p) => n + p.deletions, 0),
    truncated: parts.some((p) => p.truncated),
  }
}

function describe(name: string, args: Json): { kind: ActivityKind; title: string } {
  const file = fileOf(args)
  if (/^(?:read_file|view_file|view_code_item|view_file_outline)$/.test(name)) return { kind: 'file', title: `Read ${file || 'a file'}` }
  if (/^(?:list_dir|find_by_name|grep_search|codebase_search|search_files)$/.test(name)) return { kind: 'file', title: `Search for ${args.Query ?? args.query ?? args.Pattern ?? args.SearchPath ?? args.DirectoryPath ?? 'files'}` }
  if (name === 'search_web') return { kind: 'web', title: `Searched the web for “${args.query ?? args.Query ?? ''}”` }
  if (/^(?:read_url_content|read_browser_page|open_browser_url)$/.test(name)) return { kind: 'web', title: `Read ${args.Url ?? args.url ?? 'a web page'}` }
  if (name === 'generate_image') return { kind: 'tool', title: `Made an image${args.ImageName ? `: ${args.ImageName}` : ''}` }
  const mcp = /^mcp_(.+?)_(.+)$/.exec(name)
  if (mcp) return { kind: 'tool', title: `${mcp[1]!.replace(/[_-]+/g, ' ')}: ${mcp[2]!.replace(/[_-]+/g, ' ')}` }
  return { kind: 'tool', title: name.replace(/_/g, ' ') }
}

/** One Antigravity conversation, as Buildlog requests. */
export function parseConversation(id: string, text: string | Iterable<string>): ParsedConversation {
  const meta: SessionMeta = { ...emptyState().meta }
  const entries: RawEntry[] = []
  let entry: RawEntry | null = null
  let total = NO_TOKENS
  const models = new Set<string>()
  let firstTs: number | null = null
  let helper = true
  // Results follow their calls in order.
  const waiting: { call: Json; ts: number; entry: RawEntry; n: number }[] = []
  let counter = 0

  const open = (ts: number, prompt: string, images: number): RawEntry => {
    const made: RawEntry = {
      id: `${id}:${entries.length + 1}`, seq: entries.length + 1, kind: 'prompt', ts, endTs: ts, prompt, images, queued: false, rewound: false, interrupted: false,
      failure: null, finished: false, replies: 0, cwd: null, texts: [], recap: null, files: [], activities: [], decisions: [], tokens: NO_TOKENS, agents: {},
    }
    entries.push(made)
    return made
  }

  for (const line of typeof text === 'string' ? text.split('\n') : text) {
    if (!line.trim()) continue
    let record: Json
    try {
      record = JSON.parse(line)
    } catch {
      meta.skippedLines++
      continue
    }
    const ts = time(record.created_at) ?? meta.updatedAt ?? 0
    firstTs ??= ts || null
    meta.startedAt ??= ts || null
    if (ts) meta.updatedAt = Math.max(meta.updatedAt ?? 0, ts)

    if (record.type === 'USER_INPUT') {
      helper = false
      waiting.length = 0
      entry = open(ts, requestText(String(record.content ?? '')), Array.isArray(record.media) ? record.media.length : 0)
      continue
    }
    if (record.type === 'PLANNER_RESPONSE') {
      // A helper's work has no request of its own: it is kept as one.
      entry ??= open(ts, '', 0)
      const tokens: TokenUse = { read: whole(record.input_tokens), written: whole(record.output_tokens), reused: whole(record.cache_read_tokens) }
      const priced = priceReply(tokens, record.model)
      entry.tokens = addTokens(entry.tokens, priced)
      total = addTokens(total, priced)
      entry.replies++
      entry.endTs = Math.max(entry.endTs, ts)
      if (typeof record.model === 'string' && record.model) {
        models.add(record.model)
        entry.models = entry.models?.includes(record.model) ? entry.models : [...(entry.models ?? []), record.model]
        if (tokens.read + tokens.reused + tokens.written) meta.context = { used: tokens.read + tokens.reused + tokens.written, model: record.model, ts }
      }
      if (typeof record.content === 'string' && record.content.trim()) entry.texts.push({ ts, text: record.content.trim(), messageId: `${id}:${record.step_index ?? counter}` })
      const calls: Json[] = Array.isArray(record.tool_calls) ? record.tool_calls : []
      for (const call of calls) waiting.push({ call, ts, entry, n: counter++ })
      entry.finished = calls.length === 0
      if (record.status === 'ERROR' && !calls.length) entry.failure = 'Antigravity stopped with an error.'
      continue
    }
    if (record.type === 'SYSTEM_MESSAGE' && entry) {
      entry.finished = false
      continue
    }
    if (record.type === 'GENERIC' && entry) {
      entry.finished = false
      const next = waiting.shift()
      if (!next) continue
      const { call, entry: owner } = next
      const name = String(call.name ?? 'tool')
      const args: Json = call.args && typeof call.args === 'object' ? call.args : {}
      const output = resultBody(String(record.content ?? ''))
      const outcome: Outcome = record.status === 'ERROR' ? 'error' : 'ok'
      const base = { id: `${id}:call:${next.n}`, tool: name, outcome, ts: next.ts, durationMs: Math.max(0, ts - next.ts), agentId: null, resolvedBy: null }
      owner.endTs = Math.max(owner.endTs, ts)
      if (name === 'run_command') {
        const command = String(args.CommandLine ?? args.command ?? '')
        const kind = classifyCommand(command)
        const routine = isRoutine(command)
        owner.activities.push({
          ...base, tool: 'Bash', kind, title: command, description: typeof args.toolSummary === 'string' ? args.toolSummary : null, routine, result: describeResult(kind, output, outcome),
          output: routine && outcome === 'ok' ? null : trim(output) || null, ...(outcome === 'ok' && hasLastingEffect(command, args.Cwd ?? null) && { lasting: true }),
        } satisfies Activity)
        continue
      }
      const path = fileOf(args)
      const change = path && outcome === 'ok' && /file|replace|edit|write|create|delete/.test(name) && !/^(?:read|view|list|find|grep|search)/.test(name) ? edit(name, args) : null
      if (change && !isTemporaryPath(path)) {
        if (!owner.files.some((f) => f.path === path && f.id === `${base.id}:${path}`)) {
          owner.files.push({
            id: `${base.id}:${path}`, path, displayPath: path, kind: change.kind, evidence: 'verified', via: name, additions: change.additions, deletions: change.deletions, patch: change.patch,
            patchTruncated: change.truncated, note: null, noteSource: null, ts, agentId: null,
          })
        }
        continue
      }
      if (name === 'invoke_subagent') {
        owner.activities.push({ ...base, kind: 'agent', title: String(args.Role ?? args.TypeName ?? 'Helper task'), description: args.TypeName ? `Helper: ${args.TypeName}` : 'Helper', routine: false, result: null, output: trim(output) || null })
        continue
      }
      const { kind, title } = describe(name, args)
      const failed = outcome !== 'ok'
      owner.activities.push({ ...base, kind, title, description: null, routine: !failed, result: failed ? describeResult(kind, output, 'error') : null, output: failed ? trim(output) : null })
    }
  }
  // Still waiting for a tool to finish, or for a reply after it.
  if (entry && waiting.length) entry.finished = false
  return { entries, meta, helper, tokens: total, models: [...models], firstTs }
}

export function readConversation(file: Conversation): ParsedConversation {
  return parseConversation(file.id, readLines(file.path))
}
