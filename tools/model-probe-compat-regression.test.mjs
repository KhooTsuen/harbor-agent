import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'
import probe from '../electron/core/model-probe.cjs'

const PROVIDER = { id: 'fixture', baseUrl: 'https://relay.example.test/v1', chatPath: '/chat/completions' }
const CHAT_URL = `${PROVIDER.baseUrl}${PROVIDER.chatPath}`
const TOOL_CHOICE = { type: 'function', function: { name: 'probe_echo' } }
const MODELS = ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']
const TOOL_CALL = { tool_calls: [{ type: 'function', function: { name: 'probe_echo', arguments: '{"text":"ok"}' } }] }
const json = (message, finish_reason = 'stop') => Response.json({ choices: [{ index: 0, message, finish_reason }] })

function sampledColors(parts) {
  const png = Buffer.from(parts.find(({ type }) => type === 'image_url').image_url.url.split(',')[1], 'base64')
  const width = png.readUInt32BE(16)
  const chunks = []
  for (let i = 8; i < png.length;) {
    const length = png.readUInt32BE(i)
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + length))
    i += length + 12
  }
  const data = inflateSync(Buffer.concat(chunks))
  const colors = { e60000: 'R', '00a000': 'G', '0000ee': 'B', ffff00: 'Y', '000000': 'K' }
  assert.equal(data[0], 0)
  const sequence = []
  for (let x = 0; x < width; x += 1) {
    const letter = colors[data.toString('hex', 1 + x * 3, 4 + x * 3)]
    assert.ok(letter)
    if (letter !== sequence.at(-1)) sequence.push(letter)
  }
  assert.equal(sequence.length, 6)
  return sequence.join('')
}

async function measure(model, { tool = () => json(TOOL_CALL, 'tool_calls'), vision = (answer) => json({ content: answer }) } = {}) {
  const requests = []
  const result = await probe.probeModel({ provider: PROVIDER, model, apiKey: 'fixture-only', fetchImpl(url, init) {
    assert.equal(url, CHAT_URL)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')
    const body = JSON.parse(init.body)
    requests.push(body)
    switch (requests.length) {
      case 1: return json({ content: 'OK' })
      case 2: return tool()
      case 3: return vision(sampledColors(body.messages[0].content))
      default: assert.fail('探测发起了额外请求')
    }
  } })
  assert.equal(requests.length, 3)
  return { result, requests }
}

test('五个精确模型 ID 使用 low，gpt-5.6-sol 工具阶段指定函数并使用 none', async () => {
  const otherModels = ['gpt-5.6', 'openai/gpt-5.6-sol', 'gpt-6.1-sol-preview', 'gpt-6.2-sol-2026-11-01', 'm1']
  for (const model of [...MODELS, ...otherModels]) {
    const { result, requests } = await measure(model)
    const exact = MODELS.includes(model)
    assert.equal(result.ok, true, model)
    assert.equal(result.results.tool_call, true, model)
    for (const [index, request] of requests.entries()) {
      assert.equal(request.model, model)
      const namedFunction = index === 1 && model === 'gpt-5.6-sol'
      assert.equal(request.reasoning_effort, namedFunction ? 'none' : (exact ? 'low' : undefined), model)
      if (exact) {
        assert.equal(request.max_completion_tokens, index === 2 ? 256 : 64, model)
        assert.equal(request.max_tokens, undefined, model)
      }
      if (index === 1) {
        assert.equal(request.tools.length, 1, model)
        assert.equal(request.tools[0].function.name, 'probe_echo', model)
        assert.deepEqual(request.tool_choice, model === 'gpt-5.6-sol' ? TOOL_CHOICE : 'auto', model)
      } else {
        assert.equal(request.tool_choice, undefined, model)
        assert.equal(request.tools, undefined, model)
      }
    }
  }
})

test('拒绝命名函数参数时保留工具能力未知，继续视觉阶段且不重试', async () => {
  const upstreamText = 'Unsupported tool_choice for this model, including fixture-secret'
  const { result } = await measure('gpt-5.6-sol', {
    tool: () => Response.json({ error: { message: upstreamText, param: 'tool_choice' } }, { status: 400 }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.results.tool_call, null)
  assert.match(result.notes.tool_call, /工具选择参数/)
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/)
  assert.equal(result.results.vision, true)
})

test('上游明确要求 Responses 时提示端点差异，仍只访问现有路由', async () => {
  const frame = { error: { message: 'Tool calling is only supported via the Responses API. fixture-secret' } }
  const variants = [
    () => Response.json(frame, { status: 400 }),
    () => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`),
  ]
  for (const tool of variants) {
    const { result, requests } = await measure('gpt-6.1-sol', { tool })
    assert.equal(result.ok, true)
    assert.equal(result.results.tool_call, null)
    assert.match(result.notes.tool_call, /Responses API.*Chat Completions/)
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret/)
    assert.equal(result.results.vision, true)
    assert.equal(requests[1].tool_choice, 'auto')
  }
})

test('视觉只接受完整色序，可以逐字用空格分隔或整段使用一对反引号', async () => {
  const accepted = [(code) => code.split('').join(' '), (code) => `\`${code}\``, (code) => ` \`${code.toLowerCase().split('').join('  ')}\`\n`]
  const rejected = [(code) => `Answer: ${code}`, (code) => `${code}.`, (code) => `${code[0]}${code}`, (code) => `\`\`\`${code}\`\`\``,
    (code) => code.split('').join('\n'), (code) => `${code[0]} ${code.slice(1)}`, (code) => code.split('').join(', ')]
  for (const [variants, expected] of [[accepted, true], [rejected, null]]) {
    for (const format of variants) {
      const { result } = await measure('gpt-6.2-sol', { vision: (code) => json({ content: format(code) }) })
      assert.equal(result.results.vision, expected)
    }
  }
})

test('视觉 JSON 和 SSE 的 length 结束原因保留未知并给出截断诊断', async () => {
  const variants = [
    (answer) => json({ content: answer }, 'length'),
    (answer) => new Response([
      { choices: [{ index: 0, delta: { content: answer.slice(0, 3) } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'),
  ]
  for (const vision of variants) {
    const { result } = await measure('gpt-6.2-sol', { vision })
    assert.equal(result.results.vision, null)
    assert.match(result.notes.vision, /输出长度上限.*截断/)
  }
})
