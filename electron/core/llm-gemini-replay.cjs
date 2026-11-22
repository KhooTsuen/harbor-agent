const { geminiChatUrl } = require('./llm-gemini-request.cjs')
const { nativeScope, rememberNative, bindNativeMessage, nativeState } = require('./llm-native-replay.cjs')

const protocol = 'gemini'
const geminiReplayScope = (options) => nativeScope(protocol, geminiChatUrl(options), options)

function rememberGeminiTurn(result, options, parts) {
  if (!result.toolCalls.length) return
  rememberNative(result, protocol, geminiReplayScope(options), {
    parts, content: result.content,
    calls: result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args })),
  })
}

function geminiReplay(message, options, calls) {
  const turn = nativeState(message, protocol, geminiReplayScope(options))
  if (!turn || turn.content !== (message.content ?? '') || calls.length !== turn.calls.length) return undefined
  if (!calls.every(({ id, name, rawArgs }, i) => {
    const original = turn.calls[i]
    return id === original.id && name === original.name && rawArgs === original.args
  })) return undefined
  return structuredClone(turn.parts)
}

module.exports = { rememberGeminiTurn, bindGeminiMessage: bindNativeMessage, geminiReplay, geminiReplayScope }
