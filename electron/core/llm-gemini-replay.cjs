const { createHash } = require('node:crypto')
const { geminiChatUrl } = require('./llm-gemini-request.cjs')

const byResult = new WeakMap()
const byMessage = new WeakMap()

function scopeOf(options) {
  return createHash('sha256').update(JSON.stringify([
    geminiChatUrl(options), options.provider?.id, options.provider?.credentialRef, options.apiKey,
  ])).digest('hex')
}

function rememberGeminiTurn(result, options, parts) {
  if (!result.toolCalls.length) return
  byResult.set(result, {
    scope: scopeOf(options), parts, content: result.content,
    calls: result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args })),
  })
}

function bindGeminiMessage(result, message) {
  const turn = byResult.get(result)
  if (turn) byMessage.set(message, turn)
  return message
}

function geminiReplay(message, options, calls) {
  const turn = byMessage.get(message)
  if (!turn || turn.scope !== scopeOf(options) || turn.content !== (message.content ?? '') ||
      calls.length !== turn.calls.length) return undefined
  if (!calls.every(({ id, name, rawArgs }, i) => {
    const original = turn.calls[i]
    return id === original.id && name === original.name && rawArgs === original.args
  })) return undefined
  return turn.parts
}

module.exports = { rememberGeminiTurn, bindGeminiMessage, geminiReplay }
