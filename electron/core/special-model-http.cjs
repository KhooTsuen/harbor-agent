const http = require('./http.cjs')
const { onAbort } = require('./abort.cjs')
const { redact } = require('./redact.cjs')

const MiB = 1024 * 1024
const MAX_AUDIO_INPUT = 8 * MiB
const MAX_JSON_INPUT = 128 * 1024
const TIMEOUT_MS = 60_000
const OUTPUT_LIMITS = Object.freeze({ json: 4 * MiB, image: 20 * MiB, audio: 8 * MiB })

class SpecialModelError extends Error {
  constructor(code, message, fields) {
    super(message)
    this.code = code
    this.httpStatus = fields?.httpStatus
  }
}

function cancelBody(response) {
  void response.body?.cancel().catch(() => {})
}

function checkResponse(response) {
  const httpStatus = response.status
  if (response.redirected || response.type === 'opaqueredirect' || (httpStatus >= 300 && httpStatus < 400)) {
    cancelBody(response)
    throw new SpecialModelError('redirect', '专用接口拒绝 HTTP 重定向', httpStatus ? { httpStatus } : undefined)
  }
  if (!response.ok) {
    cancelBody(response)
    throw new SpecialModelError('http_error', `供应商请求失败（HTTP ${httpStatus}）`, { httpStatus })
  }
}

function decodeResponse(buffer, mode, contentType) {
  if (mode === 'audio') {
    const mime = 'audio/mpeg'
    if (!buffer.length || (contentType && ![mime, 'application/octet-stream', 'audio/mp3', 'application/audio'].includes(contentType))) {
      throw new SpecialModelError('invalid_response', '供应商没有返回预期的媒体内容')
    }
    // MP3 可以从 ID3 标签或 MPEG 音频帧开始。拒绝标成二进制的网关错误页。
    const hasId3 = buffer.toString('ascii', 0, 3) === 'ID3'
    const hasMpegFrame = buffer.length >= 4 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0
    if (!hasId3 && !hasMpegFrame) throw new SpecialModelError('invalid_response', '供应商没有返回预期的 MP3 内容')
    return { mime, base64: buffer.toString('base64') }
  }
  let data
  try { data = JSON.parse(buffer.toString('utf8')) } catch { /* handled below */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SpecialModelError('invalid_response', '供应商没有返回有效的 JSON 对象')
  }
  return data
}

async function readResponse(response, mode, signal) {
  checkResponse(response)
  const maxBytes = OUTPUT_LIMITS[mode]
  if (Number(response.headers.get('content-length')) > maxBytes) {
    cancelBody(response)
    throw new SpecialModelError('response_too_large', '供应商响应超过体积上限')
  }
  if (!response.body?.getReader) throw new SpecialModelError('invalid_response', '供应商没有返回可读取的响应体')
  const { buffer, truncated } = await http.readBufferLimited(response, { maxBytes, signal })
  if (truncated) throw new SpecialModelError('response_too_large', '供应商响应超过体积上限')
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  return decodeResponse(buffer, mode, contentType)
}

function createTransport({ apiKey, authHeader, signal, fetchImpl = http.fetchStream, timeoutMs = TIMEOUT_MS, requestBudget = 1 }) {
  const controller = new AbortController()
  let count = 0
  const abort = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
  })
  // 在正式进入请求前，已取消的调用也可能只触发取消 Promise。
  void abort.catch(() => {})
  const stop = onAbort(signal, () => controller.abort(new SpecialModelError('aborted', '专用模型请求已取消')))
  const timer = setTimeout(() => controller.abort(new SpecialModelError('timeout', '专用模型请求超时')), timeoutMs)

  /** @param {string} url @param {{body?: any, mode?: string}} params */
  async function request(url, { body, mode = 'json' } = {}) {
    controller.signal.throwIfAborted()
    if (++count > requestBudget) throw new SpecialModelError('request_budget', '专用模型请求超过次数上限')
    const headers = { Accept: mode === 'audio' ? 'audio/mpeg' : 'application/json' }
    if (apiKey) headers[authHeader] = authHeader === 'Authorization' ? `Bearer ${apiKey}` : apiKey
    if (body !== undefined && !(body instanceof globalThis.FormData)) {
      body = JSON.stringify(body)
      if (Buffer.byteLength(body) > MAX_JSON_INPUT) throw new SpecialModelError('invalid_input', '请求参数超过体积上限')
      headers['Content-Type'] = 'application/json'
    }
    const work = (async () => {
      let response
      try {
        response = await fetchImpl(url, {
          method: body === undefined ? 'GET' : 'POST', headers, body,
          redirect: 'manual', credentials: 'omit', signal: controller.signal,
        })
      } catch {
        throw new SpecialModelError('network_error', '专用模型请求连接失败')
      }
      if (controller.signal.aborted) cancelBody(response)
      controller.signal.throwIfAborted()
      return readResponse(response, mode, controller.signal)
    })()
    return Promise.race([abort, work])
  }

  function close() {
    clearTimeout(timer)
    stop()
  }
  return { request, close }
}

function failure(error, apiKey, fields) {
  const known = error instanceof SpecialModelError
  let message = known ? error.message : '专用模型响应读取失败'
  if (typeof apiKey === 'string' && apiKey) message = message.split(apiKey).join('***已隐藏***')
  return {
    ok: false, status: 'failed', code: known ? error.code : 'network_error', error: redact(message),
    ...(known && error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
    ...fields,
  }
}

module.exports = { createTransport, SpecialModelError, failure, MAX_AUDIO_INPUT }
