import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { tempDir } from './transcript'
import { Store } from '../src/main/db'
import { ChatManager } from '../src/main/chat/manager'
import { CodexAgent } from '../src/main/chat/codex'
import { AntigravityAgent } from '../src/main/chat/antigravity'
import { providerModels, providerStatus } from '../src/main/chat/providers'
import { SyncEngine } from '../src/main/sync/engine'

let dir: string
let store: Store
let chats: ChatManager
const options = { mode: 'auto' as const, model: 'gpt-6.3-astra' }
const manager = () => new ChatManager({ chatgpt: new CodexAgent(store), antigravity: new AntigravityAgent() }, () => {})
const original = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME }
async function cli(name: string, code: string) {
  const file = join(dir, name)
  writeFileSync(file, '#!/usr/bin/env node\n' + code)
  await new Promise<void>((resolve, reject) => execFile('/bin/chmod', ['700', file], {}, (e) => e ? reject(e) : resolve()))
}
async function completed(turn = 0, status: 'done' | 'failed' = 'done') {
  const end = Date.now() + 5000
  while (chats.list()[0]?.turns[turn]?.status === 'working' && Date.now() < end)
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  expect(chats.list()[0]?.turns[turn]?.status).toBe(status)
}

beforeEach(() => {
  dir = tempDir()
  process.env.PATH = dir + ':' + original.PATH
  process.env.CODEX_HOME = dir
  store = new Store(join(dir, 'test.db'))
  chats = manager()
})
afterEach(() => {
  chats.closeAll()
  store.close()
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

it('discovers only selectable models from the connected provider and reads Codex reasoning efforts', async () => {
  await cli('agy', "if (process.argv.includes('--status')) process.exit(0); console.log('Fetching models...\\ngemini-high\\tGemini High')")
  await cli('codex', "console.error('Logged in using ChatGPT')")
  writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-new', visibility: 'list' }, { slug: 'hidden', visibility: 'hide' }] }))
  expect(await providerModels('antigravity')).toEqual([{ id: 'gemini-high', name: 'Gemini High', description: '' }])
  expect(await providerModels('chatgpt')).toEqual([{ id: 'gpt-new', name: 'gpt-new', description: '' }])
  expect(await providerStatus('antigravity')).toMatchObject({ agent: 'antigravity', state: 'ready' })

  writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({
    models: [{
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      description: 'Intuitive model',
      visibility: 'list',
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Fast' },
        { effort: 'medium', description: 'Balanced' },
      ],
    }],
  }))
  expect(await providerModels('chatgpt')).toEqual([{
    id: 'gpt-6.3-astra',
    name: 'GPT-6.3-Astra',
    description: 'Intuitive model',
    defaultEffort: 'medium',
    efforts: [
      { id: 'low', name: 'Low', description: 'Fast' },
      { id: 'medium', name: 'Medium', description: 'Balanced' },
    ],
  }])
})

it('reports signed-out status when agy login --status fails and passes Codex reasoning effort and sandbox mode', async () => {
  await cli('agy', 'process.exit(1)')
  expect(await providerStatus('antigravity')).toMatchObject({ agent: 'antigravity', state: 'signed-out' })

  await cli('codex', `
    const args = process.argv.slice(2).join(' ')
    if (!args.includes('-c model_reasoning_effort=xhigh') || !args.includes('--sandbox read-only')) process.exit(1)
    console.log(JSON.stringify({type:'thread.started',thread_id:'n1'}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',id:'m1',text:'checked'}}))
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:5}}))
  `)
  const place = { cwd: dir, projectId: dir }
  chats.create(place, 'inspect', [], { mode: 'ask', model: 'gpt-6.3-astra', effort: 'xhigh' }, 'chatgpt')
  await completed()
})

it('stores Codex replies, prices cached tokens once and resumes by native ID after reopening', async () => {
  await cli('codex', `
    const prompt = require('fs').readFileSync(0, 'utf8')
    const args = process.argv.slice(2).join(' ')
    if (!args.includes('--model gpt-6.3-astra') || (prompt === 'again' && !args.includes('resume native-id'))) process.exit(1)
    console.log(JSON.stringify({type:'thread.started',thread_id:'native-id'}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',id:'one',text:'reply '+prompt}}))
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:25,output_tokens:10}}))
  `)
  const place = { cwd: dir, projectId: dir }
  const id = chats.create(place, 'first', [], options, 'chatgpt')
  await completed()
  expect(store.codexThread(id)).toBe('native-id')
  expect(store.usage()[0]?.tokens).toMatchObject({ read: 75, reused: 25, written: 10, pricedTokens: 110 })
  chats.closeAll()
  chats = manager()
  await chats.send(id, 'again', [], options, place, 'chatgpt')
  await completed()
  expect(store.session(id)?.promptCount).toBe(2)
  mkdirSync(join(dir, '.claude'))
  const engine = new SyncEngine(store, { home: dir, env: {}, autoSync: false })
  try {
    await engine.scan()
    expect(store.session(id)?.syncState).not.toBe('archived')
  } finally { engine.stop() }
})

it('sets the Antigravity model before sending and streams the reply on its native session, rejecting unsupported CLI flags', async () => {
  await cli('agy', `
    if (process.argv.includes('--mode') || process.argv.includes('--effort')) process.exit(1)
    let model, mode, effort
    require('readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (method === 'session/set_config_option') effort = params.value
      if (method === 'session/set_mode') {
        if (params.modeId === 'plan') return console.log(JSON.stringify({id, error:{code:-32000, message:'Plan mode unavailable'}}))
        mode = params.modeId
      }
      if (method === 'session/set_model') model = params.modelId
      if (method === 'session/prompt') {
        if (params.sessionId !== 'native' || model !== 'gemini-high' || mode !== 'default' || effort !== 'high') process.exit(1)
        for (const text of ['Hi',' there']) console.log(JSON.stringify({method:'session/update', params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}}))
      }
      console.log(JSON.stringify({id,result:{sessionId:'native',configOptions:[{id:'thinking',category:'thought_level',currentValue:'medium',options:[{value:'medium'},{value:'high'}]}]}}))
    })
  `)
  const agent = new AntigravityAgent()
  chats = new ChatManager({ antigravity: agent }, () => {})
  const id = await agent.prepare(dir)
  chats.create({ cwd: dir, projectId: dir }, 'hello', [], { mode: 'ask', model: 'gemini-high', effort: 'high' }, 'antigravity', id)
  await completed()
  expect(chats.list()[0]?.turns[0]).toMatchObject({ status: 'done', blocks: [{ text: 'Hi there' }] })

  expect(chats.list()[0]?.reasoning).toMatchObject({ defaultEffort: 'medium', efforts: [{ id: 'medium' }, { id: 'high' }] })

  // A mode switch failure aborts the turn rather than silently sending in a looser mode.
  await chats.send(id, 'switch to plan', [], { mode: 'plan', model: 'gemini-high' }, { cwd: dir, projectId: dir }, 'antigravity')
  await completed(1, 'failed')
  expect(chats.list()[0]?.turns[1]).toMatchObject({ status: 'failed', blocks: [{ type: 'note', tone: 'error', text: 'Plan mode unavailable' }] })
})
