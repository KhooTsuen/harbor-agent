import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import gemini from '../electron/core/llm-gemini.cjs'
import bodyAdapter from '../electron/core/llm-gemini-body.cjs'

const { chatGeminiStream, isGeminiPath, geminiModelsRequest, parseGeminiCatalog, bindGeminiMessage } = gemini
const { buildGeminiBody } = bodyAdapter
const chatPath = '/models/{model}:streamGenerateContent'
const model = 'gemini-3.1-pro-preview'
const apiKey = 'local-mock-key'
const user = { role: 'user', content: '你好' }
const options = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model, chatPath, apiKey, messages: [user] }
const frame = (event) => `data: ${JSON.stringify(event)}\r\n\r\n`
const candidate = (parts, finishReason) => ({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }] })
const fetchSse = (...events) => async () => new Response(events.map(frame).join(''), { headers: { 'Content-Type': 'text/event-stream' } })

function assistant(result) {
  return { role: 'assistant', content: result.content, tool_calls: result.toolCalls.map((call) => ({
    id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
  })) }
}

test('只有显式 Gemini 模板启动原生协议，模型清单按官方格式分页和投影', () => {
  assert.equal(isGeminiPath(chatPath), true)
  for (const path of ['/chat/completions', '/models/gemini:streamGenerateContent', `${chatPath}?alt=sse`, `/v1beta${chatPath}`]) {
    assert.equal(isGeminiPath(path), false)
  }
  const list = geminiModelsRequest(`${options.baseUrl}/`, chatPath, apiKey, 'opaque=+/&pageSize=1')
  const url = new URL(list.url)
  assert.equal(url.pathname, '/v1beta/models')
  assert.deepEqual([...url.searchParams], [['pageSize', '1000'], ['pageToken', 'opaque=+/&pageSize=1']])
  assert.deepEqual(list.headers, { 'x-goog-api-key': apiKey })
  assert.throws(() => geminiModelsRequest(options.baseUrl, '/messages', apiKey), /chatPath/)
  assert.throws(() => geminiModelsRequest(`${options.baseUrl}?key=leak`, chatPath), /baseUrl/)
  assert.deepEqual(parseGeminiCatalog({ models: [
    { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/a', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 564, outputTokenLimit: 145 },
    { name: 'models/a', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 999, outputTokenLimit: 145 },
    { name: 'models/b', supportedGenerationMethods: ['generateContent'], inputTokenLimit: -1 },
    { name: 'models/invalid/path', supportedGenerationMethods: ['generateContent'] },
  ], nextPageToken: 'opaque' }), { models: ['a', 'b'], metadata: { a: { max_output: 145 } } })
})

test('多模态输入、系统指令和函数声明转换成原生字段', () => {
  const parameters = { type: 'object', properties: { x: { type: 'integer' } }, additionalProperties: false }
  const messages = [{ role: 'system', content: '系统' }, { role: 'developer', content: '开发者' }, {
    role: 'user', content: [{ type: 'text', text: '图片' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'https://example.com/image.jpeg?size=1' } }],
  }]
  const tools = [{ type: 'function', function: { name: 'lookup', description: '查询', parameters } }]
  assert.deepEqual(buildGeminiBody({ ...options, messages, tools, temperature: 0, topP: 0.9, maxTokens: 256 }), {
    systemInstruction: { parts: [{ text: '系统' }, { text: '开发者' }] },
    contents: [{ role: 'user', parts: [{ text: '图片' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
      { fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.com/image.jpeg?size=1' } }] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', description: '查询', parametersJsonSchema: parameters }] }],
    generationConfig: { temperature: 0, topP: 0.9, maxOutputTokens: 256 },
  })
  assert.equal(buildGeminiBody({ ...options, maxTokens: 0 }).generationConfig, undefined)
  assert.throws(() => buildGeminiBody({ ...options, messages: [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: 'file:///private/picture.png' } },
  ] }] }), /Gemini 图片/)
})

test('本地 HTTP 模拟官方 SSE，拆分 UTF-8 和 CRLF，结束后读取用量尾帧', async (t) => {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push([req.method, req.url, req.headers, JSON.parse(Buffer.concat(chunks).toString())])
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const wire = Buffer.from(': heartbeat\r\n\r\n' + frame(candidate([{ thought: true, text: '推理' }])) +
      frame({ ...candidate([{ text: '答复' }], 'STOP'), usageMetadata: { promptTokenCount: 9, cachedContentTokenCount: 4 } }) +
      frame({ usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 2, toolUsePromptTokenCount: 1, totalTokenCount: 15 } }))
    const split = wire.indexOf(Buffer.from('推')) + 1
    res.write(wire.subarray(0, split))
    setImmediate(() => {
      res.write(wire.subarray(split, -1))
      setImmediate(() => res.end(wire.subarray(-1)))
    })
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const deltas = [], updates = [], usages = []
  const result = await chatGeminiStream({ ...options, model: `models/${model}`,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1beta`,
    onReasoning: (text) => deltas.push(['reason', text]), onContent: (text) => deltas.push(['content', text]),
    onUsage: (usage) => usages.push(usage),
  }, (usage) => updates.push(usage))
  const [[method, path, headers, body]] = requests
  assert.equal(method, 'POST')
  assert.equal(path, `/v1beta/models/${model}:streamGenerateContent?alt=sse`)
  assert.equal(headers['x-goog-api-key'], apiKey)
  assert.equal(headers.authorization, undefined)
  assert.equal(headers.accept, 'text/event-stream')
  assert.deepEqual(body, { contents: [{ role: 'user', parts: [{ text: '你好' }] }] })
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } }
  assert.deepEqual(deltas, [['reason', '推理'], ['content', '答复']])
  assert.deepEqual(usages, [usage])
  assert.equal(updates.length, 2)
  assert.deepEqual(updates.at(-1), usage)
  assert.equal(result.sawDone, true)
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.content, '答复')
  assert.equal(result.reasoning, '推理')
  assert.ok(result.ttftMs >= 0 && result.latencyMs >= result.ttftMs)
})

test('并行调用保留 ID、签名、原生 Part 顺序以及仅本地使用的回退 ID', async () => {
  const parts = [{ text: '开始' }, { functionCall: { id: 'native-1', name: 'lookup', args: { x: 1 } }, thoughtSignature: 'opaque-secret' },
    { functionCall: { name: 'lookup', args: { x: 2 } } }]
  const notified = []
  const result = await chatGeminiStream({ ...options, fetchImpl: fetchSse(candidate(parts, 'STOP')),
    onToolCalls: (calls) => notified.push(calls) })
  assert.equal(result.finishReason, 'tool_calls')
  assert.equal(result.toolCalls[0].id, 'native-1')
  assert.match(result.toolCalls[1].id, /^gemini_/)
  assert.deepEqual(notified, [result.toolCalls])
  assert.doesNotMatch(JSON.stringify(result), /opaque-secret/)
  const message = bindGeminiMessage(result, assistant(result))
  assert.doesNotMatch(JSON.stringify(message), /opaque-secret/)
  const replies = [{ role: 'tool', tool_call_id: result.toolCalls[1].id, content: '纯文本' },
    { role: 'tool', tool_call_id: 'native-1', content: '{"found":true}' }]
  const followup = { ...options, messages: [user, message, ...replies, { role: 'user', content: '补充' }] }
  const all = buildGeminiBody(followup).contents
  assert.deepEqual(all.slice(1), [{ role: 'model', parts }, { role: 'user', parts: [
    { functionResponse: { id: 'native-1', name: 'lookup', response: { result: { found: true } } } },
    { functionResponse: { name: 'lookup', response: { result: '纯文本' } } },
  ] }, { role: 'user', parts: [{ text: '补充' }] }])
  for (const changed of [{ ...followup, apiKey: 'another-key' }, { ...followup, model: 'another-model' },
    { ...followup, messages: [user, { ...message }, ...replies] }, { ...followup, messages: [user, message, replies[0]] }]) {
    assert.doesNotMatch(JSON.stringify(buildGeminiBody(changed)), /opaque-secret/)
  }
})

test('重组交错的 Gemini 函数分片，保留首见顺序、签名和原生 ID', async () => {
  const part = (functionCall, thoughtSignature) => ({ functionCall, ...(thoughtSignature ? { thoughtSignature } : {}) })
  const a = { id: 'a', name: 'lookup' }
  const b = { id: 'b', name: 'lookup' }
  const notified = []
  const result = await chatGeminiStream({ ...options, onToolCalls: (calls) => notified.push(calls), fetchImpl: fetchSse(
    candidate([{ text: '开始' }, part({ ...a, willContinue: true, partialArgs: [
      { jsonPath: '$.places[0].city', stringValue: 'San ', willContinue: true },
      { jsonPath: '$.places[1].city', stringValue: '上海' },
    ] }, 'first-signature')]),
    candidate([part({ ...b, willContinue: true, partialArgs: [{ jsonPath: '$.n', numberValue: 0 }] })]),
    candidate([part({ id: 'b', partialArgs: [{ jsonPath: '$.enabled', boolValue: false }] }, 'second-signature')]),
    candidate([part({ id: 'a', partialArgs: [
      { jsonPath: `$['places'][0]["city"]`, stringValue: 'Francisco' },
      { jsonPath: `$['a.b']`, nullValue: 'NULL_VALUE' },
    ] })], 'STOP'),
  ) })
  const expected = [{ places: [{ city: 'San Francisco' }, { city: '上海' }], 'a.b': null }, { n: 0, enabled: false }]
  assert.equal(result.finishReason, 'tool_calls')
  assert.deepEqual(result.toolCalls.map(({ id, name, arguments: args }) => [id, name, JSON.parse(args)]),
    [['a', 'lookup', expected[0]], ['b', 'lookup', expected[1]]])
  assert.deepEqual(notified, [result.toolCalls])
  assert.doesNotMatch(JSON.stringify(result), /signature/)
  const message = bindGeminiMessage(result, assistant(result))
  const replies = ['b', 'a'].map((id) => ({ role: 'tool', tool_call_id: id, content: 'null' }))
  const followup = { ...options, provider: { id: 'provider' }, messages: [user, message, ...replies] }
  const { contents } = buildGeminiBody({ ...followup, provider: undefined })
  // Compare the outbound JSON, including its opaque Part fields and the response pairing.
  assert.deepEqual(JSON.parse(JSON.stringify(contents.slice(1))), [{ role: 'model', parts: [
    { text: '开始' }, part({ ...a, args: expected[0] }, 'first-signature'), part({ ...b, args: expected[1] }, 'second-signature'),
  ] }, { role: 'user', parts: [
    { functionResponse: { ...a, response: { result: null } } },
    { functionResponse: { ...b, response: { result: null } } },
  ] }])
  assert.doesNotMatch(JSON.stringify(buildGeminiBody(followup)), /signature/)
})

test('无 ID 分片可以串行续接，但有歧义的分片不能执行', async () => {
  const part = (functionCall) => ({ functionCall })
  const start = part({ name: 'lookup', willContinue: true })
  const end = part({ partialArgs: [{ jsonPath: '$.value', stringValue: 'ok' }] })
  const result = await chatGeminiStream({ ...options, fetchImpl: fetchSse(candidate([start, end, start, end], 'STOP')) })
  assert.equal(new Set(result.toolCalls.map(({ id }) => id)).size, 2)
  assert.deepEqual(result.toolCalls.map(({ arguments: args }) => JSON.parse(args)), [{ value: 'ok' }, { value: 'ok' }])
  const message = bindGeminiMessage(result, assistant(result))
  const replies = result.toolCalls.map(({ id }) => ({ role: 'tool', tool_call_id: id, content: 'null' }))
  const { contents } = buildGeminiBody({ ...options, messages: [user, message, ...replies] })
  assert.equal(contents[1].parts[0].functionCall.id, undefined)
  assert.equal(contents[2].parts[0].functionResponse.id, undefined)
  await assert.rejects(chatGeminiStream({ ...options, fetchImpl: fetchSse(candidate([
    part({ ...start.functionCall, id: 'a' }), part({ ...start.functionCall, id: 'b' }), end,
  ], 'STOP')), onToolCalls: () => assert.fail('不能交付归属不明的分片') }), /参数不完整或无效/)
})

test('只有所有调用和参数都完成且收到 STOP 后才交付分片调用', async () => {
  const start = { functionCall: { name: 'lookup', id: 'a', willContinue: true,
    partialArgs: [{ jsonPath: '$.value', stringValue: 'a', willContinue: true }] } }
  const end = { functionCall: { id: 'a', partialArgs: [{ jsonPath: '$.value', stringValue: 'b' }] } }
  const good = { functionCall: { name: 'lookup', id: 'b', args: {} } }
  const onToolCalls = () => assert.fail('不能交付异常或未完成的调用')
  const stream = (...events) => chatGeminiStream({ ...options, fetchImpl: fetchSse(...events), onToolCalls })
  await assert.rejects(stream(candidate([good, start], 'STOP')), /参数不完整或无效/)
  await assert.rejects(stream(candidate([start, { functionCall: { id: 'a' } }], 'STOP')), /参数不完整或无效/)
  await assert.rejects(stream(candidate([start]), candidate([end])), /截断/)
  await assert.rejects(chatGeminiStream({ ...options, onToolCalls,
    fetchImpl: async () => new Response(frame(candidate([start, end])) + 'data: [DONE]\r\n\r\n'),
  }), /没有返回任何内容/)
  await assert.rejects(stream(candidate([start]), { candidates: [{ index: 1, content: { parts: [end] } }] },
    candidate([], 'STOP')), /参数不完整或无效/)
  const length = await stream(candidate([good, start], 'MAX_TOKENS'))
  assert.deepEqual([length.finishReason, length.toolCalls], ['length', []])
  await assert.rejects(stream(candidate([start, end], 'STOP'), { error: { code: 503 } }), { status: 503 })
  await assert.rejects(stream(candidate([start, end, end], 'STOP')), /参数不完整或无效/)

  for (const partialArgs of [
    [{ jsonPath: '$.*', numberValue: 1 }],
    [{ jsonPath: '$.value[999999]', numberValue: 1 }],
    [{ jsonPath: '$.value', stringValue: 'x', boolValue: false }],
    [{ jsonPath: '$.value', numberValue: 1 }, { jsonPath: '$.value.nested', numberValue: 2 }],
  ]) {
    await assert.rejects(stream(candidate([{ functionCall: { name: 'lookup', partialArgs } }], 'STOP')), /参数不完整或无效/)
  }
  const big = '界'.repeat(180_000)
  const args = (id) => ({ functionCall: { id, name: 'lookup', args: { big } } })
  const fragment = (id) => ({ functionCall: { id, name: 'lookup', partialArgs: [{ jsonPath: '$.big', stringValue: big }] } })
  await assert.rejects(stream(candidate([args('x')]), candidate([args('y')], 'STOP')), /参数超过总上限/)
  await assert.rejects(stream(candidate([fragment('x')]), candidate([fragment('y')], 'STOP')), /参数超过总上限/)
})

test('多步工具请求重放每个已绑定回合，旧历史的孤立结果转为普通文本', async () => {
  const results = []
  const history = [user]
  for (const n of [1, 2]) {
    const parts = [{ functionCall: { id: `id-${n}`, name: 'lookup', args: { n } }, thoughtSignature: `signature-${n}` }]
    const result = await chatGeminiStream({ ...options, messages: history, fetchImpl: fetchSse(candidate(parts, 'STOP')) })
    history.push(bindGeminiMessage(result, assistant(result)), { role: 'tool', tool_call_id: `id-${n}`, content: 'null' })
    results.push({ role: 'model', parts }, { role: 'user', parts: [
      { functionResponse: { id: `id-${n}`, name: 'lookup', response: { result: null } } },
    ] })
  }
  const orphan = { role: 'tool', tool_call_id: 'orphan', content: '旧结果' }
  const { contents } = buildGeminiBody({ ...options, messages: [...history, user, orphan] })
  assert.deepEqual(contents.slice(1, -2), results)
  assert.match(contents.at(-1).parts[0].text, /未配对.*旧结果/)
})

test('截断、拒绝、非正常结束和无效参数均不触发工具', async () => {
  const parts = [{ functionCall: { name: 'lookup', args: {} } }]
  const onToolCalls = () => assert.fail('不能执行未完成的函数调用')
  const call = (...events) => chatGeminiStream({ ...options, fetchImpl: fetchSse(...events), onToolCalls })
  await assert.rejects(call(candidate(parts)), /截断/)
  await assert.rejects(chatGeminiStream({ ...options, onToolCalls,
    fetchImpl: async () => new Response(frame(candidate(parts)) + 'data: [DONE]\r\n\r\n'),
  }), /没有返回任何内容/)
  const partial = await call(candidate([{ text: '部分文本' }, ...parts]))
  assert.deepEqual([partial.sawDone, partial.finishReason, partial.toolCalls], [false, null, []])
  const length = await call(candidate(parts, 'MAX_TOKENS'))
  assert.deepEqual([length.sawDone, length.finishReason, length.toolCalls], [true, 'length', []])
  const blocked = await call({ promptFeedback: { blockReason: 'PROMPT_INJECTION' } })
  assert.deepEqual([blocked.sawDone, blocked.finishReason, blocked.toolCalls], [true, 'content_filter', []])
  await assert.rejects(call(candidate(parts, 'MALFORMED_FUNCTION_CALL')), /异常原因/)
  await assert.rejects(call(candidate([{ functionCall: { name: 'lookup', args: [] } }], 'STOP')), /参数不完整或无效/)
  const usage = []
  await assert.rejects(chatGeminiStream({ ...options, fetchImpl: fetchSse({ error: { code: 429, message: 'key in error' },
    usageMetadata: { promptTokenCount: 5 } }) }, (counts) => usage.push(counts)),
  (error) => error.status === 429 && !error.message.includes('key in error'))
  assert.equal(usage.at(-1).prompt_tokens, 5)
})

test('拒绝危险模型路径、保留重定向状态和支持主动取消', async () => {
  let attempted = false
  const fetchImpl = async (_url, init) => {
    attempted = true
    assert.equal(init.redirect, 'manual')
    return new Response('', { status: 307, headers: { Location: 'https://example.com' } })
  }
  await assert.rejects(chatGeminiStream({ ...options, model: 'x/../y?key=leak', fetchImpl }), /有效的模型 ID/)
  assert.equal(attempted, false)
  await assert.rejects(chatGeminiStream({ ...options, fetchImpl }), { status: 307 })
  await assert.rejects(chatGeminiStream({ ...options, fetchImpl, signal: AbortSignal.abort() }), { name: 'AbortError' })
})
