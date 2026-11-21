import { configModule, join, llmCore, require, ROOT, SANDBOX, statsCore } from '../env.mjs'
import { check } from '../harness.mjs'

export function sseResponse(content, usage) {
  const frames = [
    { choices: [{ delta: { content } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
  ]
  return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

export async function checkPrewarm({ countRows, rowsSince }) {
  const modulePath = require.resolve(join(ROOT, 'electron/core/prewarm.cjs'))
  const cached = require.cache[modulePath]
  const { load, hasKey, providerKey } = configModule
  const fetch = globalThis.fetch
  const provider = { id: 'prewarm-p', kind: 'openai', baseUrl: 'https://prewarm.example/v1' }
  const config = load()
  const usage = { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13, prompt_cache_hit_tokens: 8 }
  const mark = countRows()
  const budgetBefore = statsCore.summary().total
  let sent = 0
  try {
    /* 只替换配置与传输边界；保留真实的预热、模型适配器和记账。 */
    configModule.load = () => ({
      ...config, activeProvider: provider, cache: { ...config.cache, prewarm: true },
      assistant: { ...config.assistant, model: 'prewarm-m' }, general: { ...config.general, workdir: SANDBOX },
    })
    configModule.hasKey = (candidate) => candidate === provider || hasKey(candidate)
    configModule.providerKey = (candidate) => candidate === provider ? 'fixture-key' : providerKey(candidate)
    globalThis.fetch = async () => {
      sent += 1
      return sseResponse('好', usage)
    }
    /* 使用独立的一次性预热实例，不改变其他组所见的模块状态。 */
    delete require.cache[modulePath]
    const prewarm = require(modulePath)
    const first = await prewarm.maybeRun()
    const second = await prewarm.maybeRun()
    const rows = rowsSince(mark)
    const [row] = rows
    const budgetAfter = statsCore.summary().total
    const tokens = budgetAfter.total - budgetBefore.total
    const calls = budgetAfter.calls - budgetBefore.calls
    check('★★ 预热只发送一次、只写一条 prewarm 明细和一次预算用量',
      first?.ok === true && second?.skipped === 'already' && sent === 1 && rows.length === 1 &&
      row?.purpose === 'prewarm' && row?.outcome === 'ok' && row?.known === true &&
      row?.providerId === provider.id && row?.model === 'prewarm-m' &&
      row?.total === usage.total_tokens && row?.cacheHit === usage.prompt_cache_hit_tokens &&
      tokens === usage.total_tokens && calls === 1,
      JSON.stringify({ first, second, sent, rows, tokens, calls }))
  } finally {
    globalThis.fetch = fetch
    Object.assign(configModule, { load, hasKey, providerKey })
    if (cached) require.cache[modulePath] = cached
    else delete require.cache[modulePath]
  }
}

export async function checkDirectUsage({ direct, directUsage, realFetch, countRows, rowsSince }) {
  let mark = countRows()
  let sent = 0
  try {
    globalThis.fetch = async () => {
      sent += 1
      return sseResponse('标题', directUsage)
    }
    await llmCore.chatStream({ ...direct, traceId: 'req_cover' })
  } finally {
    globalThis.fetch = realFetch
  }
  let rows = rowsSince(mark)
  const [coverRow] = rows
  check('★★ 直调 llm 成功时兜底：一次请求，一条成功明细',
    sent === 1 && rows.length === 1 && coverRow?.trace === 'req_cover' && coverRow?.outcome === 'ok' &&
    coverRow?.entry === 'api' && coverRow?.purpose === 'scene' &&
    coverRow?.providerId === direct.provider.id && coverRow?.model === direct.model,
    JSON.stringify({ sent, rows }))
  check('★ 直调成功明细的数字来自上游', coverRow?.known === true && coverRow?.prompt === directUsage.prompt_tokens &&
    coverRow?.completion === directUsage.completion_tokens && coverRow?.total === directUsage.total_tokens,
    JSON.stringify(coverRow))

  for (const { traceId, respond, reason, status, usage } of [
    {
      traceId: 'req_cover_http_error', status: 500, reason: 'fixture HTTP failure',
      respond: () => new Response('fixture HTTP failure', { status: 500 }),
    },
    {
      traceId: 'req_cover_sse_error', reason: 'fixture SSE disconnect', usage: directUsage,
      respond: () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ usage: directUsage })}\n\n`))
        },
        pull(controller) {
          controller.error(new Error('fixture SSE disconnect'))
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }),
    },
  ]) {
    mark = countRows()
    sent = 0
    let error
    try {
      globalThis.fetch = async () => {
        sent += 1
        return respond()
      }
      await llmCore.chatStream({ ...direct, traceId })
    } catch (caught) {
      error = caught
    } finally {
      globalThis.fetch = realFetch
    }
    rows = rowsSince(mark)
    const [row] = rows
    check(`★★ 直调 llm 失败仍只落一条账，${usage ? '保留已上报的用量' : '未上报用量保持未知'}`,
      sent === 1 && error?.message?.includes(reason) && (status === undefined || error?.status === status) &&
      rows.length === 1 && row?.trace === traceId && row?.outcome === 'failed' && row?.ok === false &&
      row?.known === Boolean(usage) && row?.prompt === (usage?.prompt_tokens ?? null) &&
      row?.completion === (usage?.completion_tokens ?? null) && row?.total === (usage?.total_tokens ?? null),
      JSON.stringify({ sent, error: error?.message, rows }))
  }

}
