import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const configUrl = new URL('../electron/core/config.cjs', import.meta.url)
const requireConfig = createRequire(configUrl)
const { default: { patchWithSecrets } } = await import('../electron/core/config-secrets.cjs')
const configSource = readFileSync(configUrl, 'utf8')
const OLD = 'synth-old-provider'
const SECOND = 'synth-second-provider'
const SEARCH = 'synth-old-search'
const NEW = 'synth-new-value'
const MASK = '••••••••'
const provider = (id, ref = `provider:${id}`) => ({ id, credentialRef: ref, baseUrl: 'https://example.invalid/v1' })

function setup() {
  const keys = new Map([['provider:a', OLD], ['provider:b', SECOND], ['search:custom', SEARCH]])
  let disk = JSON.stringify({ providers: [provider('a'), provider('b')], search: { credentialRef: 'search:custom' } })
  const originalDisk = disk
  const calls = []
  const warnings = []
  const failure = new Error('fixture config write failed')
  const credentialFailure = new Error('fixture credential write failed')
  const faults = { config: false, credentialWrite: 0, cleanup: false }
  let writes = 0
  const credentials = {
    has: (ref) => keys.has(ref), get: (ref) => keys.get(ref) ?? '', primeRedaction: () => undefined,
    refForProvider: (id) => `provider:${id}`, refForSearch: (id) => `search:${id}`,
    set(ref, value) {
      calls.push(['set', ref])
      if (++writes === faults.credentialWrite) throw credentialFailure
      keys.set(ref, value)
    },
    remove(ref) {
      calls.push(['remove', ref])
      if (faults.cleanup) throw new Error('fixture cleanup failed')
      keys.delete(ref)
    },
  }
  const log = { info() {}, warn: (message) => warnings.push(message) }
  const modules = {
    'node:fs': { mkdirSync() {}, readFileSync: () => disk },
    './paths.cjs': { configFile: () => 'fixture-config.json', DIRS: { data: 'fixture-data' } },
    './credentials.cjs': credentials,
    './log.cjs': log,
    './safe-write.cjs': { writeAtomic(_file, text) {
      calls.push(['config'])
      assert.doesNotMatch(text, /synth-|\bapiKey\b/)
      if (faults.config) throw failure
      disk = text
    } },
  }
  const module = { exports: {} }
  runInNewContext(configSource, { module, require: (name) => modules[name] ?? requireConfig(name), console })
  const config = module.exports
  return { patch: (partial) => patchWithSecrets(partial, { config, credentials, log }), config,
    keys, calls, faults, warnings, failure, credentialFailure, originalDisk, disk: () => disk }
}

test('配置写入失败保留已有供应商和搜索凭证，撤销新引用', () => {
  const h = setup()
  h.faults.config = true
  assert.throws(() => h.patch({ providers: [{ ...provider('a'), apiKey: NEW }], search: { apiKey: '' } }), h.failure)
  assert.equal(h.disk(), h.originalDisk)
  assert.equal(h.config.get().providers[0].credentialRef, 'provider:a')
  assert.deepEqual([...h.keys], [['provider:a', OLD], ['provider:b', SECOND], ['search:custom', SEARCH]])
  const ref = h.calls[0][1]
  assert.notEqual(ref, 'provider:a')
  assert.deepEqual(h.calls, [['set', ref], ['config'], ['remove', ref]])
})

test('第二次暂存失败时不写配置、不丢原凭证', () => {
  const h = setup()
  h.faults.credentialWrite = 2
  assert.throws(() => h.patch({ providers: [{ ...provider('a'), apiKey: NEW }], search: { apiKey: NEW } }), h.credentialFailure)
  assert.equal(h.disk(), h.originalDisk)
  assert.deepEqual([...h.keys], [['provider:a', OLD], ['provider:b', SECOND], ['search:custom', SEARCH]])
  assert.deepEqual(h.calls.map(([op]) => op), ['set', 'set', 'remove'])
})

test('替换、清空、删除仅在提交后切换凭证；旧掩码不重挂已淘汰的引用', () => {
  const h = setup()
  const saved = h.patch({ providers: [{ ...provider('a'), apiKey: NEW }], search: { apiKey: '' } })
  const currentRef = saved.providers[0].credentialRef
  assert.notEqual(currentRef, 'provider:a')
  assert.notEqual(saved.search.credentialRef, 'search:custom')
  assert.deepEqual([...h.keys], [[currentRef, NEW]])
  assert.deepEqual(h.calls.map(([op]) => op), ['set', 'config', 'remove', 'remove', 'remove'])
  assert.equal(h.config.providerKey(saved.providers[0]), NEW)
  assert.equal(h.config.searchKey(), '')
  const again = h.patch({ providers: [{ ...provider('a'), apiKey: MASK }] })
  assert.equal(again.providers[0].credentialRef, currentRef)
  assert.equal(h.config.providerKey(again.providers[0]), NEW)
})

test('同一凭证仍被另一条配置引用时不清理', () => {
  const h = setup()
  h.config.patch({ search: { credentialRef: 'provider:a' } })
  const saved = h.patch({ providers: [provider('b')] })
  assert.equal(h.config.searchKey(saved), OLD)
  assert.equal(h.keys.get('provider:a'), OLD)
})

test('凭证库无法清理时不掩盖配置写入故障，亦不动已有凭证', () => {
  const h = setup()
  h.faults.config = h.faults.cleanup = true
  assert.throws(() => h.patch({ providers: [{ ...provider('a'), apiKey: NEW }] }), h.failure)
  assert.equal(h.disk(), h.originalDisk)
  assert.equal(h.keys.get('provider:a'), OLD)
  assert.equal(h.keys.get('provider:b'), SECOND)
  assert.equal(h.warnings.length, 1)
  assert.doesNotMatch(h.warnings[0], /synth-/)
})

test('提交成功但清理失败时保留新配置和新凭证，报告未清理项', () => {
  const h = setup()
  h.faults.cleanup = true
  const saved = h.patch({ providers: [{ ...provider('a'), apiKey: NEW }] })
  const ref = saved.providers[0].credentialRef
  assert.equal(JSON.parse(h.disk()).providers[0].credentialRef, ref)
  assert.equal(h.config.providerKey(saved.providers[0]), NEW)
  assert.equal(h.keys.get('provider:a'), OLD)
  assert.equal(h.warnings.length, 1)
  assert.doesNotMatch(h.warnings[0], /synth-/)
})
