import assert from 'node:assert/strict'
import { test } from 'node:test'
import anthropic from '../electron/core/llm-anthropic.cjs'

const { chatAnthropicStream } = anthropic
const options = {
  baseUrl: 'https://relay.invalid/gateway/v1/', chatPath: '/tenant/messages',
  apiKey: 'offline-test-secret', model: 'claude-test', messages: [{ role: 'user', content: 'hi' }],
}
const encoder = new TextEncoder()
const frame = (type, data = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`
const start = (index, content_block) => frame('content_block_start', { index, content_block })
const delta = (index, payload) => frame('content_block_delta', { index, delta: payload })
const stop = (index) => frame('content_block_stop', { index })
const tool = (index, id, input = {}) => start(index, { type: 'tool_use', id, name: 'lookup', input })
const json = (index, partial_json) => delta(index, { type: 'input_json_delta', partial_json })
const end = (stop_reason, usage) => frame('message_delta', { delta: { stop_reason }, usage }) + frame('message_stop')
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
const run = (body, opts = {}, report) => chatAnthropicStream({ ...options, fetchImpl: async () => sse(body), ...opts }, report)

const startUsage = { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 }
const usageAt = (output) => ({ prompt_tokens: 30, completion_tokens: output, total_tokens: 30 + output,
  prompt_tokens_details: { cached_tokens: 7, cache_creation_tokens: 3 } })

test('uses Messages path, native auth, version, transport, and builder', async () => {
  for (const [chatPath, suffix] of [[options.chatPath, '/tenant/messages'], [undefined, '/messages']]) {
    const result = await run('', { chatPath, reasoningEffort: 'high', maxTokens: 48, fetchImpl: async (url, init) => {
      assert.equal(url, `https://relay.invalid/gateway/v1${suffix}`)
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'manual')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('x-api-key'), options.apiKey)
      assert.equal(headers.get('anthropic-version'), '2026-10-21')
      assert.equal(headers.get('authorization'), null)
      assert.equal(headers.get('accept'), 'text/event-stream')
      assert.equal(headers.get('content-type'), 'application/json')
      const body = JSON.parse(init.body)
      assert.equal(body.model, options.model)
      assert.equal(body.stream, true)
      assert.equal(body.max_tokens, 48)
      assert.equal(body.thinking, undefined)
      return sse(frame('message_start') + end('end_turn'))
    } })
    assert.equal(result.sawDone, true)
  }
})

test('decodes fragmented CRLF and UTF-8, and merges cumulative usage with cache counts', async () => {
  const deltas = [], reasoning = [], reported = [], shown = []
  let cancelled = false
  const payload = ': heartbeat\r\n\r\n' + frame('message_start', { message: { usage: startUsage } }) +
    start(0, { type: 'thinking', thinking: '' }) + delta(0, { type: 'thinking_delta', thinking: '摘要' }) +
    delta(0, { type: 'signature_delta', signature: options.apiKey }) + stop(0) +
    start(1, { type: 'text', text: '初' }) +
    'event: content_block_delta\r\ndata: {"index":1,\r\ndata: "delta":{"type":"text_delta","text":"图😊"}}\r\n\r\n' +
    stop(1) + frame('ping') + frame('message_delta', { usage: { output_tokens: 4 } }) +
    end('end_turn', { output_tokens: 8 })
  const result = await run(payload, {
    fetchImpl: async () => sse(payload, { chunkSize: 1, stayOpen: true, cancel: () => { cancelled = true } }),
    onContent: (text) => deltas.push(text), onReasoning: (text) => reasoning.push(text), onUsage: (usage) => shown.push(usage),
  }, (usage) => reported.push(usage))
  assert.equal(cancelled, true)
  assert.deepEqual(deltas, ['初', '图😊'])
  assert.deepEqual(reasoning, ['摘要'])
  assert.deepEqual(reported, [usageAt(1), usageAt(4), usageAt(8)])
  assert.deepEqual(shown, [usageAt(8)])
  assert.deepEqual(result.usage, usageAt(8))
  assert.equal(result.content, '初图😊')
  assert.equal(result.reasoning, '摘要')
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.sawDone, true)
  assert.ok(result.ttftMs >= 0 && result.latencyMs >= result.ttftMs)
})

test('collects complete client tools by content index and delivers only at message_stop', async () => {
  const prefix = tool(4, 'tool_b') + tool(1, 'tool_a') + json(4, '{"q":') + json(1, '{"n"') +
    json(4, '"二"}') + json(1, ':1}') + stop(4) + stop(1) + tool(5, 'tool_noargs') + stop(5) +
    start(6, { type: 'server_tool_use', id: 'server', name: 'web_search', input: {} }) + stop(6)
  const notifications = []
  const result = await run(prefix + end('tool_use'), { onToolCalls: (calls) => notifications.push(calls) })
  const expected = [
    { id: 'tool_a', name: 'lookup', arguments: '{"n":1}' },
    { id: 'tool_b', name: 'lookup', arguments: '{"q":"二"}' },
    { id: 'tool_noargs', name: 'lookup', arguments: '{}' },
  ]
  assert.deepEqual(result.toolCalls, expected)
  assert.deepEqual(notifications, [expected])
  assert.equal(result.finishReason, 'tool_calls')
  assert.equal(result.sawDone, true)
})

test('truncation, max tokens and incomplete tool batches do not publish calls', async () => {
  const prefix = start(0, { type: 'text', text: 'partial' }) + stop(0) + tool(1, 'done') + stop(1)
  const opts = { onToolCalls: () => assert.fail('unconfirmed tool call published') }
  for (const suffix of ['', 'data: [DONE]\n\n', 'data: {"type":"message_stop"}']) {
    const result = await run(prefix + suffix, opts)
    assert.deepEqual(result.toolCalls, [])
    assert.equal(result.sawDone, false)
    assert.equal(result.finishReason, null)
  }
  const limit = await run(prefix + tool(2, 'partial') + json(2, '{') + end('max_tokens'), opts)
  assert.equal(limit.finishReason, 'length')
  assert.deepEqual(limit.toolCalls, [])
  assert.equal(limit.sawDone, true)
  await assert.rejects(run(tool(0, 't') + stop(0), opts), /截断/)
  await assert.rejects(run(prefix + tool(2, 'unclosed') + end('tool_use'), opts), /完成信息/)
  for (const invalid of ['{', '[]', 'null']) {
    await assert.rejects(run(prefix + tool(2, 'invalid') + json(2, invalid) + stop(2) + end('tool_use'), opts), /参数/)
  }
  await assert.rejects(run(prefix + tool(2, 'done') + stop(2) + end('tool_use'), opts), /完成信息/)
})

test('preserves HTTP status and strips upstream error details', async () => {
  const secret = options.apiKey
  const shown = [], reported = []
  const check = (status) => (error) => {
    assert.equal(error.status, status)
    assert.ok(!error.message.includes(secret))
    assert.equal(error.cause, undefined)
    return true
  }
  const opts = { onUsage: (usage) => shown.push(usage) }
  for (const status of [302, 429]) {
    let requests = 0
    await assert.rejects(run('', { ...opts, fetchImpl: async () => {
      requests++
      return new Response(JSON.stringify({ error: { message: secret }, usage: startUsage }), {
        status, statusText: secret, headers: { Location: `https://other.invalid/${secret}` },
      })
    } }, (usage) => reported.push(usage)), check(status))
    assert.equal(requests, 1)
  }
  await assert.rejects(run(frame('error', { error: { message: secret }, usage: startUsage }), opts,
    (usage) => reported.push(usage)), check(undefined))
  await assert.rejects(run(`data: {"detail":"${secret}"\n\n`, opts), check(undefined))
  await assert.rejects(run('', { fetchImpl: async () => { throw new Error(secret) } }), check(undefined))
  assert.deepEqual(shown, [])
  assert.deepEqual(reported, [usageAt(1), usageAt(1), usageAt(1)])
})

test('handles caller abort and idle timeout even for uncooperative fetch and stalled SSE', async () => {
  const controller = new AbortController()
  let started, signal
  const ready = new Promise((resolve) => { started = resolve })
  const pending = run('', { signal: controller.signal, fetchImpl: (_, init) => {
    signal = init.signal
    started()
    return new Promise(() => {})
  } })
  await ready
  controller.abort(options.apiKey)
  await assert.rejects(pending, { name: 'AbortError', message: 'aborted' })
  assert.equal(signal.aborted, true)
  let cancelled = false
  await assert.rejects(run('', { idleTimeoutMs: 15,
    fetchImpl: async () => sse('', { stayOpen: true, cancel: () => { cancelled = true } }),
  }), /timeout/)
  assert.equal(cancelled, true)
})
