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
  const qA = Array.isArray(evidence.queryA) ? evidence.queryA : []
  const qB = Array.isArray(evidence.queryB) ? evidence.queryB : []
  const bound = Array.isArray(evidence.postFailureBindings) ? evidence.postFailureBindings : []

  /* ① 两条链拿到两个非空且不同的 failureId */
  add('A、B 各有一个非空的 failureId', fA !== '' && fB !== '', `A=${fA || '(空)'} B=${fB || '(空)'}`)
  add('两个 failureId 不同', fA !== '' && fA !== fB)
  /* ② A 的经验登记在 A 名下 */
  const boundA = bound.filter((one) => String(one.failureId ?? '') === fA && String(one.id ?? '') === expA)
  add('A 的失败后经验登记在 A 的 failureId 下', boundA.length === 1, JSON.stringify(bound.map((one) => one.id)))
  /* ③ 查 B 拿不到 A 的经验（且不得以 pre_request 身份出现） */
  const leakToB = qB.filter((one) => String(one.id ?? '') === expA)
  add('★ 查 B 不会得到 A 的失败后经验', leakToB.length === 0, JSON.stringify(qB.map((one) => `${one.source}:${one.id}`)))
  add(
    '★ 尤其不得以 pre_request 身份出现在 B 的候选里',
    leakToB.every((one) => String(one.source ?? '') !== 'pre_request'),
    JSON.stringify(leakToB.map((one) => one.source)),
  )
  /* ④ A 的后续动作拿得到属于 A 的经验 */
  add('查 A 能拿到属于 A 的经验', qA.some((one) => String(one.id ?? '') === expA), JSON.stringify(qA.map((one) => one.id)))
  /* ⑤ B 的动作没有为 A 的经验增加验证 */
  add(
    'B 的动作没有给 A 的经验增加验证',
    Number(evidence.verifsOfAAfterB ?? 0) === Number(evidence.verifsOfABeforeB ?? 0),
    `${evidence.verifsOfABeforeB} → ${evidence.verifsOfAAfterB}`,
  )
  /* ⑥ 收尾后无残留、无无归属绑定 */
  add('收尾后活跃账本为 0', Number(evidence.activeTurnsAfter ?? -1) === 0, String(evidence.activeTurnsAfter ?? '未采集'))
  add('收尾后 pending 失败为 0', Number(evidence.pendingAfter ?? -1) === 0, String(evidence.pendingAfter ?? '未采集'))
  add(
    '没有无归属的失败后注入（每条的 failureId 都非空）',
    bound.every((one) => String(one.failureId ?? '') !== ''),
    JSON.stringify(bound.map((one) => one.failureId)),
  )
  /* ⑦ expB 只归 B：A 的查询里不该有 B 的经验 */
  add('查 A 不会得到只属于 B 的经验', qA.every((one) => String(one.id ?? '') !== expB), JSON.stringify(qA.map((one) => one.id)))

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
