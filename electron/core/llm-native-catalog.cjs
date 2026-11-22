const { buildUrl } = require('./llm-body.cjs')
const { isAnthropicPath } = require('./llm-anthropic-body.cjs')
const { parseModelCatalog } = require('./model-list-metadata.cjs')

const OLLAMA_DETAIL_LIMIT = 32
const OLLAMA_DETAIL_WORKERS = 4

async function enrichOllamaCatalog(entries, options, http, signal, loadDetails) {
  const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  const selected = entries.slice(0, OLLAMA_DETAIL_LIMIT)
  let next = 0
  await Promise.all(Array.from({ length: OLLAMA_DETAIL_WORKERS }, async () => {
    while (!detailSignal.aborted && next < selected.length) {
      const entry = selected[next++]
      try {
        Object.assign(entry, await loadDetails({ ...options, model: entry.id, signal: detailSignal, fetchImpl: http.fetch }))
      } catch (error) {
        if (!detailSignal.aborted) throw error
      }
    }
  }))
  signal.throwIfAborted()
}

function nativeCatalog({ baseUrl, chatPath, apiKey }) {
  if (isAnthropicPath(chatPath)) {
    const path = chatPath.replace(/\/messages$/, '/models')
    return {
      request(cursor) {
        const query = new URLSearchParams({ limit: '1000' })
        if (cursor) query.set('after_id', cursor)
        const headers = { 'anthropic-version': '2026-10-21', ...(apiKey ? { 'x-api-key': apiKey } : {}) }
        return { url: buildUrl(baseUrl, `${path}?${query}`), headers }
      },
      parse(raw) {
        return parseModelCatalog({ data: Array.isArray(raw?.data) ? raw.data.map((item) => ({
          id: item?.id, kind: 'chat', vision: item?.capabilities?.image_input?.supported,
          context_window: item?.max_input_tokens, max_output: item?.max_tokens,
        })) : [] })
      },
      next: (raw) => raw?.has_more === true ? raw.last_id ?? true : undefined,
    }
  }
  const gemini = require('./llm-gemini.cjs')
  if (gemini.isGeminiPath(chatPath)) return {
    request: (cursor) => gemini.geminiModelsRequest(baseUrl, chatPath, apiKey, cursor),
    parse: gemini.parseGeminiCatalog,
    next: (raw) => raw?.nextPageToken,
  }
  const ollama = require('./llm-ollama.cjs')
  if (ollama.isOllamaPath(chatPath)) return {
    request: () => ollama.ollamaModelsRequest(baseUrl, chatPath, apiKey),
    parse: ollama.parseOllamaCatalog,
    next: () => undefined,
    async enrich(entries, http, signal) {
      const options = { baseUrl, chatPath, apiKey }
      const [, sample] = await Promise.all([
        enrichOllamaCatalog(entries, options, http, signal, ollama.ollamaModelDetails),
        ollama.ollamaRunningContexts({ ...options, signal, fetchImpl: http.fetch }),
      ])
      return sample
    },
  }
  return null
}

async function listNativeModels(native, http, signal) {
  const entries = []
  const cursors = new Set()
  let cursor
  for (let page = 0; page < 16; page++) {
    const { url, headers } = native.request(cursor)
    const response = await http.fetch(url, { headers, signal, redirect: 'error' })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return { ok: /** @type {const} */ (false), error: `拉取模型清单失败（HTTP ${response.status}）` }
    }
    const { text, truncated } = await http.readTextLimited(response, { maxBytes: 4 * 1024 * 1024, signal })
    if (truncated) return { ok: /** @type {const} */ (false), error: '模型清单响应超过读取上限' }
    const raw = JSON.parse(text)
    const catalog = native.parse(raw)
    for (const id of catalog.models) {
      const metadata = catalog.metadata
      entries.push({ ...(metadata && Object.hasOwn(metadata, id) ? metadata[id] : undefined), id })
    }
    const next = native.next(raw)
    if (!next) {
      const sample = native.enrich && entries.length ? await native.enrich(entries, http, signal) : undefined
      const merged = parseModelCatalog(entries)
      if (sample) {
        for (const id of merged.models) {
          const length = sample.contexts.get(id)
          if (length === undefined || id === 'prototype' || Object.hasOwn(Object.prototype, id)) continue
          const metadata = merged.metadata ??= {}
          const entry = metadata[id] ??= {}
          entry.ollama_runtime_context = { context_length: length, sampled_at: sample.sampledAt }
        }
      }
      if (merged.models.length) return { ok: /** @type {const} */ (true), ...merged }
      return { ok: /** @type {const} */ (false), error: '服务返回的模型列表是空的' }
    }
    if (typeof next !== 'string' || next.length > 4096 || cursors.has(next)) break
    cursors.add(next)
    cursor = next
  }
  return { ok: /** @type {const} */ (false), error: '模型清单分页异常或超过读取上限' }
}

module.exports = { nativeCatalog, listNativeModels }
