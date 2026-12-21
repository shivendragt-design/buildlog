import { execFile } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/db'
import { classifyChangeKind, parseGitLog, projectNews, syncProjectNews } from '../src/main/project-news'
import { SyncEngine } from '../src/main/sync/engine'
import { headline, read, whatsNew } from '../src/main/whats-new'
import { POTLUCK, savePotluck } from './potluck'
import { FakeTranscript, tempDir } from './transcript'

let dir: string
let root: string
let store: Store
let engine: SyncEngine

beforeEach(() => {
  dir = tempDir()
  root = join(dir, '.claude')
  store = new Store(join(dir, 'buildlog.db'))
  engine = new SyncEngine(store, { home: dir, env: {}, autoSync: false })
})
afterEach(() => {
  engine.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const news = async (path: string) => {
  await engine.scan()
  return whatsNew(store, store.projects().find((p) => p.id === path)!)
}
const lines = async (path: string) => (await news(path)).map((c) => `${c.kind}: ${c.text}`)

describe('what is new', () => {
  it('lists what changed across sessions, newest first, with a fork counted once', async () => {
    savePotluck(root)
    const all = await lines(POTLUCK)
    expect(all).toContain('removed: Drag and drop is gone, along with the library')
    expect(all).toContain('fixed: Dates are now parsed as Date objects before they are shown')
    expect(all).toContain('new: People now type a name when they add a dish')
    expect(all.join('\n')).not.toMatch(/Nothing was changed|capability URL|Reminders|online|deploy|tests pass/)
    expect(new Set(all).size).toBe(all.length)
  })

  it('leaves out questions, publishing, notes, tests, setup and the request Claude is still on', async () => {
    const t = new FakeTranscript('12121212-0000-4000-8000-000000000001', '/work/shop', new Date().toISOString())
    t.ask('What does this app do?')
    t.bash('A="/My Files"; du -sh "$A"; cat vercel.json')
    t.say('It is a shop. It now has new features.')
    t.ask('Add a cart')
    t.write('/work/shop/src/cart.ts', 'export const cart = []\n')
    t.say('Done. The shop now has a cart. Nothing is committed.')
    t.ask('commit this')
    t.bash('git commit -am "Add a cart"', '[main abc1234] Add a cart')
    t.say('Committed. The new cart is saved.')
    t.ask('publish it')
    t.bash('vercel --prod')
    t.say('The new cart is now on the live site.')
    t.ask('add to memory that I like short answers')
    t.write('/work/.claude/projects/-work-shop/memory/short.md', 'Short answers\n')
    t.bash("cd /work/.claude/projects/-work-shop/memory && cat >> MEMORY.md <<'E'\n- short\nE")
    t.say("I've saved a new note. No project files changed.")
    t.ask('add tests')
    t.write('/work/shop/tests/cart.test.ts', 'test()\n')
    t.say('Added new tests for the cart.')
    t.ask('Add a wishlist')
    t.write('/work/shop/src/wishlist.ts', 'export const wishlist = []\n')
    t.save(root)
    expect(await lines('/work/shop')).toEqual(['new: The shop now has a cart'])
  })

  it('keeps a feature that was published in the same request', async () => {
    const t = new FakeTranscript('12121212-0000-4000-8000-000000000003', '/work/shop')
    t.ask('Add a cart and deploy it')
    t.write('/work/shop/src/cart.ts', 'export const cart = []\n')
    t.bash('vercel --prod')
    t.say('The shop is deployed. You can now add things to a cart.')
    t.save(root)
    expect(await lines('/work/shop')).toEqual(['new: You can now add things to a cart'])
  })

  it('only calls the start of a project its first version', async () => {
    const big = (id: string, at: string, ask: string, say: string) => {
      const t = new FakeTranscript(id, '/work/shop', at)
      t.ask(ask)
      for (let n = 0; n < 12; n++) t.write(`/work/shop/src/${id.slice(0, 2)}-${n}.ts`, `${n}\n`)
      t.say(say)
      t.save(root)
    }
    big('12121212-0000-4000-8000-000000000005', '2026-03-02T10:00:00Z', 'Build a shop', 'It all works.')
    big('34343434-0000-4000-8000-000000000006', '2026-03-05T10:00:00Z', 'Add a cart', 'You can now add things to a cart.')
    expect(await lines('/work/shop')).toEqual(['new: You can now add things to a cart', 'new: The first version of shop'])
  })

  it('is empty for a project where nothing changed', async () => {
    const t = new FakeTranscript('12121212-0000-4000-8000-000000000002', '/work/quiet')
    t.ask('What is in here?')
    t.say('Nothing yet.')
    t.save(root)
    expect(await lines('/work/quiet')).toEqual([])
  })

  it('puts the points of a reply under the change', async () => {
    const t = new FakeTranscript('12121212-0000-4000-8000-000000000004', '/work/shop')
    t.ask('Animate the cart')
    t.write('/work/shop/src/cart.css', '.cart {}\n')
    t.say('All three animations are built and running at http://localhost:5199.\n\n| # | What moves | What to look for |\n| --- | --- | --- |\n| 1 | Opening the cart | It slides in from the right. |\n\n**More**\n- **Badge:** the number grows for a moment. I tested it twice.\n\n**What I checked**\n- The build is quick and it all works well.')
    t.save(root)
    expect(await news('/work/shop')).toMatchObject([{
      kind: 'design', text: 'Three animations',
      details: [{ title: 'Opening the cart', text: 'It slides in from the right.' }, { title: 'Badge', text: 'The number grows for a moment.' }],
    }])
  })
})

describe('finding the line that says what is new', () => {
  it('drops where the work stands and keeps what changed', () => {
    const line = (...said: string[]) => headline(said, [])
    expect(line('You can now select several boards, on localhost:5199.', 'Both passed testing there.')).toBe('You can now select several boards')
    expect(line('Tiles and Daylight are built and working, but not installed yet.')).toBe('Tiles and Daylight')
    expect(line("I've added a new Dots style to the equaliser.")).toBe('Added a new Dots style to the equaliser')
    expect(line('The Plan tab is now in your project, and a new version is built and tested.')).toBe('The Plan tab')
    expect(line('One general reader replaced 28 of the 30 site readers.', 'Two sites keep their own because they have no standard data.')).toBe('One general reader replaced 28 of the 30 site readers')
    expect(line('All seven animations are built.', 'One older issue turned up: undo can leave the canvas empty.')).toBe('Seven animations')
    expect(line('No project files changed.', 'Nothing is committed.', 'The second pull request is open.', 'All 98 tests pass.')).toBeNull()
  })

  it('skips the parts of a reply that are about checking and what comes next', () => {
    const { details } = read('It is ready.\n\n**What changed**\n- **Tabs:** they share the same left edge.\n\n**Good to know**\n- Refresh the page before you start.\n\n**Next**\n- Add a search box to the page.')
    expect(details).toEqual([{ title: 'Tabs', text: 'They share the same left edge.' }])
  })
})

describe('git commits and synced PRs in What is new', () => {
  it('parses git log commits with numstat files and classifies kinds accurately', () => {
    const raw = [
      '\x1eabc123def456789\x1fabc123d\x1fAlice\x1f1770000100\x1ffix: prevent nested transaction crash (#4)\x1fAvoid starting a second SQLite transaction.\n\nCloses #4\x1d10\t2\tsrc/main/db.ts',
      '\x1e999888777666555\x1f9998887\x1fAlice\x1f1770000000\x1fAdapt limit rings and widgets for all themes\x1f\x1d25\t4\tsrc/renderer/src/themes.css',
    ].join('\n')
    const commits = parseGitLog(raw)
    expect(commits).toHaveLength(2)
    expect(commits[0]).toMatchObject({
      shortHash: 'abc123d',
      kind: 'fixed',
      subject: 'fix: prevent nested transaction crash (#4)',
      additions: 10,
      deletions: 2,
      files: ['src/main/db.ts'],
      prNumbers: [4],
    })
    expect(commits[1]!.kind).toBe('design')
    expect(classifyChangeKind('Remove legacy electron builder config')).toBe('removed')
    expect(classifyChangeKind('Add unified Plans page with draft projects')).toBe('new')
    expect(classifyChangeKind('Add login button')).toBe('new')
    expect(classifyChangeKind('Speed up chart data loading')).toBe('new')
  })

  it('reads real git commits, groups PR commits on sync, links matching sessions, and falls back for non-git folders', async () => {
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    const execAsync = (file: string, args: string[], cwd: string) =>
      new Promise<string>((resolve, reject) => {
        execFile(file, args, { cwd }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)))
      })
    const git = (...args: string[]) => execAsync('git', args, repo)
    await git('init')
    await git('config', 'user.name', 'Test User')
    await git('config', 'user.email', 'test@example.com')

    writeFileSync(join(repo, 'src', 'app.ts'), 'export const v = 1\n')
    await git('add', 'src/app.ts')
    await git('commit', '-m', 'Add unified Plans main page', '-m', 'Combines open tasks across all projects.')
    const firstSha = (await git('rev-parse', 'HEAD')).trim()

    writeFileSync(join(repo, 'src', 'app.ts'), 'export const v = 2\n')
    await git('add', 'src/app.ts')
    await git('commit', '-m', 'Fix comma formatting to millions')

    const nonGit = new FakeTranscript('12121212-0000-4000-8000-000000000010', '/work/non-git-app')
    nonGit.ask('Add dark mode')
    nonGit.write('/work/non-git-app/src/theme.css', '.dark {}\n')
    nonGit.say('Added dark mode styling.')
    nonGit.save(root)

    const gitSession = new FakeTranscript('12121212-0000-4000-8000-000000000011', repo, new Date().toISOString())
    gitSession.ask('Implement the Plans page and commit it')
    gitSession.write(join(repo, 'src', 'app.ts'), 'export const v = 1\n')
    gitSession.bash('git commit -m "Add unified Plans main page"', `[main ${firstSha.slice(0, 7)}] Add unified Plans main page`)
    gitSession.say('Done.')
    gitSession.save(root)

    await engine.scan()
    const nonGitProj = store.projects().find((p) => p.id === '/work/non-git-app')!
    const fallback = await projectNews(store, nonGitProj)
    expect(fallback.mode).toBe('sessions')
    expect(fallback.isGitRepo).toBe(false)
    expect(fallback.changes.length).toBeGreaterThan(0)

    const gitProj = store.projects().find((p) => p.id === repo)!
    const localOnly = await projectNews(store, gitProj)
    expect(localOnly.mode).toBe('git')
    expect(localOnly.prs).toEqual([])
    expect(localOnly.commits).toHaveLength(2)
    expect(localOnly.commits[0]!.subject).toBe('Fix comma formatting to millions')
    expect(localOnly.commits[1]!.subject).toBe('Add unified Plans main page')
    expect(localOnly.commits[1]!.sessionId).toBe('12121212-0000-4000-8000-000000000011')
    expect(Boolean(localOnly.commits[1]!.entryId)).toBe(true)

    const fakePrs = [
      {
        number: 4,
        title: 'Unified Plans, PR sync & hourly usage widgets',
        body: 'Implements plans main page, theme widgets, and hourly bar charts.',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/example/repo/pull/4',
        author: { login: 'bhavya0911-AI' },
        headRefName: 'feature/plans',
        baseRefName: 'main',
        createdAt: '2026-12-20T10:00:00Z',
        updatedAt: '2026-12-20T12:00:00Z',
        mergedAt: null,
        mergeCommit: null,
        additions: 120,
        deletions: 15,
        changedFiles: 4,
        commits: [
          {
            oid: firstSha,
            messageHeadline: 'Add unified Plans main page',
            messageBody: '',
            authoredDate: '2026-12-20T11:00:00Z',
            authors: [{ login: 'bhavya0911-AI' }],
          },
        ],
      },
    ]

    const synced = await syncProjectNews(store, gitProj, {
      exec: async (file, args, cwd) => {
        if (file === 'gh') return JSON.stringify(fakePrs)
        return execAsync(file, args, cwd)
      },
    })
    expect(synced.prs).toHaveLength(1)
    expect(synced.prs[0]!.number).toBe(4)
    expect(synced.prs[0]!.commits.map((c) => c.hash)).toEqual([firstSha])
    expect(synced.prs[0]!.sessionId).toBe('12121212-0000-4000-8000-000000000011')
    // Commit grouped inside PR #4 is no longer duplicated in standalone commits; second commit stays standalone.
    expect(synced.commits.map((c) => c.subject)).toEqual(['Fix comma formatting to millions'])

    // Cached PRs survive subsequent projectNews() reads without invoking gh again.
    const cached = await projectNews(store, gitProj)
    expect(cached.prs).toHaveLength(1)
    expect(Boolean(cached.fetchedAt)).toBe(true)

    // Failed PR sync sets prError without fabricating a fresh synced timestamp.
    const badRepo = join(dir, 'repo-fail')
    mkdirSync(badRepo, { recursive: true })
    await execAsync('git', ['init'], badRepo)
    await execAsync('git', ['config', 'user.name', 'Test User'], badRepo)
    await execAsync('git', ['config', 'user.email', 'test@example.com'], badRepo)
    writeFileSync(join(badRepo, 'README.md'), 'hi\n')
    await execAsync('git', ['add', 'README.md'], badRepo)
    await execAsync('git', ['commit', '-m', 'Initial readme'], badRepo)
    const badHash = (await execAsync('git', ['rev-parse', '--short', 'HEAD'], badRepo)).trim()

    // An unrelated session running `git log` later must not steal commit attribution.
    const readerSession = new FakeTranscript('12121212-0000-4000-8000-000000000012', badRepo, new Date(Date.now() + 4 * 3_600_000).toISOString())
    readerSession.ask('inspect git log')
    readerSession.bash('git log -n 5', `${badHash} Initial readme`)
    readerSession.say('Checked.')
    readerSession.save(root)
    await engine.scan()

    const badProj = store.projects().find((p) => p.id === badRepo)!
    const failSync = await syncProjectNews(store, badProj, {
      exec: async (file, args, cwd) => {
        if (file === 'gh') throw new Error('gh auth login required')
        return execAsync(file, args, cwd)
      },
    })
    expect(failSync.fetchedAt).toBeNull()
    expect(Boolean(failSync.prError)).toBe(true)
    expect(failSync.commits[0]!.sessionId).toBeNull()
  })
})
