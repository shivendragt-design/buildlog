import { homedir } from 'node:os'
import type { Store } from '../db'
import { emptyState } from '../transcript/parser'
import { finalizeEntry } from '../transcript/finalize'
import { priceReply } from '../pricing'
import { NO_TOKENS } from '@shared/usage'
import type { Agent, AgentEvent, AgentRun, AgentStart } from './agent'
import { jsonProcess, validEffort } from './providers'

export class CodexAgent implements Agent {
  readonly id = 'chatgpt'
  constructor(private store: Store) {}

  async start(start: AgentStart, emit: (event: AgentEvent) => void): Promise<AgentRun> {
    const { store } = this
    const { sessionId, cwd } = start
    let native = store.codexThread(sessionId)
    let options = start.options
    let child: ReturnType<typeof jsonProcess> | null = null
    let stopped = false
    const stop = () => { stopped = true; child?.kill() }
    return {
      get pid() { return child?.pid ?? null },
      stop, close: stop, answer() {}, setOptions(next) { options = next },
      send(id, prompt) {
        stopped = false
        const ts = Date.now()
        const { model, effort, mode } = options
        const sandbox = mode === 'ask' || mode === 'plan' ? 'read-only' : 'workspace-write'
        const args = ['exec', '--json', '--sandbox', sandbox, '--skip-git-repo-check']
        if (model !== 'default') args.push('--model', model)
        if (validEffort(effort)) args.push('-c', `model_reasoning_effort=${effort}`)
        if (native) args.push('resume', native)
        args.push('-')
        let tokens = NO_TOKENS
        let failure: string | null = null
        const texts: { ts: number; text: string; messageId: string }[] = []
        child = jsonProcess('codex', args, cwd, (event) => {
          if (event.type === 'thread.started' && typeof event.thread_id === 'string') native = event.thread_id
          if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
            const key = id + ':' + event.item.id
            texts.push({ ts: Date.now(), text: event.item.text, messageId: key })
            emit({ type: 'text', key, text: event.item.text, append: false })
          }
          if (event.type === 'turn.failed') failure = event.error?.message || 'Codex could not finish.'
          if (event.type === 'turn.completed' && event.usage) {
            const u = event.usage
            const reused = u.cached_input_tokens ?? 0
            tokens = priceReply({ read: Math.max(0, u.input_tokens - reused), reused, written: u.output_tokens }, model)
          }
        }, (error) => {
          child = null
          failure ??= stopped ? null : error || (!native ? 'Codex returned no thread ID.' : null)
          const endTs = Date.now()
          try {
            if (native && !store.isDeleted(sessionId)) store.transaction(() => {
              const old = store.session(sessionId)
              const entry = finalizeEntry({
                id, seq: (old?.promptCount ?? 0) + 1, kind: 'prompt', ts, endTs, prompt, images: 0, queued: false, rewound: false,
                interrupted: stopped, failure, finished: true, replies: texts.length, cwd, texts, recap: null, files: [], activities: [], decisions: [], tokens,
                ...(model && model !== 'default' && { models: [model] }), agents: {},
              }, [cwd], homedir())
              store.saveEntry(sessionId, entry)
              store.saveSession(sessionId, {
                project: cwd, title: old?.title ?? entry.prompt.slice(0, 80), titleSource: 'prompt',
                meta: { ...emptyState().meta, startedAt: old?.startedAt ?? ts, updatedAt: endTs, firstCwd: cwd },
                path: cwd, size: 0, mtime: endTs, offset: 0, print: '', agents: '', parser: 0, state: JSON.stringify({ native, model, effort, mode }), app: 'chatgpt',
              })
            })
          } catch (e) { failure = 'Could not save the Codex turn. ' + String(e) }
          emit({ type: 'done', outcome: stopped ? 'stopped' : failure ? 'failed' : 'done', error: failure, text: null })
        })
        child.stdin.end(prompt)
      },
    }
  }
}
