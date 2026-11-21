import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function fixture({ realRecord = false } = {}) {
  const data = path.resolve('/virtual/fixture-data')
  const root = path.join(data, 'changesets')
  const id = 'cs_fixture'
  const taskId = 'task_fixture'
  const files = new Map()
  const meta = { id, status: 'committed', startedAt: 100, finishedAt: 200, files: [] }
  const writes = []
  const fault = new Set()
  const statFault = new Map()
  const readFault = new Map()
  const fail = (code) => Object.assign(new Error(code), { code })
  const get = (file) => {
    if (!files.has(file)) throw fail('ENOENT')
    return files.get(file)
  }
  const stat = (file) => {
    const { bytes, mtimeMs } = get(file)
    return { size: bytes.length, mtimeMs, isFile: () => true }
  }
  const fs = {
    statSync(file) {
      if (statFault.has(file)) throw fail(statFault.get(file))
      return stat(file)
    },
    lstatSync: stat,
    readFileSync(file, encoding) {
      if (readFault.has(file)) throw fail(readFault.get(file))
      return encoding ? get(file).bytes.toString(encoding) : get(file).bytes
    },
    writeFileSync: (file, text) => replace(file, text),
    readdirSync: () => [id],
    mkdirSync: () => {},
    existsSync: (file) => files.has(file),
    rmSync(file) { writes.push(file); files.delete(file) },
  }
  const changeset = {
    root: () => root,
    list: () => [{ id }],
    readMeta: (key) => key === id ? structuredClone(meta) : null,
    writeMeta: (_key, value) => Object.assign(meta, structuredClone(value)),
  }
  const modules = {
    'node:fs': fs,
    'node:path': path,
    './changeset.cjs': changeset,
    './task.cjs': { get: () => ({ checkpoints: [{ at: 110, label: 'fixture' }] }) },
    './errors.cjs': { classify: (error) => ({ message: error.message, kind: 'file_missing' }) },
    './log.cjs': { info() {} },
    './paths.cjs': { DIRS: { data } },
    './config.cjs': { get: () => ({ changeset: { enabled: true, maxFiles: 10, maxFileBytes: 1024 } }) },
    './changeset-prune.cjs': { prune() {} },
    './safe-write.cjs': {
      writeAtomic(file, text) {
        if (fault.has(file)) throw fail('EIO')
        writes.push(file)
        replace(file, text, 400)
      },
    },
  }
  function load(name) {
    const module = { exports: {} }
    const source = readFileSync(new URL(`../electron/core/${name}`, import.meta.url), 'utf8')
    runInNewContext(source, { module, require: (key) => {
      assert.ok(Object.hasOwn(modules, key), `Unexpected dependency: ${key}`)
      return modules[key]
    } }, { filename: name })
    modules[`./${name}`] = module.exports
    return module.exports
  }
  function replace(file, text, mtimeMs = 150) {
    files.set(file, { bytes: Buffer.from(text), mtimeMs })
  }
  function entry(name, { before = 'before', after = 'after', snapshot = true } = {}) {
    const file = path.join(root, 'workspace', name)
    const snap = `${name}.snap`
    meta.files.push({ path: file, existed: true, snapshot, snap, at: 120 })
    replace(file, after)
    if (snapshot) replace(path.join(root, id, 'files', snap), before)
    return file
  }
  const { rollback } = load('changeset-conflict.cjs')
  const { rollbackTo } = load('changeset-rollback.cjs')
  const core = realRecord ? load('changeset.cjs') : null
  const recordId = core?.begin({ taskId })?.id
  if (core) assert.ok(recordId)
  return {
    meta, fs, writes, fault, statFault, readFault, replace, entry,
    target: (name) => path.join(root, 'workspace', name),
    record: (file) => core.record(recordId, file),
    snapshotEntry: () => core.readMeta(recordId).files[0],
    commit: () => core.commit(recordId),
    rollback: (options) => rollback(core ? recordId : id, options),
    checkpoint: (options) => rollbackTo(taskId, 110, options),
  }
}

test('partial whole rollback preserves transaction and retries only failed writes', () => {
  const f = fixture()
  const first = f.entry('first')
  const second = f.entry('second')
  f.fault.add(second)
  const partial = f.rollback()
  assert.equal(partial.ok, false)
  assert.equal(partial.failed[0].path, second)
  assert.equal(f.meta.status, 'committed')
  assert.deepEqual(f.writes, [first])
  assert.equal(f.fs.readFileSync(first, 'utf8'), 'before')
  assert.equal(f.fs.readFileSync(second, 'utf8'), 'after')
  f.fault.clear()
  const retried = f.rollback()
  assert.equal(retried.ok, true)
  assert.equal(f.meta.status, 'rolled-back')
  assert.deepEqual(f.writes, [first, second])
  assert.equal(f.fs.readFileSync(second, 'utf8'), 'before')
})

test('whole rollback never removes an existing file with unavailable snapshot', () => {
  const f = fixture()
  const file = f.entry('unavailable', { snapshot: false })
  const result = f.rollback()
  assert.equal(result.ok, false)
  assert.equal(result.failed[0].path, file)
  assert.equal(f.meta.status, 'committed')
  assert.deepEqual(f.writes, [])
  assert.equal(f.fs.readFileSync(file, 'utf8'), 'after')
})

for (const [phase, code] of [['stat', 'EACCES'], ['stat', 'ENOENT'], ['read', 'EACCES'], ['read', 'ENOENT']]) {
  test(`${phase} ${code} never records an existing path as newly created`, () => {
    const f = fixture({ realRecord: true })
    const file = f.target('existing.txt')
    f.replace(file, 'original')
    const faults = phase === 'stat' ? f.statFault : f.readFault
    faults.set(file, code)
    const result = f.record(file)
    faults.clear()
    assert.equal(result.ok, false)
    const entry = f.snapshotEntry()
    assert.equal(entry.existed, true)
    assert.equal(entry.snapshot, false)
    assert.equal(entry.reason, result.error)
    f.replace(file, 'current content')
    assert.equal(f.commit().ok, true)
    const rollback = f.rollback()
    assert.equal(rollback.ok, false)
    assert.equal(rollback.failed[0].path, file)
    assert.equal(rollback.removed.length, 0)
    assert.equal(f.fs.readFileSync(file, 'utf8'), 'current content')
  })
}

test('confirmed missing file can still be removed on rollback', () => {
  const f = fixture({ realRecord: true })
  const file = f.target('new.txt')
  assert.equal(f.record(file).ok, true)
  assert.equal(f.snapshotEntry().existed, false)
  f.replace(file, 'new content')
  assert.equal(f.commit().ok, true)
  const rollback = f.rollback()
  assert.equal(rollback.ok, true)
  assert.equal(rollback.removed[0], file)
  assert.equal(f.fs.existsSync(file), false)
})

test('checkpoint preview and unconfirmed apply report the same conflict without writing', () => {
  const f = fixture()
  const file = f.entry('conflict')
  f.replace(file, 'user edit', 500)
  const preview = f.checkpoint({ dryRun: true })
  const blocked = f.checkpoint()
  for (const result of [preview, blocked]) {
    assert.equal(result.ok, false)
    assert.equal(result.blocked, true)
    assert.equal(result.conflicts[0].path, file)
  }
  assert.deepEqual(f.writes, [])
  assert.equal(f.fs.readFileSync(file, 'utf8'), 'user edit')
  assert.equal(f.checkpoint({ force: true }).ok, true)
  assert.deepEqual(f.writes, [file])
  assert.equal(f.fs.readFileSync(file, 'utf8'), 'before')
})
