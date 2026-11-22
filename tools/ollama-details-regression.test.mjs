import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import ollama from '../electron/core/llm-ollama.cjs'

const { ollamaModelDetails } = ollama
const options = {
  baseUrl: 'https://relay.invalid/gateway/', chatPath: '/tenant/api/chat',
  apiKey: 'offline-test-secret', model: 'qwen3:8b',
}

function fragmented(text, { size = 1, keepOpen = false, cancel } = {}) {
  const bytes = Buffer.from(text)
  let offset = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset < bytes.length) {
        controller.enqueue(bytes.subarray(offset, offset + size))
        offset += size
      } else if (!keepOpen) controller.close()
    },
    cancel,
  }), { headers: { 'Content-Type': 'application/json' } })
}

const show = (raw, opts = {}) => ollamaModelDetails({ ...options, fetchImpl: async () => Response.json(raw), ...opts })

test('POST /api/show 保留反代前缀、可选鉴权和模型名，读取架构上下文而非运行参数', async () => {
  const model = 'namespace/vision-embed:latest'
  assert.deepEqual(await ollamaModelDetails({ ...options, model, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://relay.invalid/gateway/tenant/api/show')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.deepEqual(init.headers, {
      Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer offline-test-secret',
    })
    assert.deepEqual(JSON.parse(init.body), { model })
    return Response.json({
      capabilities: ['completion', 'tools', 'vision', 'thinking', 'audio'],
      parameters: 'num_ctx 2048\nnum_predict 128',
      model_info: { 'general.architecture': 'gemma4', 'gemma4.context_length': 131072, 'clip.context_length': 64 },
    })
  } }), { kind: 'chat', streaming: true, tool_call: true, vision: true, context_window: 131072 })
  let called = false
  assert.equal(await ollamaModelDetails({ baseUrl: 'http://localhost:11434', model, fetchImpl: async (url, init) => {
    called = true
    assert.equal(url, 'http://localhost:11434/api/show')
    assert.equal(new Headers(init.headers).has('Authorization'), false)
    return Response.json({})
  } }), undefined)
  assert.equal(called, true)
})

test('/api/show 只投影显式能力，旧版和异常详情保留未知', async () => {
  assert.deepEqual(await show({ capabilities: ['embedding'], model_info: { 'bert.context_length': 512 } }),
    { kind: 'embedding', tool_call: false, vision: false, context_window: 512 })
  assert.deepEqual(await show({ capabilities: ['completion', 'next-capability'] }),
    { kind: 'chat', streaming: true, tool_call: false, vision: false })
  assert.deepEqual(await show({ capabilities: ['image'] }), { kind: 'image_generation', tool_call: false, vision: false })
  assert.deepEqual(await show({ capabilities: ['speech'] }), { kind: 'audio', tool_call: false, vision: false })
  assert.deepEqual(await show({ capabilities: ['decision', 'vision'] }), { vision: true })
  assert.deepEqual(await show({ model_info: { 'bert.context_length': 512, 'bert.vision.context_length': 128 } }), { context_window: 512 })
  assert.deepEqual(await show({ capabilities: ['tools', null], model_info: { 'bert.context_length': 512 } }), { context_window: 512 })
  for (const raw of [null, [], {}, { capabilities: [] }, { capabilities: ['audio'] }, { capabilities: ['embedding', 'speech'] },
    { capabilities: ['next-capability'] }, { capabilities: 'completion' }, { error: 'bad gateway', capabilities: ['completion'] },
    { details: { family: 'qwen3', context_length: 1024 }, parameters: 'num_ctx 32768\nnum_predict 16384' },
    { model_info: { 'general.architecture': 'llama', 'bert.context_length': 512 } },
    { model_info: { 'llama.context_length': 32768, 'bert.context_length': 512 } },
    ...['32768', 0, 1.5, -1, Number.MAX_SAFE_INTEGER + 1].map((value) => ({ model_info: { 'llama.context_length': value } })),
  ]) assert.equal(await show(raw, { model: 'vision-embed-tools:latest' }), undefined, JSON.stringify(raw))
})

test('/api/show 拒绝异常 HTTP 和 JSON，并按解码字节限制流式响应', async () => {
  for (const fetchImpl of [
    async () => new Response('{invalid'),
    async () => new Response(Uint8Array.from([123, 255, 125])),
    async () => new Response(null, { status: 204 }),
    async () => Response.json({ capabilities: ['completion'] }, { status: 404 }),
    async () => Response.json({ capabilities: ['completion'] }, { status: 307, headers: { Location: '/other' } }),
  ]) assert.equal(await show({}, { fetchImpl }), undefined)
  let readWhole = false
  const fetchImpl = async () => ({ ok: true, status: 200, text: () => { readWhole = true; return '{}' } })
  assert.equal(await show({}, { fetchImpl }), undefined)
  assert.equal(readWhole, false)
  const redirected = Response.json({ capabilities: ['completion'] })
  Object.defineProperty(redirected, 'redirected', { value: true })
  assert.equal(await show({}, { fetchImpl: async () => redirected }), undefined)
  const validPrefix = JSON.stringify({ capabilities: ['completion'] })
  const maxBytes = 1024 * 1024
  assert.equal((await show({}, { fetchImpl: async () => fragmented(validPrefix.padEnd(maxBytes, ' '), { size: 65536 }) })).kind, 'chat')
  let cancelled = false
  const large = () => fragmented(validPrefix.padEnd(maxBytes, ' ') + ' ', {
    size: 65536, keepOpen: true, cancel: () => { cancelled = true },
  })
  assert.equal(await show({}, { fetchImpl: async () => large() }), undefined)
  assert.equal(cancelled, true)
  assert.equal(await show({}, { fetchImpl: async () => new Response(validPrefix, {
    headers: { 'Content-Length': String(maxBytes + 1) },
  }) }), undefined)
})

test('/api/show 总时限覆盖无响应连接和持续收到数据的响应体', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let connectionSignal
  const waiting = show({}, { fetchImpl: async (_url, init) => {
    connectionSignal = init.signal
    return new Promise(() => {})
  } })
  let bodyCancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{'))
      setTimeout(() => controller.enqueue(Buffer.from(' ')), 2000)
    },
    cancel() { bodyCancelled = true },
  })
  const reading = show({}, { fetchImpl: async () => new Response(body) })
  await setImmediate()
  t.mock.timers.tick(2000)
  await setImmediate()
  assert.equal(bodyCancelled, false)
  t.mock.timers.tick(1000)
  assert.equal(await waiting, undefined)
  assert.equal(await reading, undefined)
  await setImmediate()
  assert.equal(connectionSignal.aborted, true)
  assert.equal(bodyCancelled, true)
})

test('/api/show 主动取消抛 AbortError，并关闭迟到或挂起的响应', async () => {
  const aborted = AbortSignal.abort()
  let called = false
  await assert.rejects(show({}, { signal: aborted, fetchImpl: async () => { called = true } }), { name: 'AbortError' })
  assert.equal(called, false)

  for (const late of [true, false]) {
    const controller = new AbortController()
    let cancelled = false
    let deliver
    const response = new Response(new ReadableStream({ cancel() { cancelled = true } }))
    const pending = show({}, { signal: controller.signal, fetchImpl: async () => late ? new Promise((resolve) => { deliver = resolve }) : response })
    await setImmediate()
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    deliver?.(response)
    await setImmediate()
    assert.equal(cancelled, true)
  }
})
