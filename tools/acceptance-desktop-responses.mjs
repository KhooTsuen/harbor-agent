import assert from 'node:assert/strict'

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a99sAAAAASUVORK5CYII='

export function pasteFixtureImage() {
  return `(() => {
    const box = document.activeElement;
    if (!(box instanceof HTMLTextAreaElement)) return false;
    const bytes = Uint8Array.from(atob('${image}'), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'fixture.png', {type: 'image/png'}));
    box.dispatchEvent(new ClipboardEvent('paste', {clipboardData: transfer, bubbles: true, cancelable: true}));
    return true;
  })()`
}

export function responsesInput(body, phase, call) {
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  assert.equal(body.messages, undefined)
  assert.ok(body.tools.some((tool) => tool.type === 'function' && tool.name === 'write_file'))
  assert.ok(body.tools.every((tool) => tool.type === 'function'))
  const input = body.input
  const hasImage = input.some((item) => item.role === 'user' && Array.isArray(item.content) &&
    item.content.some((part) => part.type === 'input_image' && part.image_url.startsWith('data:image/')))
  if (phase === 1 && call === 1) assert.ok(hasImage, '首个请求缺少 Responses 图片条目')
  const expected = phase === 1 && call >= 2 ? 'first' : phase === 2 && call === 2 ? 'second' : phase === 2 && call >= 3 ? 'verify' : ''
  if (phase === 2 && call === 1) {
    assert.ok(!input.some((item) => item.type === 'reasoning'), '重启恢复不得从磁盘载入加密推理条目')
  }
  if (expected) {
    const id = `call_${expected}`
    const position = input.findIndex((item) => item.type === 'function_call' && item.call_id === id)
    assert.ok(position > 0)
    assert.deepEqual(input[position - 1], fixtureReasoning(expected))
    assert.ok(input.some((item) => item.type === 'function_call_output' && item.call_id === id && item.output))
  }
  return { input, hasImage, returnedTool: expected || undefined }
}

const fixtureReasoning = (name) => ({
  type: 'reasoning', id: `rs_${name}`, summary: [], encrypted_content: `fixture_encrypted_${name}`,
})

export function responsesSse(res, name, value, tool) {
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  let item
  if (tool) {
    item = { type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, name: tool,
      arguments: JSON.stringify(value), status: 'completed' }
    send('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } })
    send('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: item.arguments })
    send('response.output_item.done', { output_index: 0, item })
  } else {
    item = { type: 'message', role: 'assistant', id: `msg_${name}`, content: [{ type: 'output_text', text: value }] }
    send('response.output_text.delta', { item_id: item.id, content_index: 0, delta: value })
  }
  const output = tool ? [fixtureReasoning(name), item] : [item]
  send('response.completed', { response: { status: 'completed', output } })
  res.end()
}
