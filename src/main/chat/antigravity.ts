import type { ChatOptions } from '@shared/chat'
import type { Agent, AgentEvent, AgentRun, AgentStart } from './agent'
import { formatEffort, jsonProcess, validEffort } from './providers'

const AGY_MODE_CANDIDATES: Record<ChatOptions['mode'], string[]> = {
  ask: ['default', 'ask', 'sandbox'],
  edits: ['accept-edits', 'acceptEdits', 'edits'],
  auto: ['auto'],
  plan: ['plan'],
}

/** One Antigravity ACP connection per open chat. The native ID also keys the transcript importer. */
class Connection {
  private seq = 0
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  private permissions = new Map<string, { id: number; allow?: string; deny?: string }>()
  private availableModes = new Set<string>()
  private effortConfigId: string | null = null
  private effortValues = new Set<string>()
  private defaultEffort?: string
  private child
  private turn = ''
  emit?: (event: AgentEvent) => void

  constructor(cwd: string) {
    this.child = jsonProcess('agy', ['acp', '--sandbox'], cwd, (msg) => {
      if (!msg.method) {
        const call = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) call?.reject(new Error(msg.error.message))
        else call?.resolve(msg.result)
      } else if (msg.method === 'session/update') {
        const update = msg.params.update
        if (this.turn && update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
          this.emit?.({ type: 'text', key: this.turn, text: update.content.text, append: true })
      } else if (msg.method === 'session/request_permission') {
        const key = this.turn + ':' + msg.id
        const option = (kind: string) => msg.params.options.find((o: any) => o.kind === kind)?.optionId
        this.permissions.set(key, { id: msg.id, allow: option('allow_once'), deny: option('reject_once') })
        const tool = msg.params.toolCall
        this.emit?.({ type: 'ask', key, hides: null, ask: { kind: 'tool', title: tool.title || 'Allow this action?', detail: JSON.stringify(tool.rawInput ?? {}), code: true, why: null, canRemember: false } })
      } else if (msg.id != null) this.write({ id: msg.id, error: { code: -32601, message: 'Unsupported method' } })
    }, (error) => {
      for (const call of this.pending.values()) call.reject(new Error(error || 'Antigravity disconnected.'))
      this.pending.clear()
      this.emit?.({ type: 'exit', error })
    })
  }

  private write(message: object) { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') }
  private call(method: string, params: object) {
    return new Promise<any>((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  async open(cwd: string, sessionId?: string): Promise<string> {
    const timer = setTimeout(() => this.child.kill(), 30000)
    try {
      await this.call('initialize', { protocolVersion: 1, clientCapabilities: {} })
      const result = await this.call(sessionId ? 'session/resume' : 'session/new', { cwd, sessionId, mcpServers: [] })
      const modes = Array.isArray(result?.modes?.availableModes) ? result.modes.availableModes : []
      this.availableModes = new Set(modes.map((m: any) => m?.id).filter((id: unknown): id is string => typeof id === 'string'))
      const configs = Array.isArray(result?.configOptions) ? result.configOptions : []
      const effortCfg = configs.find((c: any) => c?.category === 'thought_level' || /effort|thought/i.test(String(c?.id ?? '')))
      if (effortCfg && typeof effortCfg.id === 'string') {
        this.effortConfigId = effortCfg.id
        const opts = Array.isArray(effortCfg.options) ? effortCfg.options : []
        this.effortValues = new Set(opts.map((o: any) => o?.value ?? o?.id).filter((v: unknown): v is string => validEffort(v)))
        if (this.effortValues.has(effortCfg.currentValue)) this.defaultEffort = effortCfg.currentValue
      }
      const id = sessionId ?? result.sessionId
      if (!id) throw new Error('Antigravity returned no session ID.')
      return id
    } catch (error) {
      this.child.kill()
      throw error
    } finally { clearTimeout(timer) }
  }

  private resolveModeId(mode: ChatOptions['mode']): string | null {
    const candidates = AGY_MODE_CANDIDATES[mode] ?? []
    if (!this.availableModes.size) return candidates[0] ?? null
    return candidates.find((id) => this.availableModes.has(id)) ?? null
  }

  run(start: AgentStart, emit: (event: AgentEvent) => void): AgentRun {
    this.emit = emit
    const { sessionId } = start
    let current = start.options
    const close = () => this.child.kill()
    return {
      pid: this.child.pid ?? null, close,
      reasoning: this.effortValues.size ? {
        efforts: [...this.effortValues].map((id) => formatEffort(id)),
        defaultEffort: this.defaultEffort,
      } : undefined,
      setOptions(next) { current = next },
      stop: () => {
        this.write({ method: 'session/cancel', params: { sessionId } })
        this.turn = ''
        emit({ type: 'done', outcome: 'stopped', text: null, error: null })
        this.emit = undefined
        close()
        emit({ type: 'exit', error: null })
      },
      answer: (key, answer) => {
        const request = this.permissions.get(key)
        if (!request) return
        this.permissions.delete(key)
        const optionId = answer.kind === 'allow' ? request.allow : request.deny
        this.write({ id: request.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } })
      },
      send: (id, text) => {
        this.turn = id
        const finish = (error: string | null) => {
          if (this.turn !== id) return
          this.turn = ''
          this.permissions.clear()
          emit({ type: 'done', outcome: error ? 'failed' : 'done', text: null, error })
        }
        const runTurn = async () => {
          const modeId = this.resolveModeId(current.mode)
          if (this.availableModes.size > 0) {
            if (!modeId) throw new Error(`Antigravity does not support ${current.mode} mode for this session.`)
            await this.call('session/set_mode', { sessionId, modeId })
          } else if (modeId && current.mode !== 'auto') {
            await this.call('session/set_mode', { sessionId, modeId })
          }
          await this.call('session/set_model', { sessionId, modelId: current.model })
          if (this.effortConfigId && validEffort(current.effort) && (!this.effortValues.size || this.effortValues.has(current.effort))) {
            await this.call('session/set_config_option', { sessionId, configId: this.effortConfigId, value: current.effort })
          }
          await this.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
        }
        runTurn().then(() => finish(null), (e) => finish(e.message))
      },
    }
  }
}

export class AntigravityAgent implements Agent {
  readonly id = 'antigravity'
  private prepared = new Map<string, Connection>()
  async prepare(cwd: string) {
    const connection = new Connection(cwd)
    const id = await connection.open(cwd)
    this.prepared.set(id, connection)
    return id
  }
  async start(start: AgentStart, emit: (event: AgentEvent) => void) {
    const prepared = this.prepared.get(start.sessionId)
    this.prepared.delete(start.sessionId)
    const connection = prepared ?? new Connection(start.cwd)
    if (!prepared) await connection.open(start.cwd, start.sessionId)
    return connection.run(start, emit)
  }
}
