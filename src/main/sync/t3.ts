import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { codexSamples, type Sample } from '../t3-usage'
import { addTokens, NO_TOKENS } from '@shared/usage'
import { emptyState, type RawEntry } from '../transcript/parser'
import { findConversations, type Conversation } from './antigravity'
import type { Root } from './discover'

export function t3Root(home: string): Root {
  const path = join(home, '.t3', 'userdata', 'statev2.sqlite')
  return { path, exists: existsSync(path), source: 'T3 Code' }
}

interface Thread {
  thread: string
  provider: 'codex' | 'antigravity'
  title: string
  folder: string | null
  native: string | null
  updated: string
  bytes: number
  revision: string
}

export interface T3Conversation extends Conversation {
  t3: Thread
  samples: Sample[]
  transcript: boolean
}

// T3's live database uses WAL. Open read-only without immutable so recent turns are visible.
export function findT3(root: Root): T3Conversation[] {
  if (!root.exists) return []
  const db = new DatabaseSync(root.path, { readOnly: true })
  let rows: Thread[]
  let helpers: { thread: string; native: string }[] = []
  try {
    rows = db.prepare(`
      SELECT t.thread_id AS thread, r.provider, t.title,
        coalesce(nullif(json_extract(t.payload_json,'$.worktreePath'),''), p.workspace_root) AS folder,
        CASE WHEN count(distinct r.provider_thread_id) = 1
          THEN max(json_extract(pt.payload_json,'$.nativeThreadRef.nativeId')) END AS native,
        max(m.updated_at) AS updated, sum(length(cast(m.search_text as blob))) AS bytes,
        json_array(count(*), max(t.updated_at), max(r.completed_at), sum(m.streaming), max(m.updated_at)) AS revision
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id
      JOIN orchestration_v2_projection_messages m ON m.thread_id=t.thread_id AND m.run_id=r.run_id
      LEFT JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id=r.provider_thread_id
      LEFT JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND r.provider IN ('codex','antigravity')
        AND m.role IN ('user','assistant')
      GROUP BY t.thread_id,r.provider HAVING sum(m.role='user') > 0
    `).all() as unknown as Thread[]
    // Native Codex helpers may have usage but no user messages of their own.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='orchestration_v2_projection_subagents'").get()) {
      helpers = db.prepare(`
        SELECT a.thread_id AS thread, json_extract(p.payload_json,'$.nativeThreadRef.nativeId') AS native
        FROM orchestration_v2_projection_subagents a
        JOIN orchestration_v2_projection_provider_threads p ON p.thread_id=a.child_thread_id
        WHERE a.provider='codex' AND p.provider='codex' AND a.origin='provider_native'
      `).all() as unknown as typeof helpers
    }
  } finally {
    db.close()
  }

  // Only use native logs belonging to a surviving T3 thread. Deleted logs can remain on disk.
  const providers = join(dirname(root.path), 'providers', 'antigravity')
  const roots = existsSync(providers) ? readdirSync(providers, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ path: join(providers, entry.name, 'antigravity-acp'), exists: true, source: root.source })) : []
  const logs = new Map(findConversations(roots).map((file) => [file.id, file]))
  const usage = codexSamples(dirname(root.path))
  const owned = new Set(rows.map((row) => row.native))
  const extra = new Map<string, Sample[]>()
  for (const { thread, native } of helpers) {
    if (owned.has(native)) continue
    owned.add(native)
    extra.set(thread, [...(extra.get(thread) ?? []), ...(usage.get(native) ?? [])])
  }
  return rows.map((t3) => {
    const samples = t3.provider === 'codex'
      ? [...(usage.get(t3.native ?? '') ?? []), ...(extra.get(t3.thread) ?? [])].sort((a, b) => a.ts - b.ts)
      : []
    if (samples.length) t3.revision += JSON.stringify([samples.length, samples.at(-1)?.ts, samples.reduce((sum, item) => addTokens(sum, item.tokens), NO_TOKENS)])
    const log = t3.provider === 'antigravity' && t3.native ? logs.get(t3.native) : undefined
    const id = `t3:${t3.provider}:${t3.thread}`
    return { root: root.path, path: root.path, size: t3.bytes ?? 0, mtimeMs: Date.parse(t3.updated), ...log, id, t3, samples, transcript: !!log }
  })
}

interface Message {
  id: string
  run: string
  role: 'user' | 'assistant'
  text: string | null
  created: string
  updated: string
  status: string
  images: number
}

export function readT3(file: T3Conversation) {
  const db = new DatabaseSync(file.root, { readOnly: true })
  let messages: Message[]
  try {
    messages = db.prepare(`
      SELECT m.message_id AS id, m.run_id AS run, m.role, m.created_at AS created, m.updated_at AS updated,
        json_extract(m.payload_json,'$.text') AS text, r.status,
        (SELECT count(*) FROM json_each(m.payload_json,'$.attachments') WHERE json_extract(value,'$.type')='image') AS images
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_runs r ON m.thread_id=r.thread_id AND m.run_id=r.run_id
      WHERE m.thread_id=? AND r.provider=? AND m.role IN ('user','assistant')
      ORDER BY r.ordinal, m.created_at, m.rowid
    `).all(file.t3.thread, file.t3.provider) as unknown as Message[]
  } finally {
    db.close()
  }
  const entries: RawEntry[] = []
  const meta = emptyState().meta
  let run = ''
  for (const m of messages) {
    const ts = Date.parse(m.created)
    if (!Number.isFinite(ts)) continue
    const endTs = Date.parse(m.updated) || ts
    meta.startedAt ??= ts
    meta.updatedAt = Math.max(meta.updatedAt ?? 0, endTs)
    if (m.role === 'user') {
      run = m.run
      entries.push({
        id: m.id, seq: entries.length + 1, kind: 'prompt', ts, endTs, prompt: m.text ?? '', images: m.images,
        queued: false, rewound: false, interrupted: m.status === 'interrupted',
        failure: m.status === 'failed' ? 'T3 Code reported a failed turn.' : null, finished: m.status === 'completed',
        replies: 0, cwd: file.t3.folder, texts: [], recap: null, files: [], activities: [], decisions: [], tokens: NO_TOKENS, agents: {},
      })
    } else {
      const entry = entries.at(-1)
      if (!entry || run !== m.run || !m.text?.trim()) continue
      entry.texts.push({ ts, text: m.text, messageId: m.id })
      entry.replies++
      entry.endTs = Math.max(entry.endTs, endTs)
    }
  }
  // T3 samples carry response times, so attribute each to the latest preceding request.
  let index = -1
  for (const sample of file.samples) {
    while (index + 1 < entries.length && entries[index + 1]!.ts <= sample.ts) index++
    if (index >= 0) {
      entries[index]!.tokens = addTokens(entries[index]!.tokens, sample.tokens)
      if (sample.model && !entries[index]!.models?.includes(sample.model)) {
        entries[index]!.models = [...(entries[index]!.models ?? []), sample.model]
      }
    }
  }
  return { entries, meta, helper: false }
}
