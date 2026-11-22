const { buildUrl } = require('./llm-body.cjs')
const { nativeScope, rememberNative, bindNativeMessage, nativeState } = require('./llm-native-replay.cjs')

const protocol = 'responses'
const MAX_REPLAY_BYTES = 1024 * 1024
const responseReplayScope = (options) => nativeScope(protocol, buildUrl(options.baseUrl, options.chatPath), options)

function rememberResponse(result, options, output) {
  if (!result.toolCalls.length || !Array.isArray(output)) return
  const calls = result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args }))
  const entries = []
  let callIndex = 0
  for (const item of output) {
    if (item.type === 'function_call') {
      const call = calls[callIndex++]
      if (!call || item.call_id !== call.id || item.name !== call.name || typeof item.id !== 'string' || !item.id) return
      entries.push({ ...item, arguments: call.args })
    } else if (item.type === 'reasoning') {
      if (typeof item.id !== 'string' || !item.id || typeof item.encrypted_content !== 'string' || !item.encrypted_content) return
      entries.push({ ...item, summary: item.summary ?? [] })
    } else if (item.type === 'message' && item.role === 'assistant') {
      entries.push(item)
    } else {
      return
    }
  }
  if (callIndex !== calls.length || Buffer.byteLength(JSON.stringify(entries)) > MAX_REPLAY_BYTES) return
  rememberNative(result, protocol, responseReplayScope(options), { entries, calls, content: result.content })
}

function replayForMessage(message, options, complete) {
  if (!complete) return undefined
  const replay = nativeState(message, protocol, responseReplayScope(options))
  if (!replay || replay.content !== (message.content ?? '') || replay.calls.length !== message.tool_calls.length ||
      !replay.calls.every(({ id, name, args }, i) => {
        const call = message.tool_calls[i]
        return call.id === id && call.function.name === name && call.function.arguments === args
      })) return undefined
  return structuredClone(replay.entries)
}

module.exports = { rememberResponse, bindResponseMessage: bindNativeMessage, replayForMessage, responseReplayScope }
