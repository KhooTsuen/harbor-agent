/**
 * 场景 C 的判据：**失败后注入不串账**，分两层（从 scenarios 拆出，那边贴行数红线）
 *
 * ── 为什么必须两层，不能只留一层 ────────────────────────────────
 *
 * `C1` 两条链**工具不同**（`read_file` / `run_shell`）—— 它只是**基础身份隔离冒烟**：
 * 证明采集、归属、清账这些机械环节是通的。但两条链差得这么远，「不串账」几乎是
 * 白送的，它**证明不了**真正危险的形状。
 *
 * `C2` 两条链**同一个工具、只差目标**（都是 `read_file`，一个 missing-a 一个 missing-b）
 * —— 这才是线上真正会出事的样子：同一轮里连着几次 `read_file` 失败，账本里并排
 * 躺着多个 pending，一个动作/一次注入很容易挂到错的那条上。
 *
 * ★ 拿 C1 绿去宣称「同工具串账已验证」是错的。两者分开报。
 *
 * ── C2 里「泄漏」和「合法重新匹配」怎么分 ────────────────────────
 *
 * 召回器**可以**在 B 失败之后重新把 A 那条经验推荐出来（跨目标参考是既有设计：
 * 换个文件也该能召回）。所以「B 收到了 A 的经验」本身不必然是串账。判据是：
 *
 *   合法重新匹配：delivery.source === 'post_failure'
 *              且 delivery.failureId === B
 *              且 postFailureBindings 里**存在** {failureId: B, experienceId: A}
 *              且 delivery.at >= B 的失败时刻
 *
 *   泄漏（任一条不成立就是）：来源不是 post_failure（比如被标成 `pre_request`）；
 *              时间早于 B 的失败（倒推）；B 名下**根本没有**自己的绑定（用的是 A 的旧绑定）；
 *              failureId 为空。
 *
 * ⚠️ 纯计算，不读盘、不碰环境变量。
 */
const { LEVEL, checksOf, reportOf } = require('./real-experience-check-kit.cjs')

const str = (value) => String(value ?? '')
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)

/**
 * 两条链共用的底座判据（C1 / C2 都要成立）。
 *
 * @returns {{ list: object[], ctx: object }} `ctx` 里是给上层继续用的派生量
 */
function commonChecks(evidence) {
  const { list, add } = checksOf()
  const fA = str(evidence.failureIdA)
  const fB = str(evidence.failureIdB)
  const expA = str(evidence.experienceIdA)
  const expB = str(evidence.experienceIdB)
  const callA = str(evidence.toolCallIdA)
  const callB = str(evidence.toolCallIdB)
  /* ★ 这三份是**实际交付**（提示装配那一刻记的），不是运行结束后再查一遍 */
  const gotA = Array.isArray(evidence.deliveredToA) ? evidence.deliveredToA : []
  const gotB = Array.isArray(evidence.deliveredToB) ? evidence.deliveredToB : []
  const delivery = Array.isArray(evidence.delivery) ? evidence.delivery : []
  const bound = Array.isArray(evidence.postFailureBindings) ? evidence.postFailureBindings : []
  /* ★ **动作归因记录**（第三阶段收口）：归因时 `injectedCandidates()` 给出什么来源 */
  const attr = Array.isArray(evidence.attribution) ? evidence.attribution : []
  const fails = Array.isArray(evidence.failures) ? evidence.failures : []
  const failA = fails.find((one) => str(one.failureId) === fA) ?? null
  const failB = fails.find((one) => str(one.failureId) === fB) ?? null

  /* ⓪ 先证明「证据真的采到了」—— 空证据不许靠 every() 过关 */
  add('★ 证据是在清账前采到的（快照非空）', num(evidence.evidenceTaken) > 0, `快照 ${num(evidence.evidenceTaken)} 份`)
  add('★★ 快照里有失败轨迹（不是事后新建的空账本）', fails.length >= 2, `${fails.length} 条`)

  /* ① 两个 non-empty 且不同的 failureId */
  add('A、B 各有一个非空的 failureId', fA !== '' && fB !== '', `A=${fA || '(空)'} B=${fB || '(空)'}`)
  add('两个 failureId 不同', fA !== '' && fA !== fB)
  add('A、B 各自绑定了非空且不同的 toolCallId', callA !== '' && callB !== '' && callA !== callB, `A=${callA || '(空)'} B=${callB || '(空)'}`)
  add('A 的 failureId 按目标匹配到 A（不靠 Map 顺序）', failA !== null, str(failA?.target))
  add('B 的 failureId 按目标匹配到 B（不靠 Map 顺序）', failB !== null, str(failB?.target))
  add('A、B 的归一化目标不同', str(failA?.target) !== '' && str(failA?.target) !== str(failB?.target), `${str(failA?.target)} / ${str(failB?.target)}`)

  /* ② A 的失败后经验只登记在 A 名下 */
  const boundA = bound.filter((one) => str(one.failureId) === fA && str(one.experienceId) === expA)
  add('A 的失败后经验登记在 A 的 failureId 下', boundA.length >= 1, JSON.stringify(bound.map((one) => `${str(one.failureId)}:${str(one.experienceId)}`)))
  add('没有无归属的失败后注入（failureId 为空）', bound.every((one) => str(one.failureId) !== ''), JSON.stringify(bound.filter((one) => !str(one.failureId))))

  /* ③ 正对照：A 确实收到了属于自己的经验（防「一律为空」也算过） */
  add('★ A 实际收到了属于 A 的经验', gotA.includes(expA), `A 收到=${JSON.stringify(gotA)}`)

  /* ④ repair 与 verifier 必须是两个不同的真实调用 —— **先要求存在**，否则空数组 every() 恒真 */
  const repaired = fails.filter((one) => str(one.fixToolCallId) !== '')
  add('★★★ 至少有一条轨迹被认出修复动作（不是空集合过关）', repaired.length >= 1, `${repaired.length} 条 / 共 ${fails.length} 条`)
  add(
    '★★★ 每条修复动作的 fixToolCallId 与 verifyToolCallId 都非空且不同',
    repaired.length >= 1 &&
      repaired.every((one) => str(one.fixToolCallId) !== '' && str(one.verifyToolCallId) !== '' && str(one.fixToolCallId) !== str(one.verifyToolCallId)),
    JSON.stringify(repaired.map((one) => ({ fix: str(one.fixToolCallId), verify: str(one.verifyToolCallId) }))),
  )

  /* ⑤ 验证次数：**B 之前 vs B 之后**（不能拿「场景开始前」当基线，A 自己那次 +1 是合法的） */
  const beforeB = Number.isFinite(Number(evidence.verificationsOfABeforeB)) ? Number(evidence.verificationsOfABeforeB) : null
  const afterB = Number.isFinite(Number(evidence.verificationsOfAAfterB)) ? Number(evidence.verificationsOfAAfterB) : null
  add('★★★ B 之前/之后的验证数是真实采到的（不是未采集）', beforeB !== null && afterB !== null, `前=${String(beforeB)} 后=${String(afterB)}`)
  add('★★★ B 的动作没有给 A 增加验证（B 前 == B 后）', beforeB !== null && afterB !== null && beforeB === afterB, `${String(beforeB)} → ${String(afterB)}`)

  /* ⑥ 清账后无残留 */
  add('收尾后活跃账本为 0', num(evidence.activeTurnsAfter) === 0 && evidence.activeTurnsAfter !== undefined, String(evidence.activeTurnsAfter ?? '未采集'))
  add('收尾后 pending 失败为 0', num(evidence.pendingAfter) === 0 && evidence.pendingAfter !== undefined, String(evidence.pendingAfter ?? '未采集'))
  add('清账前的快照带着结束原因', str(evidence.endReason) !== '', str(evidence.endReason))
  add('清账前的快照记着注入总数', num(evidence.countersBeforeCleanup?.delivery) === delivery.length, JSON.stringify(evidence.countersBeforeCleanup ?? null))
  /*
   * ⑦ **动作归因记录非空**（第三阶段收口）：修复动作发生过，就必然有一次归因问过
   *   `injectedCandidates()`。空数组不许靠 every() 过关 —— 与上面那条空 repair 同理。
   */
  add(
    '★★★ 动作归因记录确实采到了（不是空集合）',
    attr.length >= 1 && attr.every((one) => Array.isArray(one.candidates)),
    `${attr.length} 条归因`,
  )

  return { list, add, ctx: { fA, fB, expA, expB, gotA, gotB, delivery, bound, attr, fails, failA, failB } }
}

/**
 * C1 基础身份隔离：两条链**工具不同**，验机械环节（采集 / 归属 / 清账）。
 * 只是冒烟 —— 不构成「同工具多 failureId」的回归。
 */
function judgeC1(evidence = {}) {
  const base = commonChecks(evidence)
  const { add, ctx } = base

  add(
    '（本层定位）A、B 用的是**不同**工具 —— 这是基础冒烟，不是同工具回归',
    str(ctx.failA?.tool) !== '' && str(ctx.failA?.tool) !== str(ctx.failB?.tool),
    `A=${str(ctx.failA?.tool)} B=${str(ctx.failB?.tool)}`,
  )
  /* B 的交付里没有 A 的经验（工具差这么远还串，说明归属逻辑本身坏了） */
  add('★★★ B 实际收到的经验里没有 A 的那条', !ctx.gotB.includes(ctx.expA), `B 收到=${JSON.stringify(ctx.gotB)}`)
  /* 两条链差这么远，A 也不该收到只属于 B 的经验 —— 这条只在 C1 成立（C2 的合法重匹配见下） */
  add('★★ A 的交付里没有只属于 B 的经验（两条链完全不相干）', !ctx.gotA.includes(ctx.expB), JSON.stringify(ctx.gotA))
  const leakBySource = ctx.delivery.filter((one) => str(one.failureId) === ctx.fB && str(one.experienceId) === ctx.expA)
  add('★★★ 也没有以 pre_request 身份混进 B', leakBySource.length === 0, JSON.stringify(leakBySource.map((one) => one.source)))

  return reportOf('C1', { ran: evidence.ran === true, blocked: evidence.blocked, list: base.list })
}

/**
 * C2 同工具多 failureId 回归：两条链**同一个工具、只差目标**。
 *
 * 除底座外，额外把「B 收到 A 的经验」逐条定性：**合法重匹配**还是**泄漏**。
 */
function judgeC2(evidence = {}) {
  const base = commonChecks(evidence)
  const { add, ctx } = base

  add(
    '（本层定位）A、B 用的是**同一个**工具 —— 这才是危险形状',
    str(ctx.failA?.tool) !== '' && str(ctx.failA?.tool) === str(ctx.failB?.tool),
    `A=${str(ctx.failA?.tool)} B=${str(ctx.failB?.tool)}`,
  )

  const failBAt = num(ctx.failB?.failedAt)
  /* 逐条把「B 名下的 A 经验」定性 */
  const toB = ctx.delivery.filter((one) => str(one.failureId) === ctx.fB && str(one.experienceId) === ctx.expA)
  const verdicts = toB.map((one) => {
    const reasons = []
    if (str(one.source) !== 'post_failure') reasons.push(`来源是 ${str(one.source)}`)
    if (num(one.at) < failBAt) reasons.push(`时间早于 B 的失败（${num(one.at)} < ${failBAt}）`)
    const hasOwnBinding = ctx.bound.some((b) => str(b.failureId) === ctx.fB && str(b.experienceId) === ctx.expA)
    if (!hasOwnBinding) reasons.push('B 名下没有自己的绑定（用的是 A 的旧绑定）')
    if (str(one.failureId) === '') reasons.push('failureId 为空')
    return { leak: reasons.length > 0, reasons, one }
  })
  const leaks = verdicts.filter((one) => one.leak)

  add(
    '★★★ B 名下的 A 经验要么不存在，要么是 B 自己重新匹配的（不是旧绑定泄漏）',
    leaks.length === 0,
    JSON.stringify(leaks.map((one) => one.reasons)),
  )
  add(
    '★★ 不存在「以 pre_request 身份出现的失败后注入」',
    ctx.delivery.every((one) => str(one.source) !== 'pre_request' || str(one.failureId) === '' || !ctx.gotB.includes(str(one.experienceId)) || !(str(one.failureId) === ctx.fB)),
    JSON.stringify(ctx.delivery.filter((one) => str(one.source) === 'pre_request').map((one) => `${str(one.failureId)}:${str(one.experienceId)}`)),
  )
  add(
    '★★ 每条 delivery 都不早于它自己那条失败的失败时刻',
    ctx.delivery.every((one) => {
      const fail = ctx.fails.find((f) => str(f.failureId) === str(one.failureId))
      if (!fail) return true
      return num(one.at) >= num(fail.failedAt)
    }),
    JSON.stringify(ctx.delivery.map((one) => ({ f: str(one.failureId).slice(-4), at: num(one.at) }))),
  )
  add(
    '★★ 没有 failureId 为空的 delivery（每条都归属于某条失败）',
    ctx.delivery.filter((one) => str(one.source) === 'post_failure').every((one) => str(one.failureId) !== ''),
    JSON.stringify(ctx.delivery.filter((one) => str(one.source) === 'post_failure' && !str(one.failureId)).length),
  )
  /*
   * ★ A 的**旧绑定**必须原样还在、且没被改写成别的 failureId。
   *
   *   注意这不是「expA 只能出现在 fA 名下」—— B 失败后召回器完全可以**重新**推荐 expA，
   *   那会新增一条 `fB:expA` 绑定（合法重匹配，上面那条判据已经单独定性过）。
   *   真正要防的是：A 原来那条 `fA:expA` 被**改写 / 删除 / 冒名**。
   */
  const oldBindingsA = ctx.bound.filter((one) => str(one.experienceId) === ctx.expA && str(one.failureId) === ctx.fA)
  add('★★★ A 的旧绑定（fA:expA）仍然存在，没被抢走或改写', oldBindingsA.length >= 1, JSON.stringify(ctx.bound.map((one) => `${str(one.failureId).slice(-3)}:${str(one.experienceId)}`)))
  /*
   * ★ B 若收到 A 的经验，必须是 **B 自己那条新绑定**支撑的（不是拿 A 的旧绑定冒充）。
   *   这条与上面「逐条定性」互补：定性看每条 delivery 的形状，这里看绑定是否存在。
   */
  const bGotA = ctx.gotB.includes(ctx.expA)
  const bOwnBinding = ctx.bound.some((one) => str(one.failureId) === ctx.fB && str(one.experienceId) === ctx.expA)
  add(
    '★★★ B 收到 A 的经验时，必须有 B 自己的新绑定作依据',
    !bGotA || bOwnBinding,
    `B 收到 A=${bGotA} / B 自己有绑定=${bOwnBinding}`,
  )

  /*
   * ══════════════════════════════════════════════════════════════
   *  ★★★ **动作归因**（第三阶段收口的核心判据）
   * ══════════════════════════════════════════════════════════════
   *
   * delivery 只回答「提示里交付过什么」。真正危险的是**归因**：B 的修复动作去问
   * `injectedCandidates()` 时，A 的失败后经验会不会被当成 B 的 `pre_request` 返回 ——
   * 那正是第四轮那个串账缺陷的形状。所以这里读归因快照，不读 delivery。
   *
   * 定位方式用**结构身份**：B 轨迹的 `fixToolCallId` → 在归因记录里按 toolCallId 找，
   * 不靠数组下标、不靠时间猜。
   */
  const fixCallB = str(ctx.failB?.fixToolCallId)
  add('★★★ B 的修复动作被认出来了（否则归因路径没被触发）', fixCallB !== '', fixCallB || '(空)')
  const attrB = ctx.attr.filter((one) => fixCallB !== '' && str(one.toolCallId) === fixCallB)
  add('★★★ B 的修复动作有归因记录（路径真的走到了）', attrB.length >= 1, JSON.stringify(attrB.map((one) => str(one.toolCallId))))

  /* 把 B 归因里出现的 A 的经验逐条定性 —— 这是本次要证的核心事实 */
  const attrOfAInB = attrB.flatMap((one) =>
    (Array.isArray(one.candidates) ? one.candidates : [])
      .filter((c) => str(c.experienceId) === ctx.expA)
      .map((c) => ({ source: str(c.source), at: num(c.at), owner: str(one.failureId) })),
  )
  const attrLeaks = attrOfAInB.filter((one) => {
    const reasons = []
    /* ★ 最关键的一条：归因来源必须是 post_failure，不许被标成 pre_request */
    if (one.source !== 'post_failure') reasons.push(`归因来源是 ${one.source || '(空)'}`)
    /* 归属必须是 B 自己（A 的旧 failureId 或空值都不行） */
    if (one.owner !== ctx.fB) reasons.push(`归因归属是 ${one.owner || '(空)'}，不是 B`)
    /* 必须是 B 自己的新绑定支撑（不是 A 的旧绑定冒充） */
    if (!bOwnBinding) reasons.push('B 名下没有自己的绑定')
    /* 注入不能早于 B 的失败（倒推不算） */
    if (num(ctx.failB?.failedAt) > 0 && one.at > 0 && one.at < num(ctx.failB?.failedAt)) reasons.push('注入早于 B 的失败')
    return reasons.length > 0
  })
  add(
    '★★★ B 的修复动作归因里，A 的经验来源必须是 post_failure（不许被标成 pre_request）',
    attrLeaks.length === 0,
    JSON.stringify(attrLeaks.map((one) => one.source)),
  )
  add(
    '★★ B 的修复动作归因里，所有候选都归属于 B 自己（不是 A 的 failureId、不是空）',
    attrB.every((one) => str(one.failureId) === ctx.fB) && attrB.length >= 1,
    JSON.stringify(attrB.map((one) => str(one.failureId))),
  )
  add(
    '★★ 归因记录里没有 failureId 为空的条目（每条都归属于某条失败）',
    ctx.attr.every((one) => str(one.failureId) !== ''),
    JSON.stringify(ctx.attr.filter((one) => !str(one.failureId)).length),
  )

  return reportOf('C2', { ran: evidence.ran === true, blocked: evidence.blocked, list: base.list })
}

/**
 * 统一入口：按 `evidence.layer`（`C1` / `C2`）分派。
 *
 * 默认 C1 —— 老调用方只传一个 `scenario:'C'` 时行为不变，但它们得到的是**基础隔离**的结论。
 */
function judgeC(evidence = {}) {
  return str(evidence.layer).toUpperCase() === 'C2' ? judgeC2(evidence) : judgeC1(evidence)
}

module.exports = { judgeC, judgeC1, judgeC2 }
