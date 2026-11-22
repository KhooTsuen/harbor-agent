const { buildUrl } = require('./llm-body.cjs')
const { isCodexCli } = require('./provider-kinds.cjs')
const { isAnthropicPath } = require('./llm-anthropic-body.cjs')
const { isGeminiPath } = require('./llm-gemini-request.cjs')
const { isOllamaPath } = require('./llm-ollama-body.cjs')
const { createTransport, SpecialModelError, failure } = require('./special-model-http.cjs')
const {
  isObject, invalid, malformed, inputText, textList, audioForm, indexedRows, embeddings, ranking, httpsAsset, imageBytes, images,
} = require('./special-model-values.cjs')

const OPENAI_OPERATIONS = ['transcribe', 'speech', 'embedding', 'image']
const OPERATIONS = {
  openai: OPENAI_OPERATIONS,
  geminiCompatible: ['embedding', 'image'],
  gemini: ['embedding', 'image'],
  ollama: ['embedding'],
  siliconFlow: [...OPENAI_OPERATIONS, 'video', 'rerank'],
}
const SILICONFLOW_HOSTS = new Set(['api.siliconflow.cn', 'api.siliconflow.com'])
const CHAT_ONLY_HOSTS = new Set(['api.deepseek.com', 'api.moonshot.cn', 'api.moonshot.ai', 'api.anthropic.com'])
const SAFE_JOB_ID = /^(?!\.{1,2}$)[\w.-]{1,256}$/

function endpoint(provider) {
  if (!provider || provider.enabled === false || isCodexCli(provider) || isAnthropicPath(provider.chatPath)) return null
  const raw = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : ''
  const authority = /^(https?):\/\/([^/?#\\]+)/i.exec(raw)
  if (!authority || authority[2].includes('@') || /[\s\\?#]/.test(raw) || !URL.canParse(raw)) return null
  const url = new URL(raw)
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority[2])
  if (url.protocol !== 'https:' && !loopback) return null
  if (SILICONFLOW_HOSTS.has(url.hostname)) {
    if (!['/', '/v1', '/v1/'].includes(url.pathname)) return null
    return { protocol: 'siliconFlow', base: `${url.origin}/v1`, loopback }
  }
  if (isGeminiPath(provider.chatPath)) return { protocol: 'gemini', base: url.href, loopback }
  if (isOllamaPath(provider.chatPath)) {
    return { protocol: 'ollama', base: buildUrl(url.href, provider.chatPath.slice(0, -5)), loopback }
  }
  if (CHAT_ONLY_HOSTS.has(url.hostname)) return null
  if (url.hostname === 'generativelanguage.googleapis.com') {
    return /\/openai\/?$/.test(url.pathname) ? { protocol: 'geminiCompatible', base: url.href, loopback } : null
  }
  const chatPath = provider.chatPath || '/chat/completions'
  const suffix = /^(\/(?:[\w.~\-]+\/)*)?(?:chat\/completions|responses)$/.exec(chatPath)
  if (!suffix?.[1] || suffix[1].split('/').some((part) => part === '.' || part === '..')) return null
  const base = suffix[1] === '/' ? url.href : buildUrl(url.href, suffix[1])
  return { protocol: 'openai', base: url.hostname === 'api.openai.com' && url.pathname === '/' && suffix[1] === '/' ? `${url.origin}/v1` : base, loopback }
}

/** 返回该接口已实现的操作，不代表服务商的每个模型都支持。 */
function getSpecialModelOperations(provider) {
  return [...(OPERATIONS[endpoint(provider)?.protocol] ?? [])]
}

function requestedJobId(input) {
  if (input.jobId === undefined) return undefined
  if (typeof input.jobId !== 'string' || !SAFE_JOB_ID.test(input.jobId)) throw invalid('视频任务 ID 无效')
  if (input.prompt !== undefined) throw invalid('查询视频任务时不能再提交提示词')
  return input.jobId
}

function success(data) { return { ok: true, status: 'succeeded', ...data } }
function pending(jobId, providerStatus) { return { ok: true, status: 'pending', jobId, providerStatus } }

// https://docs.siliconflow.com/en/api-reference/videos/videos_submit
// https://docs.siliconflow.com/en/api-reference/videos/get_videos_status
async function siliconFlowVideo(post, model, input, jobId) {
  if (!jobId) {
    const prompt = inputText(input.prompt, '视频提示词', 4_096)
    if (/(?:^|[\W_])i2v(?:[\W_]|$)/i.test(model)) throw invalid('此操作只支持文生视频模型')
    const data = await post('/video/submit', { model, prompt, image_size: '1280x720' })
    if (typeof data.requestId !== 'string' || !SAFE_JOB_ID.test(data.requestId)) throw malformed('供应商没有返回有效的视频任务 ID')
    return pending(data.requestId, 'submitted')
  }
  const data = await post('/video/status', { requestId: jobId })
  if (data.status === 'InQueue' || data.status === 'InProgress') return pending(jobId, data.status)
  if (data.status === 'Failed') {
    return failure(new SpecialModelError('provider_failed', '供应商报告视频生成失败'), undefined, { jobId, providerStatus: data.status })
  }
  if (data.status === 'Succeed') {
    try {
      return success({ jobId, providerStatus: data.status, url: httpsAsset(data.results?.videos?.[0]?.url).href, mime: 'video/mp4' })
    } catch (error) {
      return failure(error, undefined, { jobId, providerStatus: data.status })
    }
  }
  throw malformed('供应商返回了未知的视频任务状态')
}

// https://ai.google.dev/api/embeddings
// https://ai.google.dev/gemini-api/docs/generate-content/image-generation
async function gemini(post, model, operation, input) {
  const name = model.replace(/^models\//, '')
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name)) throw invalid('Gemini 模型 ID 无效')
  const resource = `models/${name}`
  if (operation === 'embedding') {
    const texts = embeddingTexts(input)
    const requests = texts.map((text) => ({ model: resource, content: { parts: [{ text }] } }))
    if (requests.length === 1) {
      const data = await post(`/${resource}:embedContent`, requests[0])
      return success(embeddings([data.embedding?.values], 1))
    }
    const data = await post(`/${resource}:batchEmbedContents`, { requests })
    return success(embeddings(Array.isArray(data.embeddings) ? data.embeddings.map((row) => row?.values) : null, texts.length))
  }
  const prompt = inputText(input.prompt, '图片提示词', 4_096)
  if (name.startsWith('imagen-')) {
    const data = await post(`/${resource}:predict`, { instances: [{ prompt }], parameters: { sampleCount: 1 } }, 'image')
    return success(images(data.predictions, (row) => imageBytes(row?.bytesBase64Encoded, row?.mimeType || 'image/png')))
  }
  const data = await post(`/${resource}:generateContent`, {
    contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'] },
  }, 'image')
  const candidate = data.candidates?.[0]
  if (data.promptFeedback?.blockReason || (candidate?.finishReason && candidate.finishReason !== 'STOP')) {
    throw new SpecialModelError('provider_failed', '供应商阻止或中止了图片生成')
  }
  const parts = candidate?.content?.parts
  const visible = Array.isArray(parts) ? parts.filter((part) => part?.thought !== true && (part?.inlineData || part?.inline_data)) : []
  return success(images(visible, (part) => {
    const media = part.inlineData ?? part.inline_data
    return imageBytes(media?.data, media?.mimeType ?? media?.mime_type)
  }))
}

function embeddingTexts(input) {
  if (input.text !== undefined && input.texts !== undefined) throw invalid('嵌入输入只能提供 text 或 texts 之一')
  return textList(input.texts ?? [input.text], '嵌入文本')
}

// https://developers.openai.com/api/reference/overview
// https://docs.siliconflow.com/en/api-reference/images/images-generations
// https://docs.siliconflow.com/en/api-reference/rerank/create-rerank
// https://docs.ollama.com/api/embed
async function requestOperation(post, { protocol, model, operation, input, jobId }) {
  if (protocol === 'gemini') return gemini(post, model, operation, input)
  const siliconFlow = protocol === 'siliconFlow'
  switch (operation) {
    case 'video': return siliconFlowVideo(post, model, input, jobId)
    case 'transcribe': {
      const data = await post('/audio/transcriptions', audioForm(model, input, siliconFlow))
      if (typeof data.text !== 'string') throw malformed('供应商没有返回转写文本')
      return success({ text: data.text })
    }
    case 'speech': {
      const text = inputText(input.text, '合成文本', 4_096)
      const voice = inputText(input.voice, '音色', 160)
      return success(await post('/audio/speech', { model, input: text, voice, response_format: 'mp3', ...(siliconFlow ? { stream: false } : {}) }, 'audio'))
    }
    case 'embedding': {
      const texts = embeddingTexts(input)
      const body = { model, input: texts.length === 1 ? texts[0] : texts }
      if (protocol === 'ollama') {
        const data = await post('/embed', { ...body, truncate: false })
        return success(embeddings(data.embeddings, texts.length))
      }
      const data = await post('/embeddings', body)
      return success(embeddings(indexedRows(data.data, texts.length), texts.length))
    }
    case 'rerank': {
      const query = inputText(input.query, '查询文本')
      const documents = textList(input.documents, '候选文档')
      const topN = input.topN ?? documents.length
      if (!Number.isInteger(topN) || topN < 1 || topN > documents.length) throw invalid('topN 必须在 1 和文档条数之间')
      const data = await post('/rerank', { model, query, documents, top_n: topN, return_documents: false })
      return success(ranking(data.results, documents.length, topN))
    }
    case 'image': {
      const prompt = inputText(input.prompt, '图片提示词', 4_096)
      if (siliconFlow && /(?:kontext|-edit)(?:[-/]|$)/i.test(model)) throw invalid('此操作只支持文生图模型')
      const sfOptions = {
        ...(/^Qwen\/Qwen-Image$/i.test(model) ? { image_size: '1328x1328' } : {}),
        ...(/Z-Image-Turbo$/i.test(model) ? { image_size: '512x512' } : {}),
        ...(/FLUX\.1-(?:dev|schnell)$/i.test(model) ? { image_size: '1024x1024' } : {}),
        ...(/FLUX\.1-dev$/i.test(model) ? { num_inference_steps: 20 } : {}),
      }
      const options = siliconFlow ? sfOptions : {
        n: 1, ...(protocol === 'geminiCompatible' ? { response_format: 'b64_json' } : {}),
      }
      const data = await post('/images/generations', { model, prompt, ...options }, 'image')
      return success(images(siliconFlow ? data.images : data.data, (row) => row?.b64_json !== undefined && !siliconFlow
        ? imageBytes(row.b64_json, 'image/png')
        : { url: httpsAsset(row?.url).href }))
    }
    default: throw new SpecialModelError('unsupported', '此供应商未适配该专用模型接口')
  }
}

/** 一次执行最多发一个请求。视频查状态需要显式传 jobId。
 * @param {{provider?: any, model?: string, apiKey?: string, operation?: string, input?: any, signal?: AbortSignal, fetchImpl?: typeof fetch}} options
 */
async function runSpecialModel({ provider, model, apiKey, operation, input, signal, fetchImpl } = {}) {
  let jobId, transport
  try {
    const route = endpoint(provider)
    if (!route || !OPERATIONS[route.protocol].includes(operation)) {
      throw new SpecialModelError('unsupported', '此供应商未适配该专用模型接口')
    }
    if (!isObject(input)) throw invalid('专用模型输入无效')
    if (operation === 'video') jobId = requestedJobId(input)
    if (!jobId) inputText(model, '模型 ID', 256)
    if ((apiKey !== undefined && typeof apiKey !== 'string') || (apiKey && (/[^!-~]/.test(apiKey) || apiKey.length > 4096))) {
      throw invalid('API Key 格式无效')
    }
    if (!apiKey && !route.loopback) throw new SpecialModelError('missing_key', '请先填写供应商 API Key')
    transport = createTransport({ apiKey, authHeader: route.protocol === 'gemini' ? 'x-goog-api-key' : 'Authorization', signal, fetchImpl })
    const post = async (path, body, mode) => {
      const data = await transport.request(buildUrl(route.base, path), { body, mode })
      if (isObject(data.error) || typeof data.error === 'string') throw new SpecialModelError('provider_failed', '供应商返回了失败状态')
      return data
    }
    return await requestOperation(post, { protocol: route.protocol, model, operation, input, jobId })
  } catch (error) {
    return failure(error, apiKey, jobId ? { jobId } : undefined)
  } finally {
    transport?.close()
  }
}

module.exports = { getSpecialModelOperations, runSpecialModel }
