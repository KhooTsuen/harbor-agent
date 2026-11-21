import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { runInNewContext } from 'node:vm'

const core = new URL('../electron/core/', import.meta.url)
const requireCore = createRequire(new URL('artifact.cjs', core))
const quiet = { info() {}, warn() {}, error() {} }
const fixtureRoot = path.resolve('synthetic-not-on-disk')
test('导出桥只接收已脱敏的会话标题和正文', async () => {
  const text = readFileSync(new URL('../src/lib/dataPortExport.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(text, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } })
  const writes = []
  const exports = {}
  runInNewContext(outputText, { exports, require(name) {
    if (name === './backend') return { saveText: async (...args) => { writes.push(args); return { ok: true } } }
    if (name === './export') return { threadToMarkdown: (thread) => thread.content }
    return {}
  } })
  const sample = 'fixture-secret-value'
  const masked = exports.scrubForExport({ apiKey: sample })
  assert.equal(masked.masked, 1)
  assert.equal(exports.findSecretLikeValue(masked.value), '')
  assert.equal(exports.findSecretLikeValue(`***masked***\npassword=${sample}`), '$')
  assert.equal((await exports.saveThreadMarkdown({ title: `token=${sample}`, content: `password=${sample}` })).ok, true)
  assert.equal(writes.length, 1)
  assert.doesNotMatch(writes[0].join(' '), /fixture-secret-value/)
})

function load(file, deps) {
  const module = { exports: {} }
  runInNewContext(readFileSync(new URL(file, core), 'utf8'), {
    module, Buffer, require(name) {
      if (!(name in deps)) throw new Error(`不允许加载未声明依赖：${name}`)
      return deps[name]
    },
  })
  return module.exports
}

function artifacts(maxVersions = 1) {
  const files = new Map()
  const dirs = new Set()
  const trace = []
  let fail = ''
  const api = load('artifact.cjs', {
    'node:fs': {
      readFileSync(file) { if (!files.has(file)) throw new Error('missing'); return files.get(file) },
      mkdirSync(dir) { dirs.add(dir) },
      readdirSync(dir) { return [...dirs].filter((one) => path.dirname(one) === dir).map((one) => path.basename(one)) },
      rmSync(file) { trace.push(`remove:${path.basename(file)}`); files.delete(file) },
    },
    'node:path': path, './paths.cjs': { DIRS: { data: fixtureRoot } }, './log.cjs': quiet,
    './redact.cjs': requireCore('./redact.cjs'), './config.cjs': { get: () => ({ artifact: { maxVersions } }) },
    './safe-write.cjs': { writeAtomic(file, text) {
      trace.push(`write:${path.basename(file)}`)
      if (path.basename(file) === fail) throw new Error('synthetic commit fault')
      files.set(file, text)
    } },
  })
  return { api, files, trace, failAt: (name) => { fail = name } }
}

test('成果清单或正文写失败，原清单和旧正文均保持；成功后才清理旧版', () => {
  const h = artifacts()
  const save = (content) => h.api.save({ name: 'fixture', content })
  const original = save('v1')
  assert.equal(original.ok, true)
  const { id } = original.artifact
  const before = [...h.files]
  for (const failure of ['v2.md', 'meta.json']) {
    h.failAt(failure)
    assert.equal(save('v2').ok, false)
    assert.deepEqual([...h.files], before)
    assert.equal(h.api.get(id).content, 'v1')
  }
  h.failAt('')
  assert.equal(save('v2').ok, true)
  assert.deepEqual(h.trace.slice(-3), ['write:v2.md', 'write:meta.json', 'remove:v1.md'])
  assert.equal(h.api.get(id).content, 'v2')
})

test('备份清单包括成果及定时任务，旧备份缺项不会覆盖当前值', () => {
  const dirs = { data: fixtureRoot }
  const fs = { existsSync: () => true, cpSync() {}, mkdirSync() {}, rmSync() {}, writeFileSync() {} }
  const scan = load('backup-scan.cjs', {
    'node:fs': fs, 'node:fs/promises': {}, 'node:path': path, './paths.cjs': { DIRS: dirs },
    './backup-size.cjs': {},
  })
  assert.equal(scan.ITEMS.find((entry) => entry.name === 'artifacts')?.dir, true)
  assert.equal(scan.ITEMS.find((entry) => entry.name === 'schedules.json')?.dir, false)
  assert.equal(scan.ITEMS.some((entry) => entry.name.includes('credentials')), false)
  const source = path.join(scan.backupRoot(), '20260101-100000')
  const available = new Set([path.join(source, 'config.json'), path.join(dirs.data, 'config.json')])
  const touched = []
  const backup = load('backup.cjs', {
    'node:fs': { ...fs, existsSync: (file) => file === source, rmSync: (file) => touched.push(path.basename(file)) },
    'node:path': path, './paths.cjs': { DIRS: dirs }, './log.cjs': quiet,
    './backup-scan.cjs': { ...scan, hasContent: (file) => available.has(file), list: () => [], dirSize: () => 1 },
    './backup-restore-mark.cjs': { begin() {}, touch() {}, finish() {} },
  })
  const result = backup.restore('20260101-100000')
  assert.equal(result.ok, true)
  assert.deepEqual([...result.restored], ['config.json'])
  assert.deepEqual(touched, ['config.json'])
  assert.ok(result.skipped.includes('artifacts') && result.skipped.includes('schedules.json'))
})

test('台账步骤脱敏发生在截断前，并覆盖嵌套工具参数及检查点', () => {
  const redact = requireCore('./redact.cjs')
  const secret = 'synthetic-credential-sensitive'
  redact.remember(secret)
  try {
    const entry = { steps: [], checkpoints: [], errors: [] }
    const notes = load('task-notes.cjs', {
      './task-io.cjs': { get: () => entry, write() {}, monotonicNow: () => 0 },
      './redact.cjs': redact, './task-outcome.cjs': {},
    })
    notes.addStep('fixture', { summary: 'x'.repeat(292) + secret, args: { command: 'x'.repeat(192) + secret, data: { body: secret } } })
    notes.checkpoint('fixture', { note: secret, files: [secret], commands: [secret] })
    assert.equal(entry.steps[0].args.data.body, redact.PLACEHOLDER)
    assert.equal(entry.steps[0].summary, 'x'.repeat(292) + redact.PLACEHOLDER.slice(0, 8))
    assert.equal(entry.steps[0].args.command, 'x'.repeat(192) + redact.PLACEHOLDER.slice(0, 8))
    assert.doesNotMatch(JSON.stringify(entry), /synthetic-credential-sensitive/)
  } finally { redact.forget(secret) }
})

test('加密留档失败不提交；提交失败后留档仍可还原合成凭证', () => {
  const original = { version: 1, backend: 'plain', entries: { first: { value: 'synthetic-one', updatedAt: 123 }, second: { value: 'synthetic-two', updatedAt: 456 } } }
  const archives = []
  let mode = 'archive-failure'
  let committed
  const { createUpgrader } = load('credentials-maintenance.cjs', {
    'node:crypto': requireCore('node:crypto'), './safe-write.cjs': { writeAtomic(_file, text) {
      if (mode === 'archive-failure') throw new Error('synthetic disk error')
      archives.push(text)
    } },
  })
  // 可逆的合成后端只验证恢复数据契约，不代表 DPAPI 实测。
  const encrypt = (plain) => ({ value: Buffer.from(plain).toString('base64') })
  const decrypt = (entry, backend) => backend === 'plain' ? entry.value : Buffer.from(entry.value, 'base64').toString()
  const upgrade = createUpgrader({ load: () => original, assertWritable() {}, encryptionAvailable: () => true,
    filePath: () => path.join(fixtureRoot, 'credentials.json'), encrypt, decrypt,
    keepCorruptCopy() { assert.fail('不得创建明文留档') },
    commit(value) { if (mode === 'commit-failure') throw new Error('synthetic commit error'); committed = value },
  })
  assert.throws(upgrade, /加密留档失败/)
  assert.equal(committed, undefined)
  mode = 'commit-failure'
  assert.throws(upgrade, /synthetic commit error/)
  assert.equal(committed, undefined)
  assert.equal(original.entries.first.value, 'synthetic-one')
  assert.doesNotMatch(archives[0], /synthetic-/)
  const recoverable = JSON.parse(archives[0])
  assert.equal(recoverable.backend, 'safeStorage')
  for (const [ref, entry] of Object.entries(original.entries)) {
    assert.equal(decrypt(recoverable.entries[ref], recoverable.backend), entry.value)
    assert.equal(recoverable.entries[ref].updatedAt, entry.updatedAt)
  }
  mode = 'success'
  assert.equal(upgrade().ok, true)
  assert.equal(JSON.stringify(committed), JSON.stringify(recoverable))
})
