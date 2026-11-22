import assert from 'node:assert/strict'
import { test } from 'node:test'
import catalog from '../electron/core/llm-native-catalog.cjs'
import http from '../electron/core/http.cjs'
import kinds from '../electron/core/provider-kinds.cjs'

async function list(options, pages) {
  const requests = []
  const network = {
    readTextLimited: http.readTextLimited,
    async fetch(url, init) {
      assert.equal(init.redirect, 'error')
      requests.push({ url: new URL(url), headers: init.headers })
      assert.ok(pages.length, 'unexpected request')
      return Response.json(pages.shift())
    },
  }
  const result = await catalog.listNativeModels(catalog.nativeCatalog(options), network, AbortSignal.timeout(3000))
  return { requests, result }
}

test('Claude 清单按官方游标分页并保留视觉和令牌上限', async () => {
  const { requests, result } = await list({ baseUrl: 'https://claude.invalid/v1', chatPath: '/messages', apiKey: 'fixture' }, [
    { data: [{ id: 'claude-a', capabilities: { image_input: { supported: false } }, max_input_tokens: 8192, max_tokens: 4096 }], has_more: true, last_id: 'a +&b' },
    { data: [{ id: 'claude-b' }], has_more: false },
  ])
  assert.deepEqual(result, { ok: true, models: ['claude-a', 'claude-b'], metadata: {
    'claude-a': { kind: 'chat', vision: false, context_window: 8192, max_output: 4096 }, 'claude-b': { kind: 'chat' },
  } })
  assert.equal(requests[0].url.pathname, '/v1/models')
  assert.equal(requests[1].url.searchParams.get('after_id'), 'a +&b')
  assert.deepEqual(requests[0].headers, { 'anthropic-version': '2026-10-21', 'x-api-key': 'fixture' })
})

test('Gemini 跨页去重，忽略嵌入模型并拒绝重复游标', async () => {
  const options = { baseUrl: 'https://gemini.invalid/v1beta', chatPath: '/models/{model}:streamGenerateContent', apiKey: 'fixture' }
  const model = { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 4096 }
  const { requests, result } = await list(options, [
    { models: [model, { name: 'models/emb', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'next &?' },
    { models: [model] },
  ])
  assert.deepEqual(result, { ok: true, models: ['gemini-a'], metadata: { 'gemini-a': { context_window: 4096 } } })
  assert.equal(requests[1].url.searchParams.get('pageToken'), 'next &?')
  assert.deepEqual(requests[0].headers, { 'x-goog-api-key': 'fixture' })
  const repeated = { models: [model], nextPageToken: 'again' }
  assert.equal((await list(options, [repeated, repeated])).result.ok, false)
})

test('Ollama 原生清单与聊天仅对明确回环地址启用无密钥模式', async () => {
  const options = { baseUrl: 'http://127.0.0.1:11434', chatPath: '/api/chat' }
  const { requests, result } = await list(options, [
    { models: [{ model: 'tiny:latest' }] },
    { capabilities: ['completion', 'tools', 'vision'], model_info: { 'general.architecture': 'tiny', 'tiny.context_length': 4096 } },
    { models: [{ model: 'tiny:latest', context_length: 2048 }] },
  ])
  assert.deepEqual(result.models, ['tiny:latest'])
  assert.equal(result.ok, true)
  assert.equal(result.metadata?.['tiny:latest']?.context_window, 4096)
  assert.equal(result.metadata?.['tiny:latest']?.vision, true)
  assert.equal(result.metadata?.['tiny:latest']?.ollama_runtime_context?.context_length, 2048)
  assert.equal(requests[1].url.pathname, '/api/show')
  assert.equal(requests[2].url.pathname, '/api/ps')
  assert.equal(requests[0].url.pathname, '/api/tags')
  assert.equal(requests[0].headers.Authorization, undefined)
  assert.equal(kinds.canHttp(options, () => false), true)
  for (const baseUrl of ['http://127.1:11434', 'http://127.0.0.1@relay.invalid', 'https://relay.invalid']) {
    assert.equal(kinds.canHttp({ ...options, baseUrl }, () => false), false)
  }
  assert.equal(kinds.canHttp({ ...options, chatPath: '/chat/completions' }, () => false), false)
})
