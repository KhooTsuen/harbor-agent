const { geminiReplay } = require('./llm-gemini-replay.cjs')

const IMAGE_MIME = 'image/(?:png|jpeg|webp|heic|heif)'
const DATA_IMAGE = new RegExp(`^data:(${IMAGE_MIME});base64,([A-Za-z0-9+/]+={0,2})$`, 'i')
const imageExtension = /\.(png|jpe?g|webp|heic|heif)$/i
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isFunctionName = (name) => typeof name === 'string' && name.length <= 128 && /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name) && !/\s/.test(name)

function imagePart(url) {
  const match = typeof url === 'string' ? DATA_IMAGE.exec(url) : null
  if (match && match[0] === url && match[2].length % 4 === 0) {
    return { inlineData: { mimeType: match[1].toLowerCase(), data: match[2] } }
  }
  if (typeof url === 'string' && /^https?:\/\//i.test(url) && !/[\s\\]/.test(url) && URL.canParse(url)) {
    const parsed = new URL(url)
    if (!parsed.username && !parsed.password) {
      const extension = imageExtension.exec(parsed.pathname)?.[1].toLowerCase()
      const mimeType = extension && `image/${extension === 'jpg' ? 'jpeg' : extension}`
      return { fileData: { fileUri: url, ...(mimeType ? { mimeType } : {}) } }
    }
  }
  throw new TypeError('Gemini 图片需要 HTTP(S) URI 或 PNG、JPEG、WebP、HEIC、HEIF 的 base64 data URL')
}

function contentParts(content, role) {
  if (typeof content === 'string') return content.trim() ? [{ text: content }] : []
  if (!Array.isArray(content)) throw new TypeError('Gemini 消息内容需要字符串或内容数组')
  const parts = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text.trim()) parts.push({ text: part.text })
    } else if (role === 'user' && part?.type === 'image_url') {
      parts.push(imagePart(part.image_url?.url))
    } else {
      throw new TypeError('Gemini 消息角色或内容类型无效')
    }
  }
  return parts
}

function readJSON(text) {
  if (typeof text !== 'string') return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

function historyCall(call) {
  const rawArgs = call?.function?.arguments
  return { id: call?.id, name: call?.function?.name, rawArgs, args: readJSON(rawArgs), type: call?.type }
}

function countIds(items, field) {
  const counts = new Map()
  for (const item of items) counts.set(item[field], (counts.get(item[field]) ?? 0) + 1)
  return counts
}

function toolTurn(message, parts, replies, options) {
  const calls = message.tool_calls.map(historyCall)
  const callCounts = countIds(calls, 'id')
  const replyCounts = countIds(replies, 'tool_call_id')
  const replyById = new Map(replies.map((reply) => [reply.tool_call_id, reply]))
  const matched = calls.filter(({ id, name, args, type }) => typeof id === 'string' && id &&
    type === 'function' && isFunctionName(name) && isObject(args) && callCounts.get(id) === 1 && replyCounts.get(id) === 1)
  const replay = matched.length === calls.length && replies.length === calls.length
    ? geminiReplay(message, options, matched) : undefined
  const nativeCalls = replay?.filter((part) => part.functionCall).map((part) => part.functionCall)
  const matchedIds = new Set(matched.map((call) => call.id))
  const modelParts = replay ?? parts.concat(calls.map(({ id, name, args, rawArgs }) => matchedIds.has(id)
    ? { functionCall: { name, args } }
    : { text: `[未配对的历史函数调用] ${JSON.stringify({ id, name, arguments: rawArgs })}` }))
  const responseParts = matched.map(({ id, name }, i) => {
    const { content } = replyById.get(id)
    const parsed = readJSON(content)
    const result = parsed === undefined ? content : parsed
    const nativeId = nativeCalls?.[i]?.id
    return { functionResponse: { name, response: { result }, ...(nativeId ? { id: nativeId } : {}) } }
  })
  for (const reply of replies) {
    if (!matchedIds.has(reply.tool_call_id)) responseParts.push(orphanResult(reply))
  }
  return { modelParts, responseParts }
}

function orphanResult(reply) {
  return { text: `[未配对的历史工具结果] ${JSON.stringify({ id: reply.tool_call_id, result: reply.content })}` }
}

function convertMessages(options) {
  const { messages } = options
  if (!Array.isArray(messages)) throw new TypeError('Gemini messages 需要消息数组')
  const system = [], contents = []
  const turns = messages.filter((message) => {
    if (message?.role !== 'system' && message?.role !== 'developer') return true
    system.push(...contentParts(message.content, message.role))
    return false
  })
  // Keep function responses grouped and separate from a following user instruction.
  for (let i = 0; i < turns.length; i++) {
    const message = turns[i]
    const { role, content, tool_calls: calls } = message ?? {}
    if (role === 'user') {
      const parts = contentParts(content, role)
      if (parts.length) contents.push({ role: 'user', parts })
    } else if (role === 'assistant') {
      if (calls !== undefined && !Array.isArray(calls)) throw new TypeError('Gemini tool_calls 需要函数调用数组')
      const parts = content == null && calls?.length ? [] : contentParts(content, role)
      if (!calls?.length) {
        if (parts.length) contents.push({ role: 'model', parts })
        continue
      }
      const replies = []
      while (turns[i + 1]?.role === 'tool') replies.push(turns[++i])
      const { modelParts, responseParts } = toolTurn(message, parts, replies, options)
      contents.push({ role: 'model', parts: modelParts })
      if (responseParts.length) contents.push({ role: 'user', parts: responseParts })
    } else if (role === 'tool') {
      contents.push({ role: 'user', parts: [orphanResult(message)] })
    } else {
      throw new TypeError('Gemini 消息角色无效')
    }
  }
  if (!contents.length) throw new TypeError('Gemini 至少需要一条非空对话消息')
  return { contents, ...(system.length ? { systemInstruction: { parts: system } } : {}) }
}

function functionDeclarations(tools) {
  if (!Array.isArray(tools)) throw new TypeError('Gemini tools 需要函数工具数组')
  const names = new Set()
  return tools.map((tool) => {
    if (tool?.type !== 'function' || !isObject(tool.function)) throw new TypeError('Gemini 只支持本地执行的 function 定义')
    const { name, description, parameters } = tool.function
    if (!isFunctionName(name) || names.has(name) || (description !== undefined && typeof description !== 'string') ||
        (parameters !== undefined && (!isObject(parameters) || parameters.type !== 'object'))) {
      throw new TypeError('Gemini 函数定义需要合法且唯一的名称、文本说明与对象 JSON Schema')
    }
    names.add(name)
    return { name, ...(description === undefined ? {} : { description }),
      ...(parameters === undefined ? {} : { parametersJsonSchema: parameters }) }
  })
}

function buildGeminiBody(options) {
  const { tools = [], temperature, topP, maxTokens } = options
  const body = convertMessages(options)
  const declarations = functionDeclarations(tools)
  const generationConfig = {
    ...(Number.isFinite(temperature) ? { temperature } : {}),
    ...(Number.isFinite(topP) ? { topP } : {}),
    ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxOutputTokens: maxTokens } : {}),
  }
  return { ...body, ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}) }
}

module.exports = { buildGeminiBody, isObject, isFunctionName }
