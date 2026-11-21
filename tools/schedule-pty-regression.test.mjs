import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { isDue, scheduledAt } = require('../electron/core/schedule-next.cjs')

function loadFixture(file, modules) {
  const module = { exports: {} }
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  new Function('require', 'module', source)((id) => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected fixture dependency: ${id}`)
    return modules[id]
  }, module)
  return module.exports
}

test('定时列表与执行器使用同一个到期时间', () => {
  const now = Date.now()
  const item = { id: 'fixture', enabled: true, lastRunAt: now - 360_000, when: { type: 'interval', minutes: 5 } }
  assert.equal(scheduledAt(item, now), now - 60_000)
  assert.equal(isDue(item, now), true)
  assert.equal(scheduledAt({ ...item, enabled: false }, now), 0)
  const handlers = new Map()
  loadFixture('../electron/handlers/schedules.cjs', {
    '../core/schedule-store.cjs': { list: () => [item], get: () => item },
    '../core/schedule-next.cjs': require('../electron/core/schedule-next.cjs'),
    '../core/schedule-grant.cjs': {},
    '../core/log.cjs': {},
    '../core/schedule-run.cjs': { runningIds: () => [item.id] },
  }).register({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) } })
  assert.equal(handlers.get('schedules:list')().items[0].nextRunAt, now - 60_000)
  assert.equal(handlers.get('schedules:runNow')(null, item.id).ok, false)
})

test('重开同名终端后忽略旧进程的退出和输出', () => {
  const children = []
  const data = []
  const exits = []
  const pty = loadFixture('../electron/core/pty.cjs', {
    'node-pty': { spawn() {
      const child = { pid: children.length + 1, onData(fn) { this.data = fn }, onExit(fn) { this.exit = fn }, kill() {}, write() {} }
      children.push(child)
      return child
    } },
    './config.cjs': {},
    './log.cjs': { info() {} },
    './error-observer.cjs': {},
  })
  const spec = { id: 'fixture', cwd: 'fixture', onData: (value) => data.push(value), onExit: (value) => exits.push(value) }
  assert.equal(pty.start(spec).ok, true)
  assert.equal(pty.start(spec).ok, true)
  children[0].data('old')
  children[0].exit({ exitCode: 0 })
  children[1].data('new')
  assert.deepEqual(data, ['new'])
  assert.deepEqual(exits, [])
  assert.equal(pty.write('fixture', 'input').ok, true)
  children[1].exit({ exitCode: 0 })
  assert.equal(exits.length, 1)
  assert.equal(pty.write('fixture', 'input').ok, false)
})
