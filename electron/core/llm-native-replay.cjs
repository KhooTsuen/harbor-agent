const { createHash } = require('node:crypto')

const byResult = new WeakMap()
const byMessage = new WeakMap()

function nativeScope(protocol, url, { provider, model, apiKey }) {
  return createHash('sha256').update(JSON.stringify([
    protocol, url, model, provider?.id, provider?.kind, provider?.credentialRef, apiKey,
  ])).digest('hex')
}

function rememberNative(result, protocol, scope, payload) {
  byResult.set(result, { protocol, scope, payload })
}

function bindNativeMessage(result, message) {
  const state = byResult.get(result)
  if (state) byMessage.set(message, state)
  return message
}

function putNativeState(message, state) {
  byMessage.set(message, state)
  return message
}

function nativeState(message, protocol, scope) {
  const state = byMessage.get(message)
  return state?.protocol === protocol && state.scope === scope ? state.payload : undefined
}

module.exports = { nativeScope, rememberNative, bindNativeMessage, putNativeState, nativeState, stateForMessage: (message) => byMessage.get(message) }
