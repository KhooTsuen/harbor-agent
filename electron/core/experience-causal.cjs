/**
 * 经验的**因果归因**编排 —— 「这次成功算不算修好了那条经验」
 *
 * 旧口径漏洞：有同工具同目标候选 + 验证器认可就 +1，没证明这条经验被采用过。
 * 现在**两条路分开**：verified 必须「本轮注入过 + 动作与 recipe 匹配 + 动作够格当修复」
 * 再经独立验收；candidate **永不注入**，靠「失败身份 + 修复动作 + 独立验收」积累证据。
 *
 * 请求标识：生产路径只传 `sessionId`，这里以「最后一条用户消息 id」推导本轮标识
 * （同一轮多次装配拿到同一个）= 「同一请求只算一次」。
 *
 * ⚠️ 不读盘、不 require electron；状态只活在进程内的 `experience-trace`。
 */
const schema = require('./experience-schema.cjs')
const store = require('./experience-store.cjs')
const certify = require('./experience-certify.cjs')
const trace = require('./experience-trace.cjs')
const recipe = require('./experience-recipe.cjs')
const identity = require('./experience-identity.cjs')
const actions = require('./experience-actions.cjs')
const verify = require('./experience-verify.cjs')
/* 结算落账（独立验收 + 精确反例）单独一个文件 —— 那边贴 300 行红线时拆的 */
const causalSettle = require('./experience-causal-settle.cjs')
const settleWithCertify = causalSettle.settleWithCertify
const tryContradiction = causalSettle.tryContradiction
/* 请求标识推导单独一个文件（见 experience-request 文件头） */
const request = require('./experience-request.cjs')
const { markRequest, currentRequest, endRequest, resetRequests } = request

/* ★ 指纹 / 注入候选 / 轮次派生量在 experience-attribution（那边只管「算出来是什么」） */
const { fingerprintOfFailure, injectedCandidates, turnOf } = require('./experience-attribution.cjs')
/* ★ 成功路径的因果编排在 experience-recover（唯一归属 + 采用/探明两条路） */
const { tryRecover, tick } = require('./experience-recover.cjs')
/* ★ 测试证据快照（清账前采一次；正式 Harbor 不采，见其文件头门禁） */
const evidence = require('./experience-evidence.cjs')

/**
 * 失败**点名**了哪些资源（结构化，不解析模型话）。
 *
 * 来源只有两处：归一化目标 `feature.target`，以及参数里的 `path/dir`（同样归一化）。
 * 它用在「写文件算不算修了这次失败」—— 动的必须是被点名的那个，不是随便一个。
 *
 * @param {{ target?: string }} feature
 * @param {object|null} args
 * @param {string} toolName
 * @returns {string[]}
 */
function namedTargetsOf(feature, args, toolName = '') {
  const out = []
  const push = (value) => {
    const one = String(value ?? '')
    if (one && !out.includes(one)) out.push(one)
  }
  push(feature?.target)
  /* 同一套归一化（`experience-text.targetOf`），只是工具名换成这次失败的 */
  push(actions.targetOfAction(toolName, args))
  return out
}

/**
 * 记一次失败轨迹（失败路径的第一件事）。
 * @param {{ toolName?: string, feature?: object, args?: object|null, text?: string,
 *           target?: string, opportunityId?: string, retryOf?: string,
 *           requestId?: string, phaseKey?: string, sessionId?: string, taskId?: string }} input
 * @returns {{ turn: object|null, fp: string, record: object|null }}
 */
function noteFailure(input = {}) {
  const turn = turnOf(input)
  const fp = fingerprintOfFailure(input.feature ?? {})
  if (!turn) return { turn: null, fp, record: null }
  /* 这次失败本身也是「之前那些未结算轨迹」的中间动作 —— 先记，再建自己的轨迹 */
  tick(turn)
  const record = trace.noteFailure(turn, {
    tool: String(input.toolName ?? ''),
    text: String(input.feature?.text ?? ''),
    reasonCode: String(input.feature?.reasonCode ?? ''),
    fingerprint: fp,
    /* ★ 归一化目标必须存（缺口①）：候选与轨迹靠它比对「是不是同一件事」 */
    target: String(input.feature?.target ?? ''),
    /* 失败点名的资源：归一化目标 + 参数里的 path/dir（去重，只留非空） */
    failureTargets: namedTargetsOf(input.feature, input.args, String(input.toolName ?? '')),
    recipeKey: recipe.fingerprintOf({ tool: input.toolName, args: input.args ?? null }),
    toolCallId: String(input.opportunityId ?? ''),
    retryOf: String(input.retryOf ?? ''),
  })
  return { turn, fp, record }
}

/* tryRecover / tick / isVerifierOf / candidateForFailure 见 experience-recover.cjs */

/**
 * 记「这段提示确实交给了模型」，并绑到**这次失败**上（缺口③）。
 *
 * ★ 与 `noteInjected` 刻意分开：后者是「请求开始前注入进提示段」的经验（采用判定的依据），
 *   这里是「某次失败之后才给模型看的」—— 失败已经发生，所以它**不能倒推**成
 *   「这个失败被它修好了」。用处是下次同类失败能认出「这条建议已经给过了」。
 *
 * ── 空 `failureId` 一律**拒绝登记**（第五轮验收）───────────────
 *
 * 「明确绑定」是这条记录的全部意义。`failureId` 为空时若照样写下去，键会变成
 * `|exp_xxx` —— 一条**谁也不属于**的记录：查询端因为 `failureId` 为空早就
 * `return` 了，于是它**永远查不到**，脏账被「反正查不到」掩盖。
 *
 * 生产链确实可能传空（`afterRun` 用 `result.failureId`，而账本建不起来时它是空串），
 * 所以这里是**保守拒绝**：宁可不记，也不留一条无法归属的记录。
 *
 * @param {object} turn
 * @param {{ ids?: string[], reasons?: string[], failureId?: string, at?: number }} input
 * @returns {{ recorded: number, failureId: string, rejected?: string }}
 */
function notePostFailureInjected(turn, input = {}) {
  const rawFailureId = String(input.failureId ?? '')
  if (!turn) return { recorded: 0, failureId: rawFailureId }
  if (!rawFailureId) return { recorded: 0, failureId: '', rejected: 'no_failure_id' }
  const at = Number(input.at ?? Date.now())
  const ids = Array.isArray(input.ids) ? input.ids.filter(Boolean) : []
  if (ids.length === 0) return { recorded: 0, failureId: rawFailureId }
  turn.postFailure = turn.postFailure instanceof Map ? turn.postFailure : new Map()
  const failureId = rawFailureId
  /* 这次失败的目标与调用 id —— delivery 要带上（场景 C 靠它判「A 的经验没进 B」） */
  const bound = turn.failures instanceof Map ? turn.failures.get(failureId) : null
  const reasons = Array.isArray(input.reasons) ? input.reasons.map(String) : []
  for (const id of ids) {
    /* ★ `id` 必须自己存一份：采用判定要按「哪条经验」取（缺口⑤） */
    turn.postFailure.set(`${failureId}|${id}`, { at, failureId, id, reasons })
  }
  /*
   * ★ 绝不写 `turn.injected`：那是「请求开始前」的语义，混用会让 A 的经验被当成
   *   `pre_request` 交给 B（串账，第四轮已实证）。要统一视图就单独派生。
   * ★ 记 delivery：这个入口就是「这段提示要交给模型」的那一刻。
   */
  const target = String(bound?.target ?? '')
  const toolCallId = String(bound?.toolCallId ?? '')
  trace.noteDelivery(
    turn,
    ids.map((id) => ({ source: 'post_failure', experienceId: String(id), at, failureId, target, toolCallId, reasons })),
  )
  return { recorded: ids.length, failureId }
}

/**
 * 结束原因 → 该怎么结算还没解决的失败（**只有这些真的中断**）。
 *
 * ★ 第三轮验收缺口④：旧实现不分原因，`finally` 里一律标 `interrupted` ——
 *   「正常跑完但没修完」被冒充成「被中断」，两件不同的事实被写成一件。
 *
 *   · `aborted` / `timeout` / `truncated` / `turn_limit` / `budget_exhausted`
 *     / `paused` → **中断类**（用户停 / 系统停 / 内容不全 / 撞上限）
 *   · `completed` → 正常结束但没解决 → `unresolved`（**不算被中断**）
 *   · `failed` → 执行本身异常 → `failed`（与用户主动停止分开）
 */
const INTERRUPT_REASONS = new Set([
  'aborted',
  'paused',
  'user', /* 用户按了暂停（`loop-run` 的 pauseReason） */
  'loop', /* 转圈转到交给人 */
  'timeout',
  'truncated',
  'turn_limit',
  'budget_exhausted',
  'budget', /* 撞预算（`loop-run` 的 pauseReason） */
])

/** 结束原因 → 未解决失败的终态 */
function outcomeForReason(reason) {
  const one = String(reason ?? 'completed')
  if (INTERRUPT_REASONS.has(one)) return trace.OUTCOME.INTERRUPTED
  if (one === 'failed') return trace.OUTCOME.FAILED
  return trace.OUTCOME.UNRESOLVED
}

/**
 * **请求收尾**：按真实结束原因结算还没解决的失败，然后**彻底清账本**。
 *
 * 生产出口（`loop-run` 的 finally）必须调它 —— 只导出不调用等于没有。
 *
 * ★ 缺口③：清的是**该会话的全部 phase**（`endTurnsBySession`），不是只删主键那一条。
 *   旧实现的键里含 taskId，而建账本时拿不到 taskId → 删不掉，账本一直残留。
 * ★ 已 `recovered` 的轨迹**不会被改写**（只动 pending 的那几条）。
 * ★ 返回值只有计数，**不含正文与参数**（不会把临时账本落盘）。
 *
 * @param {{ sessionId?: string, requestId?: string, phaseKey?: string, taskId?: string,
 *           reason?: string }} ids `reason` 见 `outcomeForReason`
 * @returns {{ turns: number, interrupted: number, unresolved: number, failed: number,
 *             recovered: number, cleared: boolean, reason: string }}
 */
/**
 * **请求收尾**（缺一不可的顺序：先采证据 → 再结算 → 再清账）。
 *
 * ★ 第三阶段补正的核心缺陷（实证）：`loop-run` 的 `finally` 在这里把账本清干净了，
 *   bootstrap 却在 `loop.run()` 返回**之后**才 `turnOf()` 取证 —— 那时
 *   `currentRequest()` 已空 → `markRequest` 新建 requestId → `beginTurn` **新建空账本**，
 *   于是它读到的永远是空账本（`injected` 0、`failures` 0），
 *   而「空数组 every() 为真」让判据看起来是绿的。
 *
 *   现在：快照在**清账前**采一次，push 进调用方给的 `evidenceSink`（同一数组引用，
 *   调用方在 `return` 语句里就持有了它，`finally` 之后再读得到内容）。
 *
 * @param {{ sessionId?: string, taskId?: string, reason?: string, evidenceSink?: object[] }} ids
 * @returns {{ turns: number, interrupted: number, unresolved: number, failed: number,
 *             recovered: number, cleared: boolean, reason: string, evidenceTaken: number }}
 */
function finishRequest(ids = {}) {
  const sessionId = String(ids.sessionId ?? '')
  const reason = String(ids.reason ?? 'completed')
  const finalOutcome = outcomeForReason(reason)
  const name = { [trace.OUTCOME.INTERRUPTED]: 'interrupted', [trace.OUTCOME.UNRESOLVED]: 'unresolved', [trace.OUTCOME.FAILED]: 'failed' }[finalOutcome]

  const out = { turns: 0, interrupted: 0, unresolved: 0, failed: 0, recovered: 0, cleared: false, reason, evidenceTaken: 0 }
  /* 该会话的全部账本（含各 phase） */
  const turns = trace.turnsOfSession(sessionId)

  /*
   * ★ **第一步：采证据**（在任何 outcome 被改写、任何账本被删之前）。
   *   门禁没开（正式 Harbor）→ 一条都不采，`evidenceSink` 保持原样。
   */
  const sink = Array.isArray(ids.evidenceSink) ? ids.evidenceSink : null
  if (sink && evidence.gateOpen()) {
    for (const turn of turns) {
      sink.push(
        evidence.snapshotFor(turn, {
          sessionId,
          reason,
          taskId: String(ids.taskId ?? ''),
          activeTurns: trace.activeTurnCount(),
          pendingFailures: trace.pendingFailureCount(),
        }),
      )
      out.evidenceTaken += 1
    }
  }

  /* 第二步：结算还没解决的失败轨迹 */
  for (const turn of turns) {
    out.turns += turn.failures.size
    for (const one of turn.failures.values()) {
      if (one.outcome === trace.OUTCOME.RECOVERED) {
        /* ★ 已结算的不许被收尾改写 */
        out.recovered += 1
        continue
      }
      if (one.outcome === trace.OUTCOME.PENDING) {
        one.outcome = finalOutcome
        one.endReason = reason
        out[name] += 1
      }
    }
  }
  /* 第三步：清账 —— 直接丢会让「这次是被停掉的」这个事实消失 */
  out.cleared = trace.endTurnsBySession(sessionId) > 0
  endRequest(sessionId)
  return out
}

/** 活跃账本数（只读诊断 —— 自检用它证明「收尾后不残留」） */
function activeTurnCount() {
  return trace.activeTurnCount()
}

/** 全部账本里还没结算的失败数（只读诊断） */
function pendingFailureCount() {
  return trace.pendingFailureCount()
}

/** 本轮失败后注入过哪些（诊断 / 自检用 —— **派生视图**，不参与采用判据） */
function postFailureInjectedOf(turn) {
  if (!turn || !(turn.postFailure instanceof Map)) return []
  return [...turn.postFailure.values()].map((one) => ({
    failureId: String(one.failureId ?? ''),
    id: String(one.id ?? ''),
    at: Number(one.at ?? 0),
  }))
}

module.exports = {
  markRequest,
  currentRequest,
  endRequest,
  resetRequests,
  turnOf,
  noteInjected: trace.noteInjected,
  fingerprintOfFailure,
  injectedCandidates,
  noteFailure,
  tryContradiction,
  tryRecover,
  /* 失败后才注入的经验（缺口③）：单独记，不倒推成「已采用」 */
  notePostFailureInjected,
  postFailureInjectedOf,
  /* 请求收尾：按真实结束原因结算再清账本 —— 生产出口必须调它 */
  finishRequest,
  outcomeForReason,
  /* 只读诊断（自检用它证明「收尾后不残留」，不许猜 Map 内部状态） */
  activeTurnCount,
  pendingFailureCount,
  /* 状态常量与账本函数原样透出（调用方不必再 require 一次 trace） */
  OUTCOME: trace.OUTCOME,
  summaryOf: trace.summaryOf,
}
