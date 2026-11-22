/** SSE framing and bounded, cancellable transport for native model APIs. */
const http = require('./http.cjs')
const { onAbort } = require('./abort.cjs')
const { createIdleGuard } = require('./llm-idle.cjs')

const MAX_BODY = 16 * 1024 * 1024
const MAX_EVENT = 1024 * 1024
const MAX_ERROR = 256 * 1024
const abortError = () => new DOMException('aborted', 'AbortError')

function createSseTransport(options, api, buildRequest, redirect = 'error') {
  const idle = createIdleGuard(options.idleTimeoutMs)
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, idle.signal, ...(options.signal ? [options.signal] : [])])
  const cancel = () => controller.abort()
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
  const request = () => {
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
    const { url, body } = buildRequest(headers)
    const fetchImpl = options.fetchImpl ?? http.fetchStream
    return wait(async () => {
      const response = await fetchImpl(url, { method: 'POST', headers, body, signal, redirect })
      if (signal.aborted) void response?.body?.cancel().catch(() => {})
      return response
    }, `${api} 请求失败（fetch failed）`)
  }
  async function read(dispatch, noteErrorUsage) {
    let reader
    try {
      const response = await request()
      if (!response.ok) {
        const status = Number.isInteger(response.status) ? response.status : 0
        // Extract only accounting fields: never expose arbitrary error bodies or statusText.
        try {
          if (response.body) {
            const { text, truncated } = await wait(
              () => http.readTextLimited(response, { maxBytes: MAX_ERROR, signal }), `${api} 错误体读取失败`,
            )
            if (!truncated) noteErrorUsage(JSON.parse(text)?.usage)
          }
        } catch { /* HTTP status remains authoritative. */ }
        void response.body?.cancel().catch(() => {})
        if (options.signal?.aborted) throw abortError()
        throw Object.assign(new Error(`${api} 请求失败（HTTP ${status}）`), { status })
      }
      if (!response.body) throw new Error(`${api} 上游没有返回流式响应体`)
      reader = response.body.getReader()
      const decoder = new TextDecoder()
      const feed = parseSse(dispatch, api)
      let bytes = 0
      for (;;) {
        const { done, value } = await wait(() => reader.read(), `${api} 流读取失败（network）`)
        if (done) { feed(decoder.decode()); break }
        bytes += value.byteLength
        if (bytes > MAX_BODY) throw new Error(`${api} 流响应体超过读取上限`)
        if (feed(decoder.decode(value, { stream: true }))) break
      }
    } finally {
      cancel()
      if (reader) {
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }
  }
  return { request, read, cancel }
}

/** WHATWG SSE fields, including multiline data and CR/LF split across reads. */
function parseSse(dispatch, api) {
  let line = '', data = [], event = '', size = 0, skipLF = false, done = false
  function finishLine() {
    if (line === '') {
      if (data.length) done = dispatch(data.join('\n'), event) === true
      data = []; event = ''; size = 0
    } else {
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') data.push(value)
      if (field === 'event') event = value
    }
    line = ''
  }
  function append(part) {
    size += part.length
    if (size > MAX_EVENT) throw new Error(`${api} SSE 事件超过读取上限`)
    line += part
  }
  return (text) => {
    if (!text) return done
    let start = skipLF && text[0] === '\n' ? 1 : 0
    skipLF = false
    const breaks = /\r\n|[\r\n]/g
    breaks.lastIndex = start
    for (let match; !done && (match = breaks.exec(text)); ) {
      append(text.slice(start, match.index))
      finishLine()
      start = breaks.lastIndex
      skipLF = match[0] === '\r' && start === text.length
    }
    if (!done) append(text.slice(start))
    return done
  }
}

module.exports = { createSseTransport, abortError }
