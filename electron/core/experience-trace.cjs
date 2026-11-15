/**
 * **恢复轨迹**（第二阶段）—— 一次失败到一次修复的因果链
 *
 * 属于**一次请求 / 执行阶段里的某次工具失败**，不是 `ExperienceItem` 的状态
 * （经验生命周期不新增同义状态）。轨迹活在内存里的「本轮账本」，按
 * requestId/phaseKey 隔离：并发会话、并行工具、子代理各记各的。
 *
 * 为什么要有：旧判断只有「库里有同工具同目标的候选，这次成功就 +1」，证明不了因果。
 * 现在要算验证必须同时满足：① 本轮注入过那条经验 ② 动作与经验做法匹配
 * ③ 动作在注入之后 ④ 作用域匹配 ⑤ 独立验证器确认 ⑥ 用户没中途否定这种做法。
 *
 * 不建并行事件系统：复用 toolCallId / retryOf / requestId / phaseKey / 经验库 /
 * tool-failure 特征 / 三个验证器；这一层只做归账。
 *
 * ⚠️ 不 require electron、不读盘（beginTurn 之外都是纯函数）。
 */
const fingerprint = require('./experience-recipe.cjs')

/** 一次恢复链的结束原因（别在别处写字面量） */
const OUTCOME = {
  RECOVERED: 'recovered', /* 采用 + 独立验收通过 */
  FAILED_AGAIN: 'failed_again', /* 采用之后同一指纹又失败（反例候选） */
  ABANDONED: 'abandoned', /* 换了别的做法，或用户否定 */
  INTERRUPTED: 'interrupted', /* 中断 / 取消 / 超时 / 截断 / 轮数耗尽 —— 一律不结算 */
  PENDING: 'pending', /* 还在等 */
}

/** 不结算的结束原因（第八条：这几种绝不能算恢复成功） */
const NON_SETTLE = new Set([OUTCOME.INTERRUPTED])

/**
 * 本轮账本 —— 按 requestId/phaseKey 隔离，进程内。
 *
 * 不落盘：它是**执行期**的临时事实（一次请求结束就该丢），落盘会变成第二份
 * 「经验状态」。需要留痕的部分（谁验证了、什么证据）已在 `item.verifications` 里。
 */
const turns = new Map()

/** 一个隔离单元的 key（同一请求的多个阶段各自独立） */
function turnKeyOf({ requestId = '', phaseKey = '', sessionId = '', taskId = '' } = {}) {
  const main = String(requestId || phaseKey || '')
  if (!main) return ''
  return `${main}|${String(phaseKey ?? '')}|${String(sessionId ?? '')}|${String(taskId ?? '')}`
}

/** 开（或取）一轮的账本 —— 同一 requestId 多次调用拿到同一份 */
function beginTurn(ids = {}) {
  const key = turnKeyOf(ids)
  if (!key) return null
  if (!turns.has(key)) {
    turns.set(key, {
      key,
      requestId: String(ids.requestId ?? ''),
      phaseKey: String(ids.phaseKey ?? ''),
      sessionId: String(ids.sessionId ?? ''),
      taskId: String(ids.taskId ?? ''),
      turn: Number(ids.turn ?? 0) || 0,
      /* 本轮注入了哪几条（id → { at, reasons }） */
      injected: new Map(),
      /* 失败轨迹：failureId → 轨迹 */
      failures: new Map(),
      /* 用户否定过哪些做法（按指纹） */
      denied: new Set(),
      seq: 0,
    })
  }
  return turns.get(key)
}

/** 只读拿一轮（不存在返回 null） */
function getTurn(ids = {}) {
  return turns.get(turnKeyOf(ids)) ?? null
}

/** 清掉一轮（请求结束 / 自检reset用） */
function endTurn(ids = {}) {
  const key = turnKeyOf(ids)
  if (!key) return false
  return turns.delete(key)
}

/** 仅供自检：清空全部账本 */
function resetAll() {
  turns.clear()
}

/** 记「这一轮把这些经验注入了提示」（只记 id 与命中理由，不记正文） */
function noteInjected(turn, experienceIds, reasons = []) {
  if (!turn) return 0
  const at = Date.now()
  let n = 0
  for (const id of Array.isArray(experienceIds) ? experienceIds : []) {
    const key = String(id ?? '')
    if (!key) continue
    turn.injected.set(key, { at, reasons: Array.isArray(reasons) ? reasons : [] })
    n += 1
  }
  return n
}

/** 这一轮注入过这条吗（返回注入时刻；没注入过返回 0） */
function injectedAt(turn, experienceId) {
  if (!turn) return 0
  return Number(turn.injected.get(String(experienceId ?? ''))?.at ?? 0) || 0
}

/** 用户否定了某种做法（按修法指纹） */
function noteDenied(turn, recipeKey) {
  if (!turn || !recipeKey) return false
  turn.denied.add(String(recipeKey))
  return true
}

/**
 * 记一次**失败**（工具调用返回 ok:false），返回它的轨迹。
 * 轨迹形状是**唯一一处定义**。
 *
 * @param {object} turn `beginTurn` 拿到的账本
 * @param {{ tool?: string, args?: object|null, text?: string, reasonCode?: string, recipeKey?: string,
 *           fingerprint?: string, toolCallId?: string, retryOf?: string, at?: number }} input
 * @returns {object|null}
 */
function noteFailure(turn, input = {}) {
  if (!turn) return null
  const at = Number(input.at ?? Date.now())
  turn.seq += 1
  const failureId = `${turn.key}#f${turn.seq}`
  const trace = {
    failureId,
    requestId: turn.requestId,
    phaseKey: turn.phaseKey,
    sessionId: turn.sessionId,
    taskId: turn.taskId,
    turn: turn.turn,
    /* 原失败特征（脱敏后的文本 + 原因码 + 修法指纹 + 结构化指纹） */
    tool: String(input.tool ?? ''),
    reasonCode: String(input.reasonCode ?? ''),
    /* 失败时用的是什么做法 —— 之后「换成别的做法」才算恢复动作（同做法重跑 = 环境自己好了） */
    failRecipe: String(input.recipeKey ?? ''),
    fingerprint: String(input.fingerprint ?? ''),
    text: String(input.text ?? '').slice(0, 240),
    toolCallId: String(input.toolCallId ?? ''),
    retryOf: String(input.retryOf ?? ''),
    failedAt: at,
    /* 后续修复（由 noteRecoveryAction 填） */
    fixToolCallId: '',
    fixRecipe: '',
    fixAt: 0,
    /* 最终验收（由 settle 填） */
    verifyToolCallId: '',
    verifyAt: 0,
    /* 命中并实际采用的经验 */
    experienceId: '',
    adopted: false,
    independentlyVerified: false,
    outcome: OUTCOME.PENDING,
    denyReason: '',
  }
  turn.failures.set(failureId, trace)
  return trace
}

/**
 * 记「为了修它做了什么」（在失败之后、验证之前发生的动作）。
 *
 * ★ 这里判断的是**采用**：动作的修法指纹与本轮注入过的某条经验一致，
 *   且那条经验确实在**这个失败之前**注入过 —— 才写 `adopted`。
 *   模型自述一律不用（不读任何模型文本）。
 *
 * @param {object} turn
 * @param {object} trace `noteFailure` 的返回
 * @param {{ tool?: string, args?: object|null, recipeKey?: string, toolCallId?: string,
 *           at?: number, candidates?: Array<{ id: string, recipeKey: string }> }} input
 *   `candidates` = 本轮注入过的经验及其修法指纹（调用方从库/上下文里取，这里不读盘）
 * @returns {{ adopted: boolean, experienceId: string, reason: string }}
 */
function noteRecoveryAction(turn, trace, input = {}) {
  if (!turn || !trace) return { adopted: false, experienceId: '', reason: 'no_trace' }
  const at = Number(input.at ?? Date.now())
  const recipe = String(input.recipeKey ?? '') || fingerprint.fingerprintOf({ tool: input.tool, args: input.args ?? null })
  trace.fixToolCallId = String(input.toolCallId ?? '')
  trace.fixRecipe = recipe
  trace.fixAt = at

  /* 用户中途否定过这种做法 → 不能算采用 */
  if (recipe && turn.denied.has(recipe)) {
    trace.denyReason = '用户否定过这种做法'
    return { adopted: false, experienceId: '', reason: 'denied' }
  }

  for (const one of Array.isArray(input.candidates) ? input.candidates : []) {
    const id = String(one?.id ?? '')
    if (!id) continue
    const injected = injectedAt(turn, id)
    /* ① 注入过 ② 注入在动作之前 ③ 修法一致 */
    if (!injected || injected > at) continue
    if (String(one?.recipeKey ?? '') !== recipe) continue
    trace.experienceId = id
    trace.adopted = true
    return { adopted: true, experienceId: id, reason: 'recipe_match' }
  }
  return { adopted: false, experienceId: '', reason: recipe ? 'no_injected_recipe_match' : 'no_recipe' }
}

/**
 * 结算一条轨迹。只有全部条件成立才算 `recovered`（调用方才能给经验 +1 验证）：
 * 采用 且 独立验收通过 且 不是中断/取消/超时/截断。
 *
 * @param {object} turn
 * @param {object} trace
 * @param {{ verified?: boolean, evidence?: string, toolCallId?: string, at?: number,
 *           interrupted?: boolean, failedAgain?: boolean }} input
 * @returns {{ outcome: string, settle: boolean, experienceId: string, reason: string }}
 */
function settle(turn, trace, input = {}) {
  void turn
  if (!trace) return { outcome: OUTCOME.PENDING, settle: false, experienceId: '', reason: 'no_trace' }
  const at = Number(input.at ?? Date.now())
  const denied = { outcome: OUTCOME.INTERRUPTED, settle: false, experienceId: trace.experienceId, reason: 'interrupted' }

  /* ⑧ 中断 / 取消 / 超时 / 截断 / 轮数耗尽 —— 一律不结算（不能算恢复成功） */
  if (input.interrupted === true) {
    trace.outcome = OUTCOME.INTERRUPTED
    return denied
  }
  if (input.failedAgain === true) {
    /* 采用了，但同一指纹又失败 → 这是**反例**候选（同指纹由调用方先比对过） */
    trace.outcome = OUTCOME.FAILED_AGAIN
    return { outcome: OUTCOME.FAILED_AGAIN, settle: false, experienceId: trace.experienceId, reason: 'failed_again' }
  }
  trace.verifyToolCallId = String(input.toolCallId ?? '')
  trace.verifyAt = at
  trace.independentlyVerified = input.verified === true
  if (!trace.adopted) {
    trace.outcome = OUTCOME.ABANDONED
    return { outcome: OUTCOME.ABANDONED, settle: false, experienceId: '', reason: 'not_adopted' }
  }
  if (input.verified !== true) {
    /* 采用了但没独立验收 → 只算「注入过 + 用过」，**不算验证**（第七条的独立性要求） */
    trace.outcome = OUTCOME.PENDING
    return { outcome: OUTCOME.PENDING, settle: false, experienceId: trace.experienceId, reason: 'not_verified' }
  }
  trace.outcome = OUTCOME.RECOVERED
  return { outcome: OUTCOME.RECOVERED, settle: true, experienceId: trace.experienceId, reason: 'adopted_and_verified' }
}

/**
 * 找出「这次失败与哪条已采纳的轨迹是同一指纹」（用于判反例）。
 *
 * ★ 只认**已结算为 recovered** 的轨迹（第二阶段第 8 条）：采用了但还没独立
 *   验收成功的（`pending`）不算「已验证过」，拿它判反例等于「刚试一次就判它错」。
 * ★ 指纹缺失时**不退回原因码**：那会把「同工具同目标的另一件事」当成同一问题，
 *   正是旧实现被否掉的那条口径。
 *
 * @param {object} turn
 * @param {{ fingerprint?: string }} input
 * @returns {object|null}
 */
function findAdoptedTrace(turn, input = {}) {
  if (!turn) return null
  const fp = String(input.fingerprint ?? '')
  if (!fp) return null
  for (const trace of turn.failures.values()) {
    if (!trace.adopted) continue
    if (trace.outcome !== OUTCOME.RECOVERED) continue
    if (trace.fingerprint === fp) return trace
  }
  return null
}

/** 本轮账本的可读摘要（诊断 / 自检用；不含正文） */
function summaryOf(turn) {  if (!turn) return { injected: 0, failures: 0, recovered: 0, adopted: 0 }
  const all = [...turn.failures.values()]
  return {
    injected: turn.injected.size,
    failures: all.length,
    adopted: all.filter((one) => one.adopted).length,
    recovered: all.filter((one) => one.outcome === OUTCOME.RECOVERED).length,
  }
}

module.exports = {
  OUTCOME,
  NON_SETTLE,
  turnKeyOf,
  beginTurn,
  getTurn,
  endTurn,
  resetAll,
  noteInjected,
  injectedAt,
  noteDenied,
  noteFailure,
  noteRecoveryAction,
  settle,
  findAdoptedTrace,
  summaryOf,
}
