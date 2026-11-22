import assert from 'node:assert/strict'
import { anthropicInput, anthropicSse } from './acceptance-desktop-anthropic.mjs'
import { responsesInput, responsesSse } from './acceptance-desktop-responses.mjs'

const model = 'desktop-selected'
const geminiPath = '/models/{model}:streamGenerateContent'
const idFor = (step) => `fixture_${step}`
const signatureFor = (step) => Buffer.from(`fixture_signature_${step}`).toString('base64')
const steps = {
  first: { name: 'write_file', args: { path: 'first.txt', content: 'fixture-first\n' }, output: 'first.txt' },
  second: { name: 'write_file', args: { path: 'second.txt', content: 'fixture-second\n' }, output: 'second.txt' },
  verify: { name: 'read_file', args: { path: 'second.txt' }, output: 'fixture-second' },
}

function expectedReturn(phase, call) {
  if (phase === 1) return call >= 2 ? 'first' : undefined
  if (call === 2) return 'second'
  return call >= 3 ? 'verify' : undefined
}

function isPastedPng(data) {
  if (typeof data !== 'string') return false
  const png = Buffer.from(data, 'base64')
  return png.length >= 24 && png.toString('base64') === data &&
    png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    png.readUInt32BE(16) === 1 && png.readUInt32BE(20) === 1
}

function checkDeclarations(names, summary) {
  if (summary) assert.deepEqual(names, [])
  else for (const name of ['write_file', 'read_file']) assert.ok(names.includes(name), `缺少工具定义 ${name}`)
}

function geminiInput(req, body, phase, call) {
  assert.equal(req.headers['x-goog-api-key'], 'not-a-real-credential')
  assert.equal(req.headers.authorization, undefined)
  assert.equal(req.headers.accept, 'text/event-stream')
  assert.equal(body.model, undefined)
  assert.equal(body.messages, undefined)
  const input = body.contents
  const system = body.systemInstruction.parts.map(({ text }) => text).join('\n')
  const summary = system.startsWith('你是 Harbor 的汇报阶段。')
  checkDeclarations((body.tools ?? []).flatMap(({ functionDeclarations }) => functionDeclarations
    .filter(({ parametersJsonSchema }) => parametersJsonSchema?.type === 'object').map(({ name }) => name)), summary)
  const hasImage = input.some(({ role, parts }) => role === 'user' && parts.some(({ inlineData }) =>
    inlineData?.mimeType === 'image/png' && isPastedPng(inlineData.data)))
  if (!summary && phase === 1 && call === 1) assert.ok(hasImage, 'Gemini 缺少剪贴板 PNG')
  if (phase === 2) assert.ok(!JSON.stringify(input).includes(signatureFor('first')), '重启后仍携带 Gemini 签名')
  const expected = summary ? undefined : expectedReturn(phase, call)
  if (expected) {
    const { name, args, output } = steps[expected]
    const id = idFor(expected)
    const index = input.findIndex(({ role, parts }) => role === 'model' &&
      parts.some((part) => part.functionCall?.id === id))
    assert.ok(index >= 0, `Gemini 缺少当前工具调用 ${expected}`)
    const part = input[index].parts.find(({ functionCall }) => functionCall?.id === id)
    assert.deepEqual(part, { functionCall: { id, name, args }, thoughtSignature: signatureFor(expected) })
    assert.equal(input[index + 1]?.role, 'user')
    const reply = input[index + 1].parts.find(({ functionResponse }) => functionResponse?.id === id)?.functionResponse
    assert.equal(reply?.name, name)
    assert.ok(reply.response.result.includes(output), `Gemini 工具结果缺少 ${output}`)
  }
  return { input, hasImage, returnedTool: expected, summary }
}

function geminiSse(res, step, value, tool) {
  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const parts = tool ? [{ functionCall: { id: idFor(step), name: tool, args: value }, thoughtSignature: signatureFor(step) }]
    : [{ text: value }]
  send({ candidates: [{ index: 0, content: { role: 'model', parts } }] })
  send({ candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 13 } })
  res.end()
}

function ollamaInput(req, body, phase, call) {
  assert.equal(req.headers.authorization, undefined, 'Ollama 无 Key 模式不应发送鉴权')
  assert.equal(req.headers['x-api-key'], undefined)
  assert.equal(req.headers['x-goog-api-key'], undefined)
  assert.equal(req.headers.accept, 'application/x-ndjson')
  assert.equal(body.model, model)
  assert.equal(body.stream, true)
  const input = body.messages
  const summary = input.some(({ role, content }) => role === 'system' && content.startsWith('你是 Harbor 的汇报阶段。'))
  checkDeclarations((body.tools ?? []).filter(({ type, function: fn }) =>
    type === 'function' && fn.parameters?.type === 'object').map(({ function: fn }) => fn.name), summary)
  const hasImage = input.some(({ role, images }) => role === 'user' && images?.some(isPastedPng))
  if (!summary && phase === 1 && call === 1) assert.ok(hasImage, 'Ollama 缺少剪贴板 PNG')
  const expected = summary ? undefined : expectedReturn(phase, call)
  if (expected) {
    const { name, args, output } = steps[expected]
    const matches = (item) => item.function?.name === name && item.function?.arguments?.path === args.path
    const index = input.findIndex(({ role, tool_calls }) => role === 'assistant' && tool_calls?.some(matches))
    assert.ok(index >= 0, `Ollama 缺少当前工具调用 ${expected}`)
    assert.deepEqual(input[index].tool_calls.find(matches), { type: 'function', function: { index: 0, name, arguments: args } })
    const reply = input[index + 1]
    assert.equal(reply?.role, 'tool')
    assert.equal(reply?.tool_name, name)
    assert.equal(reply.tool_call_id, undefined)
    assert.ok(reply.content.includes(output), `Ollama 工具结果缺少 ${output}`)
  }
  return { input, hasImage, returnedTool: expected, summary }
}

function ollamaNdjson(res, _step, value, tool) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
  const message = tool ? { role: 'assistant', content: '', tool_calls: [{ function: { index: 0, name: tool, arguments: value } }] }
    : { role: 'assistant', content: value }
  res.write(`${JSON.stringify({ model, message, done: false })}\n`)
  res.end(`${JSON.stringify({ model, done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 13 })}\n`)
}

export const nativeDesktopFixtures = {
  responses: { chatPath: '/responses', basePath: '/v1', requestPath: '/v1/responses', input: (_req, body, phase, call) => responsesInput(body, phase, call), reply: responsesSse },
  anthropic: { chatPath: '/messages', basePath: '/v1', requestPath: '/v1/messages', input: anthropicInput, reply: anthropicSse },
  gemini: { chatPath: geminiPath, basePath: '/v1beta', requestPath: `/v1beta/models/${model}:streamGenerateContent?alt=sse`, modelFromPath: (path) => path.match(/^\/v1beta\/models\/([^:]+):/)?.[1], input: geminiInput, reply: geminiSse },
  ollama: { chatPath: '/api/chat', basePath: '', requestPath: '/api/chat', input: ollamaInput, reply: ollamaNdjson, keyless: true },
}
