import type { ProviderLimits } from '@shared/usage'
import type { Host } from '../runtime/host'

/** The native window around the app (native/App.swift). Everything that is macOS and not Buildlog goes through here. */
interface AppHost extends Host {
  /** Where the database is. Tests and screenshots point BUILDLOG_DATA_DIR at a throwaway folder. */
  dataDir(): string
  /** To the page. */
  send(channel: string, payload: string): void
  reply(id: number, ok: boolean, value: string): void
  /** To macOS. The answer comes back through `__answered`. */
  ask(id: number, what: string, options: string): void
  syncStart(): void
  syncPost(message: string): void
}
const host = (globalThis as unknown as { __host: AppHost }).__host
const scope = globalThis as unknown as Record<string, unknown>

/* ------------------------------------------------------------------ the page */

type Handler = (...args: any[]) => unknown
const handlers = new Map<string, Handler>()

/** Answers one channel of `window.buildlog`. */
export const handle = (channel: string, run: Handler): void => void handlers.set(channel, run)
export const send = (channel: string, payload: unknown): void => host.send(channel, JSON.stringify(payload) ?? 'null')

scope.__request = (id: number, channel: string, args: string) => {
  void (async () => {
    try {
      const run = handlers.get(channel)
      if (!run) throw new Error(`Nothing answers "${channel}".`)
      const value = await run(...(JSON.parse(args) as unknown[]))
      host.reply(id, true, JSON.stringify(value) ?? '')
    } catch (error) {
      host.reply(id, false, error instanceof Error ? error.message : String(error))
    }
  })()
}

/* ------------------------------------------------------------------ macOS */

const asked = new Map<number, (answer: any) => void>()
let next = 0
const ask = <T>(what: string, options: unknown = {}) => new Promise<T>((done) => {
  asked.set(++next, done)
  host.ask(next, what, JSON.stringify(options))
})
scope.__answered = (id: number, answer: string) => {
  asked.get(id)?.(JSON.parse(answer))
  asked.delete(id)
}

export interface Look {
  theme: string
  /** What the window itself is: macOS draws its menus and buttons to match. */
  base: 'light' | 'dark' | 'system'
  /** Seen for a moment while the page loads. */
  light: string
  dark: string
  /** Where the close button sits. */
  lights: { x: number; y: number }
  /** On the page before its first frame. */
  prefs: Record<string, string>
}

export const dataDir = (): string => host.dataDir()
export const openWindow = (look: Look): void => void ask('window', look)
export const setLook = (look: Look): void => void ask('look', look)
/** The plan-limit rings in the menu bar. `refresh` runs when "Refresh Now" is chosen there. */
export const showLimits = (limits: ProviderLimits): void => void ask('limits', limits)
export const onRefreshLimits = (refresh: () => void): void => void (scope.__refreshLimits = refresh)
export const reveal = (path: string): void => void ask('reveal', { path })
export const chooseFolder = (options: { title: string; message: string; hidden?: boolean; create?: boolean }): Promise<string | null> => ask('choose-folder', options)
export const chooseFile = (options: { title: string; name: string; type: string }): Promise<string | null> => ask('save-file', options)

/** `before` says what would be lost by quitting now. `then` runs once quitting is certain. */
export function onQuit(before: () => number, then: () => void): void {
  scope.__busy = before
  scope.__quit = then
}

/* ------------------------------------------------------------------ syncing, on a thread of its own */

/** Starts src/main/sync/worker.ts in an engine with its own memory, which the system takes back when it ends. */
export function startSync(listener: (message: any) => void): (message: unknown) => void {
  scope.__synced = (message: string) => listener(JSON.parse(message))
  host.syncStart()
  return (message) => host.syncPost(JSON.stringify(message))
}
