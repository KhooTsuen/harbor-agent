import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import catalog from '../electron/core/llm-native-catalog.cjs'
import http from '../electron/core/http.cjs'

const options = { baseUrl: 'https://relay.invalid/gateway', chatPath: '/tenant/api/chat', apiKey: 'fixture' }
const rows = ['qwen:latest', 'explicit:2', 'disagree', 'incomplete', 'mismatch', 'different-name', 'case', 'spaces', 'bad', 'unloaded', '__proto__']

async function list(ps) {
  const requests = []
  const network = {
    readTextLimited: http.readTextLimited,
    async fetch(url, init) {
      const endpoint = new URL(url).pathname.split('/').at(-1)
      assert.equal(url, `${options.baseUrl}/tenant/api/${endpoint}`)
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers.Authorization, 'Bearer fixture')
      requests.push(endpoint)
      if (endpoint === 'tags') return Response.json({ models: rows.map((model) => ({ model })) })
      if (endpoint === 'show') {
        return Response.json({
          model_info: { 'toy.context_length': 8192 },
          parameters: 'num_ctx 321',
        })
      }
      assert.equal(endpoint, 'ps')
      assert.equal(init.method, 'GET')
      assert.equal(init.body, undefined)
      return ps(init.signal)
    },
  }
  const result = await catalog.listNativeModels(catalog.nativeCatalog(options), network, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.deepEqual(result.models, rows.toSorted((a, b) => a.localeCompare(b)))
  assert.equal(requests.filter((request) => request === 'ps').length, 1)
  assert.ok(requests.every((request) => ['tags', 'show', 'ps'].includes(request)))
  return result.metadata
}

test('/api/ps 只赋予清单中原样匹配的 ID；不同或不完整的重复报告保持未知', async () => {
  const item = (model, context_length, extra) => ({ model, context_length, ...extra })
  const before = Date.now()
  const metadata = await list(() => Response.json({ models: [
    item('qwen', 7, { digest: 'same' }),
    item('qwen:latest', 4096, { name: 'qwen:latest', digest: 'same' }),
    item('qwen:latest', 4096),
    { name: 'explicit:2', context_length: 128 },
    item('disagree', 4096), item('disagree', 1024), item('disagree', 4096),
    item('incomplete', undefined), item('incomplete', 4096),
    item('mismatch', 512, { name: 'different-name' }), item('mismatch', 512),
    item('Case', 4096), item(' spaces ', 4096),
    item('bad', '1024'),
    item('running-but-absent', 4096), item('__proto__', 4096),
  ] }))
  assert.deepEqual(Object.keys(metadata).filter((id) => metadata[id].ollama_runtime_context), ['explicit:2', 'qwen:latest'])
  const sample = metadata['qwen:latest'].ollama_runtime_context
  assert.equal(sample.context_length, 4096)
  assert.ok(sample.sampled_at >= before && sample.sampled_at <= Date.now())
  assert.deepEqual(metadata['explicit:2'].ollama_runtime_context, { context_length: 128, sampled_at: sample.sampled_at })
  assert.equal(metadata['qwen:latest'].context_window, 8192)
  assert.equal(metadata.unloaded.context_window, 8192)
  assert.equal(Object.hasOwn(metadata, '__proto__'), false)
})

test('/api/ps 失败、重定向、异常响应和超长响应不影响已有清单', async () => {
  for (const ps of [
    () => { throw new Error('连接失败') },
    () => new Response('', { status: 404 }),
    () => new Response('', { status: 302, headers: { Location: 'https://other.invalid/' } }),
    () => new Response('{invalid'),
    () => Response.json({ models: [{ model: 'qwen:latest', context_length: 0 }] }),
    () => Response.json({ models: [{ model: 'qwen:latest', context_length: 2048 }], error: 'failed' }),
    () => new Response(`${JSON.stringify({ models: [{ model: 'qwen:latest', context_length: 2048 }] })}${' '.repeat(1024 * 1024)}`),
  ]) {
    const metadata = await list(ps)
    assert.deepEqual(metadata['qwen:latest'], { context_window: 8192 })
  }
})

test('/api/ps 无响应时在总时限后放行模型清单', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let psSignal
  const pending = list((signal) => {
    psSignal = signal
    return new Promise(() => {})
  })
  await setImmediate()
  assert.equal(psSignal.aborted, false)
  t.mock.timers.tick(3000)
  const metadata = await pending
  assert.equal(psSignal.aborted, true)
  assert.deepEqual(metadata['qwen:latest'], { context_window: 8192 })
})
