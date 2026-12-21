import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { basename } from 'node:path'
import type {
  Activity, DataInfo, EntryDetail, EntrySummary, Evidence, FileChange, FileChangeKind, ProjectPlan, ProjectSummary, PullRequestNews, Question, SessionApp, SearchField, SearchHit, SessionDoc, SessionMatch, SessionSummary, Settings, StoryAnalysis, StoryCheck, StoryDocKind, StoryRef, SyncState,
} from '@shared/types'
import { knownTheme } from '@shared/types'
import { DEFAULT_CHAT, DEFAULT_MODELS } from '@shared/chat'
import { FIELD_RANK, searchTerms } from '@shared/search'
import { EMPTY_PLAN, mergePlanDocs, type PlanDoc } from '@shared/plan'
import { usedTokens, windowFor, type PlanLimits, type ProviderLimits, type TokenUse, type UsageRow } from '@shared/usage'
import { labelOf } from './whats-new'
import type { FinalEntry } from './transcript/finalize'
import type { ParserState, SessionMeta } from './transcript/parser'

const parseList = <T>(raw: string | null | undefined): T[] => {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT, title_source TEXT, started_at INTEGER, updated_at INTEGER,
  fork_of TEXT, version TEXT, branch TEXT, compactions INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0,
  path TEXT NOT NULL, size INTEGER, mtime REAL, offset INTEGER, print TEXT, agents TEXT DEFAULT '', parser INTEGER, state TEXT,
  synced_at INTEGER, missing INTEGER DEFAULT 0, error TEXT
);
CREATE TABLE IF NOT EXISTS entries (
  session TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT, ts INTEGER, end_ts INTEGER, prompt TEXT, images INTEGER,
  queued INTEGER, rewound INTEGER, interrupted INTEGER, failed INTEGER, finished INTEGER, counted INTEGER,
  summary TEXT, summary_source TEXT, types TEXT, report TEXT, narrative TEXT, points TEXT, decisions TEXT, agents TEXT,
  PRIMARY KEY (session, id)
);
CREATE INDEX IF NOT EXISTS entries_order ON entries (session, seq);
CREATE TABLE IF NOT EXISTS files (
  session TEXT NOT NULL, entry TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL DEFAULT '', path TEXT, display TEXT, kind TEXT, evidence TEXT, via TEXT,
  adds INTEGER, dels INTEGER, patch TEXT, truncated INTEGER, note TEXT, note_source TEXT, ts INTEGER,
  PRIMARY KEY (session, entry, id)
);
CREATE TABLE IF NOT EXISTS activities (
  session TEXT NOT NULL, entry TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL DEFAULT '', tool TEXT, kind TEXT, title TEXT, description TEXT,
  outcome TEXT, result TEXT, output TEXT, routine INTEGER, resolved_by TEXT, ts INTEGER, duration INTEGER,
  PRIMARY KEY (session, entry, id)
);
CREATE TABLE IF NOT EXISTS tokens (session TEXT NOT NULL, entry TEXT NOT NULL, agent TEXT NOT NULL DEFAULT '', read INTEGER, written INTEGER, reused INTEGER, PRIMARY KEY (session, entry, agent));
CREATE TABLE IF NOT EXISTS contexts (session TEXT PRIMARY KEY, used INTEGER NOT NULL, model TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS docs (session TEXT PRIMARY KEY, markdown TEXT, created_at INTEGER, model TEXT, entries INTEGER);
CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, session TEXT, question TEXT, answer TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS stories (id TEXT PRIMARY KEY, project TEXT NOT NULL, created_at INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS stories_project ON stories (project, created_at);
CREATE TABLE IF NOT EXISTS story_docs (story TEXT NOT NULL, kind TEXT NOT NULL, markdown TEXT NOT NULL, written TEXT NOT NULL, edited_at INTEGER, PRIMARY KEY (story, kind));
CREATE TABLE IF NOT EXISTS story_revisions (id INTEGER PRIMARY KEY, story TEXT NOT NULL, kind TEXT NOT NULL, markdown TEXT NOT NULL, written TEXT NOT NULL, edited_at INTEGER);
CREATE TABLE IF NOT EXISTS story_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS plans (project TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS project_prs (project TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL, data TEXT NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS places (list TEXT NOT NULL, id TEXT NOT NULL, place INTEGER NOT NULL, PRIMARY KEY (list, id));
CREATE TABLE IF NOT EXISTS names (kind TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (kind, id));
CREATE TABLE IF NOT EXISTS deleted (session TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions (project, started_at);
CREATE INDEX IF NOT EXISTS sessions_updated ON sessions (updated_at);
`

export interface StoryData {
  model: string | null
  sessionIds: string[]
  /** Every session that was on offer, so later ones can be counted as new. */
  offered: string[]
  context: string
  refs: StoryRef[]
  /** Copies left out because a fork repeated them. */
  repeated: string[]
  analysis: StoryAnalysis
  gaps: string[]
  checks: StoryCheck[]
  checkedAt: number | null
}

export interface StoryDocRow {
  kind: StoryDocKind
  markdown: string
  written: string
  editedAt: number | null
  revisions: number
}

/** Your request, Claude's short summary and the rest of its reply are kept apart, so each can count for what it is. */
const SEARCH_TABLE = 'CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(session UNINDEXED, entry UNINDEXED, request, summary, reply, file, command, tokenize = "unicode61 remove_diacritics 2 tokenchars \'_\'")'
/** Column weights for bm25, in table order. */
const SEARCH_WEIGHTS = '0, 0, 10, 5, 1.5, 1, 0.5'
const SEARCH_FIELDS: SearchField[] = ['request', 'summary', 'reply', 'file', 'command']
const SNIPPET_WORDS: Record<SearchField, number> = { request: 16, summary: 16, reply: 16, file: 10, command: 12 }

type Row = Record<string, any>
const LIVE_WINDOW = 5 * 60_000
export const PROMPT_PREVIEW = 900
/** The name of the project list in `places`. Every other list there is a project, named by its folder. */
export const PROJECTS = 'projects'

export interface SessionCursor {
  path: string
  size: number
  mtime: number
  offset: number
  print: string
  agents: string
  parser: number
  missing: boolean
  error: string | null
}

export class Store {
  readonly db: DatabaseSync
  private readonly cache = new Map<string, StatementSync>()

  constructor(readonly path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 8000;')
    this.db.exec(SCHEMA)
    // Added in version 30: which coding agent made each session.
    if (!(this.db.prepare('PRAGMA table_info(sessions)').all() as Row[]).some((c) => c.name === 'app')) this.db.exec("ALTER TABLE sessions ADD COLUMN app TEXT NOT NULL DEFAULT 'claude'")
    const tokenColumns = (this.db.prepare('PRAGMA table_info(tokens)').all() as Row[]).map((c) => c.name)
    if (!tokenColumns.includes('cost_usd')) this.db.exec('ALTER TABLE tokens ADD COLUMN cost_usd REAL')
    if (!tokenColumns.includes('priced_tokens')) this.db.exec('ALTER TABLE tokens ADD COLUMN priced_tokens INTEGER')
    if (!tokenColumns.includes('model')) this.db.exec('ALTER TABLE tokens ADD COLUMN model TEXT')
    // Changed in version 37: Claude's reply got its own column. The old index is rebuilt from what is already here.
    const columns = this.db.prepare('PRAGMA table_info(search)').all() as Row[]
    if (columns.length && !columns.some((c) => c.name === 'reply')) this.db.exec('DROP TABLE search')
    this.db.exec(SEARCH_TABLE)
    if (!columns.some((c) => c.name === 'reply')) this.reindex()
  }

  close(): void {
    this.db.close()
  }

  private sql(text: string): StatementSync {
    let statement = this.cache.get(text)
    if (!statement) this.cache.set(text, (statement = this.db.prepare(text)))
    return statement
  }

  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = run()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /* ------------------------------------------------------------- writing */

  cursors(): Map<string, SessionCursor> {
    const rows = this.sql('SELECT id, path, size, mtime, offset, print, agents, parser, missing, error FROM sessions').all() as Row[]
    return new Map(rows.map((r) => [r.id, { ...r, missing: !!r.missing } as unknown as SessionCursor]))
  }

  codexThread(session: string): string | null {
    const row = this.sql("SELECT state FROM sessions WHERE id = ? AND app = 'chatgpt'").get(session) as Row | undefined
    return row?.state ? JSON.parse(row.state).native : null
  }

  parserState(session: string): ParserState | null {
    const row = this.sql('SELECT state FROM sessions WHERE id = ?').get(session) as Row | undefined
    try {
      return row?.state ? JSON.parse(row.state) : null
    } catch {
      return null
    }
  }

  saveSession(id: string, s: { project: string; title: string; titleSource: string; meta: SessionMeta; path: string; size: number; mtime: number; offset: number; print: string; agents: string; parser: number; state: string; app: SessionApp }): void {
    this.sql(`INSERT INTO sessions (id, project, title, title_source, started_at, updated_at, fork_of, version, branch, compactions, skipped, path, size, mtime, offset, print, agents, parser, state, synced_at, app, missing, error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL)
      ON CONFLICT(id) DO UPDATE SET project=excluded.project, title=excluded.title, title_source=excluded.title_source, started_at=MIN(COALESCE(started_at, excluded.started_at), excluded.started_at),
        updated_at=excluded.updated_at, fork_of=excluded.fork_of, version=excluded.version, branch=excluded.branch, compactions=excluded.compactions, skipped=excluded.skipped, path=excluded.path, size=excluded.size,
        mtime=excluded.mtime, offset=excluded.offset, print=excluded.print, agents=excluded.agents, parser=excluded.parser, state=excluded.state, synced_at=excluded.synced_at, app=excluded.app, missing=0, error=NULL`).run(
      id, s.project, s.title, s.titleSource, s.meta.startedAt, s.meta.updatedAt, s.meta.forkedFrom, s.meta.version, s.meta.gitBranch, s.meta.compactions, s.meta.skippedLines,
      s.path, s.size, s.mtime, s.offset, s.print, s.agents, s.parser, s.state, Date.now(), s.app,
    )
    const { context } = s.meta
    if (context) this.sql('INSERT OR REPLACE INTO contexts (session, used, model, at) VALUES (?,?,?,?)').run(id, context.used, context.model, context.ts)
  }

  setMissing(id: string, missing: boolean): void {
    this.sql('UPDATE sessions SET missing = ? WHERE id = ?').run(missing ? 1 : 0, id)
  }

  setError(id: string, path: string, message: string): void {
    if (this.isDeleted(id)) return
    this.sql(`INSERT INTO sessions (id, project, path, error, size, mtime, offset, print, parser, synced_at) VALUES (?, '', ?, ?, 0, 0, 0, '', 0, ?)
      ON CONFLICT(id) DO UPDATE SET error = excluded.error`).run(id, path, message, Date.now())
  }

  forgetSession(id: string): void {
    this.sql('DELETE FROM search WHERE rowid IN (SELECT rowid FROM entries WHERE session = ?)').run(id)
    for (const table of ['entries', 'files', 'activities', 'tokens', 'contexts']) this.db.prepare(`DELETE FROM ${table} WHERE session = ?`).run(id)
  }

  forgetEntry(session: string, id: string): void {
    this.sql('DELETE FROM search WHERE rowid = (SELECT rowid FROM entries WHERE session = ? AND id = ?)').run(session, id)
    for (const table of ['files', 'activities', 'tokens']) this.sql(`DELETE FROM ${table} WHERE session = ? AND entry = ?`).run(session, id)
    this.sql('DELETE FROM entries WHERE session = ? AND id = ?').run(session, id)
  }

  entryIds(session: string): string[] {
    return (this.sql('SELECT id FROM entries WHERE session = ? ORDER BY seq').all(session) as Row[]).map((r) => r.id)
  }

  saveEntry(session: string, e: FinalEntry): void {
    this.sql(`INSERT INTO entries (session, id, seq, kind, ts, end_ts, prompt, images, queued, rewound, interrupted, failed, finished, counted, summary, summary_source, types, report, narrative, points, decisions, agents)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (session, id) DO UPDATE SET seq=excluded.seq, kind=excluded.kind, end_ts=excluded.end_ts, prompt=excluded.prompt, images=excluded.images, queued=excluded.queued, rewound=MAX(rewound, excluded.rewound),
        interrupted=excluded.interrupted, failed=excluded.failed, finished=excluded.finished, counted=excluded.counted, summary=excluded.summary, summary_source=excluded.summary_source, types=excluded.types,
        report=excluded.report, narrative=excluded.narrative, points=excluded.points, decisions=excluded.decisions, agents=excluded.agents`).run(
      session, e.id, e.seq, e.kind, e.ts, e.endTs, e.prompt, e.imageCount, +e.queued, +e.rewound, +e.interrupted, +e.failed, +e.finished, +e.counted, e.summary, e.summarySource,
      JSON.stringify(e.types), e.report, e.narrative, JSON.stringify(e.points), JSON.stringify(e.decisions), JSON.stringify(e.agents),
    )
    this.sql("DELETE FROM files WHERE session = ? AND entry = ? AND agent = ''").run(session, e.id)
    this.sql("DELETE FROM activities WHERE session = ? AND entry = ? AND agent = ''").run(session, e.id)
    this.saveWork(session, e.id, e.files, e.activities, '')
    this.saveTokens(session, e.id, '', e.tokens, e.models)
    this.indexEntry(session, e.id)
  }

  /** Work done by a subagent, shown under the request that started it. */
  saveAgentWork(session: string, entry: string, agent: string, files: FileChange[], activities: Activity[], tokens: TokenUse, models?: string[]): void {
    this.sql('DELETE FROM files WHERE session = ? AND agent = ?').run(session, agent)
    this.sql('DELETE FROM activities WHERE session = ? AND agent = ?').run(session, agent)
    this.saveWork(session, entry, files, activities, agent)
    this.saveTokens(session, entry, agent, tokens, models)
    this.indexEntry(session, entry)
  }

  private saveTokens(session: string, entry: string, agent: string, t: TokenUse, models?: string[]): void {
    if (agent) this.sql('DELETE FROM tokens WHERE session = ? AND agent = ?').run(session, agent)
    else this.sql("DELETE FROM tokens WHERE session = ? AND entry = ? AND agent = ''").run(session, entry)
    const clean = [...new Set((models ?? []).filter((m) => m && m !== '<synthetic>' && m !== 'default'))]
    if (t.read || t.written || t.reused) this.sql('INSERT INTO tokens (session, entry, agent, read, written, reused, cost_usd, priced_tokens, model) VALUES (?,?,?,?,?,?,?,?,?)').run(session, entry, agent, t.read, t.written, t.reused, t.costUsd ?? null, t.pricedTokens ?? null, clean.length ? JSON.stringify(clean) : null)
  }

  private saveWork(session: string, entry: string, files: FileChange[], activities: Activity[], agent: string): void {
    for (const f of files) {
      this.sql('INSERT OR REPLACE INTO files (session, entry, id, agent, path, display, kind, evidence, via, adds, dels, patch, truncated, note, note_source, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        session, entry, f.id, agent || (f.agentId ?? ''), f.path, f.displayPath, f.kind, f.evidence, f.via, f.additions, f.deletions, f.patch, +f.patchTruncated, f.note, f.noteSource, f.ts)
    }
    for (const a of activities) {
      this.sql('INSERT OR REPLACE INTO activities (session, entry, id, agent, tool, kind, title, description, outcome, result, output, routine, resolved_by, ts, duration) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        session, entry, a.id, agent || (a.agentId ?? ''), a.tool, a.kind, a.title, a.description, a.outcome, a.result, a.output, +a.routine, a.resolvedBy, a.ts, a.durationMs)
    }
  }

  private reindex(): void {
    const all = this.db.prepare('SELECT session, id FROM entries').all() as Row[]
    if (!all.length) return
    this.transaction(() => {
      for (const r of all) this.indexEntry(r.session, r.id)
    })
  }

  private indexEntry(session: string, id: string): void {
    const e = this.sql('SELECT rowid, prompt, summary, narrative FROM entries WHERE session = ? AND id = ?').get(session, id) as Row | undefined
    if (!e) return
    const files = (this.sql('SELECT DISTINCT display FROM files WHERE session = ? AND entry = ?').all(session, id) as Row[]).map((r) => r.display).join('\n')
    const commands = (this.sql('SELECT title FROM activities WHERE session = ? AND entry = ? AND routine = 0').all(session, id) as Row[]).map((r) => String(r.title).slice(0, 600)).join('\n')
    this.sql('DELETE FROM search WHERE rowid = ?').run(e.rowid)
    this.sql('INSERT INTO search (rowid, session, entry, request, summary, reply, file, command) VALUES (?,?,?,?,?,?,?,?)').run(e.rowid, session, id, e.prompt, e.summary ?? '', e.narrative ?? '', files, commands)
  }

  setSeq(session: string, id: string, seq: number): void {
    this.sql('UPDATE entries SET seq = ? WHERE session = ? AND id = ?').run(seq, session, id)
  }

  firstPrompt(session: string): string | null {
    return (this.sql("SELECT prompt FROM entries WHERE session = ? AND counted = 1 AND prompt <> '' ORDER BY seq LIMIT 1").get(session) as Row | undefined)?.prompt ?? null
  }

  clearRewinds(session: string, fromSeq: number): void {
    this.sql('UPDATE entries SET rewound = 0 WHERE session = ? AND seq >= ?').run(session, fromSeq)
  }

  rewind(session: string, entryId: string, last: number): void {
    this.sql('UPDATE entries SET rewound = 1 WHERE session = ? AND seq <= ? AND seq >= (SELECT seq FROM entries WHERE session = ? AND id = ?)').run(session, last, session, entryId)
  }

  entryForAgent(session: string, agent: string, ts: number): string | null {
    const rows = this.sql('SELECT id, agents, ts FROM entries WHERE session = ? ORDER BY seq').all(session) as Row[]
    return (rows.find((r) => agent in JSON.parse(r.agents || '{}')) ?? rows.filter((r) => r.ts <= ts).at(-1) ?? rows[0])?.id ?? null
  }

  /* ------------------------------------------------------------- reading */

  private sessionRow(r: Row, live: ReadonlySet<string>, syncing: ReadonlySet<string>, windows: Record<string, number>, names: { projects: Map<string, string>; sessions: Map<string, string> }): SessionSummary {
    const state: SyncState = r.error ? 'error' : r.missing ? 'archived' : syncing.has(r.id) ? 'syncing' : live.has(r.id) || Date.now() - r.mtime < LIVE_WINDOW ? 'live' : 'synced'
    const customTitle = names.sessions.get(r.id)
    const customProject = names.projects.get(r.project)
    return {
      id: r.id, projectId: r.project, projectName: customProject ?? projectName(r.project), title: customTitle ?? (r.title || 'Untitled session'), titleSource: customTitle ? 'custom' : (r.title_source ?? 'prompt'), startedAt: r.started_at ?? r.mtime, updatedAt: r.updated_at ?? r.mtime,
      promptCount: r.prompts ?? 0, fileCount: r.files ?? 0, lastActivity: r.last || null, syncState: state, syncError: r.error, lastSyncedAt: r.synced_at ?? 0, sourcePath: r.path, sourceBytes: r.size ?? 0,
      forkedFrom: r.fork_of, claudeVersion: r.version, gitBranch: r.branch, compactions: r.compactions ?? 0, skippedLines: r.skipped ?? 0, hasDoc: !!r.doc, agent: r.app === 'antigravity' || r.app === 'chatgpt' ? r.app : 'claude',
      context: r.context_used ? { used: r.context_used, size: Math.max(r.context_used, windowFor(r.context_model, windows)), compactAt: null, parts: [], at: r.context_at } : null,
    }
  }

  private customNames(): { projects: Map<string, string>; sessions: Map<string, string> } {
    const projects = new Map<string, string>()
    const sessions = new Map<string, string>()
    for (const r of this.sql('SELECT kind, id, name FROM names').all() as Row[]) {
      if (r.kind === 'project') projects.set(r.id, r.name)
      else if (r.kind === 'session') sessions.set(r.id, r.name)
    }
    return { projects, sessions }
  }

  private sessionRows(where = '', ...values: string[]): Row[] {
    return this.sql(`SELECT s.id, s.project, s.title, s.title_source, s.started_at, s.updated_at, s.fork_of, s.version, s.branch, s.compactions, s.skipped, s.path, s.size, s.mtime, s.synced_at, s.missing, s.error, s.app, c.used context_used, c.model context_model, c.at context_at,
        (SELECT COUNT(*) FROM entries e WHERE e.session = s.id AND e.counted = 1) prompts,
        (SELECT COUNT(DISTINCT path) FROM files f WHERE f.session = s.id) files,
        (SELECT COALESCE(NULLIF(summary, ''), prompt) FROM entries e WHERE e.session = s.id AND e.counted = 1 ORDER BY seq DESC LIMIT 1) last,
        (SELECT 1 FROM docs d WHERE d.session = s.id) doc
      FROM sessions s LEFT JOIN contexts c ON c.session = s.id ${where} ORDER BY s.updated_at DESC`).all(...values) as Row[]
  }

  /** Two folders can share a name. Then enough of the path is shown to tell them apart. Asks for every folder with something in it. */
  private nameFor(names: { projects: Map<string, string> }): (project: string) => string {
    const folders = this.sql("SELECT DISTINCT project FROM sessions s WHERE (error IS NOT NULL AND error <> '') OR EXISTS (SELECT 1 FROM entries e WHERE e.session = s.id AND e.counted = 1)").all() as Row[]
    const plain = (id: string) => names.projects.get(id) ?? projectName(id)
    const times = new Map<string, number>()
    for (const { project } of folders) times.set(plain(project), (times.get(plain(project)) ?? 0) + 1)
    return (id) => (names.projects.has(id) || (times.get(plain(id)) ?? 0) < 2 ? plain(id) : id.split(/[\\/]/).slice(-2).join('/'))
  }

  /** Every project with its sessions, or only the one asked for. */
  projects(live: ReadonlySet<string> = new Set(), syncing: ReadonlySet<string> = new Set(), only?: string): ProjectSummary[] {
    const rows = only === undefined ? this.sessionRows() : this.sessionRows('WHERE s.project = ?', only)
    const windows = this.windows()
    const names = this.customNames()
    const projects = new Map<string, ProjectSummary>()
    for (const row of rows) {
      const session = this.sessionRow(row, live, syncing, windows, names)
      // Nothing was ever asked here: an empty window or an aborted start.
      if (!session.promptCount && !session.syncError) continue
      const project = projects.get(session.projectId) ?? { id: session.projectId, name: session.projectName, path: session.projectId, updatedAt: 0, sessions: [] }
      project.sessions.push(session)
      project.updatedAt = Math.max(project.updatedAt, session.updatedAt)
      projects.set(session.projectId, project)
    }
    const list = [...projects.values()]
    const name = this.nameFor(names)
    for (const project of list) {
      project.name = name(project.id)
      for (const session of project.sessions) session.projectName = project.name
    }
    // What was put in place by hand stays there. Anything newer goes above it, latest first.
    const places = this.places()
    for (const project of list) {
      const own = places.get(project.id)
      if (own) project.sessions.sort((a, b) => (own.get(a.id) ?? -1) - (own.get(b.id) ?? -1))
    }
    const own = places.get(PROJECTS)
    return list.sort((a, b) => (own?.get(a.id) ?? -1) - (own?.get(b.id) ?? -1) || b.updatedAt - a.updatedAt)
  }

  private places(): Map<string, Map<string, number>> {
    const lists = new Map<string, Map<string, number>>()
    for (const r of this.sql('SELECT list, id, place FROM places').all() as Row[]) lists.set(r.list, (lists.get(r.list) ?? new Map()).set(r.id, r.place))
    return lists
  }

  /** Keeps a custom Buildlog name for a project or session so syncing never overwrites it. */
  rename(kind: 'project' | 'session', id: string, name: string): void {
    const trimmed = name.trim()
    if (trimmed) this.sql('INSERT OR REPLACE INTO names (kind, id, name) VALUES (?,?,?)').run(kind, id, trimmed)
    else this.sql('DELETE FROM names WHERE kind = ? AND id = ?').run(kind, id)
  }

  /** Keeps a list in the given order. An empty one goes back to latest first. */
  arrange(list: string, ids: string[]): void {
    this.transaction(() => {
      this.sql('DELETE FROM places WHERE list = ?').run(list)
      for (const [place, id] of [...new Set(ids)].entries()) this.sql('INSERT INTO places (list, id, place) VALUES (?,?,?)').run(list, id, place)
    })
  }

  /* ------------------------------------------------------------ deleting */

  isDeleted(session: string): boolean {
    return !!this.sql('SELECT 1 FROM deleted WHERE session = ?').get(session)
  }

  deletedSessions(): Set<string> {
    return new Set((this.sql('SELECT session FROM deleted').all() as Row[]).map((r) => r.session))
  }

  /** Removes everything Buildlog holds about these sessions, and remembers to leave them out when syncing. Claude Code's own files are never touched. */
  private removeSessions(ids: string[]): void {
    for (const id of ids) {
      this.forgetSession(id)
      this.sql('DELETE FROM docs WHERE session = ?').run(id)
      this.clearQuestions(id)
      this.sql('DELETE FROM places WHERE id = ?').run(id)
      this.sql("DELETE FROM names WHERE kind = 'session' AND id = ?").run(id)
      this.sql('DELETE FROM sessions WHERE id = ?').run(id)
      this.sql('INSERT OR REPLACE INTO deleted (session, at) VALUES (?,?)').run(id, Date.now())
    }
  }

  deleteSession(id: string): void {
    this.transaction(() => this.removeSessions([id]))
  }

  /** A project is the sessions of one folder, so a later session there brings it back with only that one in it. */
  deleteProject(project: string): void {
    const ids = this.projects().find((p) => p.id === project)?.sessions.map((s) => s.id) ?? []
    this.transaction(() => {
      this.removeSessions(ids)
      for (const table of ['story_docs', 'story_revisions']) this.db.prepare(`DELETE FROM ${table} WHERE story IN (SELECT id FROM stories WHERE project = ?)`).run(project)
      this.sql('DELETE FROM stories WHERE project = ?').run(project)
      this.sql('DELETE FROM plans WHERE project = ?').run(project)
      this.sql('DELETE FROM project_prs WHERE project = ?').run(project)
      this.sql('DELETE FROM places WHERE list = ? OR (list = ? AND id = ?)').run(project, PROJECTS, project)
      this.sql("DELETE FROM names WHERE kind = 'project' AND id = ?").run(project)
    })
  }

  /** The next sync reads them again, as far as Claude Code still has them. */
  restoreDeleted(): void {
    this.sql('DELETE FROM deleted').run()
  }

  session(id: string, live: ReadonlySet<string> = new Set()): SessionSummary | null {
    const [row] = this.sessionRows('WHERE s.id = ?', id)
    if (!row) return null
    const names = this.customNames()
    const session = this.sessionRow(row, live, new Set(), this.windows(), names)
    if (!session.promptCount && !session.syncError) return null
    return { ...session, projectName: this.nameFor(names)(session.projectId) }
  }

  entries(session: string, live = false): EntrySummary[] {
    const files = new Map<string, Row[]>()
    for (const f of this.sql('SELECT entry, display, path, kind, evidence, adds, dels FROM files WHERE session = ? ORDER BY ts').all(session) as Row[]) {
      const known = files.get(f.entry)
      if (known) known.push(f)
      else files.set(f.entry, [f])
    }
    const work = new Map((this.sql("SELECT entry, SUM(routine = 0) commands, SUM(outcome = 'error') errors, SUM(outcome = 'error' AND resolved_by IS NULL AND routine = 0) unresolved FROM activities WHERE session = ? GROUP BY entry").all(session) as Row[]).map((r) => [r.entry, r]))
    const rows = this.sql('SELECT id, seq, kind, ts, end_ts, prompt, images, queued, rewound, interrupted, failed, finished, counted, summary, summary_source, types, report FROM entries WHERE session = ? ORDER BY seq').all(session) as Row[]
    const tokens = new Map((this.sql('SELECT entry, SUM(read) read, SUM(written) written, SUM(reused) reused FROM tokens WHERE session = ? GROUP BY entry').all(session) as Row[]).map((r) => [r.entry, { read: r.read, written: r.written, reused: r.reused } as TokenUse]))
    const own = this.sql('SELECT project, started_at FROM sessions WHERE id = ?').get(session) as Row | undefined
    const earlier = own && this.sql('SELECT 1 FROM sessions WHERE project = ? AND started_at < ? LIMIT 1').get(own.project, own.started_at)
    const began = own && !earlier ? basename(own.project) : null
    return rows.map((r, index): EntrySummary => {
      const changes = mergeFiles(files.get(r.id) ?? [])
      const last = index === rows.length - 1
      const open = !r.finished && r.counted
      const entry = {
        sessionId: session, id: r.id, seq: r.seq, kind: r.kind, counted: !!r.counted, ts: r.ts, endTs: r.end_ts, prompt: String(r.prompt).slice(0, PROMPT_PREVIEW), promptTruncated: r.prompt.length > PROMPT_PREVIEW,
        imageCount: r.images, status: r.failed ? 'failed' : r.interrupted ? 'interrupted' : open && last ? (live ? 'working' : 'interrupted') : 'done', rewound: !!r.rewound, queued: !!r.queued,
        summary: r.summary ?? '', summarySource: r.summary_source, types: parseList(r.types), files: changes.slice(0, 6).map((f) => ({ displayPath: f.display, kind: f.kind, evidence: f.evidence })), fileCount: changes.length,
        additions: changes.reduce((n, f) => n + (f.adds ?? 0), 0), deletions: changes.reduce((n, f) => n + (f.dels ?? 0), 0),
        commandCount: work.get(r.id)?.commands ?? 0, errorCount: work.get(r.id)?.errors ?? 0, unresolvedErrorCount: work.get(r.id)?.unresolved ?? 0, tokens: tokens.get(r.id) ?? null,
      } satisfies Omit<EntrySummary, 'label'>
      return { ...entry, label: labelOf(entry, r.report ?? '', began) }
    })
  }

  entry(session: string, id: string): EntryDetail | null {
    const r = this.sql('SELECT id, prompt, report, points, decisions FROM entries WHERE session = ? AND id = ?').get(session, id) as Row | undefined
    if (!r) return null
    const files = (this.sql('SELECT * FROM files WHERE session = ? AND entry = ? ORDER BY ts').all(session, id) as Row[]).map((f): FileChange => ({
      id: f.id, path: f.path, displayPath: f.display, kind: f.kind, evidence: f.evidence, via: f.via, additions: f.adds, deletions: f.dels, patch: f.patch, patchTruncated: !!f.truncated, note: f.note, noteSource: f.note_source, ts: f.ts, agentId: f.agent || null,
    }))
    const activities = (this.sql('SELECT * FROM activities WHERE session = ? AND entry = ? ORDER BY ts').all(session, id) as Row[]).map((a): Activity => ({
      id: a.id, tool: a.tool, kind: a.kind, title: a.title, description: a.description, outcome: a.outcome, result: a.result, output: a.output, routine: !!a.routine, resolvedBy: a.resolved_by, ts: a.ts, durationMs: a.duration, agentId: a.agent || null,
    }))
    return { id: r.id, prompt: r.prompt ?? '', report: r.report ?? '', points: parseList(r.points), decisions: parseList(r.decisions), files, activities }
  }

  /**
   * Every request's tokens, each once. A copy of a session starts with everything its original did,
   * under the same ids. Those belong to the original, whose session is the older one.
   */
  usage(): UsageRow[] {
    const rows = this.sql(`SELECT e.session, e.id, e.ts, SUM(t.read) read, SUM(t.written) written, SUM(t.reused) reused, SUM(t.cost_usd) cost, SUM(t.priced_tokens) priced,
        GROUP_CONCAT(NULLIF(t.model, ''), char(10)) models, MAX(c.model) context_model, MAX(s.state) session_state
      FROM tokens t JOIN entries e ON e.session = t.session AND e.id = t.entry JOIN sessions s ON s.id = e.session LEFT JOIN contexts c ON c.session = s.id
      GROUP BY e.session, e.id ORDER BY s.started_at, s.fork_of IS NOT NULL, e.seq`).all() as Row[]
    const seen = new Map<string, UsageRow>()
    const decodeModels = (raw: unknown, contextModel: unknown, state: unknown): string[] => {
      const list: string[] = []
      const add = (m: unknown) => {
        if (typeof m !== 'string') return
        const s = m.trim()
        if (s && s !== '<synthetic>' && s !== 'default' && !list.includes(s)) list.push(s)
      }
      if (typeof raw === 'string' && raw) {
        for (const line of raw.split('\n')) {
          if (line.startsWith('[')) { try { for (const m of JSON.parse(line)) add(m) } catch {} }
          else add(line)
        }
      }
      if (!list.length) add(contextModel)
      if (!list.length && typeof state === 'string' && state.startsWith('{')) {
        try { add(JSON.parse(state).model) } catch {}
      }
      return list
    }
    for (const r of rows) {
      const tokens: TokenUse = { read: r.read, written: r.written, reused: r.reused }
      if (r.priced) {
        tokens.costUsd = r.cost
        tokens.pricedTokens = r.priced
      }
      const models = decodeModels(r.models, r.context_model, r.session_state)
      const first = seen.get(r.id)
      if (!first) seen.set(r.id, { sessionId: r.session, ts: r.ts, tokens, ...(models.length && { models }) })
      // Copied while Claude was still replying: the copy may hold more of it.
      else if (usedTokens(tokens) > usedTokens(first.tokens)) {
        first.tokens = tokens
        if (models.length) first.models = models
      }
    }
    return [...seen.values()]
  }

  /** Claude's closing message for every request. */
  reports(session: string): Map<string, string> {
    return new Map((this.sql('SELECT id, report FROM entries WHERE session = ? AND report IS NOT NULL').all(session) as Row[]).map((r) => [r.id, r.report]))
  }

  narrative(session: string, id: string): string {
    return (this.sql('SELECT narrative FROM entries WHERE session = ? AND id = ?').get(session, id) as Row | undefined)?.narrative ?? ''
  }

  /**
   * Every matching request, with the place it matched best. Every word has to be there, at least as the start of a word.
   * A request copied into a fork is kept only in the session it came from.
   */
  private findRequests(query: string, session?: string, project?: string): (SearchHit & { score: number })[] {
    const match = toMatch(query)
    if (!match) return []
    const snippets = SEARCH_FIELDS.map((f, i) => `snippet(search, ${i + 2}, char(1), char(2), '…', ${SNIPPET_WORDS[f]}) ${f}`).join(', ')
    const rows = this.sql(`SELECT search.session, search.entry, bm25(search, ${SEARCH_WEIGHTS}) score, ${snippets}, e.seq, e.ts
      FROM search JOIN entries e ON e.session = search.session AND e.id = search.entry JOIN sessions s ON s.id = search.session
      WHERE search MATCH ? AND (? IS NULL OR search.session = ?) AND (? IS NULL OR s.project = ?) AND s.id NOT IN (SELECT session FROM deleted)
      ORDER BY s.fork_of IS NOT NULL, s.started_at, e.seq LIMIT 5000`).all(match, session ?? null, session ?? null, project ?? null, project ?? null) as Row[]
    const seen = new Set<string>()
    const hits: (SearchHit & { score: number })[] = []
    for (const r of rows) {
      if (!session && project === undefined && seen.has(r.entry)) continue
      seen.add(r.entry)
      const field = SEARCH_FIELDS.find((f) => String(r[f] ?? '').includes('\u0001')) ?? 'request'
      hits.push({ sessionId: r.session, entryId: r.entry, seq: r.seq, ts: r.ts, snippet: String(r[field]).replace(/\s+/g, ' ').trim(), field, score: r.score })
    }
    return hits
  }

  /** Sessions with matching requests, each with its best few. The order is left to the caller, which also knows the names. */
  search(query: string, perSession = 3): SessionMatch[] {
    const groups = new Map<string, (SearchHit & { score: number })[]>()
    for (const hit of this.findRequests(query)) {
      const list = groups.get(hit.sessionId)
      if (list) list.push(hit)
      else groups.set(hit.sessionId, [hit])
    }
    return [...groups].map(([sessionId, list]) => {
      list.sort((a, b) => FIELD_RANK[a.field] - FIELD_RANK[b.field] || a.score - b.score || b.ts - a.ts)
      return { sessionId, best: list[0]!.field, total: list.length, hits: list.slice(0, perSession).map(({ score: _, ...hit }) => hit) }
    })
  }

  // The project timeline picks the visible copy of a forked request.
  searchProject(project: string, query: string): SearchHit[] {
    return this.findRequests(query, undefined, project).map(({ score: _, ...hit }) => hit)
  }

  /** Every matching request in one session, newest first. */
  searchSession(session: string, query: string): SearchHit[] {
    return this.findRequests(query, session).sort((a, b) => b.seq - a.seq).map(({ score: _, ...hit }) => hit)
  }

  /* -------------------------------------------------- documents, settings */

  doc(session: string): SessionDoc | null {
    const r = this.sql('SELECT * FROM docs WHERE session = ?').get(session) as Row | undefined
    return r ? { sessionId: r.session, markdown: r.markdown, createdAt: r.created_at, model: r.model, entryCount: r.entries } : null
  }

  saveDoc(doc: SessionDoc): void {
    if (this.isDeleted(doc.sessionId)) return
    this.sql('INSERT OR REPLACE INTO docs (session, markdown, created_at, model, entries) VALUES (?,?,?,?,?)').run(doc.sessionId, doc.markdown, doc.createdAt, doc.model, doc.entryCount)
  }

  questions(session: string): Question[] {
    return (this.sql('SELECT * FROM questions WHERE session = ? ORDER BY created_at').all(session) as Row[]).map((r) => ({ id: r.id, sessionId: r.session, question: r.question, answer: r.answer, createdAt: r.created_at }))
  }

  saveQuestion(q: Question): void {
    if (this.isDeleted(q.sessionId)) return
    this.sql('INSERT OR REPLACE INTO questions (id, session, question, answer, created_at) VALUES (?,?,?,?,?)').run(q.id, q.sessionId, q.question, q.answer, q.createdAt)
  }

  clearQuestions(session: string): void {
    this.sql('DELETE FROM questions WHERE session = ?').run(session)
  }

  /* ---------------------------------------------------------------- plans */

  plan(project: string): PlanDoc | null {
    const r = this.sql('SELECT data FROM plans WHERE project = ?').get(project) as Row | undefined
    return r ? JSON.parse(r.data) : null
  }

  savePlan(project: string, doc: PlanDoc, expected?: PlanDoc | null): number {
    if (expected !== undefined && JSON.stringify(this.plan(project)) !== JSON.stringify(expected)) {
      throw new Error('This plan changed. Check the latest tasks and try again.')
    }
    const updatedAt = Date.now()
    this.sql('INSERT OR REPLACE INTO plans (project, data, updated_at) VALUES (?,?,?)').run(project, JSON.stringify(doc), updatedAt)
    return updatedAt
  }

  plans(): ProjectPlan[] {
    const rows = this.sql('SELECT project, data, updated_at FROM plans ORDER BY updated_at DESC').all() as Row[]
    const names = this.customNames()
    const nameFor = this.nameFor(names)
    const order = this.places().get(PROJECTS)
    return rows.map((r): ProjectPlan => {
      const mapped = !String(r.project).startsWith('draft:')
      return {
        projectId: r.project,
        projectName: mapped ? nameFor(r.project) : (names.projects.get(r.project) ?? 'Untitled project'),
        projectPath: mapped ? r.project : null,
        mapped,
        doc: JSON.parse(r.data) as PlanDoc,
        updatedAt: r.updated_at,
      }
    }).sort((a, b) => (order?.get(a.projectId) ?? -1) - (order?.get(b.projectId) ?? -1) || b.updatedAt - a.updatedAt)
  }

  createDraftPlan(id: string, name: string, doc: PlanDoc = EMPTY_PLAN): ProjectPlan {
    const updatedAt = Date.now()
    const clean = name.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled project'
    this.transaction(() => {
      this.sql('INSERT OR REPLACE INTO names (kind, id, name) VALUES (?, ?, ?)').run('project', id, clean)
      this.sql('INSERT OR REPLACE INTO plans (project, data, updated_at) VALUES (?, ?, ?)').run(id, JSON.stringify(doc), updatedAt)
    })
    return { projectId: id, projectName: clean, projectPath: null, mapped: false, doc, updatedAt }
  }

  private removeDraft(id: string): void {
    this.sql('DELETE FROM plans WHERE project = ?').run(id)
    this.sql("DELETE FROM names WHERE kind = 'project' AND id = ?").run(id)
    this.sql('DELETE FROM places WHERE list = ? AND id = ?').run(PROJECTS, id)
  }

  deleteDraftPlan(id: string): void {
    this.transaction(() => this.removeDraft(id))
  }

  mapPlanProject(draftId: string, folderPath: string): ProjectPlan {
    if (!draftId.startsWith('draft:')) throw new Error('Only draft plans can be mapped to a folder.')
    if (draftId === folderPath) throw new Error('Choose a different target folder.')
    return this.transaction(() => {
      const draft = this.plan(draftId)
      if (!draft) throw new Error('That draft plan was not found.')
      const existing = this.plan(folderPath)
      const merged = mergePlanDocs(existing, draft)
      const updatedAt = this.savePlan(folderPath, merged)
      const draftName = (this.sql("SELECT name FROM names WHERE kind = 'project' AND id = ?").get(draftId) as Row | undefined)?.name as string | undefined
      const existingName = (this.sql("SELECT name FROM names WHERE kind = 'project' AND id = ?").get(folderPath) as Row | undefined)?.name as string | undefined
      if (!existingName && draftName && draftName !== projectName(folderPath)) {
        this.sql('INSERT OR REPLACE INTO names (kind, id, name) VALUES (?, ?, ?)').run('project', folderPath, draftName)
      }
      this.removeDraft(draftId)
      const names = this.customNames()
      return {
        projectId: folderPath,
        projectName: this.nameFor(names)(folderPath),
        projectPath: folderPath,
        mapped: true,
        doc: merged,
        updatedAt,
      }
    })
  }

  /* ------------------------------------------------------ project stories */

  storyRows(project: string): { id: string; createdAt: number; data: StoryData; edited: boolean }[] {
    return (this.sql('SELECT s.*, (SELECT COUNT(*) FROM story_docs d WHERE d.story = s.id AND d.edited_at IS NOT NULL) edits FROM stories s WHERE project = ? ORDER BY created_at DESC').all(project) as Row[]).map((r) => ({ id: r.id, createdAt: r.created_at, data: JSON.parse(r.data), edited: r.edits > 0 }))
  }

  storyRow(id: string): { id: string; project: string; createdAt: number; data: StoryData } | null {
    const r = this.sql('SELECT * FROM stories WHERE id = ?').get(id) as Row | undefined
    return r ? { id: r.id, project: r.project, createdAt: r.created_at, data: JSON.parse(r.data) } : null
  }

  saveStory(id: string, project: string, createdAt: number, data: StoryData, docs: { kind: StoryDocKind; markdown: string }[]): void {
    this.transaction(() => {
      this.sql('INSERT OR REPLACE INTO stories (id, project, created_at, data) VALUES (?,?,?,?)').run(id, project, createdAt, JSON.stringify(data))
      for (const doc of docs) this.sql('INSERT OR REPLACE INTO story_docs (story, kind, markdown, written, edited_at) VALUES (?,?,?,?,NULL)').run(id, doc.kind, doc.markdown, doc.markdown)
    })
  }

  updateStory(id: string, change: (data: StoryData) => StoryData): void {
    const row = this.storyRow(id)
    if (row) this.sql('UPDATE stories SET data = ? WHERE id = ?').run(JSON.stringify(change(row.data)), id)
  }

  storyDocs(id: string): StoryDocRow[] {
    return (this.sql('SELECT d.*, (SELECT COUNT(*) FROM story_revisions r WHERE r.story = d.story AND r.kind = d.kind) revisions FROM story_docs d WHERE story = ?').all(id) as Row[]).map((r) => ({ kind: r.kind, markdown: r.markdown, written: r.written, editedAt: r.edited_at, revisions: r.revisions }))
  }

  /** `written` collects everything Claude wrote, which is how your own edits are told apart. The version before is kept. */
  saveStoryDoc(id: string, kind: StoryDocKind, markdown: string, written: string, editedAt: number | null): void {
    if (!this.storyRow(id)) return
    this.transaction(() => {
      this.sql('INSERT INTO story_revisions (story, kind, markdown, written, edited_at) SELECT story, kind, markdown, written, edited_at FROM story_docs WHERE story = ? AND kind = ?').run(id, kind)
      this.sql('INSERT OR REPLACE INTO story_docs (story, kind, markdown, written, edited_at) VALUES (?,?,?,?,?)').run(id, kind, markdown, written, editedAt)
    })
  }

  undoStoryDoc(id: string, kind: StoryDocKind): boolean {
    return this.transaction(() => {
      const last = this.sql('SELECT * FROM story_revisions WHERE story = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(id, kind) as Row | undefined
      if (!last) return false
      this.sql('INSERT OR REPLACE INTO story_docs (story, kind, markdown, written, edited_at) VALUES (?,?,?,?,?)').run(id, kind, last.markdown, last.written, last.edited_at)
      this.sql('DELETE FROM story_revisions WHERE id = ?').run(last.id)
      return true
    })
  }

  deleteStory(id: string): void {
    this.transaction(() => {
      this.sql('DELETE FROM stories WHERE id = ?').run(id)
      this.sql('DELETE FROM story_docs WHERE story = ?').run(id)
      this.sql('DELETE FROM story_revisions WHERE story = ?').run(id)
    })
  }

  /** What Claude noted about a part of the history. Kept so a stopped or repeated run does not pay for it twice. */
  remembered(key: string): string | null {
    const row = this.sql('SELECT value FROM story_cache WHERE key = ?').get(key) as Row | undefined
    if (row) this.sql('UPDATE story_cache SET used_at = ? WHERE key = ?').run(Date.now(), key)
    return row?.value ?? null
  }

  projectPrs(project: string): { fetchedAt: number | null; prs: PullRequestNews[]; error: string | null } | null {
    const row = this.sql('SELECT fetched_at, data, error FROM project_prs WHERE project = ?').get(project) as Row | undefined
    if (!row) return null
    try {
      const ts = Number(row.fetched_at)
      return { fetchedAt: ts > 0 ? ts : null, prs: JSON.parse(row.data as string) as PullRequestNews[], error: (row.error as string | null) ?? null }
    } catch {
      return null
    }
  }

  saveProjectPrs(project: string, prs: PullRequestNews[], error: string | null): number | null {
    const prev = this.projectPrs(project)
    const fetchedAt = error === null ? Date.now() : (prev?.fetchedAt ?? null)
    this.sql('INSERT OR REPLACE INTO project_prs (project, fetched_at, data, error) VALUES (?, ?, ?, ?)').run(project, fetchedAt ?? 0, JSON.stringify(prs), error)
    return fetchedAt
  }

  /** Sessions touching commit/PR strings in command outputs (used to link git history back to Buildlog requests). */
  sessionCommandHistory(sessionIds: string[]): { session: string; entry: string; ts: number; command: string; output: string }[] {
    if (!sessionIds.length) return []
    const qs = sessionIds.map(() => '?').join(',')
    return this.db
      .prepare(`SELECT session, entry, ts, COALESCE(title, description, '') command, COALESCE(output, result, '') output FROM activities WHERE session IN (${qs}) AND (COALESCE(title, description, '') LIKE '%git %' OR COALESCE(output, result, '') LIKE '%pull/%' OR COALESCE(title, description, '') LIKE '%gh pr%')`)
      .all(...sessionIds) as unknown as { session: string; entry: string; ts: number; command: string; output: string }[]
  }

  remember(key: string, value: string): void {
    this.sql('INSERT OR REPLACE INTO story_cache (key, value, used_at) VALUES (?,?,?)').run(key, value, Date.now())
    this.sql('DELETE FROM story_cache WHERE used_at < ?').run(Date.now() - 180 * 86_400_000)
  }

  /** Sessions filed under other folders that changed files inside this one. */
  sessionsTouching(folder: string): { session: string; files: number }[] {
    const inside = `${folder.replace(/[\\%_]/g, '\\$&')}/%`
    return this.sql("SELECT f.session, COUNT(DISTINCT f.path) files FROM files f JOIN sessions s ON s.id = f.session WHERE s.project <> ? AND f.path LIKE ? ESCAPE '\\' GROUP BY f.session").all(folder, inside) as unknown as { session: string; files: number }[]
  }

  /** Things Claude Code said about the account, kept next to the settings. */
  private note<T>(key: string): T | null {
    const row = this.sql('SELECT value FROM settings WHERE key = ?').get(`claude:${key}`) as Row | undefined
    return row ? JSON.parse(row.value) : null
  }

  private saveNote(key: string, value: unknown): void {
    this.sql('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(`claude:${key}`, JSON.stringify(value))
  }

  limits = (): PlanLimits | null => this.note('limits')
  saveLimits = (limits: PlanLimits): void => this.saveNote('limits', limits)
  /** Claude's are kept where they always were. */
  providerLimits = (): ProviderLimits => {
    const claude = this.limits()
    return { ...this.note<ProviderLimits>('provider-limits'), ...(claude && { claude }) }
  }
  saveProviderLimits = ({ claude, ...others }: ProviderLimits): void => {
    if (claude) this.saveLimits(claude)
    if (Object.keys(others).length) this.saveNote('provider-limits', { ...this.note<ProviderLimits>('provider-limits'), ...others })
  }
  windows = (): Record<string, number> => this.note('windows') ?? {}
  prefs = (): Record<string, string> => this.note('prefs') ?? {}
  savePrefs = (prefs: Record<string, string>): void => this.saveNote('prefs', prefs)
  saveWindow(model: string, size: number): void {
    const known = this.windows()
    if (known[model] !== size) this.saveNote('windows', { ...known, [model]: size })
  }

  settings(): Settings {
    const saved = Object.fromEntries((this.sql("SELECT key, value FROM settings WHERE key NOT LIKE 'claude:%'").all() as Row[]).map((r) => [r.key, JSON.parse(r.value)]))
    return {
      theme: 'system', startPage: 'plans', summary: true, autoSync: true, extraRoots: [], chat: DEFAULT_CHAT, chatModels: DEFAULT_MODELS,
      ...saved,
      ...(saved.theme && { theme: knownTheme(saved.theme) }),
      ...(saved.startPage !== 'plans' && saved.startPage !== 'sessions' && { startPage: 'plans' }),
    }
  }

  saveSettings(patch: Partial<Settings>): Settings {
    for (const [key, value] of Object.entries(patch)) this.sql('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value))
    return this.settings()
  }

  info(): Omit<DataInfo, 'databaseBytes'> {
    const count = (table: string) => (this.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as Row).n as number
    return { databasePath: this.path, sessionCount: count('sessions'), entryCount: count('entries'), deletedCount: count('deleted') }
  }
}

export function projectName(path: string): string {
  return basename(path.replace(/\\/g, '/')) || path || 'Unknown project'
}

const STRENGTH: Record<Evidence, number> = { verified: 3, snapshot: 2, inferred: 1 }

/** Several edits to one file in one request read as a single change. */
export function mergeKinds(kinds: FileChangeKind[]): FileChangeKind {
  if (kinds.at(-1) === 'deleted') return 'deleted'
  return kinds[0] === 'created' ? 'created' : 'modified'
}

function mergeFiles(rows: Row[]): Row[] {
  const merged = new Map<string, Row>()
  const kinds = new Map<string, FileChangeKind[]>()
  for (const row of rows) {
    kinds.set(row.path, [...(kinds.get(row.path) ?? []), row.kind])
    const known = merged.get(row.path)
    if (!known) merged.set(row.path, { ...row })
    else {
      known.adds = (known.adds ?? 0) + (row.adds ?? 0)
      known.dels = (known.dels ?? 0) + (row.dels ?? 0)
      known.kind = mergeKinds(kinds.get(row.path)!)
      if (STRENGTH[row.evidence as Evidence] > STRENGTH[known.evidence as Evidence]) known.evidence = row.evidence
    }
  }
  return [...merged.values()]
}

/** Every word has to be there, at least as the start of a word. Quotes are escaped, so nothing typed can break the query. */
export function toMatch(query: string): string {
  return searchTerms(query).map((term) => `"${term}"*`).join(' ')
}
