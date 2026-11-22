/** Ollama 原生 /api/chat NDJSON，返回 Harbor 的 chatStream 结果。 */
const { randomUUID } = require('node:crypto')
const http = require('./http.cjs')
const { onAbort } = require('./abort.cjs')
const { createIdleGuard } = require('./llm-idle.cjs')
const { abortError } = require('./llm-stream-sse.cjs')
const {
  ollamaChatRequest, isObject, nonblank, isOllamaPath, ollamaModelsRequest, parseOllamaCatalog,
  ollamaShowRequest, parseOllamaModelDetails,
  ollamaPsRequest, parseOllamaRunningContexts,
} = require('./llm-ollama-body.cjs')

const MAX_STREAM_BYTES = 16 * 1024 * 1024
const MAX_LINE_BYTES = 1024 * 1024
const MAX_ERROR_BYTES = 256 * 1024

/** 逐字节找换行，完整行才解码，因此 CRLF、UTF-8 都可跨网络分块。 */
function ndjsonReader(dispatch) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer, bytes = 0
  function append(part) {
    if (!part.length) return
    if (bytes + part.length > MAX_LINE_BYTES) throw new Error('Ollama NDJSON 行超过读取上限')
    buffer ??= new Uint8Array(MAX_LINE_BYTES)
    buffer.set(part, bytes)
    bytes += part.length
  }
  /** @param {Uint8Array} [part] */
  function finishLine(part) {
    if (bytes && part) append(part)
    const line = bytes ? buffer.subarray(0, bytes) : part
    bytes = 0
    if (!line?.length) return false
    if (line.length > MAX_LINE_BYTES) throw new Error('Ollama NDJSON 行超过读取上限')
    let event
    try {
      const text = decoder.decode(line).trim()
      if (text) event = JSON.parse(text)
    } catch {
      throw new Error('Ollama NDJSON 行格式无效')
    }
    if (event === undefined) return false
    if (!isObject(event)) throw new Error('Ollama NDJSON 行需要 JSON 对象')
    return dispatch(event)
  }
  function feed(chunk) {
    let start = 0
    for (;;) {
      const end = chunk.indexOf(10, start)
      if (end < 0) {
        append(chunk.subarray(start))
        return false
      }
      if (finishLine(chunk.subarray(start, end))) return true
      start = end + 1
    }
  }
  return { feed, finishLine }
}

async function readOllamaStream(options, request, dispatch, noteUsage) {
  const idle = createIdleGuard(options.idleTimeoutMs)
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, idle.signal, ...(options.signal ? [options.signal] : [])])
  let reader
  async function wait(operation, failure) {
    if (options.signal?.aborted) throw abortError()
    let offAbort = () => {}
    const aborted = new Promise((_, reject) => { offAbort = onAbort(options.signal, () => reject(abortError())) })
    idle.arm()
    try {
      const value = await idle.race(Promise.race([aborted, Promise.resolve().then(operation)]))
      if (options.signal?.aborted) throw abortError()
      return value
    } catch {
      if (options.signal?.aborted) throw abortError()
      if (idle.timedOut()) throw new Error(idle.message)
      throw new Error(failure)
    } finally {
      offAbort()
      idle.stop()
    }
  }

  try {
    const fetchImpl = options.fetchImpl ?? http.fetchStream
    const response = await wait(async () => {
      const value = await fetchImpl(request.url, {
        method: 'POST', headers: request.headers, body: request.body, redirect: 'error', signal,
      })
      if (signal.aborted) void value?.body?.cancel().catch(() => {})
      return value
    }, 'Ollama 请求失败（fetch failed）')
    if (response.redirected || response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {})
      throw Object.assign(new Error('Ollama 不允许 HTTP 重定向'), { status: response.status })
    }
    if (!response.ok) {
      try {
        if (response.body?.getReader) {
          const { text, truncated } = await wait(
            () => http.readTextLimited(response, { maxBytes: MAX_ERROR_BYTES, signal }), 'Ollama 错误体读取失败',
          )
          if (!truncated) noteUsage(JSON.parse(text))
        }
      } catch { /* 保留 HTTP 状态，避免透出任意错误体。 */ }
      void response.body?.cancel().catch(() => {})
      if (options.signal?.aborted) throw abortError()
      throw Object.assign(new Error(`Ollama 请求失败（HTTP ${response.status}）`), { status: response.status })
    }
    if (!response.body) throw new Error('Ollama 上游没有返回流式响应体')

    reader = response.body.getReader()
    const ndjson = ndjsonReader(dispatch)
    let bytes = 0
    for (;;) {
      const { done, value } = await wait(() => reader.read(), 'Ollama 流读取失败（network）')
      if (done) {
        ndjson.finishLine()
        break
      }
      bytes += value.byteLength
      if (bytes > MAX_STREAM_BYTES) throw new Error('Ollama 流响应体超过读取上限')
      if (ndjson.feed(value)) break
    }
  } finally {
    controller.abort()
    if (reader) {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}

const validCount = (value) => Number.isSafeInteger(value) && value >= 0

function createResult(options, reportUsage, startedAt) {
  const pendingCalls = []
  let content = '', reasoning = '', usage = null, ttftMs = null, sawDone = false, endReason = null
  const touch = () => { ttftMs ??= Date.now() - startedAt }

  function noteUsage(frame) {
    const { prompt_eval_count: prompt, eval_count: completion, prompt_eval_cached_count: cached } = frame ?? {}
    const input = validCount(prompt) ? prompt : 0
    const output = validCount(completion) ? completion : 0
    if ((!validCount(prompt) && !validCount(completion)) || !Number.isSafeInteger(input + output)) return
    usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
    if (validCount(cached) && cached <= input) Object.assign(usage, { prompt_tokens_details: { cached_tokens: cached } })
    reportUsage(usage)
  }

  function dispatch(frame) {
    if (options.signal?.aborted) throw abortError()
    if (frame.done === true || Object.hasOwn(frame, 'error')) noteUsage(frame)
    if (Object.hasOwn(frame, 'error')) throw new Error('Ollama 上游返回流式错误')
    const message = frame.message
    if (typeof message?.thinking === 'string' && message.thinking) {
      touch()
      reasoning += message.thinking
      options.onReasoning?.(message.thinking)
    }
    if (typeof message?.content === 'string' && message.content) {
      touch()
      content += message.content
      options.onContent?.(message.content)
    }
    if (message?.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) throw new Error('Ollama 工具调用格式无效')
      // 官方流式协议在每个 NDJSON 帧里给出完整调用对象，按到达顺序追加，不用 index 合并。
      for (const call of message.tool_calls) pendingCalls.push(call)
      if (message.tool_calls.length) touch()
    }
    if (frame.done === true) {
      sawDone = true
      endReason = frame.done_reason
    }
    return sawDone
  }

  function finish() {
    if (options.signal?.aborted) throw abortError()
    if (!sawDone && !content && !reasoning) throw new Error('Ollama 流已截断：未收到 done: true')
    const length = endReason === 'length' || endReason === 'max_tokens'
    let toolCalls = []
    if (sawDone && !length && (endReason == null || endReason === 'stop' || endReason === 'tool_calls')) {
      toolCalls = pendingCalls.map((call) => {
        const fn = call?.function
        if ((call?.type !== undefined && call.type !== 'function') || !nonblank(fn?.name) || !isObject(fn?.arguments)) {
          throw new Error('Ollama 工具调用缺少完整的函数名或参数对象')
        }
        // 原生工具调用没有 Harbor 要求的 ID。生成本地 ID 供执行、显示与回填关联。
        return { id: `call_${randomUUID()}`, name: fn.name, arguments: JSON.stringify(fn.arguments) }
      })
      if (endReason === 'tool_calls' && !toolCalls.length) throw new Error('Ollama 终帧缺少工具调用')
    }
    const finishReason = !sawDone ? null : length ? 'length' : toolCalls.length ? 'tool_calls' : 'stop'
    if (toolCalls.length) options.onToolCalls?.(toolCalls)
    if (usage) options.onUsage?.(usage)
    return { content, reasoning, toolCalls, usage, finishReason, sawDone, ttftMs, latencyMs: Date.now() - startedAt }
  }
  return { dispatch, noteUsage, finish }
}

async function chatOllamaStream(options, reportUsage = () => {}) {
  if (options.signal?.aborted) throw abortError()
  const state = createResult(options, reportUsage, Date.now())
  await readOllamaStream(options, ollamaChatRequest(options), state.dispatch, state.noteUsage)
  return state.finish()
}

const OPTIONAL_TIMEOUT_MS = 3_000
const MAX_OPTIONAL_BYTES = 1024 * 1024

/**
 * 读取可选 Ollama 元数据。调用方取消时抛 AbortError，其他失败时返回 undefined。
 * @param {ReturnType<typeof ollamaShowRequest> | ReturnType<typeof ollamaPsRequest>} request
 * @param {AbortSignal | undefined} signal
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<unknown>}
 */
async function readOptionalOllamaJson(request, signal, fetchImpl) {
  if (signal?.aborted) throw abortError()
  const controller = new AbortController()
  let offAbort = () => {}
  let timeout
  const stopped = new Promise((resolve) => {
    const stop = () => {
      controller.abort()
      resolve(undefined)
    }
    timeout = setTimeout(stop, OPTIONAL_TIMEOUT_MS)
    offAbort = onAbort(signal, stop)
  })

  async function load() {
    const { url, ...init } = request
    const response = await fetchImpl(url, { ...init, signal: controller.signal })
    if (controller.signal.aborted || !response?.ok || response.redirected ||
        response.status >= 300 && response.status < 400) {
      void response?.body?.cancel().catch(() => {})
      return undefined
    }
    if (typeof response.body?.getReader !== 'function') return undefined
    // fetch 注入不一定将请求信号传递到响应流，显式把信号绑定到流的读取。
    const body = response.body.pipeThrough(new globalThis.TransformStream(), { signal: controller.signal })
    const { buffer, truncated } = await http.readBufferLimited(new globalThis.Response(body, { headers: response.headers }), {
      maxBytes: MAX_OPTIONAL_BYTES, signal: controller.signal,
    })
    if (truncated || controller.signal.aborted) return undefined
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return JSON.parse(text)
  }

  try {
    // 单一总时限覆盖连接、响应读取和收尾，也能应对不处理 abort 的 fetch 实现。
    return await Promise.race([stopped, load().catch(() => undefined)])
  } finally {
    clearTimeout(timeout)
    offAbort()
    controller.abort()
    if (signal?.aborted) throw abortError()
  }
}

/** @param {{baseUrl: string, chatPath?: string, apiKey?: string, model: string, signal?: AbortSignal, fetchImpl?: typeof fetch}} options */
async function ollamaModelDetails({ signal, fetchImpl = http.fetch, ...options }) {
  if (signal?.aborted) throw abortError()
  let request
  try { request = ollamaShowRequest(options) } catch { return undefined }
  return parseOllamaModelDetails(await readOptionalOllamaJson(request, signal, fetchImpl))
}

/** @param {{baseUrl: string, chatPath?: string, apiKey?: string, signal?: AbortSignal, fetchImpl?: typeof fetch}} options */
async function ollamaRunningContexts({ signal, fetchImpl = http.fetch, ...options }) {
  if (signal?.aborted) throw abortError()
  let request
  try { request = ollamaPsRequest(options) } catch { return undefined }
  const raw = await readOptionalOllamaJson(request, signal, fetchImpl)
  if (raw === undefined) return undefined
  return { contexts: parseOllamaRunningContexts(raw), sampledAt: Date.now() }
}

module.exports = { chatOllamaStream, isOllamaPath, ollamaModelsRequest, parseOllamaCatalog, ollamaModelDetails, ollamaRunningContexts }
