/* 实测结果只用于提示；只把独立的合成请求交给对话请求构造器。 */
const http = require('./http.cjs')
const { createDeadline, cancelBody, post, CANCELLED, MAX_DEEP_RESPONSE_BYTES } = require('./model-probe-transport.cjs')
const { buildChatBody, buildUrl } = require('./llm-body.cjs')
const { nativeStreamFor, bindNativeMessage } = require('./llm-native-protocol.cjs')
const { PROBE_MODES, explicitUpstreamMax, probeToolRoundtrip, probeLimit } = require('./model-probe-deep.cjs')
const {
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
} = require('./model-probe-evidence.cjs')

const LOW_EFFORT_MODELS = new Set(['gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol'])
const TEXT_TIMEOUT_MS = 15_000
const VISION_TIMEOUT_MS = 30_000
const MAX_TEXT_TOKENS = 64
const MAX_VISION_TOKENS = 256
const DEEP_REQUEST_TIMEOUT_MS = 30_000
const PROBE_TOOL = {
  type: 'function',
  function: {
    name: TOOL_NAME,
    description: 'Echo a short test string.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
}
const DIMENSION_NAMES = { connection: '连接', tool_call: '工具调用', vision: '图片输入' }
const LENGTH_FINISH = '上游达到输出长度上限，响应被截断，无法确认能力'

function matchesVisionAnswer(content, expected) {
  let answer = content.trim().toUpperCase()
  if (answer.startsWith('`') && answer.endsWith('`')) answer = answer.slice(1, -1)
  return answer === expected || (/^[RGBYK](?: +[RGBYK])+$/.test(answer) && answer.replace(/ /g, '') === expected)
}

/**
 * @param {{ provider: object, model: string, apiKey: string, fetchImpl?: Function, signal?: AbortSignal, mode?: string }} input
 * `results` 的 null 表示证据不足。`listed` 由列表入口负责，单模型探测不重复请求。
 */
async function probeModel({ provider, model, apiKey, fetchImpl, signal, mode }) {
  const name = String(model ?? '')
  const url = buildUrl(provider?.baseUrl ?? '', provider?.chatPath)
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const results = { connection: null, streaming: null, tool_call: null, vision: null, usage: null, listed: null }
  const notes = {}
  const complete = (error = '') => ({
    ok: !error,
    at: Date.now(),
    providerId: String(provider?.id ?? ''),
    model: name,
    results,
    notes,
    ...(error ? { error } : {}),
  })
  // 只投影用量开关。不能转发 extraBody，也不能让 omitParams 删除预算或挑战字段。
  const streamUsage = provider?.streamUsage !== false && !(
    Array.isArray(provider?.omitParams) && provider.omitParams.includes('stream_options')
  )
  const nativeStream = nativeStreamFor(provider?.chatPath)
  const deep = PROBE_MODES.includes(mode)
  async function measureNative(dimension, messages, tools, maxTokens) {
    const timeoutMs = deep ? DEEP_REQUEST_TIMEOUT_MS : dimension === 'vision' ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS
    /** @type {{ limit?: ReturnType<typeof explicitUpstreamMax> }} */
    const upstream = {}
    const boundedFetch = async (nativeUrl, init) => {
      const response = await (fetchImpl ?? http.fetchStream)(nativeUrl, init)
      if (init.signal.aborted) {
        cancelBody(response.body)
        return response
      }
      if (!response.ok) {
        if ([400, 413, 422].includes(response.status)) {
          const { text, truncated } = await http.readTextLimited(response, { maxBytes: 16 * 1024, signal: init.signal })
          if (!truncated) upstream.limit = explicitUpstreamMax(mode, response.status, readEvidence(text).frames[0])
        }
        cancelBody(response.body)
        return new globalThis.Response(null, { status: response.status })
      }
      if (!response.body) return response
      const reader = response.body.getReader()
      let bytes = 0
      const body = new globalThis.ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) return controller.close()
          bytes += value.byteLength
          if (bytes > MAX_DEEP_RESPONSE_BYTES) {
            cancelBody(reader)
            controller.error(new Error('探测响应超过读取上限'))
          } else controller.enqueue(value)
        },
        cancel() { cancelBody(reader) },
      }, { highWaterMark: 0 })
      return new globalThis.Response(body, { status: response.status, headers: response.headers })
    }
    const deadline = createDeadline(signal, timeoutMs)
    try {
      const result = await nativeStream({
        baseUrl: provider.baseUrl, chatPath: provider.chatPath, apiKey, model: name,
        fetchImpl: deep ? boundedFetch : fetchImpl,
        messages, tools, signal: deadline.signal,
        idleTimeoutMs: timeoutMs, maxTokens,
        reasoningEffort: LOW_EFFORT_MODELS.has(name) ? 'low' : undefined,
      }, () => {})
      if (!result.sawDone) return { note: '原生接口响应缺少结束事件', stop: false, rejected: null }
      const toolCalls = result.toolCalls.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
      }))
      return { streaming: true, frames: [{ usage: result.usage, choices: [{
        finish_reason: result.finishReason,
        delta: { content: result.content, reasoning: result.reasoning, tool_calls: toolCalls },
      }] }], ...(deep ? { native: result } : {}) }
    } catch (error) {
      if (signal?.aborted) return { note: CANCELLED, stop: true, rejected: null }
      if (deadline.signal.aborted) return { note: deadline.signal.reason, stop: false, rejected: null }
      if (Number.isInteger(error?.status)) {
        const failure = failureOf(error.status, null, { dimension })
        return upstream.limit?.upstreamMax
          ? { ...failure, limit: upstream.limit, note: '上游拒绝了这一档，并明确返回了上限' }
          : failure
      }
      return { note: '未能读取有效的原生接口回复，请检查模型和接口路径', stop: false, rejected: null }
    } finally {
      deadline.close()
    }
  }
  async function measureMessages(dimension, messages, tools, maxTokens, followup) {
    if (nativeStream) return measureNative(dimension, messages, tools, maxTokens)
    const isVision = dimension === 'vision'
    const useNamedFunction = dimension === 'tool_call' && name === 'gpt-5.6-sol' && !followup
    const body = buildChatBody({
      model: name,
      messages,
      tools,
      maxTokens,
      // 明确限额检测优先请求一次性 JSON，标准响应自带用量。
      stream: !deep || dimension === 'tool_call',
      streamUsage,
      reasoningEffort: useNamedFunction ? 'none' : (LOW_EFFORT_MODELS.has(name) ? 'low' : undefined),
    })
    // 只对这个精确 ID 指定函数，其他模型继续实测当前 Chat Completions 路由的 auto 行为。
    if (useNamedFunction) {
      Object.assign(body, { tool_choice: { type: 'function', function: { name: TOOL_NAME } } })
    }
    const deadline = createDeadline(signal, deep ? DEEP_REQUEST_TIMEOUT_MS : isVision ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS)
    let response
    try {
      const requestHeaders = body.stream ? headers : { ...headers, Accept: 'application/json' }
      response = await post(fetchImpl ?? http.fetchStream, url, requestHeaders, body, deadline.signal, deep)
    } finally {
      deadline.close()
    }
    if (signal?.aborted) return { note: CANCELLED, stop: true, rejected: null }
    if (response.note) return response
    const evidence = readEvidence(response.text)
    const fault = responseFault(evidence.frames)
    if (!response.ok || fault !== null) {
      const error = fault ?? evidence.frames[0] ?? response.text
      const failure = failureOf(response.status, error, { dimension, streaming: evidence.streaming })
      const limit = deep ? explicitUpstreamMax(mode, response.status, error) : null
      return limit?.upstreamMax ? { ...failure, limit, note: '上游拒绝了这一档，并明确返回了上限' } : failure
    }
    if (evidence.malformed) return { note: '上游返回空响应或无效的对话格式', stop: false, rejected: null }
    return evidence
  }
  if (mode !== undefined && !deep) return complete('无法识别的能力检测类型')
  if (deep) {
    const measureDeep = (messages, tools, maxTokens, followup) =>
      measureMessages(mode === 'tool_roundtrip' ? 'tool_call' : mode, messages, tools, maxTokens, followup)
    const found = mode === 'tool_roundtrip'
      ? await probeToolRoundtrip({
        measure: measureDeep, tool: PROBE_TOOL,
        bind: (first, message) => first.native ? bindNativeMessage(first.native, message) : message,
      })
      : await probeLimit(mode, measureDeep)
    const { note, limit, passed, failed } = found
    return {
      ...complete(failed ? note : ''), mode,
      results: mode === 'tool_roundtrip' ? { tool_roundtrip: passed ? true : null } : {},
      notes: note ? { [mode]: note } : {},
      ...(limit ? { limit } : {}),
    }
  }
  const measure = (dimension, content, tools) => measureMessages(
    dimension, [{ role: 'user', content }], tools, dimension === 'vision' ? MAX_VISION_TOKENS : MAX_TEXT_TOKENS,
  )
  function recordFailure(dimension, { note, stop = false, rejected = null }) {
    notes[dimension] = note
    if (rejected) {
      results[rejected] = false
      notes[rejected] = note
    }
    if (dimension === 'connection' || stop) return complete(`${DIMENSION_NAMES[dimension]}探测失败：${note}`)
    return null
  }

  const ping = await measure('connection', 'Reply with OK.')
  if (ping.note) return recordFailure('connection', ping)
  if (!contentOf(ping.frames).trim() && !hasReasoning(ping.frames)) {
    return recordFailure('connection', { note: hasLengthFinish(ping.frames) ? LENGTH_FINISH : '上游没有返回对话内容' })
  }
  results.connection = true
  if (ping.streaming) results.streaming = true
  else notes.streaming = '本次返回一次性 JSON，流式输出未确认'
  if (hasUsage(ping.frames)) results.usage = true
  else notes.usage = streamUsage ? '上游本次没有返回可识别的用量' : '供应商设置未请求流式用量'

  const tools = await measure('tool_call', `Call ${TOOL_NAME} with the text argument set to "${TOOL_TEXT}".`, [PROBE_TOOL])
  if (tools.note) {
    const failed = recordFailure('tool_call', tools)
    if (failed) return failed
  } else if (hasValidToolCall(tools.frames)) results.tool_call = true
  else notes.tool_call = hasLengthFinish(tools.frames) ? LENGTH_FINISH : '上游没有返回名称和参数均正确的探测工具调用'

  const challenge = makeVisionChallenge()
  const vision = await measure('vision', challenge.content)
  if (vision.note) {
    const failed = recordFailure('vision', vision)
    if (failed) return failed
  } else if (hasLengthFinish(vision.frames)) notes.vision = LENGTH_FINISH
  else if (matchesVisionAnswer(contentOf(vision.frames), challenge.answer)) results.vision = true
  else notes.vision = '上游没有正确读出测试图片的色条顺序'
  return complete()
}

module.exports = { probeModel, PROBE_MODES }
