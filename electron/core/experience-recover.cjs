/**
 * **成功路径的因果编排**（从 `experience-causal.cjs` 拆出，那边贴 300 行红线）
 *
 * 回答一个问题：这次成功，算不算「修好了某条失败」？
 *
 * ── 两条明确分开的路（第三轮验收缺口①）────────────────────────
 *
 *   ① **采用**（只对 verified）：本轮注入过这条经验 + 这个动作与它的 recipe 匹配
 *      + 动作**够格当修复**（与失败有结构化关联，不是侦察、不是原命令重跑）
 *      → 独立验收后 +1。
 *   ② **探明**（只对 candidate）：候选**永不注入**，所以它靠的是
 *      「同一失败身份 → 明确修复动作 → 独立验收」积累证据。
 *      ★ 它**不需要、也不允许**伪装成被注入。
 *   ③ 其余一律 `none`（一个字节都不写）。
 *
 * ── 谁属于哪条失败：唯一归属 ────────────────────────────────
 *
 * 旧实现先找同工具、找不到就退回「**最近的任意其他工具** pending 失败」——
 * 两条 pending 时会把动作挂到最近那条（而不是它真修的那条），并行工具尤其糟。
 * 现在按 `experience-actions.relatesTo` 筛，**只在唯一时才绑定**，否则不猜。
 */
const store = require('./experience-store.cjs')
const trace = require('./experience-trace.cjs')
/* ★ 动作归因记录在账本本体（`noteAttribution`），与 `noteDelivery` 同源 */
const ledger = require('./experience-ledger.cjs')
const recipe = require('./experience-recipe.cjs')
const actions = require('./experience-actions.cjs')
const verify = require('./experience-verify.cjs')

const causalSettle = require('./experience-causal-settle.cjs')
const settleWithCertify = causalSettle.settleWithCertify
const attribution = require('./experience-attribution.cjs')
const { injectedCandidates, turnOf } = attribution

/** 给本轮所有还没结算的失败轨迹记一次「中间动作」（除它自己之外的调用） */
function tick(turn, skipId = '') {
  if (!turn) return
  for (const one of turn.failures.values()) {
    if (one.outcome !== trace.OUTCOME.PENDING) continue
    if (skipId && one.failureId === skipId) continue
    one.actionsAfter = Number(one.actionsAfter ?? 0) + 1
  }
}

/** 这次成功是不是**这条失败**的验收（同工具 + 同目标；都无目标时只看工具） */
function isVerifierOf(pending, toolName, target) {
  if (String(pending.tool ?? '') !== toolName) return false
  const failTarget = String(pending.target ?? '')
  const want = String(target ?? '')
  return want === '' || want === failTarget
}

/** 这次失败对应的候选（探明路用；候选永不注入，靠证据积累） */
function candidateForFailure(pending, fp) {
  if (!pending) return null
  const want = String(fp ?? pending.fingerprint ?? '')
  if (!want) return null
  const hit = store.list({ includeClosed: false }).filter((item) => {
    if (item.status !== 'candidate') return false
    if (String(item.tool ?? '') !== String(pending.tool ?? '')) return false
    if (String(item.target ?? '') !== String(pending.target ?? '')) return false
    /*
     * ★ 用**同一个函数现算**（第三轮验收缺口①的最后一环）：
     *   条目上并没有持久化的 `fingerprint` 字段（只有 `triggerText`），
     *   旧写法读它 → 恒为 undefined ≠ 轨迹指纹 → 候选永远认不回来。
     *   `fingerprintOfFailure` 同时认 `text` 与 `triggerText`，所以两边算得出同一个值。
     */
    return attribution.fingerprintOfFailure(item) === want
  })
  return hit.length === 1 ? hit[0] : null
}

/**
 * 成功路径的因果结算。
 *
 * @returns {{ handled: boolean, action: string, item?: object, promoted?: boolean, reason: string }}
 *   `handled:false` = 本轮没有相关失败轨迹（调用方按自己的其余规则走）
 */
function tryRecover(input = {}) {
  const turn = turnOf(input)
  if (!turn) return { handled: false, action: 'none', reason: 'no_turn' }
  const toolName = String(input.toolName ?? '')
  const recipeKey = recipe.fingerprintOf({ tool: toolName, args: input.args ?? null })
  const callId = String(input.opportunityId ?? '')
  const target = String(input.feature?.target ?? '')

  /* 这条动作在修哪一次失败？结构化筛 + 唯一才绑定（见文件头） */
  const pendings = [...turn.failures.values()].filter((one) => one.outcome === trace.OUTCOME.PENDING)
  const relevant = pendings.filter((one) =>
    actions.relatesTo(one, { tool: toolName, target, dependsOn: input.dependsOn }),
  )
  if (relevant.length > 1) {
    /* 多条都说得通 → 不猜（猜错就是把无关动作记成修复） */
    tick(turn)
    return { handled: true, action: 'none', reason: 'ambiguous_failure_owner' }
  }
  const pending = relevant[0] ?? null
  if (!pending) {
    tick(turn)
    return { handled: false, action: 'none', reason: 'no_pending' }
  }

  /*
   * ① 先把这个动作记进序列。它可能是修复动作，也可能是验收动作 ——
   *    由 `experience-actions.pickRepair` 在结算时判，**判定永远排除验收那一次**。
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
  const changed = said.accepted === true
  const candidates = injectedCandidates(turn, input.args ?? null, {
    failureId: String(pending.failureId ?? ''),
  })
  const act = trace.noteRecoveryAction(turn, pending, {
    tool: toolName,
    args: input.args ?? null,
    target,
    recipeKey,
    toolCallId: callId,
    targetChanged: changed,
    /* ★ 显式依赖（「这个配置就是那条命令的输入」）—— 只有调用方明说才传 */
    dependsOn: input.dependsOn,
    candidates,
  })
  /*
   * ★ **动作归因快照**（第三阶段收口）：把 `injectedCandidates()` **刚才真实返回**的
   *   来源记下来。`delivery` 只证明「提示交付过什么」，证明不了「归因时它被当成谁的候选」——
   *   而串账恰恰发生在归因这一步（A 的失败后经验被当成 B 的 `pre_request`）。
   *
   *   记的是生产函数的真实返回值，不是调用方重新推算的第二套算法。
   */
  ledger.noteAttribution(turn, {
    failureId: String(pending.failureId ?? ''),
    toolCallId: callId,
    tool: toolName,
    target,
    adopted: act.adopted === true,
    candidates,
  })

  /* 用了注入过的那条经验，而且这个动作真的够格当修复 → 走「采用」 */
  const verdict = actions.isRepair(pending, {
    recipeKey,
    tool: toolName,
    target,
    targetChanged: changed,
    dependsOn: input.dependsOn,
  })
  if (act.adopted && verdict.repair) {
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
   * ★ 跨工具的动作只是**修复证据**，不是这条失败的验收：
   *   「`run_shell` 挂了 → `write_file` 补上配置 → 再跑 `run_shell` 通过」里，
   *   `write_file` 那一步不能把轨迹结算掉 —— 后面真正的验收还要用到它。
   */
  if (!isVerifierOf(pending, toolName, target)) {
    tick(turn, pending.failureId)
    return { handled: true, action: 'none', reason: 'action_recorded' }
  }

  /* ② 探明候选：候选从不注入，靠「失败身份 + 修复动作 + 独立验收」 */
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
  const settled = settleWithCertify({ turn, pending, input, toolName, experienceId: cand.id })
  tick(turn, pending.failureId)
  return settled
}

module.exports = { tryRecover, tick, isVerifierOf, candidateForFailure }
