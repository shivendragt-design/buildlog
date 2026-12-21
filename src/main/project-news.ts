import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { ChangeKind, GitCommitNews, ProjectNews, ProjectSummary, PullRequestNews } from '@shared/types'
import { cleanEnv } from './ai/claude-cli'
import type { Store } from './db'
import { whatsNew } from './whats-new'

const DEFAULT_LIMIT = 120
const MAX_LIMIT = 600
const PR_LIMIT = 40
const TWO_HOURS = 2 * 3_600_000
const LOG_FORMAT = '%x1e%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%b%x1d'
const PR_FIELDS = 'number,title,body,state,isDraft,url,author,headRefName,baseRefName,createdAt,updatedAt,mergedAt,mergeCommit,additions,deletions,changedFiles,commits'
const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop'])

export interface NewsRunners {
  exec?: (file: string, args: string[], cwd: string, timeoutMs?: number) => Promise<string>
}

function runCommand(file: string, args: string[], cwd: string, timeout = 8_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env: cleanEnv(), timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const err = error as NodeJS.ErrnoException
        const detail = (stderr || error.message || '').trim()
        const wrapped = new Error(detail || `${file} exited with an error`) as NodeJS.ErrnoException
        wrapped.code = err.code
        return reject(wrapped)
      }
      resolve(stdout)
    })
  })
}

export function classifyChangeKind(title: string, _body = '', files: string[] = []): ChangeKind {
  const headline = title.trim()
  const lower = headline.toLowerCase()
  if (/^(?:fix|bugfix|hotfix|revert|patch)(?:\([^)]+\))?[:!\s]/i.test(lower) || /\b(?:fix(?:es|ed)?|bug|crash(?:es|ed)?|broken|regression|prevent(?:s|ed)?|nested transaction)\b/.test(lower)) {
    return 'fixed'
  }
  if (/^(?:remove|drop|delete|deprecate|prune|strip)(?:\([^)]+\))?[:!\s]/i.test(lower)) {
    return 'removed'
  }
  if (
    /^(?:style|design|ui|ux|theme)(?:\([^)]+\))?[:!\s]/i.test(lower)
    || /\b(?:dark mode|light mode|theme(?:d|s)?|colou?r(?:s|ing)?|limit rings?|widget styling|layout|css|restyle)\b/.test(lower)
    || (files.length > 0 && files.every((f) => /\.(?:css|svg|png|woff2?)$/i.test(f)))
  ) {
    return 'design'
  }
  return 'new'
}

function extractPrNumbers(text: string): number[] {
  const nums = new Set<number>()
  for (const m of text.matchAll(/(?:\(#|pull request #|pr #|merge #)(\d{1,6})\b/gi)) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) nums.add(n)
  }
  return [...nums]
}

/** Parses `git log --format=<LOG_FORMAT> --numstat` output into structured commits, newest first. */
export function parseGitLog(raw: string): GitCommitNews[] {
  const commits: GitCommitNews[] = []
  for (const record of raw.split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const endHeader = trimmed.indexOf('\x1d')
    if (endHeader === -1) continue
    const header = trimmed.slice(0, endHeader)
    const statBlock = trimmed.slice(endHeader + 1)
    const [hash = '', shortHash = '', author = '', secRaw = '', subject = '', body = ''] = header.split('\x1f')
    if (!hash || !subject.trim()) continue
    const ts = (Number(secRaw) || 0) * 1000
    const files: string[] = []
    let additions = 0
    let deletions = 0
    for (const line of statBlock.split('\n')) {
      const t = line.trim()
      if (!t) continue
      const parts = t.split('\t')
      if (parts.length < 3) continue
      const adds = Number(parts[0])
      const dels = Number(parts[1])
      if (Number.isFinite(adds)) additions += adds
      if (Number.isFinite(dels)) deletions += dels
      const file = parts.slice(2).join('\t').trim()
      if (file) files.push(file)
    }
    const cleanSubject = subject.trim()
    const cleanBody = body.trim()
    commits.push({
      hash: hash.trim(),
      shortHash: shortHash.trim() || hash.trim().slice(0, 7),
      author: author.trim(),
      ts,
      subject: cleanSubject,
      body: cleanBody,
      kind: classifyChangeKind(cleanSubject, cleanBody, files),
      files,
      additions,
      deletions,
      prNumbers: extractPrNumbers(`${cleanSubject}\n${cleanBody}`),
      sessionId: null,
      sessionTitle: null,
      entryId: null,
    })
  }
  return commits
}

interface CommandHit {
  session: string
  entry: string
  ts: number
  command: string
  output: string
  lower: string
  isCommitCmd: boolean
  isPrCmd: boolean
}

interface SessionMatchIndex {
  commands: CommandHit[]
  sessions: {
    id: string
    title: string
    startedAt: number
    updatedAt: number
    gitBranch: string | null
    entries: { id: string; ts: number; files: Set<string> }[]
  }[]
}

function buildSessionIndex(store: Store, project: ProjectSummary): SessionMatchIndex {
  const sessionIds = project.sessions.map((s) => s.id)
  const commands: CommandHit[] = store.sessionCommandHistory(sessionIds).map((row) => ({
    session: row.session,
    entry: row.entry,
    ts: row.ts,
    command: row.command,
    output: row.output,
    lower: `${row.command}\n${row.output}`.toLowerCase(),
    isCommitCmd: /\bgit\s+(?:[a-z-]+\s+)*(?:commit|cherry-pick|merge)\b/i.test(row.command) || /^\[[^\]]+\s+[0-9a-f]{7,}\]/m.test(row.output),
    isPrCmd: /\bgh\s+pr\s+(?:create|merge)\b/i.test(row.command) || /github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(row.output),
  }))
  const sessions = project.sessions.map((s) => ({
    id: s.id,
    title: s.title,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    gitBranch: s.gitBranch,
    entries: store.entries(s.id, false)
      .filter((e) => e.kind === 'prompt' && e.counted && !e.rewound)
      .map((e) => ({
        id: e.id,
        ts: e.ts,
        files: new Set(e.files.flatMap((f) => [f.displayPath, f.displayPath.split('/').pop() ?? f.displayPath])),
      })),
  }))
  return { commands, sessions }
}

function linkCommit(commit: GitCommitNews, index: SessionMatchIndex): GitCommitNews {
  const byId = new Map(index.sessions.map((s) => [s.id, s]))
  const subjectNeedle = commit.subject.slice(0, 28).toLowerCase()
  const hashNeedle = commit.shortHash.toLowerCase()

  // 1. Exact commit command output near the commit timestamp (ignores unrelated later `git log` commands).
  const cmdHits = index.commands.filter((c) => {
    if (!c.isCommitCmd) return false
    if (Math.abs(c.ts - commit.ts) > TWO_HOURS) return false
    return (hashNeedle.length >= 6 && c.lower.includes(hashNeedle))
      || (subjectNeedle.length >= 12 && c.command.toLowerCase().includes(subjectNeedle))
  }).sort((a, b) => Math.abs(a.ts - commit.ts) - Math.abs(b.ts - commit.ts))

  if (cmdHits[0]) {
    const hit = cmdHits[0]
    const s = byId.get(hit.session)
    return { ...commit, sessionId: hit.session, sessionTitle: s?.title ?? null, entryId: hit.entry }
  }

  // 2. Fallback requires active session time window AND at least one overlapping file.
  const commitFiles = new Set(commit.files.flatMap((f) => [f, f.split('/').pop() ?? f]))
  if (!commitFiles.size) return commit
  const candidates = index.sessions.filter((s) => commit.ts >= s.startedAt - 60_000 && commit.ts <= s.updatedAt + 15 * 60_000)
  let bestSession: (typeof candidates)[number] | null = null
  let bestEntry: { id: string; score: number } | null = null
  for (const s of candidates) {
    for (const e of s.entries) {
      if (e.ts > commit.ts + 2 * 60_000) continue
      let overlap = 0
      for (const f of commitFiles) {
        if (e.files.has(f)) overlap++
      }
      if (overlap === 0) continue
      const deltaMin = Math.abs(commit.ts - e.ts) / 60_000
      const score = overlap * 1000 - deltaMin
      if (!bestEntry || score > bestEntry.score) {
        bestEntry = { id: e.id, score }
        bestSession = s
      }
    }
  }
  if (!bestSession || !bestEntry) return commit
  return {
    ...commit,
    sessionId: bestSession.id,
    sessionTitle: bestSession.title,
    entryId: bestEntry.id,
  }
}

function parseTimestamp(iso: unknown): number {
  if (typeof iso !== 'string' || !iso) return 0
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : 0
}

function mapRawPr(raw: any): PullRequestNews {
  const createdAt = parseTimestamp(raw.createdAt)
  const updatedAt = parseTimestamp(raw.updatedAt)
  const mergedAt = parseTimestamp(raw.mergedAt) || null
  const state = raw.state === 'MERGED' || raw.state === 'CLOSED' ? raw.state : 'OPEN'
  const title = typeof raw.title === 'string' ? raw.title.trim() : `PR #${raw.number}`
  const body = typeof raw.body === 'string' ? raw.body.trim() : ''
  const rawCommits = Array.isArray(raw.commits) ? raw.commits : []
  const commits: GitCommitNews[] = rawCommits
    .map((c: any): GitCommitNews | null => {
      const hash = typeof c?.oid === 'string' ? c.oid : ''
      const subject = typeof c?.messageHeadline === 'string' ? c.messageHeadline.trim() : ''
      if (!hash || !subject) return null
      const cBody = typeof c?.messageBody === 'string' ? c.messageBody.trim() : ''
      const author = c?.authors?.[0]?.name || c?.authors?.[0]?.login || raw?.author?.login || ''
      return {
        hash,
        shortHash: hash.slice(0, 7),
        author,
        ts: parseTimestamp(c?.authoredDate) || mergedAt || updatedAt || createdAt,
        subject,
        body: cBody,
        kind: classifyChangeKind(subject, cBody),
        files: [],
        additions: 0,
        deletions: 0,
        prNumbers: [Number(raw.number)],
        sessionId: null,
        sessionTitle: null,
        entryId: null,
      }
    })
    .filter((c: GitCommitNews | null): c is GitCommitNews => c !== null)

  return {
    number: Number(raw.number),
    title,
    body,
    state,
    isDraft: Boolean(raw.isDraft),
    url: typeof raw.url === 'string' ? raw.url : '',
    author: raw.author?.login || raw.author?.name || '',
    headBranch: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    baseBranch: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    createdAt,
    updatedAt,
    mergedAt,
    ts: mergedAt || updatedAt || createdAt,
    kind: classifyChangeKind(title, body),
    mergeCommitHash: typeof raw.mergeCommit?.oid === 'string' ? raw.mergeCommit.oid : null,
    additions: Number(raw.additions) || 0,
    deletions: Number(raw.deletions) || 0,
    changedFiles: Number(raw.changedFiles) || 0,
    commits,
    sessionId: null,
    sessionTitle: null,
    entryId: null,
  }
}

function combineGitAndPrs(
  localCommits: GitCommitNews[],
  hasMore: boolean,
  cachedPrs: PullRequestNews[],
  index: SessionMatchIndex,
  fetchedAt: number | null,
  prError: string | null,
): ProjectNews {
  const linkedLocal = localCommits.map((c) => linkCommit(c, index))
  const localByHash = new Map(linkedLocal.map((c) => [c.hash, c]))
  const localByShort = new Map(linkedLocal.map((c) => [c.shortHash, c]))
  const claimedHashes = new Set<string>()
  const sessionById = new Map(index.sessions.map((s) => [s.id, s]))

  const prs = cachedPrs.map((pr) => {
    const mergedCommits: GitCommitNews[] = []
    const seenHash = new Set<string>()

    for (const prCommit of pr.commits) {
      const local = localByHash.get(prCommit.hash) ?? localByShort.get(prCommit.shortHash)
      const enriched = local ?? linkCommit(prCommit, index)
      if (!seenHash.has(enriched.hash)) {
        seenHash.add(enriched.hash)
        mergedCommits.push(enriched)
      }
      if (local) claimedHashes.add(local.hash)
    }

    if (pr.mergeCommitHash) {
      const mergeLocal = localByHash.get(pr.mergeCommitHash) ?? localByShort.get(pr.mergeCommitHash.slice(0, 7))
      if (mergeLocal) {
        claimedHashes.add(mergeLocal.hash)
        if (!seenHash.has(mergeLocal.hash) && !/^merge pull request #\d+/i.test(mergeLocal.subject)) {
          seenHash.add(mergeLocal.hash)
          mergedCommits.push(mergeLocal)
        }
      }
    }

    for (const local of linkedLocal) {
      if (local.prNumbers.includes(pr.number)) {
        claimedHashes.add(local.hash)
        if (!seenHash.has(local.hash)) {
          seenHash.add(local.hash)
          mergedCommits.push(local)
        }
      }
    }

    mergedCommits.sort((a, b) => b.ts - a.ts)

    // Pick PR session/request link atomically from a single high-confidence match.
    const commitLink = mergedCommits.find((c) => c.sessionId)
    const cmdPrHit = !commitLink
      ? index.commands.find((c) => c.isPrCmd && pr.url && c.lower.includes(pr.url.toLowerCase()))
      : undefined
    const branchSession = !commitLink && !cmdPrHit && pr.headBranch && !DEFAULT_BRANCHES.has(pr.headBranch)
      ? index.sessions.find((s) => s.gitBranch === pr.headBranch)
      : undefined

    const link = commitLink
      ? { sessionId: commitLink.sessionId, sessionTitle: commitLink.sessionTitle, entryId: commitLink.entryId }
      : cmdPrHit
        ? { sessionId: cmdPrHit.session, sessionTitle: sessionById.get(cmdPrHit.session)?.title ?? null, entryId: cmdPrHit.entry }
        : branchSession
          ? { sessionId: branchSession.id, sessionTitle: branchSession.title, entryId: null }
          : { sessionId: null, sessionTitle: null, entryId: null }

    return {
      ...pr,
      commits: mergedCommits,
      ...link,
    }
  }).sort((a, b) => b.ts - a.ts || b.number - a.number)

  const standaloneCommits = linkedLocal.filter((c) => !claimedHashes.has(c.hash))
  return {
    mode: 'git',
    isGitRepo: true,
    prs,
    commits: standaloneCommits,
    changes: [],
    hasMore,
    fetchedAt,
    prError,
  }
}

async function readGitCommits(cwd: string, limit: number, runners?: NewsRunners): Promise<{ isGit: boolean; head: string; commits: GitCommitNews[]; hasMore: boolean }> {
  const exec = runners?.exec ?? runCommand
  let head = ''
  try {
    head = (await exec('git', ['rev-parse', 'HEAD'], cwd, 3_000)).trim()
  } catch {
    try {
      await exec('git', ['rev-parse', '--is-inside-work-tree'], cwd, 3_000)
      return { isGit: true, head: 'EMPTY', commits: [], hasMore: false }
    } catch {
      return { isGit: false, head: '', commits: [], hasMore: false }
    }
  }
  try {
    const out = await exec('git', ['log', '-n', String(limit + 1), '--no-merges', '--date=unix', `--format=${LOG_FORMAT}`, '--numstat'], cwd, 8_000)
    const parsed = parseGitLog(out)
    return { isGit: true, head, commits: parsed.slice(0, limit), hasMore: parsed.length > limit }
  } catch {
    return { isGit: true, head, commits: [], hasMore: false }
  }
}

function formatGhError(error: unknown): string {
  const err = error as NodeJS.ErrnoException
  if (err?.code === 'ENOENT') return 'GitHub CLI (`gh`) is not installed. Showing local commits only.'
  const msg = (err?.message || '').trim()
  if (/not logged into any github|gh auth login|authentication/i.test(msg)) return 'Sign in with `gh auth login` to sync pull requests.'
  if (/not a git repository|none of the git remotes configured/i.test(msg)) return 'No GitHub remote found for this folder.'
  return msg.split('\n')[0] || 'Could not sync pull requests from GitHub.'
}

const newsCache = new Map<string, { key: string; value: ProjectNews }>()

/** Local commits + cached GitHub PRs (or session summary fallback for non-git folders). */
export async function projectNews(store: Store, project: ProjectSummary, runners?: NewsRunners, requestedLimit = DEFAULT_LIMIT): Promise<ProjectNews> {
  const limit = Math.max(20, Math.min(MAX_LIMIT, Math.trunc(requestedLimit)))
  if (!project.path || !existsSync(project.path)) {
    return { mode: 'sessions', isGitRepo: false, prs: [], commits: [], changes: whatsNew(store, project), hasMore: false, fetchedAt: null, prError: null }
  }
  const { isGit, head, commits, hasMore } = await readGitCommits(project.path, limit, runners)
  if (!isGit) {
    return { mode: 'sessions', isGitRepo: false, prs: [], commits: [], changes: whatsNew(store, project), hasMore: false, fetchedAt: null, prError: null }
  }
  const cached = store.projectPrs(project.id)
  const cacheKey = JSON.stringify([project.id, project.path, head, limit, project.updatedAt, project.sessions.length, cached?.fetchedAt ?? null, cached?.error ?? null, cached?.prs.length ?? 0])
  if (!runners?.exec) {
    const hit = newsCache.get(project.id)
    if (hit?.key === cacheKey) return hit.value
  }
  const index = buildSessionIndex(store, project)
  const value = combineGitAndPrs(commits, hasMore, cached?.prs ?? [], index, cached?.fetchedAt ?? null, cached?.error ?? null)
  if (!runners?.exec) newsCache.set(project.id, { key: cacheKey, value })
  return value
}

/** Fetches pull requests via `gh pr list`, caches them in SQLite, and returns refreshed ProjectNews. */
export async function syncProjectNews(store: Store, project: ProjectSummary, runners?: NewsRunners, requestedLimit = DEFAULT_LIMIT): Promise<ProjectNews> {
  const limit = Math.max(20, Math.min(MAX_LIMIT, Math.trunc(requestedLimit)))
  const exec = runners?.exec ?? runCommand
  if (!project.path || !existsSync(project.path)) {
    return { mode: 'sessions', isGitRepo: false, prs: [], commits: [], changes: whatsNew(store, project), hasMore: false, fetchedAt: null, prError: null }
  }
  const { isGit, head, commits, hasMore } = await readGitCommits(project.path, limit, runners)
  if (!isGit) {
    return { mode: 'sessions', isGitRepo: false, prs: [], commits: [], changes: whatsNew(store, project), hasMore: false, fetchedAt: null, prError: null }
  }

  let prs = store.projectPrs(project.id)?.prs ?? []
  let prError: string | null = null
  let fetchedAt: number | null
  try {
    const raw = await exec('gh', ['pr', 'list', '--state', 'all', '--limit', String(PR_LIMIT), '--json', PR_FIELDS], project.path, 15_000)
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) prs = parsed.map(mapRawPr)
    fetchedAt = store.saveProjectPrs(project.id, prs, null)
  } catch (error) {
    prError = formatGhError(error)
    fetchedAt = store.saveProjectPrs(project.id, prs, prError)
  }

  const index = buildSessionIndex(store, project)
  const value = combineGitAndPrs(commits, hasMore, prs, index, fetchedAt, prError)
  if (!runners?.exec) {
    const cacheKey = JSON.stringify([project.id, project.path, head, limit, project.updatedAt, project.sessions.length, fetchedAt, prError, prs.length])
    newsCache.set(project.id, { key: cacheKey, value })
  }
  return value
}
