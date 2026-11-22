const { createHash } = require('node:crypto')
const { buildUrl } = require('./llm-body.cjs')

const byResult = new WeakMap()
const byMessage = new WeakMap()

function anthropicChatUrl({ baseUrl, chatPath }) {
  return buildUrl(baseUrl, chatPath || '/messages')
}

function anthropicReplayScope({ provider, model, apiKey, baseUrl, chatPath }, thinking) {
  if (!thinking || typeof provider?.id !== 'string' || !provider.id) return undefined
  return createHash('sha256').update(JSON.stringify([
    anthropicChatUrl({ baseUrl, chatPath }), model, provider.id, provider.kind, provider.credentialRef, apiKey, thinking,
  ])).digest('hex')
}

function rememberAnthropicTurn(result, scope, blocks) {
  if (!scope || !blocks?.some(({ type }) => type === 'thinking' || type === 'redacted_thinking')) return
  const calls = result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args }))
  byResult.set(result, { scope, blocks, content: result.content, calls })
}

function bindAnthropicMessage(result, message) {
  const turn = byResult.get(result)
  if (turn) byMessage.set(message, turn)
  return message
}

function replayAnthropicTurn(message, scope, calls, results) {
  const turn = byMessage.get(message)
  if (!turn || turn.scope !== scope || turn.content !== (message.content ?? '') ||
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

module.exports = { anthropicChatUrl, anthropicReplayScope, rememberAnthropicTurn, bindAnthropicMessage, replayAnthropicTurn }
