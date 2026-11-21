import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const core = (file) => new URL(`../electron/core/${file}`, import.meta.url)

function load(file, dependencies, globals = {}) {
  const module = { exports: {} }
  const source = readFileSync(core(file), 'utf8')
  runInNewContext(source, {
    module,
    exports: module.exports,
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`)
      return dependencies[id]
    },
    ...globals,
  }, { filename: file })
  return module.exports
}

function ledgerFixture() {
  const name = 'ledger.jsonl'
  const files = new Map()
  let serial = 0
  let afterOpen
  function setFile(key, text) {
    files.set(key, { bytes: Buffer.from(text), ino: ++serial })
  }
  const ledger = load('usage-ledger.cjs', {
    './token-metrics.cjs': { file: () => name },
    'node:fs/promises': {
      async stat(key) {
        const file = files.get(key)
        if (!file) throw new Error('Missing fixture')
        return { ino: file.ino, size: file.bytes.length, mtimeMs: file.ino, birthtimeMs: file.ino }
      },
      async open(key) {
        const file = files.get(key)
        if (!file) throw new Error('Missing fixture')
        const bytes = file.bytes
        afterOpen?.(key)
        return {
          async read(buffer, offset, length, pos) {
            return { bytesRead: bytes.copy(buffer, offset, pos, Math.min(bytes.length, pos + length)) }
          },
          async close() {},
        }
      },
    },
  }, { Buffer, setImmediate })
  const query = load('usage-query.cjs', {
    './usage-ledger.cjs': ledger,
    './usage-day.cjs': require(fileURLToPath(core('usage-day.cjs'))),
    './usage-anomalies.cjs': { checkRows: () => [] },
    './usage-bucket-core.cjs': require(fileURLToPath(core('usage-bucket-core.cjs'))),
  }, { setImmediate, structuredClone }).query
  return {
    ledger,
    query,
    write(text) { setFile(name, text) },
    append(text) { files.get(name).bytes = Buffer.concat([files.get(name).bytes, Buffer.from(text)]) },
    rotate() {
      files.set(`${name}.1`, files.get(name))
      files.delete(name)
    },
    onActiveOpen(run) {
      afterOpen = (key) => {
        if (key !== name) return
        afterOpen = undefined
        run()
      }
    },
  }
}

const at = new Date(2026, 10, 18, 12).getTime()
const line = (total, extra = {}) => `${JSON.stringify({ at, known: true, total, ...extra })}\n`

test('usage query retains one archived volume without double-counting across rotations', async () => {
  const f = ledgerFixture()
  f.write(line(100))
  assert.equal((await f.query()).totals.total, 100)
  f.rotate()
  assert.equal((await f.query()).totals.total, 100)
  f.write(line(20))
  const options = { from: at - 1, to: at + 1, includeEmptyDays: true }
  const result = await f.query(options)
  assert.equal(result.totals.total, 120)
  assert.equal(result.days[0].requests, 2)
  f.append(line(30))
  const next = await Promise.all([f.query(options), f.query(options), f.query()])
  assert.deepEqual(next.map((r) => r.totals.total), [150, 150, 150])
  f.rotate()
  f.write(line(4))
  assert.deepEqual(Array.from((await f.query({ withRows: true })).rows, (r) => r.total), [20, 30, 4])
})

test('a rotation during a read never counts the old volume twice', async () => {
  const f = ledgerFixture()
  f.write(line(100))
  f.onActiveOpen(() => {
    f.rotate()
    f.write(line(20))
  })
  assert.deepEqual(Array.from((await f.query({ withRows: true })).rows, (r) => r.total), [100, 20])
})

test('a multibyte character split across read blocks survives in an archived row', async () => {
  const f = ledgerFixture()
  const prefix = '{"model":"'
  const name = `${'x'.repeat(1024 * 1024 - 1 - prefix.length)}汉`
  f.write(`${prefix}${name}","total":1}\n`)
  f.rotate()
  f.write(line(2))
  const rows = await f.ledger.loadRows()
  assert.equal(rows.length, 2)
  assert.ok(rows[0].model === name)
  assert.equal(rows[1].total, 2)
})

test('default diagnostics never export conversational or log text, and redact the final report', () => {
  const redact = load('redact.cjs', {})
  const secret = 'unique-fixture-password'
  const patternSecret = 'sk-ABCD1234EFGH5678IJKL90'
  redact.remember(secret)
  const title = 'fixture-title-copied-from-user-message'
  const message = 'fixture-unstructured-chat-body'
  const error = 'fixture-error-with-input-echo'
  const tool = 'fixture-tool-output'
  const privatePath = 'fixture-private-directory'
  const hiddenEndpoint = 'https://fixture-private-endpoint.example/path?custom=private'
  const logText = 'fixture-unstructured-log-body'
  const writes = []
  const diagnostics = load('diagnostics.cjs', {
    'node:fs': {
      readFileSync: () => `[2026-11-18T09:00:00.000+08:00] [WARN] ${logText}\n`,
      writeFileSync: (_file, text) => writes.push(text),
    },
    'node:path': path,
    './paths.cjs': { DIRS: { data: privatePath, logs: privatePath } },
    './config.cjs': {
      BRAND: { name: 'Fixture' },
      get: () => ({
        providers: [{ id: 'fixture', name: secret, baseUrl: hiddenEndpoint, models: [patternSecret] }],
        assistant: {},
        general: { workdir: privatePath },
        tools: { shellPolicy: {} },
        search: {}, audit: {}, memory: {}, mcp: { servers: [] },
      }),
      hasKey: () => true, searchKey: () => '', credentialsStatus: () => ({}),
    },
    './session.cjs': {
      list: () => [{ title, id: 'fixture-session-id', mode: 'pair', messageCount: 1, workdir: privatePath }],
      load: () => ({ messages: [{
        role: 'user', content: [{ type: 'text', text: message }, { type: 'image_url' }], error,
        toolName: 'fixture-sensitive-tool-name', toolRuns: [{ output: tool }], usage: { total_tokens: 9 },
      }] }),
    },
    './stats.cjs': { summary: () => ({ total: { calls: 1, total: 9 } }) },
    './scene.cjs': { snapshot: () => [] },
    './log.cjs': { dayStamp: () => '2026-11-18', info() {} },
    './redact.cjs': redact,
    './file-cache.cjs': { stats: () => ({}) },
    './search-cache.cjs': { stats: () => ({}) },
    './message-text.cjs': load('message-text.cjs', {}),
  }, { process: { versions: {}, platform: 'fixture', arch: 'fixture' } })
  const { text, errorCount, logLines } = diagnostics.build()
  assert.equal(errorCount, 1)
  assert.equal(logLines, 1)
  assert.deepEqual(writes, [text])
  for (const hidden of [secret, patternSecret, title, message, error, tool, privatePath, hiddenEndpoint,
    logText, 'fixture-session-id', 'fixture-sensitive-tool-name']) {
    assert.ok(!text.includes(hidden), `Report exported ${hidden}`)
  }
  assert.match(text, /\[user\] 工具消息 工具记录=1 有错误 用量=9 图片=1/)
  assert.match(text, /已隐藏/)
  assert.match(text, /分享前仍请核对/)
})
