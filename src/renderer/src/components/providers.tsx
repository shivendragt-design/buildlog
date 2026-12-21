import { createContext, useContext, useEffect, useState } from 'react'
import { AGENTS, AGENT_NAMES, type AgentId } from '@shared/chat'
import type { ProjectSummary } from '@shared/types'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { AppLogo } from './app-logo'

export const EnabledProviders = createContext<readonly AgentId[]>([])
export const useEnabledProviders = () => useContext(EnabledProviders)

export function ProviderSetup({ projects, onSave }: { projects: ProjectSummary[] | null; onSave: (ids: AgentId[]) => void }) {
  const [installed, setInstalled] = useState<AgentId[]>()
  const [excluded, setExcluded] = useState<AgentId[]>([])
  useEffect(() => {
    let stopped = false
    void Promise.all(AGENTS.map(async id => {
      const status = await (id === 'claude' ? window.buildlog.getClaudeStatus() : window.buildlog.providerStatus(id)).catch(() => null)
      return status && status.state !== 'missing' && status.state !== 'error'
    })).then(found => { if (!stopped) setInstalled(AGENTS.filter((_, i) => found[i])) })
    return () => { stopped = true }
  }, [])
  const found = AGENTS.filter(id => installed?.includes(id) || projects?.some(p => p.sessions.some(s => s.agent === id)))
  const selected = found.filter(id => !excluded.includes(id))
  return (
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Choose your providers</DialogTitle>
          <DialogDescription>Buildlog checks for local tools and saved sessions. Change your selection or sign in later in Settings.</DialogDescription>
        </DialogHeader>
        {!installed ? <p>Checking providers…</p> : !found.length ? <p>No providers found. You can add one in Settings.</p> : found.map(id => (
          <label key={id} className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm">
            <input type="checkbox" checked={selected.includes(id)} onChange={e => setExcluded(e.target.checked ? excluded.filter(x => x !== id) : [...excluded, id])} />
            <AppLogo app={id} />{AGENT_NAMES[id]}
            <span className="ml-auto text-xs text-muted-foreground">{installed.includes(id) ? 'Installed' : 'Saved sessions'}</span>
          </label>
        ))}
        <Button disabled={!installed} onClick={() => onSave(selected)}>{selected.length ? 'Continue' : 'Continue without providers'}</Button>
      </DialogContent>
    </Dialog>
  )
}
