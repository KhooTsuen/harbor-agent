import assert from 'node:assert/strict'
import { test } from 'node:test'
import specialModels from '../electron/core/special-model.cjs'
import transportModule from '../electron/core/special-model-http.cjs'

const { getSpecialModelOperations, runSpecialModel } = specialModels
const KEY = 'fixture-secret-only'
const RELAY = { baseUrl: 'https://relay.example.test/proxy', chatPath: '/v1/chat/completions' }
const SF = { baseUrl: 'https://api.siliconflow.cn', chatPath: '/chat/completions' }
const GOOGLE = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', chatPath: '/models/{model}:streamGenerateContent' }
const OLLAMA = { baseUrl: 'http://127.0.0.1:11434', chatPath: '/tenant/api/chat' }
const AUDIO = { base64: 'AAEC', mime: 'audio/wav', filename: 'clip.wav', language: 'zh' }
const SUCCESS = { ok: true, status: 'succeeded' }

async function capture(operation, input, response, overrides = {}) {
  const requests = []
  const result = await runSpecialModel({ provider: RELAY, model: 'test-model', apiKey: KEY, operation, input, ...overrides,
    fetchImpl(url, init) {
      requests.push({ url, ...init })
      return typeof response === 'function' ? response(init) : response
    },
  })
  return { requests, result }
}

function expectRequest(requests, url, authHeader = 'Authorization', authValue = `Bearer ${KEY}`) {
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, url)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].redirect, 'manual')
  assert.equal(requests[0].credentials, 'omit')
  assert.equal(requests[0].headers[authHeader], authValue ?? undefined)
  return requests[0].body
}

test('兼容转写发送 multipart 文件；硅基流动只发送官方声明的字段', async () => {
  for (const provider of [RELAY, SF]) {
    const { requests, result } = await capture('transcribe', AUDIO, Response.json({ text: '测试' }), { provider })
    const base = provider === SF ? 'https://api.siliconflow.cn/v1' : 'https://relay.example.test/proxy/v1'
    const form = expectRequest(requests, `${base}/audio/transcriptions`)
    assert.ok(form instanceof FormData)
    assert.equal(requests[0].headers['Content-Type'], undefined)
    assert.equal(form.get('model'), 'test-model')
    assert.equal(form.get('file').type, 'audio/wav')
    assert.equal(form.get('file').name, 'clip.wav')
    assert.deepEqual(new Uint8Array(await form.get('file').arrayBuffer()), Uint8Array.of(0, 1, 2))
    assert.equal(form.get('language'), provider === SF ? null : 'zh')
    assert.equal(form.get('response_format'), provider === SF ? null : 'json')
    assert.deepEqual(result, { ...SUCCESS, text: '测试' })
  }
})

test('合成返回 MP3；真实 OpenAI 官方根路径补 /v1', async () => {
  const { requests, result } = await capture('speech', { text: 'Hello', voice: 'alloy' },
    new Response(Uint8Array.of(73, 68, 51), { headers: { 'content-type': 'application/octet-stream' } }),
    { provider: { baseUrl: 'https://api.openai.com', chatPath: '/responses' } })
  const body = expectRequest(requests, 'https://api.openai.com/v1/audio/speech')
  assert.deepEqual(JSON.parse(body), { model: 'test-model', input: 'Hello', voice: 'alloy', response_format: 'mp3' })
  assert.deepEqual(result, { ...SUCCESS, mime: 'audio/mpeg', base64: 'SUQz' })
})

test('兼容嵌入保持索引顺序并拒绝缺失或重复的索引', async () => {
  const input = { texts: ['one', 'two'] }
  const data = [{ index: 1, embedding: [2, 3] }, { index: 0, embedding: [0, 1] }]
  const { requests, result } = await capture('embedding', input, Response.json({ data }))
  const body = expectRequest(requests, 'https://relay.example.test/proxy/v1/embeddings')
  assert.deepEqual(JSON.parse(body), { model: 'test-model', input: input.texts })
  assert.deepEqual(result, { ...SUCCESS, embeddings: [[0, 1], [2, 3]] })
  for (const rows of [[data[0]], [data[0], data[0]], [data[0], { index: 0, embedding: ['1', 2] }]]) {
    assert.equal((await capture('embedding', input, Response.json({ data: rows }))).result.code, 'invalid_response')
  }
})

test('Gemini 单条及批量嵌入使用原生端点与密钥头', async () => {
  const model = 'models/gemini-embedding-001'
  const embedding = { values: [1, 3] }
  for (const texts of [['A'], ['A', 'B']]) {
    const batch = texts.length === 2
    const response = Response.json(batch ? { embeddings: [embedding, embedding] } : { embedding })
    const { requests, result } = await capture('embedding', { texts }, response, { model, provider: GOOGLE })
    const path = batch ? 'batchEmbedContents' : 'embedContent'
    const body = expectRequest(requests, `${GOOGLE.baseUrl}/${model}:${path}`, 'x-goog-api-key', KEY)
    assert.equal(requests[0].headers.Authorization, undefined)
    const expected = texts.map((text) => ({ model, content: { parts: [{ text }] } }))
    assert.deepEqual(JSON.parse(body), batch ? { requests: expected } : expected[0])
    assert.deepEqual(result, { ...SUCCESS, embeddings: texts.map(() => embedding.values) })
  }
})

test('Ollama 原生嵌入保留代理前缀并允许无密钥回环', async () => {
  const { requests, result } = await capture('embedding', { text: 'A' }, Response.json({ embeddings: [[1, 2]] }),
    { provider: OLLAMA, apiKey: undefined, model: 'nomic-embed-text:latest' })
  const body = expectRequest(requests, `${OLLAMA.baseUrl}/tenant/api/embed`, 'Authorization', null)
  assert.deepEqual(JSON.parse(body), { model: 'nomic-embed-text:latest', input: 'A', truncate: false })
  assert.deepEqual(result, { ...SUCCESS, embeddings: [[1, 2]] })
})

test('硅基流动重排明确限制 top_n 并标准化得分', async () => {
  const { requests, result } = await capture('rerank', { query: 'A', documents: ['B', 'AA'], topN: 1 },
    Response.json({ results: [{ index: 1, relevance_score: 0.99 }] }), { provider: SF })
  const body = expectRequest(requests, 'https://api.siliconflow.cn/v1/rerank')
  assert.deepEqual(JSON.parse(body), { model: 'test-model', query: 'A', documents: ['B', 'AA'], top_n: 1, return_documents: false })
  assert.deepEqual(result, { ...SUCCESS, results: [{ index: 1, score: 0.99 }] })
})

test('硅基流动视频分开提交和查状态，返回 URL，保留失败和任务 ID', async () => {
  const jobId = 'request-001'
  const provider = { baseUrl: 'https://api.siliconflow.com/v1/' }
  const model = 'Wan-AI/Wan2.2-T2V-A14B'
  const submitted = await capture('video', { prompt: 'A' }, Response.json({ requestId: jobId }), { provider, model })
  const body = expectRequest(submitted.requests, 'https://api.siliconflow.com/v1/video/submit')
  assert.deepEqual(JSON.parse(body), { model, prompt: 'A', image_size: '1280x720' })
  assert.deepEqual(submitted.result, { ok: true, status: 'pending', jobId, providerStatus: 'submitted' })
  const url = 'https://asset.example.test/file.mp4?sig=fixture'
  for (const providerStatus of ['InQueue', 'InProgress', 'Succeed', 'Failed']) {
    const response = Response.json({ status: providerStatus, results: { videos: [{ url }] }, reason: KEY })
    const { result, requests } = await capture('video', { jobId }, response, { provider })
    assert.deepEqual(JSON.parse(expectRequest(requests, 'https://api.siliconflow.com/v1/video/status')), { requestId: jobId })
    assert.equal(result.providerStatus, providerStatus)
    assert.equal(result.jobId, jobId)
    if (providerStatus === 'Succeed') assert.deepEqual(result, { ...SUCCESS, jobId, providerStatus, url, mime: 'video/mp4' })
    else if (providerStatus === 'Failed') {
      assert.equal(result.status, 'failed')
      assert.equal(result.code, 'provider_failed')
      assert.doesNotMatch(JSON.stringify(result), /fixture-secret-only/)
    } else assert.equal(result.status, 'pending')
  }
  const failed = await capture('video', { jobId }, Response.json({ error: { message: KEY } }, { status: 429 }), { provider })
  assert.equal(failed.result.jobId, jobId)
  assert.equal(failed.result.httpStatus, 429)
})

test('图像按兼容、Gemini、Imagen、硅基流动协议分别解析', async () => {
  const url = 'https://asset.example.test/kitten.png'
  const input = { prompt: 'A kitten' }
  const scenarios = [
    [RELAY, 'gpt-image-1', 'https://relay.example.test/proxy/v1/images/generations',
      { model: 'gpt-image-1', prompt: input.prompt, n: 1 }, { data: [{ b64_json: 'AAEC' }] }, { base64: 'AAEC', mime: 'image/png' }],
    [GOOGLE, 'gemini-2.5-flash-image', `${GOOGLE.baseUrl}/models/gemini-2.5-flash-image:generateContent`,
      { contents: [{ parts: [{ text: input.prompt }] }], generationConfig: { responseModalities: ['IMAGE'] } },
      { candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'AAEC' } }] } }] },
      { base64: 'AAEC', mime: 'image/jpeg' }],
    [GOOGLE, 'imagen-4.0-generate-001', `${GOOGLE.baseUrl}/models/imagen-4.0-generate-001:predict`,
      { instances: [{ prompt: input.prompt }], parameters: { sampleCount: 1 } },
      { predictions: [{ bytesBase64Encoded: 'AAEC', mimeType: 'image/png' }] }, { base64: 'AAEC', mime: 'image/png' }],
    [SF, 'Qwen/Qwen-Image', 'https://api.siliconflow.cn/v1/images/generations',
      { model: 'Qwen/Qwen-Image', prompt: input.prompt, image_size: '1328x1328' }, { images: [{ url }] }, { url }],
  ]
  for (const [provider, model, endpoint, expectedBody, response, image] of scenarios) {
    const { requests, result } = await capture('image', input, Response.json(response), { provider, model })
    const auth = provider === GOOGLE ? ['x-goog-api-key', KEY] : []
    assert.deepEqual(JSON.parse(expectRequest(requests, endpoint, ...auth)), expectedBody)
    assert.deepEqual(result, { ...SUCCESS, images: [image] })
  }
})

test('未声明协议、错误 URL 和不安全输入都在联网前停止', async () => {
  assert.deepEqual(getSpecialModelOperations(SF), ['transcribe', 'speech', 'embedding', 'image', 'video', 'rerank'])
  assert.deepEqual(getSpecialModelOperations(GOOGLE), ['embedding', 'image'])
  assert.deepEqual(getSpecialModelOperations(OLLAMA), ['embedding'])
  for (const provider of [
    { ...RELAY, chatPath: '/messages' }, { ...RELAY, kind: 'codex-cli' }, { baseUrl: 'https://api.deepseek.com/v1' },
    { baseUrl: 'https://user:pass@relay.example.test' }, { baseUrl: 'https://relay.example.test/v1?' },
    { baseUrl: 'http://127.1:3000/v1' }, { baseUrl: 'http://relay.example.test/v1' },
  ]) {
    assert.deepEqual(getSpecialModelOperations(provider), [])
    assert.deepEqual((await capture('embedding', { text: 'A' }, undefined, { provider })).requests, [])
  }
  for (const [operation, input, overrides, code] of [
    ['video', { prompt: 'A' }, { provider: { baseUrl: 'https://api.openai.com/v1' } }, 'unsupported'],
    ['transcribe', { ...AUDIO, base64: 'A'.repeat(12 * 1024 * 1024) }, {}, 'invalid_input'],
    ['transcribe', { ...AUDIO, base64: 'not;base64' }, {}, 'invalid_input'],
    ['embedding', { texts: Array(32).fill('界'.repeat(2000)) }, {}, 'invalid_input'],
    ['embedding', { text: 'A' }, { apiKey: undefined }, 'missing_key'],
    ['video', { jobId: '..' }, { provider: SF }, 'invalid_input'],
    ['video', { jobId: 'id', prompt: 'A' }, { provider: SF }, 'invalid_input'],
  ]) {
    const { requests, result } = await capture(operation, input, undefined, overrides)
    assert.deepEqual(requests, [])
    assert.equal(result.code, code)
  }
})

test('拒绝重定向并保留 HTTP 状态，不读取错误正文或继续请求', async () => {
  for (const status of [302, 307, 429, 503]) {
    let cancelled = false
    const stream = new ReadableStream({ cancel() { cancelled = true } })
    const response = new Response(stream, { status, headers: { location: 'https://redirect.example.test', 'set-cookie': KEY } })
    const { requests, result } = await capture('embedding', { text: 'A' }, response)
    assert.equal(requests.length, 1)
    assert.equal(result.status, 'failed')
    assert.equal(result.httpStatus, status)
    assert.equal(result.code, status < 400 ? 'redirect' : 'http_error')
    assert.ok(cancelled)
    assert.doesNotMatch(JSON.stringify(result), /redirect\.example|fixture-secret-only/)
  }
})

test('限长同时检查 Content-Length 与实际流字节', async () => {
  const over = 4 * 1024 * 1024 + 1
  let cancelled = false
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(over)) }, cancel() { cancelled = true } })
  const body = new Response(stream, { headers: { 'content-length': '5' } })
  assert.equal((await capture('embedding', { text: 'A' }, body)).result.code, 'response_too_large')
  assert.ok(cancelled)
  const header = new Response('', { headers: { 'content-length': String(over) } })
  assert.equal((await capture('embedding', { text: 'A' }, header)).result.code, 'response_too_large')
})

test('超时包含读取阶段，请求预算和取消由同一传输边界执行', async () => {
  const { createTransport } = transportModule
  for (const reply of [() => new Promise(() => {}), () => new Response(new ReadableStream())]) {
    const transport = createTransport({ timeoutMs: 20, fetchImpl: reply })
    try { await assert.rejects(transport.request(RELAY.baseUrl), { code: 'timeout' }) } finally { transport.close() }
  }
  const transport = createTransport({ fetchImpl: () => Response.json({}) })
  try {
    await transport.request(RELAY.baseUrl)
    await assert.rejects(transport.request(RELAY.baseUrl), { code: 'request_budget' })
  } finally { transport.close() }
  const abort = new AbortController()
  const result = await capture('embedding', { text: 'A' }, ({ signal }) => {
    assert.equal(signal.aborted, false)
    abort.abort()
    return new Promise(() => {})
  }, { signal: abort.signal })
  assert.equal(result.result.code, 'aborted')
  assert.equal(result.requests[0].signal.aborted, true)
})

test('错误正文、活动内容或非 HTTPS 媒体不能变成成功结果', async () => {
  const audio = await capture('speech', { text: 'A', voice: 'alloy' }, new Response(JSON.stringify({ error: KEY }),
    { headers: { 'content-type': 'application/octet-stream' } }))
  assert.equal(audio.result.code, 'invalid_response')
  const blocked = await capture('image', { prompt: 'A' }, Response.json({ promptFeedback: { blockReason: 'SAFETY' } }), { provider: GOOGLE })
  assert.equal(blocked.result.code, 'provider_failed')
  for (const url of ['javascript:alert(1)', 'http://127.0.0.1/asset', 'https://user:pass@asset.example.test/a.png']) {
    const image = await capture('image', { prompt: 'A' }, Response.json({ data: [{ url }] }))
    assert.equal(image.result.code, 'invalid_response')
    assert.equal(image.requests.length, 1)
  }
})
