import { ArchiveIcon, CheckIcon, TriangleAlertIcon } from 'lucide-react'
import { Spinner } from '@/components/ui/spinner'
import { Hint } from '@/components/hint'
import { cn } from '@/lib/utils'
import { ago } from '@/lib/format'
import type { SessionSummary } from '@shared/types'

export function LiveDot({ className }: { className?: string }) {
  return <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full bg-tone-ship animate-breathe', className)} />
}

export function SyncBadge({ session, className }: { session: SessionSummary; className?: string }) {
  const { icon, label, help } = {
    live: { icon: <LiveDot className="mx-[3px] self-center" />, label: 'Live', help: 'Active in the source app. New work appears here as it happens.' },
    synced: { icon: <CheckIcon />, label: 'Synced', help: `Matches the original transcript. Last synced ${ago(session.lastSyncedAt)}.` },
    syncing: { icon: <Spinner />, label: 'Syncing', help: 'Reading the latest changes.' },
    archived: { icon: <ArchiveIcon />, label: 'Saved copy', help: 'The source app no longer has the original transcript. Buildlog kept this copy.' },
    error: { icon: <TriangleAlertIcon />, label: 'Sync failed', help: session.syncError ?? 'The transcript could not be read.' },
  }[session.syncState]
  return (
    <Hint label={help} side="top">
      <span
        className={cn(
          'inline-flex items-baseline gap-1.5 text-xs whitespace-nowrap text-muted-foreground [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:self-center',
          session.syncState === 'live' && 'text-tone-ship',
          session.syncState === 'error' && 'text-destructive',
          className,
        )}
      >
        {icon}
        {label}
      </span>
    </Hint>
  )
}
