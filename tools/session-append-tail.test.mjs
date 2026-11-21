import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { makeRunDir } from './acceptance-fixtures.mjs'

const require = createRequire(import.meta.url)

test('会话追加不会与崩溃尾行粘连', async (t) => {
  const dir = makeRunDir(resolve(import.meta.dirname, '..'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request') })
  const savedEnv = { unit: process.env.HARBOR_UNIT_TEST, dir: process.env.HARBOR_UNIT_TEST_DATA_DIR }
  process.env.HARBOR_UNIT_TEST = '1'
  process.env.HARBOR_UNIT_TEST_DATA_DIR = dir
  t.after(() => {
    if (savedEnv.unit === undefined) delete process.env.HARBOR_UNIT_TEST
    else process.env.HARBOR_UNIT_TEST = savedEnv.unit
    if (savedEnv.dir === undefined) delete process.env.HARBOR_UNIT_TEST_DATA_DIR
    else process.env.HARBOR_UNIT_TEST_DATA_DIR = savedEnv.dir
  })

  const { DIRS } = require('../electron/core/paths.cjs')
  assert.equal(DIRS.data, dir)
  const sessions = require('../electron/core/session.cjs')
  const config = require('../electron/core/config.cjs')
  const credentials = require('../electron/core/credentials.cjs')
  const crypto = require('../electron/core/session-crypto.cjs')
  t.after(crypto._resetKeyCache)
  t.mock.method(credentials, 'get', (ref) => {
    assert.equal(ref, 'session:master')
    return Buffer.alloc(32, 0x42).toString('base64')
  })
  let encrypted = false
  t.mock.method(config, 'get', () => ({ security: { encryptSessions: encrypted } }))

  for (const enabled of [false, true]) {
    await t.test(enabled ? '加密会话' : '明文会话', () => {
      encrypted = enabled
      const { id } = sessions.create({ title: 'Fixture' })
      const file = sessions.fileFor(id)
      const message = (content) => ({ role: 'user', content })
      assert.deepEqual(sessions.append(id, message('before')), { ok: true })
      assert.deepEqual(sessions.load(id).messages.map((m) => m.content), ['before'])

      const partial = crypto.sealLine(JSON.stringify({ type: 'message', ...message('partial') })).slice(0, -12)
      appendFileSync(file, partial, 'utf8')
      const old = readFileSync(file, 'utf8')
      assert.deepEqual(sessions.append(id, message('after')), { ok: true })
      const actual = readFileSync(file, 'utf8')
      assert.ok(actual.startsWith(`${old}\n`), '原有字节不改写，尾部另起一行')
      if (enabled) assert.ok(actual.slice(old.length + 1).startsWith('e1:'))
      assert.deepEqual(sessions.load(id).messages.map((m) => m.content), ['before', 'after'])
    })
  }
})
