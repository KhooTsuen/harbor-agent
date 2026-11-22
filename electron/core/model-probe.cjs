/* 实测结果只用于提示；只把独立的合成请求交给对话请求构造器。 */
const http = require('./http.cjs')
const { onAbort } = require('./abort.cjs')
const { buildChatBody, buildUrl } = require('./llm-body.cjs')
const { isResponsesPath } = require('./llm-responses-body.cjs')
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
const MAX_RESPONSE_BYTES = 96 * 1024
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
const CANCELLED = '已取消模型探测'
const LENGTH_FINISH = '上游达到输出长度上限，响应被截断，无法确认能力'

function matchesVisionAnswer(content, expected) {
  let answer = content.trim().toUpperCase()
  if (answer.startsWith('`') && answer.endsWith('`')) answer = answer.slice(1, -1)
  return answer === expected || (/^[RGBYK](?: +[RGBYK])+$/.test(answer) && answer.replace(/ /g, '') === expected)
}

function createDeadline(signal, timeoutMs) {
  const controller = new AbortController()
  const off = onAbort(signal, () => controller.abort(CANCELLED))
  const timer = setTimeout(() => controller.abort(`请求超时（本项上限 ${timeoutMs / 1000} 秒）`), timeoutMs)
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer)
      off()
    },
  }
}

function cancelBody(body) {
  // 撤流只尽力而为，也兼容不响应 cancel 的注入实现。
  try {
    void Promise.resolve(body?.cancel?.()).catch(() => {})
  } catch {
    /* 对方已关流。 */
  }
}

/** 切在 SSE 终帧并主动撤流，字节上限仍交给共用的限长读取器。 */
function withEndFrame(response, onReader) {
  if (!response.body?.getReader) return response // 也接受只提供 text() 的旧假响应
  const reader = response.body.getReader()
  onReader(reader)
  const decoder = new TextDecoder()
  let tail = ''
  const body = new globalThis.ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      // 超大的单块只传上限加一字节，共用读取器仍能标记截断。
      const chunk = value.subarray(0, MAX_RESPONSE_BYTES + 1)
      controller.enqueue(chunk)
      const lines = decoder.decode(chunk, { stream: true }).split(/[\r\n]/)
      lines[0] = tail + lines[0]
      tail = lines.pop() ?? ''
      // 只保留可能是终帧的行前缀。过长的行用占位字符标记，避免反复扫描正文。
      if (tail.length > 64) tail = '…'
      if (lines.some((line) => /^data:\s*\[DONE\]$/.test(line.trim()))) {
        controller.close()
        cancelBody(reader)
      }
    },
    cancel() {
      cancelBody(reader)
    },
  }, { highWaterMark: 0 })
  return new globalThis.Response(body, { headers: response.headers })
}

async function post(fetchImpl, url, headers, body, signal) {
  const abortedResult = () => ({ note: signal.reason, stop: false, rejected: null })
  if (signal.aborted) return abortedResult()
  /** @type {{ response?: Response, reader?: ReadableStreamDefaultReader<Uint8Array> }} */
  const state = {}
  const read = async () => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
      redirect: 'manual',
    })
    state.response = response
    if (signal.aborted) {
      cancelBody(response.body)
      return abortedResult()
    }
    // 已知故障只靠状态码就能解释，省去等待错误体，也不把错误文本当作反证。
    if (![400, 415, 422].includes(response.status) && !response.ok) return failureOf(response.status, null)
    const input = withEndFrame(response, (reader) => { state.reader = reader })
    const { text, bytes, truncated } = await http.readTextLimited(input, { maxBytes: MAX_RESPONSE_BYTES, signal })
    if (truncated || bytes > MAX_RESPONSE_BYTES) {
      return { note: '探测响应超过读取上限，无法确认能力', stop: false, rejected: null }
    }
    return { status: response.status, ok: response.ok, text }
  }

  // 本项期限覆盖发请求和读响应体，底层无视 signal 时也能按期返回。
  let off = () => {}
  const aborted = new Promise((resolve) => {
    off = onAbort(signal, () => resolve(abortedResult()))
  })
  try {
    return await Promise.race([read(), aborted])
  } catch (error) {
    if (signal.aborted) return abortedResult()
    if (!state.response) {
      const code = String(error?.cause?.code ?? error?.code ?? '')
      const timedOut = error?.name === 'TimeoutError' || /timeout|timedout/i.test(code)
      return { note: timedOut ? '上游连接超时' : '网络请求失败，请检查接口地址和网络连接', stop: false, rejected: null }
    }
    if (!state.response.ok) return failureOf(state.response.status, null)
    return { note: '无法读取上游响应，可能是响应体过大或连接中断', stop: false, rejected: null }
  } finally {
    off()
    cancelBody(state.reader ?? state.response?.body)
  }
}

/**
 * @param {{ provider: object, model: string, apiKey: string, fetchImpl?: Function, signal?: AbortSignal }} input
 * `results` 的 null 表示证据不足。`listed` 由列表入口负责，单模型探测不重复请求。
 */
async function probeModel({ provider, model, apiKey, fetchImpl, signal }) {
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
  async function measureResponses(dimension, content, tools) {
    const { chatResponsesStream } = require('./llm-responses.cjs')
    const isVision = dimension === 'vision'
    const timeoutMs = isVision ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS
    const deadline = createDeadline(signal, timeoutMs)
    try {
      const result = await chatResponsesStream({
        baseUrl: provider.baseUrl, chatPath: provider.chatPath, apiKey, model: name, fetchImpl,
        messages: [{ role: 'user', content }], tools, signal: deadline.signal,
        idleTimeoutMs: timeoutMs, maxTokens: isVision ? MAX_VISION_TOKENS : MAX_TEXT_TOKENS,
        reasoningEffort: LOW_EFFORT_MODELS.has(name) ? 'low' : undefined,
      }, () => {})
      if (!result.sawDone) return { note: 'Responses 响应缺少结束事件', stop: false, rejected: null }
      const toolCalls = result.toolCalls.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
      }))
      return { streaming: true, frames: [{ usage: result.usage, choices: [{
        finish_reason: result.finishReason,
        delta: { content: result.content, reasoning: result.reasoning, tool_calls: toolCalls },
      }] }] }
    } catch (error) {
      if (signal?.aborted) return { note: CANCELLED, stop: true, rejected: null }
      if (deadline.signal.aborted) return { note: deadline.signal.reason, stop: false, rejected: null }
      if (Number.isInteger(error?.status)) return failureOf(error.status, null, { dimension })
      return { note: '未能读取有效的 Responses 回复，请检查模型和接口路径', stop: false, rejected: null }
    } finally {
      deadline.close()
    }
  }
  async function measure(dimension, content, tools = undefined) {
    if (isResponsesPath(provider?.chatPath)) return measureResponses(dimension, content, tools)
    const isVision = dimension === 'vision'
    const useNamedFunction = dimension === 'tool_call' && name === 'gpt-5.6-sol'
    const body = buildChatBody({
      model: name,
      messages: [{ role: 'user', content }],
      tools,
      maxTokens: isVision ? MAX_VISION_TOKENS : MAX_TEXT_TOKENS,
      streamUsage,
      reasoningEffort: useNamedFunction ? 'none' : (LOW_EFFORT_MODELS.has(name) ? 'low' : undefined),
    })
    // 只对这个精确 ID 指定函数，其他模型继续实测当前 Chat Completions 路由的 auto 行为。
    if (useNamedFunction) {
      Object.assign(body, { tool_choice: { type: 'function', function: { name: TOOL_NAME } } })
    }
    const deadline = createDeadline(signal, isVision ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS)
    let response
    try {
      response = await post(fetchImpl ?? http.fetchStream, url, headers, body, deadline.signal)
    } finally {
      deadline.close()
    }
    if (signal?.aborted) return { note: CANCELLED, stop: true, rejected: null }
    if (response.note) return response
    const evidence = readEvidence(response.text)
    if (!response.ok) {
      const error = responseFault(evidence.frames) ?? evidence.frames[0] ?? response.text
      return failureOf(response.status, error, { dimension, streaming: evidence.streaming })
    }
    const error = responseFault(evidence.frames)
    if (error !== null) return failureOf(response.status, error, { dimension, streaming: evidence.streaming })
    if (evidence.malformed) return { note: '上游返回空响应或无效的对话格式', stop: false, rejected: null }
    return evidence
  }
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

module.exports = { probeModel }
