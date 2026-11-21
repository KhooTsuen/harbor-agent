import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function load(file, deps) {
  const url = new URL(`../electron/core/${file}`, import.meta.url)
  const module = { exports: {} }
  const require = createRequire(url)
  runInNewContext(readFileSync(url, 'utf8'), { module, require: (id) => {
    if (id in deps) return deps[id]
    assert.ok(['./provider-kinds.cjs', './router.cjs', './mode-router.cjs', './message-text.cjs'].includes(id), id)
    return require(id)
  } })
  return module.exports
}

const provider = (id) => ({ id, enabled: true, baseUrl: `https://${id}.example.invalid/v1`, models: ['shared'] })
const a = provider('a')
const b = provider('b')

function fixture() {
  const cfg = { providers: [a, b], assistant: { model: 'shared' },
    router: { enabled: true, roles: { coding: 'a/another' } }, fallback: { enabled: true, attempts: 3 }, scenes: {} }
  const config = { get: () => cfg, hasKey: (p) => p?.id === 'a' || p?.id === 'b',
    providerForModel: () => a, activeProvider: () => a, providerKey: () => 'synthetic' }
  return { cfg, config }
}

test('同名模型锁定显式连接，关闭自动换家而保留重试', () => {
  const { cfg, config } = fixture()
  const { withRequestedModel } = load('model-select.cjs', {})
  const { boundProvider, providerForRun, resolveRoute } = load('loop-route.cjs', { './config.cjs': config })
  const effective = withRequestedModel(cfg, 'shared', 'b').config
  assert.equal(boundProvider(effective), b)
  assert.equal(providerForRun(effective), b)
  const route = resolveRoute({ config: effective, provider: b,
    options: { history: [{ role: 'user', content: '修改代码' }] }, emit() {} })
  assert.equal(route.provider, b)
  assert.equal(route.model, 'shared')
  assert.equal(effective.fallback.enabled, false)
  assert.equal(effective.fallback.attempts, 3)
  for (const [model, id] of [['obsolete', 'b'], ['shared', 'missing'], ['', 'b']]) {
    const invalid = withRequestedModel(cfg, model, id).config
    assert.equal(boundProvider(invalid), null)
    assert.throws(() => providerForRun(invalid), /指定的供应商已不可用/)
  }
  assert.equal(providerForRun(withRequestedModel(cfg, 'shared').config), a)
})

test('未显式指定场景时不发输入，指定失效时也不换家', async () => {
  const { cfg, config } = fixture()
  const calls = []
  const scene = load('scene.cjs', {
    './config.cjs': config,
    './llm.cjs': { chatStream: async (opts) => { calls.push(opts); return { content: 'ok' } } },
    './log.cjs': { info() {}, warn() {} }, './image-watch.cjs': {},
  })
  for (const id of ['title', 'suggest', 'prompt', 'translate']) {
    await assert.rejects(scene.call(id, { messages: [] }), /没有可用的指定模型/)
  }
  await assert.rejects(scene.ocr({ imageDataUrl: 'data:image/png;base64,AA' }), /OCR 需要指定/)
  cfg.scenes.prompt = { providerId: 'b', model: 'obsolete' }
  await assert.rejects(scene.call('prompt', { messages: [] }), /没有可用的指定模型/)
  assert.equal(calls.length, 0)
  cfg.scenes.prompt.model = 'shared'
  assert.equal((await scene.call('prompt', { messages: [] })).provider, b)
  assert.equal(calls[0].baseUrl, b.baseUrl)
})
