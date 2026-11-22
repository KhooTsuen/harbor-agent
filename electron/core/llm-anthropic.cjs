/** Anthropic Messages API: translate SSE into Harbor's chat result. */
const { buildAnthropicBody } = require('./llm-anthropic-body.cjs')
const { anthropicChatUrl, anthropicReplayScope, bindAnthropicMessage, rememberAnthropicTurn } = require('./llm-anthropic-replay.cjs')
const { createSseTransport, abortError } = require('./llm-stream-sse.cjs')

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const validIndex = (index) => Number.isSafeInteger(index) && index >= 0
const invalidBlock = () => new Error('Anthropic 内容块顺序或格式无效')

function createResult(options, reportUsage, startedAt, replayScope, thinkingDisplay) {
  const blocks = new Map(), counts = {}
  let content = '', reasoning = '', usage = null, stopReason = null, sawDone = false, ttftMs = null
  const touch = () => { ttftMs ??= Date.now() - startedAt }

  function noteUsage(raw) {
    if (!isObject(raw)) return
    let hasCounts = false
    // Anthropic message_delta supplies cumulative counts, often only output_tokens.
    for (const key of USAGE_FIELDS) {
      const value = raw[key]
      if (!Number.isSafeInteger(value) || value < 0) continue
      counts[key] = value
      hasCounts = true
    }
    if (!hasCounts) return
    const { input_tokens: input = 0, output_tokens: output = 0,
      cache_creation_input_tokens: created, cache_read_input_tokens: cached } = counts
    const prompt = input + (created ?? 0) + (cached ?? 0)
    usage = {
      prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output,
      ...(cached !== undefined || created !== undefined ? { prompt_tokens_details: {
        ...(cached === undefined ? {} : { cached_tokens: cached }),
        ...(created === undefined ? {} : { cache_creation_tokens: created }),
      } } : {}),
    }
    reportUsage(usage)
  }

  function text(kind, delta) {
    if (typeof delta !== 'string' || !delta || (kind === 'thinking' && thinkingDisplay === 'omitted')) return
    touch()
    if (kind === 'thinking') {
      reasoning += delta
      options.onReasoning?.(delta)
    } else {
      content += delta
      options.onContent?.(delta)
    }
  }

  function startBlock({ index, content_block: block }) {
    if (!validIndex(index) || blocks.has(index) || typeof block?.type !== 'string') throw invalidBlock()
    const state = { type: block.type, stopped: false }
    if (replayScope) state.wire = block
    blocks.set(index, state)
    if (block.type === 'tool_use') {
      Object.assign(state, { id: block.id, name: block.name, input: block.input, fragments: [] })
      touch()
    } else if (block.type === 'text') text('text', block.text)
    else if (block.type === 'thinking') text('thinking', block.thinking)
  }

  function openBlock(index) {
    const block = blocks.get(index)
    if (!block || block.stopped) throw invalidBlock()
    return block
  }

  function deltaBlock({ index, delta }) {
    const block = openBlock(index)
    if (block.wire) {
      const field = block.type === 'text' && delta?.type === 'text_delta' ? 'text'
        : block.type === 'thinking' && delta?.type === 'thinking_delta' ? 'thinking'
        : block.type === 'thinking' && delta?.type === 'signature_delta' ? 'signature' : null
      if (field && typeof delta[field] === 'string' &&
          (block.wire[field] === undefined || typeof block.wire[field] === 'string')) {
        block.wire[field] = (block.wire[field] ?? '') + delta[field]
      } else if (block.type === 'text' && delta?.type === 'citations_delta' && isObject(delta.citation) &&
          (block.wire.citations == null || Array.isArray(block.wire.citations))) {
        (block.wire.citations ??= []).push(delta.citation)
      } else if (block.type !== 'tool_use' || delta?.type !== 'input_json_delta') {
        // Preserve legacy display/dispatch, but never echo an incompletely understood response.
        block.wire = undefined
      }
    }
    if (delta?.type === 'text_delta' && block.type === 'text') text('text', delta.text)
    if (delta?.type === 'thinking_delta' && block.type === 'thinking') text('thinking', delta.thinking)
    if (delta?.type === 'input_json_delta' && block.type === 'tool_use') {
      if (typeof delta.partial_json !== 'string') throw invalidBlock()
      block.fragments.push(delta.partial_json)
    }
  }

  function collectTools() {
    const calls = [], ids = new Set()
    const tools = [...blocks].filter(([, block]) => block.type === 'tool_use')
    for (const [, block] of tools.sort(([a], [b]) => a - b)) {
      const { id, name, input, fragments, stopped } = block
      if (!stopped || typeof id !== 'string' || !id || ids.has(id) || typeof name !== 'string' || !name) {
        throw new Error('Anthropic 工具调用缺少完成信息')
      }
      let args = input
      const json = fragments.join('')
      if (json) {
        try { args = JSON.parse(json) } catch { args = null }
      }
      if (!isObject(args)) throw new Error('Anthropic 工具参数不完整或无效')
      if (block.wire) block.wire.input = args
      ids.add(id)
      calls.push({ id, name, arguments: json || JSON.stringify(args) })
    }
    if (!calls.length && stopReason === 'tool_use') throw new Error('Anthropic 工具调用缺少完成信息')
    return calls
  }

  function collectReplayBlocks() {
    const ordered = [...blocks].sort(([a], [b]) => a - b)
    if (!ordered.every(([index, { type, wire, stopped }], position) => {
      if (index !== position || !wire || !stopped) return false
      if (type === 'thinking') return typeof wire.thinking === 'string' && typeof wire.signature === 'string' && wire.signature.length > 0
      if (type === 'redacted_thinking') return typeof wire.data === 'string' && wire.data.length > 0
      if (type === 'text') return typeof wire.text === 'string'
      return type === 'tool_use'
    })) return undefined
    return ordered.map(([, { wire }]) => wire)
  }

  function dispatch(data, eventName) {
    if (options.signal?.aborted) throw abortError()
    if (data === '[DONE]') return true
    let event
    try { event = JSON.parse(data) } catch { throw new Error('Anthropic SSE 事件格式无效') }
    if (!isObject(event)) throw new Error('Anthropic SSE 事件格式无效')
    const type = event.type ?? eventName
    if (typeof type !== 'string' || !type) throw new Error('Anthropic SSE 事件类型无效')
    switch (type) {
      case 'error':
        noteUsage(event.usage)
        throw new Error('Anthropic 上游返回流式错误')
      case 'message_start': noteUsage(event.message?.usage); break
      case 'content_block_start': startBlock(event); break
      case 'content_block_delta': deltaBlock(event); break
      case 'content_block_stop': openBlock(event.index).stopped = true; break
      case 'message_delta':
        noteUsage(event.usage)
        if (typeof event.delta?.stop_reason === 'string') stopReason = event.delta.stop_reason
        break
      case 'message_stop': sawDone = true; return true
    }
    return false
  }

  function finish() {
    if (options.signal?.aborted) throw abortError()
    if (!sawDone && !content && !reasoning) throw new Error('Anthropic 流已截断：未收到 message_stop')
    const toolCalls = sawDone && (stopReason === 'tool_use' || stopReason === null) ? collectTools() : []
    let finishReason = null
    if (sawDone) {
      if (toolCalls.length) finishReason = 'tool_calls'
      else if (stopReason === 'max_tokens') finishReason = 'length'
      else if (stopReason === 'refusal') finishReason = 'content_filter'
      else finishReason = 'stop'
    }
    const result = { content, reasoning, toolCalls, usage, finishReason, sawDone, ttftMs, latencyMs: Date.now() - startedAt }
    if (replayScope && stopReason === 'tool_use' && toolCalls.length) {
      rememberAnthropicTurn(result, replayScope, collectReplayBlocks())
    }
    if (toolCalls.length) options.onToolCalls?.(toolCalls)
    if (usage) options.onUsage?.(usage)
    result.latencyMs = Date.now() - startedAt
    return result
  }
  return { dispatch, noteUsage, finish }
}

async function chatAnthropicStream(options, reportUsage = () => {}) {
  const startedAt = Date.now()
  const request = buildAnthropicBody(options)
  const scope = anthropicReplayScope(options, request.thinking)
  const state = createResult(options, reportUsage, startedAt, scope, request.thinking?.display)
  const io = createSseTransport(options, 'Anthropic', (headers) => {
    headers['anthropic-version'] = '2026-10-21'
    if (options.apiKey) headers['x-api-key'] = options.apiKey
    return { url: anthropicChatUrl(options), body: JSON.stringify(request) }
  }, 'manual') // Preserve HTTP 3xx without forwarding the API key to a redirect target.
  await io.read(state.dispatch, state.noteUsage)
  return state.finish()
}

module.exports = { chatAnthropicStream, bindAnthropicMessage }
