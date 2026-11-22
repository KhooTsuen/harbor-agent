import assert from 'node:assert/strict'

const thinking = (name) => ({ type: 'thinking', thinking: '', signature: `fixture_signature_${name}` })

export function anthropicInput(req, body, phase, call) {
  assert.equal(req.headers['x-api-key'], 'not-a-real-credential')
  assert.equal(req.headers['anthropic-version'], '2026-10-21')
  assert.equal(req.headers.authorization, undefined)
  assert.equal(body.stream, true)
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'omitted' })
  assert.ok(body.max_tokens > 0)
  assert.ok(body.system?.length)
  assert.ok(body.tools.some((tool) => tool.name === 'write_file' && tool.input_schema))
  const input = body.messages
  const blocks = input.flatMap((message) => typeof message.content === 'string' ? [] : message.content)
  const hasImage = blocks.some((part) => part.type === 'image' && part.source.type === 'base64' && part.source.data.length > 0)
  if (phase === 1 && call === 1) assert.ok(hasImage, '首个请求缺少 Claude 图片内容')
  const expected = phase === 1 && call >= 2 ? 'first' : phase === 2 && call === 2 ? 'second' : phase === 2 && call >= 3 ? 'verify' : ''
  if (phase === 2 && call === 1) assert.ok(!blocks.some((part) => part.type === 'thinking'))
  if (expected) {
    const id = `toolu_${expected}`
    const index = input.findIndex((message) => message.role === 'assistant' &&
      Array.isArray(message.content) && message.content.some((part) => part.type === 'tool_use' && part.id === id))
    assert.ok(index >= 0)
    assert.deepEqual(input[index].content[0], thinking(expected))
    assert.equal(input[index + 1]?.role, 'user')
    assert.equal(input[index + 1]?.content?.[0]?.tool_use_id, id)
    assert.equal(input[index + 1]?.content?.[0]?.type, 'tool_result')
  }
  return { input, hasImage, returnedTool: expected || undefined }
}

export function anthropicSse(res, name, value, tool) {
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  send('message_start', { message: { id: `msg_${name}`, type: 'message', role: 'assistant', content: [],
    model: 'desktop-selected', stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } })
  const content_block = tool ? { type: 'tool_use', id: `toolu_${name}`, name: tool, input: {} } : { type: 'text', text: '' }
  if (tool) {
    send('content_block_start', { index: 0, content_block: { ...thinking(name), signature: '' } })
    send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: thinking(name).signature } })
    send('content_block_stop', { index: 0 })
  }
  const index = tool ? 1 : 0
  send('content_block_start', { index, content_block })
  const data = tool ? JSON.stringify(value) : value
  const pivot = Math.ceil(data.length / 2)
  for (const part of [data.slice(0, pivot), data.slice(pivot)]) {
    send('content_block_delta', { index, delta: tool ? { type: 'input_json_delta', partial_json: part } : { type: 'text_delta', text: part } })
  }
  send('content_block_stop', { index })
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 13 } })
  send('message_stop')
  res.end()
}
