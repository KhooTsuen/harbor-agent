/* 只处理探测输入和证据。上游原文留在解析内部，对外一律返回固定文案。 */
const { randomInt } = require('node:crypto')
const { crc32, deflateSync } = require('node:zlib')
const { redact } = require('./redact.cjs')

const TOOL_NAME = 'probe_echo'
const TOOL_TEXT = 'ok'
/** @type {[string, number][] } */
const COLORS = [
  ['R', 0xe60000],
  ['G', 0x00a000],
  ['B', 0x0000ee],
  ['Y', 0xffff00],
  ['K', 0x000000],
]
const STRIPES = 6

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function makeVisionChallenge() {
  const stripeWidth = 24
  const width = STRIPES * stripeWidth
  const height = 72
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2 // RGB

  const row = Buffer.alloc(1 + width * 3) // 每行首字节为 PNG filter 0
  let previous = -1
  let answer = ''
  for (let stripe = 0; stripe < STRIPES; stripe += 1) {
    const choice = randomInt(COLORS.length - Number(previous >= 0))
    const index = previous >= 0 && choice >= previous ? choice + 1 : choice
    const [letter, rgb] = COLORS[index]
    answer += letter
    for (let x = stripe * stripeWidth; x < (stripe + 1) * stripeWidth; x += 1) {
      row.writeUIntBE(rgb, 1 + x * 3, 3)
    }
    previous = index
  }
  const pixels = Buffer.alloc(row.length * height)
  for (let y = 0; y < height; y += 1) row.copy(pixels, y * row.length)
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  const content = [
    {
      type: 'text',
      text: `Read the ${STRIPES} vertical stripes in the image from left to right. Use R for red, G for green, B for blue, Y for yellow, and K for black. Reply with only the letters in order, without spaces.`,
    },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
  ]
  return { content, answer }
}

function parseObject(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** HTTP 层已经按字节拼好响应。这里只按 SSE 事件拼接可能跨多条 data 行的 JSON。 */
function readEvidence(text) {
  const json = parseObject(text)
  if (json) return { frames: [json], streaming: false, malformed: false }

  const frames = []
  let data = []
  let event = ''
  let streaming = false
  let done = false
  let malformed = false
  function consume(payload) {
    if (event === 'error') {
      streaming = true
      const frame = parseObject(payload)
      frames.push({ error: frame?.error ?? frame ?? payload })
    } else if (payload === '[DONE]') done = true
    else {
      const frame = parseObject(payload)
      if (frame) frames.push(frame)
      else malformed = true
    }
  }
  function flush() {
    if (event === 'error' || data.length) {
      const payload = data.join('\n').trim()
      // 兼容多行 SSE 事件，以及省略事件间空行的兼容网关。
      if (data.length < 2 || event === 'error' || parseObject(payload)) consume(payload)
      else {
        for (const part of data) {
          consume(part.trim())
          if (done) break
        }
      }
    }
    data = []
    event = ''
  }
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim()
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) {
      streaming = true
      data.push(line.slice(5))
    } else if (!line) flush()
    if (done) break
  }
  if (!done) flush()
  return { frames, streaming, malformed: malformed || frames.length === 0 }
}

function firstChoice(frame) {
  const choice = frame?.choices?.[0]
  return choice?.index == null || choice.index === 0 ? choice : null
}

function messageOf(frame) {
  const choice = firstChoice(frame)
  return choice?.delta ?? choice?.message
}

function contentOf(frames) {
  return frames.map((frame) => {
    const content = messageOf(frame)?.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content.map((part) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('')
    }
    return ''
  }).join('')
}

function hasReasoning(frames) {
  return frames.some((frame) => {
    const message = messageOf(frame)
    const reasoning = message?.reasoning_content ?? message?.reasoning
    return typeof reasoning === 'string' && Boolean(reasoning.trim())
  })
}

function hasUsage(frames) {
  return frames.some((frame) => {
    const usage = frame?.usage
    const counts = [usage?.total_tokens, usage?.prompt_tokens, usage?.completion_tokens, usage?.input_tokens, usage?.output_tokens]
    return counts.some((count) => Number.isSafeInteger(count) && count >= 0)
  })
}

function hasValidToolCall(frames) {
  const calls = new Map()
  for (const frame of frames) {
    const fragments = messageOf(frame)?.tool_calls
    if (!Array.isArray(fragments)) continue
    for (const [position, fragment] of fragments.entries()) {
      if (!fragment || typeof fragment !== 'object') continue
      const index = Number.isSafeInteger(fragment.index) && fragment.index >= 0 ? fragment.index : position
      const call = calls.get(index) ?? { id: '', name: '', args: '', invalid: false }
      if (fragment.type && fragment.type !== 'function') call.invalid = true
      if (typeof fragment.id === 'string' && fragment.id) {
        if (call.id && call.id !== fragment.id) call.invalid = true
        call.id = fragment.id
      }
      const name = fragment.function?.name
      if (typeof name === 'string' && !(name === TOOL_NAME && call.name === TOOL_NAME)) call.name += name
      const args = fragment.function?.arguments
      if (typeof args === 'string' && typeof call.args === 'string') call.args += args
      else if (args != null) {
        if (typeof args === 'object' && call.args === '') call.args = args
        else call.invalid = true
      }
      calls.set(index, call)
    }
  }
  return [...calls.values()].some(({ name, args, invalid }) => {
    if (invalid || name !== TOOL_NAME) return false
    const parsed = typeof args === 'string' ? parseObject(args) : args
    return parsed && !Array.isArray(parsed) && parsed.text === TOOL_TEXT && Object.keys(parsed).length === 1
  })
}

const FEATURES = {
  tool_call: /\b(?:tools(?: parameter)?|tool[-_ ](?:calls?|calling|use)|function[-_ ](?:calls?|calling))\b(?!\s+(?:formats?|schemas?)\b)/i,
  vision: /\b(?:vision|image inputs?|images?|multimodal inputs?)\b(?!\s+(?:formats?|sizes?|encodings?|urls?|mime)\b)/i,
  streaming: /\b(?:streaming|stream(?: parameter)?|server[- ]sent events)\b/i,
  usage: /\b(?:usage reporting|token usage|include_usage)\b/i,
}
const UNSUPPORTED = /(?:\b(?:does not|do not|doesn't|cannot|can't) (?:support|accept)\s+|\bunsupported\s+)(?:the\s+)?["'`]?$/i
const NOT_SUPPORTED = /^\s*["'`]?\s*(?:(?:is|are)\s+)?(?:not supported|unsupported|not accepted)\b/i
const IMAGE_FORMAT = /\b(?:base64|data[: _-](?:uri|url)|mime|image[_ ](?:formats?|sizes?)|encoding|https? urls?)\b|\bimage\//i
const ZH_REJECTIONS = {
  tool_call: /不支持工具调用|工具调用不受支持/,
  vision: /不支持(?:图片|图像)输入|(?:图片|图像)输入不受支持/,
}
const REJECTION_CODES = {
  tool_call: /^(?:unsupported_tool_calling|tool_calling_not_supported)$/,
  vision: /^(?:unsupported_vision|vision_not_supported|image_input_not_supported)$/,
  streaming: /^(?:unsupported_streaming|streaming_not_supported)$/,
  usage: /^usage_not_supported$/,
}

function explicitlyRejected(dimension, error, code, message) {
  const feature = FEATURES[dimension]
  if (!feature) return false
  if (dimension === 'vision' && IMAGE_FORMAT.test(`${code} ${message}`)) return false
  if (REJECTION_CODES[dimension]?.test(code) || ZH_REJECTIONS[dimension]?.test(message)) return true
  if (['unsupported_parameter', 'unknown_parameter'].includes(code)) {
    const parameter = { tool_call: 'tools', streaming: 'stream', usage: 'stream_options.include_usage' }[dimension]
    if (parameter && error?.param === parameter) return true
  }
  for (const match of message.matchAll(new RegExp(feature.source, 'gi'))) {
    const end = match.index + match[0].length
    const prefix = message.slice(Math.max(0, match.index - 64), match.index)
    if (UNSUPPORTED.test(prefix) || NOT_SUPPORTED.test(message.slice(end, end + 64))) return true
  }
  return false
}

/** 拒绝能力只认同步 HTTP 4xx 的明确证据。流错误和传输故障不能作为反证。 */
function failureOf(status, error, { dimension = '', streaming = false } = {}) {
  const rawMessage = typeof error === 'string' ? error : error?.message
  const rawCode = error?.code ?? error?.type
  const message = typeof rawMessage === 'string' ? rawMessage : ''
  const code = typeof rawCode === 'string' ? rawCode.toLowerCase() : ''
  const inner = error?.status ?? error?.status_code ?? rawCode
  const reported = typeof inner === 'number' || typeof inner === 'string' ? Number(inner) : 0
  const statuses = [status, reported].filter((value) => Number.isInteger(value) && value >= 400 && value <= 599)
  const where = streaming ? '上游在流中报错' : '上游请求失败'
  const suffix = statuses.length ? `（HTTP ${statuses[0]}）` : ''
  const make = (hint, stop = false, rejected = null) => ({ note: redact(`${where}${suffix}：${hint}`), stop, rejected })
  const detail = `${code} ${message}`

  if (statuses.includes(429) || /rate[ _-]?limit|too many requests|限流/i.test(detail)) return make('请求受限流，请稍后再试', true)
  if (statuses.some((value) => value === 401 || value === 403) || /(?:invalid|incorrect)[ _-]api[ _-]key|unauthori[sz]ed|authentication|permission[ _-]denied|鉴权失败/i.test(detail)) {
    return make('认证失败或无权限，请检查 API Key 和模型权限', true)
  }
  if (statuses.includes(402) || /insufficient[ _-](?:quota|credits|balance)|billing|余额不足|额度不足/i.test(detail)) {
    return make('供应商余额或额度不足，请检查账户', true)
  }
  if (statuses.some((value) => value === 408 || value === 504) || /timed? ?out|timeout|超时/i.test(detail)) return make('上游请求超时')
  if (statuses.some((value) => value >= 500)) return make('供应商服务异常，请稍后再试')
  if (statuses.includes(404) || /model[ _-]not[ _-]found|unknown model|模型不存在/i.test(detail)) {
    return make('请检查模型名和接口地址')
  }
  if (dimension === 'tool_call' && /\b(?:requires?|only|use|via|through|instead)\b/i.test(message) && /\bresponses(?: API| endpoint)\b|\/responses\b/i.test(message)) return make('上游提示工具调用需使用 Responses API，当前 Chat Completions 路由未确认工具能力')
  if (!streaming && [400, 415, 422].includes(status)) {
    if (dimension === 'tool_call' && (error?.param === 'tool_choice' || /\btool_choice\b/i.test(detail))) return make('上游拒绝了工具选择参数，无法确认工具调用')
    for (const key of dimension === 'connection' ? ['streaming', 'usage'] : [dimension]) {
      if (explicitlyRejected(key, error, code, message)) {
        const label = { tool_call: '工具调用', vision: '图片输入', streaming: '流式输出', usage: '用量回传' }[key]
        return make(`上游明确拒绝${label}`, false, key)
      }
    }
    if (/stream_options|include_usage/i.test(detail)) return make('用量回传参数被拒绝，请检查供应商的用量回传设置')
    if (/max_tokens|max_completion_tokens/i.test(detail)) return make('探测所用的输出上限参数被拒绝')
    if (dimension === 'vision' && (IMAGE_FORMAT.test(detail) || /image_url/i.test(detail))) return make('上游拒绝了测试图片格式')
  }
  return make('返回了错误，无法确认能力')
}

function responseFault(frames) {
  for (const frame of frames) {
    if (frame.error != null) return frame.error || {}
    if (firstChoice(frame)?.finish_reason === 'error') return {}
  }
  return null
}

function hasLengthFinish(frames) {
  return frames.some((frame) => firstChoice(frame)?.finish_reason === 'length')
}

module.exports = {
  TOOL_NAME,
  TOOL_TEXT,
  makeVisionChallenge,
  readEvidence,
  contentOf,
  hasReasoning,
  hasUsage,
  hasValidToolCall,
  failureOf,
  responseFault,
  hasLengthFinish,
}
