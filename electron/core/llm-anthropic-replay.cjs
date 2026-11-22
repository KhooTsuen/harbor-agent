const { createHash } = require('node:crypto')
const { buildUrl } = require('./llm-body.cjs')
const { nativeScope, rememberNative, bindNativeMessage, nativeState } = require('./llm-native-replay.cjs')

const protocol = 'anthropic'

function anthropicChatUrl({ baseUrl, chatPath }) {
  return buildUrl(baseUrl, chatPath || '/messages')
}

function anthropicReplayScope({ provider, model, apiKey, baseUrl, chatPath }, thinking) {
  if (!thinking || typeof provider?.id !== 'string' || !provider.id) return undefined
  const route = nativeScope(protocol, anthropicChatUrl({ baseUrl, chatPath }), { provider, model, apiKey })
  return createHash('sha256').update(JSON.stringify([route, thinking])).digest('hex')
}

function rememberAnthropicTurn(result, scope, blocks) {
  if (!scope || !blocks) return
  const calls = result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args }))
  rememberNative(result, protocol, scope, { blocks, content: result.content, calls })
}

function replayAnthropicTurn(message, scope, calls, results) {
  const turn = nativeState(message, protocol, scope)
  if (!turn || turn.content !== (message.content ?? '') ||
      calls.length !== turn.calls.length || results.length !== calls.length ||
      results.some(({ block }) => !block)) return undefined
  if (!calls.every(({ call, block }, index) => {
    const original = turn.calls[index]
    return block?.type === 'tool_use' && block.id === original.id && block.name === original.name &&
      call.function.arguments === original.args
  })) return undefined
  // The caller can modify a built request body without changing the private snapshot.
  return structuredClone(turn.blocks)
}

module.exports = { anthropicChatUrl, anthropicReplayScope, rememberAnthropicTurn, bindAnthropicMessage: bindNativeMessage, replayAnthropicTurn }
