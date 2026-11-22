const { randomUUID } = require('node:crypto')
const { isObject, isFunctionName } = require('./llm-gemini-body.cjs')

const MAX_ARGUMENT_BYTES = 1024 * 1024
const MAX_PATH_DEPTH = 64
const VALUE_FIELDS = ['stringValue', 'numberValue', 'boolValue', 'nullValue']
const DOT_MEMBER = /\.([A-Za-z_\u0080-\u{10ffff}][A-Za-z0-9_\u0080-\u{10ffff}]*)/uy
const BRACKET_MEMBER = /\[\s*(?:(0|[1-9][0-9]*)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\]/y

function invalid() {
  throw new Error('Gemini 函数调用参数不完整或无效')
}

// PartialArg uses a singular RFC 9535 path. Query selectors cannot identify an output slot.
function parsePath(path) {
  if (typeof path !== 'string' || path[0] !== '$') invalid()
  const keys = []
  for (let offset = 1; offset < path.length;) {
    DOT_MEMBER.lastIndex = BRACKET_MEMBER.lastIndex = offset
    const dot = DOT_MEMBER.exec(path)
    const bracket = dot ? null : BRACKET_MEMBER.exec(path)
    if (!dot && !bracket) invalid()
    let key
    if (dot) {
      key = dot[1]
    } else if (bracket[1] !== undefined) {
      key = Number(bracket[1])
      if (key >= MAX_ARGUMENT_BYTES) invalid()
    } else {
      try {
        const quoted = bracket[2] ?? bracket[3].replace(/\\'|\\.|"/g, (value) => {
          if (value === '\\"') invalid()
          if (value === "\\'") return "'"
          return value === '"' ? '\\"' : value
        })
        key = JSON.parse(`"${quoted}"`)
      } catch { invalid() }
    }
    keys.push(key)
    if (keys.length > MAX_PATH_DEPTH) invalid()
    offset += (dot ?? bracket)[0].length
  }
  if (typeof keys[0] !== 'string') invalid()
  return keys
}

function appendPartial(state, delta) {
  if (!isObject(delta) || (delta.willContinue !== undefined && typeof delta.willContinue !== 'boolean')) invalid()
  const fields = VALUE_FIELDS.filter((key) => Object.hasOwn(delta, key))
  if (fields.length !== 1) invalid()
  const [field] = fields
  const value = delta[field]
  if ((field === 'stringValue' && typeof value !== 'string') ||
      (field === 'numberValue' && !Number.isFinite(value)) ||
      (field === 'boolValue' && typeof value !== 'boolean') ||
      (field === 'nullValue' && value !== null && value !== 'NULL_VALUE' && value !== 0) ||
      (delta.willContinue === true && field !== 'stringValue')) invalid()

  const keys = parsePath(delta.jsonPath)
  let parent = state.args
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]
    const array = typeof keys[i + 1] === 'number'
    if (!Object.hasOwn(parent, key)) parent[key] = array ? [] : Object.create(null)
    const child = parent[key]
    if (array ? !Array.isArray(child) : !isObject(child)) invalid()
    parent = child
  }
  const key = keys.at(-1)
  const path = JSON.stringify(keys)
  if (Object.hasOwn(parent, key)) {
    if (!state.openPaths.has(path) || field !== 'stringValue') invalid()
    parent[key] += value
  } else {
    parent[key] = field === 'nullValue' ? null : value
  }
  if (delta.willContinue === true) state.openPaths.add(path)
  else state.openPaths.delete(path)
}

function checkArrays(value) {
  if (value === null || typeof value !== 'object') return
  const keys = Object.keys(value)
  if (Array.isArray(value) && keys.length !== value.length) invalid()
  for (const key of keys) checkArrays(value[key])
}

function createGeminiCalls() {
  const calls = [], pending = new Map(), ids = new Set()
  let anonymous, callBytes = 0, argumentBytes = 0

  function collect(part) {
    const call = part.functionCall
    if (!isObject(call) || (call.name !== undefined && !isFunctionName(call.name)) ||
        (call.id !== undefined && (typeof call.id !== 'string' || !call.id)) ||
        (call.willContinue !== undefined && typeof call.willContinue !== 'boolean') ||
        (call.partialArgs !== undefined && !Array.isArray(call.partialArgs)) ||
        (call.args !== undefined && !isObject(call.args))) invalid()

    callBytes += Buffer.byteLength(JSON.stringify(call))
    if (callBytes > MAX_ARGUMENT_BYTES) throw new Error('Gemini 函数调用参数超过总上限')

    let state = call.id === undefined ? undefined : pending.get(call.id)
    if (call.id === undefined && call.name === undefined) {
      // An identifier-free continuation is safe only with one pending call.
      if (pending.size + Number(Boolean(anonymous)) !== 1) invalid()
      state = anonymous ?? pending.values().next().value
    } else if (call.id === undefined && anonymous && call.args === undefined) {
      // A named, identifier-free fragment can continue the one anonymous call.
      state = anonymous
    }
    const fragmented = state || call.willContinue === true || call.partialArgs?.length
    let entry
    if (!state) {
      if (!call.name) invalid()
      const id = call.id ?? `gemini_${randomUUID()}`
      if (ids.has(id)) throw new Error('Gemini 函数调用 ID 重复')
      ids.add(id)
      entry = { part: { ...part }, result: { id, name: call.name } }
      calls.push(entry)
      if (fragmented) {
        state = { entry, nativeId: call.id, args: Object.create(null), openPaths: new Set() }
        if (call.id === undefined) anonymous = state
        else pending.set(call.id, state)
      }
    }

    if (state) {
      if (call.args !== undefined || (call.name !== undefined && call.name !== state.entry.result.name)) invalid()
      for (const delta of call.partialArgs ?? []) appendPartial(state, delta)
      const signature = part.thoughtSignature
      if (signature !== undefined) {
        const replay = state.entry.part
        if (typeof signature !== 'string' || (replay.thoughtSignature !== undefined && replay.thoughtSignature !== signature)) invalid()
        replay.thoughtSignature = signature
      }
      if (call.willContinue === true) return entry?.part
      if (state.openPaths.size) invalid()
      checkArrays(state.args)
      const { part: replay, result } = state.entry
      replay.functionCall = { name: result.name, ...(state.nativeId === undefined ? {} : { id: state.nativeId }), args: state.args }
      if (state.nativeId === undefined) anonymous = undefined
      else pending.delete(state.nativeId)
      complete(result, state.args)
    } else {
      complete(entry.result, call.args ?? {})
    }
    return entry?.part
  }

  function complete(result, args) {
    result.arguments = JSON.stringify(args)
    argumentBytes += Buffer.byteLength(result.arguments)
    if (argumentBytes > MAX_ARGUMENT_BYTES) throw new Error('Gemini 函数调用参数超过总上限')
  }

  function finish() {
    if (anonymous || pending.size) invalid()
    return calls.map(({ result }) => result)
  }

  return { collect, finish }
}

module.exports = { createGeminiCalls }
