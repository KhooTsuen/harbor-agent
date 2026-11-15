/**
 * 一条恢复轨迹的**结算**（第二阶段第二轮验收）—— 它到底算不算修好了
 *
 * 从 `experience-trace.cjs` 拆出来（那边贴 300 行红线）。拆的边界很清楚：
 * **账本**（记下发生了什么：注入 / 失败 / 动作）留在 trace，
 * **结论**（这次恢复算不算数）在这里。两边都不读盘、不 require electron。
 *
 * ── 六条判据，缺一不可 ──────────────────────────────────────────
 *
 *   ① 采用过（`adopted`）—— 注入过 + 修法匹配 + 那个动作够格当修复
 *   ② 修复动作与验收动作是**两个不同事件**（一次调用不能既改东西又核实自己）
 *   ③ 独立验收通过（验证器自己去现场看，不读 `run.ok`）
 *   ④ 不是中断 / 取消 / 超时 / 截断 / 轮数耗尽
 *   ⑤ 没有「同指纹又失败」（那是反例，不是恢复）
 *   ⑥ 修复动作确实发生在失败之后（顺序由账本的 `actions` 保证）
 */
const actions = require('./experience-actions.cjs')

/** 一次恢复链的结束原因（别在别处写字面量） */
const OUTCOME = {
  RECOVERED: 'recovered', /* 采用 + 独立验收通过 */
  FAILED_AGAIN: 'failed_again', /* 采用之后同一指纹又失败（反例候选） */
  ABANDONED: 'abandoned', /* 换了别的做法，或用户否定，或没有真正的修复动作 */
  INTERRUPTED: 'interrupted', /* 中断 / 取消 / 超时 / 截断 / 轮数耗尽 —— 一律不结算 */
  PENDING: 'pending', /* 还在等 */
}

/** 不结算的结束原因（这几种绝不能算恢复成功） */
const NON_SETTLE = new Set([OUTCOME.INTERRUPTED])

/**
 * 给轨迹钉上「真正的修复动作」：必须是验收那一次**之外**的一个动作。
 *
 * @param {object} trace
 * @param {{ excludeToolCallId?: string, experienceRecipe?: string }} [options]
 * @returns {{ ok: boolean, action: object|null, why: string }}
 */
function settleFix(trace, options = {}) {
  if (!trace) return { ok: false, action: null, why: 'no_trace' }
  const picked = actions.pickRepair(trace, options)
  if (!picked.action) return { ok: false, action: null, why: picked.why }
  trace.fixToolCallId = String(picked.action.toolCallId ?? '')
  trace.fixRecipe = String(picked.action.recipeKey ?? '')
  trace.fixAt = Number(picked.action.at ?? 0)
  return { ok: true, action: picked.action, why: picked.why }
}

/**
 * 结算一条轨迹。
 *
 * @param {object} trace
 * @param {{ verified?: boolean, evidence?: string, toolCallId?: string, at?: number,
 *           interrupted?: boolean, failedAgain?: boolean }} input
 * @returns {{ outcome: string, settle: boolean, experienceId: string, reason: string }}
 */
function settle(trace, input = {}) {
  if (!trace) return { outcome: OUTCOME.PENDING, settle: false, experienceId: '', reason: 'no_trace' }
  const at = Number(input.at ?? Date.now())

  /* ④ 中断 / 取消 / 超时 / 截断 / 轮数耗尽 —— 一律不结算 */
  if (input.interrupted === true) {
    trace.outcome = OUTCOME.INTERRUPTED
    return { outcome: OUTCOME.INTERRUPTED, settle: false, experienceId: trace.experienceId, reason: 'interrupted' }
  }
  /* ⑤ 采用了，但同一指纹又失败 → 反例候选（同指纹由调用方先比对过） */
  if (input.failedAgain === true) {
    trace.outcome = OUTCOME.FAILED_AGAIN
    return { outcome: OUTCOME.FAILED_AGAIN, settle: false, experienceId: trace.experienceId, reason: 'failed_again' }
  }

  trace.verifyToolCallId = String(input.toolCallId ?? '')
  trace.verifyAt = at
  trace.independentlyVerified = input.verified === true

  /*
   * ② 修复动作必须存在，且**不能就是验收这一次**：
   *    一次调用既改东西又「独立核实」自己，那就不叫独立核实。
   *
   * ★ 这一条对**两条路都成立**：
   *   · 采用路（verified）：`adopted` 已经由注入账本证明
   *   · 探明路（candidate）：候选永不注入，靠的就是「失败身份 + 修复动作 + 独立验收」
   */
  const fix = settleFix(trace, { excludeToolCallId: trace.verifyToolCallId })
  if (!fix.ok) {
    trace.outcome = OUTCOME.ABANDONED
    trace.denyReason = trace.denyReason || fix.why
    return { outcome: OUTCOME.ABANDONED, settle: false, experienceId: trace.experienceId, reason: fix.why }
  }
  /* ③ 修复动作有了但验证器没确认 → 只算「试过」，不算验证 */
  if (input.verified !== true) {
    trace.outcome = OUTCOME.PENDING
    return { outcome: OUTCOME.PENDING, settle: false, experienceId: trace.experienceId, reason: 'not_verified' }
  }
  trace.outcome = OUTCOME.RECOVERED
  const why = trace.adopted ? 'adopted_and_verified' : 'discovered_and_verified'
  return { outcome: OUTCOME.RECOVERED, settle: true, experienceId: trace.experienceId, reason: why }
}

/**
 * 把一轮里**所有还没结算**的轨迹按「中断」收掉（请求结束 / 用户停止时调）。
 *
 * ★ 先结算再清账本：直接丢账本会让「已经成功了几次的证据」凭空消失，
 *   也会让审计看不出「这次是被停掉的」。
 *
 * @param {object} turn
 * @param {{ at?: number }} [options]
 * @returns {{ interrupted: number, total: number }}
 */
function interruptPending(turn, options = {}) {
  if (!turn) return { interrupted: 0, total: 0 }
  const at = Number(options.at ?? Date.now())
  let n = 0
  for (const one of turn.failures.values()) {
    if (one.outcome !== OUTCOME.PENDING) continue
    settle(one, { interrupted: true, at })
    n += 1
  }
  return { interrupted: n, total: turn.failures.size }
}

module.exports = { OUTCOME, NON_SETTLE, settleFix, settle, interruptPending }
