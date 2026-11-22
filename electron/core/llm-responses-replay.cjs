const { createHash } = require('node:crypto')
const { buildUrl } = require('./llm-body.cjs')

const byResult = new WeakMap()
const byMessage = new WeakMap()
const MAX_ENCRYPTED_BYTES = 1024 * 1024

function scopeOf({ baseUrl, chatPath, provider, model, apiKey }) {
  return createHash('sha256').update(JSON.stringify([
    provider?.id, provider?.credentialRef, buildUrl(baseUrl, chatPath), model, apiKey,
  ])).digest('hex')
}

function rememberResponse(result, options, output) {
  if (!result.toolCalls.length || !Array.isArray(output)) return
  const entries = []
  let bytes = 0
  let beforeCall
  for (let i = output.length - 1; i >= 0; i--) {
    const item = output[i]
    if (item.type === 'function_call') beforeCall = item.call_id
    if (item.type !== 'reasoning' || typeof item.id !== 'string' || !item.id ||
        typeof item.encrypted_content !== 'string' || !item.encrypted_content) continue
    bytes += Buffer.byteLength(item.encrypted_content, 'utf8') + Buffer.byteLength(item.id, 'utf8')
    if (bytes > MAX_ENCRYPTED_BYTES) return
    entries.push({ beforeCall, item: { type: 'reasoning', id: item.id, summary: [], encrypted_content: item.encrypted_content } })
  }
  if (entries.length) byResult.set(result, { scope: scopeOf(options), entries: entries.reverse() })
}

function bindResponseMessage(result, message) {
  const replay = byResult.get(result)
  if (replay) byMessage.set(message, replay)
  return message
}

function replayForMessage(message, options, complete) {
  if (!complete) return []
  const replay = byMessage.get(message)
  return replay?.scope === scopeOf(options) ? replay.entries : []
}

module.exports = { rememberResponse, bindResponseMessage, replayForMessage }
