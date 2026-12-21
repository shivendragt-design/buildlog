import { MessageCircleIcon } from 'lucide-react'
import antigravity from '@/assets/antigravity.png'
import claudeMark from '@/assets/claude-mark.png'
import { cn } from '@/lib/utils'
import type { SessionApp } from '@shared/types'

/** The coding agent's own mark, on a transparent background. Claude's is a one-colour shape, filled with Claude's orange. */
export function AppLogo({ app, className }: { app: SessionApp; className?: string }) {
  if (app === 'chatgpt') return <MessageCircleIcon aria-hidden className={cn('size-3.5 shrink-0 text-(--provider-chatgpt)', className)} />
  if (app === 'claude') {
    const mask = `url(${claudeMark}) center / contain no-repeat`
    return <span aria-hidden className={cn('inline-block size-3.5 shrink-0 bg-(--provider-claude)', className)} style={{ mask, WebkitMask: mask }} />
  }
  return <img src={antigravity} alt="" aria-hidden draggable={false} className={cn('size-3.5 shrink-0 object-contain', className)} />
}
