import assert from 'node:assert/strict'
import { test } from 'node:test'
import anthropic from '../electron/core/llm-anthropic.cjs'
import body from '../electron/core/llm-anthropic-body.cjs'
import native from '../electron/core/llm-native-protocol.cjs'

const { chatAnthropicStream, bindAnthropicMessage } = anthropic
const { bindNativeMessage } = native
const { buildAnthropicBody } = body
const provider = { id: 'claude', credentialRef: 'provider:claude', extraBody: { thinking: { type: 'adaptive' } } }
const prompt = { role: 'user', content: '请查找两个项目' }
const options = {
  baseUrl: 'https://relay.invalid/v1', chatPath: '/messages', provider, model: 'claude-offline',
  apiKey: 'offline-key', messages: [prompt],
}
const frame = (type, fields) => `data: ${JSON.stringify({ type, ...fields })}\n\n`
const start = (index, content_block) => frame('content_block_start', { index, content_block })
const delta = (index, type, fields) => frame('content_block_delta', { index, delta: { type, ...fields } })
const stop = (index) => frame('content_block_stop', { index })
const end = (reason) => frame('message_delta', { delta: { stop_reason: reason } }) + frame('message_stop')
const tool = (id, input) => ({ type: 'tool_use', id, name: 'lookup', input })
const opaque = '  第一/+/=\n第二==  '
const redacted = { type: 'redacted_thinking', data: ' encrypted/+== ' }
const text = { type: 'text', text: '准备查询。' }
const expected = [
  { type: 'thinking', thinking: '思考摘要。', signature: opaque }, tool('call_a', { x: 1 }), redacted, text,
  { type: 'thinking', thinking: '', signature: 'second-signature' }, tool('call_b', {}),
]
const stream = ({ signature = opaque, closeFirst = true, unsupported = false, reason = 'tool_use' } = {}) =>
  frame('message_start', { message: { content: [] } }) +
  start(0, { type: 'thinking', thinking: '思考', signature: '' }) +
  delta(0, 'thinking_delta', { thinking: '摘要。' }) +
  delta(0, 'signature_delta', { signature: signature.slice(0, 5) }) +
  delta(0, 'signature_delta', { signature: signature.slice(5) }) + (closeFirst ? stop(0) : '') +
  start(1, tool('call_a', {})) + delta(1, 'input_json_delta', { partial_json: '{"x":' }) +
  delta(1, 'input_json_delta', { partial_json: '1}' }) + stop(1) +
  start(2, redacted) + stop(2) + start(3, { type: 'text', text: '' }) +
  delta(3, 'text_delta', { text: text.text }) + stop(3) +
  start(4, expected[4]) + stop(4) + start(5, tool('call_b', {})) + stop(5) +
  (unsupported ? start(6, { type: 'unknown' }) + stop(6) : '') +
  (reason === null ? '' : reason === '' ? frame('message_stop') : end(reason))

function assistantMessage(result, bind = bindAnthropicMessage) {
  return bind(result, {
    role: 'assistant', content: result.content,
    tool_calls: result.toolCalls.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args } })),
  })
}
const output = (id) => ({ role: 'tool', tool_call_id: id, content: `结果 ${id}` })
const initial = (payload, overrides = {}) => chatAnthropicStream({
  ...options, fetchImpl: async () => new Response(payload), ...overrides,
})
const continuation = (message, results = [output('call_a'), output('call_b')], overrides = {}) =>
  ({ ...options, messages: [prompt, message, ...results], ...overrides })
function assertNoReplay(request) {
  assert.doesNotMatch(JSON.stringify(request), /signature|redacted_thinking|思考摘要/)
}

test('explicitly enabled thinking replays the ordered assistant message on the wire without exposing opaque data', async () => {
  const reasoning = []
  const result = await initial(stream(), { onReasoning: (part) => reasoning.push(part) })
  const assistant = assistantMessage(result, bindNativeMessage)
  assert.equal(result.reasoning, '')
  assert.deepEqual(reasoning, [])
  assertNoReplay({ result, assistant })
  const args = continuation(assistant, [output('call_b'), output('call_a'), { role: 'user', content: '说明' }])
  const detached = buildAnthropicBody(args)
  detached.messages[1].content[0].signature = 'caller-mutated'
  let wire
  await chatAnthropicStream({ ...args, fetchImpl: async (_url, init) => {
    wire = JSON.parse(init.body)
    return new Response(end('end_turn'))
  } })
  assert.deepEqual(wire.thinking, { type: 'adaptive', display: 'omitted' })
  assert.deepEqual(wire.messages[1], { role: 'assistant', content: expected })
  assert.deepEqual(wire.messages[2].content.map(({ type }) => type), ['tool_result', 'tool_result', 'text'])
  assert.deepEqual(wire.messages[2].content.slice(0, 2).map(({ tool_use_id }) => tool_use_id), ['call_b', 'call_a'])
})

test('replay is scoped to the exact endpoint, model, provider, credentials and thinking configuration', async () => {
  const assistant = assistantMessage(await initial(stream()))
  for (const override of [
    { baseUrl: 'https://different.invalid/v1' }, { chatPath: '/other/messages' }, { model: 'other-model' },
    { provider: { ...provider, id: 'other-provider' } }, { provider: { ...provider, id: '' } },
    { provider: { ...provider, kind: 'other-kind' } },
    { provider: { ...provider, credentialRef: 'provider:other' } }, { apiKey: 'rotated-key' },
    { provider: { ...provider, extraBody: {} } },
    { provider: { ...provider, extraBody: { thinking: { type: 'adaptive', display: 'summarized' } } } },
  ]) assertNoReplay(buildAnthropicBody(continuation(assistant, undefined, override)))
  for (const clone of [{ ...assistant }, JSON.parse(JSON.stringify(assistant))]) {
    assertNoReplay(buildAnthropicBody(continuation(clone)))
  }
})

test('only complete, unchanged client tool groups replay; history falls back to ordinary conversion', async () => {
  const result = await initial(stream())
  const assistant = assistantMessage(result)
  for (const results of [[output('call_a')], [output('call_a'), output('call_a'), output('call_b')],
    [output('call_a'), output('call_b'), output('extra')]]) {
    assertNoReplay(buildAnthropicBody(continuation(assistant, results)))
  }
  for (const modify of [
    (message) => { message.tool_calls.pop() },
    (message) => { message.tool_calls.reverse() },
    (message) => { message.tool_calls[0].function.arguments = '{"x":2}' },
    (message) => { message.content += '变化' },
  ]) {
    const changed = assistantMessage(result)
    modify(changed)
    assertNoReplay(buildAnthropicBody(continuation(changed)))
  }
  const merged = continuation(assistant, undefined, { messages: [prompt, { role: 'assistant', content: '合并' },
    assistant, output('call_a'), output('call_b')] })
  assertNoReplay(buildAnthropicBody(merged))
})

test('missing signature, incomplete blocks, interruption and unsupported blocks never replay', async () => {
  for (const state of [{ signature: '' }, { closeFirst: false }, { unsupported: true }, { reason: null }, { reason: '' }]) {
    const assistant = assistantMessage(await initial(stream(state)))
    assertNoReplay(buildAnthropicBody(continuation(assistant)))
  }
})

test('only recognized thinking config reaches Messages, and summarized display is explicit', async () => {
  const withThinking = (thinking) => ({ ...provider, extraBody: { thinking, temperature: 1, system: 'ignored' } })
  const fallbackProvider = withThinking(undefined)
  const fallback = await initial(stream(), { provider: fallbackProvider, reasoningEffort: 'high' })
  assert.equal(fallback.reasoning, '思考摘要。')
  assertNoReplay(buildAnthropicBody(continuation(assistantMessage(fallback))))
  for (const thinking of [undefined, 'adaptive', { type: 'disabled' }, { type: 'enabled', budget_tokens: 1023 },
    { type: 'enabled', budget_tokens: 4096 }]) {
    assert.equal(buildAnthropicBody({ ...options, provider: withThinking(thinking) }).thinking, undefined)
  }
  const summarized = withThinking({ type: 'enabled', budget_tokens: 2048, display: 'summarized', invalid: 'ignored' })
  const reasoning = []
  const result = await initial(stream(), { provider: summarized, onReasoning: (part) => reasoning.push(part) })
  assert.deepEqual(reasoning, ['思考', '摘要。'])
  assert.equal(result.reasoning, '思考摘要。')
  const request = buildAnthropicBody(continuation(assistantMessage(result), undefined, { provider: summarized }))
  assert.deepEqual(request.thinking, { type: 'enabled', budget_tokens: 2048, display: 'summarized' })
  assert.deepEqual(request.messages[1].content, expected)
  assert.equal(request.temperature, undefined)
  assert.equal(request.system, undefined)
})
