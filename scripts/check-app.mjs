// Opens the built app on an empty database, with a home folder that has no sessions, and makes sure its page comes up without an error.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { root } from './build.mjs'

const app = resolve(process.argv[2] ?? join(root, 'dist/native/Buildlog.app'))
const data = mkdtempSync(join(tmpdir(), 'buildlog-check-'))
mkdirSync(join(data, 'home'))
const script = join(data, 'check.js')
writeFileSync(script, `
  const errors = []
  addEventListener('error', (e) => errors.push(e.message))
  addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)))
  for (let i = 0; i < 100 && !document.querySelector('[data-slot=sidebar]'); i++) await new Promise((r) => setTimeout(r, 50))
  await new Promise((r) => setTimeout(r, 500))
  return { page: !!document.querySelector('[data-slot=sidebar]'), projects: (await window.buildlog.listProjects()).length, theme: (await window.buildlog.getSettings()).theme, errors }`)
const child = spawn(join(app, 'Contents/MacOS/Buildlog'), { env: { ...process.env, HOME: join(data, 'home'), CFFIXED_USER_HOME: join(data, 'home'), BUILDLOG_DATA_DIR: data, BUILDLOG_CHECK: script, BUILDLOG_CHECK_QUIT: '1' } })
let out = ''
child.stdout.on('data', (d) => (out += d))
child.stderr.on('data', (d) => (out += d))
const timer = setTimeout(() => child.kill(), 20_000)
child.on('exit', (code) => {
  clearTimeout(timer)
  rmSync(data, { recursive: true, force: true, maxRetries: 5 })
  const found = /^CHECK (.*)$/m.exec(out)
  const result = found && JSON.parse(found[1])
  const ok = code === 0 && result?.page && !result.errors.length
  console.log(ok ? 'The app opened and closed cleanly.' : 'The app did not open as it should.', out.trim())
  process.exit(ok ? 0 : 1)
})
