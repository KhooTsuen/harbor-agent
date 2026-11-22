import assert from 'node:assert/strict'
import test from 'node:test'
import { probeModel } from '../electron/core/model-probe.cjs'

const provider = { id: 'test', baseUrl: 'http://synthetic.invalid', chatPath: '/v1/chat/completions', extraBody: { max_tokens: 999999, user: 'private' } }
const toolCall = { id: 'call_probe', type: 'function', function: { name: 'probe_echo', arguments: '{"text":"ok"}' } }
const json = (content, finish_reason, usage) => Response.json({ choices: [{ message: { content }, finish_reason }], usage })
const error = (status, body) => Response.json({ error: body }, { status })

function run(mode, responder, options = {}) {
  const bodies = []
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /^http:\/\/synthetic\.invalid\//)
    assert.equal(init.method, 'POST')
    assert.notEqual(init.redirect, 'follow')
    const body = JSON.parse(init.body)
    bodies.push(body)
    assert.equal(body.user, undefined)
    return responder(body, bodies.length)
  }
  return { bodies, result: probeModel({ provider, model: 'fixture', apiKey: '', ...options, mode, fetchImpl }) }
}

test('显式续轮拼接 SSE，原样关联 ID，只回填一次合成结果', async () => {
  let marker
  const { result, bodies } = run('tool_roundtrip', (body, i) => {
    if (i === 1) return new Response([
      { choices: [{ delta: { reasoning_content: 'synthetic reasoning', tool_calls: [{ index: 0, ...toolCall, function: { ...toolCall.function, arguments: '{"text"' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"ok"}' } }] }, finish_reason: 'tool_calls' }] },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n')
    const [first, assistant, tool] = body.messages
    assert.equal(body.max_tokens, 256)
    assert.deepEqual(assistant.tool_calls, [toolCall])
    assert.equal(assistant.reasoning_content, 'synthetic reasoning')
    assert.equal(tool.tool_call_id, toolCall.id)
    assert.match(marker = tool.content, /^PROBE_[0-9a-f]{24}$/)
    assert.ok(!first.content.includes(marker))
    return json(marker, 'stop')
  })
  const data = await result
  assert.deepEqual(data.results, { tool_roundtrip: true })
  assert.equal(data.mode, 'tool_roundtrip')
  assert.equal(bodies.length, 2)
  assert.ok(!JSON.stringify(data).includes(marker))
})

test('多余工具调用阻止续轮，错误的续轮内容不能通过', async () => {
  const first = (calls) => Response.json({ choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }] })
  const extra = run('tool_roundtrip', () => first([toolCall, { ...toolCall, id: 'unexpected' }]))
  assert.equal((await extra.result).results.tool_roundtrip, null)
  assert.equal(extra.bodies.length, 1)
  const wrong = run('tool_roundtrip', (_, i) => i === 1 ? first([toolCall]) : json('PROBE_fabricated', 'stop'))
  assert.equal((await wrong.result).results.tool_roundtrip, null)
  assert.equal(wrong.bodies.length, 2)
})

test('上下文通过随机双边挑战和用量确认输入下界，独立记录上游总上下文上限', async () => {
  const { result, bodies } = run('context_limit', (body, i) => {
    assert.equal(body.max_tokens, 256)
    assert.equal(body.stream, false)
    if (i === 2) return error(400, { code: 'context_length_exceeded', message: 'This model maximum context length is 8,192 tokens. 10,321 were requested. secret' })
    const text = body.messages[0].content
    const [, a] = /^First code: (\w+)/.exec(text)
    const [, b] = /Second code: (\w+)/.exec(text)
    assert.match(text.split('\n')[2], /^[a-f0-9]{4096}$/)
    return json(`${a}:${b}`, 'stop', { prompt_tokens: 3201 })
  })
  const data = await result
  assert.equal(data.ok, true)
  assert.equal(bodies.length, 2)
  assert.deepEqual(data.limit, { attempted: [4096, 16384], lowerBound: 3201, upstreamMax: 8192, upstreamKind: 'context' })
  assert.doesNotMatch(JSON.stringify(data), /secret|10321/)
})

test('输出长度截断只凭实测用量建立下界，明确上限与已通过下界分列', async () => {
  const { result, bodies } = run('output_limit', (body, i) => i < 3
    ? json('1 2 3', 'length', { completion_tokens: body.max_tokens - 9 })
    : error(422, { message: 'max_tokens must be at most 2048' }))
  assert.deepEqual((await result).limit, { attempted: [256, 1024, 4096], lowerBound: 1015, upstreamMax: 2048, upstreamKind: 'output' })
  assert.deepEqual(bodies.map((body) => body.max_tokens), [256, 1024, 4096])
})

test('错误、拒绝答复、缺用量和非法模式不会伪造上限或下界', async () => {
  for (const [responder, ok] of [
    [() => error(429, { message: 'maximum context length is 50,000 tokens' }), false],
    [() => error(400, { message: 'max_tokens unsupported; requested 256' }), false],
    [() => json('1 2 3', 'length'), true],
    [() => json('1 2 3', 'content_filter', { completion_tokens: 1 }), true],
    [() => json('1 2 3', 'length', { completion_tokens: 1000 }), true],
  ]) {
    const { result, bodies } = run('output_limit', responder)
    const data = await result
    assert.equal(data.ok, ok)
    assert.deepEqual(data.limit, { attempted: [256] })
    assert.equal(bodies.length, 1)
  }
  const invalid = run('unknown', () => assert.fail('未知模式不应发请求'))
  assert.equal((await invalid.result).ok, false)
  assert.equal(invalid.bodies.length, 0)
})

test('取消专项后终止请求且不会继续加档', async () => {
  const controller = new AbortController()
  const { result, bodies } = run('output_limit', () => {
    controller.abort()
    return new Promise(() => {})
  }, { signal: controller.signal })
  const data = await result
  assert.equal(data.ok, false)
  assert.match(data.error, /取消/)
  assert.deepEqual(data.limit, { attempted: [256] })
  assert.equal(bodies.length, 1)
})

test('Responses 明示的请求级输出上限保留为独立证据', async () => {
  const { bodies, result } = run('output_limit', (body, i) => {
    assert.equal(body.store, false)
    if (i === 2) return error(400, { code: 'max_output_tokens_exceeded', max_output_tokens: 512 })
    const event = {
      type: 'response.incomplete',
      response: {
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: '1 2 3' }] }],
        usage: { input_tokens: 16, output_tokens: 256 },
      },
    }
    return new Response(`data: ${JSON.stringify(event)}\n\n`)
  }, { provider: { ...provider, chatPath: '/v1/responses' } })
  assert.deepEqual((await result).limit, { attempted: [256, 1024], lowerBound: 256, upstreamMax: 512, upstreamKind: 'output' })
  assert.equal(bodies.length, 2)
})

test('使用 Responses 原生函数结果结构，且不保存该合成对话', async () => {
  const completed = (output) => new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`)
  const { result } = run('tool_roundtrip', (body, i) => {
    assert.equal(body.store, false)
    assert.equal(body.max_output_tokens, 256)
    if (i === 1) return completed([{ type: 'function_call', call_id: toolCall.id, ...toolCall.function }])
    const [user, call, output] = body.input
    assert.equal(call.type, 'function_call')
    assert.equal(output.type, 'function_call_output')
    assert.equal(output.call_id, toolCall.id)
    assert.ok(!JSON.stringify(user).includes('PROBE_'))
    const text = typeof output.output === 'string' ? output.output : output.output[0].text
    return completed([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }])
  }, { provider: { ...provider, chatPath: '/v1/responses' } })
  assert.equal((await result).results.tool_roundtrip, true)
})
