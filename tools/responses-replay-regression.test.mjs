import assert from 'node:assert/strict'
import { test } from 'node:test'
import responses from '../electron/core/llm-responses.cjs'
import body from '../electron/core/llm-responses-body.cjs'
import replay from '../electron/core/llm-responses-replay.cjs'
import chatBody from '../electron/core/llm-body.cjs'

const options = {
  baseUrl: 'https://relay.invalid/v1', chatPath: '/responses', apiKey: 'fixture-key',
  model: 'gpt-6.2-sol', provider: { id: 'a', credentialRef: 'ref-a' },
  messages: [{ role: 'user', content: 'Summarize the fixture.' }],
}
const encrypted = (id) => ({ type: 'reasoning', id, summary: [], encrypted_content: `encrypted_${id}` })
const call = (id) => ({ type: 'function_call', call_id: id, name: 'lookup', arguments: '{}' })
const output = [encrypted('rs_1'), call('call_1'), encrypted('rs_2'), call('call_2')]
const sse = (type, response) => `data: ${JSON.stringify({ type, response })}\n\n`
const completed = (items) => sse('response.completed', { status: 'completed', output: items })
const run = (wire) => responses.chatResponsesStream({ ...options, fetchImpl: async () => new Response(wire) })

function history(result) {
  const message = replay.bindResponseMessage(result, {
    role: 'assistant', content: result.content,
    tool_calls: result.toolCalls.map(({ id, name, arguments: args }) => ({
      id, type: 'function', function: { name, arguments: args },
    })),
  })
  return [...options.messages, message, ...result.toolCalls.map(({ id }) => ({
    role: 'tool', tool_call_id: id, content: 'fixture result',
  }))]
}
const reasoningItems = (input) => input.filter(({ type }) => type === 'reasoning')

test('完成帧加密条目按原工具顺序回传且留在内存侧', async () => {
  const result = await run(completed(output))
  const messages = history(result)
  const request = body.buildResponsesBody({ ...options, messages })
  assert.equal(request.store, false)
  assert.deepEqual(request.input.slice(1).map((item) => item.id ?? item.call_id),
    ['rs_1', 'call_1', 'rs_2', 'call_2', 'call_1', 'call_2'])
  assert.deepEqual(reasoningItems(request.input), [encrypted('rs_1'), encrypted('rs_2')])
  assert.doesNotMatch(JSON.stringify({ result, messages }), /encrypted_rs_/)
  assert.doesNotMatch(JSON.stringify(chatBody.buildChatBody({ ...options, messages })), /encrypted_rs_/)
})

test('换服务商、端点、模型、凭据或丢失工具结果均不回传', async () => {
  const messages = history(await run(completed(output)))
  for (const patch of [{ provider: { ...options.provider, id: 'b' } }, { baseUrl: 'https://other.invalid/v1' },
    { chatPath: '/tenant/responses' }, { model: 'gpt-6.2-astra' }, { apiKey: 'changed' },
    { provider: { ...options.provider, credentialRef: 'ref-b' } }, { messages: messages.slice(0, -1) },
    { messages: JSON.parse(JSON.stringify(messages)) }]) {
    assert.deepEqual(reasoningItems(body.buildResponsesBody({ ...options, messages, ...patch }).input), [])
  }
})

test('未完成的响应和超出容量上限的推理条目不会进入历史', async () => {
  const incomplete = await run(sse('response.incomplete', { output,
    incomplete_details: { reason: 'max_output_tokens' } }))
  assert.equal(incomplete.finishReason, 'length')
  assert.deepEqual(incomplete.toolCalls, [])
  const oversized = [{ ...encrypted('rs_1'), encrypted_content: 'x'.repeat(600_000) },
    { ...encrypted('rs_2'), encrypted_content: 'x'.repeat(600_000) }, call('call_1')]
  const pending = oversized.map((item, index) => `data: ${JSON.stringify({
    type: 'response.output_item.done', output_index: index, item,
  })}\n\n`).join('')
  // 两条加密记录各自能通过事件限长，完成帧的中转响应则可能超过事件限长。
  await assert.rejects(run(pending + completed(oversized)), /超过读取上限/)
})
