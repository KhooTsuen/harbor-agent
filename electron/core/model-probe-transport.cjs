/* 探测请求的期限、响应预算和传输收尾。 */
const http = require('./http.cjs')
const { onAbort } = require('./abort.cjs')
const { failureOf } = require('./model-probe-evidence.cjs')
const CANCELLED = '已取消模型探测'
const MAX_RESPONSE_BYTES = 96 * 1024
const MAX_DEEP_RESPONSE_BYTES = 2 * 1024 * 1024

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
function withEndFrame(response, onReader, maxBytes) {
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
      const chunk = value.subarray(0, maxBytes + 1)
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

async function post(fetchImpl, url, headers, body, signal, deep = false) {
  const maxBytes = deep ? MAX_DEEP_RESPONSE_BYTES : MAX_RESPONSE_BYTES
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
    if (![400, 415, 422, ...(deep ? [413] : [])].includes(response.status) && !response.ok) return failureOf(response.status, null)
    const input = withEndFrame(response, (reader) => { state.reader = reader }, maxBytes)
    const { text, bytes, truncated } = await http.readTextLimited(input, { maxBytes, signal })
    if (truncated || bytes > maxBytes) {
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

module.exports = { createDeadline, cancelBody, post, CANCELLED, MAX_DEEP_RESPONSE_BYTES }
