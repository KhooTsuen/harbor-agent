/**
 * 经验的**因果归因**编排（第二阶段）—— 「这次成功算不算修好了那条经验」
 *
 * 旧口径的漏洞：有同工具同目标候选 + 验证器认可就 +1 —— 没证明这条经验被采用过。
 * 新口径（全部成立才 +1）：① 本轮注入过 ② 注入在动作之前 ③ 修法指纹与 recipe 一致
 * ④ 可信验证器独立确认 ⑤ 不是中断/取消/超时/截断。
 *
 * 请求标识从哪来（不改 loop.cjs）：生产路径只传 `sessionId`，这里以「最后一条用户
 * 消息 id」作为本轮标识（同一轮多次装配拿到同一个），工具执行时取回同一个 —— 两侧
 * 天然对齐，也就实现了「同一请求只算一次」。
 *
 * ⚠️ 不读盘、不 require electron；状态只活在进程内的 `experience-trace`。
 */
const schema = require('./experience-schema.cjs')
const store = require('./experience-store.cjs')
const certify = require('./experience-certify.cjs')
const trace = require('./experience-trace.cjs')
const recipe = require('./experience-recipe.cjs')
const identity = require('./experience-identity.cjs')
/* 请求标识推导单独一个文件（见 experience-request 文件头） */
const request = require('./experience-request.cjs')
const { markRequest, currentRequest, endRequest, resetRequests } = request

/** 一次失败的结构化指纹：工具 + 原因码 + 文本指纹（只比原因码会把同一条测试里不同用例当成一件事） */
function fingerprintOfFailure(feature) {
  try {
    const code = String(feature?.reasonCode ?? '')
    const fp = identity.fingerprintOf(String(feature?.text ?? ''))
    if (!code && !fp) return ''
    return `${String(feature?.tool ?? '')}|${code}|${fp}`
  } catch {
    /* 抽不出来就不给指纹 —— 调用方据此收紧反例判据（不猜） */
    return ''
  }
}

/** 本轮注入过的经验及其修法指纹（只回 id 与指纹，不回正文） */
function injectedCandidates(turn, args = null) {
  if (!turn) return []
  const out = []
  for (const id of turn.injected.keys()) {
    const item = store.get(id)
    if (!item) continue
    /*
     * ★ 用**当前算法 + 本次动作**重算，而不是直接读 `item.recipe.key`：老数据里
     *   那个值是旧算法写下的（`read_file`），与现在的指纹（`read_file|inspect_first`）
     *   对不上，直接读会让「采用」永远匹配不上（第二阶段实测踩到）。
     */
    out.push({ id, recipeKey: recipe.fingerprintOf({ tool: item.tool, args }) })
  }
  return out
}

/** 解析「这一次调用属于哪一轮」（显式给优先，其次按会话推导，最后自动分配） */
function turnOf(input = {}) {
  const sessionId = String(input.sessionId ?? '')
  const requestId =
    String(input.requestId ?? '') || currentRequest(sessionId) || markRequest({ sessionId })
  return trace.beginTurn({
    requestId,
    phaseKey: String(input.phaseKey ?? ''),
    sessionId,
    taskId: String(input.taskId ?? ''),
  })
}

/**
 * 记一次失败轨迹（失败路径的第一件事）。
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
    recipeKey: recipe.fingerprintOf({ tool: input.toolName, args: input.args ?? null }),
    toolCallId: String(input.opportunityId ?? ''),
    retryOf: String(input.retryOf ?? ''),
  })
  return { turn, fp, record }
}

/**
 * 这次失败对应的**候选**（用于「探明修法」）。
 *
 * 只认同工具、同目标、同结构化指纹的候选 —— 否则「另一个用例失败建的候选」
 * 会被无关的成功认领成已探明（第二阶段第 3 条禁止的破坏性合并）。
 */
function candidateForFailure(pending) {
  if (!pending) return null
  const fp = String(pending.fingerprint ?? '')
  if (!fp) return null
  const hit = store.list({ includeClosed: false }).filter((item) => {
    if (item.status !== schema.STATUS.CANDIDATE) return false
    if (String(item.tool ?? '') !== String(pending.tool ?? '')) return false
    if (String(item.target ?? '') !== String(pending.target ?? '')) return false
    return fingerprintOfFailure(item) === fp
  })
  return hit.length === 1 ? hit[0] : null
}

/**
 * 精确反例：只有「注入过 + 采用过 + 已独立验收 + 同指纹又失败」才暂停。
 *
 * @param {{ turn: object, fp: string, input?: { opportunityId?: string, feature?: object,
 *           projectId?: string, sessionId?: string } }} args
 * @returns {{ suspended: boolean, experienceId: string }}
 */
function tryContradiction({ turn, fp, input = {} }) {
  const adopted = trace.findAdoptedTrace(turn, { fingerprint: fp })
  if (!adopted?.experienceId) return { suspended: false, experienceId: '' }
  const hit = store.recordContradiction(adopted.experienceId, {
    opportunityId: String(input.opportunityId ?? ''),
    evidence: String(input.feature?.text ?? ''),
    projectId: String(input.projectId ?? ''),
    sessionId: String(input.sessionId ?? ''),
  })
  if (!hit.ok) return { suspended: false, experienceId: '' }
  trace.settle(turn, adopted, { failedAgain: true })
  return { suspended: true, experienceId: adopted.experienceId }
}

/** 给本轮所有还没结算的失败轨迹记一次「中间动作」（除它自己之外的调用） */
function tick(turn, skipId = '') {
  if (!turn) return
  for (const one of turn.failures.values()) {
    if (one.outcome !== trace.OUTCOME.PENDING) continue
    if (skipId && one.failureId === skipId) continue
    one.actionsAfter = Number(one.actionsAfter ?? 0) + 1
  }
}

/**
 * 成功路径的因果结算。三条路：① 采用（注入过+修法一致→独立验收后 +1）
 * ② 探明/验证候选（修法与失败时不同 + 失败后确实做过别的动作 → 交给 certify，
 * 挡「环境自己恢复」）③ 其余一律 none（一个字节都不写）。
 *
 * @returns {{ handled: boolean, action: string, item?: object, promoted?: boolean, reason: string }}
 *   `handled: false` = 本轮没有相关失败轨迹，调用方按自己的其余规则走。
 */
function tryRecover(input = {}) {
  const turn = turnOf(input)
  if (!turn) return { handled: false, action: 'none', reason: 'no_turn' }
  const toolName = String(input.toolName ?? '')
  const recipeKey = recipe.fingerprintOf({ tool: toolName, args: input.args ?? null })
  /* 这条成功是在修哪一次失败？同工具、仍在 pending 的最近一条 */
  const pending = [...turn.failures.values()]
    .filter((one) => one.outcome === trace.OUTCOME.PENDING && one.tool === toolName)
    .sort((a, b) => Number(b.failedAt ?? 0) - Number(a.failedAt ?? 0))[0]
  if (!pending) {
    tick(turn)
    return { handled: false, action: 'none', reason: 'no_pending' }
  }

  /* ① 严格因果：注入过 + 修法一致（读的是本轮注入账本，不看模型自述） */
  const act = trace.noteRecoveryAction(turn, pending, {
    tool: toolName,
    args: input.args ?? null,
    recipeKey,
    toolCallId: String(input.opportunityId ?? ''),
    candidates: injectedCandidates(turn, input.args ?? null),
  })
  if (act.adopted) {
    /*
     * ★ 采用也要有「动作」：注入过、然后**什么都没做**就成功了，那是环境自己好了
     *   （文件后来出现 / 站点恢复）。这种情况下「注入过」只是巧合，不能算因果。
     */
    if (Number(pending.actionsAfter ?? 0) === 0) {
      trace.settle(turn, pending, { verified: false, toolCallId: String(input.opportunityId ?? '') })
      tick(turn, pending.failureId)
      return { handled: true, action: 'none', item: store.get(act.experienceId), reason: 'no_recovery_action' }
    }
    const settled = settleWithCertify({ turn, pending, input, toolName, experienceId: act.experienceId })
    tick(turn, pending.failureId)
    return settled
  }

  /*
   * ② 探明 / 验证候选。两条前置：**失败之后确实做过别的动作**（`actionsAfter > 0`，
   * 什么都没做 = 环境自己好了）；**修法变了**只对 shell 类是必要条件（文件类的做法
   * 标签两侧相同，拿它当条件会把真修法全挡掉 —— 那类证据是验证器真看到文件）。
   */
  const shellLike = /^(run_shell|run_project_test)$/.test(toolName)
  const changed = Boolean(recipeKey) && recipeKey !== String(pending.failRecipe ?? '')
  const needChange = shellLike ? changed : true
  const acted = Number(pending.actionsAfter ?? 0) > 0
  if (!needChange || !acted) {
    trace.settle(turn, pending, { verified: false, toolCallId: String(input.opportunityId ?? '') })
    tick(turn, pending.failureId)
    return {
      handled: true,
      action: 'none',
      reason: acted ? 'same_recipe_no_change' : 'no_recovery_action',
    }
  }
  const cand = candidateForFailure(pending)
  if (!cand) {
    trace.settle(turn, pending, { verified: false, toolCallId: String(input.opportunityId ?? '') })
    tick(turn, pending.failureId)
    return { handled: true, action: 'none', reason: 'no_candidate' }
  }
  const settled = settleWithCertify({ turn, pending, input, toolName, experienceId: cand.id })
  tick(turn, pending.failureId)
  return settled
}

/** 采用（或探明）之后的独立验收 + 结算（判据只有 `experience-certify` 一处） */
function settleWithCertify({ turn, pending, input, toolName, experienceId }) {
  /* ★ 同一轮对同一条经验最多计一次（用户第 7 条：同一任务连调不能刷满三次） */
  turn.counted = turn.counted instanceof Set ? turn.counted : new Set()
  if (turn.counted.has(experienceId)) {
    trace.settle(turn, pending, { verified: false, toolCallId: String(input.opportunityId ?? '') })
    return { handled: true, action: 'none', item: store.get(experienceId), reason: 'same_request_already_counted' }
  }
  const item = store.get(experienceId)
  const certified = certify.certifySuccess({
    item,
    toolName,
    args: input.args ?? null,
    workdir: String(input.workdir ?? ''),
    ok: input.ok === true,
    facts: input.facts ?? {},
    opportunityId: String(input.opportunityId ?? ''),
    text: String(input.feature?.text ?? ''),
    projectId: String(input.projectId ?? ''),
    sessionId: String(input.sessionId ?? ''),
  })
  const settled = trace.settle(turn, pending, {
    verified: certified.accepted === true,
    evidence: certified.evidence ?? '',
    toolCallId: String(input.opportunityId ?? ''),
  })
  if (settled.settle) {
    /* 结算成功才记「这一轮已经给它计过一次」 */
    turn.counted.add(experienceId)
    return {
      handled: true,
      action: certified.promoted ? 'promoted' : certified.reason === 'adopted' ? 'adopted' : 'verified',
      item: store.get(experienceId),
      promoted: certified.promoted,
      reason: certified.reason,
    }
  }
  /* 采用了但独立验收没过 → 只算「用过」，**不算验证** */
  return { handled: true, action: 'adopted_unverified', item, reason: settled.reason }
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
  /* 状态常量与账本函数原样透出（调用方不必再 require 一次 trace） */
  OUTCOME: trace.OUTCOME,
  summaryOf: trace.summaryOf,
}
