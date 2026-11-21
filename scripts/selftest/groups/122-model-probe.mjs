import { mock } from 'node:test'
import { crc32, inflateSync } from 'node:zlib'
import { check, group } from '../harness.mjs'
import { join, require, ROOT } from '../env.mjs'

const { probeModel } = require(join(ROOT, 'electron/core/model-probe.cjs'))
const { buildChatBody } = require(join(ROOT, 'electron/core/llm-body.cjs'))
const PROVIDER = { id: 'p1', baseUrl: 'https://example.test/v1/', chatPath: 'chat/completions' }
const KEY = 'fixture key with special characters <&>'
const delta = (value) => ({ choices: [{ index: 0, delta: { content: value } }] })
const toolDelta = (value) => ({ choices: [{ index: 0, delta: { tool_calls: [value] } }] })
const message = (value) => ({ choices: [{ index: 0, message: value }] })
const sseText = (frames) => `${frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join('')}data: [DONE]\r\n\r\n`
const sse = (...frames) => new Response(sseText(frames))
const json = (frame, status = 200) => Response.json(frame, { status })
const fail = (status, text) => new Response(text, { status })
const ping = () => sse(delta('OK'), { choices: [], usage: { total_tokens: 3 } })
const never = () => new Promise(() => {})

function fixture(respond, input = {}) {
  const calls = []
  const pending = probeModel({
    provider: PROVIDER,
    model: 'm1',
    apiKey: KEY,
    ...input,
    fetchImpl(url, options) {
      const body = JSON.parse(options.body)
      const call = { url, ...options, body }
      calls.push(call)
      return respond(call, calls.length)
    },
  })
  return { calls, pending }
}

function readVisionPixels(parts) {
  const image = parts.find((part) => part.type === 'image_url').image_url.url
  if (!image.startsWith('data:image/png;base64,')) throw new Error('缺少合成 PNG')
  const png = Buffer.from(image.split(',')[1], 'base64')
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('PNG 签名无效')
  const idat = []
  let width = 0
  let height = 0
  let ended = false
  for (let i = 8; i < png.length;) {
    const size = png.readUInt32BE(i)
    const type = png.toString('ascii', i + 4, i + 8)
    const end = i + 8 + size
    const data = png.subarray(i + 8, end)
    if (crc32(png.subarray(i + 4, end)) !== png.readUInt32BE(end)) throw new Error('PNG CRC 无效')
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      if (data[8] !== 8 || data[9] !== 2 || data[12] !== 0) throw new Error('PNG 应为非交错 RGB8')
    }
    if (type === 'IDAT') idat.push(data)
    if (type === 'IEND') ended = true
    i = end + 4
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = 1 + 3 * width
  if (!ended || raw.length !== stride * height) throw new Error('PNG 像素长度无效')
  const row = raw.subarray(Math.floor(height / 2) * stride, (Math.floor(height / 2) + 1) * stride)
  if (row[0] !== 0) throw new Error('PNG 测试行未使用 filter 0')
  let answer = ''
  for (let x = 1; x < row.length; x += 3) {
    const [r, g, b] = row.subarray(x, x + 3)
    const letter = r && g && !b ? 'Y' : r && !g && !b ? 'R' : g && !r && !b ? 'G' : b && !r && !g ? 'B' : !(r || g || b) ? 'K' : ''
    if (!letter) throw new Error('PNG 色条用了非预期颜色')
    if (!answer.endsWith(letter)) answer += letter
  }
  return answer
}

function fragmentedToolReply(onCancel) {
  const raw = ': keepalive\r\ndata: {"choices":\r\ndata: [{"delta":{}}]}\r\n\r\n'
    + sseText([
      toolDelta({ index: 0, id: 'ct', type: 'function', function: { name: 'probe_', arguments: '{"te' } }),
      toolDelta({ index: 1, id: 'other', function: { name: 'other', arguments: '{"text":"ok"}' } }),
      toolDelta({ index: 0, function: { name: 'echo', arguments: 'xt":"ok"}' } }),
    ])
  const bytes = Buffer.from(raw)
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.subarray(i, i + 13))
    },
    cancel: onCancel,
  }))
}

async function positives() {
  group('模型能力实测 / 请求构造与可核验证据')
  const sensitive = 'fixture-private-dialog'
  const privateImage = 'data:image/png;base64,fixturePrivateImage'
  const realTool = { type: 'function', function: { name: 'fixture_real_tool' } }
  const messages = [{ role: 'user', content: [
    { type: 'text', text: sensitive }, { type: 'image_url', image_url: { url: privateImage } },
  ] }]
  const provider = {
    ...PROVIDER,
    streamUsage: true,
    strictTools: true,
    omitParams: ['messages', 'tools', 'max_completion_tokens'],
    extraBody: { max_tokens: 99999, max_completion_tokens: 99999, stream: false, private: sensitive, messages, tools: [realTool] },
  }
  const normalInput = {
    model: 'openai/o3-mini', messages, tools: [realTool], provider: { ...provider, omitParams: [] },
  }
  const normalBefore = JSON.stringify(buildChatBody(normalInput))
  let decoded = ''
  let canceled = false
  const full = fixture(({ body }, n) => {
    if (n === 2) return fragmentedToolReply(() => { canceled = true })
    if (n === 3) {
      decoded = readVisionPixels(body.messages[0].content)
      return sse(delta(decoded.slice(0, 3)), delta(decoded.slice(3)))
    }
    return ping()
  }, { provider, model: normalInput.model, messages, tools: [realTool] })
  const result = await full.pending
  check('SSE 分片、工具参数和图片像素均核验成功', result.ok && JSON.stringify(result.results) === JSON.stringify({
    connection: true, streaming: true, tool_call: true, vision: true, usage: true, listed: null,
  }), JSON.stringify(result))
  check('收到 DONE 后撤流，连接不关闭也能完成', canceled)
  check('只发三个 POST，路径与生产构造口径一致', full.calls.length === 3 && full.calls.every((call) =>
    call.method === 'POST' && call.url === 'https://example.test/v1/chat/completions' && call.redirect === 'manual'))
  check('三项检测各有独立截止，只有读图请求提高输出额度',
    new Set(full.calls.map(({ signal }) => signal)).size === 3 &&
    full.calls.every(({ body, headers }, index) =>
      body.model === normalInput.model && body.max_completion_tokens === (index === 2 ? 256 : 64) &&
      body.max_tokens === undefined && body.stream === true && body.stream_options?.include_usage === true &&
      headers.Authorization === `Bearer ${KEY}`))
  check('仅工具阶段带合成工具，测试消息各由一条 user 消息组成', full.calls.every(({ body }, index) =>
    body.messages.length === 1 && body.messages[0].role === 'user' && (index === 1
      ? body.tools?.length === 1 && body.tools[0].function.name === 'probe_echo' && body.tool_choice === 'auto'
      : body.tools === undefined)))
  check('请求体只发送合成内容和图片，图片随机码仅在像素中', decoded.length === 6 && full.calls.every(({ body }) => {
    const payload = JSON.stringify(body)
    return [sensitive, privateImage, realTool.function.name].every((value) => !payload.includes(value)) && body.private === undefined
  }) && !full.calls[2].body.messages[0].content[0].text.includes(decoded))
  check('实测结果不改变同一个正常请求', [sensitive, privateImage, realTool.function.name].every((value) =>
    normalBefore.includes(value)) && JSON.stringify(buildChatBody({
    ...normalInput, provider: { ...normalInput.provider, modelProbeResult: result },
  })) === normalBefore && JSON.stringify(buildChatBody(normalInput)) === normalBefore)

  for (const settings of [{ streamUsage: false }, { omitParams: ['stream_options', 'max_tokens'] }]) {
    const once = fixture(({ body }, n) => {
      if (n === 2) return json(message({ tool_calls: [{ function: { name: 'probe_echo', arguments: { text: 'ok' } } }] }))
      if (n === 3) return json(message({ content: readVisionPixels(body.messages[0].content).toLowerCase() }))
      return json(message({ content: 'OK' }))
    }, { provider: { ...PROVIDER, ...settings } })
    const measured = await once.pending
    check('兼容一次性 JSON 回复、工具和图片，未观察到的 SSE/usage 保持未知', measured.ok &&
      measured.results.connection && measured.results.tool_call && measured.results.vision &&
      measured.results.streaming === null && measured.results.usage === null)
    check('流式用量可以省略，普通模型的 max_tokens 继续受限', once.calls.length === 3 &&
      once.calls.every(({ body }, index) => body.stream_options === undefined && body.max_tokens === (index === 2 ? 256 : 64)))
  }
}

async function failures() {
  group('模型能力实测 / 拒绝、未确认与故障')
  const explicit = fixture((_, n) => n === 1 ? ping() : n === 2 ? fail(400, 'tools not supported')
    : json({ error: { message: 'This model does not support image inputs.' } }, 422))
  const rejected = await explicit.pending
  check('明确拒绝工具和图片时才记录 false，并保留安全原因', rejected.ok && rejected.results.tool_call === false &&
    rejected.results.vision === false && /400.*明确拒绝/.test(rejected.notes.tool_call) && /422.*明确拒绝/.test(rejected.notes.vision))

  const reasons = [
    [401, '认证', 2], [403, '权限', 2], [429, '限流', 2], [402, '额度', 2],
    [408, '超时', 3], [503, '服务异常', 3], [400, '无法确认', 3], [404, '模型名', 3],
  ]
  for (const [status, hint, count] of reasons) {
    const reply = fixture((_, n) => n === 1 ? ping() : n === 2
      ? fail(status, status === 400 ? `bad argument: ${KEY}` : `tools not supported: ${KEY}`)
      : fail(415, 'image_url is not supported; only HTTPS URLs are accepted'))
    const measured = await reply.pending
    check(`HTTP ${status} 保留未知、安全归因且控制请求次数`, measured.results.tool_call === null &&
      measured.results.vision === null && measured.notes.tool_call.includes(hint) && reply.calls.length === count &&
      !JSON.stringify(measured).includes(KEY) && (count === 2 ? !measured.ok && Boolean(measured.error) : measured.ok))
  }

  const wrapped = fixture((_, n) => n === 1 ? ping() : json({ error: { code: 429, message: 'tools not supported' } }, 400))
  const throttled = await wrapped.pending
  check('网关用 HTTP 400 包装限流时照样保持未知并停止后续请求', !throttled.ok && throttled.results.tool_call === null &&
    throttled.error.includes('限流') && wrapped.calls.length === 2)
  const imageMime = await fixture((_, n) => n === 1 ? ping() : n === 2 ? sse(delta('OK')) : fail(415, 'unsupported image/png')).pending
  check('HTTP 415 明确拒绝 PNG 格式时，视觉维度依旧未确认', imageMime.results.vision === null && imageMime.notes.vision.includes('格式'))

  const invalid = [
    { id: 'only-id' },
    { function: { name: 'different', arguments: '{"text":"ok"}' } },
    { function: { name: 'probe_echo', arguments: '{"text":"no"}' } },
    { function: { name: 'probe_echo', arguments: '{"text":"ok","extra":1}' } },
    { function: { name: 'probe_echo', arguments: '{"text":"ok"' } },
  ]
  for (const tool of invalid) {
    const reply = fixture((_, n) => n === 1 ? ping() : n === 2 ? sse(toolDelta(tool)) : sse(delta('I can see it.')))
    const unverified = await reply.pending
    check('工具事件不完整或参数不正确、图片回复无关，均保持未知', unverified.ok &&
      unverified.results.tool_call === null && unverified.results.vision === null &&
      Boolean(unverified.notes.tool_call) && Boolean(unverified.notes.vision))
  }
  const wrong = fixture(({ body }, n) => n === 1 ? ping() : n === 2 ? sse(delta('probe_echo({"text":"ok"})'))
    : sse({ choices: [{ delta: { reasoning_content: readVisionPixels(body.messages[0].content), content: 'RRRRRR' } }] }))
  const wronglyAnswered = await wrong.pending
  check('正文写出函数文本或仅思考中出现正确色序都不足以证实', wronglyAnswered.results.tool_call === null && wronglyAnswered.results.vision === null)

  const streamError = fixture(() => sse(delta('OK'), { error: { message: `Insufficient credits: ${KEY}` } }))
  const broken = await streamError.pending
  check('连通请求中途流错误即停止，原因可见且不回显 key', !broken.ok && streamError.calls.length === 1 &&
    broken.error.includes('额度') && broken.notes.connection.includes('流中报错') && !JSON.stringify(broken).includes(KEY) &&
    Object.values(broken.results).every((value) => value === null))

  const partial = await fixture(({ body }, n) => n === 1 ? ping() : n === 2
    ? new Response(`event: error\ndata: {"message":"tools not supported"}\n\n`)
    : sse(delta(readVisionPixels(body.messages[0].content)), { choices: [{ finish_reason: 'error' }] })).pending
  check('工具流错误和图片流错误都不能确认能力', partial.results.tool_call === null && partial.results.vision === null &&
    partial.notes.tool_call.includes('流中报错') && partial.notes.vision.includes('流中报错'))

  const malformed = await fixture(() => new Response('data: {broken json}\n\n')).pending
  check('HTTP 200 的无效流返回可见原因，所有能力仍未知', !malformed.ok && Boolean(malformed.error) &&
    Object.values(malformed.results).every((value) => value === null))
  const noNetwork = fixture(() => { throw new Error(`fetch failed: ${KEY}`) })
  const dead = await noNetwork.pending
  check('网络异常可见，不回显密钥，也不会继续探测', !dead.ok && dead.error.includes('网络') &&
    !JSON.stringify(dead).includes(KEY) && noNetwork.calls.length === 1)

  const oversized = await fixture(() => new Response(`data: ${'x'.repeat(100 * 1024)}\n\n`)).pending
  check('超大响应按字节截断，不能作为证据', !oversized.ok && oversized.error.includes('上限') && oversized.results.streaming === null)
}

async function deadlines() {
  group('模型能力实测 / 单项截止与中断')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const headersStuck = fixture(() => never())
    mock.timers.tick(15_000)
    const timedOut = await headersStuck.pending
    check('等待响应头在连接时限内结束', !timedOut.ok && timedOut.error.includes('超时') &&
      headersStuck.calls.length === 1 && headersStuck.calls[0].signal.aborted)

    let streamCanceled = false
    const slow = fixture(({ body }, n) => {
      if (n === 1) return ping()
      if (n === 2) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('data: {"choices":[{"delta":{}}]}\n\n')) },
        pull: never,
        cancel() { streamCanceled = true },
      }))
      const answer = readVisionPixels(body.messages[0].content)
      return new Promise((resolve) => setTimeout(() => resolve(sse(delta(answer))), 20_000))
    })
    await new Promise(setImmediate)
    mock.timers.tick(15_000)
    await new Promise(setImmediate)
    mock.timers.tick(20_000)
    const partial = await slow.pending
    check('工具响应体超时撤流，随后读取耗时 20 秒的图像回执', partial.ok && streamCanceled &&
      partial.results.streaming === true && partial.results.tool_call === null && partial.results.vision === true &&
      partial.notes.tool_call.includes('超时') && slow.calls.length === 3, JSON.stringify(partial))

    const visionStuck = fixture((_, n) => n === 3 ? never() : ping())
    await new Promise(setImmediate)
    mock.timers.tick(29_999)
    check('读图可以等待到自己的时限', visionStuck.calls.length === 3 && !visionStuck.calls[2].signal.aborted)
    mock.timers.tick(1)
    const visionTimedOut = await visionStuck.pending
    check('读图超时保留未确认并说明原因', visionTimedOut.results.vision === null &&
      visionTimedOut.notes.vision.includes('30 秒') && visionStuck.calls[2].signal.aborted)
  } finally {
    mock.timers.reset()
  }

  const caller = new AbortController()
  const interrupted = fixture(() => never(), { signal: caller.signal })
  caller.abort(KEY)
  const stopped = await interrupted.pending
  const preAborted = fixture(() => never(), { signal: caller.signal })
  const skipped = await preAborted.pending
  check('调用方取消会立即返回固定错误，事先取消时零请求', !stopped.ok && stopped.error.includes('取消') &&
    !JSON.stringify(stopped).includes(KEY) && interrupted.calls.length === 1 && !skipped.ok && preAborted.calls.length === 0)

  const duringTool = new AbortController()
  const twoStages = fixture((_, n) => n === 1 ? ping() : never(), { signal: duringTool.signal })
  await new Promise(setImmediate)
  duringTool.abort()
  const cancelled = await twoStages.pending
  check('工具探测被取消后不会再发图片请求', twoStages.calls.length === 2 &&
    !cancelled.ok && cancelled.notes.tool_call.includes('取消') && cancelled.results.vision === null)
}

export async function run() {
  await positives()
  await failures()
  await deadlines()
}
