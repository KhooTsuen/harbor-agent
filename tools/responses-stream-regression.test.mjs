import assert from 'node:assert/strict'
import { test } from 'node:test'
import responses from '../electron/core/llm-responses.cjs'

const { chatResponsesStream, fetchResponsesStream } = responses
const options = {
  baseUrl: 'https://relay.invalid/gateway/v1/', chatPath: '/tenant/responses',
  apiKey: 'never-echo-this', model: 'model-a', messages: [{ role: 'user', content: 'hi' }],
  fetchImpl: () => assert.fail('the harness must supply a mock'),
}
const encoder = new TextEncoder()
const frame = (type, data = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`
const completed = (output, fields = {}) => frame('response.completed', { response: { status: 'completed', output, ...fields } })
const call = (id, itemId, fields = {}) => ({ type: 'function_call', id: itemId, call_id: id, name: 'lookup', ...fields })
function sse(body, { chunkSize = 4096, stayOpen = false, cancel } = {}) {
  const bytes = encoder.encode(body)
  let offset = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset < bytes.length) {
        controller.enqueue(bytes.subarray(offset, offset + chunkSize))
        offset += chunkSize
      } else if (!stayOpen) controller.close()
    },
    cancel,
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}
const run = (body, opts = {}, report) => chatResponsesStream({ ...options, fetchImpl: async () => sse(body), ...opts }, report)

const rawUsage = {
  input_tokens: 20, output_tokens: 5, total_tokens: 25,
  input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 },
}
const mappedUsage = {
  prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
  prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 },
}

test('uses only the supplied URL/path and exposes a raw transport for probes', async () => {
  const signal = new AbortController().signal
  const expected = sse(completed([]))
  const result = await fetchResponsesStream({ ...options, signal, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://relay.invalid/gateway/v1/tenant/responses')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Authorization, 'Bearer never-echo-this')
    assert.equal(init.headers.Accept, 'text/event-stream')
    assert.equal(init.headers['Content-Type'], 'application/json')
    assert.equal(init.method, 'POST')
    assert.equal(init.signal.aborted, false)
    const body = JSON.parse(init.body)
    assert.equal(body.stream, true)
    assert.equal(body.store, false)
    assert.equal(body.model, options.model)
    return expected
  } })
  assert.equal(result, expected)
  await result.body.cancel()
})

test('default path stays unchanged when the caller does not pass one', async () => {
  await fetchResponsesStream({ ...options, chatPath: undefined, fetchImpl: async (url) => {
    assert.equal(url, 'https://relay.invalid/gateway/v1/chat/completions')
    return new Response(null)
  } })
})

test('decodes fragmented UTF-8, CRLF, comments, multiline data and terminal usage', async () => {
  const text = [], reasoning = [], billed = [], shown = []
  const payload = ': keepalive\r\nevent: response.output_text.delta\r\n' +
    'data: {"item_id":"msg_1",\r\ndata: "delta":"图😊"}\r\n\r\n' +
    frame('response.reasoning_summary_text.delta', { item_id: 'rs_1', summary_index: 0, delta: '思考' }) +
    frame('response.output_text.done', { item_id: 'msg_1', content_index: 0, text: '图😊说明' }) +
    completed([
      { id: 'msg_1', type: 'message', content: [{ type: 'output_text', text: '图😊说明' }] },
      { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: '思考' }] },
    ], { usage: rawUsage })
  let cancelled = false
  const result = await run(payload, {
    fetchImpl: async () => sse(payload, { chunkSize: 1, stayOpen: true, cancel: () => { cancelled = true } }),
    onContent: (part) => text.push(part), onReasoning: (part) => reasoning.push(part),
    onUsage: (usage) => shown.push(usage),
  }, (usage) => billed.push(usage))
  assert.equal(cancelled, true)
  assert.deepEqual(text, ['图😊', '说明'])
  assert.deepEqual(reasoning, ['思考'])
  assert.deepEqual(billed, [mappedUsage])
  assert.deepEqual(shown, [mappedUsage])
  assert.equal(result.content, '图😊说明')
  assert.equal(result.reasoning, '思考')
  assert.deepEqual(result.usage, mappedUsage)
  assert.deepEqual(result.toolCalls, [])
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.sawDone, true)
  assert.ok(result.ttftMs >= 0 && result.latencyMs >= result.ttftMs)
})

test('interleaved function deltas use call_id, resolving standard item_id-only events', async () => {
  const a = call('call_a', 'item_a'), b = call('call_b', 'item_b')
  const payload = frame('response.output_item.added', { item: a, output_index: 0 }) +
    frame('response.output_item.added', { item: b, output_index: 1 }) +
    frame('response.function_call_arguments.delta', { item_id: a.id, delta: '{"x":' }) +
    frame('response.function_call_arguments.delta', { call_id: b.call_id, delta: '{"x":2' }) +
    frame('response.function_call_arguments.delta', { item_id: a.id, delta: '1}' }) +
    frame('response.function_call_arguments.delta', { call_id: b.call_id, delta: '}' }) +
    frame('response.function_call_arguments.done', { item_id: a.id }) +
    frame('response.function_call_arguments.done', { call_id: b.call_id }) +
    completed([{ ...b, status: 'completed' }, { ...a, status: 'completed' }])
  const notifications = []
  const result = await run(payload, { onToolCalls: (calls) => notifications.push(calls) })
  const expected = [
    { id: 'call_b', name: 'lookup', arguments: '{"x":2}' },
    { id: 'call_a', name: 'lookup', arguments: '{"x":1}' },
  ]
  assert.deepEqual(result.toolCalls, expected)
  assert.deepEqual(notifications, [expected])
  assert.equal(result.finishReason, 'tool_calls')
})

test('terminal-only text and functions are usable; malformed calls are not relayed', async () => {
  const output = [
    { id: 'm', type: 'message', content: [{ type: 'output_text', text: '终态正文' }] },
    call('call_terminal', 'item_terminal', { arguments: '{"q":"终态参数"}', status: 'completed' }),
  ]
  const result = await run(completed(output))
  assert.equal(result.content, '终态正文')
  assert.equal(result.toolCalls[0].id, 'call_terminal')
  assert.equal(result.toolCalls[0].arguments, '{"q":"终态参数"}')
  for (const fields of [{ arguments: '{"x":' }, { arguments: '{}', status: 'in_progress' }]) {
    await assert.rejects(run(completed([call('c', 'i', fields)]), { onToolCalls: () => assert.fail() }), /函数/)
  }
  const staged = frame('response.output_item.done', { item: call('c', 'i', { arguments: '{}' }) })
  await assert.rejects(run(staged + completed(null), { onToolCalls: () => assert.fail() }), /完成帧输出无效/)
  const overridden = await run(staged + completed([call('c', 'i', { arguments: '{"final":true}' })]))
  assert.equal(overridden.toolCalls[0].arguments, '{"final":true}')
})

test('transport terminators, EOF and max token cutoff cannot relay even a completed item', async () => {
  const prefix = frame('response.output_text.delta', { delta: 'partial' }) +
    frame('response.output_item.done', { item: call('call_x', 'item_x', { arguments: '{}' }) })
  const opts = { onToolCalls: () => assert.fail('unconfirmed function reached the caller') }
  for (const suffix of ['', 'data: [DONE]\n\n', 'data: {"type":"response.completed"}']) {
    const result = await run(prefix + suffix, opts)
    assert.equal(result.content, 'partial')
    assert.equal(result.sawDone, false)
    assert.equal(result.finishReason, null)
    assert.deepEqual(result.toolCalls, [])
  }
  const limit = await run(prefix + frame('response.incomplete', {
    response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: rawUsage },
  }), opts)
  assert.equal(limit.finishReason, 'length')
  assert.equal(limit.sawDone, true)
  assert.deepEqual(limit.toolCalls, [])
  assert.deepEqual(limit.usage, mappedUsage)
  await assert.rejects(run('data: [DONE]\n\n'), /截断/)
})

test('redacts HTTP and SSE error bodies while preserving status and accounting', async () => {
  const secret = options.apiKey
  const reported = [], shown = []
  const verify = (status) => (err) => {
    assert.equal(err.status, status)
    assert.doesNotMatch(err.message, new RegExp(secret))
    assert.equal(err.cause, undefined)
    return true
  }
  await assert.rejects(chatResponsesStream({ ...options,
    onUsage: (usage) => shown.push(usage), fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: secret }, usage: rawUsage }), { status: 429, statusText: secret },
    ),
  }, (usage) => reported.push(usage)), verify(429))
  await assert.rejects(run(frame('response.failed', { response: { error: { message: secret }, usage: rawUsage } }),
    { onUsage: (usage) => shown.push(usage) }, (usage) => reported.push(usage)), verify(undefined))
  await assert.rejects(run(frame('response.incomplete', {
    response: { incomplete_details: { reason: secret } },
  })), verify(undefined))
  await assert.rejects(fetchResponsesStream({ ...options, fetchImpl: async () => { throw new Error(secret) } }), verify(undefined))
  assert.deepEqual(reported, [mappedUsage, mappedUsage])
  assert.deepEqual(shown, [])
})

test('bounds malformed events and total body bytes', async () => {
  await assert.rejects(run(`data: ${'x'.repeat(1024 * 1024)}`), /SSE 事件超过/)
  await assert.rejects(run(`data: {"secret":"${options.apiKey}"\n\n`), /^Error: Responses SSE 事件格式无效$/)
  const heartbeat = `:${'x'.repeat(512 * 1024)}\n\n`
  await assert.rejects(run(heartbeat.repeat(32)), /流响应体超过/)
})

test('aborts before headers even when the injected fetch ignores signal', async () => {
  const controller = new AbortController()
  let fetchSignal, started
  const ready = new Promise((resolve) => { started = resolve })
  const pending = fetchResponsesStream({ ...options, signal: controller.signal, fetchImpl: (_, init) => {
    fetchSignal = init.signal
    started()
    return new Promise(() => {})
  } })
  await ready
  controller.abort(options.apiKey)
  await assert.rejects(pending, { name: 'AbortError', message: 'aborted' })
  assert.equal(fetchSignal.aborted, true)
})

test('aborts a stalled reader and does not publish staged calls', async () => {
  const controller = new AbortController()
  let cancelled = false, received
  const ready = new Promise((resolve) => { received = resolve })
  const payload = frame('response.output_item.done', { item: call('c', 'i', { arguments: '{}' }) }) +
    frame('response.output_text.delta', { delta: 'partial' })
  const pending = run(payload, {
    signal: controller.signal, onContent: received, onToolCalls: () => assert.fail(),
    fetchImpl: async () => sse(payload, { stayOpen: true, cancel: () => { cancelled = true } }),
  })
  await ready
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
})

test('enforces header and stream idle timeouts and cancels a stalled body', async () => {
  let cancelled = false
  await assert.rejects(fetchResponsesStream({ ...options, idleTimeoutMs: 15, fetchImpl: () => new Promise(() => {}) }), /timeout/)
  await assert.rejects(run('', { idleTimeoutMs: 15,
    fetchImpl: async () => sse('', { stayOpen: true, cancel: () => { cancelled = true } }),
  }), /timeout/)
  assert.equal(cancelled, true)
})
