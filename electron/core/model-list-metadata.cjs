/* 只投影模型清单中可识别的元数据，未知字段不输出。 */

/** @typedef {'chat'|'embedding'|'rerank'|'image_generation'|'audio'|'other'} ModelKind */
/** @typedef {{kind?: ModelKind, tool_call?: boolean, vision?: boolean, streaming?: boolean, context_window?: number, max_output?: number, ollama_runtime_context?: { context_length: number, sampled_at: number }}} ModelMetadata */

/** @type {ModelKind[]} */
const NON_CHAT_KINDS = ['embedding', 'rerank', 'image_generation', 'audio']
/** @type {ModelKind[]} */
const MODEL_KINDS = ['chat', ...NON_CHAT_KINDS, 'other']
const CAPABILITIES = /** @type {const} */ (['tool_call', 'vision', 'streaming'])

function own(item, key) {
  return item && typeof item === 'object' && !Array.isArray(item) && Object.hasOwn(item, key) ? item[key] : undefined
}

function positiveInteger(...values) {
  return values.find((value) => Number.isSafeInteger(value) && value > 0)
}

function isNonChatModel(kind) {
  return NON_CHAT_KINDS.includes(kind)
}

function pickKind(item, output, hasToolSignal) {
  const kinds = new Set(['kind', 'model_type', 'type'].map((key) => own(item, key)).filter((value) => MODEL_KINDS.includes(value)))
  if (kinds.size > 1) return undefined
  if (kinds.size === 1) return kinds.values().next().value
  // OpenRouter architecture.output_modalities：只认明确的单一生成输出。混合模态、文本
  // 和参数表都不足以确定模型用途。有工具信号时保留对话探测机会。
  if (hasToolSignal || !Array.isArray(output) || output.length !== 1) return undefined
  if (output[0] === 'image') return 'image_generation'
  if (output[0] === 'audio') return 'audio'
  return undefined
}

/** @returns {ModelMetadata} */
function pickMetadata(item) {
  const architecture = own(item, 'architecture')
  const input = own(architecture, 'input_modalities')
  const output = own(architecture, 'output_modalities')
  const parameters = own(item, 'supported_parameters')
  const tools = Array.isArray(parameters) && (parameters.includes('tools') || parameters.includes('tool_choice'))
  /** @type {ModelMetadata} */
  const metadata = {}
  const kind = pickKind(item, output, tools || own(item, 'tool_call') === true)
  const contextWindow = positiveInteger(own(item, 'context_window'), own(item, 'context_length'))
  // OpenRouter GET /models 模型结构：https://openrouter.ai/docs/api/api-reference/models/get-models
  const maxOutput = positiveInteger(own(item, 'max_output'), own(own(item, 'top_provider'), 'max_completion_tokens'))
  if (kind !== undefined) metadata.kind = kind
  if (contextWindow !== undefined) metadata.context_window = contextWindow
  if (maxOutput !== undefined) metadata.max_output = maxOutput
  for (const key of CAPABILITIES) {
    const value = own(item, key)
    if (typeof value === 'boolean') metadata[key] = value
  }
  if (metadata.tool_call === undefined && tools) metadata.tool_call = true
  if (metadata.vision === undefined && Array.isArray(input) && input.includes('image')) metadata.vision = true
  if (metadata.streaming === undefined && Array.isArray(parameters) && parameters.includes('stream')) metadata.streaming = true
  return metadata
}

/** 去重后的模型 ID 保持老格式；重复行逐字段合并，冲突字段保留未知。 */
function parseModelCatalog(data) {
  const entries = own(data, 'data')
  const raw = Array.isArray(entries) ? entries : Array.isArray(data) ? data : []
  const ids = new Set()
  const facts = new Map()
  for (const item of raw) {
    const rawId = typeof item === 'string' ? item : own(item, 'id')
    if (typeof rawId !== 'string' || !rawId.trim()) continue
    const id = rawId.trim()
    ids.add(id)
    // ID 仍列出，但不会把保留键写入跨 IPC 的字典。
    if (id === 'prototype' || Object.hasOwn(Object.prototype, id)) continue
    for (const [key, value] of Object.entries(pickMetadata(item))) {
      if (!facts.has(id)) facts.set(id, new Map())
      const fields = facts.get(id)
      if (!fields.has(key)) fields.set(key, value)
      else if (fields.get(key) !== value) fields.set(key, undefined)
    }
  }
  const models = [...ids].sort((a, b) => a.localeCompare(b))
  /** @type {Record<string, ModelMetadata>} */
  const metadata = {}
  for (const id of models) {
    const fields = facts.get(id)
    if (!fields) continue
    const entry = Object.fromEntries([...fields].filter(([, value]) => value !== undefined))
    if (Object.keys(entry).length) metadata[id] = entry
  }
  return Object.keys(metadata).length ? { models, metadata } : { models }
}

module.exports = { parseModelCatalog, isNonChatModel }
