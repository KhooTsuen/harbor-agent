import assert from 'node:assert/strict'
import { test } from 'node:test'
import catalog from '../electron/core/llm-native-catalog.cjs'
import http from '../electron/core/http.cjs'

test('Ollama 批量查询详情限制数量和并发，详情失败时保留模型', async () => {
  const models = Array.from({ length: 40 }, (_, i) => `model-${String(i).padStart(2, '0')}`)
  const options = { baseUrl: 'http://127.0.0.1:11434', chatPath: '/api/chat' }
  let detailCalls = 0
  let psCalls = 0
  let active = 0
  let peak = 0
  const network = {
    readTextLimited: http.readTextLimited,
    async fetch(url, init) {
      assert.equal(init.redirect, 'error')
      if (url.endsWith('/api/tags')) return Response.json({ models: models.map((model) => ({ model })) })
      if (url.endsWith('/api/ps')) {
        psCalls++
        return new Response(null, { status: 404 })
      }
      assert.ok(url.endsWith('/api/show'))
      assert.ok(models.includes(JSON.parse(init.body).model))
      const call = detailCalls++
      peak = Math.max(peak, ++active)
      await new Promise(setImmediate)
      active--
      return call === 0 ? new Response(null, { status: 404 }) : Response.json({ capabilities: ['completion', 'vision'] })
    },
  }
  const result = await catalog.listNativeModels(catalog.nativeCatalog(options), network, AbortSignal.timeout(3000))
  assert.equal(result.ok, true)
  assert.deepEqual(result.models, models)
  assert.equal(detailCalls, 32)
  assert.equal(psCalls, 1)
  assert.equal(peak, 4)
  assert.equal(Object.keys(result.metadata).length, 31)
})
