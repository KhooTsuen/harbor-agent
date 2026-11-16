/**
 * 自检 / 真实模型验收工具的**判据护栏**
 *
 * ── 为什么这一组必须进 `npm test` ──────────────────────────────
 * `tools/e2e-real-experience.mjs` 是真实模型验收的入口，它判定「成功」时用的
 * 是 `tools/real-experience-scenarios.cjs` 里的几个纯函数。那几个函数如果被
 * 放松（比如把「B 认领了 A」判成通过），**加一次真实的失败验收就会变成绿**，
 * 而没有任何东西会察觉 —— 测试绿、报告也绿。
 *
 * 所以这一组钉三件事：
 *   ① 进程内凭证：没设环境变量时行为与改动前一致；设了就生效；`set()` 被拒
 *   ② 场景 C 判据：脏证据必须 FAIL，净证据必须 PASS（两边都钉，防「一律红/一律绿」）
 *   ③ 场景 D 天花板：无论多干净都只到 SCRIPT_ONLY_PASS（不许被读成真模型通过）
 *
 * ⚠️ 这里不联网、不读真实凭证、不调模型 —— 纯判据 + 纯内存。
 */
import { check, group } from '../harness.mjs'
import { ROOT, join, require } from '../env.mjs'

export async function run() {
  const ephPath = join(ROOT, 'electron/core/credentials-ephemeral.cjs')
  const credPath = join(ROOT, 'electron/core/credentials.cjs')
  const judgePath = join(ROOT, 'tools/real-experience-scenarios.cjs')

  const fresh = () => {
    /* 两侧都有缓存，各自清掉才能重放「设了 / 没设」两种状态 */
    for (const p of [ephPath, credPath]) {
      try {
        delete require.cache[require.resolve(p)]
      } catch {
        /* 还没加载过 */
      }
    }
    return { eph: require(ephPath), cred: require(credPath) }
  }

  const saved = process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS
  const savedUnit = process.env.HARBOR_UNIT_TEST
  const savedDir = process.env.HARBOR_UNIT_TEST_DATA_DIR
  const REF = 'provider:selftest-ephemeral'
  /*
   * ★ 第三阶段补正：进程内凭证现在有**三重门禁**（测试模式 + 数据根在 runs 内 + 变量格式）。
   *   这一组要验「设了就生效」，所以得把前两条摆成开门状态 —— 它们本身就是生产环境的开关。
   */
  const openGate = () => {
    process.env.HARBOR_UNIT_TEST = '1'
    process.env.HARBOR_UNIT_TEST_DATA_DIR = join(ROOT, 'data', 'harbor-test', 'runs', 'selftest-241')
  }

  try {
    /* ══════════════════════════════════════════════════════════
       ① 进程内凭证
       ══════════════════════════════════════════════════════════ */
    group('真实模型验收 / ① 进程内凭证：不设环境变量时行为不变')

    delete process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS
    openGate()
    {
      const m = fresh()
      check('★★ 没设环境变量 → active() 为 false（生产行为零变化）', m.eph.active() === false)
      check('没设 → 该 ref 没有进程内值', m.eph.get(REF) === '' && m.eph.has(REF) === false)
    }

    group('真实模型验收 / ② 进程内凭证：设了才生效')

    openGate()
    process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS = JSON.stringify({ [REF]: 'duMMy-selftest-ephemeral-NOT-A-KEY' })
    {
      const m = fresh()
      check('★★ 设了 → active() 为 true', m.eph.active() === true)
      check('★★ get() 拿到进程内的值', m.cred.get(REF) === 'duMMy-selftest-ephemeral-NOT-A-KEY')
      check('★★ has() 也认为有（否则发请求前会被当成「没填 Key」）', m.cred.has(REF) === true)
      let rejected = false
      try {
        m.cred.set(REF, 'should-not-land-on-disk')
      } catch (error) {
        rejected = String(error?.message ?? '').includes('进程内凭证模式')
      }
      check('★★★ 进程内凭证模式下 set() 被拒（Key 绝不落盘）', rejected === true)
      check('别的 ref 不被替换（回落文件路径）', m.cred.get('provider:definitely-not-set') === '')
    }

    group('真实模型验收 / ③ 进程内凭证：坏输入不会被当成 Key')

    for (const [label, raw] of [
      ['非 JSON', 'not-json'],
      ['数组', '["x"]'],
      ['值是数字', JSON.stringify({ [REF]: 1 })],
      ['空对象', '{}'],
    ]) {
      process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS = raw
      const m = fresh()
      check(`坏输入（${label}）→ 不被当成 Key`, m.eph.active() === false && m.cred.get(REF) !== 'duMMy-selftest-ephemeral-NOT-A-KEY')
    }

    /* ══════════════════════════════════════════════════════════
       ② 场景 C 判据（**两边都钉**）
       ══════════════════════════════════════════════════════════ */
    group('真实模型验收 / ④ 场景 C 判据：脏证据必须红')
    const judge = require(judgePath)
    /* ★ 第三阶段补正后的判据读的是「实际交付」+ 目标/toolCallId，夹具随之更新 */
    const failA = { failureId: 'f-A', tool: 'read_file', target: 'missing-a.txt', toolCallId: 'call-A', fixToolCallId: 'fix-A', verifyToolCallId: 'ver-A' }
    const failB = { failureId: 'f-B', tool: 'run_shell', target: 'no-such-b.txt', toolCallId: 'call-B', fixToolCallId: '', verifyToolCallId: '' }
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
      /* ★ 新口径：B 之前 / B 之后的验证数（旧字段 verificationsOfA 已废） */
      verificationsOfABeforeB: 0,
      verificationsOfAAfterB: 0,
      activeTurnsAfter: 0,
      pendingAfter: 0,
      countersBeforeCleanup: { delivery: 2 },
    }

    {
      /* 让 B 看到 A 的经验，并伪装成「请求前注入」—— 这正是第四轮那个串账缺陷的形状 */
      const dirty = judge.judgeC1({
        ...base,
        postFailureBindings: [{ failureId: 'f-A', experienceId: 'expA' }],
        delivery: [{ source: 'pre_request', experienceId: 'expA', failureId: 'f-B', target: 'no-such-b.txt', toolCallId: 'call-B' }],
        deliveredToA: ['expA'],
        deliveredToB: ['expA'],
        deliveredPreRequest: ['expA'],
      })
      check('★★★ 串账（B 收到 A 的经验）→ 判 FAIL', dirty.level === judge.LEVEL.FAIL)
      const leak = dirty.checks.find((one) => one.name.includes('没有 A 的那条'))
      check('★★ 并且精确定位到那条泄漏', leak?.pass === false, String(leak?.detail ?? ''))
    }
    {
      /* 两个 failureId 相同 → 也要红（否则「隔离」无从谈起） */
      const same = judge.judgeC1({
        ...base,
        failureIdB: 'f-A',
        postFailureBindings: [{ failureId: 'f-A', experienceId: 'expA' }],
        delivery: [{ source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A' }],
        deliveredToA: ['expA'],
        deliveredToB: [],
        deliveredPreRequest: [],
      })
      check('★★ 两个 failureId 相同 → 判 FAIL', same.level === judge.LEVEL.FAIL)
    }
    {
      /* 无归属绑定（failureId 为空）→ 红 */
      const orphan = judge.judgeC1({
        ...base,
        postFailureBindings: [{ failureId: '', experienceId: 'expX' }],
        delivery: [],
        deliveredToA: [],
        deliveredToB: [],
        deliveredPreRequest: [],
        unboundPostFailure: 1,
      })
      check('★ 无归属的失败后注入 → 判 FAIL', orphan.level === judge.LEVEL.FAIL)
    }
    {
      /* 收尾没清账 → 红 */
      const leftover = judge.judgeC1({
        ...base,
        activeTurnsAfter: 1,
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
      })
      check('★★ 收尾后账本没清 → 判 FAIL', leftover.level === judge.LEVEL.FAIL)
    }

    group('真实模型验收 / ⑤ 场景 C 判据：干净证据必须绿（防「一律红」）')
    {
      const good = judge.judgeC1({
        ...base,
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
      })
      check('★★★ 干净证据 → REAL_MODEL_PASS', good.level === judge.LEVEL.REAL, good.level)
      check('它的每一条断言都过了', good.checks.every((one) => one.pass), JSON.stringify(good.checks.filter((one) => !one.pass)))
    }

    /* ══════════════════════════════════════════════════════════
       ③ 场景 D 的天花板
       ══════════════════════════════════════════════════════════ */
    group('真实模型验收 / ⑥ 场景 D 只到 SCRIPT_ONLY_PASS')
    {
      const d = judge.judgeD({
        ran: true,
        candidateId: 'c',
        suspendedId: 's',
        staleId: 'st',
        liveId: 'lv',
        injectedIds: ['lv'],
        modelCalls: 0,
      })
      check('★★★ 场景 D 再干净也只到 SCRIPT_ONLY_PASS（不许当成真模型通过）', d.level === judge.LEVEL.SCRIPT, d.level)
      check('它的判据本身是全过的（只是等级有天花板）', d.checks.every((one) => one.pass))

      /* 夹带（注入 2 条）→ 红 */
      const extra = judge.judgeD({ ran: true, candidateId: 'c', suspendedId: 's', staleId: 'st', liveId: 'lv', injectedIds: ['lv', 'c'] })
      check('★★ candidate 混进提示 → 判 FAIL', extra.level === judge.LEVEL.FAIL)
    }

    /* ══════════════════════════════════════════════════════════
       ④ 等级常量不许混用
       ══════════════════════════════════════════════════════════ */
    group('真实模型验收 / ⑦ 五种等级各自独立')
    {
      const levels = Object.values(judge.LEVEL)
      check('等级共 5 种且互不相同', levels.length === 5 && new Set(levels).size === 5)
      check('★ 没跑过的场景一律 NOT_RUN（不许默认成功）', judge.reportOf('A', { ran: false }).level === judge.LEVEL.NOT_RUN)
      check(
        '★ 被阻断的场景一律 BLOCKED（哪怕断言全过）',
        judge.reportOf('A', { ran: true, blocked: '缺环境变量', list: [] }).level === judge.LEVEL.BLOCKED,
      )
    }
  } finally {
    /* 恢复环境变量：这一组只是探针，不能把状态漏给后面的组 */
    if (saved === undefined) delete process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS
    else process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS = saved
    if (savedUnit === undefined) delete process.env.HARBOR_UNIT_TEST
    else process.env.HARBOR_UNIT_TEST = savedUnit
    if (savedDir === undefined) delete process.env.HARBOR_UNIT_TEST_DATA_DIR
    else process.env.HARBOR_UNIT_TEST_DATA_DIR = savedDir
    fresh()
  }
}
