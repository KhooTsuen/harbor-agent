const { Blob } = require('node:buffer')
const { MAX_AUDIO_INPUT, SpecialModelError } = require('./special-model-http.cjs')

const AUDIO_FORMATS = {
  mp3: ['audio/mpeg', 'audio/mp3'], mp4: ['audio/mp4', 'video/mp4'], mpeg: ['audio/mpeg', 'video/mpeg'],
  mpga: ['audio/mpeg'], m4a: ['audio/mp4', 'audio/m4a', 'audio/x-m4a'], wav: ['audio/wav', 'audio/wave', 'audio/x-wav'],
  webm: ['audio/webm', 'video/webm'], ogg: ['audio/ogg', 'application/ogg'], flac: ['audio/flac', 'audio/x-flac'],
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = (message) => new SpecialModelError('invalid_input', message)
const malformed = (message) => new SpecialModelError('invalid_response', message)
const isBase64 = (value) => typeof value === 'string' && value.length > 0 && value.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(value) && !/\s/.test(value)

function inputText(value, name, max = 8_192) {
  if (typeof value !== 'string' || value.length > max || !value.trim()) throw invalid(`${name}需要填写，且最多 ${max} 个字符`)
  return value
}

function textList(values, name) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 32) throw invalid(`${name}需要 1 到 32 条文本`)
  return Array.from(values, (value) => inputText(value, name))
}

function audioForm(model, input, siliconFlow) {
  const { base64 } = input
  if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_AUDIO_INPUT / 3) * 4 || !isBase64(base64)) {
    throw invalid('请选择 8 MiB 以内的有效音频')
  }
  let mime = input.mime
  let filename = input.filename
  if (filename !== undefined && (typeof filename !== 'string' || filename.length > 180 || /[/\\\u0000-\u001f]/.test(filename))) {
    throw invalid('音频文件名无效')
  }
  const ext = filename?.split('.').at(-1)?.toLowerCase()
  if ((!mime || mime === 'application/octet-stream') && Object.hasOwn(AUDIO_FORMATS, ext)) mime = AUDIO_FORMATS[ext][0]
  const inferred = Object.keys(AUDIO_FORMATS).find((key) => AUDIO_FORMATS[key].includes(mime))
  if (!inferred) throw invalid('音频格式不受支持')
  if (!Object.hasOwn(AUDIO_FORMATS, ext) || !AUDIO_FORMATS[ext].includes(mime)) filename = `audio.${inferred}`
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length > MAX_AUDIO_INPUT) throw invalid('音频超过 8 MiB 上限')
  const body = new globalThis.FormData()
  body.set('model', model)
  body.set('file', new Blob([bytes], { type: mime }), filename)
  if (!siliconFlow) {
    body.set('response_format', 'json')
    if (input.language) {
      if (typeof input.language !== 'string' || !/^[a-z]{2}$/.test(input.language)) throw invalid('语言需要填写两个小写字母')
      body.set('language', input.language)
    }
  }
  return body
}

function indexedRows(rows, count) {
  if (!Array.isArray(rows) || rows.length !== count) throw malformed('供应商返回的嵌入数量不符')
  const ordered = new Array(count)
  for (const row of rows) {
    const index = row?.index
    if (!Number.isInteger(index) || index < 0 || index >= count || Object.hasOwn(ordered, index)) {
      throw malformed('供应商返回的嵌入索引无效')
    }
    ordered[index] = row.embedding
  }
  return ordered
}

function embeddings(rows, count) {
  if (!Array.isArray(rows) || rows.length !== count || !Array.isArray(rows[0]) || !rows[0].length || rows[0].length > 8192 ||
      !rows.every((row) => Array.isArray(row) && row.length === rows[0].length && row.every(Number.isFinite))) {
    throw malformed('供应商返回的嵌入向量无效')
  }
  return { embeddings: rows }
}

function ranking(rows, documentCount, topN) {
  if (!Array.isArray(rows) || !rows.length || rows.length > (topN ?? documentCount)) throw malformed('供应商返回的重排数量无效')
  const seen = new Set()
  const results = rows.map((row) => {
    const index = row?.index
    const score = row?.relevance_score
    if (!Number.isInteger(index) || index < 0 || index >= documentCount || seen.has(index) || !Number.isFinite(score)) {
      throw malformed('供应商返回的重排结果无效')
    }
    seen.add(index)
    return { index, score }
  })
  return { results }
}

function httpsAsset(value) {
  const url = typeof value === 'string' && value.length <= 4096 && !/[\s\\]/.test(value) && URL.canParse(value) ? new URL(value) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || /^https:\/\/[^/?#]*@/i.test(value) || url.hash) {
    throw malformed('供应商没有返回有效的 HTTPS 媒体地址')
  }
  return url
}

function imageBytes(base64, mime) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !isBase64(base64)) {
    throw malformed('供应商返回的图片数据无效')
  }
  return { base64, mime }
}

function images(rows, parse) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 4) throw malformed('供应商没有返回预期的图片')
  return { images: rows.map(parse) }
}

module.exports = { isObject, invalid, malformed, inputText, textList, audioForm, indexedRows, embeddings, ranking, httpsAsset, imageBytes, images }
