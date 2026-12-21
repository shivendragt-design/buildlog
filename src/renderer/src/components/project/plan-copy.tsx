import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/components/ui/toast'
import { count, whole } from '@/lib/format'
import { planPicks, planRequest, type PlanNode } from '@shared/plan'
import { redactWithCount } from '@shared/redact'

export async function copyForClaude(project: string, doc: PlanNode, picked: ReadonlySet<string>): Promise<boolean> {
  const { text, count: secrets } = redactWithCount(planRequest(project, doc, picked))
  try {
    await navigator.clipboard.writeText(text)
    toast.add({ title: `${count(picked.size, 'item')} copied`, description: secrets ? `Paste into any coding agent. ${count(secrets, 'key or password', 'keys or passwords')} left out.` : 'Paste into any coding agent.', type: 'success' })
    return true
  } catch {
    toast.add({ title: 'That could not be copied', description: 'Click the window and try again.', type: 'error' })
    return false
  }
}

/** Mounted each time it opens, so it always starts from the page as it is now, with nothing picked. */
export function PlanCopy({ project, doc, onClose }: { project: string; doc: PlanNode; onClose: () => void }) {
  const [picks] = useState(() => planPicks(doc))
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const within = (id: string) => picks.filter((p) => p.id.startsWith(`${id}.`))

  /** An item brings along everything inside it. Those can then be left out one by one. */
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked)
    for (const one of [id, ...within(id).map((p) => p.id)]) {
      if (on) next.add(one)
      else next.delete(one)
    }
    setPicked(next)
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[30rem]">
        <DialogHeader>
          <DialogTitle>Copy for Agent</DialogTitle>
          <DialogDescription>Pick what to work on next. Only that is copied, with its details, as a request you can paste into any coding agent.</DialogDescription>
        </DialogHeader>
        <div className="min-w-0">
          <label className="flex items-center gap-3 border-b px-2 pb-2 text-sm text-muted-foreground">
            <Checkbox checked={picked.size === picks.length} indeterminate={picked.size > 0 && picked.size < picks.length} onCheckedChange={(on) => setPicked(new Set(on ? picks.map((p) => p.id) : []))} />
            <span className="tabular-nums">{whole(picked.size)} of {whole(picks.length)} picked</span>
          </label>
          <div className="scroll-area -mr-2 max-h-[min(22rem,50vh)] pt-1 pr-2">
            {picks.map((pick, i) => (
              <div key={pick.id}>
                {pick.heading && pick.heading !== picks[i - 1]?.heading && <h3 className="truncate px-2 pt-3 pb-1 text-sm font-medium">{pick.heading}</h3>}
                <label className="flex items-start gap-3 rounded-md px-2 py-1.5 transition-colors duration-100 hover:bg-muted/60" style={{ marginLeft: `${Math.min(pick.depth, 4) * 1.75}rem` }}>
                  <Checkbox className="mt-[3px]" checked={picked.has(pick.id)} indeterminate={!picked.has(pick.id) && within(pick.id).some((p) => picked.has(p.id))} onCheckedChange={(on) => toggle(pick.id, on)} />
                  <span title={pick.title} className="line-clamp-2 min-w-0 flex-1 wrap-break-word">{pick.title}</span>
                </label>
              </div>
            ))}
          </div>
        </div>
        <DialogFooter className="px-3 py-2.5">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!picked.size} onClick={() => void copyForClaude(project, doc, picked).then((ok) => ok && onClose())}>{picked.size ? `Copy ${count(picked.size, 'item')}` : 'Copy'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
