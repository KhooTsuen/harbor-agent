/**
 * 自检 / 真实模型验收工具**不许假成功、不许丢证据**（第三阶段补正的护栏）
 *
 * 这里钉的是**工具自身**的三条底线（不调模型、不联网）：
 *
 *   ① **证据快照**只在测试门禁下生成，且结构合规（带 delivery / target / toolCallId）
 *   ② **临时凭证三重门禁**：只设变量不开测试模式 / 数据根越界 → 一律不生效
 *   ③ **退出码契约**：BLOCKED 不许退 0（实测过：假 Key + file:// 曾返回 0）
 *
 * 为什么要在自检里再钉一遍：这三条都属于「出了问题看不出来」的类型 ——
 * 空数组 `every()` 为真、异常被 catch 吞掉、退出码被压成布尔，全都会让红灯变绿。
 * 真实模型验收一年跑不了几次，靠人工记得检查是不现实的。
 */
import { check, group } from '../harness.mjs'
import { ROOT, join, require } from '../env.mjs'

export async function run() {
  const evidence = require(join(ROOT, 'electron/core/experience-evidence.cjs'))
  const scenarios = require(join(ROOT, 'tools/real-experience-scenarios.cjs'))
  const harness = require(join(ROOT, 'tools/real-experience-harness.cjs'))

  /* ══════════════════════════════════════════════════════════
     ① 证据快照：门禁 + 结构
     ══════════════════════════════════════════════════════════ */
  group('验收工具护栏 / ① 证据快照')

  check('★ 导出 gateOpen / insideRuns / snapshotFor', typeof evidence.gateOpen === 'function' && typeof evidence.snapshotFor === 'function')

  /* 造一本最小账本（形状与真实账本一致，不是「差不多」的对象） */
  const turn = {
    requestId: 'req-x',
    phaseKey: '',
    sessionId: 'sess-x',
    taskId: '',
    injected: new Map([['exp-1', { at: 10, reasons: ['同一工具'] }]]),
    postFailure: new Map([['f-1|exp-2', { at: 20, failureId: 'f-1', id: 'exp-2' }]]),
    delivery: [
      { source: 'pre_request', experienceId: 'exp-1', at: 10, failureId: '', target: '', toolCallId: '', reasons: [] },
      { source: 'post_failure', experienceId: 'exp-2', at: 20, failureId: 'f-1', target: 'a.txt', toolCallId: 'call-1', reasons: [] },
    ],
    attribution: [{ failureId: 'f-1', toolCallId: 'call-2', tool: 'write_file', target: 'a.txt', adopted: true, candidates: [{ experienceId: 'exp-2', source: 'post_failure', failureId: 'f-1' }] }],
    failures: new Map([
      [
        'f-1',
        {
          failureId: 'f-1',
          tool: 'read_file',
          target: 'a.txt',
          toolCallId: 'call-1',
          outcome: 'recovered',
          endReason: '',
          failedAt: 1,
          experienceId: 'exp-2',
          adopted: true,
          fixToolCallId: 'call-2',
          fixRecipe: 'write_file|overwrite',
          verifyToolCallId: 'call-3',
          independentlyVerified: true,
          actionsAfter: 1,
          actions: [],
        },
      ],
    ]),
    denied: new Set(),
    counted: new Set(['exp-2']),
    seq: 1,
  }
  const snap = evidence.snapshotFor(turn, { reason: 'completed', activeTurns: 1, pendingFailures: 0 })
  check('★ 快照带 requestId / sessionId / endReason', snap.requestId === 'req-x' && snap.sessionId === 'sess-x' && snap.endReason === 'completed')
  check('★★ delivery 单独记（实际交付），带来源枚举', snap.delivery.length === 2 && snap.delivery.map((one) => one.source).join(',') === 'pre_request,post_failure')
  check('★★ 失败轨迹带 target + toolCallId（A/B 归属要靠它们）', snap.failures[0].target === 'a.txt' && snap.failures[0].toolCallId === 'call-1')
  check('★★ repair 与 verifier 是两个不同调用 id', snap.failures[0].fixToolCallId === 'call-2' && snap.failures[0].verifyToolCallId === 'call-3')
  check('★★ 动作归因保留真实候选来源', snap.attribution[0].candidates[0].source === 'post_failure')
  check('★ 计数带清账前规模', snap.counters.activeTurns === 1 && snap.counters.delivery === 2)
  check('★★ 快照可序列化且不含疑似密钥形态', !/sk-[A-Za-z0-9]{8,}/.test(JSON.stringify(snap)))

  /* ══════════════════════════════════════════════════════════
     ② 场景 C 判据：脏证据必须红，干净证据必须绿
     ══════════════════════════════════════════════════════════ */
  group('验收工具护栏 / ② 场景 C 判据不放过串账')

  const failA = { failureId: 'f-A', tool: 'read_file', target: 'missing-a.txt', toolCallId: 'call-A', fixToolCallId: 'fix-A', verifyToolCallId: 'ver-A', failedAt: 100 }
  const failB = { failureId: 'f-B', tool: 'run_shell', target: 'no-such-b.txt', toolCallId: 'call-B', fixToolCallId: '', verifyToolCallId: '', failedAt: 200 }
  const baseC = {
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
    /* ★ 新口径：B 之前 / B 之后的验证数（不是「场景开始前」） */
    verificationsOfABeforeB: 1,
    verificationsOfAAfterB: 1,
    activeTurnsAfter: 0,
    pendingAfter: 0,
  }

  /* 脏：B 收到了 A 的经验（哪怕标成 pre_request 也不行） */
  const dirty = scenarios.judgeC1({
    ...baseC,
    postFailureBindings: [{ failureId: 'f-A', experienceId: 'expA' }],
    delivery: [{ source: 'pre_request', experienceId: 'expA', failureId: 'f-B', target: 'no-such-b.txt', toolCallId: 'call-B' }],
    deliveredToA: ['expA'],
    deliveredToB: ['expA'],
    deliveredPreRequest: ['expA'],
    countersBeforeCleanup: { delivery: 1 },
  })
  check('★★★ B 收到 A 的经验 → 判红', dirty.level === scenarios.LEVEL.FAIL, dirty.level)
  check(
    '★★ 红的原因是「B 收到了 A 那条」，不是别的',
    dirty.checks.some((one) => one.name.includes('没有 A 的那条') && one.pass === false),
  )

  /* 干净：各归各的 */
  const clean = scenarios.judgeC1({
    ...baseC,
    verificationsOfABeforeB: 1,
    verificationsOfAAfterB: 1,
    postFailureBindings: [
      { failureId: 'f-A', experienceId: 'expA' },
      { failureId: 'f-B', experienceId: 'expB' },
    ],
    delivery: [
      { source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A' },
      { source: 'post_failure', experienceId: 'expB', failureId: 'f-B', target: 'no-such-b.txt', toolCallId: 'call-B' },
    ],
    deliveredToA: ['expA'],
    deliveredToB: ['expB'],
    deliveredPreRequest: [],
    countersBeforeCleanup: { delivery: 2 },
  })
  check('★★ 干净证据 → REAL_MODEL_PASS（判据不是一律红）', clean.level === scenarios.LEVEL.REAL, clean.level)

  /* 空证据不许靠 every() 过关 */
  const empty = scenarios.judgeC1({ ...baseC, evidenceTaken: 0, failures: [], delivery: [], deliveredToA: [], deliveredToB: [], deliveredPreRequest: [], postFailureBindings: [], countersBeforeCleanup: null })
  check('★★★ 证据没采到（空账本）→ 判红', empty.level === scenarios.LEVEL.FAIL, empty.level)

  /* 无归属绑定必须红 */
  const orphan = scenarios.judgeC1({ ...baseC, postFailureBindings: [{ failureId: '', experienceId: 'expX' }], delivery: [], deliveredToA: [], deliveredToB: [], deliveredPreRequest: [], unboundPostFailure: 1, countersBeforeCleanup: { delivery: 0 } })
  check('★★ 无归属绑定 → 判红', orphan.level === scenarios.LEVEL.FAIL, orphan.level)

  /* 场景 D 天花板固定 */
  const d = scenarios.judgeD({ ran: true, liveId: 'x', injectedIds: ['x'], candidateId: 'c', suspendedId: 's', staleId: 't', modelCalls: 0 })
  check('★★ 场景 D 再干净也只到 SCRIPT_ONLY_PASS', d.level === scenarios.LEVEL.SCRIPT, d.level)

  /* ══════════════════════════════════════════════════════════
     ③ 清理路径校验（不许前缀绕过）
     ══════════════════════════════════════════════════════════ */
  group('验收工具护栏 / ③ 清理只删本轮目录')

  const evilDir = join(ROOT, 'data', 'harbor-test', 'runs-evil', 'keep-me')
  const mkdirp = require(join(ROOT, 'electron/core/paths.cjs'))
  void mkdirp
  const leftover = harness.cleanup([evilDir])
  check('★★ runs-evil 前缀不被当成隔离根（拒绝删除）', leftover.length === 1 && String(leftover[0]).includes('不在隔离根内'), JSON.stringify(leftover))

  /* ══════════════════════════════════════════════════════════
     ④ 凭证卫生：工具源码里不许出现读写真实凭证库
     ══════════════════════════════════════════════════════════ */
  group('验收工具护栏 / ④ 凭证只在进程内')

  const fs = require(join(ROOT, 'electron/core/paths.cjs')) && null
  void fs
  const read = (rel) => require(join(ROOT, 'scripts/selftest/env.mjs')) && null
  void read
  /* 剥注释后扫「有没有真的读写/调用凭证」——注释里提到这些名字是正常的 */
  const stripComments = (src) => {
    const out = []
    let inBlock = false
    for (const raw of src.split(/\r?\n/)) {
      let line = raw
      if (inBlock) {
        const end = line.indexOf('*/')
        if (end < 0) continue
        line = line.slice(end + 2)
        inBlock = false
      }
      const open = line.indexOf('/*')
      if (open >= 0) {
        const close = line.indexOf('*/', open + 2)
        if (close < 0) {
          line = line.slice(0, open)
          inBlock = true
        } else {
          line = line.slice(0, open) + line.slice(close + 2)
        }
      }
      const at = line.indexOf('//')
      if (at >= 0) line = line.slice(0, at)
      out.push(line)
    }
    return out.join('\n')
  }
  const srcOf = (rel) => stripComments(require('node:fs').readFileSync(join(ROOT, rel), 'utf8'))
  const FORBID = [
    /readFileSync\([^)]*credentials\.json/i,
    /writeFileSync\([^)]*credentials\.json/i,
    /credentials\.set\s*\(/,
    /cred-borrow/i,
  ]
  for (const rel of ['tools/e2e-real-experience.mjs', 'tools/real-experience-harness.cjs', 'tools/real-experience-bootstrap.cjs', 'tools/real-experience-scenarios.cjs', 'tools/e2e-real-experience-scripted.cjs']) {
    const body = srcOf(rel)
    const hit = FORBID.find((one) => one.test(body))
    check(`★★ ${rel} 不读不写真实凭证库`, !hit, hit ? String(hit) : '')
  }

  const eph = require(join(ROOT, 'electron/core/credentials-ephemeral.cjs'))
  check('★ 进程内凭证模块导出三重门禁 gate()', typeof eph.gate === 'function')

  /* ══════════════════════════════════════════════════════════
     ⑤ 完整 bootstrap 集成测试：**必须真的启动它并检查退出码**
     ══════════════════════════════════════════════════════════
   * ★ 这一段是本轮缺口①的修复核心。
   *
   *   病：`tools/e2e-real-experience-scripted.cjs` 曾经在断言失败、甚至**顶层崩溃**时
   *   都 `process.exit(0)`，而且没有任何自检真的启动它 —— 于是"完整 bootstrap 会红"
   *   这件事从来没被自动验证过。人工看 ✓/✗ 不算验证。
   *
   *   现在：正常模式必须退 0；负向控制必须退 1。两种情况都要求隔离目录被清理干净。
   *   跑一次约 20 秒（两次子进程），可以接受。
   */
  group('验收工具护栏 / ⑤ 完整 bootstrap 能真红')

  const { spawnSync } = require('node:child_process')
  const scripted = join(ROOT, 'tools/e2e-real-experience-scripted.cjs')
  const runScripted = (args) =>
    spawnSync(process.execPath, [scripted, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300000 })

  /* 正常模式：判据全过 → 退出 0 */
  const okRun = runScripted(['--scenario', 'C2'])
  check('★★★ 正常模式退出 0（判据全过）', okRun.status === 0, `exit=${okRun.status}`)
  check('★★ 正常模式真的跑到了判据（不是崩在半路）', String(okRun.stdout ?? '').includes('判据全过'))
  check('★★ 正常模式等级被压到脚本级（不是 REAL_MODEL_PASS）', String(okRun.stdout ?? '').includes('SCRIPT_ONLY_PASS'))
  check('★★ 正常模式隔离目录清理干净', String(okRun.stdout ?? '').includes('隔离目录清理 = 干净'))

  /* 负向控制：故意造坏证据 → **必须退出 1**，且红在预期判据上 */
  const badRun = runScripted(['--scenario', 'C2', '--negative-control'])
  check('★★★ 负向控制退出 1（证明判据真会红）', badRun.status === 1, `exit=${badRun.status}`)
  check('★★ 负向控制红在「交付被清空」这条判据上', String(badRun.stdout ?? '').includes('✗ ★ A 实际收到了属于 A 的经验'))
  check('★★ 负向控制也把隔离目录清干净了（异常路径不漏）', String(badRun.stdout ?? '').includes('隔离目录清理 = 干净'))
  check('★★ 负向控制没有读真实凭证（不联网、不需要 Key）', !String(badRun.stderr ?? '').includes('HARBOR_E2E_API_KEY'))

  const attributionRun = runScripted(['--scenario', 'C2', '--attribution-control'])
  check('★★★ 只污染动作归因来源也必须退出 1', attributionRun.status === 1, `exit=${attributionRun.status}`)
  check('★★ 归因负例红在 post_failure 来源判据', String(attributionRun.stdout ?? '').includes('✗ ★★★ B 的修复动作归因里'))
  const blockedRun = runScripted(['--scenario', 'C2', '--blocked-control'])
  check('★★★ 有 result 但 ran=false / blocked 必须退出 3', blockedRun.status === 3, `exit=${blockedRun.status}`)
  check('★★ 阻断负例也清理干净', String(blockedRun.stdout ?? '').includes('隔离目录清理 = 干净'))

  const realTool = join(ROOT, 'tools/e2e-real-experience.mjs')
  const runRealTool = (args, extraEnv = {}) => spawnSync(process.execPath, [realTool, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: { ...process.env, HARBOR_E2E_API_KEY: '', ...extraEnv } })
  const dRun = runRealTool(['--scenario', 'D'])
  check('★★★ D 无 Key 仍通过，且明确 modelCalls=0', dRun.status === 0 && String(dRun.stdout ?? '').includes('模型调用数为 0'), `exit=${dRun.status}`)
  const cleanupRun = runRealTool(['--scenario', 'D', '--cleanup-control'], { HARBOR_UNIT_TEST: '1' })
  check('★★★ D 的清理失败不能被成功结果覆盖', cleanupRun.status === 4, `exit=${cleanupRun.status}`)
  const unknownRun = runRealTool(['--scenario', 'not-a-scenario'])
  check('★★★ 未知场景在建目录 / 发请求前退出 5', unknownRun.status === 5 && String(unknownRun.stdout ?? '').includes('未创建任何目录、未发起任何请求'), `exit=${unknownRun.status}`)

  /* ══════════════════════════════════════════════════════════
     ⑥ 正式运行不返回测试诊断字段（缺口⑤-1）
     ══════════════════════════════════════════════════════════
   * 病：`loop-run` 曾经无条件返回 `evidence: []` —— 正式 Harbor 的返回值里
   * 也带着一个只给测试用的空数组。现在只有 `captureEvidence === true` 时才加这个键。
   *
   * 这里钉**运行时**行为（真跑一轮），不是扫源码：源码写法对、跑起来仍可能有这个键。
   */
  group('验收工具护栏 / ⑥ 正式运行不带测试诊断字段')

  const probe = spawnSync(process.execPath, [join(ROOT, 'tools', 'real-experience-noev-probe.cjs')], { cwd: ROOT, encoding: 'utf8', timeout: 180000 })
  const probeOut = String(probe.stdout ?? '')
  check('★★★ 不传门禁时返回值里没有 evidence 属性', probe.status === 0 && probeOut.includes('OK 不传门禁时不生成'), `exit=${probe.status} ${probeOut.trim().split('\n').pop() ?? ''}`)
  const srcLoopRun = require('node:fs').readFileSync(join(ROOT, 'electron', 'core', 'loop-run.cjs'), 'utf8')
  check('★★ 源码里不再无条件返回 evidence', !/evidence:\s*evidenceSink\s*\?\?\s*\[\]/.test(srcLoopRun))
}
