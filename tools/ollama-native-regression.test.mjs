import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import ollama from '../electron/core/llm-ollama.cjs'

const { chatOllamaStream, isOllamaPath, ollamaModelsRequest, parseOllamaCatalog, ollamaModelDetails } = ollama
const options = {
  baseUrl: 'https://relay.invalid/gateway/', chatPath: '/tenant/api/chat',
  apiKey: 'offline-test-secret', model: 'qwen3:8b', messages: [{ role: 'user', content: '你好' }],
}
const line = (value) => `${JSON.stringify(value)}\r\n`
const delta = (message) => line({ message, done: false })
const end = (fields = {}) => line({ done: true, done_reason: 'stop', ...fields })
const call = (name, args, index) => ({ function: { name, arguments: args, index } })
const run = (body, opts = {}, report) => chatOllamaStream({ ...options, fetchImpl: async () => new Response(body), ...opts }, report)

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
  }), { headers: { 'Content-Type': 'application/x-ndjson' } })
}

test('识别指定原生端点并为模型清单保留代理前缀和可选 Bearer 鉴权', () => {
  for (const path of ['/api/chat', '/tenant/ollama-v1/api/chat', '/prefix.1/api/chat']) assert.equal(isOllamaPath(path), true)
  for (const path of [undefined, '/chat/completions', '/chat', '/v1/chat/completions', '/api/tags', '/api/chat/', 'api/chat', '/api/chat?q=1', '/api/chat#x', '//host/api/chat', '/x/../api/chat', '/x\\y/api/chat', '/%2e/api/chat', 'https://host/api/chat', '/api/chat\n']) {
    assert.equal(isOllamaPath(path), false, path)
  }
  assert.deepEqual(ollamaModelsRequest(options.baseUrl, options.chatPath, options.apiKey), {
    url: 'https://relay.invalid/gateway/tenant/api/tags', method: 'GET', redirect: 'error',
    headers: { Accept: 'application/json', Authorization: 'Bearer offline-test-secret' },
  })
  const local = ollamaModelsRequest('http://localhost:11434')
  assert.equal(local.url, 'http://localhost:11434/api/tags')
  assert.equal(new Headers(local.headers).has('authorization'), false)
  assert.throws(() => ollamaModelsRequest(options.baseUrl, '/v1/chat/completions'), /聊天端点/)
  for (const base of ['file:///api/chat', 'https://key:secret@host', 'https://host/?', 'https://host/#']) {
    assert.throws(() => ollamaModelsRequest(base), /接口地址/)
  }
})

test('模型清单只提取模型 ID，优先 model，回退 name，去重并排序', () => {
  const rows = { models: [null, 123, {}, { name: 'z:latest' }, { model: ' a:q4 ', name: 'different' },
    { name: 'a:q4' }, { model: 12, name: 'b' }, { model: '  ', name: 'c' },
    { name: '__proto__', details: { family: 'bert' }, streaming: true }] }
  assert.deepEqual(parseOllamaCatalog(rows), { models: ['__proto__', 'a:q4', 'b', 'c', 'z:latest'] })
  for (const raw of [null, {}, { models: [] }, { data: [{ id: 'x' }] }]) {
    assert.deepEqual(parseOllamaCatalog(raw), { models: [] })
  }
})

test('构建原生图片、函数工具、参数和工具结果请求', async () => {
  const tools = [{ type: 'function', function: { name: 'lookup', description: '查找', parameters: { type: 'object' }, strict: true } }]
  const messages = [
    { role: 'developer', content: '遵循规则' },
    { role: 'user', content: [{ type: 'text', text: '描述' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }, { type: 'text', text: '图片' }] },
    { role: 'assistant', content: null, reasoning_content: '正在查找', tool_calls: [
      { id: 'first', type: 'function', function: { name: 'lookup', arguments: '{"id":1}' } },
      { id: 'second', type: 'function', function: { name: 'lookup', arguments: '{"id":2}' } },
    ] },
    { role: 'tool', tool_call_id: 'second', content: '第二条' },
    { role: 'tool', tool_call_id: 'first', content: '第一条' },
  ]
  await run('', { messages, tools, topP: 0.8, temperature: 0, maxTokens: 12, think: true, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://relay.invalid/gateway/tenant/api/chat')
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.deepEqual(init.headers, {
      Accept: 'application/x-ndjson', 'Content-Type': 'application/json', Authorization: 'Bearer offline-test-secret',
    })
    assert.deepEqual(JSON.parse(init.body), {
      model: options.model, stream: true, think: true, options: { top_p: 0.8, temperature: 0, num_predict: 12 },
      messages: [
        { role: 'system', content: '遵循规则' },
        { role: 'user', content: '描述\n图片', images: ['AQID'] },
        { role: 'assistant', content: '', thinking: '正在查找', tool_calls: [
          { type: 'function', function: { index: 0, name: 'lookup', arguments: { id: 1 } } },
          { type: 'function', function: { index: 1, name: 'lookup', arguments: { id: 2 } } },
        ] },
        { role: 'tool', tool_name: 'lookup', content: '第一条' },
        { role: 'tool', tool_name: 'lookup', content: '第二条' },
      ],
      tools: [{ type: 'function', function: { name: 'lookup', description: '查找', parameters: { type: 'object' } } }],
    })
    return new Response(delta({ content: '结果' }) + end())
  } })
  await assert.rejects(run('', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.invalid/secret.png' } }] }],
    fetchImpl: async () => assert.fail('拒绝无效图片后仍发起请求'),
  }), /base64/)
})

test('按字节解析跨块 CRLF 和 UTF-8，读取终帧用量后关闭仍打开的响应', async () => {
  const usage = [], reports = [], content = [], reasoning = []
  let cancelled = false
  const body = '\r\n' + delta({ thinking: '思考😊' }) + delta({ content: '正文' }) +
    end({ message: { content: '最后' }, prompt_eval_count: 20, prompt_eval_cached_count: 8, eval_count: 7 })
  const result = await run('', {
    fetchImpl: async () => fragmented(body, { keepOpen: true, cancel: () => { cancelled = true } }),
    onContent: (text) => content.push(text), onReasoning: (text) => reasoning.push(text), onUsage: (value) => usage.push(value),
  }, (value) => reports.push(value))
  assert.equal(cancelled, true)
  const expectedUsage = { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27, prompt_tokens_details: { cached_tokens: 8 } }
  assert.equal(result.content, '正文最后')
  assert.equal(result.reasoning, '思考😊')
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.sawDone, true)
  assert.deepEqual(result.toolCalls, [])
  assert.deepEqual(result.usage, expectedUsage)
  assert.deepEqual(usage, [expectedUsage])
  assert.deepEqual(reports, [expectedUsage])
  assert.deepEqual(content, ['正文', '最后'])
  assert.deepEqual(reasoning, ['思考😊'])
  assert.ok(result.ttftMs >= 0 && result.latencyMs >= result.ttftMs)
  const withoutNewline = await run(end({ message: { content: 'EOF' }, prompt_eval_count: 0, eval_count: 0 }).trimEnd())
  assert.ok(withoutNewline.sawDone)
  assert.equal(withoutNewline.content, 'EOF')
  assert.deepEqual(withoutNewline.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
})

test('原生工具可复用或省略 index，完整终帧触发一次回调并且 ID 可用于回填', async () => {
  const notifications = []
  const body = delta({ tool_calls: [call('lookup', { id: 1 }, 0)] }) + delta({ tool_calls: [call('lookup', { id: 2 }, 0)] }) +
    end({ message: { tool_calls: [call('other', {})] } })
  const result = await run(body, { onToolCalls: (calls) => notifications.push(calls) })
  assert.deepEqual(result.toolCalls.map(({ name, arguments: args }) => [name, JSON.parse(args)]), [
    ['lookup', { id: 1 }], ['lookup', { id: 2 }], ['other', {}],
  ])
  assert.equal(new Set(result.toolCalls.map(({ id }) => id)).size, 3)
  assert.ok(result.toolCalls.every(({ id }) => /^call_/.test(id)))
  assert.deepEqual(notifications, [result.toolCalls])
  assert.equal(result.finishReason, 'tool_calls')
  const assistant = { role: 'assistant', content: result.content, tool_calls: result.toolCalls.map((tool) => ({
    id: tool.id, type: 'function', function: { name: tool.name, arguments: tool.arguments },
  })) }
  const results = result.toolCalls.map(({ id }, index) => ({ role: 'tool', tool_call_id: id, content: `输出 ${index}` })).reverse()
  await run('', {
    messages: [...options.messages, assistant, ...results],
    fetchImpl: async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body).messages.slice(2), [
        { role: 'tool', tool_name: 'lookup', content: '输出 0' },
        { role: 'tool', tool_name: 'lookup', content: '输出 1' },
        { role: 'tool', tool_name: 'other', content: '输出 2' },
      ])
      return new Response(end())
    },
  })
})

test('缺终帧、长度截断、错误帧或任一工具格式无效时，均不交付工具', async () => {
  const prefix = delta({ content: '部分内容', tool_calls: [call('lookup', {})] })
  const opts = { onToolCalls: () => assert.fail('不应交付未完成工具') }
  const partial = await run(prefix + line({ done_reason: 'stop', done: false }), opts)
  assert.deepEqual(partial.toolCalls, [])
  assert.equal(partial.sawDone, false)
  assert.equal(partial.finishReason, null)
  const limit = await run(prefix + end({ done_reason: 'length' }), opts)
  assert.deepEqual(limit.toolCalls, [])
  assert.equal(limit.sawDone, true)
  assert.equal(limit.finishReason, 'length')
  await assert.rejects(run(delta({ tool_calls: [call('lookup', {})] }), opts), /流已截断/)
  await assert.rejects(run(prefix + line({ error: options.apiKey }) + end(), opts), (error) => {
    assert.match(error.message, /流式错误/)
    assert.ok(!error.message.includes(options.apiKey))
    return true
  })
  for (const args of ['{}', [], null, undefined]) {
    await assert.rejects(run(prefix + end({ message: { tool_calls: [call('bad', args)] } }), opts), /缺少完整/)
  }
  await assert.rejects(run(end({ done_reason: 'tool_calls' }), opts), /缺少工具调用/)
  await assert.rejects(run(prefix + '{invalid\n' + end(), opts), /NDJSON 行格式无效/)
})

test('拒绝重定向并保留 HTTP 错误状态，只报告已知的错误体用量', async () => {
  for (const status of [302, 307]) {
    await assert.rejects(run('', { fetchImpl: async () => new Response(null, { status, headers: { Location: 'https://other.invalid/' } }) }),
      { status, message: /重定向/ })
  }
  const reported = []
  const error = { error: options.apiKey, prompt_eval_count: 4, eval_count: 1 }
  await assert.rejects(run('', { fetchImpl: async () => Response.json(error, { status: 500 }) }, (usage) => reported.push(usage)),
    { status: 500, message: 'Ollama 请求失败（HTTP 500）' })
  assert.deepEqual(reported, [{ prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }])
  const overLimit = JSON.stringify({ ...error, padding: ' '.repeat(256 * 1024) })
  await assert.rejects(run('', { fetchImpl: async () => new Response(overLimit, { status: 500 }) }, () => assert.fail('不应采用截断的错误体用量')),
    { status: 500 })
})

test('真实 fetch 不会向重定向目标发送模型清单、聊天或详情请求', async (t) => {
  const received = []
  const server = createServer((request, response) => {
    received.push(request.url)
    request.resume()
    response.writeHead(307, { Location: '/must-not-reach' }).end()
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const { url, ...init } = ollamaModelsRequest(baseUrl, '/api/chat', options.apiKey)
  await assert.rejects(fetch(url, init), /fetch failed/)
  await assert.rejects(chatOllamaStream({ ...options, baseUrl, chatPath: '/api/chat' }), /fetch failed/)
  assert.equal(await ollamaModelDetails({ ...options, baseUrl, chatPath: '/api/chat' }), undefined)
  assert.deepEqual(received, ['/api/tags', '/api/chat', '/api/show'])
})

test('设置独立的 NDJSON 行与响应总量上限', async () => {
  await assert.rejects(run(delta({ content: '图'.repeat(400_000) })), /NDJSON 行超过读取上限/)
  const block = delta({ content: 'x'.repeat(512 * 1024) })
  await assert.rejects(run(block.repeat(33) + end(), {
    fetchImpl: async () => fragmented(block.repeat(33) + end(), { size: 256 * 1024 }),
  }), /流响应体超过读取上限/)
})

test('连接挂起或响应读挂起时，超时和中断都能结束请求', async () => {
  const never = () => new Promise(() => {})
  const hanging = () => new Response(new ReadableStream({ pull: never }))
  await assert.rejects(run('', { fetchImpl: never, idleTimeoutMs: 20 }), /timeout/)
  await assert.rejects(run('', { fetchImpl: async () => hanging(), idleTimeoutMs: 20 }), /timeout/)
  for (const fetchImpl of [never, async () => hanging()]) {
    const controller = new AbortController()
    const pending = run('', { fetchImpl, signal: controller.signal })
    await setImmediate()
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
  }
})
