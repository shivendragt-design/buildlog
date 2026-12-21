import { useEffect, useState, type ReactNode } from 'react'
import { CheckIcon, FolderPlusIcon, RefreshCwIcon, TriangleAlertIcon, XIcon, MinusIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldContent, FieldDescription, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ThemePicker } from '@/components/theme-picker'
import { bytes, count, middleTruncate } from '@/lib/format'
import { isPanelTheme, type ClaudeStatus, type DataInfo, type ProviderStatus, type SessionApp, type Settings, type SyncStatus } from '@shared/types'

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  settings: Settings | null
  onUpdate: (patch: Partial<Settings>) => void
  onAddRoot: () => void
  sync: SyncStatus | null
  claude: ClaudeStatus | null
  onCheckClaude: () => void
}

export function SettingsDialog({ open, onOpenChange, settings, onUpdate, onAddRoot, sync, claude, onCheckClaude }: SettingsDialogProps) {
  const [info, setInfo] = useState<DataInfo | null>(null)
  const [providers, setProviders] = useState<Partial<Record<'antigravity' | 'chatgpt', ProviderStatus | null>>>({})
  const [adding, setAdding] = useState(false)
  const [connecting, setConnecting] = useState<'antigravity' | 'chatgpt' | null>(null)
  const checkProviders = () => {
    setProviders({ antigravity: null, chatgpt: null })
    void window.buildlog.providerStatus('antigravity').then((s) => setProviders((p) => ({ ...p, antigravity: s })))
    void window.buildlog.providerStatus('chatgpt').then((s) => setProviders((p) => ({ ...p, chatgpt: s })))
  }
  const connect = async (agent: 'antigravity' | 'chatgpt') => {
    setConnecting(agent)
    try {
      const next = await window.buildlog.connectProvider(agent)
      setProviders((p) => ({ ...p, [agent]: next }))
      if (next.state === 'ready' && !enabled.includes(agent)) {
        onUpdate({ enabledProviders: [...enabled, agent] })
        setAdding(false)
      }
    } catch (e) {
      setProviders((p) => ({ ...p, [agent]: { agent, state: 'error', message: e instanceof Error ? e.message : 'Sign in failed.' } }))
    } finally {
      setConnecting(null)
    }
  }
  useEffect(() => {
    if (open) {
      void window.buildlog.getDataInfo().then(setInfo)
      setAdding(false)
      checkProviders()
    }
  }, [open])
  const [restoring, setRestoring] = useState(false)
  const restore = async () => {
    setRestoring(true)
    try {
      await window.buildlog.restoreDeleted()
      setInfo(await window.buildlog.getDataInfo())
    } finally {
      setRestoring(false)
    }
  }
  if (!settings) return null
  const enabled = settings.enabledProviders ?? []
  const toggle = (id: SessionApp) => {
    const active = enabled.includes(id)
    return <Button variant="outline" size="sm" disabled={!!connecting} onClick={() => {
      onUpdate({ enabledProviders: active ? enabled.filter(x => x !== id) : [...enabled, id] })
      setAdding(false)
    }}>{active ? 'Remove' : 'Add'}</Button>
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <DialogHeader className="px-5 pt-5 pb-4">
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription className="sr-only">Appearance, syncing, provider connections and data.</DialogDescription>
        </DialogHeader>
        <Separator />
        {/* The fade at the bottom stands in for a scrollbar, and goes away at the end. */}
        <div className="no-scrollbar min-h-0 flex-1 scroll-fade-b overflow-y-auto overscroll-contain">
          <Group>
            <FieldSet className="gap-2.5">
              <FieldLegend variant="label" className="mb-0">Appearance</FieldLegend>
              <ThemePicker theme={settings.theme} onChange={(theme) => onUpdate({ theme })} />
            </FieldSet>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Start page</FieldLabel>
                <FieldDescription>Which main view Buildlog opens on.</FieldDescription>
              </FieldContent>
              <ToggleGroup aria-label="Start page" variant="outline" size="sm" spacing={0} value={[settings.startPage ?? 'plans']} onValueChange={(v) => v[0] && onUpdate({ startPage: v[0] as 'plans' | 'sessions' })}>
                <ToggleGroupItem value="plans">Plans</ToggleGroupItem>
                <ToggleGroupItem value="sessions">All sessions</ToggleGroupItem>
              </ToggleGroup>
            </Field>
            {isPanelTheme(settings.theme) && (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="summary">Session summary</FieldLabel>
                  <FieldDescription>Shows a session’s numbers above its timeline.</FieldDescription>
                </FieldContent>
                <Switch id="summary" checked={settings.summary} onCheckedChange={(summary) => onUpdate({ summary })} />
              </Field>
            )}
          </Group>
          <Separator />
          <Group>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="auto-sync">Sync automatically</FieldLabel>
                <FieldDescription>
                  {!settings.autoSync ? 'Off. Sessions update only when you press Sync.' : sync?.mode === 'watching' ? `Watches for changes as they are written, and checks again every ${sync.pollSeconds} seconds.` : `File watching is not available here, so Buildlog checks every ${sync?.pollSeconds ?? 3} seconds.`}
                </FieldDescription>
              </FieldContent>
              <Switch id="auto-sync" checked={settings.autoSync} onCheckedChange={(autoSync) => onUpdate({ autoSync })} />
            </Field>
            <FieldSet className="gap-2">
              <div className="flex items-center justify-between">
                <FieldLegend variant="label" className="mb-0">Data folders</FieldLegend>
                <Button variant="ghost" size="xs" onClick={onAddRoot}><FolderPlusIcon data-icon="inline-start" />Add folder</Button>
              </div>
              <ul className="rounded-lg border">
                {sync?.roots.filter(root => root.source === 'Added by you' || (root.exists && (root.source === 'T3 Code' || enabled.includes(root.source.startsWith('Antigravity') ? 'antigravity' : 'claude')))).map((root) => {
                  const mine = settings.extraRoots.find((r) => r === root.path || r === `${root.path}/projects`)
                  return (
                    <li key={root.path} className="flex items-center gap-2 border-b px-2.5 py-2 last:border-b-0">
                      {root.exists ? <CheckIcon className="size-3.5 shrink-0 text-tone-ship" aria-label="Found" /> : root.source.startsWith('Antigravity') ? <MinusIcon className="size-3.5 shrink-0 text-subtle" aria-label="Not found" /> : <TriangleAlertIcon className="size-3.5 shrink-0 text-tone-fix" aria-label="Not found" />}
                      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={root.path}>{middleTruncate(root.path, 52)}</span>
                      <span className="shrink-0 text-xs text-subtle">{root.exists ? root.source : root.source.startsWith('Antigravity') ? `${root.source}, not used yet` : 'Not found'}</span>
                      {mine && <Button variant="ghost" size="icon-xs" aria-label={`Remove ${root.path}`} onClick={() => onUpdate({ extraRoots: settings.extraRoots.filter((r) => r !== mine) })}><XIcon /></Button>}
                    </li>
                  )
                })}
              </ul>
              {sync?.roots.some((root) => root.exists && root.source === 'T3 Code') && <p className="text-xs text-muted-foreground">Continue imported T3 Code conversations in T3 Code.</p>}
              {!!sync?.errors.length && <p className="text-sm text-destructive">{sync.errors[0]}</p>}
            </FieldSet>
          </Group>
          <Separator />
          <Group>
            <div className="flex items-center justify-between"><h3 className="font-medium">Providers</h3>
              {enabled.length < 3 && <Button size="sm" variant="outline" onClick={() => setAdding(!adding)}>{adding ? 'Done' : 'Add provider'}</Button>}
            </div>
            <p className="text-xs text-muted-foreground">Removing a provider hides its sessions and usage without deleting data or signing out.</p>
            {(adding || enabled.includes('claude')) && <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Claude Code</FieldLabel>
                <FieldDescription>
                  {!claude ? 'Checking the connection.' : claude.state === 'ready' ? `Connected. Version ${claude.version}${claude.account ? `, ${claude.account}` : ''}.` : claude.message} Used when you chat, generate documentation or ask a question.
                </FieldDescription>
              </FieldContent>
              <Button variant="outline" size="sm" onClick={onCheckClaude} disabled={!claude}>{claude ? <RefreshCwIcon data-icon="inline-start" /> : <Spinner data-icon="inline-start" />}Check again</Button>
              {toggle('claude')}
            </Field>}
            {(['antigravity', 'chatgpt'] as const).filter(id => adding || enabled.includes(id)).map((agent: Exclude<SessionApp, 'claude'>) => {
              const status = providers[agent]
              const label = agent === 'antigravity' ? 'Antigravity' : 'ChatGPT (Codex)'
              const busy = connecting === agent
              return (
                <Field key={agent} orientation="horizontal">
                  <FieldContent>
                    <FieldLabel>{label}</FieldLabel>
                    <FieldDescription>
                      {!status ? 'Checking the connection.' : status.state === 'ready' ? 'Connected and ready for chat and limit checks.' : status.message}
                    </FieldDescription>
                  </FieldContent>
                  <div className="flex shrink-0 items-center gap-2">
                    {status?.state === 'signed-out' && (
                      <Button size="sm" disabled={busy} onClick={() => void connect(agent)}>
                        {busy && <Spinner data-icon="inline-start" />}
                        {busy ? 'Signing in…' : 'Sign in'}
                      </Button>
                    )}
                    <Button variant="outline" size="sm" onClick={() => {
                      setProviders((p) => ({ ...p, [agent]: null }))
                      void window.buildlog.providerStatus(agent).then((s) => setProviders((p) => ({ ...p, [agent]: s })))
                    }} disabled={!status || busy}>
                      {status ? <RefreshCwIcon data-icon="inline-start" /> : <Spinner data-icon="inline-start" />}Check again
                    </Button>
                    {toggle(agent)}
                  </div>
                </Field>
              )
            })}
          </Group>
          <Separator />
          <Group>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel>Your data</FieldLabel>
                <FieldDescription>
                  {info && `${count(info.sessionCount, 'session')} and ${count(info.entryCount, 'request')} in a ${bytes(info.databaseBytes)} database on this computer. `}
                  Keys and passwords are removed on import where Buildlog recognises them. Nothing is uploaded, and your transcripts and projects are only ever read.
                </FieldDescription>
              </FieldContent>
              <Button variant="outline" size="sm" onClick={() => void window.buildlog.revealData()}>Show file</Button>
            </Field>
            {info && <p className="truncate font-mono text-xs text-subtle select-text" title={info.databasePath}>{info.databasePath}</p>}
            {!!info?.deletedCount && (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel>Deleted sessions</FieldLabel>
                  <FieldDescription>{count(info.deletedCount, 'session')} you deleted {info.deletedCount === 1 ? 'is' : 'are'} left out when syncing. Bring back reads all of them again, if the source still has them. Plans, stories, documentation and answers stay gone.</FieldDescription>
                </FieldContent>
                <Button variant="outline" size="sm" onClick={() => void restore()} disabled={restoring}>{restoring && <Spinner data-icon="inline-start" />}Bring back</Button>
              </Field>
            )}
          </Group>
        </div>
      </DialogContent>
    </Dialog>
  )
}

const Group = ({ children }: { children: ReactNode }) => <div className="flex flex-col gap-4 px-5 py-4">{children}</div>
