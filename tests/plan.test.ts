import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { getSchema } from '@tiptap/core'
import { EditorState, TextSelection, type Command } from '@tiptap/pm/state'
import { describe, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { doneItems, highlighted, indentItem, moveBlock, moveTo, planExtensions, restoreDone, setDone, tickItem, tidy } from '../src/renderer/src/lib/plan-editor'
import { addTaskToDoc, EMPTY_PLAN, itemDetails, matchingTask, mergePlanDocs, planPicks, planRequest, planTasks, plainText, restoreDoneInDoc, toggleTaskInDoc, updateTaskInDoc, type PlanDoc, type PlanNode } from '../src/shared/plan'
import { redact } from '../src/shared/redact'
import { tempDir } from './transcript'

const schema = getSchema(planExtensions())
const p = (text = ''): PlanNode => ({ type: 'paragraph', ...(text && { content: [{ type: 'text', text }] }) })
const h = (text: string): PlanNode => ({ type: 'heading', attrs: { level: 1 }, content: p(text).content })
const item = (text: string, ...more: PlanNode[]): PlanNode => ({ type: 'taskItem', attrs: { checked: false }, content: [p(text), ...more] })
const ticked = (text: string, ...more: PlanNode[]): PlanNode => ({ ...item(text, ...more), attrs: { checked: true } })
const point = (text: string, ...more: PlanNode[]): PlanNode => ({ type: 'listItem', content: [p(text), ...more] })
const tasks = (...content: PlanNode[]): PlanNode => ({ type: 'taskList', content })
const bullets = (...content: PlanNode[]): PlanNode => ({ type: 'bulletList', content })
const doc = (...content: PlanNode[]): PlanDoc => ({ type: 'doc', content })

const open = (plan: PlanDoc) => EditorState.create({ doc: schema.nodeFromJSON(plan) })
/** Runs a command with the cursor in `text`, then tidies up as the editor does. */
function act(state: EditorState, text: string | null, command: Command): EditorState {
  if (text) {
    let at = -1
    state.doc.descendants((node, pos) => void (node.isText && node.text!.includes(text) && (at = pos + 1)))
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)))
  }
  command(state, (tr) => (state = state.apply(tr)))
  const fix = tidy(state, 1_000)
  const next = fix ? state.apply(fix) : state
  next.doc.check()
  return next
}
/** The page as indented lines. */
function lines(state: EditorState): string[] {
  const walk = (nodes: PlanNode[] = [], depth = 0): string[] => nodes.flatMap((n) => /List$/.test(n.type)
    ? n.content!.flatMap((i) => [`${'  '.repeat(depth)}${i.type === 'taskItem' ? (i.attrs!.checked ? '[x]' : '[ ]') : '-'} ${plainText(i.content![0]!)}`, ...walk(i.content!.slice(1), depth + 1)])
    : [`${'  '.repeat(depth)}${n.type === 'heading' ? '# ' : ''}${plainText(n)}`])
  return walk(state.doc.toJSON().content)
}
const finished = (state: EditorState) => doneItems(state.doc).map((d) => plainText(d.item.content![0]!))

describe('finishing items', () => {
  const start = () => open(doc(tasks(item('One'), item('Two', p('Why it matters'))), h('Later'), tasks(item('Three', tasks(item('Part'))))))

  it('moves a ticked item to Done with its details, date and heading', () => {
    let state = act(start(), 'Two', tickItem)
    state = act(state, 'Three', tickItem)
    expect(lines(state)).toEqual(['[ ] One', '# Later'])
    expect(finished(state)).toEqual(['Three', 'Two'])
    expect(doneItems(state.doc)[1]).toMatchObject({ at: 1_000, under: null })
    expect(doneItems(state.doc)[0]!.under).toBe('Later')
    expect(itemDetails(doneItems(state.doc)[1]!.item)).toBe('Why it matters')
  })

  it('keeps a ticked item in place when it sits inside another', () => {
    const state = act(start(), 'Part', tickItem)
    expect(lines(state)).toContain('  [x] Part')
    expect(finished(state)).toEqual([])
  })

  it('does not finish an item with nothing in it', () => {
    const state = open(doc(tasks(ticked('')), p()))
    expect(tidy(state)).toBeNull()
  })

  it('puts an item back under the heading it came from', () => {
    let state = act(start(), 'Three', tickItem)
    const [entry] = doneItems(state.doc)
    state = act(state, null, restoreDone(entry!.id))
    expect(lines(state)).toEqual(['[ ] One', '[ ] Two', '  Why it matters', '# Later', '[ ] Three', '  [ ] Part'])
    expect(finished(state)).toEqual([])
  })

  it('puts it at the end of the page when the heading is gone', () => {
    let state = act(open(doc(h('Old'), tasks(item('One')), p())), 'One', tickItem)
    state = state.apply(state.tr.delete(0, state.doc.firstChild!.nodeSize).insertText('Notes', 1))
    state = act(state, null, restoreDone(doneItems(state.doc)[0]!.id))
    expect(lines(state)).toEqual(['Notes', '[ ] One'])
  })

  it('brings back a deleted entry where it was', () => {
    let state = act(act(start(), 'One', tickItem), 'Two', tickItem)
    const done = doneItems(state.doc)
    state = act(state, null, setDone((now) => now.slice(1)))
    expect(finished(state)).toEqual(['One'])
    state = act(state, null, setDone((now) => now.toSpliced(0, 0, done[0]!)))
    expect(finished(state)).toEqual(['Two', 'One'])
  })
})

describe('arranging items', () => {
  it('moves an item within a list, over a heading and back', () => {
    let state = open(doc(tasks(item('One', p('Detail')), item('Two')), h('Later'), tasks(item('Three')), p()))
    state = act(state, 'One', moveBlock(1))
    expect(lines(state)).toEqual(['[ ] Two', '[ ] One', '  Detail', '# Later', '[ ] Three', ''])
    state = act(state, null, moveBlock(1))
    expect(lines(state)).toEqual(['[ ] Two', '# Later', '[ ] One', '  Detail', '[ ] Three', ''])
    expect(state.selection.$from.parent.textContent).toBe('One')
    state = act(state, null, moveBlock(-1))
    state = act(state, null, moveBlock(-1))
    state = act(state, null, moveBlock(-1))
    expect(lines(state)).toEqual(['[ ] One', '  Detail', '[ ] Two', '# Later', '[ ] Three', ''])
  })

  it('stops at both ends of the page', () => {
    const state = open(doc(tasks(item('Only')), p()))
    expect(lines(act(state, 'Only', moveBlock(-1)))).toEqual(['[ ] Only', ''])
    expect(lines(act(state, 'Only', moveBlock(1)))).toEqual(['[ ] Only', ''])
  })

  it('steps through a list of another kind one item at a time', () => {
    let state = open(doc(bullets(point('A'), point('B')), tasks(item('Task')), p('End'), p()))
    state = act(state, 'Task', moveBlock(-1))
    expect(lines(state)).toEqual(['- A', '[ ] Task', '- B', 'End', ''])
    state = act(state, null, moveBlock(-1))
    expect(lines(state)).toEqual(['[ ] Task', '- A', '- B', 'End', ''])
    expect(state.selection.$from.parent.textContent).toBe('Task')
    state = act(state, null, moveBlock(1))
    state = act(state, null, moveBlock(1))
    state = act(state, null, moveBlock(1))
    expect(lines(state)).toEqual(['- A', '- B', 'End', '[ ] Task', ''])
    expect(state.doc.childCount).toBe(4)
  })

  it('drops any piece into any gap without losing or repeating anything', () => {
    const start = open(doc(p('Top'), tasks(item('One', tasks(item('Sub'), item('Sub two'))), item('Two', p('Detail'))), h('Later'), bullets(point('Note'), point('Other')), p()))
    const pieces: number[] = []
    const gaps = new Set<number>()
    start.doc.descendants((node, pos, parent) => {
      const movable = /Item$/.test(node.type.name) || parent === start.doc && !/List$/.test(node.type.name)
      if (movable && node.textContent) pieces.push(pos)
      if (movable) gaps.add(pos).add(pos + (node.textContent ? node.nodeSize : 0))
    })
    const words = (state: EditorState) => lines(state).map((l) => l.replace(/^[\s#\-[\]x]+/, '')).filter(Boolean).sort()
    for (const from of pieces) for (const gap of gaps) {
      const size = start.doc.nodeAt(from)!.nodeSize
      if (gap > from && gap < from + size) continue
      const next = act(start, null, moveTo(from, gap))
      expect(words(next)).toEqual(words(start))
      expect(next.selection.$from.parent.textContent).toBe(start.doc.nodeAt(from)!.isTextblock ? start.doc.nodeAt(from)!.textContent : start.doc.nodeAt(from)!.firstChild!.textContent)
      if (gap === from || gap === from + size) expect(lines(next)).toEqual(lines(start))
    }
  })

  it('indents a bullet under the checkbox above it', () => {
    const state = act(open(doc(tasks(item('One')), bullets(point('Note'), point('Other')), p())), 'Note', indentItem)
    expect(lines(state)).toEqual(['[ ] One', '  - Note', '- Other', ''])
    expect(state.selection.$from.parent.textContent).toBe('Note')
  })

  it('joins lists that end up next to each other', () => {
    const state = act(open(doc(tasks(item('One')), tasks(item('Two')), p())), 'One', setDone((d) => d))
    expect(state.doc.childCount).toBe(2)
  })
})

describe('copying for Claude', () => {
  const plan = doc(
    tasks(item('Add a date filter'), item('Fix the empty state', p('Text wraps badly.'), tasks(item('Small windows', bullets(point('Under 400px'))), ticked('Large windows')))),
    h('Ideas'),
    bullets(point('Weekly summary')),
    p('Keep it simple.'),
    tasks(item('')),
    p(),
  )

  const all = (d: PlanDoc) => new Set(planPicks(d).map((x) => x.id))
  const request = (...ids: string[]) => planRequest('Potluck', plan, new Set(ids))

  it('lists everything still to do at every depth', () => {
    expect(planPicks(plan).map((x) => [x.id, x.depth, x.heading, x.title])).toEqual([
      ['0.0', 0, null, 'Add a date filter'], ['0.1', 0, null, 'Fix the empty state'], ['0.1.2.0', 1, null, 'Small windows'], ['0.1.2.0.1.0', 2, null, 'Under 400px'],
      ['2.0', 0, 'Ideas', 'Weekly summary'], ['3', 0, 'Ideas', 'Keep it simple.'],
    ])
  })

  it('writes a numbered request with details and headings', () => {
    expect(planRequest('Potluck', plan, all(plan))).toBe(
      'Please make these changes in Potluck.\n\n1. Add a date filter\n2. Fix the empty state\n   Text wraps badly.\n   - [ ] Small windows\n     - Under 400px\n\n## Ideas\n\n3. Weekly summary\n\nKeep it simple.\n')
  })

  it('copies an item without the parts inside it that were left out', () => {
    expect(request('0.1')).toBe('Please make this change in Potluck.\n\nFix the empty state\nText wraps badly.\n')
  })

  it('names the item a picked part belongs to, without its details', () => {
    expect(request('0.1.2.0')).toBe('Please make this change in Potluck.\n\n### Fix the empty state\n\nSmall windows\n')
    expect(request('0.0', '0.1.2.0.1.0')).toBe('Please make these changes in Potluck.\n\n1. Add a date filter\n\n### Fix the empty state, Small windows\n\n2. Under 400px\n')
  })

  it('keeps the place of a part whose parent was left out in between', () => {
    expect(request('0.1', '0.1.2.0.1.0')).toBe('Please make this change in Potluck.\n\nFix the empty state\nText wraps badly.\n- Small windows\n  - Under 400px\n')
  })

  it('copies plain writing on its own', () => {
    expect(request('3')).toBe('Here are my notes on Potluck.\n\nKeep it simple.\n')
  })

  it('leaves out keys that were typed into the plan', () => {
    const secret = doc(tasks(item('Use sk-ant-api03-abcdefghijklmnopqrstuvwx for this')))
    expect(redact(planRequest('Potluck', secret, all(secret)))).not.toContain('abcdefghijklmnop')
  })

  it('takes only the lines that are highlighted', () => {
    const state = open(plan)
    const at = (text: string) => {
      let found = -1
      state.doc.descendants((node, pos) => void (node.isText && node.text === text && (found = pos)))
      return found
    }
    const pick = (from: number, to: number) => highlighted(state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to))), planPicks(plan))
    expect(pick(at('Small windows') + 2, at('Small windows') + 5)).toEqual(['0.1.2.0'])
    expect(pick(at('Text wraps badly.'), at('Text wraps badly.') + 4)).toEqual(['0.1'])
    expect(pick(at('Add a date filter') + 4, at('Small windows') + 3)).toEqual(['0.0', '0.1', '0.1.2.0'])
    // Ending right before the first letter of a line does not count, and neither do a cursor, a heading or finished parts.
    expect(pick(at('Add a date filter'), at('Fix the empty state'))).toEqual(['0.0'])
    expect(pick(at('Small windows') + 2, at('Small windows') + 2)).toEqual([])
    expect(pick(at('Ideas'), at('Ideas') + 5)).toEqual([])
    expect(pick(at('Weekly summary'), at('Keep it simple.') + 4)).toEqual(['2.0', '3'])
  })
})

it('tracks an edited task across shifted positions and refuses ambiguous matches', () => {
  const original = planTasks(doc(tasks(item('A'), item('B'), item('C'))))[1]!
  expect(matchingTask(planTasks(doc(tasks(item('B'), item('C')))), original)?.id).toBe('0.0')
  expect(matchingTask(planTasks(doc(tasks(item('B'), item('B')))), original)).toBe(undefined)
  expect(matchingTask(planTasks(doc(tasks(item('A'), item('C')))), original)).toBe(undefined)
})

it('keeps one plan per project in the local database', () => {
  const dir = tempDir()
  const path = join(dir, 'plans.db')
  let store = new Store(path)
  expect(store.plan('/a')).toBeNull()
  store.savePlan('/a', doc(p('Newer')), null)
  expect(() => store.savePlan('/a', EMPTY_PLAN, null)).toThrow()
  expect(() => store.savePlan('/a', EMPTY_PLAN, doc(p('Older')))).toThrow()
  expect(plainText(store.plan('/a')!)).toBe('Newer')
  store.savePlan('/a', doc(p('First')))
  store.savePlan('/a', { ...doc(p('Second')), attrs: { done: [{ id: 'x', at: 1, under: null, item: item('Old') }] } })
  store.savePlan('/b', doc(p('Other')))
  store.close()
  store = new Store(path)
  expect(plainText(store.plan('/a')!)).toBe('Second')
  expect(store.plan('/a')!.attrs!.done).toHaveLength(1)
  expect(plainText(store.plan('/b')!)).toBe('Other')
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('combined Plans page helpers and draft mapping', () => {
  it('adds, updates, toggles to done, and restores tasks in PlanDoc JSON', () => {
    let d = addTaskToDoc(EMPTY_PLAN, 'Build invoice PDF', 'Export via WebKit')
    let tasks = planTasks(d)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ title: 'Build invoice PDF', details: 'Export via WebKit', checked: false })

    d = updateTaskInDoc(d, tasks[0]!.id, 'Build invoice PDF v2', 'With tax line')
    tasks = planTasks(d)
    expect(tasks[0]).toMatchObject({ title: 'Build invoice PDF v2', details: 'With tax line' })

    d = toggleTaskInDoc(d, tasks[0]!.id, 1000, 'done-1')
    expect(planTasks(d)).toEqual([])
    expect(d.attrs?.done).toHaveLength(1)

    d = restoreDoneInDoc(d, 'done-1')
    expect(planTasks(d).map((t) => t.title)).toEqual(['Build invoice PDF v2'])
    expect(d.attrs?.done).toEqual([])
  })

  it('creates draft project plans and maps them onto real folders with existing-plan merge', () => {
    const dir = tempDir()
    const store = new Store(join(dir, 'plans.db'))
    expect(store.settings().startPage).toBe('plans')

    const draft = store.createDraftPlan('draft:1', 'Invoice App', addTaskToDoc(EMPTY_PLAN, 'Draft task'))
    expect(draft).toMatchObject({ projectId: 'draft:1', projectName: 'Invoice App', mapped: false })
    expect(store.plans()).toHaveLength(1)

    store.savePlan('/work/existing', addTaskToDoc(EMPTY_PLAN, 'Existing task'))
    const mapped = store.mapPlanProject('draft:1', '/work/existing')
    expect(mapped.mapped).toBe(true)
    expect(mapped.projectId).toBe('/work/existing')
    expect(planTasks(mapped.doc).map((t) => t.title)).toEqual(['Existing task', 'Draft task'])
    expect(store.plan('draft:1')).toBeNull()
    expect(mergePlanDocs(null, draft.doc)).toEqual(draft.doc)

    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps concurrent edits, nested lists, rich marks, and single-item undo intact', () => {
    let d: PlanDoc = {
      type: 'doc',
      content: [{
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Task A' }] }] },
          {
            type: 'taskItem', attrs: { checked: false },
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Task B' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Important', marks: [{ type: 'bold' }] }] },
              { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Subtask B1' }] }] }] },
            ],
          },
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Task C' }] }] },
        ],
      }],
    }
    const b = planTasks(d).find((t) => t.title === 'Task B')!
    expect(b.details).toBe('**Important**')

    // Task A finishes while Task B is being edited at its old position (0.1).
    d = toggleTaskInDoc(d, '0.0', 2000, 'done-a')
    d = addTaskToDoc(d, 'Task D')
    d = updateTaskInDoc(d, b.id, 'Task B edited', b.details, b.title)
    expect(planTasks(d).map((t) => t.title)).toEqual(['Task B edited', 'Subtask B1', 'Task C', 'Task D'])
    expect(planTasks(d)[0]!.details).toBe('**Important**')

    // Undo restores only Task A without discarding Task B edit or Task D.
    d = restoreDoneInDoc(d, 'done-a')
    expect(planTasks(d).map((t) => t.title)).toEqual(['Task B edited', 'Subtask B1', 'Task C', 'Task D', 'Task A'])
  })
})
