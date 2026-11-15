/**
 * 因果结算的**两个动作**（从 `experience-causal.cjs` 拆出，那边贴 300 行红线）
 *
 * 拆的边界很清楚：**「这次成功算不算修好」的编排**留在 causal，
 * **「怎么把结论落进账本与经验库」**在这里。两边都不读盘之外的东西。
 *
 * 两个函数都得守住同一条底线：**同一请求对同一条经验最多计一次** ——
 * 否则「一轮里连调三次同一工具」就能把验证门槛刷满（那正是要防的刷次数）。
 */
const store = require('./experience-store.cjs')
const certify = require('./experience-certify.cjs')
const trace = require('./experience-trace.cjs')

/**
 * 把「那个修复动作」写成人话（进 `repair.evidence`，升级后就是推荐做法）。
 *
 * ★ 只描述**动作本身**（改了哪个资源 / 换了什么命令），不写成
 *   「再次读取成功」「退出码为 0」—— 那些是验收结论，不是解决办法。
 *
 * @param {object|null} action 账本里的动作
 * @returns {string}
 */
function describeRepair(action) {
  if (!action) return ''
  const tool = String(action.tool ?? '')
  const target = String(action.target ?? '')
  const key = String(action.recipeKey ?? '')
  const kind = key.split('|').pop()
  const how = {
    create_missing: '建出缺失的',
    overwrite: '写入',
    precise_replace: '精确替换',
    retry_with_current: '按当前内容重试替换',
    cwd: '换到正确工作目录后运行',
    script: '改成脚本文件再运行',
    command: '换用另一条命令',
  }[kind]
  if (tool === 'run_shell' || tool === 'run_project_test') {
    const shape = key.split('|').slice(1, -1).join('|')
    return `${how ?? '换做法'}：${shape || tool}`
  }
  if (!how && !target) return tool
  return `${how ?? tool}${target ? ` ${target}` : ''}`.trim()
}

/**
 * 采用（或探明）之后的**独立验收 + 结算**。判据只有 `experience-certify` 一处。
 *
 * @returns {{ handled: boolean, action: string, item?: object, promoted?: boolean, reason: string }}
 */
function settleWithCertify({ turn, pending, input, toolName, experienceId }) {
  /* 同一轮对同一条经验最多计一次 */
  turn.counted = turn.counted instanceof Set ? turn.counted : new Set()
  if (turn.counted.has(experienceId)) {
    trace.settle(turn, pending, { verified: false, toolCallId: String(input.opportunityId ?? '') })
    return { handled: true, action: 'none', item: store.get(experienceId), reason: 'same_request_already_counted' }
  }
  const item = store.get(experienceId)
  const callId = String(input.opportunityId ?? '')
  /*
   * ★ **先判资格，再去核验证**（第二轮验收缺口②的最后一环）。
   *   `certifySuccess` 是**有副作用的**：它内部会 `recordVerification` 记账。
   *   旧顺序是「先 certify（已记账）→ 再 settle（判出没有独立修复动作）」，
   *   于是「注入过 + 什么都没做 + 原样重跑」那一次已经涨了一格验证次数，
   *   结算结果却是 abandoned —— 账和结论对不上。
   *   现在：没有独立修复动作就**不碰验证器**，一个字节都不写。
   */
  const pre = trace.settleFix(pending, { excludeToolCallId: callId })
  if (!pre.ok) {
    trace.settle(turn, pending, { verified: false, toolCallId: callId })
    return { handled: true, action: 'none', item, reason: pre.why }
  }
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
    /*
     * ★ 把**账本挑出来的修复动作**交给 certify（第三轮验收缺口②）：
     *   repair 的 tool / recipeKey / target / toolCallId 全部来自那个动作，
     *   而不是这次验收调用的参数 —— 后者是「症状消失」，不是「解决办法」。
     */
    repair: {
      tool: String(pre.action?.tool ?? ''),
      recipeKey: String(pre.action?.recipeKey ?? ''),
      target: String(pre.action?.target ?? ''),
      toolCallId: String(pre.action?.toolCallId ?? ''),
      evidence: describeRepair(pre.action),
      at: Number(pre.action?.at ?? 0),
    },
  })
  const settled = trace.settle(turn, pending, {
    verified: certified.accepted === true,
    evidence: certified.evidence ?? '',
    toolCallId: String(input.opportunityId ?? ''),
  })
  if (settled.settle) {
    turn.counted.add(experienceId)
    return {
      handled: true,
      action: certified.promoted ? 'promoted' : certified.reason === 'adopted' ? 'adopted' : 'verified',
      item: store.get(experienceId),
      promoted: certified.promoted,
      reason: certified.reason,
    }
  }
  /* 修过但独立验收没过 → 只算「试过」，**不算验证** */
  return { handled: true, action: 'adopted_unverified', item, reason: settled.reason }
}

/**
 * 精确反例：只有「注入过 + 采用过 + 已独立验收 + 同指纹又失败」才暂停。
 *
 * @param {{ turn: object, fp: string, input?: object }} args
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

module.exports = { settleWithCertify, tryContradiction, describeRepair }
