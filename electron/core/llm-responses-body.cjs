/** Convert Harbor's Chat history to a stateless Responses request. */
const { isReasoningModel, resolveMaxTokens } = require('./llm-body.cjs')
const { replayForMessage } = require('./llm-responses-replay.cjs')

const ROLES = new Set(['system', 'developer', 'user', 'assistant'])
const IMAGE_DETAILS = new Set(['auto', 'low', 'high', 'original'])
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function isResponsesPath(chatPath) {
  if (typeof chatPath !== 'string' || !chatPath.endsWith('/responses') || !chatPath.startsWith('/')) return false
  return chatPath.slice(1).split('/').every((part) => part && !/[^\w.~-]/.test(part) && part !== '.' && part !== '..')
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function fail(path, reason) {
  throw new TypeError(`Responses ${path}: ${reason}`)
}

function onlyKeys(value, allowed, path) {
  if (!object(value)) fail(path, '必须是对象')
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, '不支持转换此字段')
  }
}

function imageUrl(value, path) {
  onlyKeys(value, ['url', 'detail'], path)
  const { url, detail = 'auto' } = value
  if (!nonblank(url) || !/^(?:https?:\/\/|data:image\/[^;,]+;base64,)/i.test(url)) fail(path, '需要 HTTP(S) 或 base64 图像 URL')
  if (!IMAGE_DETAILS.has(detail)) fail(`${path}.detail`, '不支持此图像细节级别')
  return { type: 'input_image', image_url: url, detail }
}

function contentItems(content, role, path) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) fail(path, '需要字符串或 Chat 内容数组')
  return Array.from(content, (part, i) => {
    const at = `${path}[${i}]`
    if (part?.type === 'text') {
      onlyKeys(part, ['type', 'text'], at)
      if (typeof part.text !== 'string') fail(`${at}.text`, '需要字符串')
      return { type: 'input_text', text: part.text }
    }
    if (role === 'user' && part?.type === 'image_url') {
      onlyKeys(part, ['type', 'image_url'], at)
      return imageUrl(part.image_url, `${at}.image_url`)
    }
    fail(at, '不支持此角色的内容类型')
  })
}

function callItem(call, path) {
  onlyKeys(call, ['id', 'type', 'function'], path)
  if (call.type !== 'function' || !nonblank(call.id)) fail(path, '需要带 id 的 function 调用')
  onlyKeys(call.function, ['name', 'arguments'], `${path}.function`)
  const { name, arguments: args } = call.function
  if (!nonblank(name) || typeof args !== 'string') fail(`${path}.function`, '需要函数名和原始参数字符串')
  return { type: 'function_call', call_id: call.id, name, arguments: args }
}

function messageItem(role, content) {
  return { type: 'message', role, content }
}

function asHistory(item) {
  const { type, ...record } = item
  const label = type === 'function_call' ? '无法配对的历史工具调用' : '无法配对的历史工具输出'
  return messageItem('assistant', `[${label}；仅供参考，不代表新调用或新结果] ${JSON.stringify(record)}`)
}

function convertInput(messages, options) {
  if (!Array.isArray(messages)) fail('messages', '需要 Chat 消息数组')
  const entries = Array.from(messages, (message, i) => {
    const path = `messages[${i}]`
    const { role, content } = message ?? {}
    if (role === 'tool') {
      onlyKeys(message, ['role', 'tool_call_id', 'content'], path)
      if (!nonblank(message.tool_call_id)) fail(`${path}.tool_call_id`, '需要工具调用 id')
      return { role, output: { type: 'function_call_output', call_id: message.tool_call_id,
        output: contentItems(content, role, `${path}.content`) } }
    }
    if (!ROLES.has(role)) fail(`${path}.role`, '不支持此消息角色')
    onlyKeys(message, role === 'assistant' ? ['role', 'content', 'tool_calls'] : ['role', 'content'], path)
    const rawCalls = message.tool_calls
    if (rawCalls !== undefined && !Array.isArray(rawCalls)) fail(`${path}.tool_calls`, '需要函数调用数组')
    const calls = Array.from(rawCalls ?? [], (call, j) => callItem(call, `${path}.tool_calls[${j}]`))
    const text = calls.length > 0 && content == null ? '' : contentItems(content, role, `${path}.content`)
    return { role, calls, text, message }
  })

  const input = []
  const usedIds = new Set()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry.role === 'tool') {
      input.push(asHistory(entry.output))
      continue
    }
    if (entry.calls.length === 0 || entry.text.length > 0) input.push(messageItem(entry.role, entry.text))
    if (entry.calls.length === 0) continue

    // Only match within the same contiguous assistant/tool batch. Never infer a
    // missing result or associate an old output with a later reused call ID.
    const outputs = []
    while (entries[i + 1]?.role === 'tool') outputs.push(entries[++i].output)
    const count = (map, { call_id: id }) => map.set(id, (map.get(id) ?? 0) + 1)
    const callCounts = entry.calls.reduce(count, new Map())
    const outputCounts = outputs.reduce(count, new Map())
    const matched = new Set()
    for (const call of entry.calls) {
      const id = call.call_id
      if (callCounts.get(id) === 1 && outputCounts.get(id) === 1 && !usedIds.has(id)) matched.add(id)
    }
    // Keep protocol pairs contiguous; labeled history is context, not part of a tool round.
    const replay = replayForMessage(entry.message, options, matched.size === entry.calls.length)
    for (const call of entry.calls) {
      if (!matched.has(call.call_id)) continue
      for (const record of replay) if (record.beforeCall === call.call_id) input.push(record.item)
      input.push(call)
    }
    for (const record of replay) if (record.beforeCall === undefined) input.push(record.item)
    for (const output of outputs) if (matched.has(output.call_id)) input.push(output)
    for (const call of entry.calls) if (!matched.has(call.call_id)) input.push(asHistory(call))
    for (const output of outputs) if (!matched.has(output.call_id)) input.push(asHistory(output))
    for (const id of matched) usedIds.add(id)
  }
  return input
}

function convertTools(tools, strictNames) {
  if (!Array.isArray(tools)) fail('tools', '需要 Chat 工具数组')
  const seen = new Set()
  return Array.from(tools, (tool, i) => {
    const path = `tools[${i}]`
    onlyKeys(tool, ['type', 'function'], path)
    if (tool.type !== 'function') fail(path, '只支持本地执行的 function 定义')
    onlyKeys(tool.function, ['name', 'description', 'parameters', 'strict'], `${path}.function`)
    const { name, description, parameters, strict } = tool.function
    if (!nonblank(name) || seen.has(name)) fail(`${path}.function.name`, '需要非空、唯一的函数名')
    if (description !== undefined && typeof description !== 'string') fail(`${path}.function.description`, '需要字符串')
    if (parameters !== undefined && !object(parameters)) fail(`${path}.function.parameters`, '需要 JSON Schema 对象')
    if (strict !== undefined && typeof strict !== 'boolean') fail(`${path}.function.strict`, '需要布尔值')
    seen.add(name)
    return { type: 'function', name, ...(description === undefined ? {} : { description }),
      parameters: parameters ?? null, strict: strictNames.has(name) || strict === true }
  })
}

function numericInRange(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max
}

function applyOptionalParams(body, options) {
  const { provider, model } = options
  const omitted = new Set(Array.isArray(provider?.omitParams) ? provider.omitParams : [])
  const extra = provider?.extraBody
  // Never spread provider fields (including nested reasoning or tool choices).
  const read = (key) => object(extra) && Object.hasOwn(extra, key) ? extra[key] : undefined
  const allowed = (...names) => names.every((name) => !omitted.has(name))

  const extraEffort = read('reasoning')?.effort
  const effort = EFFORTS.has(extraEffort) ? extraEffort : options.reasoningEffort
  if (EFFORTS.has(effort) && allowed('reasoning', 'reasoning_effort')) body.reasoning = { effort }

  const extraLimit = read('max_output_tokens')
  const limit = Number.isSafeInteger(extraLimit) && extraLimit > 0
    ? extraLimit : resolveMaxTokens(model, options.maxTokens)
  if (limit > 0 && allowed('max_output_tokens', 'max_tokens', 'max_completion_tokens')) body.max_output_tokens = limit

  // Harbor supplies Chat sampling defaults even when the target model rejects them.
  // Only an explicit provider extra can opt a known reasoning model into sampling.
  for (const [key, base, max] of [['temperature', options.temperature, 2], ['top_p', options.topP, 1]]) {
    const override = read(key)
    if (!allowed(key)) continue
    if (numericInRange(override, 0, max)) body[key] = override
    else if (!isReasoningModel(model) && !body.reasoning && numericInRange(base, 0, max)) body[key] = base
  }
  const parallel = read('parallel_tool_calls')
  if (body.tools && allowed('parallel_tool_calls') && typeof parallel === 'boolean') body.parallel_tool_calls = parallel
}

function buildResponsesBody(options) {
  const { model, messages, tools = [], strictToolNames } = options
  if (!nonblank(model)) fail('model', '需要模型名称')
  const body = { model, input: convertInput(messages, options), store: false, stream: true }
  const definitions = convertTools(tools, new Set(Array.isArray(strictToolNames) ? strictToolNames : []))
  if (definitions.length > 0) body.tools = definitions
  applyOptionalParams(body, options)
  return body
}

module.exports = { isResponsesPath, buildResponsesBody }
