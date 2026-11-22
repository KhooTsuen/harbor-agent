const { buildUrl } = require('./llm-body.cjs')
const { parseModelCatalog } = require('./model-list-metadata.cjs')

const GEMINI_PATH = '/models/{model}:streamGenerateContent'
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const isGeminiPath = (chatPath) => chatPath === GEMINI_PATH

function modelId(model) {
  const id = typeof model === 'string' ? model.replace(/^models\//, '') : ''
  return MODEL_ID.test(id) && !/\s/.test(id) ? id : undefined
}

function geminiUrl(baseUrl, path) {
  let base
  try { base = new URL(baseUrl) } catch { /* handled below */ }
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.href.includes('?') || base.href.includes('#')) {
    throw new TypeError('Gemini baseUrl 需要无鉴权信息、查询或片段的 HTTP(S) API 地址')
  }
  return buildUrl(base.href, path)
}

function geminiChatUrl({ baseUrl, chatPath = GEMINI_PATH, model }) {
  if (!isGeminiPath(chatPath)) throw new TypeError('Gemini chatPath 需要使用原生模板 /models/{model}:streamGenerateContent')
  const id = modelId(model)
  if (!id) throw new TypeError('Gemini model 需要有效的模型 ID')
  return geminiUrl(baseUrl, `${chatPath.replace('{model}', id)}?alt=sse`)
}

/** @param {string} baseUrl @param {string} chatPath @param {string} [apiKey] @param {string} [pageToken] */
function geminiModelsRequest(baseUrl, chatPath, apiKey, pageToken) {
  if (!isGeminiPath(chatPath)) throw new TypeError('Gemini 模型列表需要原生 chatPath 模板')
  const query = new URLSearchParams({ pageSize: '1000' })
  if (pageToken) query.set('pageToken', pageToken)
  return { url: geminiUrl(baseUrl, `/models?${query}`), headers: apiKey ? { 'x-goog-api-key': apiKey } : {} }
}

function parseGeminiCatalog(raw) {
  const entries = Array.isArray(raw?.models) ? raw.models : []
  const data = []
  for (const item of entries) {
    if (typeof item?.name !== 'string' || !item.name.startsWith('models/') ||
        !Array.isArray(item.supportedGenerationMethods) || !item.supportedGenerationMethods.includes('generateContent')) continue
    const id = modelId(item.name)
    if (id) data.push({ id, context_window: item.inputTokenLimit, max_output: item.outputTokenLimit })
  }
  return parseModelCatalog({ data })
}

module.exports = { isGeminiPath, geminiChatUrl, geminiModelsRequest, parseGeminiCatalog }
