import type { AgentId } from '@shared/chat'
import { limitIn, readLimits, type PlanLimit, type PlanLimits, type ProviderLimits } from '@shared/usage'
import { claudeConnection } from './ai/claude-cli'
import { jsonProcess } from './chat/providers'

/**
 * Each agent's own command line tool knows how much of the plan is used. Asking it is not a message
 * to the model, so it costs nothing, and Buildlog never sees how you are signed in.
 */

const TIMEOUT = 20_000
/** Asking starts a process, so several windows or quick returns to the app share one answer. */
const FRESH = 60_000

const list = (value: unknown): any[] => (Array.isArray(value) ? value : [])
const moment = (value: unknown): number | null => (typeof value === 'string' && Date.parse(value)) || null

/** Claude Code's `get_usage` counts to 100 and writes dates out. Its replies in a chat count to 1. */
export function claudeLimits(answer: any, at: number): PlanLimits | null {
  const windows = Object.entries<any>(answer?.rate_limits ?? {}).flatMap(([id, one]) => {
    const used = one?.utilization_precise ?? one?.utilization
    const resets = moment(one?.resets_at)
    return typeof used === 'number' ? [[id, { utilization: used / 100, resetsAt: resets === null ? null : resets / 1000 }]] : []
  })
  return readLimits({ unifiedWindows: Object.fromEntries(windows) }, at)
}

/** Which of Codex's two windows is the weekly one depends on the plan, so go by how long each is. */
export function codexLimits(answer: any, at: number): PlanLimits | null {
  const { primary, secondary } = answer?.rateLimits ?? {}
  const limits = [primary, secondary].flatMap((one): PlanLimit[] => {
    const id = one?.windowDurationMins === 300 ? 'five_hour' : one?.windowDurationMins === 10_080 ? 'seven_day' : null
    return id && typeof one.usedPercent === 'number' ? [limitIn(id, one.usedPercent / 100, typeof one.resetsAt === 'number' ? one.resetsAt * 1000 : null)] : []
  })
  return limits.length ? { at, limits } : null
}

/** Antigravity says what is left, for each group of models. The fullest group is the one that stops you first. */
export function antigravityLimits(answer: any, at: number): PlanLimits | null {
  const buckets = list(answer?.command?.data?.groups).flatMap((group) => list(group?.buckets))
  const limits = ([['5h', 'five_hour'], ['weekly', 'seven_day']] as const).flatMap(([window, id]): PlanLimit[] => {
    const [least] = buckets.filter((b) => b?.window === window && typeof b.remaining_fraction === 'number').sort((a, b) => a.remaining_fraction - b.remaining_fraction)
    return least ? [limitIn(id, 1 - least.remaining_fraction, moment(least.reset_time))] : []
  })
  return limits.length ? { at, limits } : null
}

/** Runs a tool until `pick` finds the answer in what it prints. */
function ask(file: string, args: string[], cwd: string, messages: object[], pick: (message: any) => PlanLimits | null | undefined): Promise<PlanLimits | null> {
  return new Promise((resolve) => {
    const child = jsonProcess(file, args, cwd, (message) => {
      const answer = pick(message)
      if (answer === undefined) return
      finish(answer)
    }, () => finish(null))
    const finish = (answer: PlanLimits | null) => {
      clearTimeout(timer)
      resolve(answer)
      child.kill()
    }
    const timer = setTimeout(() => finish(null), TIMEOUT)
    if (messages.length) child.stdin.write(messages.map((m) => JSON.stringify(m) + '\n').join(''))
    else child.stdin.end()
  })
}

async function askClaude(cwd: string): Promise<PlanLimits | null> {
  const { status, flags } = await claudeConnection()
  if (status.state !== 'ready' || !status.path) return null
  const args = ['-p', '--tools', '', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
  if (flags.has('--strict-mcp-config')) args.push('--strict-mcp-config')
  if (flags.has('--setting-sources')) args.push('--setting-sources', '')
  const request = (request_id: string, subtype: string) => ({ type: 'control_request', request_id, request: { subtype } })
  return ask(status.path, args, cwd, [request('start', 'initialize'), request('usage', 'get_usage')], (message) =>
    message.response?.request_id === 'usage' ? claudeLimits(message.response.response, Date.now()) : undefined)
}

const ASK: Record<AgentId, (cwd: string) => Promise<PlanLimits | null>> = {
  claude: askClaude,
  chatgpt: (cwd) => ask('codex', ['app-server'], cwd, [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'buildlog', version: '1' } } },
    { method: 'initialized' },
    { id: 2, method: 'account/rateLimits/read' },
  ], (message) => (message.id === 2 ? codexLimits(message.result, Date.now()) : undefined)),
  antigravity: (cwd) => ask('agy', ['usage', '--output-format', 'json'], cwd, [], (message) => (message.command ? antigravityLimits(message, Date.now()) : undefined)),
}

/** Asks every agent at once and tells of each answer as it comes. One that is missing or signed out is skipped. */
export class LimitReader {
  private last = -Infinity
  constructor(private cwd: string, private learned: (limits: ProviderLimits) => void, private readers = ASK) {}

  refresh(force = false, enabled?: readonly AgentId[]): void {
    if (!force && Date.now() - this.last < FRESH) return
    this.last = Date.now()
    for (const agent of Object.keys(this.readers) as AgentId[]) {
      if (enabled && !enabled.includes(agent)) continue
      void this.readers[agent](this.cwd).then((limits) => limits && this.learned({ [agent]: limits }), () => {})
    }
  }
}
