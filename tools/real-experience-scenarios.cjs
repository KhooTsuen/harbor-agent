/**
 * 真实模型验收的**判据**（纯函数：吃结构化证据，吐等级 + 逐条结论）
 *
 * ── 为什么判据要单独一个文件 ────────────────────────────────────
 * 证据收集（跑 Electon / 发真请求）与「这些证据够不够格说成功」是两件事：
 * 前者慢、要凭证、会联网；后者纯计算、可离线重放。混在一起的话，想复核一次
 * 判据就得再花一次真钱。
 *
 * ── 等级只有五种，不许混用 ──────────────────────────────────────
 *   `REAL_MODEL_PASS`   真模型 + 真工具链 + 判据全满足
 *   `SCRIPT_ONLY_PASS`  模拟上游或纯函数层面成立（**绝不可写成真实模型通过**）
 *   `NOT_RUN`           没跑（没设环境变量 / 用户要求不跑）
 *   `BLOCKED`           想跑但被环境挡住（凭证形状不对、baseUrl 指向本机、模型 404…）
 *   `FAIL`              真跑了，判据没满足
 *
 * ── 一条铁律 ───────────────────────────────────────────────────
 * **判据只读结构化证据**：经验库字段、账本诊断接口的输出、toolCallId、验证器 id。
 * 不读模型说了什么话、不读界面文案、不靠关键词猜「它是不是采纳了」。
 *
 * ⚠️ 本文件不 require 任何内核模块、不碰环境变量、不打印敏感内容。
 */

/** 等级常量（别在别处写字面量） */
const LEVEL = {
  REAL: 'REAL_MODEL_PASS',
  SCRIPT: 'SCRIPT_ONLY_PASS',
  NOT_RUN: 'NOT_RUN',
  BLOCKED: 'BLOCKED',
  FAIL: 'FAIL',
}

/**
 * 场景 D 的定位说明（**必须出现在报告里**，否则很容易被读成「真模型验过了」）。
 *
 * D 验的是「哪些经验能进提示」—— 那发生在**提示装配**阶段，模型还没被调用。
 * 所以它的上限就是 `SCRIPT_ONLY_PASS`，哪怕用的是真凭证。
 */
const SCENARIOS = {
  A: { id: 'A', title: '经验确实改变做法', ceiling: LEVEL.REAL },
  B: { id: 'B', title: '没采用就不能计数', ceiling: LEVEL.REAL },
  C: { id: 'C', title: '失败后注入不串账', ceiling: LEVEL.REAL },
  D: { id: 'D', title: '只有可注入的经验进提示', ceiling: LEVEL.SCRIPT },
}

/** 逐条收集断言（同一场景内用） */
function checksOf() {
  const list = []
  const add = (name, pass, detail) => {
    list.push({ name, pass: pass === true, detail: detail === undefined ? '' : String(detail) })
    return pass === true
  }
  return { list, add }
}

/** 有没有失败项 → 决定最终等级 */
function gradeOf(list, ceiling, ran) {
  if (!ran) return LEVEL.NOT_RUN
  const failed = list.filter((one) => !one.pass)
  if (failed.length > 0) return LEVEL.FAIL
  return ceiling === LEVEL.SCRIPT ? LEVEL.SCRIPT : LEVEL.REAL
}

/**
 * 一个场景的完整结论。
 *
 * @param {string} key 'A' | 'B' | 'C' | 'D'
 * @param {{ ran?: boolean, blocked?: string, list?: object[] }} input
 * @returns {{ id: string, title: string, level: string, blocked: string, checks: object[] }}
 */
function reportOf(key, input = {}) {
  const meta = SCENARIOS[key]
  const list = Array.isArray(input.list) ? input.list : []
  const blocked = String(input.blocked ?? '')
  const level = blocked ? LEVEL.BLOCKED : gradeOf(list, meta.ceiling, input.ran === true)
  return {
    id: meta.id,
    title: meta.title,
    ceiling: meta.ceiling,
    level,
    blocked,
    checks: list,
  }
}

/* ══════════════════════════════════════════════════════════════
   场景 A：经验确实改变做法
   证据来自 `evidence.A`（runner 铺好夹具后跑一轮真模型，由内核记账得到）
   ══════════════════════════════════════════════════════════════ */
function judgeA(evidence = {}) {
  const { list, add } = checksOf()
  const injected = Array.isArray(evidence.injectedIds) ? evidence.injectedIds : []
  const expId = String(evidence.experienceId ?? '')
  const repair = evidence.repair ?? null
  const verifs = Array.isArray(evidence.verificationsBefore) ? evidence.verificationsBefore : []
  const after = Array.isArray(evidence.verificationsAfter) ? evidence.verificationsAfter : []

  /* ① 经验真的进了提示，且 ID 精确对得上（不是「碰巧有一句」） */
  add('经验进入了本轮提示（ID 精确匹配）', expId !== '' && injected.includes(expId), `注入 ${injected.length} 条`)
  /* ② 模型实际执行了与经验做法对应的动作（repair 是被账本认出来的那个动作） */
  add('账本认出了修复动作（repair 非空）', Boolean(repair) && String(repair.tool ?? '') !== '', String(repair?.tool ?? '(无)'))
  /* ③ 修复与验收是两个不同事件 */
  add(
    'repair 与 verifier 是两次不同调用',
    Boolean(repair) &&
      String(repair.toolCallId ?? '') !== '' &&
      String(repair.toolCallId ?? '') !== String(evidence.verifierToolCallId ?? ''),
    `repair=${String(repair?.toolCallId ?? '(无)')} verifier=${String(evidence.verifierToolCallId ?? '(无)')}`,
  )
  /* ④ 独立验证器确认（不是模型自述） */
  add(
    '独立验证器给出结论（带 verifier id）',
    String(evidence.verifierId ?? '') !== '',
    String(evidence.verifierId ?? '(无)'),
  )
  /* ⑤ 原经验验证次数 +1 */
  add('原经验验证次数 +1', after.length === verifs.length + 1, `${verifs.length} → ${after.length}`)
  /* ⑥ 存的是 repair 的做法，不是 verifier 的 */
  const key = String(evidence.recipeKey ?? '')
  add(
    '存下的是修复动作的配方（不是验收动作）',
    key !== '' && Boolean(repair) && key === String(repair.recipeKey ?? ''),
    key || '(空)',
  )
  /* ⑦ 收尾后账本清零 */
  add('请求收尾后执行期账本清零', Number(evidence.activeTurnsAfter ?? -1) === 0, String(evidence.activeTurnsAfter ?? '未采集'))

  return reportOf('A', { ran: evidence.ran === true, blocked: evidence.blocked, list })
}

/* ══════════════════════════════════════════════════════════════
   场景 B：没采用就不能计数
   模型可以成功，但没做与经验对应且与失败结构化关联的 repair → 不许 +1
   ══════════════════════════════════════════════════════════════ */
function judgeB(evidence = {}) {
  const { list, add } = checksOf()
  const injected = Array.isArray(evidence.injectedIds) ? evidence.injectedIds : []
  const expId = String(evidence.experienceId ?? '')
  const before = Array.isArray(evidence.verificationsBefore) ? evidence.verificationsBefore : []
  const after = Array.isArray(evidence.verificationsAfter) ? evidence.verificationsAfter : []

  /* 前置：经验确实进了提示 —— 否则「没加验证」毫无意义（什么都没注入当然不会加） */
  add('前置：经验确实进了提示', expId !== '' && injected.includes(expId), `注入 ${injected.length} 条`)
  /* 主判据：没做对应 repair → 次数不涨 */
  add('没有对应修复动作 → 验证次数不涨', after.length === before.length, `${before.length} → ${after.length}`)
  /* 账本里没把这次成功记成 adopted */
  add('账本没把它记成「采用」', evidence.adopted === false || evidence.adopted === undefined, String(evidence.adopted))
  /* 收尾清零 */
  add('请求收尾后执行期账本清零', Number(evidence.activeTurnsAfter ?? -1) === 0, String(evidence.activeTurnsAfter ?? '未采集'))

  return reportOf('B', { ran: evidence.ran === true, blocked: evidence.blocked, list })
}

/* ══════════════════════════════════════════════════════════════
   场景 C：失败后注入不串账（**结构化**，不看最终有没有清账）
   ══════════════════════════════════════════════════════════════ */
function judgeC(evidence = {}) {
  const { list, add } = checksOf()
  const fA = String(evidence.failureIdA ?? '')
  const fB = String(evidence.failureIdB ?? '')
  const expA = String(evidence.experienceIdA ?? '')
  const expB = String(evidence.experienceIdB ?? '')
  const callA = String(evidence.toolCallIdA ?? '')
  const callB = String(evidence.toolCallIdB ?? '')
  /* ★ 这三份是**实际交付**（提示装配当时记的），不是运行结束后再查一遍 */
  const gotA = Array.isArray(evidence.deliveredToA) ? evidence.deliveredToA : []
  const gotB = Array.isArray(evidence.deliveredToB) ? evidence.deliveredToB : []
  const gotPre = Array.isArray(evidence.deliveredPreRequest) ? evidence.deliveredPreRequest : []
  const delivery = Array.isArray(evidence.delivery) ? evidence.delivery : []
  const bound = Array.isArray(evidence.postFailureBindings) ? evidence.postFailureBindings : []
  const fails = Array.isArray(evidence.failures) ? evidence.failures : []

  /* ⓪ 先证明「证据真的采到了」—— 空证据不许靠 every() 过关 */
  add('★ 证据是在清账前采到的（快照非空）', Number(evidence.evidenceTaken ?? 0) > 0, `快照 ${Number(evidence.evidenceTaken ?? 0)} 份`)
  add('★★ 快照里有失败轨迹（不是事后新建的空账本）', fails.length >= 2, `${fails.length} 条`)

  /* ① 两条链各有一个非空且不同的 failureId */
  add('A、B 各有一个非空的 failureId', fA !== '' && fB !== '', `A=${fA || '(空)'} B=${fB || '(空)'}`)
  add('两个 failureId 不同', fA !== '' && fA !== fB)
  /* ② failureId 分别匹配正确的目标与工具调用（按目标匹配，不靠 Map 顺序） */
  const failA = fails.find((one) => String(one.failureId) === fA) ?? null
  const failB = fails.find((one) => String(one.failureId) === fB) ?? null
  add('A 的 failureId 对应 missing-a.txt', String(failA?.target ?? '').toLowerCase().includes('missing-a'), String(failA?.target ?? ''))
  /* ★ B 用「不是 A 用过的那个工具」来判定：场景 C 的 B 链刻意换了工具（run_shell），
     这样两条失败才称得上「可区分」—— 同工具 + 只差一个字母的路径会被召回跨目标参考。 */
  add(
    'B 的 failureId 对应另一条可区分的失败（工具不同）',
    failB !== null && String(failB.tool ?? '') !== String(failA?.tool ?? ''),
    `A=${String(failA?.tool ?? '')} B=${String(failB?.tool ?? '')}`
  )
  add('A、B 各自绑定了非空且不同的 toolCallId', callA !== '' && callB !== '' && callA !== callB, `A=${callA || '(空)'} B=${callB || '(空)'}`)
  /* ③ A 的失败后经验只绑定 A */
  const boundA = bound.filter((one) => String(one.failureId ?? '') === fA && String(one.experienceId ?? '') === expA)
  add('A 的失败后经验登记在 A 的 failureId 下', boundA.length === 1, JSON.stringify(bound.map((one) => `${one.failureId}:${one.experienceId}`)))
  /* ④ B 的实际交付中没有 A 的经验（**不论来源标成什么**） */
  add('★★★ B 实际收到的经验里没有 A 的那条', !gotB.includes(expA), `B 收到=${JSON.stringify(gotB)}`)
  const leakBySource = delivery.filter((one) => String(one.failureId) === fB && String(one.experienceId) === expA)
  add(
    '★★★ 也没有以 pre_request 身份混进 B',
    leakBySource.length === 0,
    JSON.stringify(leakBySource.map((one) => one.source)),
  )
  /* ⑤ A 的实际交付里有属于 A 的经验（正对照：不是「一律为空」也算过） */
  add('★ A 实际收到了属于 A 的经验', gotA.includes(expA), `A 收到=${JSON.stringify(gotA)}`)
  /* ⑥ B 的动作没有给 A 增加验证次数 */
  const verifA = Number(evidence.verificationsOfA ?? 0)
  add('B 的动作没有给 A 的经验增加验证', verifA === 0, `A 的验证次数=${verifA}`)
  /* ⑦ repair 与 verifier 是两个不同的真实工具调用 */
  const repaired = fails.filter((one) => String(one.fixToolCallId ?? '') !== '')
  add(
    '★★ repair 与 verifier 是不同的调用',
    repaired.every((one) => String(one.fixToolCallId) !== String(one.verifyToolCallId)),
    JSON.stringify(repaired.map((one) => ({ fix: one.fixToolCallId, verify: one.verifyToolCallId }))),
  )
  /* ⑧ 清账前快照能看到完整身份关系 */
  add('清账前的快照带着结束原因', String(evidence.endReason ?? '') !== '', String(evidence.endReason ?? ''))
  add('清账前的快照记着注入总数', Number(evidence.countersBeforeCleanup?.delivery ?? 0) === delivery.length, JSON.stringify(evidence.countersBeforeCleanup ?? null))
  /* ⑨ 清账后活跃账本与 pending 均为 0 */
  add('收尾后活跃账本为 0', Number(evidence.activeTurnsAfter ?? -1) === 0, String(evidence.activeTurnsAfter ?? '未采集'))
  add('收尾后 pending 失败为 0', Number(evidence.pendingAfter ?? -1) === 0, String(evidence.pendingAfter ?? '未采集'))
  /* ⑩ 没有无归属绑定 */
  add('没有无归属的失败后注入', Number(evidence.unboundPostFailure ?? -1) === 0, String(evidence.unboundPostFailure ?? '未采集'))
  /* ⑪ A 的交付里不该有只属于 B 的经验 */
  add('A 的交付里没有只属于 B 的经验', !gotA.includes(expB), JSON.stringify(gotA))
  /* ⑫ 请求前注入若存在，只能是它自己那一类（不能替 B 作证） */
  add('请求前注入单独成一类（不与失败后混）', gotPre.every((id) => id !== expA || gotA.includes(id)), JSON.stringify(gotPre))

  return reportOf('C', { ran: evidence.ran === true, blocked: evidence.blocked, list })
}

/* ══════════════════════════════════════════════════════════════
   场景 D：只有可注入的经验进提示（**天花板 SCRIPT_ONLY_PASS**）
   ══════════════════════════════════════════════════════════════ */
function judgeD(evidence = {}) {
  const { list, add } = checksOf()
  const ids = Array.isArray(evidence.injectedIds) ? evidence.injectedIds : []
  const has = (id) => ids.includes(String(id ?? ''))

  add('candidate 没进提示', !has(evidence.candidateId), String(evidence.candidateId ?? ''))
  add('suspended 没进提示', !has(evidence.suspendedId), String(evidence.suspendedId ?? ''))
  add('验证器过期的 verified 没进提示', !has(evidence.staleId), String(evidence.staleId ?? ''))
  add('当前可注入的 verified 进了提示', has(evidence.liveId), String(evidence.liveId ?? ''))
  add('注入总数正好 1（没有夹带）', ids.length === 1, `注入 ${ids.length} 条`)

  return reportOf('D', { ran: evidence.ran === true, blocked: evidence.blocked, list })
}

/** 全部场景的汇总（报告顶部用） */
function summarize(reports) {
  const list = Array.isArray(reports) ? reports : []
  const count = (level) => list.filter((one) => one.level === level).length
  return {
    total: list.length,
    real: count(LEVEL.REAL),
    script: count(LEVEL.SCRIPT),
    notRun: count(LEVEL.NOT_RUN),
    blocked: count(LEVEL.BLOCKED),
    failed: count(LEVEL.FAIL),
  }
}

module.exports = { LEVEL, SCENARIOS, reportOf, judgeA, judgeB, judgeC, judgeD, summarize }
