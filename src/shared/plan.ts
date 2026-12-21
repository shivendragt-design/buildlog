/** A piece of a plan, in the shape the editor saves it. */
export interface PlanNode {
  type: string
  attrs?: Record<string, unknown>
  content?: PlanNode[]
  text?: string
  marks?: { type: string; attrs?: Record<string, unknown> }[]
}

/** A finished item. It keeps its details, and the heading it sat under so it can go back there. */
export interface DoneItem {
  id: string
  at: number
  under: string | null
  item: PlanNode
}

export interface PlanDoc extends PlanNode {
  type: 'doc'
  attrs?: { done?: DoneItem[] }
}

/** Something that can be picked to copy: an item at any depth, or a stretch of plain writing. */
export interface PlanPick {
  /** Its position at every level: "0.1" is the second item of the first block, "0.1.2.0" the first item of a list inside it. */
  id: string
  kind: 'item' | 'note'
  /** 0 for an item directly on the page. */
  depth: number
  heading: string | null
  title: string
}

const LISTS = ['taskList', 'bulletList', 'orderedList']

export function plainText(node: PlanNode): string {
  if (node.type === 'hardBreak') return ' '
  return node.text ?? (node.content ?? []).map(plainText).join(node.content?.some((n) => n.content) ? ' ' : '')
}

function inline(nodes: PlanNode[] = []): string {
  return nodes.map((node) => {
    if (node.type === 'hardBreak') return '\n'
    let text = node.text ?? ''
    if (!text.trim()) return text
    const marks = new Map((node.marks ?? []).map((m) => [m.type, m.attrs]))
    if (marks.has('code')) text = `\`${text}\``
    if (marks.has('bold')) text = `**${text}**`
    if (marks.has('italic')) text = `*${text}*`
    if (marks.has('strike')) text = `~~${text}~~`
    const href = marks.get('link')?.href
    return typeof href === 'string' && href !== node.text ? `[${text}](${href})` : text
  }).join('')
}

const indent = (text: string, by: string) => text.replace(/\n(?=[^\n])/g, `\n${by}`)

export function blockMarkdown(node: PlanNode): string {
  switch (node.type) {
    case 'paragraph': return inline(node.content)
    case 'heading': return `## ${inline(node.content)}`
    case 'codeBlock': return `\`\`\`${node.attrs?.language ?? ''}\n${plainText(node)}\n\`\`\``
    case 'blockquote': return `> ${indent((node.content ?? []).map(blockMarkdown).join('\n\n'), '> ')}`
    case 'horizontalRule': return '---'
    case 'taskList': return (node.content ?? []).map((item) => `- [${item.attrs?.checked ? 'x' : ' '}] ${indent(itemMarkdown(item), '  ')}`).join('\n')
    case 'bulletList': return (node.content ?? []).map((item) => `- ${indent(itemMarkdown(item), '  ')}`).join('\n')
    case 'orderedList': return (node.content ?? []).map((item, i) => `${Number(node.attrs?.start ?? 1) + i}. ${indent(itemMarkdown(item), '   ')}`).join('\n')
    default: return inline(node.content)
  }
}

const filled = (nodes: PlanNode[] = []) => nodes.filter((n) => n.type === 'horizontalRule' || plainText(n).trim())
/** An item's own line, then its details directly below. */
export const itemMarkdown = (item: PlanNode) => filled(item.content).map(blockMarkdown).join('\n')
export const itemTitle = (item: PlanNode) => plainText(filled(item.content)[0] ?? { type: 'paragraph' }).replace(/\s+/g, ' ').trim()
export const itemDetails = (item: PlanNode) => filled(item.content).slice(1).map(blockMarkdown).join('\n\n')
/** Only the task's own note paragraphs (excludes nested sub-lists so edits do not duplicate children). */
export const itemNote = (item: PlanNode) => filled(item.content).slice(1).filter((n) => !LISTS.includes(n.type)).map(blockMarkdown).join('\n\n')

/** The items of a list that are still to do, with the path to each. */
const openItems = (list: PlanNode, path: string) =>
  (list.content ?? []).map((item, i) => ({ item, id: `${path}.${i}` })).filter(({ item }) => !item.attrs?.checked && itemTitle(item))
const listsIn = (item: PlanNode, path: string) => (item.content ?? []).map((node, i) => ({ node, path: `${path}.${i}` })).filter(({ node }) => LISTS.includes(node.type))

/** Everything still to do, in page order. Items come before the ones inside them. */
export function planPicks(doc: PlanNode): PlanPick[] {
  const picks: PlanPick[] = []
  let heading: string | null = null
  const addList = (list: PlanNode, path: string, depth: number) => {
    for (const { item, id } of openItems(list, path)) {
      picks.push({ id, kind: 'item', depth, heading, title: itemTitle(item) })
      for (const { node, path: inner } of listsIn(item, id)) addList(node, inner, depth + 1)
    }
  }
  ;(doc.content ?? []).forEach((block, b) => {
    if (block.type === 'heading') heading = plainText(block).trim() || null
    else if (LISTS.includes(block.type)) addList(block, `${b}`, 0)
    else if (plainText(block).trim()) picks.push({ id: `${b}`, kind: 'note', depth: 0, heading, title: plainText(block).replace(/\s+/g, ' ').trim() })
  })
  return picks
}

/**
 * The picked parts as a request that reads well when pasted into Claude Code. Details always come along with their
 * item. When an item is picked without the one it sits in, that one's title is kept as a heading for context.
 */
export function planRequest(project: string, doc: PlanNode, picked: ReadonlySet<string>): string {
  const parts: { heading: string | null; within: string; text: string; note: boolean }[] = []
  let heading: string | null = null

  const hasPick = (item: PlanNode, id: string): boolean =>
    picked.has(id) || listsIn(item, id).some(({ node, path }) => openItems(node, path).some((inner) => hasPick(inner.item, inner.id)))
  const write = (item: PlanNode, id: string): string =>
    (item.content ?? []).flatMap((node, i) => {
      if (LISTS.includes(node.type)) {
        const inner = openItems(node, `${id}.${i}`).filter((x) => hasPick(x.item, x.id))
        return inner.map((x) => `- ${node.type === 'taskList' && picked.has(x.id) ? '[ ] ' : ''}${indent(write(x.item, x.id), '  ')}`)
      }
      // Without its own tick, an item is only here to say where the ones inside it belong.
      return plainText(node).trim() && (i === 0 || picked.has(id)) ? [blockMarkdown(node)] : []
    }).join('\n')
  const collect = (list: PlanNode, path: string, within: string[]) => {
    for (const { item, id } of openItems(list, path)) {
      if (picked.has(id)) parts.push({ heading, within: within.join(', '), text: write(item, id), note: false })
      else for (const { node, path: inner } of listsIn(item, id)) collect(node, inner, [...within, itemTitle(item)])
    }
  }
  ;(doc.content ?? []).forEach((block, b) => {
    if (block.type === 'heading') heading = plainText(block).trim() || null
    else if (LISTS.includes(block.type)) collect(block, `${b}`, [])
    else if (picked.has(`${b}`)) parts.push({ heading, within: '', text: blockMarkdown(block), note: true })
  })

  const items = parts.filter((p) => !p.note).length
  const out = [items === 0 ? `Here are my notes on ${project}.` : items === 1 ? `Please make this change in ${project}.` : `Please make these changes in ${project}.`]
  let n = 0
  let last: (typeof parts)[number] | null = null
  for (const part of parts) {
    const moved = part.heading !== (last?.heading ?? null)
    if (moved && part.heading && parts.length > 1) out.push(`## ${part.heading}`)
    if (part.within && (moved || part.within !== last?.within)) out.push(`### ${part.within}`)
    const lead = part.note || items === 1 ? '' : `${++n}. `
    const text = lead + indent(part.text, ' '.repeat(lead.length))
    const follows = last && lead && !last.note && !moved && part.within === last.within
    if (follows) out[out.length - 1] += `\n${text}`
    else out.push(text)
    last = part
  }
  return `${out.join('\n\n')}\n`
}

/* ----------------------------------------------------- cross-project plan ops */

export const EMPTY_PLAN: PlanDoc = {
  type: 'doc',
  content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] }] }, { type: 'paragraph' }],
}

export interface PlanTaskItem {
  id: string
  heading: string | null
  within: string[]
  title: string
  details: string
  depth: number
  checked: boolean
}

// Checkbox paths shift when siblings move to Done. Never guess between duplicates.
export function matchingTask(tasks: PlanTaskItem[], original: PlanTaskItem): PlanTaskItem | undefined {
  const matches = tasks.filter((t) => t.title === original.title && t.details === original.details &&
    t.checked === original.checked && t.heading === original.heading && t.depth === original.depth &&
    JSON.stringify(t.within) === JSON.stringify(original.within))
  return matches.length === 1 ? matches[0] : undefined
}

const cloneDoc = (doc: PlanDoc): PlanDoc => JSON.parse(JSON.stringify(doc)) as PlanDoc
const nonEmptyNode = (n: PlanNode) => n.type === 'horizontalRule' || plainText(n).trim().length > 0

/** Every checkbox item in the plan, preserving heading and nesting context. */
export function planTasks(doc: PlanNode): PlanTaskItem[] {
  const tasks: PlanTaskItem[] = []
  let heading: string | null = null
  const walkList = (list: PlanNode, path: string, depth: number, within: string[]) => {
    (list.content ?? []).forEach((item, i) => {
      const id = `${path}.${i}`
      const title = itemTitle(item)
      if (list.type === 'taskList' && title) {
        tasks.push({ id, heading, within, title, details: itemNote(item), depth, checked: item.attrs?.checked === true })
      }
      const nextWithin = title ? [...within, title] : within
      for (const { node, path: inner } of listsIn(item, id)) walkList(node, inner, depth + 1, nextWithin)
    })
  }
  ;(doc.content ?? []).forEach((block, b) => {
    if (block.type === 'heading') heading = plainText(block).trim() || null
    else if (LISTS.includes(block.type)) walkList(block, `${b}`, 0, [])
  })
  return tasks
}

const makeTaskNode = (title: string, details?: string): PlanNode => ({
  type: 'taskItem',
  attrs: { checked: false },
  content: [
    { type: 'paragraph', content: title ? [{ type: 'text', text: title }] : [] },
    ...(details?.trim() ? details.trim().split(/\n\n+/).map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })) : []),
  ],
})

/** Toggles a checkbox item in `PlanDoc`. Top-level checked tasks move to `doc.attrs.done` like TipTap `tidy()`. */
export function toggleTaskInDoc(doc: PlanDoc, pickId: string, now = Date.now(), doneId = `${now}-${Math.random().toString(36).slice(2, 8)}`): PlanDoc {
  const next = cloneDoc(doc)
  const parts = pickId.split('.').map(Number)
  if (!parts.length || parts.some((n) => !Number.isInteger(n) || n < 0)) return next

  const blocks = (next.content ??= [])
  if (parts.length === 2) {
    const [bIdx, itemIdx] = parts as [number, number]
    const list = blocks[bIdx]
    const item = list?.content?.[itemIdx]
    if (!list || list.type !== 'taskList' || !item || !itemTitle(item)) return next
    let heading: string | null = null
    for (let i = 0; i < bIdx; i++) if (blocks[i]?.type === 'heading') heading = plainText(blocks[i]!).trim() || null
    const finished: DoneItem = { id: doneId, at: now, under: heading, item: { ...item, attrs: { ...item.attrs, checked: true } } }
    list.content!.splice(itemIdx, 1)
    if (!list.content!.length) blocks.splice(bIdx, 1)
    next.attrs = { ...next.attrs, done: [finished, ...(next.attrs?.done ?? [])] }
    return next
  }

  let cursor: PlanNode | undefined = next
  for (const idx of parts) cursor = cursor?.content?.[idx]
  if (cursor && cursor.type === 'taskItem') cursor.attrs = { ...cursor.attrs, checked: !cursor.attrs?.checked }
  return next
}

/** Restores a finished item back under its heading (or end of doc), matching `restoreDone`. */
export function restoreDoneInDoc(doc: PlanDoc, doneId: string): PlanDoc {
  const next = cloneDoc(doc)
  const done = next.attrs?.done ?? []
  const at = done.findIndex((d) => d.id === doneId)
  if (at === -1) return next
  const entry = done[at]!
  const restored: PlanNode = { ...entry.item, attrs: { ...entry.item.attrs, checked: false } }
  const blocks = (next.content ??= [])
  const start = entry.under === null ? -1 : blocks.findIndex((b) => b.type === 'heading' && plainText(b).trim() === entry.under)
  const missing = entry.under !== null && start === -1
  const nextHead = missing ? -1 : blocks.findIndex((b, i) => i > start && b.type === 'heading')
  const sliceEnd = nextHead === -1 ? blocks.length : nextHead
  const sliceStart = missing ? 0 : start + 1
  let listIdx = -1
  for (let i = sliceEnd - 1; i >= sliceStart; i--) {
    if (blocks[i]?.type === 'taskList') { listIdx = i; break }
  }
  if (listIdx !== -1) blocks[listIdx]!.content = [...(blocks[listIdx]!.content ?? []), restored]
  else {
    let insertAt = start >= 0 && !missing ? start + 1 : 0
    for (let i = sliceEnd - 1; i >= sliceStart; i--) {
      if (nonEmptyNode(blocks[i]!)) { insertAt = i + 1; break }
    }
    blocks.splice(insertAt, 0, { type: 'taskList', content: [restored] })
  }
  next.attrs = { ...next.attrs, done: done.filter((d) => d.id !== doneId) }
  return next
}

/** Appends a new task to the matching heading's taskList (or creates/appends to the end taskList). */
export function addTaskToDoc(doc: PlanDoc, title: string, details?: string, heading?: string | null): PlanDoc {
  const clean = title.trim()
  if (!clean) return doc
  const next = cloneDoc(doc)
  const blocks = (next.content ??= [])
  const node = makeTaskNode(clean, details)
  // Drop placeholder empty initial taskItem if the doc only has a single blank checkbox.
  if (blocks.length >= 1 && blocks[0]?.type === 'taskList' && blocks[0].content?.length === 1 && !itemTitle(blocks[0].content[0]!)) {
    blocks[0].content = [node]
    return next
  }
  let from = 0
  let to = blocks.length
  if (heading) {
    const start = blocks.findIndex((b) => b.type === 'heading' && plainText(b).trim() === heading)
    if (start !== -1) {
      from = start + 1
      const end = blocks.findIndex((b, i) => i > start && b.type === 'heading')
      if (end !== -1) to = end
    }
  }
  for (let i = to - 1; i >= from; i--) {
    if (blocks[i]?.type === 'taskList') {
      blocks[i]!.content = [...(blocks[i]!.content ?? []), node]
      return next
    }
  }
  blocks.splice(to, 0, { type: 'taskList', content: [node] })
  return next
}

/** Updates a task item's title and details while keeping untouched formatting and nested lists intact. */
export function updateTaskInDoc(doc: PlanDoc, pickId: string, title: string, details?: string, expectedTitle?: string): PlanDoc {
  const clean = title.trim()
  if (!clean) return doc
  const next = cloneDoc(doc)
  const atPath = (path: string): PlanNode | undefined => {
    let cur: PlanNode | undefined = next
    for (const idx of path.split('.').map(Number)) cur = cur?.content?.[idx]
    return cur
  }
  let targetId = pickId
  let cursor = atPath(targetId)
  if (expectedTitle && (!cursor || cursor.type !== 'taskItem' || itemTitle(cursor) !== expectedTitle)) {
    const match = planTasks(next).find((t) => !t.checked && t.title === expectedTitle)
    if (!match) return doc
    targetId = match.id
    cursor = atPath(targetId)
  }
  if (!cursor || !cursor.content) return doc
  const oldTitle = itemTitle(cursor)
  const oldNote = itemNote(cursor)
  const cleanDetails = (details ?? '').trim()
  if (clean === oldTitle && cleanDetails === oldNote) return doc

  const nonEmpty = filled(cursor.content)
  const titleNode = clean === oldTitle && nonEmpty[0] ? nonEmpty[0] : { type: 'paragraph', content: [{ type: 'text', text: clean }] }
  const noteNodes: PlanNode[] = cleanDetails === oldNote
    ? nonEmpty.slice(1).filter((n) => !LISTS.includes(n.type))
    : cleanDetails
      ? cleanDetails.split(/\n\n+/).map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] }))
      : []
  const nested = cursor.content.filter((n) => LISTS.includes(n.type))
  cursor.content = [titleNode, ...noteNodes, ...nested]
  return next
}

/** Combines an existing target project plan with a draft project plan when mapping to a folder. */
export function mergePlanDocs(target: PlanDoc | null, draft: PlanDoc): PlanDoc {
  if (!target) return cloneDoc(draft)
  const out = cloneDoc(target)
  const blocks = (out.content ??= [])
  const draftBlocks = (draft.content ?? []).filter((b) => {
    if (b.type === 'taskList') return (b.content ?? []).some((item) => itemTitle(item) || listsIn(item, '').length > 0)
    return nonEmptyNode(b)
  })
  // Remove single empty placeholder taskList on target before appending draft items.
  if (blocks.length >= 1 && blocks[0]?.type === 'taskList' && blocks[0].content?.length === 1 && !itemTitle(blocks[0].content[0]!)) {
    blocks.splice(0, 1)
  }
  for (const b of draftBlocks) {
    const last = blocks.at(-1)
    if (last && b.type === 'taskList' && last.type === 'taskList') last.content = [...(last.content ?? []), ...(b.content ?? [])]
    else blocks.push(JSON.parse(JSON.stringify(b)) as PlanNode)
  }
  if (!blocks.length) blocks.push(...EMPTY_PLAN.content!)
  const done = [...(draft.attrs?.done ?? []), ...(out.attrs?.done ?? [])]
  if (done.length) out.attrs = { ...out.attrs, done }
  return out
}
