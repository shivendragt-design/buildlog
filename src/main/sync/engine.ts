import { findT3, readT3, t3Root, type T3Conversation } from './t3'
import { redact } from '@shared/redact'
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { SyncStatus } from '@shared/types'
import type { Store, SessionCursor } from '../db'
import { finalizeEntry, projectKey, projectPath } from '../transcript/finalize'
import { emptyState, PARSER_VERSION, TranscriptParser, type RawEntry } from '../transcript/parser'
import { fingerprint, readRecords } from '../transcript/reader'
import { clip } from '../transcript/text'
import { NO_PROJECT } from '@shared/types'
import { findAntigravityRoots, findConversations, readConversation, readConversationList, type Conversation, type ConversationInfo } from './antigravity'
import { findRoots, findTranscripts, pathFromFolder, type Root, type TranscriptFile } from './discover'

export interface EngineOptions {
  home?: string
  env?: NodeJS.ProcessEnv
  shellConfigDir?: string | null
  extraRoots?: string[]
  autoSync?: boolean
  onStatus?: (status: SyncStatus) => void
  onChanged?: (sessionIds: string[]) => void
}

const DEBOUNCE = 250
const WATCHING_POLL = 10
const FALLBACK_POLL = 3

const agentKey = (file: TranscriptFile) => JSON.stringify(Object.fromEntries(file.agents.map((a) => [a.id, `${a.size}:${a.mtimeMs}`])))
const pause = () => new Promise<void>((done) => setImmediate(done))

/** Keeps the local database in step with Claude Code's transcripts. Only ever reads them. */
export class SyncEngine {
  private roots: Root[] = []
  private antigravity: Root[] = []
  private t3?: Root
  /** Antigravity helpers whose conversation is not known yet, by size and time, so they are not read again and again. */
  private orphans = new Map<string, string>()
  private watchers = new Map<string, FSWatcher>()
  private watchFailed = false
  private poll: NodeJS.Timeout | null = null
  private pending: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private again: { force: Set<string> } | null = null
  private stopped = false
  private progress: SyncStatus['progress'] = null
  private phase: SyncStatus['phase'] = 'starting'
  private lastScanAt: number | null = null
  private readonly errors = new Map<string, string>()

  constructor(private readonly store: Store, private options: EngineOptions = {}) {}

  status(): SyncStatus {
    const watching = this.options.autoSync !== false && this.watchers.size > 0 && !this.watchFailed
    return { phase: this.phase, mode: watching ? 'watching' : 'polling', pollSeconds: watching ? WATCHING_POLL : FALLBACK_POLL, roots: [...this.roots, ...this.antigravity, ...(this.t3?.exists ? [this.t3] : [])], lastScanAt: this.lastScanAt, progress: this.progress, errors: [...this.errors.values()] }
  }

  configure(options: Partial<EngineOptions>): Promise<void> {
    this.options = { ...this.options, ...options }
    this.schedule()
    return this.scan()
  }

  async start(): Promise<void> {
    this.schedule()
    await this.scan()
  }

  stop(): void {
    this.stopped = true
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    if (this.poll) clearTimeout(this.poll)
    if (this.pending) clearTimeout(this.pending)
  }

  /** Bring everything up to date. Calls made during a scan share one follow-up scan. */
  scan(force: string[] = []): Promise<void> {
    if (this.running) {
      this.again ??= { force: new Set() }
      for (const id of force) this.again.force.add(id)
      return this.running
    }
    this.running = (async () => {
      let wanted = new Set(force)
      do {
        this.again = null
        await this.run(wanted)
        wanted = (this.again as { force: Set<string> } | null)?.force ?? new Set()
      } while (this.again && !this.stopped)
    })().finally(() => {
      this.running = null
    })
    return this.running
  }

  private emit(): void {
    this.options.onStatus?.(this.status())
  }

  private locate(): void {
    this.roots = findRoots({ env: this.options.env, home: this.options.home, shellConfigDir: this.options.shellConfigDir, extra: this.options.extraRoots })
    this.t3 = t3Root(this.options.home ?? homedir())
    this.antigravity = findAntigravityRoots(this.options.home ?? homedir())
  }

  private schedule(): void {
    if (this.poll) clearTimeout(this.poll)
    this.poll = null
    this.locate()
    this.watchRoots()
    if (this.options.autoSync === false || this.stopped) return
    const tick = () => {
      this.poll = setTimeout(() => void this.scan().finally(() => { if (!this.stopped && this.options.autoSync !== false) { this.schedule() } }), this.status().pollSeconds * 1000)
    }
    tick()
  }

  private watchRoots(): void {
    const wanted = new Set(this.options.autoSync === false || this.stopped ? [] : [...this.roots.filter((r) => r.exists).map((r) => join(r.path, 'projects')), ...this.antigravity.filter((r) => r.exists).map((r) => join(r.path, 'brain'))])
    for (const [path, watcher] of this.watchers) {
      if (wanted.has(path)) continue
      watcher.close()
      this.watchers.delete(path)
    }
    this.watchFailed = false
    for (const path of wanted) {
      if (this.watchers.has(path)) continue
      try {
        const watcher = watch(path, { recursive: true }, () => this.nudge())
        watcher.on('error', () => {
          watcher.close()
          this.watchers.delete(path)
          this.watchFailed = true
          this.emit()
        })
        this.watchers.set(path, watcher)
      } catch {
        // Network drives and some Linux setups cannot be watched. Polling covers them.
        this.watchFailed = true
      }
    }
  }

  private nudge(): void {
    // Not reset by later events, so a busy session still syncs several times a second.
    this.pending ??= setTimeout(() => {
      this.pending = null
      void this.scan()
    }, DEBOUNCE)
  }

  private async run(force: Set<string>): Promise<void> {
    if (this.stopped) return
    // Looked up every time: the folder may have appeared since the last scan.
    this.locate()
    const deleted = this.store.deletedSessions()
    const files = findTranscripts(this.roots).filter((f) => !deleted.has(f.sessionId))
    const cursors = this.store.cursors()
    const stale = files.filter((file) => force.has(file.sessionId) || this.isStale(file, cursors.get(file.sessionId)))
    const present = new Set(files.map((f) => f.sessionId))
    const changed: string[] = []
    const threads = new Map<string, T3Conversation>()
    try {
      for (const file of findT3(this.t3!)) {
        if (!deleted.has(file.id)) threads.set(file.id, file)
      }
      this.errors.delete('t3')
    } catch (error) {
      this.errors.set('t3', `T3 Code: ${error instanceof Error ? error.message : String(error)}`)
      for (const id of cursors.keys()) if (id.startsWith('t3:')) present.add(id)
    }
    const conversations = [...findConversations(this.antigravity), ...threads.values()].filter((c) => !deleted.has(c.id))
    const lists = new Map(this.antigravity.filter((r) => r.exists).map((r) => [r.path, readConversationList(r.path)]))
    const infoOf = (c: Conversation) => {
      const thread = threads.get(c.id)?.t3
      return thread ? { title: redact(thread.title), folder: thread.folder, parent: null } : lists.get(c.root)?.get(c.id) ?? null
    }
    const helpers = new Map<string, Conversation[]>()
    for (const c of conversations) {
      const parent = infoOf(c)?.parent
      if (parent) helpers.set(parent, [...(helpers.get(parent) ?? []), c])
    }
    const own = conversations.filter((c) => !infoOf(c)?.parent && this.orphans.get(c.id) !== `${c.size}:${c.mtimeMs}`)
    const key = (c: Conversation) => JSON.stringify({ info: infoOf(c), revision: threads.get(c.id)?.t3.revision, helpers: (helpers.get(c.id) ?? []).map((h) => `${h.id}:${h.size}:${h.mtimeMs}`) })
    const staleOwn = own.filter((c) => { const cursor = cursors.get(c.id); return force.has(c.id) || !cursor || cursor.size !== c.size || cursor.mtime !== c.mtimeMs || cursor.path !== c.path || cursor.parser !== PARSER_VERSION || cursor.agents !== key(c) })
    for (const c of own) present.add(c.id)

    for (const [id, cursor] of cursors) {
      if (id.startsWith('codex:')) continue
      if (cursor.missing === !present.has(id)) continue
      this.store.setMissing(id, !present.has(id))
      changed.push(id)
    }
    const total = stale.length + staleOwn.length
    if (total) {
      this.phase = 'scanning'
      this.progress = { done: 0, total }
      this.emit()
    }
    for (const [index, file] of stale.entries()) {
      if (this.stopped) return
      try {
        this.syncFile(file, cursors.get(file.sessionId))
        this.errors.delete(file.sessionId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.errors.set(file.sessionId, `${basename(file.path)}: ${message}`)
        this.store.setError(file.sessionId, file.path, message)
      }
      this.progress = { done: index + 1, total }
      this.options.onChanged?.([file.sessionId])
      if (total > 1) this.emit()
      await pause()
    }
    for (const [index, c] of staleOwn.entries()) {
      if (this.stopped) return
      try {
        if (this.syncConversation(c, infoOf(c), helpers.get(c.id) ?? [], key(c), cursors.has(c.id), threads.get(c.id))) this.errors.delete(c.id)
        else this.orphans.set(c.id, `${c.size}:${c.mtimeMs}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.errors.set(c.id, `${threads.has(c.id) ? 'T3 Code' : 'Antigravity'} ${c.id.slice(0, 8)}: ${message}`)
        this.store.setError(c.id, c.path, message)
      }
      this.progress = { done: stale.length + index + 1, total }
      this.options.onChanged?.([c.id])
      if (total > 1) this.emit()
      await pause()
    }
    if (changed.length) this.options.onChanged?.(changed)
    this.phase = 'idle'
    this.progress = null
    this.lastScanAt = Date.now()
    this.emit()
  }

  private isStale(file: TranscriptFile, cursor: SessionCursor | undefined): boolean {
    return !cursor || cursor.size !== file.size || cursor.mtime !== file.mtimeMs || cursor.path !== file.path || cursor.parser !== PARSER_VERSION || cursor.agents !== agentKey(file)
  }

  private syncFile(file: TranscriptFile, cursor: SessionCursor | undefined): void {
    const { store } = this
    const id = file.sessionId
    const samePrefix = !!cursor?.print && file.size >= cursor.offset && fingerprint(file.path, Number(cursor.print.split(':')[0])) === cursor.print
    const saved = cursor && samePrefix && cursor.parser === PARSER_VERSION ? store.parserState(id) : null
    const resume = saved !== null && cursor !== undefined
    const history = join(file.root, 'file-history', id)
    const readBackup = (name: string) => {
      // Backups are plain files named "<hash>@v<n>". Never follow anything else.
      if (!/^[\w@.-]+$/.test(name) || !existsSync(join(history, name))) return null
      return readFileSync(join(history, name), 'utf8')
    }

    const readCurrent = (path: string, from: number, to: number) => {
      try {
        const { mtimeMs, size } = statSync(path)
        return mtimeMs >= from && mtimeMs <= to && size < 2_000_000 ? readFileSync(path, 'utf8') : null
      } catch {
        return null
      }
    }
    const parser = new TranscriptParser(id, resume ? saved : emptyState(), { readBackup, readCurrent })
    const closed = new Map<string, RawEntry>()
    parser.onClose = (entry) => closed.set(entry.id, entry)
    const { offset } = readRecords(file.path, resume ? cursor!.offset : 0, (record) => parser.feed(record), () => parser.skipLine())

    const touched = [...closed.values(), ...(resume ? parser.takeDirty() : parser.entries)]
    const meta = parser.state.meta
    const project = projectPath(meta, pathFromFolder(basename(dirname(file.path))))
    const roots = [...new Set([project, meta.firstCwd].filter((r): r is string => !!r))]
    const home = this.options.home ?? homedir()

    store.transaction(() => {
      // Deleted in the window while this was being read.
      if (store.isDeleted(id)) return
      if (!resume && cursor) {
        const fresh = new Set(touched.map((e) => e.id))
        const saved = store.entryIds(id)
        // The transcript was rewritten and may be shorter, now or before. Keep what only we still have, ahead of what is there now.
        const start = saved.findIndex((old) => fresh.has(old))
        const kept = saved.filter((old, index) => !fresh.has(old) && (!samePrefix || start < 0 || index < start))
        kept.forEach((old, index) => store.setSeq(id, old, index + 1))
        for (const entry of touched) entry.seq += kept.length
        for (const rewind of parser.rewinds) rewind.last += kept.length
        parser.state.seq += kept.length
        if (samePrefix) {
          // The same transcript read by a newer version, which may see fewer requests in it and other rewinds.
          for (const old of saved.slice(kept.length)) if (!fresh.has(old)) store.forgetEntry(id, old)
          store.clearRewinds(id, kept.length + 1)
        }
      }
      for (const entry of touched) store.saveEntry(id, finalizeEntry(parser.withCurrentFiles(entry), roots, home))
      for (const { from, last } of parser.rewinds) store.rewind(id, from, last)
      this.syncAgents(file, cursor, resume, roots, home)
      const first = store.firstPrompt(id)
      const title = meta.customTitle ?? meta.generatedTitle ?? (first ? clip(first.replace(/\s+/g, ' ').trim(), 80) : 'Untitled session')
      store.saveSession(id, {
        project: projectKey(project), title, titleSource: meta.customTitle ? 'custom' : meta.generatedTitle ? 'generated' : 'prompt', meta, path: file.path, size: file.size, mtime: file.mtimeMs, offset,
        print: resume ? cursor!.print : fingerprint(file.path, file.size), agents: agentKey(file), parser: PARSER_VERSION, state: JSON.stringify(parser.state), app: 'claude',
      })
    })
  }

  /** One read-only conversation. False when it turned out to be a helper another conversation started. */
  private syncConversation(file: Conversation, info: ConversationInfo | null, helpers: Conversation[], key: string, known: boolean, thread?: T3Conversation): boolean {
    const { store } = this
    let parsed = thread && !thread.transcript ? readT3(thread) : readConversation(file)
    if (thread && parsed.helper) parsed = readT3(thread)
    if (parsed.helper) return false
    const home = this.options.home ?? homedir()
    const folder = info?.folder ?? null
    const meta = { ...parsed.meta, firstCwd: folder }
    const roots = folder ? [folder] : []
    const first = parsed.entries.find((e) => e.prompt)?.prompt
    const title = info?.title ?? (first ? clip(first.replace(/\s+/g, ' ').trim(), 80) : 'Untitled conversation')
    store.transaction(() => {
      if (store.isDeleted(file.id)) return
      const fresh = new Set(parsed.entries.map((e) => e.id))
      if (known) for (const old of store.entryIds(file.id)) if (!fresh.has(old)) store.forgetEntry(file.id, old)
      for (const entry of parsed.entries) store.saveEntry(file.id, finalizeEntry(entry, roots, home))
      for (const helper of helpers) {
        const work = readConversation(helper)
        const owner = work.firstTs !== null ? store.entryForAgent(file.id, helper.id, work.firstTs) : null
        if (owner) store.saveAgentWork(file.id, owner, helper.id, [], [], work.tokens, work.models)
      }
      store.saveSession(file.id, {
        project: folder ? projectKey(folder) : NO_PROJECT, title: redact(title), titleSource: info?.title ? 'generated' : 'prompt', meta, path: file.path, size: file.size, mtime: file.mtimeMs, offset: file.size,
        print: '', agents: key, parser: PARSER_VERSION, state: '', app: thread?.t3.provider === 'codex' ? 'chatgpt' : 'antigravity',
      })
    })
    return true
  }

  private syncAgents(file: TranscriptFile, cursor: SessionCursor | undefined, resume: boolean, roots: string[], home: string): void {
    const before: Record<string, string> = resume && cursor?.agents ? JSON.parse(cursor.agents) : {}
    for (const agent of file.agents) {
      if (before[agent.id] === `${agent.size}:${agent.mtimeMs}`) continue
      const parser = new TranscriptParser(file.sessionId, emptyState(), { agentId: agent.id })
      readRecords(agent.path, 0, (record) => parser.feed(record), () => {})
      const raw = parser.entries[0]
      const owner = raw && this.store.entryForAgent(file.sessionId, agent.id, raw.ts)
      if (!raw || !owner) continue
      const work = finalizeEntry(raw, roots, home)
      this.store.saveAgentWork(file.sessionId, owner, agent.id, work.files, work.activities, work.tokens, work.models)
    }
  }
}
