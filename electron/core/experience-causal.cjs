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
 *
 * ★ 第二轮验收缺口①：两条都修了 —— 轨迹现在带 `target`；指纹用同一个函数算，
 *   而且它认得 `triggerText`（持久化条目）与 `text`（即时特征）。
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
 * 这次成功**算不算那条失败轨迹的验收**（缺口②）。
 *
 * 口径：同工具 + 同目标。跨工具的动作用来当修复证据，**不能**结算轨迹 ——
 * 否则「写配置 → 再跑命令通过」这条真实修法链里，写文件那一步就把轨迹用掉了。
 */
function isVerifierOf(pending, toolName, target) {
  if (String(pending?.tool ?? '') !== String(toolName ?? '')) return false
  const want = String(pending?.target ?? '')
  return want === '' || want === String(target ?? '')
}

/**
 * 成功路径的因果结算。**两条明确分开的路**（缺口①的核心）：
 *
 *   ① **采用**（只对 verified）：本轮注入过这条经验 + 这个动作与它的 recipe 匹配
 *      + 动作**够格当修复**（不是侦察、不是原命令重跑）→ 独立验收后 +1。
 *   ② **探明**（只对 candidate）：候选**永不注入**，所以它靠的是
 *      「同一失败身份 → 明确修复动作 → 独立验收」积累证据。
 *      ★ 它**不需要、也不允许**伪装成被注入。
 *   ③ 其余一律 `none`（一个字节都不写）。
 *
 * @returns {{ handled: boolean, action: string, item?: object, promoted?: boolean, reason: string }}
 */
function tryRecover(input = {}) {
  const turn = turnOf(input)
  if (!turn) return { handled: false, action: 'none', reason: 'no_turn' }
  const toolName = String(input.toolName ?? '')
  const recipeKey = recipe.fingerprintOf({ tool: toolName, args: input.args ?? null })
  const callId = String(input.opportunityId ?? '')
  const target = String(input.feature?.target ?? '')
  /*
   * 这条动作是在修哪一次失败？
   *
   * ★ 缺口②：**修法的工具可以和失败的工具有关不同** —— 真实的修法是
   *   「`run_shell` 失败 → `write_file` 补上缺失的配置 → 再跑 `run_shell` 验收」。
   *   所以这里不能只看 `one.tool === toolName`：
   *   先找同工具的（最常见），没有再找**其它工具留下的待结算失败**
   *   （它同样要过「动作够格当修复」那一道，不会因为放宽就乱认）。
   */
  const pendingOf = (same) =>
    [...turn.failures.values()]
      .filter((one) => one.outcome === trace.OUTCOME.PENDING && (same ? one.tool === toolName : one.tool !== toolName))
      .sort((a, b) => Number(b.failedAt ?? 0) - Number(a.failedAt ?? 0))[0]

  const pending = pendingOf(true) ?? pendingOf(false)
  if (!pending) {
    tick(turn)
    return { handled: false, action: 'none', reason: 'no_pending' }
  }

  /*
   * ① **先把这个动作记进序列**（缺口②）：它可能是修复动作，也可能是验收动作，
   *    由 `experience-actions.pickRepair` 在结算时判定 —— 判定永远排除验收那一次。
   *
   * ★ `targetChanged` 来自**验证器看到的事实**（这次成功是否让失败目标变好）：
   *   文件类的真实修法（建出缺失的文件再读）与侦察动作的标签相同，
   *   只有「目标真的变了」才分得开。不是模型自述，也不是猜。
   */
  const said = verify.certify({
    toolName,
    args: input.args ?? null,
    workdir: String(input.workdir ?? ''),
    ok: input.ok === true,
    facts: input.facts ?? {},
  })
  const act = trace.noteRecoveryAction(turn, pending, {
    tool: toolName,
    args: input.args ?? null,
    target,
    recipeKey,
    toolCallId: callId,
    targetChanged: said.accepted === true,
    candidates: injectedCandidates(turn, input.args ?? null),
  })

  /* 用了注入过的那条经验，而且这个动作真的够格当修复 → 走「采用」 */
  if (act.adopted && actions.isRepair(pending, { recipeKey, tool: toolName, target, targetChanged: said.accepted === true }).repair) {
    if (!isVerifierOf(pending, toolName, target)) {
      /* 只是修复动作、不是这条失败的验收 → 记账就好，别把轨迹用掉 */
      tick(turn, pending.failureId)
      return { handled: true, action: 'none', reason: 'repair_action_recorded' }
    }
    const settled = settleWithCertify({ turn, pending, input, toolName, experienceId: act.experienceId })
    tick(turn, pending.failureId)
    return settled
  }

  /*
   * ★ **跨工具的动作只是修复证据，不是这条失败的验收**（缺口②的延伸）：
   *   「`run_shell` 挂了 → `write_file` 补上配置 → 再跑 `run_shell` 通过」里，
   *   `write_file` 那一步**不能**把轨迹结算掉 —— 它只是修复动作。
   *   旧写法在这里继续往下走，于是后面真正的验收动作（同工具同目标的成功）
   *   已经找不到 pending 轨迹，`fixToolCallId` 永远是空。
   *
   *   所以：只有「同工具 + 同目标」的成功才算这一次失败的验收；其余一律只记账。
   */
  if (!isVerifierOf(pending, toolName, target)) {
    tick(turn, pending.failureId)
    return { handled: true, action: 'none', reason: 'action_recorded' }
  }

  /*
   * ② **探明候选**：候选从不注入，靠「失败身份 + 修复动作 + 独立验收」。
   *    这里不需要 `actionsAfter`：动作序列本身就是证据（侦察类动作已被判为不算修）。
   */
  const cand = candidateForFailure(pending)
  if (!cand) {
    trace.settle(turn, pending, { verified: false, toolCallId: callId })
    tick(turn, pending.failureId)
    return {
      handled: true,
      action: 'none',
      reason: act.adopted ? 'adopted_but_not_repair' : 'no_candidate',
    }
  }
  /* 同一轮对同一条候选最多计一次 */
  const settled = settleWithCertify({ turn, pending, input, toolName, experienceId: cand.id })
  tick(turn, pending.failureId)
  return settled
}

/**
 * 记「这段提示确实交给了模型」，并绑到**这次失败**上（缺口③）。
 *
 * ★ 与 `noteInjected` 刻意分开：后者是「请求开始前注入进提示段」的经验（采用判定的依据），
 *   这里是「某次失败之后才给模型看的」—— 失败已经发生，所以它**不能倒推**成
 *   「这个失败被它修好了」。用处是下次同类失败能认出「这条建议已经给过了」。
 *
 * @param {object} turn
 * @param {{ ids?: string[], reasons?: string[], failureId?: string, at?: number }} input
 * @returns {{ recorded: number, failureId: string }}
 */
function notePostFailureInjected(turn, input = {}) {
  if (!turn) return { recorded: 0, failureId: '' }
  const at = Number(input.at ?? Date.now())
  const ids = Array.isArray(input.ids) ? input.ids.filter(Boolean) : []
  if (ids.length === 0) return { recorded: 0, failureId: String(input.failureId ?? '') }
  turn.postFailure = turn.postFailure instanceof Map ? turn.postFailure : new Map()
  const failureId = String(input.failureId ?? '')
  for (const id of ids) {
    turn.postFailure.set(`${failureId}|${id}`, { at, failureId, ids: [] })
  }
  /* 同时记进普通注入账 —— 它确实被模型看见了（计数与诊断都要） */
  trace.noteInjected(turn, ids, input.reasons)
  return { recorded: ids.length, failureId }
}

/**
 * **请求收尾**（缺口⑤）：先把还没结算的恢复轨迹按「中断」收掉，再清账本。
 *
 * 生产出口（`loop-run` 的正常返回 / 异常 / 中断）都必须调它 ——
 * 只导出不调用等于没有（旧实现就是这样：`endRequest` 从来没被调过）。
 *
 * @param {{ sessionId?: string, requestId?: string, phaseKey?: string, taskId?: string }} ids
 * @returns {{ interrupted: number, turns: number, cleared: boolean }}
 */
function finishRequest(ids = {}) {
  const sessionId = String(ids.sessionId ?? '')
  const requestId = String(ids.requestId ?? '') || currentRequest(sessionId)
  const key = { requestId, phaseKey: String(ids.phaseKey ?? ''), sessionId, taskId: String(ids.taskId ?? '') }
  const turn = trace.getTurn(key)
  const out = { interrupted: 0, turns: 0, cleared: false }
  if (turn) {
    out.turns = turn.failures.size
    out.interrupted = trace.interruptPending(turn).interrupted
  }
  /* 清账本：先结算再清，直接丢会让「已经被停掉」这个事实消失 */
  out.cleared = trace.endTurn(key)
  endRequest(sessionId)
  return out
}

/** 本轮失败后注入过哪些（诊断 / 自检用） */
function postFailureInjectedOf(turn) {
  if (!turn || !(turn.postFailure instanceof Map)) return []
  return [...turn.postFailure.values()].map((one) => ({ failureId: one.failureId, at: one.at }))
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
  /* 请求收尾（缺口⑤）：中断先结算再清账本 —— 生产出口必须调它 */
  finishRequest,
  /* 状态常量与账本函数原样透出（调用方不必再 require 一次 trace） */
  OUTCOME: trace.OUTCOME,
  summaryOf: trace.summaryOf,
}
