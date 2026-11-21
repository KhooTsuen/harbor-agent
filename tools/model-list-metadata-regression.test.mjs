import assert from 'node:assert/strict'
import { test } from 'node:test'
import config from '../electron/core/config.cjs'
import http from '../electron/core/http.cjs'
import log from '../electron/core/log.cjs'
import llmProbe from '../electron/core/llm-probe.cjs'
import catalog from '../electron/core/model-list-metadata.cjs'
import providerHandler from '../electron/handlers/provider.cjs'

const { parseModelCatalog } = catalog

test('清单保持 ID 格式，只输出有来源的元数据', () => {
  const raw = { data: [
    ' plain ', null, { id: 'plain' }, { id: 9 }, ' ',
    { id: 'has-embedding-in-id', description: 'embedding model', context_window: '4096', max_output: -1 },
    {
      id: 'router', context_length: 100000, top_provider: { max_completion_tokens: 4096 },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text', 'image'] },
      supported_parameters: ['tools', 'stream'], description: 'fixture private upstream text',
    },
    { id: 'explicit', kind: 'chat', vision: false, streaming: false, tool_call: false, context_window: 1024, max_output: 256 },
    { id: 'text-only', object: 'model', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: [] },
    { id: ' image ', architecture: { output_modalities: ['image'] } },
    { id: 'audio', architecture: { output_modalities: ['audio'] } },
    { id: 'mixed', architecture: { output_modalities: ['audio', 'text'] } },
    { id: 'tool-audio', architecture: { output_modalities: ['audio'] }, supported_parameters: ['tool_choice'] },
    { id: 'ambiguous', type: 'rerank', kind: 'chat', context_length: 2048 },
  ] }
  const parsed = parseModelCatalog(raw)
  assert.deepEqual(parsed.models, ['ambiguous', 'audio', 'explicit', 'has-embedding-in-id', 'image', 'mixed', 'plain', 'router', 'text-only', 'tool-audio'])
  assert.deepEqual(parsed.metadata, {
    router: { context_window: 100000, max_output: 4096, vision: true, tool_call: true, streaming: true },
    explicit: { kind: 'chat', vision: false, streaming: false, tool_call: false, context_window: 1024, max_output: 256 },
    image: { kind: 'image_generation' }, audio: { kind: 'audio' },
    'tool-audio': { tool_call: true }, ambiguous: { context_window: 2048 },
  })
  assert.deepEqual(llmProbe.parseModelList(raw), parsed.models)
  assert.deepEqual(parseModelCatalog([' z ', { id: 'a' }, 'a']), { models: ['a', 'z'] })
  assert.deepEqual(parseModelCatalog(null), { models: [] })
})

test('忽略非法数值、继承字段、保留键与重复行冲突', () => {
  const withPrototype = Object.assign(Object.create({ kind: 'embedding', vision: true }), { id: 'inherited' })
  const invalidNumbers = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, '4096', null, true, {}]
    .map((value, i) => ({ id: `bad-${i}`, context_window: value, top_provider: { max_completion_tokens: value } }))
  const raw = [
    ...JSON.parse('[{"id":"__proto__","kind":"embedding"},{"id":"constructor","kind":"embedding"},{"id":"prototype","kind":"embedding"}]'),
    ...invalidNumbers, withPrototype, { id: 'unmapped', max_tokens: 8192, type: 'This is an embedding model' },
    { id: 'dupe', kind: 'embedding', context_window: 1024 },
    { id: 'dupe', kind: 'chat', tool_call: true },
    { id: 'dupe', kind: 'embedding', context_window: 1024 },
  ]
  const parsed = parseModelCatalog(raw)
  assert.deepEqual(parsed.metadata, { dupe: { context_window: 1024, tool_call: true } })
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.ok(parsed.models.includes(key))
    assert.equal(Object.hasOwn(parsed.metadata, key), false)
  }
  assert.equal({}.kind, undefined)
  assert.deepEqual(parseModelCatalog(Object.create({ data: [{ id: 'inherited' }] })), { models: [] })
})

function wire(t) {
  const target = {
    id: 'fixture', name: '测试供应商', kind: 'openai', baseUrl: 'https://relay.example.test/v1',
    chatPath: '/chat/completions', credentialRef: 'provider:fixture', models: ['embedding', 'plain', 'other'],
  }
  let key = 'fixture-key'
  let data = [
    { id: 'embedding', model_type: 'embedding', tool_call: true, vision: true, context_window: 1000, max_output: 200 },
    'plain', { id: 'other', kind: 'other' },
  ]
  const calls = []
  t.mock.method(config, 'get', () => ({ providers: [target] }))
  t.mock.method(config, 'hasKey', () => Boolean(key))
  t.mock.method(config, 'providerKey', () => key)
  t.mock.method(log, 'info', () => {})
  t.mock.method(http, 'fetch', async (url, init) => {
    calls.push({ url, init })
    return data instanceof Response ? data : Response.json({ data })
  })
  t.mock.method(http, 'fetchStream', async (url, init) => {
    calls.push({ url, init })
    return new Response(null, { status: 404 })
  })
  const handlers = new Map()
  providerHandler.register({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } })
  return {
    target, calls, setKey: (value) => { key = value }, setData: (value) => { data = value },
    list: () => handlers.get('provider:listModels')(null, target.id),
    probe: (model, extras) => handlers.get('provider:probe')(null, { ...extras, providerId: target.id, model }),
  }
}

test('主进程只用当前清单明确的非聊天用途跳测，探测不会自行刷新清单', async (t) => {
  const w = wire(t)
  const first = await w.probe('plain', { kind: 'embedding', metadata: { kind: 'embedding' } })
  assert.equal(w.calls.length, 1)
  assert.match(first.error, /连接探测失败/)
  assert.deepEqual(await w.list(), {
    ok: true, models: ['embedding', 'other', 'plain'],
    metadata: { embedding: { kind: 'embedding', tool_call: true, vision: true, context_window: 1000, max_output: 200 }, other: { kind: 'other' } },
  })
  assert.equal(w.calls[1].url, 'https://relay.example.test/v1/models')
  assert.equal(w.calls[1].init.headers.Authorization, 'Bearer fixture-key')
  const skipped = await w.probe('embedding', { metadata: { kind: 'chat' } })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.model, 'embedding')
  assert.match(skipped.error, /非聊天模型，已跳过/)
  assert.deepEqual(skipped.results, {})
  assert.deepEqual(skipped.notes, {})
  assert.equal(w.calls.length, 2)
  const other = await w.probe('other')
  assert.match(other.error, /连接探测失败/)
  assert.equal(w.calls.length, 3)
  assert.equal(JSON.parse(w.calls[2].init.body).max_tokens, 64)
  w.setKey('new-fixture-key')
  assert.match((await w.probe('embedding')).error, /连接探测失败/)
  assert.equal(w.calls[3].init.headers.Authorization, 'Bearer new-fixture-key')
  w.setKey('fixture-key')
  w.target.baseUrl = 'https://other.example.test/v1'
  assert.match((await w.probe('embedding')).error, /连接探测失败/)
  assert.equal(w.calls[4].url, 'https://other.example.test/v1/chat/completions')
  w.target.baseUrl = 'https://relay.example.test/v1'
  w.setData(['embedding', 'plain'])
  assert.deepEqual(await w.list(), { ok: true, models: ['embedding', 'plain'] })
  assert.match((await w.probe('embedding')).error, /连接探测失败/)
  assert.equal(w.calls.length, 7)
})

test('重叠刷新和刷新失败都不会恢复旧的非聊天证据', async (t) => {
  const w = wire(t)
  assert.equal((await w.list()).ok, true)
  const { promise, resolve } = Promise.withResolvers()
  const respond = t.mock.method(http, 'fetch', () => promise)
  const older = w.list()
  respond.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  assert.equal((await w.list()).ok, false)
  resolve(Response.json([{ id: 'embedding', kind: 'embedding' }]))
  assert.equal((await older).ok, true)
  assert.match((await w.probe('embedding')).error, /连接探测失败/)
  assert.equal(w.calls.at(-1).init.method, 'POST')
})

test('无 Key 仅放行明确回环 HTTP(S)，省略 Authorization，拒绝列表重定向', async (t) => {
  const w = wire(t)
  w.setKey('')
  for (const baseUrl of ['http://localhost:1234/v1', 'https://127.0.0.1/v1', 'http://[::1]:1234/v1']) {
    w.target.baseUrl = baseUrl
    assert.equal((await w.list()).ok, true)
    assert.match((await w.probe('plain')).error, /连接探测失败/)
    const [get, post] = w.calls.slice(-2)
    assert.equal(get.url, `${baseUrl}/models`)
    assert.equal(get.init.redirect, 'error')
    assert.equal(post.url, `${baseUrl}/chat/completions`)
    assert.equal(post.init.redirect, 'manual')
    assert.equal(Object.hasOwn(get.init.headers, 'Authorization'), false)
    assert.equal(Object.hasOwn(post.init.headers, 'Authorization'), false)
  }
  const count = w.calls.length
  for (const baseUrl of [
    'https://example.test/v1', 'http://localhost.example.test/v1', 'http://127.1/v1', 'http://127.0.0.2/v1',
    'ftp://localhost/v1', 'http://localhost./v1', 'http://user:pass@localhost/v1', 'http://localhost@remote.test/v1',
  ]) {
    w.target.baseUrl = baseUrl
    assert.equal((await w.list()).ok, false)
    assert.equal((await w.probe('plain')).ok, false)
    assert.equal(w.calls.length, count)
  }
  w.target.baseUrl = 'http://user:pass@localhost/v1'
  w.setKey('fixture-key')
  assert.match((await w.list()).error, /用户名或密码/)
  assert.match((await w.probe('plain')).error, /用户名或密码/)
  assert.equal(w.calls.length, count)
})
