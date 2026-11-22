/** Gemini Developer API streamGenerateContent via SSE. */
const { randomUUID } = require('node:crypto')
const { createSseTransport, abortError } = require('./llm-stream-sse.cjs')
const { buildGeminiBody, isObject, isFunctionName } = require('./llm-gemini-body.cjs')
const { geminiChatUrl, isGeminiPath, geminiModelsRequest, parseGeminiCatalog } = require('./llm-gemini-request.cjs')
const { rememberGeminiTurn, bindGeminiMessage } = require('./llm-gemini-replay.cjs')

const COUNTS = ['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount', 'cachedContentTokenCount',
  'thoughtsTokenCount', 'toolUsePromptTokenCount']
const FILTERED = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'MODEL_ARMOR'])
const MAX_REPLAY_BYTES = 1024 * 1024

function createGeminiResult(options, reportUsage, startedAt) {
  const counts = {}, calls = [], ids = new Set(), parts = []
  let content = '', reasoning = '', ttftMs = null, usage = null, stopReason = null, done = false, replayBytes = 0
  const touch = () => { ttftMs ??= Date.now() - startedAt }

  function noteUsage(raw) {
    if (!isObject(raw)) return
    let updated = false
    for (const field of COUNTS) {
      if (!Number.isSafeInteger(raw[field]) || raw[field] < 0) continue
      counts[field] = raw[field]
      updated = true
    }
    if (!updated) return
    const { promptTokenCount: prompt = 0, candidatesTokenCount: output = 0, toolUsePromptTokenCount: toolPrompt = 0,
      thoughtsTokenCount: thoughts, cachedContentTokenCount: cached, totalTokenCount: total } = counts
    const inputTokens = prompt + toolPrompt
    const outputTokens = output + (thoughts ?? 0)
    usage = {
      prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: total ?? inputTokens + outputTokens,
      ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
      ...(thoughts === undefined ? {} : { completion_tokens_details: { reasoning_tokens: thoughts } }),
    }
    reportUsage(usage)
  }

  function collectCall(call) {
    if (!isFunctionName(call?.name) || (call.args !== undefined && !isObject(call.args)) ||
        (call.id !== undefined && (typeof call.id !== 'string' || !call.id)) ||
        call.willContinue === true || call.partialArgs?.length) {
      throw new Error('Gemini 函数调用参数不完整或无效')
    }
    const id = call.id ?? `gemini_${randomUUID()}`
    if (ids.has(id)) throw new Error('Gemini 函数调用 ID 重复')
    ids.add(id)
    calls.push({ id, name: call.name, arguments: JSON.stringify(call.args ?? {}) })
    touch()
  }

  function consumePart(part) {
    if (!isObject(part)) throw new Error('Gemini 内容部件格式无效')
    if (part.functionCall !== undefined) collectCall(part.functionCall)
    if (typeof part.text === 'string' && part.text) {
      touch()
      if (part.thought === true) {
        reasoning += part.text
        options.onReasoning?.(part.text)
      } else {
        content += part.text
        options.onContent?.(part.text)
      }
    }
    replayBytes += Buffer.byteLength(JSON.stringify(part))
    if (replayBytes <= MAX_REPLAY_BYTES) parts.push(part)
  }

  function dispatch(data, eventName) {
    if (options.signal?.aborted) throw abortError()
    // Google sends terminal finishReason and closes the stream. Accept a proxy's delimiter too.
    if (data === '[DONE]' && eventName !== 'error') { done = true; return true }
    let event
    try { event = JSON.parse(data) } catch { throw new Error('Gemini SSE 事件格式无效') }
    if (!isObject(event)) throw new Error('Gemini SSE 事件格式无效')
    noteUsage(event.usageMetadata)
    if (event.error || eventName === 'error') {
      const code = event.error?.code
      const error = new Error('Gemini 上游返回流式错误')
      if (Number.isSafeInteger(code) && code >= 400 && code <= 599) throw Object.assign(error, { status: code })
      throw error
    }
    const blocked = event.promptFeedback?.blockReason
    if (typeof blocked === 'string' && blocked && blocked !== 'BLOCK_REASON_UNSPECIFIED') {
      stopReason = 'SAFETY'
      return false
    }
    const candidates = event.candidates
    if (candidates === undefined) return false
    if (!Array.isArray(candidates)) throw new Error('Gemini 候选回复格式无效')
    const candidate = candidates.find((item) => item?.index === 0) ?? candidates[0]
    if (!candidate || (candidate.index !== undefined && candidate.index !== 0)) return false
    const previousStop = stopReason
    const chunkParts = candidate.content?.parts
    if (chunkParts !== undefined) {
      if (!Array.isArray(chunkParts)) throw new Error('Gemini 内容部件格式无效')
      if (previousStop && chunkParts.length) throw new Error('Gemini 流结束后收到额外内容')
      for (const part of chunkParts) consumePart(part)
    }
    const reason = candidate.finishReason
    if (typeof reason === 'string' && reason && reason !== 'FINISH_REASON_UNSPECIFIED') {
      if (previousStop && previousStop !== reason) throw new Error('Gemini 流结束原因冲突')
      stopReason = reason
    }
    return false
  }

  function finish() {
    if (options.signal?.aborted) throw abortError()
    const sawDone = done || stopReason !== null
    // An EOF or length/safety cutoff never authorizes a pending tool call.
    const toolCalls = stopReason === 'STOP' ? calls : []
    let finishReason = null
    if (toolCalls.length) finishReason = 'tool_calls'
    else if (stopReason === 'MAX_TOKENS') finishReason = 'length'
    else if (FILTERED.has(stopReason)) finishReason = 'content_filter'
    else if (stopReason && stopReason !== 'STOP') throw new Error('Gemini 流以异常原因结束')
    else if (sawDone) finishReason = 'stop'
    if (!content && !reasoning && !toolCalls.length && !['length', 'content_filter'].includes(finishReason)) {
      throw new Error(sawDone ? 'Gemini 没有返回任何内容' : 'Gemini 流已截断：未收到结束原因')
    }
    const result = { content, reasoning, toolCalls, usage, finishReason, sawDone, ttftMs, latencyMs: Date.now() - startedAt }
    if (replayBytes <= MAX_REPLAY_BYTES) rememberGeminiTurn(result, options, parts)
    if (toolCalls.length) options.onToolCalls?.(toolCalls)
    if (usage) options.onUsage?.(usage)
    return result
  }
  return { dispatch, noteUsage, finish }
}

async function chatGeminiStream(options, reportUsage = (_usage) => {}) {
  const state = createGeminiResult(options, reportUsage, Date.now())
  const io = createSseTransport(options, 'Gemini', (headers) => {
    if (options.apiKey) headers['x-goog-api-key'] = options.apiKey
    return { url: geminiChatUrl(options), body: JSON.stringify(buildGeminiBody(options)) }
  }, 'manual')
  await io.read(state.dispatch, state.noteUsage)
  return state.finish()
}

module.exports = { chatGeminiStream, isGeminiPath, geminiModelsRequest, parseGeminiCatalog, bindGeminiMessage }
