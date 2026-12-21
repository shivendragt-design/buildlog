import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentId, ChatEffortOption, ChatModel } from '@shared/chat'
import type { ProviderStatus } from '@shared/types'
import { cleanEnv } from '../ai/claude-cli'

export const validModel = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9._[\]-]{0,99}$/i.test(id)
export const validEffort = (id: unknown): id is string => typeof id === 'string' && /^(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i.test(id)

const EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
}

export function formatEffort(id: string, description = ''): ChatEffortOption {
  return { id, name: EFFORT_LABELS[id.toLowerCase()] ?? id, description }
}

function run(file: string, args: string[], hint: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env: cleanEnv(), timeout: 20000 }, (err, out, stderr) =>
      err ? reject(new Error(hint)) : resolve(out + '\n' + stderr))
  })
}

function probe(file: string, args: string[]): Promise<{ ok: boolean; missing: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env: cleanEnv(), timeout: 10000 }, (err, out, stderr) => {
      const code = (err as NodeJS.ErrnoException | null)?.code
      resolve({ ok: !err, missing: code === 'ENOENT', out: (out + '\n' + stderr).trim() })
    })
  })
}

export async function providerStatus(agent: AgentId): Promise<ProviderStatus> {
  if (agent === 'antigravity') {
    const res = await probe('agy', ['login', '--status'])
    if (res.missing) return { agent, state: 'missing', message: 'Install Antigravity CLI (“agy”) to use Antigravity.' }
    if (res.ok) return { agent, state: 'ready', message: res.out || 'Connected to Antigravity.' }
    return { agent, state: 'signed-out', message: 'Antigravity is not signed in. Connect your account or run “agy login” in Terminal.' }
  }
  if (agent === 'chatgpt') {
    const res = await probe('codex', ['login', 'status'])
    if (res.missing) return { agent, state: 'missing', message: 'Install Codex CLI (“codex”) to use ChatGPT.' }
    if (res.ok && /logged in using chatgpt/i.test(res.out)) return { agent, state: 'ready', message: res.out || 'Connected with ChatGPT.' }
    return { agent, state: 'signed-out', message: 'Codex is not signed in with ChatGPT. Connect your account or run “codex login” in Terminal.' }
  }
  return { agent, state: 'error', message: 'Unknown provider' }
}

const connecting = new Map<AgentId, Promise<ProviderStatus>>()

export function connectProvider(agent: AgentId): Promise<ProviderStatus> {
  const existing = connecting.get(agent)
  if (existing) return existing
  const job = (async (): Promise<ProviderStatus> => {
    if (agent !== 'antigravity' && agent !== 'chatgpt') return { agent, state: 'error', message: 'Unknown provider' }
    const cmd = agent === 'antigravity' ? 'agy' : 'codex'
    const args = ['login']
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, { env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error(`${cmd} login timed out. Complete sign-in in your browser and try again.`))
      }, 180_000)
      child.stderr?.setEncoding('utf8').on('data', (c) => { stderr = (stderr + c).slice(-1000) })
      child.on('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        reject(new Error(e.code === 'ENOENT' ? `Install ${cmd} CLI first.` : e.message))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(stderr.trim() || `${cmd} sign-in did not complete.`))
      })
    })
    return providerStatus(agent)
  })().finally(() => connecting.delete(agent))
  connecting.set(agent, job)
  return job
}

function codexFromCache(): ChatModel[] {
  const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json')
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(raw?.models)) return []
  return raw.models
    .filter((m: any) => validModel(m.slug) && m.visibility === 'list')
    .map((m: any): ChatModel => {
      const efforts = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.filter((e: any) => validEffort(e?.effort)).map((e: any) => formatEffort(e.effort, e.description || ''))
        : []
      return {
        id: m.slug,
        name: m.display_name || m.slug,
        description: m.description || '',
        ...(efforts.length && { efforts }),
        ...(validEffort(m.default_reasoning_level) && { defaultEffort: m.default_reasoning_level }),
      }
    })
}

function codexFromAppServer(): Promise<ChatModel[]> {
  return new Promise((resolve) => {
    let settled = false
    const done = (models: ChatModel[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      resolve(models)
    }
    const child = jsonProcess('codex', ['app-server'], homedir(), (message) => {
      if (message.id !== 2) return
      const data = Array.isArray(message.result?.data) ? message.result.data : []
      const models: ChatModel[] = data
        .filter((m: any) => !m?.hidden && validModel(m?.model ?? m?.id))
        .map((m: any): ChatModel => {
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts.filter((e: any) => validEffort(e?.reasoningEffort)).map((e: any) => formatEffort(e.reasoningEffort, e.description || ''))
            : []
          return {
            id: m.model ?? m.id,
            name: m.displayName || m.model || m.id,
            description: m.description || '',
            ...(efforts.length && { efforts }),
            ...(validEffort(m.defaultReasoningEffort) && { defaultEffort: m.defaultReasoningEffort }),
            ...(m.isDefault === true && { isDefault: true }),
          }
        })
      done(models)
    }, () => done([]))
    const timer = setTimeout(() => done([]), 10_000)
    child.stdin.write(
      [
        { id: 1, method: 'initialize', params: { clientInfo: { name: 'buildlog', version: '1' } } },
        { method: 'initialized' },
        { id: 2, method: 'model/list', params: {} },
      ].map((m) => JSON.stringify(m) + '\n').join(''),
    )
  })
}

export async function providerModels(agent: AgentId): Promise<ChatModel[]> {
  if (agent === 'antigravity') {
    const hint = 'Antigravity is not signed in. Connect Antigravity or run “agy login” in Terminal, then check again.'
    const out = await run('agy', ['models'], hint)
    const models = out.split(/\r?\n/).flatMap((line) => {
      const [id, name, description = ''] = line.trim().split('\t')
      return validModel(id) && name ? [{ id, name, description }] : []
    })
    if (!models.length) throw new Error(hint)
    return models
  }
  if (agent !== 'chatgpt') throw new Error('Unknown provider')
  const hint = 'Install Codex CLI and run “codex login” in Terminal with your ChatGPT account, then check again.'
  if (!/logged in using chatgpt/i.test(await run('codex', ['login', 'status'], hint))) throw new Error(hint)
  try {
    const cached = codexFromCache()
    if (cached.length) return cached
  } catch { /* Codex fills its cache after the first run. */ }
  const live = await codexFromAppServer()
  if (live.length) return live
  return [{ id: 'default', name: 'Codex default', description: 'Uses your Codex settings' }]
}

export function jsonProcess(file: string, args: string[], cwd: string, receive: (message: any) => void, closed: (error: string | null) => void) {
  const child = spawn(file, args, { cwd, env: cleanEnv(file.includes('/') ? file : undefined) })
  let buffer = '', error = ''
  const read = (line: string) => {
    if (!line.trim()) return
    let data
    try { data = JSON.parse(line) } catch { return }
    if (data && typeof data === 'object') receive(data)
  }
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()!
    lines.forEach(read)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { error = (error + chunk).slice(-2000) })
  child.on('error', (e) => { error = e.message })
  child.stdin.on('error', () => {}) // A failed launch can also close the input pipe.
  child.on('close', (code) => {
    read(buffer)
    closed(code === 0 ? null : error.trim() || file + ' stopped unexpectedly.')
  })
  return child
}
