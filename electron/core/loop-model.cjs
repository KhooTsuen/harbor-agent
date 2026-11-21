/**
 * Agent 循环：调模型（从 loop.cjs 拆出来的，那边过 300 行了）
 * 只管「把请求发出去、失败了怎么办」+ 真实用量记账（只有这里知道真发了几次、发给谁）。
 */

const llm = require('./llm.cjs')
/* ★ M-Codex：第二种后端种类（本机 ChatGPT Codex CLI）—— 与 llm 同形，见设计 §3 */
const codexCli = require('./codex-cli.cjs')
const kinds = require('./provider-kinds.cjs')
const log = require('./log.cjs')
const configCore = require('./config.cjs')
/* 自动压缩优先沿用当前请求，跨供应商需要显式设置场景。 */
const auxModel = require('./aux-model.cjs')
const errors = require('./errors.cjs')
const observer = require('./error-observer.cjs')
const perfMarks = require('./perf-marks.cjs')
const loopGuard = require('./loop-guard.cjs')
const { LIMIT_CODE } = require('./limits.cjs')

/** 换一家也不会变好的错误 → 不换家（种类名来自 errors.cjs，唯一真相源）：
    auth（key 无效，换家用的是别家额度）· bad_request（请求本身不被接受）·
    context_overflow（这段内容太长，换家一样超 —— 这边会先压一次） */
const NO_SWITCH_KINDS = new Set(['auth', 'bad_request', 'context_overflow'])

/** 这个供应商提供这个模型吗。`models` 为空 = 没声明支持哪些 → 当作「都能」 */
function servesModel(provider, model) {
  const list = Array.isArray(provider?.models) ? provider.models : []
  if (list.length === 0) return true
  return list.includes(String(model ?? ''))
}

/**
 * 记一次**真实尝试**（成功 / 失败 / 中止都记）。
 * ★ 记在这里：这个循环是**唯一知道「真发了几次、每次发给谁」的地方**；记在 llm.cjs
 *   会让重试的中间几次凭空消失，且 CLI 整条路径一条都不记。整块包 try —— 记账绝不许影响调用。
 */
function logAttempt(target, options, model, extra) {
  try {
    require('./token-metrics.cjs').logAttempt({
      entry: kinds.isCodexCli(target) ? 'cli' : 'api', providerId: target?.id ?? '', model,
      /* ★ 用途由调用方给（总结阶段传 'summary'）—— 账本据此把「干活」和「汇报」分开算 */
      purpose: options.purpose ?? 'chat',
      sessionId: options.sessionId ?? '', trace: options.traceId ?? '', taskId: options.taskId ?? '',
      ...extra,
    })
  } catch {
    /* 指标写不进不影响这次调用 */
  }
}

/**
 * 调模型，带**重试**与**降级**。两层：①同供应商重试 N 次（指数退避）；②换供应商继续，
 * 但要明确告诉用户。中断和认证失败不重试；上下文超限只在压缩成功后重新发。
 */
async function callModel(options) {
  /* AG-037：整次调用计时（含重试与降级 —— 用户等的是这个总数） */
  const startedAt = Date.now()
  const traceId = String(options?.traceId || options?.taskId || '')
  try {
    return await callModelInner(options, options.emit)
  } finally {
    perfMarks.mark(traceId, 'llm', Date.now() - startedAt)
  }
}

async function callModelInner(options, emit) {
  const { config, provider, model, signal } = options
  const fb = config.fallback ?? {
    enabled: false,
    attempts: 2,
    retryOn: ['timeout', 'rate_limit', 'server', 'network'],
  }

  // 同供应商重试和跨供应商切换是两个独立选项。
  const retries = Math.max(0, Number(fb.attempts) || 0)
  /* 候选 = 你选的那家；只有用户开了降级、且另有一家真提供这个模型，才多一个 */
  const candidates = [provider]
  /*
   * ★ codex-cli 没有凭据 → 天然不在降级候选里（有意的）：用户没选它，就不该被自动换过去
   *   （换过去还会连工具一起丢，见设计 §1）。
   */
  if (fb.enabled) {
    const others = (config.providers ?? []).filter(
      (p) =>
        p.enabled &&
        p.baseUrl &&
        p.id !== provider.id &&
        configCore.hasKey(p) &&
        /* ★ 必须真的提供这个模型：以前筛选漏了这步，降级会悄悄换掉模型 */
        servesModel(p, model),
    )
    if (others.length > 0) candidates.push(others[0])
  }

  let lastError = null
  /* AG-016：上下文超限只自动压一次（压完还超说明不是「历史长」而是「单条长」） */
  let compacted = false

  for (let index = 0; index < candidates.length; index += 1) {
    const target = candidates[index]
    /*
     * 同一家内重试只给第一候选（换到备家之后就不再重试了 —— 再失败就如实报）。
     * ★ 不再与 `fb.enabled` 挂钩：那是「要不要换家」的开关，不该管重试。
     */
    const maxAttempts = index === 0 ? retries : 0
    const prepare = () => require('./vision-messages.cjs').prepareMessages(options.messages, {
      config, provider: target, model, signal, allowNetwork: options.allowNetwork, emit,
    })
    let preparedMessages = await prepare()

    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
      options.onAttemptStart?.()

      try {
        /* ★ 按**后端种类**分流 —— 全项目只有这一处（设计 §3）：codex-cli → CLI 适配器，
           其余 → HTTP/SSE。两者 `chatStream` 同形契约，所以循环/工具/审批/预算/恢复都不感知 */
        const engine = kinds.isCodexCli(target) ? codexCli : llm
        const result = await engine.chatStream({
          ...options,
          messages: preparedMessages,
          label: `对话 ${log.shortId(options.traceId || options.taskId)}`,
          /* 主对话是最大的一类消耗；按 purpose 分类，不靠 label 文本猜。
             允许调用方改（总结传 'summary'）—— 写死的话「干活」和「汇报」就分不开 */
          purpose: options.purpose ?? 'chat',
          retryIndex: attempt,
          /* ★ 别让 llm 再记一遍（这一层已经记了，见下方 logAttempt） */
          accounted: true,
          /* provider 整个传下去：extraBody / omitParams / streamUsage 都是供应商级的
             （见 llm-body.cjs）。漏传 = 配置改了没反应，而且不报错。 */
          provider: target,
          baseUrl: target.baseUrl,
          apiKey: configCore.providerKey(target),
          chatPath: target.chatPath,
          /* ★ 降级只换供应商、不换模型（候选上面已筛过「它提供这个模型」） */
          model,
        })
        /* 上游报「因长度停」→ 告诉用户，别静默截断（事故见 07-llm-body 组注释） */
        if (result.finishReason === 'length') {
          const why = '内容没写完。让它「接着写」，或让它把长内容写进文件。'
          emit?.({ type: 'notice', level: 'warning', title: '回复被输出上限截断了', text: why })
        }
        /* ★ 只取证：有内容却没有 finish_reason = 上游平静断流（只记日志，不改行为） */
        require('./llm-stream-end.cjs').noteStreamEnd({
          label: `对话 ${log.shortId(options.traceId || options.taskId)}`,
          model,
          providerId: target.id,
          finishReason: result.finishReason,
          content: result.content.length,
          reasoning: result.reasoning.length,
          toolCalls: result.toolCalls.length,
          ms: result.latencyMs,
        })
        /* 真实用量入账：只认**上游自己报的** usage（没有就是 null → 标未知，不估算） */
        logAttempt(target, options, model, {
          outcome: 'ok',
          usageCountedByCaller: typeof options.onUsage === 'function' && options.usageCountedByCaller !== false,
          retryIndex: attempt,
          usage: result.usage ?? null,
          ttftMs: result.ttftMs ?? null,
          latencyMs: result.latencyMs ?? null,
        })
        return result
      } catch (error) {
        if (error?.code === LIMIT_CODE) throw error
        const info = errors.classify(error)
        lastError = error
        log.warn(`模型调用失败（${target.id} · ${info.kind}）：${info.message}`)
        /*
         * ★ 失败 / 中止也记一行（内容为「没拿到用量」）：发出去过却在账上不存在的请求，
         *   会让「消耗」比真实少。上游错误体里带 usage 就用，没带就是 null —— 不估算。
         */
        logAttempt(target, options, model, {
          outcome: info.kind === 'aborted' ? 'aborted' : 'failed',
          retryIndex: attempt,
          usage: error?.usage ?? null,
          reason: info.message,
        })
        /* aborted 是用户点的停，不算故障 → 不记（理由见 error-observer.cjs 顶部） */
        if (info.kind !== 'aborted') {
          const { kind, needsUser, retryable, hint } = info
          observer.record(error, { source: 'model', location: target.id, kind, needsUser, retryable, hint })
        }

        if (info.kind === 'aborted') throw error
        if (info.kind === 'context_overflow') {
          emit?.({ type: 'context_overflow', hint: info.hint })
          /* AG-016：自动压缩一次再重试（ContextOverflow → Compact）。只压一次 ——
             压完还超限说明不是「历史太长」而是「单条太长」，再压也没用，直接报错。 */
          if (!compacted && Array.isArray(options.messages) && options.messages.length > 4) {
            compacted = true
            if (await compactMessages({ ...options, provider: target, model })) {
              preparedMessages = await prepare()
              attempt -= 1
              continue
            }
          }
          throw error
        }
        if (attempt >= maxAttempts || !errors.shouldRetry(info, attempt, fb)) break

        const wait = errors.backoffMs(attempt, info.kind)
        emit?.({ type: 'retry', attempt: attempt + 1, kind: info.kind, hint: info.hint, wait, keepStream: true })
        await sleep(wait)
      }
    }

    /*
     * ── 要不要换成另一家 ────────────────────────────────────────
     *
     * ★ 只有「这一家不行了」才换；「这次请求本身不对」换到别家也一样错。
     *   以前不分青红皂白一律换 —— 实测 401（key 无效）和 400（参数被拒）
     *   都会跑到第二家，用另一家的额度把问题**盖过去**，用户永远不知道
     *   自己那把 key 是坏的。
     *
     * 不换家的三类（判据来自 errors 的分类，别处不再写一份）：
     *   · auth         —— 换家能用，但那是在掩盖「你这把 key 不行」
     *   · bad_request  —— 请求本身有问题，换家重发只会再失败一次
     *   · aborted      —— 上面已经 throw 了，走不到这里
     */
    if (index < candidates.length - 1) {
      const kind = errors.classify(lastError).kind
      if (NO_SWITCH_KINDS.has(kind)) {
        log.info(`不换供应商（${kind}）—— 这个错误换一家也一样`)
        break
      }
      emit?.({
        type: 'fallback',
        from: candidates[index].id,
        to: candidates[index + 1].id,
        reason: errors.classify(lastError).hint,
      })
      log.info(`模型降级：${candidates[index].id} → ${candidates[index + 1].id}`)
    }
  }

  throw lastError ?? new Error('模型调用失败')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * AG-016：把历史压成一段摘要，**就地**换掉 `messages`（`loop.cjs` 用的是同一个数组引用，
 * 下一轮直接用短的）。压缩失败**不掩盖原来的错**：记日志，调用方照旧抛 context_overflow。
 * 没有可用且已授权的压缩模型时，不原样再请求一次。 */
async function compactMessages({ messages, config, emit, provider, model, signal }) {
  try {
    const aux = auxModel.resolveAux(config, { scene: 'compact', provider, model })
    if (!aux) {
      log.warn('自动压缩跳过：当前请求无法用于压缩，且没有可用的已指定压缩模型')
      return false
    }
    const compact = require('./compact.cjs')
    const summary = await compact.summarize({
      baseUrl: aux.provider.baseUrl,
      apiKey: configCore.providerKey(aux.provider),
      chatPath: aux.provider.chatPath,
      model: aux.model,
      messages,
      signal,
      /* 2026-10-20：以前没传窗口 → 自动压缩整段发，超长会话必 400 */
      maxInputTokens: compact.windowOf(aux.provider, aux.model),
    })
    const rebuilt = compact.rebuild(messages, summary)
    messages.length = 0
    messages.push(...rebuilt)
    emit?.({ type: 'compacted', summary: summary.slice(0, 200), kept: rebuilt.length })
    log.info(`上下文超限：已压缩到 ${rebuilt.length} 条消息`)
    return true
  } catch (error) {
    log.warn(`自动压缩失败：${error instanceof Error ? error.message : error}`)
  }
  return false
}

function mergeUsage(a, b) {
  if (!a) return b
  if (!b) return a
  /* 缓存字段也要累计（token 优化）：只合三个总数会把命中数据丢掉 */
  const cacheHit =
    (Number(a.prompt_cache_hit_tokens) || 0) + (Number(b.prompt_cache_hit_tokens) || 0)
  const cacheMiss =
    (Number(a.prompt_cache_miss_tokens) || 0) + (Number(b.prompt_cache_miss_tokens) || 0)
  return {
    prompt_tokens: (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0),
    completion_tokens: (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0),
    total_tokens: (a.total_tokens ?? 0) + (b.total_tokens ?? 0),
    ...(cacheHit > 0 || cacheMiss > 0
      ? { prompt_cache_hit_tokens: cacheHit, prompt_cache_miss_tokens: cacheMiss }
      : {}),
  }
}

module.exports = { callModel, mergeUsage, ...require('./loop-result.cjs') }
