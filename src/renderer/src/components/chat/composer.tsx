import { useEffect, useRef, useState } from 'react'
import { ArrowUpIcon, ChevronDownIcon, ImageIcon, PlusIcon, SquareIcon, XIcon } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group'
import { toast } from '@/components/ui/toast'
import { Hint } from '@/components/hint'
import { IMAGE_COUNT, IMAGE_LIMIT, IMAGE_TYPES, PROVIDER_MODES, type AgentId, type ChatImage, type ChatMode, type ChatModel, type ChatOptions } from '@shared/chat'

export const MODES = PROVIDER_MODES.claude

interface ComposerProps {
  agent?: AgentId
  claude?: boolean
  options: ChatOptions
  models: ChatModel[]
  onOptions: (options: ChatOptions) => void
  running: boolean
  waiting?: boolean
  draft: string
  onDraft: (text: string) => void
  onSend: (text: string, images: ChatImage[]) => void
  onStop: () => void
  placeholder: string
  note: React.ReactNode
  rows?: number
  /** Beside the send button. */
  meter?: React.ReactNode
}

function readImage(file: File): Promise<ChatImage> {
  return new Promise((done, fail) => {
    if (!IMAGE_TYPES.includes(file.type as ChatImage['mediaType'])) return fail(new Error(`${file.name} is not a PNG, JPEG, GIF or WebP image.`))
    if (file.size > IMAGE_LIMIT) return fail(new Error(`${file.name} is larger than 5 MB.`))
    const reader = new FileReader()
    reader.onload = () => done({ name: file.name || 'Pasted image', mediaType: file.type as ChatImage['mediaType'], data: String(reader.result).replace(/^data:[^,]*,/, '') })
    reader.onerror = () => fail(new Error(`${file.name} could not be read.`))
    reader.readAsDataURL(file)
  })
}

export function Composer({ agent, claude = agent ? agent === 'claude' : true, options, models, onOptions, running, waiting, draft, onDraft, onSend, onStop, placeholder, note, rows = 1, meter }: ComposerProps) {
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [images, setImages] = useState<ChatImage[]>([])
  useEffect(() => {
    if (draft) input.current?.focus()
  }, [draft])

  const attach = async (files: File[]) => {
    const room = IMAGE_COUNT - images.length
    if (files.length > room) toast.add({ title: `Attach up to ${IMAGE_COUNT} images at a time`, type: 'error' })
    const read = await Promise.allSettled(files.slice(0, room).map(readImage))
    for (const r of read) if (r.status === 'rejected') toast.add({ title: 'That image was not attached', description: r.reason instanceof Error ? r.reason.message : undefined, type: 'error' })
    const added = read.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    if (added.length) setImages((list) => [...list, ...added].slice(0, IMAGE_COUNT))
  }
  const submit = () => {
    if (!draft.trim() || running) return
    onSend(draft.trim(), images)
    setImages([])
  }
  const who: AgentId = agent ?? (claude ? 'claude' : 'chatgpt')
  const modes = PROVIDER_MODES[who]
  const model = models.find((m) => m.id === options.model)
  const efforts = model?.efforts
  const effort = efforts?.find((e) => e.id === options.effort) ?? (model?.defaultEffort ? efforts?.find((e) => e.id === model.defaultEffort) : undefined) ?? efforts?.[0]

  return (
    <form onSubmit={(e) => { e.preventDefault(); submit() }}>
      <InputGroup>
        {images.length > 0 && (
          <InputGroupAddon align="block-start" className="flex-wrap">
            {images.map((image, i) => (
              <span key={`${i}:${image.name}`} className="inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border bg-background pr-1 pl-2 text-xs font-normal text-foreground">
                <ImageIcon className="size-3.5 shrink-0 text-subtle" /><span className="truncate">{image.name}</span>
                <button type="button" aria-label={`Remove ${image.name}`} onClick={() => setImages(images.filter((_, j) => j !== i))} className="grid size-5 shrink-0 place-items-center rounded-sm text-subtle outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><XIcon className="size-3" /></button>
              </span>
            ))}
          </InputGroupAddon>
        )}
        <InputGroupTextarea ref={input} autoFocus rows={rows} value={draft} aria-label="Your message" placeholder={placeholder} className="max-h-56 min-h-10 text-base" style={rows > 1 ? { minHeight: '5.25rem' } : undefined}
          onChange={(e) => onDraft(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
            if (!claude || !files.length) return
            e.preventDefault()
            void attach(files)
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            submit()
          }} />
        <InputGroupAddon align="block-end" className="gap-1">
          {claude && <>
          <input ref={picker} type="file" hidden multiple accept={IMAGE_TYPES.join(',')} onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = '' }} />
          <Hint label="Attach images" side="top"><InputGroupButton size="icon-xs" aria-label="Attach images" onClick={() => picker.current?.click()}><PlusIcon /></InputGroupButton></Hint>
          </>}
          <Pick label="Mode" value={options.mode} shown={modes.find(([id]) => id === options.mode)?.[1] ?? modes.at(-1)![1]} options={modes.map(([id, name, help]) => [id, name, help])} onChange={(mode) => onOptions({ ...options, mode: mode as ChatMode })} />
          <Pick label="Model" value={options.model} shown={model?.name ?? options.model} options={models.map((m) => [m.id, m.name, m.description])} onChange={(id) => {
            const next = models.find((m) => m.id === id)
            const nextEfforts = next?.efforts
            const kept = options.effort && nextEfforts?.some((e) => e.id === options.effort) ? options.effort : next?.defaultEffort ?? nextEfforts?.[0]?.id
            onOptions({ ...options, model: id, ...(kept && { effort: kept }) })
          }} />
          {efforts && effort && (
            <Pick label="Reasoning" value={effort.id} shown={effort.name} options={efforts.map((e) => [e.id, e.name, e.description])} onChange={(id) => onOptions({ ...options, effort: id })} />
          )}
          <span className="flex-1" />
          {meter}
          {running ? (
            <Hint label="Stop response" side="top"><InputGroupButton size="icon-xs" variant="outline" aria-label={waiting ? 'Stop response' : 'Stop'} onClick={onStop}><SquareIcon className="size-2.5! fill-current" /></InputGroupButton></Hint>
          ) : (
            <InputGroupButton type="submit" size="icon-xs" variant="default" aria-label="Send" aria-disabled={!draft.trim()} className="aria-disabled:opacity-40"><ArrowUpIcon /></InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
      <p className="truncate px-1 pt-2 text-xs text-subtle">{note}</p>
    </form>
  )
}

function Pick({ label, value, shown, options, onChange }: { label: string; value: string; shown: string; options: [string, string, string][]; onChange: (value: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<InputGroupButton aria-label={`${label}: ${shown}`} className="font-normal text-muted-foreground" />}>{shown}<ChevronDownIcon className="size-3! text-subtle" /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-84">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as string)}>
            {options.map(([id, name, help]) => (
              <DropdownMenuRadioItem key={id} value={id} closeOnClick className="items-start"><span className="flex flex-col"><span>{name}</span>{help && <span className="text-xs text-muted-foreground">{help}</span>}</span></DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
