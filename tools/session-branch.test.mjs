import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { makeRunDir } from './acceptance-fixtures.mjs'

const require = createRequire(import.meta.url)

test('桌面会话分支按逻辑消息前缀原子写入', (t) => {
  const dir = makeRunDir(resolve(import.meta.dirname, '..'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  process.env.HARBOR_UNIT_TEST = '1'
  process.env.HARBOR_UNIT_TEST_DATA_DIR = dir
  const { DIRS } = require('../electron/core/paths.cjs')
  assert.equal(DIRS.data, dir)
  const io = require('../electron/core/session-io.cjs')
  const sessions = require('../electron/core/session.cjs')
  const channels = new Map()
  require('../electron/handlers/session.cjs').register({ ipcMain: { handle: (key, fn) => channels.set(key, fn) } })
  const invoke = (key, ...args) => channels.get(key)({}, ...args)
  const id = 'sess_branchsource'
  const q = (key, content, fields = {}) => ({ type: 'message', role: 'user', key, content, ...fields })
  const a = (key, answersKey, content, fields = {}) => ({ type: 'message', role: 'assistant', key, answersKey, content, ...fields })
  const image = 'data:image/png;base64,AA=='
  io.writeLines(id, [
    { type: 'meta', id, title: '源会话', workdir: DIRS.workspace, model: 'fixture', modelProviderId: 'fixture-provider', threadSettings: { allowWrite: false } },
    q('q1', 'question-v1', { versions: ['earliest', 'question-v1', 'SECRET_FUTURE_VERSION'], versionIndex: 1, answerIndexByVersion: { 1: 0 }, images: [image] }),
    a('first', 'q1', 'earliest answer', { answersVersion: 0 }),
    q('hidden', 'SECRET_HIDDEN_TURN', { parentKey: 'q1', parentVersion: 0 }),
    q('q2', 'SECRET_LATER_TURN', { parentKey: 'q1', parentVersion: 1 }),
    a('a2', 'q2', 'SECRET_LATER_ANSWER'),
    { type: 'compact', upTo: 9, summary: 'SECRET_SUMMARY' },
    { type: 'conversation_state', state: { topic: 'SECRET_STATE' } },
    a('selected', 'q1', 'selected answer', { answersVersion: 1, reasoning: 'fixture reasoning' }),
    a('regenerated', 'q1', 'SECRET_REGENERATION', { answersVersion: 1 }),
  ])
  const original = readFileSync(io.fileFor(id))

  const user = invoke('session:branch', id, { role: 'user', key: 'q1', version: 1 })
  assert.equal(user.ok, true)
  assert.deepEqual(sessions.load(user.id).messages.map((message) => message.key), ['q1'])
  assert.deepEqual(sessions.load(user.id).messages[0].images, [image])
  assert.doesNotMatch(readFileSync(io.fileFor(user.id), 'utf8'), /SECRET_|earliest answer|selected answer/)

  const assistant = invoke('session:branch', id, { role: 'assistant', key: 'selected', version: 0 })
  assert.equal(assistant.ok, true)
  const reopened = invoke('session:load', assistant.id)
  assert.equal(reopened.meta.modelProviderId, 'fixture-provider')
  assert.equal(reopened.meta.threadSettings.allowWrite, false)
  assert.equal(reopened.meta.workdir, DIRS.workspace)
  assert.equal(reopened.state, null)
  assert.deepEqual(reopened.compacts, [])
  assert.deepEqual(reopened.messages.map((message) => message.key), ['q1', 'selected'])
  assert.deepEqual(reopened.messages[1].answerRecords.map((answer) => answer.key), ['first', 'selected'])
  assert.equal(reopened.messages[1].reasoning, 'fixture reasoning')
  assert.doesNotMatch(readFileSync(io.fileFor(assistant.id), 'utf8'), /SECRET_/)
  assert.doesNotMatch(JSON.stringify(sessions.toApiMessages(assistant.id)), /SECRET_/)
  assert.deepEqual(invoke('session:append', assistant.id, { role: 'user', key: 'new', content: 'continued' }), { ok: true })
  assert.equal(sessions.load(assistant.id).messages.at(-1).content, 'continued')
  assert.deepEqual(readFileSync(io.fileFor(id)), original)

  const legacy = 'sess_legacy'
  io.writeLines(legacy, [
    { type: 'meta', id: legacy, title: '旧会话' },
    q('first', 'same', { ts: 42 }),
    q(undefined, 'same', { ts: 42 }),
    q(undefined, 'unique', { ts: 43 }),
    a('stream', '', 'unfinished', { partial: true }),
  ])
  const existing = readdirSync(DIRS.sessions)
  assert.equal(invoke('session:branch', legacy, { role: 'user', ts: 42, content: 'same', version: 0 }).ok, false)
  assert.equal(invoke('session:branch', legacy, { role: 'assistant', key: 'stream', version: 0 }).ok, false)
  assert.equal(invoke('session:branch', id, { role: 'user', key: 'q1', version: 0 }).ok, false)
  assert.deepEqual(readdirSync(DIRS.sessions), existing)
  assert.equal(invoke('session:branch', legacy, { role: 'user', ts: 43, content: 'unique', version: 0 }).ok, true)
})
