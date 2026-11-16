/**
 * 完整 bootstrap 集成测试：走**正式 harness + 正式 bootstrap 子进程 + 正式 loop.run 与收尾**
 *
 * ── 它验什么 ──────────────────────────────────────────────────
 * 真实生命周期里的证据链：证据在清账前采集 → 随结果返回 → A/B 按目标归属 →
 * repair 与 verifier 是两次调用 → 收尾后账本清零 → 隔离目录被清理。
 *
 * 判定**必须交给正式判据**（`real-experience-scenarios.judgeC1/judgeC2`），
 * 不在这里另写一套更宽松的检查然后宣布通过。
 *
 * ── 两种模式 ──────────────────────────────────────────────────
 *   node tools/e2e-real-experience-scripted.cjs                      # 正常：断言全过 → 退出 0
 *   node tools/e2e-real-experience-scripted.cjs --scenario C2        # 同工具回归
 *   node tools/e2e-real-experience-scripted.cjs --negative-control   # 负向控制：**必须退出 1**
 *
 * 负向控制故意破坏一份证据（篡改子进程返回的 JSON），用来证明"判据真的会红"。
 * 它**只在测试脚本里**，不碰生产模块、不加后门。
 *
 * ── 退出码（有拦截能力，别再"永远退 0"）────────────────────────
 *   0  断言全过且清理干净
 *   1  任一断言失败 / 脚本崩了 / 子进程异常 / 结果解析不了
 *   4  清理失败（会打印残留路径）
 *
 * ★ 不联网（上游是本地脚本化服务）、不需要凭证、不碰真实数据。
 * ⚠️ 结论等级是 SCRIPT_ONLY_PASS —— **不是**真实模型验收。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const harness = require(path.join(ROOT, 'tools', 'real-experience-harness.cjs'))
const judge = require(path.join(ROOT, 'tools', 'real-experience-scenarios.cjs'))
const { makeUpstream } = require(path.join(ROOT, 'tools', 'real-experience-scripted-upstream.cjs'))

const ARGS = process.argv.slice(2)
const NEGATIVE = ARGS.includes('--negative-control')
const SCENARIO = ARGS.includes('--scenario')
  ? String(ARGS[ARGS.indexOf('--scenario') + 1] ?? 'C1').toUpperCase()
  : 'C1'
const LAYER = SCENARIO === 'C2' ? 'C2' : 'C1'

/**
 * 负向控制：把一份**正确**的证据改坏。
 *
 * 只改一处、并且必须是判据明确能抓的那一处 —— 否则"负向红了"可能只是脚本自己崩了，
 * 证明不了判据有效。这里选「清空 delivery」，它会让
 * 「A 实际收到了属于 A 的经验」与「至少一条轨迹被认出修复动作」同时失去依据。
 *
 * @param {object} evidence 子进程返回的结构化证据
 * @returns {object} 改坏后的副本
 */
function corrupt(evidence) {
  const broken = { ...evidence }
  /* ① 清空实际交付记录：模型"什么都没收到"，正对照必然失败 */
  broken.delivery = []
  broken.deliveredToA = []
  broken.deliveredToB = []
  broken.deliveredPreRequest = []
  /* ② 把 A 的经验伪造成"B 名下、且来源是 pre_request"—— 这正是串账的形状 */
  broken.postFailureBindings = [{ failureId: broken.failureIdB || 'f-b', experienceId: broken.experienceIdA || 'exp-a' }]
  /* ③ 让 fix 与 verify 撞成同一个调用（一次调用不能既改又验） */
  broken.failures = (Array.isArray(broken.failures) ? broken.failures : []).map((one) => ({
    ...one,
    fixToolCallId: String(one.verifyToolCallId ?? 'same'),
  }))
  /* ④ B 之后 A 的验证数多了一次（B 给 A 记了账） */
  broken.verificationsOfAAfterB = Number(broken.verificationsOfABeforeB ?? 0) + 1
  return broken
}

async function main() {
  console.log(`\n──── 完整 bootstrap 集成测试（脚本化上游，不联网）· ${LAYER}${NEGATIVE ? ' · 负向控制' : ''} ────`)
  const up = await makeUpstream({ scenario: LAYER })
  const created = []
  let cleaned = []
  let report = null
  let fatal = ''

  try {
    const cfg = {
      key: 'scripted-not-a-real-key',
      baseUrl: `http://127.0.0.1:${up.port}/v1`,
      model: 'scripted-model',
      provider: 'ScriptedUpstream',
      timeoutMs: 120000,
    }
    const dir = harness.makeRunDir(`IT-${LAYER}`)
    created.push(dir)
    const { credentialRef } = harness.seedConfig(dir, cfg)
    const { code, result, stderr } = await harness.runBootstrap(
      dir,
      { scenario: LAYER, credentialRef, model: cfg.model, provider: cfg.provider },
      cfg,
    )

    if (!result) {
      fatal = `子进程没返回结果（exit=${code}）${stderr ? `：${String(stderr).slice(0, 200)}` : ''}`
    } else {
      /* ★ 负向控制：只改证据，不改生产逻辑 */
      const evidence = NEGATIVE ? corrupt(result) : result
      const raw = LAYER === 'C2' ? judge.judgeC2(evidence) : judge.judgeC1(evidence)
      /*
       * ★ **等级压到脚本级**：判据的 ceiling 是按「真实模型跑」设的（C1/C2 都是 REAL），
       *   但这里模型是脚本化上游 —— 判据全过也不能叫 REAL_MODEL_PASS。
       *   FAIL / BLOCKED 原样保留（它们已经说明了问题），只把 REAL 压成 SCRIPT。
       */
      report = raw.level === judge.LEVEL.REAL ? { ...raw, level: judge.LEVEL.SCRIPT, downgraded: true } : raw
    }
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error)
  } finally {
    /* 三路都走这里：成功 / 判据失败 / 抛异常 */
    cleaned = harness.cleanup(created)
  }
  await new Promise((done) => up.server.close(done))

  /* ── 打印（含清理结果）── */
  if (report) {
    console.log(`  【${report.id}】${report.title}`)
    for (const one of report.checks) console.log(`  ${one.pass ? '✓' : '✗'} ${one.name}${one.detail ? ` —— ${one.detail}` : ''}`)
    console.log(`  判据结论 = ${report.level}${report.downgraded ? '（判据本身全过，但用脚本化上游 → 压到脚本级）' : ''}`)
  }
  if (fatal) console.log(`  ✗ 跑不起来：${fatal}`)
  console.log(`  上游轮次 = ${up.rounds()}`)
  console.log(`  隔离目录清理 = ${cleaned.length === 0 ? '干净' : JSON.stringify(cleaned)}`)

  /* ── 退出码（这才是拦截能力所在）── */
  if (cleaned.length > 0) {
    console.log('\n结论 = 清理失败（退出 4）')
    console.log('等级 = SCRIPT_ONLY_PASS（脚本化上游，不是真实模型）')
    process.exit(4)
  }
  if (fatal) {
    console.log('\n结论 = 崩溃 / 子进程无结果（退出 1）')
    console.log('等级 = SCRIPT_ONLY_PASS（脚本化上游，不是真实模型）')
    process.exit(1)
  }

  const passed = report.level !== judge.LEVEL.FAIL
  console.log(`\n结论 = ${passed ? '判据全过' : '判据有失败'}（退出 ${passed ? 0 : 1}）`)
  console.log('等级 = SCRIPT_ONLY_PASS（脚本化上游，不是真实模型）')
  process.exit(passed ? 0 : 1)
}

main().catch((error) => {
  /* 顶层异常也必须退非零：旧版这里固定 exit(0)，红着也报成功 */
  console.error('集成测试崩了：', error instanceof Error ? error.message : error)
  process.exit(1)
})
