const { createHash } = require('node:crypto')
const { stateForMessage, putNativeState } = require('./llm-native-replay.cjs')
const { isResponsesPath } = require('./llm-responses-body.cjs')
const { responseReplayScope } = require('./llm-responses-replay.cjs')
const { isGeminiPath } = require('./llm-gemini-request.cjs')
const { geminiReplayScope } = require('./llm-gemini-replay.cjs')
const { isAnthropicPath, anthropicThinkingOf } = require('./llm-anthropic-body.cjs')
const { anthropicReplayScope } = require('./llm-anthropic-replay.cjs')
const { replayOwner, defaultStore, MAX_PLAIN_BYTES } = require('./task-native-replay-store.cjs')

const MAX_BATCHES = 12
const MAX_CALLS = 64
const userDigest = ({ content }) => createHash('sha256').update(JSON.stringify(content ?? '')).digest('hex')

function scopeFor(options) {
  if (isResponsesPath(options.chatPath)) return ['responses', responseReplayScope(options)]
  if (isGeminiPath(options.chatPath)) return ['gemini', geminiReplayScope(options)]
  if (isAnthropicPath(options.chatPath)) return ['anthropic', anthropicReplayScope(options, anthropicThinkingOf(options))]
  return []
}

function validBatch(batch) {
  const { state, outputs } = batch ?? {}
  const { protocol, scope, payload } = state ?? {}
  const calls = payload?.calls
  if (!/^[a-f0-9]{64}$/.test(scope) || typeof payload?.content !== 'string' || !Array.isArray(calls) ||
      !Array.isArray(outputs) || calls.length === 0 || calls.length > MAX_CALLS || calls.length !== outputs.length) return false
  if (protocol === 'responses' && !Array.isArray(payload.entries)) return false
  if (protocol === 'gemini' && !Array.isArray(payload.parts)) return false
  if (protocol === 'anthropic' && !Array.isArray(payload.blocks)) return false
  if (!['responses', 'gemini', 'anthropic'].includes(protocol)) return false
  const ids = new Set()
  for (let i = 0; i < calls.length; i++) {
    const { id, name, args } = calls[i] ?? {}
    if (typeof id !== 'string' || !id || ids.has(id) || typeof name !== 'string' || !name ||
        typeof args !== 'string' || typeof outputs[i] !== 'string') return false
    ids.add(id)
  }
  return true
}

function materialize({ state, outputs }) {
  const { calls, content } = state.payload
  const assistant = putNativeState({ role: 'assistant', content, tool_calls: calls.map(({ id, name, args }) => ({
    id, type: 'function', function: { name, arguments: args },
  })) }, state)
  return [assistant, ...calls.map(({ id }, i) => ({ role: 'tool', tool_call_id: id, content: outputs[i] }))]
}

function batchAfter(messages, index) {
  const assistant = messages[index]
  const state = stateForMessage(assistant)
  const calls = state?.payload?.calls
  if (!calls?.length || assistant?.tool_calls?.length !== calls.length) return undefined
  const results = new Map()
  for (let i = index + 1; messages[i]?.role === 'tool'; i++) {
    const { tool_call_id: id, content } = messages[i]
    if (results.has(id)) return undefined
    results.set(id, content)
  }
  if (results.size !== calls.length) return undefined
  const batch = { state, outputs: calls.map(({ id }) => results.get(id)) }
  return validBatch(batch) ? batch : undefined
}

function createTaskReplay(options, messages, store = defaultStore()) {
  const owner = replayOwner(options)
  if (!owner) return undefined
  const saved = options.resumed === true ? store.read(owner) : undefined
  const initialUser = messages.findLast(({ role }) => role === 'user')
  if (!initialUser || options.temporary === true) return undefined
  const initialDigest = userDigest(initialUser)
  const savedBatches = saved?.batches
  const anchors = new Map(messages.slice(0, messages.indexOf(initialUser)).filter(({ role }) => role === 'user')
    .map((message) => [userDigest(message), message]))
  const trustworthy = Array.isArray(savedBatches) && savedBatches.length > 0 && savedBatches.length <= MAX_BATCHES &&
    savedBatches.every((batch) => validBatch(batch) && anchors.has(batch.anchor) &&
      batch.state.scope === savedBatches[0].state.scope && batch.state.protocol === savedBatches[0].state.protocol)
  let restored = trustworthy ? savedBatches : []
  let checkpoint = restored
  let overLimit = false
  return {
    apply(prepared, route) {
      try {
        if (!restored.length) return prepared
        const [protocol, scope] = scopeFor(route)
        if (restored[0].state.scope !== scope || restored[0].state.protocol !== protocol) return prepared
        const insert = new Map()
        let previousIndex = -1
        for (const batch of restored) {
          const index = messages.indexOf(anchors.get(batch.anchor))
          if (index < 0 || index < previousIndex || prepared[index]?.role !== 'user') return prepared
          previousIndex = index
          if (!insert.has(index)) insert.set(index, [])
          insert.get(index).push(...materialize(batch))
        }
        return prepared.flatMap((message, index) => [message, ...(insert.get(index) ?? [])])
      } catch { return prepared }
    },
    rejected() {
      restored = []
      checkpoint = []
      store.clear(owner)
    },
    commit(messages, assistantIndex, aborted) {
      if (aborted || overLimit) return
      const batch = batchAfter(messages, assistantIndex)
      if (!batch || (checkpoint.length && (checkpoint[0].state.scope !== batch.state.scope ||
          checkpoint[0].state.protocol !== batch.state.protocol))) {
        // A missing batch or route change makes the current native chain incomplete.
        overLimit = true
        store.clear(owner)
        return
      }
      checkpoint = [...checkpoint, { ...batch, anchor: initialDigest }]
      const value = { batches: checkpoint }
      if (checkpoint.length > MAX_BATCHES || Buffer.byteLength(JSON.stringify(value)) > MAX_PLAIN_BYTES - 1024) {
        overLimit = true
        store.clear(owner)
        return
      }
      if (!store.write(owner, value)) store.clear(owner)
    },
  }
}

module.exports = { createTaskReplay }
