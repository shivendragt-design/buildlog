import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { baseTheme, isPanelTheme, STORY_DOCS, THEMES, type AiEvent, type ProjectSummary, type SessionSummary, type Settings, type StoryDocKind, type StoryExport, type StoryOptions, type SyncStatus, type Theme } from '@shared/types'
import type { PlanDoc } from '@shared/plan'
import { AiJobs } from './ai/jobs'
import { claudeConnection, cleanEnv } from './ai/claude-cli'
import { AntigravityAgent } from './chat/antigravity'
import { CodexAgent } from './chat/codex'
import { connectProvider, providerModels, providerStatus, validEffort, validModel } from './chat/providers'
import { CHAT_FLAGS, ClaudeAgent } from './chat/claude'
import { ChatManager, type ChatPlace } from './chat/manager'
import { withChats } from './chat/pending'
import { sessionCwd } from './chat/where'
import { CHAT_MODES, IMAGE_COUNT, IMAGE_LIMIT, IMAGE_TYPES, type ChatAnswer, type ChatImage, type ChatOptions } from '@shared/chat'
import { LimitReader } from './limits'
import { AGENTS } from '@shared/chat'
import { mergeLimits, type ProviderLimits } from '@shared/usage'
import { t3Summary } from './t3-usage'
import { projectTimeline } from './project-timeline'
import { projectNews, syncProjectNews } from './project-news'
import { PROJECTS, Store } from './db'
import { exportName, toJson, toMarkdown } from './export'
import { storyFileName, storyJson, storyMarkdown } from './story/export'
import { StoryJobs } from './story/pipeline'
import { findLiveSessions, findOpenSessions, findRoots } from './sync/discover'
import type { WorkerRequest } from './sync/worker'
import { chooseFile, chooseFolder, dataDir, handle, onQuit, onRefreshLimits, openWindow, reveal, send, setLook, showLimits, startSync, type Look } from './shell'

let store: Store
let post: (message: WorkerRequest) => void = () => {}
let ai: AiJobs
let stories: StoryJobs
const antigravity = new AntigravityAgent()
let chats: ChatManager
let limits: LimitReader
/** Folders you picked for a new session. Claude is only started in these and in known projects. */
const chosen = new Set<string>()
let status: SyncStatus = { phase: 'starting', mode: 'polling', pollSeconds: 3, roots: [], lastScanAt: null, progress: null, errors: [] }
const waiting = new Map<number, () => void>()
const syncing = new Set<string>()
let requestId = 0

const scan = (force: string[] = []) => new Promise<void>((done) => {
  const request = ++requestId
  waiting.set(request, done)
  post({ type: 'scan', force, id: request })
})

function startWorker(): void {
  const settings = store.settings()
  const tell = startSync((message) => {
    if (message.type === 'status') send('sync-status', (status = message.status))
    else if (message.type === 'changed') send('changed', message.sessionIds)
    else if (message.type === 'scanned') {
      waiting.get(message.id)?.()
      waiting.delete(message.id)
    } else if (message.type === 'failed') {
      post = () => {}
      status = { ...status, phase: 'idle', progress: null, errors: [`Syncing stopped: ${message.message}`] }
      send('sync-status', status)
      for (const done of waiting.values()) done()
      waiting.clear()
      setTimeout(startWorker, 5_000)
    }
  })
  post = tell
  post({ type: 'start', database: store.path, options: { extraRoots: settings.extraRoots, autoSync: settings.autoSync, shellConfigDir } })
}

let live: { at: number; ids: Set<string> } = { at: 0, ids: new Set() }
function liveSessions(): Set<string> {
  if (Date.now() - live.at > 1_500) live = { at: Date.now(), ids: findLiveSessions(status.roots.length ? status.roots : findRoots()) }
  return live.ids
}

const roots = () => (status.roots.length ? status.roots : findRoots())
/** Every project, with sessions just started in the chat that Claude Code has not saved yet. */
const allProjects = (busy: ReadonlySet<string> = new Set()) => withChats(store.projects(liveSessions(), busy), chats.starting())

function session(id: unknown): SessionSummary {
  // A session started in the chat may not be saved yet, so then the whole list is needed.
  const found = typeof id !== 'string' ? null : chats.starting().length ? allProjects().flatMap((p) => p.sessions).find((s) => s.id === id) : store.session(id, liveSessions())
  if (!found) throw new Error('That session is not in Buildlog any more.')
  return found
}

function visibleProject(p: ProjectSummary, enabled = store.settings().enabledProviders): ProjectSummary {
  return enabled ? { ...p, sessions: p.sessions.filter(s => enabled.includes(s.agent)) } : p
}

function project(id: unknown): ProjectSummary {
  const found = chats.starting().length ? allProjects().find((p) => p.id === id) : store.projects(liveSessions(), undefined, String(id))[0]
  if (!found) throw new Error('That project is not in Buildlog any more.')
  return visibleProject(found)
}
/** For stories, which also look at what other projects did here. */
function withAll(id: unknown): [ProjectSummary, ProjectSummary[]] {
  const enabled = store.settings().enabledProviders ?? []
  const all = allProjects().map(p => visibleProject(p, enabled))
  const found = all.find((p) => p.id === id)
  if (!found) throw new Error('That project is not in Buildlog any more.')
  return [found, all]
}
const projectOf = (storyId: unknown) => withAll(store.storyRow(String(storyId))?.project)

const docKind = (kind: unknown): StoryDocKind => {
  if (!STORY_DOCS.includes(kind as StoryDocKind)) throw new Error('Unknown document')
  return kind as StoryDocKind
}
const storyOptions = (options: StoryOptions): StoryOptions => ({
  sessionIds: Array.isArray(options?.sessionIds) ? options.sessionIds.filter((s) => typeof s === 'string') : [],
  context: String(options?.context ?? '').slice(0, 20_000), includeInterview: options?.includeInterview === true, readAgain: options?.readAgain === true,
})

const PLAN_LIMIT = 8_000_000
function savePlan(id: unknown, doc: PlanDoc, expected?: PlanDoc | null): void {
  if (typeof id !== 'string' || !id || doc?.type !== 'doc' || !Array.isArray(doc.content)) throw new Error('That is not a plan.')
  if (JSON.stringify(doc).length > PLAN_LIMIT) throw new Error('This plan is too long to save. Remove some of it.')
  const updatedAt = store.savePlan(id, doc, expected)
  send('plan-changed', { projectId: id, doc, updatedAt })
}

/** Asks where to save, then writes. Tests point BUILDLOG_EXPORT_DIR at a folder instead. */
async function saveAs(title: string, name: string, content: () => string): Promise<string | null> {
  const path = process.env.BUILDLOG_EXPORT_DIR ? join(process.env.BUILDLOG_EXPORT_DIR, name) : await chooseFile({ title, name, type: name.endsWith('.json') ? 'json' : 'md' })
  if (!path) return null
  writeFileSync(path, content(), 'utf8')
  return path
}

function registerIpc(): void {
  handle('projects', () => allProjects(syncing))
  handle('arrange', (id, ids) => {
    if (!Array.isArray(ids) || !ids.every((one) => typeof one === 'string')) throw new Error('That is not an order.')
    store.arrange(id === null ? PROJECTS : project(id).id, ids)
  })
  handle('rename-session', (id, name) => {
    const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    if (!clean) throw new Error('Type a name first.')
    store.rename('session', session(id).id, clean)
    send('changed', [])
  })
  handle('rename-project', (id, name) => {
    const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    if (!clean) throw new Error('Type a name first.')
    store.rename('project', project(id).id, clean)
    send('changed', [])
  })
  handle('delete-session', (id) => {
    store.deleteSession(session(id).id)
    send('changed', [])
  })
  handle('delete-project', (id) => {
    const target = project(id).id
    store.deleteProject(target)
    send('changed', [])
    send('plan-changed', { projectId: target, removed: true })
  })
  handle('restore-deleted', async () => {
    store.restoreDeleted()
    await scan()
  })
  handle('entries', (id) => {
    const s = session(id)
    // Not saved yet. A copy already holds everything its original did.
    if (!s.sourcePath) return s.forkedFrom ? store.entries(s.forkedFrom).map((e) => ({ ...e, sessionId: s.id })) : []
    return store.entries(s.id, s.syncState === 'live')
  })
  handle('entry', (id, entry) => {
    const from = chats.forkOf(String(id))
    return store.entry(String(id), String(entry)) ?? (from ? store.entry(from, String(entry)) : null)
  })
  handle('t3-usage', () => t3Summary(join(homedir(), '.t3', 'userdata')))
  handle('usage', () => store.usage())
  handle('plan-limits', () => store.limits())
  handle('provider-limits', () => {
    limits.refresh(false, store.settings().enabledProviders ?? [])
    return store.providerLimits()
  })
  handle('search', (query) => store.search(String(query)))
  handle('search-session', (id, query) => store.searchSession(String(id), String(query)))
  handle('sync-status', () => status)
  handle('sync-now', async (id?: string) => {
    const ids = typeof id === 'string' ? [id] : []
    for (const one of ids) syncing.add(one)
    send('changed', ids)
    await scan(ids)
    for (const one of ids) syncing.delete(one)
    live.at = 0
    send('changed', ids)
  })
  handle('settings', () => store.settings())
  handle('save-prefs', (prefs: Record<string, string>) => {
    store.savePrefs(Object.fromEntries(Object.entries(prefs ?? {}).filter(([key, value]) => key.length < 100 && typeof value === 'string' && value.length < 1_000).slice(0, 100)))
    setLook(look(store.settings().theme))
  })
  handle('update-settings', (patch: Partial<Settings>) => {
    const clean: Partial<Settings> = {}
    if (Array.isArray(patch.enabledProviders)) clean.enabledProviders = AGENTS.filter(id => patch.enabledProviders!.includes(id))
    if (patch.theme && THEMES.includes(patch.theme)) clean.theme = patch.theme
    if (patch.startPage === 'plans' || patch.startPage === 'sessions') clean.startPage = patch.startPage
    if (typeof patch.summary === 'boolean') clean.summary = patch.summary
    if (typeof patch.autoSync === 'boolean') clean.autoSync = patch.autoSync
    if (Array.isArray(patch.extraRoots)) clean.extraRoots = patch.extraRoots.filter((r) => typeof r === 'string')
    const next = store.saveSettings(clean)
    if (clean.enabledProviders) {
      updateMenuLimits()
      limits.refresh(true, clean.enabledProviders)
    }
    if (clean.theme) setLook(look(clean.theme))
    if (clean.autoSync !== undefined || clean.extraRoots) post({ type: 'configure', options: { autoSync: next.autoSync, extraRoots: next.extraRoots } })
    return next
  })
  handle('add-root', async () => {
    const folder = await chooseFolder({ title: 'Choose a Claude Code data folder', message: 'Choose the folder that contains “projects”.', hidden: true })
    if (!folder) return null
    const next = store.saveSettings({ extraRoots: [...new Set([...store.settings().extraRoots, folder])] })
    post({ type: 'configure', options: { extraRoots: next.extraRoots } })
    return next
  })
  handle('data-info', () => ({ ...store.info(), databaseBytes: statSync(store.path).size }))
  handle('reveal-data', () => reveal(store.path))
  handle('reveal-transcript', (id) => reveal(session(id).sourcePath))
  handle('claude-status', async (refresh?: boolean) => (await claudeConnection(refresh === true)).status)
  handle('doc', (id) => store.doc(String(id)))
  handle('estimate', (id) => ai.estimate(session(id)))
  handle('generate-doc', (id, jobId) => void ai.document(session(id), String(jobId)))
  handle('questions', (id) => store.questions(String(id)))
  handle('ask', (id, question, jobId) => {
    const text = String(question).trim()
    if (!text) throw new Error('Type a question first.')
    void ai.ask(session(id), text.slice(0, 8_000), String(jobId))
  })
  handle('clear-questions', (id) => store.clearQuestions(String(id)))
  handle('cancel-ai', (jobId) => ai.cancel(String(jobId)))
  handle('export', (id, format) => {
    const s = session(id)
    const json = format === 'json'
    return saveAs('Export session', exportName(s, json ? 'json' : 'md'), () => (json ? toJson(store, s) : toMarkdown(store, s)))
  })

  handle('chats', () => chats.list())
  handle('provider-status', (agent) => providerStatus(agent))
  handle('connect-provider', async (agent) => {
    const status = await connectProvider(agent)
    if (status.state === 'ready') limits.refresh(true, store.settings().enabledProviders ?? [])
    return status
  })
  handle('provider-models', async (agent) => {
    const models = await providerModels(agent)
    const current = store.settings().providerModelsCache ?? {}
    store.saveSettings({ providerModelsCache: { ...current, [agent]: models } })
    return models
  })
  handle('start-chat', async (path, prompt, images, options, agent = 'claude') => {
    if (agent !== 'claude' && agent !== 'chatgpt' && agent !== 'antigravity') throw new Error('Unknown provider')
    const folder = typeof path === 'string' ? resolve(path) : ''
    const known = allProjects().some((p) => p.path === folder) || chosen.has(folder) || store.plan(folder) !== null
    if (!known) throw new Error('Choose the folder first.')
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`The folder ${folder} is not there any more.`)
    const text = chatText(prompt)
    const attachments = chatImages(images)
    const clean = chatOptions(options)
    if (agent !== 'claude') {
      const prev = store.settings().providerOptions ?? {}
      store.saveSettings({ providerOptions: { ...prev, [agent]: clean } })
    }
    const native = agent === 'antigravity' ? await antigravity.prepare(folder) : undefined
    const id = chats.create({ cwd: folder, projectId: folder }, text, attachments, clean, agent, native)
    send('changed', [id])
    return id
  })
  handle('send-chat', async (id, prompt, images, options) => {
    const s = session(id)
    const place = chats.has(s.id) ? undefined : placeFor(s)
    if (elsewhere(s.id) === 'busy') throw new Error('Another app is working in this session. Wait until it is done there.')
    await chats.send(s.id, chatText(prompt), chatImages(images), chatOptions(options), place, s.agent)
  })
  handle('answer-chat', (id, block, answer: ChatAnswer) => chats.answer(String(id), String(block), chatAnswer(answer)))
  handle('stop-chat', (id) => chats.stop(String(id)))
  handle('chat-options', (id, options) => {
    const clean = chatOptions(options)
    if (typeof id !== 'string') store.saveSettings({ chat: clean })
    else {
      const agent = session(id).agent
      if (agent === 'claude') store.saveSettings({ chat: clean })
      else {
        const prev = store.settings().providerOptions ?? {}
        store.saveSettings({ providerOptions: { ...prev, [agent]: clean } })
      }
      chats.setOptions(id, clean)
    }
  })
  handle('chat-elsewhere', (id) => elsewhere(String(id)))
  handle('choose-folder', async () => {
    const folder = await chooseFolder({ title: 'Choose a project folder', message: 'Claude will work in this folder and can change the files in it.', create: true })
    if (!folder) return null
    chosen.add(resolve(folder))
    return resolve(folder)
  })

  handle('project-timeline', (id) => projectTimeline(store, project(id)))
  handle('search-project', (id, query) => store.searchProject(String(id), String(query)))
  handle('whats-new', (id, limit?: number) => projectNews(store, project(id), undefined, typeof limit === 'number' ? limit : undefined))
  handle('sync-whats-new', (id, limit?: number) => syncProjectNews(store, project(id), undefined, typeof limit === 'number' ? limit : undefined))
  handle('plan', (id) => store.plan(String(id)))
  handle('plans', () => store.plans())
  handle('save-plan', savePlan)
  handle('create-draft-plan', (name) => {
    const created = store.createDraftPlan('draft:' + randomUUID(), String(name ?? ''))
    send('plan-changed', { projectId: created.projectId, doc: created.doc, updatedAt: created.updatedAt })
    return created
  })
  handle('rename-plan-project', (id, name) => {
    const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    if (!clean) throw new Error('Type a name first.')
    const target = String(id)
    store.rename('project', target, clean)
    const doc = store.plan(target)
    if (doc) send('plan-changed', { projectId: target, doc, updatedAt: Date.now() })
    send('changed', [])
  })
  handle('delete-draft-plan', (id) => {
    const target = String(id)
    if (!target.startsWith('draft:')) throw new Error('Only unmapped draft plans can be deleted here.')
    store.deleteDraftPlan(target)
    send('plan-changed', { projectId: target, removed: true })
  })
  handle('map-plan-project', (draftId, folderPath) => {
    const folder = typeof folderPath === 'string' ? resolve(folderPath) : ''
    if (!folder || !existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('Choose an existing project folder.')
    const allowed = allProjects().some((p) => p.path === folder) || chosen.has(folder)
    if (!allowed) throw new Error('Choose the folder using the folder picker first.')
    chosen.add(folder)
    const mapped = store.mapPlanProject(String(draftId), folder)
    send('plan-changed', { projectId: String(draftId), removed: true })
    send('plan-changed', { projectId: mapped.projectId, doc: mapped.doc, updatedAt: mapped.updatedAt })
    send('changed', [])
    return mapped
  })
  handle('story-setup', (id) => stories.setup(...withAll(id)))
  handle('story-estimate', (id, options) => {
    const clean = storyOptions(options)
    return stories.estimate(allProjects().flatMap((p) => p.sessions).filter((s) => clean.sessionIds.includes(s.id)), clean)
  })
  handle('story-generate', (id, options, jobId) => void stories.generate(...withAll(id), storyOptions(options), String(jobId)))
  handle('story', (id, storyId?: string) => stories.story(...withAll(id), typeof storyId === 'string' ? storyId : undefined))
  handle('story-sources', (id, refs) => stories.sources(String(id), Array.isArray(refs) ? refs.filter(Number.isInteger) : []))
  handle('story-save-section', (id, kind, index, before, after) => stories.saveSection(String(id), docKind(kind), Number(index), String(before), String(after)))
  handle('story-undo', (id, kind) => void store.undoStoryDoc(String(id), docKind(kind)))
  handle('story-rewrite-section', (id, kind, index, instruction, jobId) => void stories.rewriteSection(...projectOf(id), String(id), docKind(kind), Number(index), String(instruction).slice(0, 8_000), String(jobId)))
  handle('story-interview', (id, jobId) => void stories.writeInterview(...projectOf(id), String(id), String(jobId)))
  handle('story-dismiss-check', (id, checkId) => stories.dismissCheck(String(id), String(checkId)))
  handle('story-delete', (id) => store.deleteStory(String(id)))
  handle('story-export', (id, options: StoryExport) => {
    const [owner, all] = projectOf(id)
    const story = stories.story(owner, all, String(id))
    if (!story) throw new Error('That story is not in Buildlog any more.')
    const clean: StoryExport = { doc: options.doc === 'all' ? 'all' : docKind(options.doc), format: options.format === 'json' ? 'json' : 'markdown', sources: options.sources === true }
    return saveAs('Export story', storyFileName(owner.name, clean), () => (clean.format === 'json' ? storyJson(store, story, owner.name) : storyMarkdown(store, story, clean)))
  })
}

/* ------------------------------------------------------------------ chat */

const chatOptions = (options: any): ChatOptions => ({
  mode: CHAT_MODES.includes(options?.mode) ? options.mode : 'auto',
  model: validModel(options?.model) ? options.model : 'opus',
  ...(validEffort(options?.effort) && { effort: options.effort }),
})
function chatText(text: unknown): string {
  const clean = String(text ?? '').trim()
  if (!clean) throw new Error('Type a message first.')
  if (clean.length > 400_000) throw new Error('This message is too long to send.')
  return clean
}
function chatImages(images: unknown): ChatImage[] {
  if (!Array.isArray(images)) return []
  if (images.length > IMAGE_COUNT) throw new Error(`Attach up to ${IMAGE_COUNT} images at a time.`)
  return images.map((image) => {
    if (!IMAGE_TYPES.includes(image?.mediaType) || typeof image?.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(image.data)) throw new Error('One of the images could not be read.')
    if (image.data.length * 0.75 > IMAGE_LIMIT) throw new Error(`${image.name ?? 'An image'} is larger than 5 MB.`)
    return { name: String(image.name ?? 'Image').slice(0, 200), mediaType: image.mediaType, data: image.data }
  })
}
function chatAnswer(answer: any): ChatAnswer {
  if (answer?.kind === 'allow') return { kind: 'allow', remember: answer.remember === true }
  if (answer?.kind === 'answers' && answer.answers && typeof answer.answers === 'object') return { kind: 'answers', answers: Object.fromEntries(Object.entries(answer.answers).map(([q, a]) => [String(q), String(a).slice(0, 8_000)])) }
  if (answer?.kind === 'plan') return { kind: 'plan', approve: answer.approve === true, mode: CHAT_MODES.includes(answer.mode) ? answer.mode : undefined, feedback: typeof answer.feedback === 'string' ? answer.feedback.slice(0, 8_000) : undefined }
  return { kind: 'deny' }
}

/** Which other app, if any, has the session open. Buildlog's own Claude processes do not count. */
function elsewhere(id: string): 'busy' | 'idle' | null {
  const open = findOpenSessions(roots()).get(id)
  if (!open || chats.pids().has(open.pid)) return null
  return open.busy ? 'busy' : 'idle'
}

/** Where Claude has to start to continue a saved session. */
function placeFor(s: SessionSummary): ChatPlace {
  if (s.id.startsWith('codex:') || (s.agent === 'antigravity' && s.sourcePath.includes('/antigravity-cli/'))) {
    if (!s.projectId.startsWith('/') || !existsSync(s.projectId)) throw new Error('The project folder is unavailable.')
    return { cwd: s.projectId, projectId: s.projectId }
  }
  if (s.agent !== 'claude') throw new Error('Continue this conversation in its original app.')
  if (!s.sourcePath || s.syncState === 'archived' || !existsSync(s.sourcePath)) throw new Error('Claude Code no longer has this session, so it cannot be continued.')
  const cwd = sessionCwd(s.sourcePath)
  if (!cwd) throw new Error('Buildlog could not tell which folder this session ran in.')
  if (!existsSync(cwd)) throw new Error(`The folder this session ran in, ${cwd}, is not there any more.`)
  // A session kept in another Claude Code data folder is continued from that folder.
  const root = dirname(dirname(dirname(s.sourcePath)))
  const own = resolve(process.env.CLAUDE_CONFIG_DIR?.split(',')[0]?.trim() || shellConfigDir || join(homedir(), '.claude'))
  return { cwd, projectId: s.projectId, ...(resolve(root) !== own && { env: { CLAUDE_CONFIG_DIR: root } }) }
}

async function claudeForChat(): Promise<{ path: string; env: NodeJS.ProcessEnv }> {
  const { status, flags } = await claudeConnection()
  if (status.state !== 'ready' || !status.path) throw new Error(status.message)
  if (!CHAT_FLAGS.every((flag) => flags.has(flag))) throw new Error(`Claude Code ${status.version} is too old for the chat. Update it with "claude update", then try again.`)
  return { path: status.path, env: cleanEnv(status.path) }
}
let shellConfigDir: string | null = null

/** Seen for a moment while the page loads, so each matches its theme's background. */
const WINDOW_COLORS: Partial<Record<Theme, string>> = { 'extra-dark': '#000000', daylight: '#a4ecba', tiles: '#26272a' }
/** Panels sit 10 px in from the window's edge, and the close button moves in with them. */
const look = (theme: Theme): Look => ({
  theme, base: baseTheme(theme), light: WINDOW_COLORS[theme] ?? '#ffffff', dark: WINDOW_COLORS[theme] ?? '#161719',
  lights: isPanelTheme(theme) ? { x: 26, y: 28 } : { x: 16, y: 18 }, prefs: store.prefs(),
})

function updateMenuLimits() {
  const limits = store.providerLimits()
  showLimits(Object.fromEntries((store.settings().enabledProviders ?? []).map(id => [id, limits[id] ?? null])))
}

function learnLimits(next: ProviderLimits): void {
  store.saveProviderLimits(next)
  send('provider-limits', next)
  if (next.claude) send('plan-limits', next.claude)
  updateMenuLimits()
}

/** The menu bar shows the limits while the window is closed too, so they are asked for every few minutes. */
const LIMITS_EVERY = 5 * 60_000
function keepLimitsFresh(alive: () => boolean): void {
  updateMenuLimits()
  onRefreshLimits(() => limits.refresh(true, store.settings().enabledProviders ?? []))
  const tick = () => {
    if (!alive()) return
    limits.refresh(false, store.settings().enabledProviders ?? [])
    setTimeout(tick, LIMITS_EVERY)
  }
  tick()
}

async function start(): Promise<void> {
  const data = dataDir()
  mkdirSync(data, { recursive: true })
  store = new Store(join(data, 'buildlog.db'))
  ai = new AiJobs(store, join(data, 'claude-workdir'), (event: AiEvent) => send('ai-event', event))
  // An empty folder, so no project's settings are in view.
  const idle = join(data, 'claude-workdir')
  mkdirSync(idle, { recursive: true })
  let open = true
  limits = new LimitReader(idle, (next) => open && learnLimits(next))
  stories = new StoryJobs(store, ai, () => roots().filter((r) => r.exists).map((r) => r.path))
  chats = new ChatManager({ antigravity, chatgpt: new CodexAgent(store), claude: new ClaudeAgent(claudeForChat) }, (event) => {
    send('chat-event', event)
    if (event.type === 'chat' || event.type === 'status') send('changed', [event.type === 'chat' ? event.chat.sessionId : event.sessionId])
  }, {
    models: (models) => void (models.length && store.saveSettings({ chatModels: models })),
    limits: (limits) => learnLimits({ claude: mergeLimits(store.limits(), limits) }),
    window: (model, size) => store.saveWindow(model, size),
  })
  registerIpc()
  // Quitting ends Claude's work mid-way, so the window asks first when there is any.
  onQuit(() => chats.busy(), () => {
    chats.closeAll()
    ai.cancelAll()
    post({ type: 'stop' })
    open = false
    store.close()
  })
  openWindow(look(store.settings().theme))
  keepLimitsFresh(() => open)
  startWorker()
  // Ask Claude Code itself where it keeps its data, in case CLAUDE_CONFIG_DIR is only set in the shell.
  const { configDir } = await claudeConnection()
  shellConfigDir = configDir
  if (configDir) post({ type: 'configure', options: { shellConfigDir: configDir } })
}

void start()
