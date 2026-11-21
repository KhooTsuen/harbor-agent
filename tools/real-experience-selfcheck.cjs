/**
 * `e2e-real-experience.mjs --selfcheck` 的实现（确定性自检：不调模型、不要凭证）
 *
 * 从主入口拆出（那边加 C1/C2 与 D 之后贴到行数红线）。
 *
 * ── 它钉什么 ──────────────────────────────────────────────────
 *   ① 凭证卫生（静态扫描：不写凭证文件、不进命令行、不打印）
 *   ② 场景 C 判据**两边都钉**：脏证据必须 FAIL、干净证据必须 PASS
 *      （只钉一边是不够的：只钉脏的会纵容「一律红」，只钉净的会纵容「一律绿」）
 *   ③ 场景 D 的天花板：再干净也只到 SCRIPT_ONLY_PASS
 *   ④ 等级与预检：没 Key → NOT_RUN；baseUrl 指本机 → BLOCKED
 *
 * ⚠️ 不联网、不读凭证、不调模型。
 */
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

/**
 * @param {{ ROOT: string, judge: object, LEVEL: object, preflight: () => object, env: object }} ctx
 * @returns {{ ok: boolean, results: object[] }}
 */
function selfcheck(ctx) {
  const { ROOT, judge, LEVEL, preflight, env } = ctx
  const results = []
  const rec = (name, pass, detail) => results.push({ name, pass: pass === true, detail: String(detail ?? '') })

  const harnessSrc = readFileSync(resolve(ROOT, 'tools', 'real-experience-harness.cjs'), 'utf8')
  const judgeSrc = readFileSync(resolve(ROOT, 'tools', 'real-experience-scenarios.cjs'), 'utf8')
  const mainSrc = readFileSync(resolve(ROOT, 'tools', 'e2e-real-experience.mjs'), 'utf8')

  /* ── ① 凭证卫生 ── */
  rec('harness 不写 credentials.json', !/writeFileSync\([^)]*credential/i.test(harnessSrc))
  rec('Key 不进命令行参数（只走 env）', !/spawn\([^)]*\.key\b/.test(harnessSrc))
  rec('主入口不打印 Key', !/console\.log\([^)]*ENV\.key\b/.test(mainSrc))
  rec('判据模块与磁盘/进程无关（纯计算）', !/require\(['"]node:fs/.test(judgeSrc) && !/process\.env/.test(judgeSrc))
  /*
   * ★ D 不许出现在真实模型循环里 —— 这条是代码级守卫：
   *   只要有人把 'D' 塞回 MODEL_SCENARIOS，这里立刻红（不用等真跑一次才现形）。
   */
  rec('场景 D 不在真实模型循环里', !/MODEL_SCENARIOS\s*=\s*\[[^\]]*'D'/.test(mainSrc))

  const a = {
    ran: true, experienceId: 'expA', repair: { tool: 'write_file', toolCallId: 'fix', recipeKey: 'recipe' },
    recipeKey: 'recipe', verifierId: 'read_back', verifierToolCallId: 'verify',
    verificationsAfter: [{}], activeTurnsAfter: 0,
    failures: [{ failureId: 'failure', toolCallId: 'read', fixToolCallId: 'fix', failedAt: 100, actions: [{ toolCallId: 'fix', at: 200 }] }],
  }
  const deliveredA = { source: 'post_failure', experienceId: 'expA', failureId: 'failure', toolCallId: 'read', at: 150 }
  rec('A：同一失败在修复前收到经验 → PASS', judge.judgeA({ ...a, delivery: [deliveredA] }).level === LEVEL.REAL)
  rec('A：仅选中经验但没有交付 → FAIL', judge.judgeA({ ...a, injectedIds: ['expA'] }).level === LEVEL.FAIL)
  for (const bad of [{ at: 201 }, { failureId: 'other' }, { toolCallId: 'other' }, { experienceId: 'other' }]) {
    rec(`A：不匹配的交付 ${JSON.stringify(bad)} → FAIL`, judge.judgeA({ ...a, delivery: [{ ...deliveredA, ...bad }] }).level === LEVEL.FAIL)
  }

  /* ── ② 场景 C 判据两边都钉 ── */
  const failA = { failureId: 'f-A', tool: 'read_file', target: 'missing-a.txt', toolCallId: 'call-A', fixToolCallId: 'fix-A', verifyToolCallId: 'ver-A', failedAt: 100 }
  const failB = { failureId: 'f-B', tool: 'run_shell', target: 'no-such-b.txt', toolCallId: 'call-B', fixToolCallId: '', verifyToolCallId: '', failedAt: 200 }
  const base = {
    ran: true,
    evidenceTaken: 1,
    failures: [failA, failB],
    failureIdA: 'f-A',
    failureIdB: 'f-B',
    toolCallIdA: 'call-A',
    toolCallIdB: 'call-B',
    experienceIdA: 'expA',
    experienceIdB: 'expB',
    attribution: [{ failureId: 'f-A', toolCallId: 'fix-A', candidates: [{ experienceId: 'expA', source: 'post_failure', failureId: 'f-A' }] }],
    unboundPostFailure: 0,
    endReason: 'completed',
    countersBeforeCleanup: { delivery: 2 },
    verificationsOfABeforeB: 1,
    verificationsOfAAfterB: 1,
    activeTurnsAfter: 0,
    pendingAfter: 0,
  }

  /* 脏：B 收到 A 的经验，还伪装成 pre_request（这正是第四轮那个串账形状） */
  const dirty = judge.judgeC1({
    ...base,
    postFailureBindings: [{ failureId: 'f-A', experienceId: 'expA' }],
    delivery: [
      { source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A', at: 150 },
      { source: 'pre_request', experienceId: 'expA', failureId: 'f-B', target: 'no-such-b.txt', toolCallId: 'call-B', at: 150 },
    ],
    deliveredToA: ['expA'],
    deliveredToB: ['expA'],
    deliveredPreRequest: ['expA'],
  })
  rec('★★★ 串账（B 收到 A 的经验）→ 判 FAIL', dirty.level === LEVEL.FAIL, dirty.level)
  const leak = dirty.checks.find((one) => one.name.includes('没有 A 的那条'))
  rec('★★ 并且精确定位到那条泄漏', leak?.pass === false, leak?.detail ?? '')

  /* 净：各自收到自己那条 */
  const clean = judge.judgeC1({
    ...base,
    postFailureBindings: [
      { failureId: 'f-A', experienceId: 'expA' },
      { failureId: 'f-B', experienceId: 'expB' },
    ],
    delivery: [
      { source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A', at: 150 },
      { source: 'post_failure', experienceId: 'expB', failureId: 'f-B', target: 'no-such-b.txt', toolCallId: 'call-B', at: 250 },
    ],
    deliveredToA: ['expA'],
    deliveredToB: ['expB'],
    deliveredPreRequest: [],
  })
  rec('★★★ 干净证据 → 判据全过（不是「一律红」）', clean.level === LEVEL.REAL, clean.level)

  /* 空 repair 必须红：一处都没有修复动作时，不许靠空数组 every() 过关 */
  const noRepair = judge.judgeC1({ ...base, postFailureBindings: [], delivery: [], deliveredToA: [], deliveredToB: [], deliveredPreRequest: [], failures: [{ ...failA, fixToolCallId: '', verifyToolCallId: '' }, failB] })
  rec('★★★ 没有任何修复动作 → 判 FAIL（不受空数组 every() 蒙骗）', noRepair.level === LEVEL.FAIL, noRepair.level)

  /* B 给 A 多记一次验证必须红 */
  const overCredit = judge.judgeC1({ ...base, postFailureBindings: [], delivery: [], deliveredToA: [], deliveredToB: [], deliveredPreRequest: [], verificationsOfAAfterB: 2 })
  rec('★★★ B 给 A 多记一次验证 → 判 FAIL', overCredit.level === LEVEL.FAIL, overCredit.level)

  /* ── ③ 场景 D 天花板 ── */
  const d = judge.judgeD({ ran: true, candidateId: 'c', suspendedId: 's', staleId: 'st', liveId: 'lv', injectedIds: ['lv'], modelCalls: 0 })
  rec('★★★ 场景 D 再干净也只到 SCRIPT_ONLY_PASS', d.level === LEVEL.SCRIPT, d.level)

  /* ── ④ 预检 ── */
  const saved = { ...env }
  env.key = ''
  rec('没设 Key → NOT_RUN', preflight().level === LEVEL.NOT_RUN)
  env.key = 'x'
  env.baseUrl = 'http://127.0.0.1:9981/v1'
  rec('★ baseUrl 指向本机 → BLOCKED（假上游不算真模型）', preflight().level === LEVEL.BLOCKED)
  Object.assign(env, saved)

  return { ok: results.every((one) => one.pass), results }
}

module.exports = { selfcheck }
