/** Ollama REST 请求：使用 Harbor 的 Chat 消息和工具定义。 */
const { buildUrl } = require('./llm-body.cjs')
const { parseModelCatalog } = require('./model-list-metadata.cjs')

/** 只匹配 /api/chat；允许反向代理的普通路径前缀，例如 /tenant/ollama/api/chat。 */
function isOllamaPath(chatPath) {
  if (typeof chatPath !== 'string' || !chatPath.startsWith('/') || !chatPath.endsWith('/api/chat')) return false
  return chatPath.slice(1).split('/').every((part) => part && !/[^\w.~-]/.test(part) && part !== '.' && part !== '..')
}

function ollamaUrl(baseUrl, chatPath, endpoint) {
  if (!isOllamaPath(chatPath)) throw new TypeError('Ollama 聊天端点必须是 /api/chat 或带代理前缀的 /api/chat')
  let base
  try { base = new URL(baseUrl) } catch { throw new TypeError('Ollama 接口地址不是合法 URL') }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || /[?#]/.test(base.href)) {
    throw new TypeError('Ollama 接口地址需要不含认证信息、查询或片段的 HTTP(S) URL')
  }
  return buildUrl(base.href, chatPath.slice(0, -4) + endpoint)
}

function headersFor(apiKey, accept) {
  return { Accept: accept, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) }
}

/** GET 请求描述。调用方合并 signal 并读取受限响应体。 */
function ollamaModelsRequest(baseUrl, chatPath = '/api/chat', apiKey) {
  return {
    url: ollamaUrl(baseUrl, chatPath, 'tags'), method: 'GET',
    headers: headersFor(apiKey, 'application/json'), redirect: /** @type {const} */ ('error'),
  }
}

/** 接受已解析的 /api/tags JSON。标签清单不提供 Harbor 的能力标记。 */
function parseOllamaCatalog(raw) {
  const rows = Array.isArray(raw?.models) ? raw.models : []
  const id = (value) => typeof value === 'string' && value.trim() ? value.trim() : null
  return parseModelCatalog(rows.map((row) => id(row?.model) ?? id(row?.name)).filter(Boolean))
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonblank = (value) => typeof value === 'string' && Boolean(value.trim())

/** @param {{baseUrl: string, chatPath?: string, apiKey?: string, model: string}} options */
function ollamaShowRequest({ baseUrl, chatPath = '/api/chat', apiKey, model }) {
  if (!nonblank(model)) throw new TypeError('Ollama 需要模型名称')
  return {
    url: ollamaUrl(baseUrl, chatPath, 'show'), method: 'POST', redirect: /** @type {const} */ ('error'),
    headers: { ...headersFor(apiKey, 'application/json'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  }
}

/** @param {{baseUrl: string, chatPath?: string, apiKey?: string}} options */
function ollamaPsRequest({ baseUrl, chatPath = '/api/chat', apiKey }) {
  return {
    url: ollamaUrl(baseUrl, chatPath, 'ps'), method: 'GET', redirect: /** @type {const} */ ('error'),
    headers: headersFor(apiKey, 'application/json'),
  }
}

/** 只匹配原样 ID；不补标签、不按 digest 合并。缺失或冲突的重复行保持未知。 */
function parseOllamaRunningContexts(raw) {
  /** @type {Map<string, number | undefined>} */
  const contexts = new Map()
  if (!isObject(raw) || Object.hasOwn(raw, 'error') || !Array.isArray(raw.models)) return contexts
  const modelId = (value) => nonblank(value) && value === value.trim() ? value : undefined
  for (const row of raw.models) {
    if (!isObject(row)) continue
    const model = modelId(row.model), name = modelId(row.name)
    if (model && name && model !== name) {
      contexts.set(model, undefined)
      contexts.set(name, undefined)
      continue
    }
    const id = row.model == null ? name : model
    if (!id) continue
    const value = row.context_length
    const length = Number.isSafeInteger(value) && value > 0 ? value : undefined
    contexts.set(id, !contexts.has(id) || contexts.get(id) === length ? length : undefined)
  }
  return contexts
}

/** @returns {import('./model-list-metadata.cjs').ModelMetadata | undefined} */
function parseOllamaModelDetails(raw) {
  if (!isObject(raw) || Object.hasOwn(raw, 'error')) return undefined
  /** @type {import('./model-list-metadata.cjs').ModelMetadata} */
  const metadata = {}
  const capabilities = raw.capabilities
  if (Array.isArray(capabilities) && capabilities.length && capabilities.every(nonblank)) {
    if (capabilities.includes('completion')) {
      metadata.kind = 'chat'
      metadata.streaming = true // /api/chat 对 completion 模型提供 NDJSON 流。
    } else {
      // audio 是输入能力，speech 才表示音频输出。多个非对话用途同时声明时保留未知。
      /** @type {import('./model-list-metadata.cjs').ModelKind[]} */
      const kinds = []
      if (capabilities.includes('embedding')) kinds.push('embedding')
      if (capabilities.includes('image')) kinds.push('image_generation')
      if (capabilities.includes('speech')) kinds.push('audio')
      if (kinds.length === 1) metadata.kind = kinds[0]
    }
    if (metadata.kind || capabilities.includes('tools')) metadata.tool_call = capabilities.includes('tools')
    if (metadata.kind || capabilities.includes('vision')) metadata.vision = capabilities.includes('vision')
  }
  const info = raw.model_info
  if (isObject(info)) {
    const architecture = info['general.architecture']
    // 官方示例使用架构字段；旧实现省略架构时，只接受唯一的同级上下文键。
    const keys = nonblank(architecture) ? [`${architecture}.context_length`]
      : Object.keys(info).filter((key) => /^[\w-]+\.context_length$/.test(key))
    const context = keys.length === 1 && Object.hasOwn(info, keys[0]) ? info[keys[0]] : undefined
    if (Number.isSafeInteger(context) && context > 0) metadata.context_window = context
  }
  // parameters 中的 num_ctx、num_predict 是运行设置，不能用作模型上限。
  return Object.keys(metadata).length ? metadata : undefined
}

function contentParts(value, role) {
  if (typeof value === 'string') return { content: value }
  if (!Array.isArray(value)) throw new TypeError('Ollama 消息内容需要字符串或 Chat 内容数组')
  const text = [], images = []
  for (const part of value) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      text.push(part.text)
      continue
    }
    if (part?.type === 'image_url' && role === 'user' && typeof part.image_url?.url === 'string') {
      // 原生 REST 只接受图片字节；不访问远程 URL 或本地文件。
      const url = part.image_url.url
      const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url)
      if (!match || match[0] !== url || match[1].length % 4 !== 0) {
        throw new TypeError('Ollama 图片需要 base64 图像 data URL')
      }
      images.push(match[1])
      continue
    }
    throw new TypeError('Ollama 消息包含不支持的内容类型')
  }
  return { content: text.join('\n'), ...(images.length ? { images } : {}) }
}

function argumentObject(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return isObject(value) ? value : null
}

function convertMessages(messages) {
  if (!Array.isArray(messages)) throw new TypeError('Ollama messages 需要 Chat 消息数组')
  const converted = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const role = message?.role === 'developer' ? 'system' : message?.role
    if (role === 'tool') {
      // 没有紧邻的助手调用，保留历史文本供参考。
      converted.push({ role: 'user', content: `[未配对的历史工具输出，仅供参考] ${contentParts(message.content, 'tool').content}` })
      continue
    }
    if (!['system', 'user', 'assistant'].includes(role)) throw new TypeError('Ollama 不支持此消息角色')
    const calls = role === 'assistant' ? message.tool_calls : undefined
    if (calls !== undefined && !Array.isArray(calls)) throw new TypeError('Ollama tool_calls 需要函数调用数组')
    const turn = { role, ...contentParts(calls?.length && message.content == null ? '' : message.content, role) }
    converted.push(turn)
    if (role !== 'assistant') continue
    const thinking = message.thinking ?? message.reasoning_content ?? message.reasoning
    if (typeof thinking === 'string' && thinking) Object.assign(turn, { thinking })
    if (!calls?.length) continue

    // Ollama 用工具名关联结果。同名调用可重复，因此先用 Harbor ID 配对，再按调用顺序发送结果。
    const results = new Map(), duplicateResults = new Set(), toolCalls = [], matchedResults = []
    let end = i + 1
    for (; messages[end]?.role === 'tool'; end++) {
      const item = messages[end]
      if (results.has(item.tool_call_id)) duplicateResults.add(item.tool_call_id)
      results.set(item.tool_call_id, item)
    }
    const seenIds = new Set(), duplicateCalls = new Set()
    for (const call of calls) {
      if (seenIds.has(call?.id)) duplicateCalls.add(call?.id)
      seenIds.add(call?.id)
    }
    for (const call of calls) {
      const id = call?.id
      const name = call?.function?.name
      const args = argumentObject(call?.function?.arguments)
      if (call?.type === 'function' && nonblank(id) && nonblank(name) && args && results.has(id) &&
          !duplicateCalls.has(id) && !duplicateResults.has(id)) {
        toolCalls.push({ type: 'function', function: { index: toolCalls.length, name, arguments: args } })
        const item = results.get(id)
        matchedResults.push({ role: 'tool', tool_name: name, content: contentParts(item.content, 'tool').content })
        results.delete(id)
      } else {
        turn.content += `\n[未配对或格式无效的历史工具调用，仅供参考] ${JSON.stringify({ name, arguments: call?.function?.arguments })}`
      }
    }
    if (toolCalls.length) Object.assign(turn, { tool_calls: toolCalls })
    for (const result of matchedResults) converted.push(result)
    for (let j = i + 1; j < end; j++) {
      const item = messages[j]
      if (results.has(item.tool_call_id)) {
        converted.push({ role: 'user', content: `[未配对的历史工具输出，仅供参考] ${contentParts(item.content, 'tool').content}` })
      }
    }
    i = end - 1
  }
  return converted
}

function ollamaChatRequest(options) {
  const { baseUrl, chatPath = '/api/chat', apiKey, model, messages, tools = [], temperature, topP, maxTokens, think } = options
  if (!nonblank(model)) throw new TypeError('Ollama 需要模型名称')
  if (!Array.isArray(tools)) throw new TypeError('Ollama tools 需要 Chat 工具数组')
  const definitions = Array.from(tools, (tool) => {
    if (tool?.type !== 'function' || !nonblank(tool.function?.name)) throw new TypeError('Ollama 只支持 function 工具')
    const { name, description, parameters = { type: 'object' } } = tool.function
    if (!isObject(parameters)) throw new TypeError('Ollama 工具参数定义需要 JSON Schema 对象')
    return { type: 'function', function: { name, description, parameters } }
  })
  const modelOptions = {
    ...(Number.isFinite(temperature) ? { temperature } : {}),
    ...(Number.isFinite(topP) ? { top_p: topP } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { num_predict: maxTokens } : {}),
  }
  const body = {
    model, messages: convertMessages(messages), stream: true,
    ...(definitions.length ? { tools: definitions } : {}),
    ...(Object.keys(modelOptions).length ? { options: modelOptions } : {}),
    // 思考等级是模型定义的值，只有显式传入 Ollama 的 think 参数才覆盖默认值。
    ...(typeof think === 'boolean' || nonblank(think) ? { think } : {}),
  }
  return {
    url: ollamaUrl(baseUrl, chatPath, 'chat'),
    headers: { ...headersFor(apiKey, 'application/x-ndjson'), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }
}

module.exports = {
  isOllamaPath, ollamaModelsRequest, parseOllamaCatalog, ollamaChatRequest,
  ollamaShowRequest, parseOllamaModelDetails, isObject, nonblank,
  ollamaPsRequest, parseOllamaRunningContexts,
}
