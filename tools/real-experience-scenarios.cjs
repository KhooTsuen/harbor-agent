/**
 * 真实模型验收的**判据**（纯函数：吃结构化证据，吐等级 + 逐条结论）
 *
 * ── 为什么判据要单独一个文件 ────────────────────────────────────
 * 证据收集（跑 Electron / 发真请求）与「这些证据够不够格说成功」是两件事：
 * 前者慢、要凭证、会联网；后者纯计算、可离线重放。混在一起的话，想复核一次
 * 判据就得再花一次真钱。
 *
 * ── 分工（C 之后拆成三处，各自变更理由不同）──────────────────────
 *   · `real-experience-check-kit.cjs`  等级 / 场景表 / 断言收集（骨架）
 *   · `real-experience-scenario-c.cjs` 场景 C 两层判据（C1 基础隔离 / C2 同工具回归）
 *   · **本文件**                        场景 A / B / D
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
const { LEVEL, SCENARIOS, checksOf, reportOf, summarize } = require('./real-experience-check-kit.cjs')
const { judgeC, judgeC1, judgeC2 } = require('./real-experience-scenario-c.cjs')

/* ══════════════════════════════════════════════════════════════
   场景 A：同一次失败的建议交付、修复与独立验证
   证据来自 runner 铺好夹具后跑一轮真模型，由内核记账得到
   ══════════════════════════════════════════════════════════════ */
function judgeA(evidence = {}) {
  const { list, add } = checksOf()
  const expId = String(evidence.experienceId ?? '')
  const repair = evidence.repair ?? null
  const verifs = Array.isArray(evidence.verificationsBefore) ? evidence.verificationsBefore : []
  const after = Array.isArray(evidence.verificationsAfter) ? evidence.verificationsAfter : []

  const failures = Array.isArray(evidence.failures) ? evidence.failures : []
  const delivery = Array.isArray(evidence.delivery) ? evidence.delivery : []
  const failure = repair?.toolCallId && failures.find((one) => one.fixToolCallId === repair.toolCallId)
  const repairAt = failure?.actions?.find((one) => one.toolCallId === repair?.toolCallId)?.at
  /* 只比较本地交付与修复记账的时间，不推断模型何时决定修复。 */
  const delivered = Boolean(expId && failure?.failureId && failure.toolCallId && failure.failedAt > 0 && repairAt > 0 && delivery.some((one) =>
    one.source === 'post_failure' && one.experienceId === expId &&
    one.failureId === failure.failureId && one.toolCallId === failure.toolCallId &&
    one.at >= failure.failedAt && one.at <= repairAt,
  ))
  add('修复记账前已有同一次失败的经验交付记录', delivered, `交付记录 ${delivery.length} 条`)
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
  add('独立验证器给出结论（带 verifier id）', String(evidence.verifierId ?? '') !== '', String(evidence.verifierId ?? '(无)'))
  /* ⑤ 原经验验证次数 +1 */
  add('原经验验证次数 +1', after.length === verifs.length + 1, `${verifs.length} → ${after.length}`)
  /* ⑥ 存的是 repair 的做法，不是 verifier 的 */
  const key = String(evidence.recipeKey ?? '')
  add('存下的是修复动作的配方（不是验收动作）', key !== '' && Boolean(repair) && key === String(repair.recipeKey ?? ''), key || '(空)')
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
   场景 D：只有可注入的经验进提示（**天花板 SCRIPT_ONLY_PASS**）
   ★ 它验的是提示装配，模型根本没被调用 —— 所以上限固定为脚本级，
     也**不**出现在真实模型循环里（见 `e2e-real-experience.mjs` 的 REAL_SCENARIOS）。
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
  add('模型调用数为 0（D 只验提示装配）', Number(evidence.modelCalls ?? -1) === 0, String(evidence.modelCalls ?? '未采集'))

  return reportOf('D', { ran: evidence.ran === true, blocked: evidence.blocked, list })
}

module.exports = {
  LEVEL,
  SCENARIOS,
  reportOf,
  summarize,
  judgeA,
  judgeB,
  judgeC,
  judgeC1,
  judgeC2,
  judgeD,
}
