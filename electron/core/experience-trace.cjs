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
const actions = require('./experience-actions.cjs')
/* 结算（结论）在 experience-settle；账本本体（Map + 键 + 诊断）在 experience-ledger */
const settleMod = require('./experience-settle.cjs')
const ledger = require('./experience-ledger.cjs')

/** 结束原因与「不结算」集合的唯一来源（本文件只是转出，不再定义一份） */
const OUTCOME = settleMod.OUTCOME
const NON_SETTLE = settleMod.NON_SETTLE
const settle = settleMod.settle
const settleFix = settleMod.settleFix
const interruptPending = settleMod.interruptPending

/*
 * 账本身份规则只有一处：`experience-ledger.turnKeyOf`（**taskId 不进主键**）。
 * 本文件不再自己算键、也不再自己存 Map —— 曾经两处各存一份，收尾键一错就残留。
 */
const {
  turnKeyOf,
  beginTurn,
  getTurn,
  endTurn,
  endTurnsBySession,
  turnsOfSession,
  activeTurnCount,
  pendingFailureCount,
  turnCountOfSession,
  noteDelivery,
  resetAll,
} = ledger
/**
 * 记「这一轮把这些经验注入了提示」（只记 id 与命中理由，不记正文）。
 *
 * ★ 同时记一条 **delivery**（实际交付）：这个函数的调用点就是「这批经验要进正文交给模型」
 *   的那一刻（`loop-section` 装配完 `text` 立刻调），所以它是交付时刻的**唯一证据源**。
 *   `injected` 回答「选中了谁」，`delivery` 回答「模型实际收到了谁」—— 场景 C 要的是后者。
 */
function noteInjected(turn, experienceIds, reasons = []) {
  if (!turn) return 0
  const at = Date.now()
  const why = Array.isArray(reasons) ? reasons : []
  let n = 0
  const delivered = []
  for (const id of Array.isArray(experienceIds) ? experienceIds : []) {
    const key = String(id ?? '')
    if (!key) continue
    turn.injected.set(key, { at, reasons: why })
    delivered.push({ source: 'pre_request', experienceId: key, at, reasons: why })
    n += 1
  }
  ledger.noteDelivery(turn, delivered)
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
 *           fingerprint?: string, target?: string, failureTargets?: string[],
 *           toolCallId?: string, retryOf?: string, at?: number }} input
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
    /*
     * ★ 归一化后的**目标**（第二轮验收缺口①）：比对「同一件事」要它，
     *   旧轨迹没存它，于是 `item.target !== pending.target` 恒成立 —— 候选永远认不回来。
     */
    target: String(input.target ?? ''),
    /* 失败点名的资源集合（结构化：归一化目标 + 参数里的 path/dir，不解析模型话） */
    failureTargets: Array.isArray(input.failureTargets) ? input.failureTargets.filter(Boolean) : [],
    /* 失败时用的是什么做法 —— 之后「换成别的做法」才算恢复动作（同做法重跑 = 环境自己好了） */
    failRecipe: String(input.recipeKey ?? ''),
    fingerprint: String(input.fingerprint ?? ''),
    text: String(input.text ?? '').slice(0, 240),
    toolCallId: String(input.toolCallId ?? ''),
    retryOf: String(input.retryOf ?? ''),
    failedAt: at,
    /* 后续动作序列（由 noteAction 填，顺序即发生顺序） */
    actions: [],
    /* 后续修复（由 settleFix 填 —— **必须是验收那一次之外的动作**） */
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
 * 记一个「失败之后发生的动作」（工具 / 目标 / 参数形状 / recipe / toolCallId / 顺序）。
 *
 * ★ 缺口②：旧实现只在**最后一次成功**时调一次，于是「随便读个文件 → 原命令成功」
 *   也能被认成采用。现在每个动作都记，而「谁是真正的修复动作」由
 *   `experience-actions.pickRepair` 判 —— **验收那一次永远被排除在外**。
 *
 * @param {object} turn
 * @param {object} trace `noteFailure` 的返回
 * @param {{ tool?: string, args?: object|null, target?: string, recipeKey?: string,
 *           toolCallId?: string, at?: number, targetChanged?: boolean,
 *           dependsOn?: string[],
 *           candidates?: Array<{ id: string, recipeKey: string, at?: number, source?: string }> }} input
 *   `candidates` = 本轮注入过的经验及其修法指纹（调用方从库取，这里不读盘）
 * @returns {{ adopted: boolean, experienceId: string, reason: string, action: object|null }}
 */
function noteRecoveryAction(turn, trace, input = {}) {
  if (!turn || !trace) return { adopted: false, experienceId: '', reason: 'no_trace', action: null }
  const at = Number(input.at ?? Date.now())
  const recipeKey =
    String(input.recipeKey ?? '') || fingerprint.fingerprintOf({ tool: input.tool, args: input.args ?? null })

  /* ① 先把这次动作记进序列（无论它是不是修复动作 —— 反例与诊断都要看它） */
  const action = actions.noteAction(trace, {
    tool: input.tool,
    target: input.target ?? actions.targetOfAction(input.tool, input.args ?? null),
    argsShape: recipeKey,
    recipeKey,
    toolCallId: input.toolCallId,
    at,
    targetChanged: input.targetChanged === true,
    /* ★ 显式依赖随动作一起记下（判「够不够格当修复」时要用） */
    dependsOn: input.dependsOn,
  })

  /* 用户中途否定过这种做法 → 不能算采用 */
  if (recipeKey && turn.denied.has(recipeKey)) {
    trace.denyReason = '用户否定过这种做法'
    return { adopted: false, experienceId: '', reason: 'denied', action }
  }

  /*
   * ② 判「采用」：注入过 + 注入早于动作 + 修法一致 + **这个动作真的够格当修复**。
   *
   * ★ 最后一条是缺口②的核心：只看「修法一致」时，一次 `read_file`（侦察）
   *   也会被认成采用；加上 `isRepair` 之后，侦察类动作不再冒充修复。
   */
  for (const one of Array.isArray(input.candidates) ? input.candidates : []) {
    const id = String(one?.id ?? '')
    if (!id) continue
    /*
     * 注入时刻从候选自带那份取（`injectedCandidates` 已按来源分别给出：
     * 请求前注入取 `turn.injected` 的时刻，失败后注入取 `postFailure` 的时刻）。
     * 回退到 `injectedAt` 只为兼容不经过 `injectedCandidates` 的老调用方。
     */
    const injected = Number(one?.at ?? 0) || injectedAt(turn, id)
    if (!injected || injected > at) continue
    if (String(one?.recipeKey ?? '') !== recipeKey) continue
    trace.experienceId = id
    trace.adopted = true
    return { adopted: true, experienceId: id, reason: 'recipe_match', action }
  }
  return {
    adopted: false,
    experienceId: '',
    reason: recipeKey ? 'no_injected_recipe_match' : 'no_recipe',
    action,
  }
}

/**
 * 结算一条轨迹（兼容旧签名 `settle(turn, trace, input)`）。
 *
 * ★ 真正的判据在 `experience-settle.cjs`（唯一一处）；这里只是把第一个参数
 *   （账本）吃掉 —— 账本已经通过 `trace.actions` / `trace.adopted` 参与了判断。
 */
function settleOf(turn, trace, input = {}) {
  void turn
  return settle(trace, input)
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
function summaryOf(turn) {
  if (!turn) return { injected: 0, postFailure: 0, failures: 0, recovered: 0, adopted: 0, actions: 0 }
  const all = [...turn.failures.values()]
  return {
    /* 请求开始前注入的（采用判据只认这一批 + 绑定本 failure 的那批） */
    injected: turn.injected.size,
    /* 失败后注入的：**单独派生**，只给诊断看，不参与采用判据 */
    postFailure: turn.postFailure instanceof Map ? turn.postFailure.size : 0,
    failures: all.length,
    adopted: all.filter((one) => one.adopted).length,
    recovered: all.filter((one) => one.outcome === OUTCOME.RECOVERED).length,
    /* 记下来的动作总数：诊断「为什么没认成采用」时要看它 */
    actions: all.reduce((sum, one) => sum + (Array.isArray(one.actions) ? one.actions.length : 0), 0),
  }
}

module.exports = {
  OUTCOME,
  NON_SETTLE,
  turnKeyOf,
  beginTurn,
  getTurn,
  endTurn,
  endTurnsBySession,
  turnsOfSession,
  activeTurnCount,
  pendingFailureCount,
  turnCountOfSession,
  resetAll,
  /* ★ 必须导出：`experience-causal.notePostFailureInjected` 调它记「实际交付」。
     漏了会被 `afterRun` 的 catch 静默吞掉 —— 实证过：delivery 恒为空而判据全绿。 */
  noteDelivery,
  noteInjected,
  injectedAt,
  noteDenied,
  noteFailure,
  noteRecoveryAction,
  settleFix,
  /* 旧签名 `settle(turn, trace, input)` 仍然可用（调用方不必一次改完） */
  settle: settleOf,
  interruptPending,
  findAdoptedTrace,
  summaryOf,
}
