const tools = require('./tools/index.cjs')
const stats = require('./stats.cjs')
const budget = require('./budget.cjs')
const loopGuard = require('./loop-guard.cjs')
const failureStreak = require('./failure-streak.cjs')
const languageDrift = require('./language-drift.cjs')
const log = require('./log.cjs')
const taskCore = require('./task.cjs')
const taskContext = require('./task-context.cjs')
const life = require('./lifecycle.cjs')
const taskPresets = require('./task-presets.cjs')
const { callModel, mergeUsage, pausedResult, exhaustedResult } = require('./loop-model.cjs')
const { buildPromptContext } = require('./loop-prompt.cjs')
const { executeToolCalls } = require('./loop-tools.cjs')
const { resolveRoute, providerForRun } = require('./loop-route.cjs')
const { createTranscript } = require('./loop-transcript.cjs')
const limits = require('./limits.cjs')
const { buildToolContext } = require('./loop-tool-context.cjs')
/* 收尾与截断续写（判据见 reply-continue.cjs 文件头；总结阶段见 summary-phase.cjs） */
const { finishTurn } = require('./loop-reply.cjs')

const MAX_TURNS = 200
/** AG-041：重复执行顶几次就停下来问用户（第 1 次只是「改道」） */
const LOOP_NUDGE_LIMIT = 2
function traceKey(options) {
  return (typeof options.traceId === 'string' && options.traceId) || options.taskId || ''
}

async function runLoop(options) {
  const { history, config, workdir, mode, signal, emit, confirm } = options
  const threadSettings = options.threadSettings ?? {}

  const provider = providerForRun(config)

  const {
    userText,
    provider: useProvider,
    model: useModel,
  } = resolveRoute({
    config,
    provider,
    options,
    emit,
  })
  if (options.taskId) taskCore.recordModel(options.taskId, useModel)

  const { messages, promptVersion, estimates } = buildPromptContext({
    config,
    workdir,
    mode,
    history,
    threadSettings,
    options,
    model: useModel,
    provider: useProvider,
  })
  const nativeReplay = require('./loop-native-replay.cjs').createTaskReplay(options, messages)
  if (options.taskId) taskCore.recordPromptVersion(options.taskId, promptVersion)

  const ctx = buildToolContext({
    options,
    config,
    workdir,
    mode,
    threadSettings,
    userText,
    useProvider,
    useModel,
    signal,
    confirm,
    emit,
  })

  let totalUsage = null
  const toolRuns = []
  let turn = 0

  let gateSeen = {}

  const transcript = createTranscript()
  /* 预算软阈值只提醒一次（token 优化 §八） */
  let softNoted = false
  /* AG-041：重复执行顶回去几次（超过阈值就停下来问用户） */
  let loopNudges = 0
  /* CE-015：这条「英文工具结果流」里已经提醒过保持中文思考了没 */
  let driftSeen = false
  /* AG-001：状态由引擎驱动（以前是前端自己 setThreadStatus） */
  life.mark('preparing', traceKey(options))

  const taskRecord = taskCore.get(options.taskId) ?? null
  const plan = budget.resolve(config, taskRecord)
  const carry = taskRecord?.budgetCarry ?? null
  const startedAt = Date.now()

  for (; turn < MAX_TURNS; turn += 1) {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')

    /* AG-011：优雅暂停 —— 每轮开头 = 上一轮工具已全跑完（即「完成当前安全操作」） */
    if (options.controls?.pauseRequested?.()) {
      life.mark('paused', traceKey(options))
      return pausedResult({ turn, usage: totalUsage, toolRuns, transcript })
    }
    /* AG-041：轮次边界查重复（工具已跑完，这一批签名才齐）；先改道，几次不听才交人 */
    const loopHit = loopGuard.detect(loopGuard.signaturesOf(toolRuns))
    if (loopHit.looping && loopNudges >= LOOP_NUDGE_LIMIT) {
      emit({ type: 'loop', ...loopHit, handedOver: true })

      life.mark('paused', traceKey(options))
      return exhaustedResult({
        turn,
        usage: totalUsage,
        toolRuns,
        maxTurns: turn,
        loopHit,
        transcript,
      })
    }
    if (loopHit.looping) {
      loopNudges += 1
      emit({ type: 'loop', ...loopHit, handedOver: false, nudge: loopNudges })
      messages.push({ role: 'user', content: loopGuard.nudgeMessage(loopHit) })
    } else if (options.taskId) {
      failureStreak.pushNote(options.taskId, messages)
    }

    const hit = budget.atTurnBoundary({ plan, startedAt, turn, toolRuns, usage: totalUsage, carry })
    if (hit.exceeded) {
      emit({ type: 'budget', ...hit, blocked: false })
      /* 同上：撞预算也是「停下来了」，不是「还挂着在等你确认」 */
      life.mark('paused', traceKey(options))
      return exhaustedResult({
        turn,
        usage: totalUsage,
        toolRuns,
        maxTurns: turn,
        budgetHit: hit,
        transcript,
      })
    }
    /* 软阈值（token 优化 §八）：只提醒、不阻断 —— 优先保验证与安全，砍解释与重复读 */
    if (hit.soft === true && !softNoted) {
      softNoted = true
      messages.push({ role: 'user', content: budget.softNote(hit) })
    }
    /* 用量闸（全局，按天/月）：调模型**之前**查账（唯一能真省钱的位置） */
    limits.enforce(emit)
    life.mark('thinking', traceKey(options))
    /* P1-B：只在本轮第一次 `turn_start` 带 `input` —— 那是「这一轮组装完的模型输入」。
       后续回合的 messages 只在追加工具结果，初始组装量仍是最有参考价值的那个数。 */
    emit({ type: 'turn_start', turn: turn + 1, ...(turn === 0 && estimates ? { input: estimates } : {}) })

    /* ── 调模型（带重试与降级）── */
    const stream = transcript.stream(emit)
    const result = await callModel({
      config,
      provider: useProvider,
      model: useModel,
      messages, nativeReplay,
      tools: tools.toApiSchema(),
      /* ②-2：温度可以在这条对话上单独设（任务类型预设），没设就用全局的 */
      temperature: taskPresets.temperatureOf(threadSettings, config),
      topP: config.assistant.topP,
      maxTokens: config.assistant.maxTokens,

      reasoningEffort: threadSettings.reasoning,
      /* AG-037：以前 emit 从没传进来过 —— 重试/降级/超限提示在界面上从未出现过 */
      traceId: traceKey(options),
      /* ★ P2：台账 id 一路传进指标行。`traceId` 是**这一轮运行**的 key（生产里是
         `req_*`），跟 `task_*` 是两个东西 —— 只记 trace 的话，事后永远说不清
         「这次调用属于哪个任务」。两个都记，谁也不替代谁。 */
      taskId: options.taskId ?? '',
      emit,
      signal,
      allowNetwork: ctx.allowNetwork,
      disableHarborMcp: ctx.allowTools === false || options.delegated === true,
      /* AG-040：自动重试次数由预算决定（默认 3） */
      maxRetries: plan.maxRetries,
      onAttemptStart: stream.startAttempt,
      onContent: stream.content,
      onReasoning: stream.reasoning,
      onUsage: (usage) => {
        totalUsage = mergeUsage(totalUsage, usage)
        /* 每次 LLM 调用都要记一笔 —— 一轮 agent 循环里可能调好几次，分开算才准 */
        try {
          stats.record(usage, useModel)
        } catch (error) {
          log.warn(`记用量失败：${error instanceof Error ? error.message : error}`)
        }
      },
    })

    if (options.collabSubStep === true) emit({ type: 'collab.usage', call: turn, usage: result.usage ?? null })
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (result.usage && !totalUsage) totalUsage = result.usage

    /* ── 计划（AG-004）：每轮都给 capturePlan 看，变了才发事件（细节见 task-context.cjs） ── */
    if (result.content && options.structuredOutput !== true) {
      const captured = taskContext.capturePlan({
        taskId: options.taskId ?? '',
        content: result.content,
      })
      if (captured) emit({ type: 'plan', ...captured })
    }

    /* ── 没有工具调用 → 这轮结束 ── */
    if (result.toolCalls.length === 0) {
      life.mark('verifying', traceKey(options))
      /* 收尾门禁（两道）：计划没勾完 / 改了没验证 → 顶回去。判定与话术全在 task-steering */
      const gate = options.structuredOutput === true ? {} : taskContext.completionGate({
        taskId: options.taskId ?? '',
        verifyAfterEdit: config.assistant?.verifyAfterEdit,
        seen: gateSeen,
        /* CE-016：把本次推理交给收尾门禁 —— 它放行收尾时顺手看一眼推理语言（观察项，不拦） */
        reasoning: transcript.soFar().reasoning,
      })
      if (gate.message) {
        gateSeen = gate.seen
        messages.push({ role: 'assistant', content: result.content ?? '' })
        messages.push({ role: 'user', content: gate.message })
        continue
      }

      /* ★ 收尾：干过工具 → 开**独立总结对话**（只汇报、没工具，见 summary-phase.cjs）；
         纯聊天走原路不多花请求；截断续写也在这里面 */
      const reply = await finishTurn({
        result, messages, emit, callModel, transcript, toolRuns,
        structuredOutput: options.structuredOutput === true,
        taskId: options.taskId ?? '', goal: options.goal ?? '',
        baseArgs: { config, provider: useProvider, model: useModel, signal, emit, traceId: traceKey(options), taskId: options.taskId ?? '', maxRetries: 0 } })
      if (reply.usage) totalUsage = mergeUsage(totalUsage, reply.usage)
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')

      /* 收尾前打最后一个检查点，写明「到这为止是好的」 */
      if (options.taskId) {
        try {
          taskCore.checkpoint(options.taskId, {
            label: `第 ${turn + 1} 轮结束`,
            note: result.content?.slice(0, 300) ?? '',
          })
        } catch {
          /* 台账写不进去不影响回答 */
        }
      }
      emit({ type: 'turn_end', turn: turn + 1, usage: totalUsage })
      life.mark('responding', traceKey(options))
      life.mark('completed', traceKey(options))
      /* 正文/思考/验收一起回渲染层；finishReason = Provider 说「这轮说完了」(stop)，结算正式答复用它 */
      return {
        content: reply.content, finalContent: reply.finalContent, reasoning: transcript.soFar().reasoning,
        usage: totalUsage, turns: turn + 1, toolRuns, truncated: reply.truncated,
        verdict: reply.verdict ?? '', finishReason: result.finishReason ?? '',
      }
    }

    /* AG-010：读流结束到开始执行工具之间也要查中断（真机：停止后 2.7 秒仍发起新工具） */
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')

    const assistantIndex = messages.length
    life.mark('executing', traceKey(options))
    messages.push(require('./llm-native-protocol.cjs').bindNativeMessage(result, {
      role: 'assistant',
      content: result.content || '',
      tool_calls: result.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    }))

    emit({ type: 'turn_end', turn: turn + 1, usage: totalUsage })
    /* 这一轮到此为止（还要接着调工具）：把它的正文与思考并进总账 */
    transcript.mergeRound()
    /* 这一轮的工具逐个执行（含任务台账 / 检查点）—— 见 loop-tools.cjs */
    await executeToolCalls({
      toolCalls: result.toolCalls,
      ctx,
      options: { ...options, budget: plan } /* AG-040：工具自动重试次数用它 */,
      messages,
      toolRuns,
      emit,
      turn,
    })
    nativeReplay?.commit(messages, assistantIndex, signal.aborted)
    const drift = languageDrift.decide(toolRuns, driftSeen)
    driftSeen = drift.seen
    if (drift.text) messages.push({ role: 'user', content: drift.text })
  }

  /* 保险丝烧了（预算设成「不限」而模型一直不罢休）—— 这不是预算停下来那一步 */
  emit({ type: 'turn_end', turn: MAX_TURNS, usage: totalUsage })
  return exhaustedResult({ usage: totalUsage, toolRuns, maxTurns: MAX_TURNS, transcript })
}

/* `run` 住在 loop-run.cjs；惰性 require 破循环（loop-run 要用这里的 runLoop） */
module.exports = {
  run: (...args) => require('./loop-run.cjs').run(...args),
  runLoop,
  MAX_TURNS,
}
