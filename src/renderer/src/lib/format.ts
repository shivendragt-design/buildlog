import type { Activity, EntrySummary, FileChange } from '@shared/types'

const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, options)
const clock = part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const shortDay = part({ day: 'numeric', month: 'short' })
const shortDayYear = part({ day: 'numeric', month: 'short', year: 'numeric' })
const longDay = part({ weekday: 'long', day: 'numeric', month: 'long' })
const longDayYear = part({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const dayOfWeek = part({ weekday: 'long' })
const full = part({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

const thisYear = (ts: number) => new Date(ts).getFullYear() === new Date().getFullYear()

export const time = (ts: number) => clock.format(ts)
export const date = (ts: number) => (thisYear(ts) ? shortDay : shortDayYear).format(ts)
export const weekday = (ts: number) => dayOfWeek.format(ts)
export const fullDate = (ts: number) => full.format(ts)

export const dayKey = (ts: number) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

export function dayLabel(ts: number): string {
  const now = Date.now()
  const name = (thisYear(ts) ? longDay : longDayYear).format(ts)
  if (dayKey(ts) === dayKey(now)) return `Today, ${shortDay.format(ts)}`
  if (dayKey(ts) === dayKey(now - 86_400_000)) return `Yesterday, ${shortDay.format(ts)}`
  return name
}

export function ago(ts: number): string {
  const seconds = Math.max(0, (Date.now() - ts) / 1000)
  if (seconds < 45) return 'just now'
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))} min ago`
  if (dayKey(ts) === dayKey(Date.now())) return `${Math.round(seconds / 3_600)} h ago`
  if (dayKey(ts) === dayKey(Date.now() - 86_400_000)) return 'yesterday'
  return date(ts)
}

export function range(from: number, to: number): string {
  if (dayKey(from) === dayKey(to)) return time(from) === time(to) ? `${date(from)}, ${time(from)}` : `${date(from)}, ${time(from)} to ${time(to)}`
  return `${date(from)} to ${date(to)}`
}

export function duration(ms: number): string {
  if (ms < 1_000) return `${ms} ms`
  const seconds = ms / 1000
  if (seconds < 10) return `${seconds.toFixed(1)} s`
  if (seconds < 60) return `${Math.round(seconds)} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min${seconds % 60 >= 1 && minutes < 10 ? ` ${Math.round(seconds % 60)} s` : ''}`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const NUMBER = new Intl.NumberFormat('en-US')
export const whole = (n: number) => NUMBER.format(n)

export const count = (n: number, one: string, many = `${one}s`) => `${whole(n)} ${n === 1 ? one : many}`

/** 950, 9.8k, 182k, 1.2M */
export function tokenCount(n: number): string {
  if (n < 1_000) return String(Math.round(n))
  if (n < 9_950) return `${+(n / 1_000).toFixed(1)}k`
  if (n < 999_500) return `${Math.round(n / 1_000)}k`
  return n < 9_950_000 ? `${+(n / 1e6).toFixed(1)}M` : `${whole(Math.round(n / 1e6))}M`
}

/** Anything above nothing shows as at least 1%, and 100% only when it is all gone. */
export const percent = (part: number) => `${part <= 0 ? 0 : part >= 1 ? 100 : Math.min(99, Math.max(1, Math.round(part * 100)))}%`

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}

export const splitPath = (path: string) => {
  const at = path.lastIndexOf('/')
  return at === -1 ? { dir: '', base: path } : { dir: path.slice(0, at + 1), base: path.slice(at + 1) }
}

const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

/** Keeps both ends of a long filename or identifier readable when space is tight. */
export function middleTruncate(text: string, max = 32): string {
  const chars = graphemes ? [...graphemes.segment(text)].map((s) => s.segment) : [...text]
  if (chars.length <= max || max < 7) return text
  const tail = Math.max(4, Math.floor((max - 1) * 0.42))
  const head = max - 1 - tail
  return `${chars.slice(0, head).join('')}…${chars.slice(-tail).join('')}`
}

/** Drop the "cd <project> &&" Claude puts in front of most commands, and any inline file contents. */
export function shortCommand(command: string): string {
  const text = command
    .replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;|\n)\s*/, '')
    .replace(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2(?=\s|$|\))|$)/g, '<<$2 …$3')
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s'";|&)]*?([^\s/'";|&)]+)(?=$|[\s'";|&)])/g, '…/$1')
    .replace(/\s*\n\s*/g, '; ')
    .replace(/\s+/g, ' ')
    .trim()
  return text || command.trim()
}

/** What was asked, without Markdown. "/skill do this" asks for "do this", and the skill is context. */
export function requestTitle(entry: EntrySummary): { skill: string | null; title: string } {
  const plain = entry.prompt.replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
  const [, skill = null, title = plain] = /^(\/[\w:-]+)\s+(.+)$/.exec(plain) ?? []
  return { skill, title }
}

export interface FileGroup {
  path: string
  displayPath: string
  kind: FileChange['kind']
  evidence: FileChange['evidence']
  additions: number | null
  deletions: number | null
  note: string | null
  noteSource: FileChange['noteSource']
  changes: FileChange[]
}

const RANK = { inferred: 0, snapshot: 1, verified: 2 } as const

export function groupFiles(files: FileChange[]): FileGroup[] {
  const groups = new Map<string, FileChange[]>()
  for (const file of files) groups.set(file.path, [...(groups.get(file.path) ?? []), file])
  return [...groups.values()].map((changes) => {
    const counted = changes.filter((c) => c.additions !== null)
    const noted = [...changes].reverse().find((c) => c.noteSource === 'claude') ?? [...changes].reverse().find((c) => c.note)
    return {
      path: changes[0]!.path,
      displayPath: changes[0]!.displayPath,
      kind: changes.at(-1)!.kind === 'deleted' ? 'deleted' : changes[0]!.kind === 'created' ? 'created' : 'modified',
      evidence: changes.map((c) => c.evidence).sort((a, b) => RANK[b] - RANK[a])[0]!,
      additions: counted.length ? counted.reduce((n, c) => n + c.additions!, 0) : null,
      deletions: counted.length ? counted.reduce((n, c) => n + (c.deletions ?? 0), 0) : null,
      note: noted?.note ?? null,
      noteSource: noted?.noteSource ?? null,
      changes,
    }
  })
}

/** Routine steps of the same kind, counted together. */
export function groupRoutine(activities: Activity[]): { title: string; count: number }[] {
  const groups = new Map<string, number>()
  for (const a of activities) {
    const title = a.tool === 'Bash' ? 'Look-around shell commands' : a.title.startsWith('Read ') ? 'Files read' : a.title.startsWith('Search for') ? 'Code searches' : a.title
    groups.set(title, (groups.get(title) ?? 0) + 1)
  }
  return [...groups].map(([title, count]) => ({ title, count })).sort((a, b) => b.count - a.count)
}
