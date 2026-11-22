/** Responses API: SSE transport and translation into Harbor's chat result. */
const { createSseTransport, abortError } = require('./llm-stream-sse.cjs')
const { buildUrl } = require('./llm-body.cjs')
const { buildResponsesBody } = require('./llm-responses-body.cjs')
const { rememberResponse } = require('./llm-responses-replay.cjs')

function transport(options) {
  return createSseTransport(options, 'Responses', (headers) => {
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`
    const url = buildUrl(options.baseUrl, options.chatPath)
    const body = JSON.stringify(buildResponsesBody(options))
    return { url, body }
  })
}

/** Probe entry: fetch only, leaving the response body to its caller. */
async function fetchResponsesStream(options) {
  const io = transport(options)
  try { return await io.request() } catch (error) { io.cancel(); throw error }
}

function mapUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : undefined
  const input = count(raw.input_tokens), output = count(raw.output_tokens)
  const total = count(raw.total_tokens)
  const cached = count(raw.input_tokens_details?.cached_tokens)
  const reasoning = count(raw.output_tokens_details?.reasoning_tokens)
  if ([input, output, total, cached, reasoning].every((n) => n === undefined)) return null
  return {
    prompt_tokens: input ?? 0, completion_tokens: output ?? 0,
    total_tokens: total ?? (input ?? 0) + (output ?? 0),
    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
    ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  }
}

function createResult(options, reportUsage, startedAt) {
  let content = '', reasoning = '', usage = null, finishReason = null, sawDone = false, ttftMs = null
  let toolCalls = [], completedOutput
  const calls = new Map(), aliases = new Map(), parts = new Map()
  const touch = () => { ttftMs ??= Date.now() - startedAt }
  function noteUsage(raw) {
    const next = mapUsage(raw)
    if (next) reportUsage(usage = next)
  }
  function text(kind, part, delta, full = false) {
    if (typeof delta !== 'string' || !delta) return
    const prior = parts.get(part) ?? ''
    const next = full ? (delta.startsWith(prior) ? delta.slice(prior.length) : '') : delta
    if (!next) return
    touch()
    parts.set(part, prior + next)
    if (kind === 'reasoning') { reasoning += next; options.onReasoning?.(next) }
    else { content += next; options.onContent?.(next) }
  }
  function collect(event, item = event, done = false) {
    const alias = item.id && item !== event ? item.id : event.item_id
    const id = item.call_id ?? (alias ? aliases.get(alias) : undefined)
    if (typeof id !== 'string' || !id) return
    if (alias) aliases.set(alias, id)
    const call = calls.get(id) ?? { id, name: '', arguments: '', done: false }
    if (typeof item.name === 'string' && item.name) call.name = item.name
    if (typeof item.arguments === 'string' && (done || !call.arguments)) call.arguments = item.arguments
    if (typeof item.delta === 'string' && !call.done) call.arguments += item.delta
    if (done) call.done = true
    calls.set(id, call)
    if (call.name || call.arguments) touch()
    return call
  }
  function output(item, index) {
    const id = typeof item?.id === 'string' ? item.id : index
    const content = Array.isArray(item?.content) ? item.content : []
    if (item?.type === 'message') content.forEach((part, i) => {
      if (part?.type === 'output_text') text('content', `output_text:${id}:${i}`, part.text, true)
      if (part?.type === 'refusal') text('content', `refusal:${id}:${i}`, part.refusal, true)
    })
    if (item?.type === 'reasoning') {
      if (Array.isArray(item.summary)) item.summary.forEach((part, i) => text('reasoning', `reasoning_summary_text:${id}:${i}`, part?.text, true))
      content.forEach((part, i) => text('reasoning', `reasoning_text:${id}:${i}`, part?.text, true))
    }
  }
  function complete(response) {
    const items = response.output
    if (items !== undefined && (!Array.isArray(items) || items.some((item) => !item || typeof item.type !== 'string'))) {
      throw new Error('Responses 完成帧输出无效')
    }
    items?.forEach(output)
    const finalCalls = items ? items.filter((item) => item.type === 'function_call').map((item) => {
      const prior = calls.get(item.call_id)
      const done = (item.status == null || item.status === 'completed') &&
        (typeof item.arguments === 'string' || prior?.done === true)
      return done ? collect({}, item, true) : null
    }) : [...calls.values()]
    const unique = new Map()
    for (const call of finalCalls) {
      if (!call?.done || !call.name) throw new Error('Responses 函数调用缺少完成信息')
      let args
      try { args = JSON.parse(call.arguments) } catch { /* Never relay malformed arguments. */ }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Responses 函数参数不完整或无效')
      const { id, name, arguments: params } = call
      unique.set(id, { id, name, arguments: params })
    }
    toolCalls = [...unique.values()]
    completedOutput = items
    finishReason = toolCalls.length ? 'tool_calls' : 'stop'
  }
  const dispatch = (data, eventName) => {
    if (options.signal?.aborted) throw abortError()
    if (data === '[DONE]') return true // A transport sentinel does not complete a Responses turn.
    let event
    try { event = JSON.parse(data) } catch { throw new Error('Responses SSE 事件格式无效') }
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Responses SSE 事件格式无效')
    const type = event.type ?? eventName
    if (typeof type !== 'string') throw new Error('Responses SSE 事件类型无效')
    noteUsage(event.response?.usage ?? event.usage)
    if (type === 'response.failed' || type === 'error' || event.error) throw new Error('Responses 上游返回流式错误')
    if (type === 'response.incomplete') {
      if (event.response?.incomplete_details?.reason !== 'max_output_tokens') throw new Error('Responses 响应未完成')
      if (Array.isArray(event.response.output)) event.response.output.forEach(output)
      finishReason = 'length'; sawDone = true
      return true
    }
    if (type === 'response.completed') {
      const response = event.response
      if (!response || (response.status != null && response.status !== 'completed')) throw new Error('Responses 完成帧无效')
      complete(response)
      sawDone = true
      return true
    }
    const item = event.item
    if (item?.type === 'function_call' && /^response\.output_item\.(added|done)$/.test(type)) {
      collect(event, item, type.endsWith('.done') && (item.status == null || item.status === 'completed'))
    } else if (type === 'response.output_item.done' && item) output(item, event.output_index)
    if (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') {
      collect(event, event, type.endsWith('.done'))
    }
    const match = /^response\.(output_text|refusal|reasoning_summary_text|reasoning_text)\.(delta|done)$/.exec(type)
    if (match) {
      const [, tag, phase] = match
      const index = event.content_index ?? event.summary_index ?? 0
      text(tag.startsWith('reasoning') ? 'reasoning' : 'content', `${tag}:${event.item_id ?? event.output_index}:${index}`,
        phase === 'delta' ? event.delta : (event.text ?? event.refusal), phase === 'done')
    }
    return false
  }
  function finish() {
    if (options.signal?.aborted) throw abortError()
    if (!sawDone && !content && !reasoning) throw new Error('Responses 流已截断：未收到终态')
    if (toolCalls.length) options.onToolCalls?.(toolCalls)
    if (usage) options.onUsage?.(usage)
    const result = { content, reasoning, toolCalls, usage, finishReason, sawDone, ttftMs, latencyMs: Date.now() - startedAt }
    rememberResponse(result, options, completedOutput)
    return result
  }
  return { dispatch, noteUsage, finish }
}

async function chatResponsesStream(options, reportUsage = () => {}) {
  const state = createResult(options, reportUsage, Date.now())
  await transport(options).read(state.dispatch, state.noteUsage)
  return state.finish()
}

module.exports = { chatResponsesStream, fetchResponsesStream }
