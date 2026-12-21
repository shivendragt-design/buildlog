import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { useKept } from '@/hooks/use-kept'
import { firstLines } from '@/lib/lines'
import { whole } from '@/lib/format'
import { cn } from '@/lib/utils'

interface Line {
  kind: 'hunk' | 'add' | 'remove' | 'same'
  old: number | null
  now: number | null
  text: string
}

function parse(patch: string): Line[] {
  let old = 0
  let now = 0
  return patch.split('\n').map((raw): Line => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      old = Number(hunk[1])
      now = Number(hunk[2])
      return { kind: 'hunk', old: null, now: null, text: '' }
    }
    if (raw[0] === '+') return { kind: 'add', old: null, now: now++, text: raw.slice(1) }
    if (raw[0] === '-') return { kind: 'remove', old: old++, now: null, text: raw.slice(1) }
    return { kind: 'same', old: old++, now: now++, text: raw.slice(1) }
  })
}

const FIRST = 120

export function DiffView({ id = '', patch, truncated }: { id?: number | string; patch: string; truncated: boolean }) {
  const [all, setAll] = useKept(`diff:${id}`)
  // Only the lines on the page are taken apart.
  const { head, total } = useMemo(() => firstLines(patch, FIRST), [patch])
  const shown = useMemo(() => parse(all ? patch : head), [all, patch, head])
  return (
    <div className="overflow-hidden rounded-lg border bg-background">
      <div className="max-h-[28rem] overflow-auto [scrollbar-width:thin]">
        <table className="w-full border-collapse font-mono text-xs leading-5">
          <tbody>
            {shown.map((line, i) =>
              line.kind === 'hunk' ? (
                i > 0 && (
                  <tr key={i} aria-hidden>
                    <td colSpan={4} className="h-5 bg-muted/60 text-center text-subtle select-none">…</td>
                  </tr>
                )
              ) : (
                <tr key={i} className={cn(line.kind === 'add' && 'bg-added-soft', line.kind === 'remove' && 'bg-removed-soft')}>
                  <td className="w-px min-w-9 pr-1 pl-2 text-right align-top text-2xs leading-5 text-subtle tabular-nums select-none">{line.old}</td>
                  <td className="w-px min-w-9 pr-2 text-right align-top text-2xs leading-5 text-subtle tabular-nums select-none">{line.now}</td>
                  <td className={cn('w-4 align-top select-none', line.kind === 'add' && 'text-added', line.kind === 'remove' && 'text-removed')}>
                    {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ''}
                  </td>
                  <td className="pr-3 whitespace-pre">{line.text || ' '}</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {(total > FIRST || truncated) && (
        <div className="flex items-center gap-3 border-t px-2 py-1 text-xs text-subtle">
          {total > FIRST && (
            <Button variant="ghost" size="xs" onClick={() => setAll(!all)}>
              {all ? 'Show less' : `Show all ${whole(total)} lines`}
            </Button>
          )}
          {truncated && <span className="px-1">This change was very large, so only the first part was kept.</span>}
        </div>
      )}
    </div>
  )
}
