import { useCallback, useEffect, useRef, useState } from 'react'
import { baseTheme, type ClaudeStatus, type EntryDetail, type EntrySummary, type ProjectNews, type ProjectPlan, type ProjectSummary, type Settings, type SyncStatus } from '@shared/types'

import { whileVisible } from '@/lib/visible'

const api = window.buildlog

/** Re-renders on an interval so "5 min ago" and the live marker stay true. */
export function useTick(ms: number): void {
  const [, tick] = useState(0)
  useEffect(() => {
    return whileVisible(() => tick((n) => n + 1), ms)
  }, [ms])
}

export function useProjects() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Goes up with every move. An answer asked for before one still has the old order, so it is skipped.
  const moves = useRef(0)
  const reload = useRef(() => {})
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const load = () => {
      const asked = moves.current
      return api.listProjects().then(
        (next) => {
          if (stopped || asked !== moves.current) return
          setProjects(next)
          setError(null)
        },
        (e: Error) => !stopped && setError(e.message),
      )
    }
    reload.current = () => void load()
    void load()
    // During an import many sessions change at once. Refresh at most five times a second.
    const off = api.onChanged(() => {
      timer ??= setTimeout(() => {
        timer = null
        void load()
      }, 200)
    })
    const slow = whileVisible(() => void load(), 20_000)
    return () => {
      stopped = true
      off()
      slow()
      if (timer) clearTimeout(timer)
    }
  }, [])
  /** Shows the new order at once, then saves it. `project` is null for the list of projects itself. */
  const arrange = useCallback(async (project: string | null, ids: string[]) => {
    const sort = <T extends { id: string }>(list: T[]) => (ids.length ? [...list].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)) : list)
    moves.current++
    setProjects((list) => list && (project === null ? sort(list) : list.map((p) => (p.id === project ? { ...p, sessions: sort(p.sessions) } : p))))
    try {
      await api.arrange(project, ids)
    } finally {
      moves.current++
      reload.current()
    }
  }, [])
  /** Updates a project or session name at once, then saves it locally. */
  const rename = useCallback(async (kind: 'project' | 'session', id: string, name: string) => {
    moves.current++
    setProjects((list) => list && list.map((p) => (kind === 'project'
      ? (p.id === id ? { ...p, name, sessions: p.sessions.map((s) => ({ ...s, projectName: name })) } : p)
      : { ...p, sessions: p.sessions.map((s) => (s.id === id ? { ...s, title: name, titleSource: 'custom' } : s)) })))
    try {
      await (kind === 'project' ? api.renameProject(id, name) : api.renameSession(id, name))
    } finally {
      moves.current++
      reload.current()
    }
  }, [])
  return { projects, error, arrange, rename }
}

export function usePlans() {
  const [plans, setPlans] = useState<ProjectPlan[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    const load = () =>
      api.getPlans().then(
        (next) => !stopped && (setPlans(next), setError(null)),
        (e: Error) => !stopped && setError(e.message),
      )
    void load()
    const offPlan = api.onPlanChanged((event) => {
      setPlans((current) => {
        if (!current) { void load(); return current }
        if (event.removed) return current.filter((p) => p.projectId !== event.projectId)
        const idx = current.findIndex((p) => p.projectId === event.projectId)
        if (idx === -1 || !event.doc) { void load(); return current }
        return current.map((p, i) => (i === idx ? { ...p, doc: event.doc!, updatedAt: event.updatedAt ?? p.updatedAt } : p))
      })
    })
    // Session token updates do not change project plans or names.
    const offChanged = api.onChanged((ids) => { if (!ids.length) void load() })
    return () => {
      stopped = true
      offPlan()
      offChanged()
    }
  }, [])
  return { plans, error }
}

export function useEntries(sessionId: string) {
  const [state, setState] = useState<{ id: string; entries: EntrySummary[] | null; error: string | null }>({ id: sessionId, entries: null, error: null })
  useEffect(() => {
    let stopped = false
    const load = () =>
      api.listEntries(sessionId).then(
        (entries) => !stopped && setState({ id: sessionId, entries, error: null }),
        (e: Error) => !stopped && setState((s) => ({ id: sessionId, entries: s.id === sessionId ? s.entries : null, error: e.message })),
      )
    void load()
    const off = api.onChanged((ids) => {
      if (ids.includes(sessionId)) void load()
    })
    const slow = whileVisible(() => void load(), 20_000)
    return () => {
      stopped = true
      off()
      slow()
    }
  }, [sessionId])
  return state.id === sessionId ? state : { id: sessionId, entries: null, error: null }
}

/** Keyed by project on the page, so it never has to switch from one to another. */
export function useWhatsNew(projectId: string) {
  const [limit, setLimit] = useState(120)
  const [state, setState] = useState<{ id: string; data: ProjectNews | null; error: string | null }>({ id: projectId, data: null, error: null })
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    setLimit(120)
  }, [projectId])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const load = () =>
      api.getWhatsNew(projectId, limit).then(
        (data) => !stopped && setState({ id: projectId, data, error: null }),
        (e: Error) => !stopped && setState((s) => ({ id: projectId, data: s.id === projectId ? s.data : null, error: e.message })),
      )
    void load()
    const off = api.onChanged(() => {
      timer ??= setTimeout(() => {
        timer = null
        void load()
      }, 1_000)
    })
    const slow = whileVisible(() => void load(), 20_000)
    return () => {
      stopped = true
      off()
      slow()
      if (timer) clearTimeout(timer)
    }
  }, [projectId, limit])

  const sync = async () => {
    setSyncing(true)
    try {
      const next = await api.syncWhatsNew(projectId, limit)
      setState({ id: projectId, data: next, error: null })
    } catch (e) {
      setState((s) => ({ id: projectId, data: s.id === projectId ? s.data : null, error: (e as Error).message }))
    } finally {
      setSyncing(false)
    }
  }

  const active = state.id === projectId ? state : { data: null, error: null }
  return { news: active.data, error: active.error, syncing, sync, loadMore: () => setLimit((n) => Math.min(600, n + 120)) }
}

export function useProjectData<T>(projectId: string, fetchData: (id: string) => Promise<T>) {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null })
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const load = () =>
      fetchData(projectId).then(
        (data) => !stopped && setState({ data, error: null }),
        (e: Error) => !stopped && setState((s) => ({ ...s, error: e.message })),
      )
    void load()
    // A live session changes many times a minute. Once a second is plenty here.
    const off = api.onChanged(() => {
      timer ??= setTimeout(() => {
        timer = null
        void load()
      }, 1_000)
    })
    const slow = whileVisible(() => void load(), 20_000)
    return () => {
      stopped = true
      off()
      slow()
      if (timer) clearTimeout(timer)
    }
  }, [projectId, fetchData])
  return state
}

/** Details load when a request is opened, and again when the request itself changes. */
export function useEntryDetail(sessionId: string, entryId: string, revision: string): EntryDetail | null | 'error' {
  const [detail, setDetail] = useState<EntryDetail | null | 'error'>(null)
  useEffect(() => {
    let stopped = false
    api.getEntry(sessionId, entryId).then(
      (next) => !stopped && setDetail(next ?? 'error'),
      () => !stopped && setDetail('error'),
    )
    return () => {
      stopped = true
    }
  }, [sessionId, entryId, revision])
  return detail
}

export function useSyncStatus(): SyncStatus | null {
  const [status, setStatus] = useState<SyncStatus | null>(null)
  useEffect(() => {
    void api.getSyncStatus().then((s) => setStatus((current) => current ?? s))
    return api.onSyncStatus(setStatus)
  }, [])
  return status
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null)
  useEffect(() => {
    void api.getSettings().then(setSettings)
  }, [])
  const update = useCallback(async (patch: Partial<Settings>) => setSettings(await api.updateSettings(patch)), [])
  const addRoot = useCallback(async () => {
    const next = await api.addRoot()
    if (next) setSettings(next)
  }, [])
  /** Settings saved elsewhere, such as the chat's mode and model. */
  const remember = useCallback((patch: Partial<Settings>) => setSettings((s) => s && { ...s, ...patch }), [])
  return { settings, update, addRoot, remember }
}

export function useTheme(theme: Settings['theme'] | undefined): void {
  useEffect(() => {
    if (!theme) return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const base = baseTheme(theme)
    document.documentElement.dataset.theme = theme
    const apply = () => document.documentElement.classList.toggle('dark', base === 'dark' || (base === 'system' && media.matches))
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])
}

export function useClaude() {
  const [status, setStatus] = useState<ClaudeStatus | null>(null)
  const check = useCallback(async (refresh = false) => {
    setStatus(null)
    setStatus(await api.getClaudeStatus(refresh))
  }, [])
  useEffect(() => {
    void check()
  }, [check])
  return { status, check }
}
