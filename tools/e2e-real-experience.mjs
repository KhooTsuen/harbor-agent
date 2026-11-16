/**
 * 真实模型经验闭环验收 —— **主入口**
 *
 * 跑真实模型，证明「经验进了提示 → 模型据此改了动作 → 独立验证器确认有效 → 记回原经验」。
 *
 * ── 凭证只在进程内（硬要求）────────────────────────────────────
 * 只从**当前进程的环境变量**读：
 *   `HARBOR_E2E_API_KEY`        必填。真实 API Key（不进命令行、不落盘、不打印）
 *   `HARBOR_E2E_BASE_URL`       可选。默认 https://api.deepseek.com/v1
 *   `HARBOR_E2E_MODEL`          可选。默认 deepseek-chat
 *   `HARBOR_E2E_PROVIDER`       可选。默认 DeepSeek
 * ★ 绝不读任何 `credentials.json`、绝不写凭证；缺环境变量就 `REAL_MODEL_NOT_RUN`。
 *
 * ── 用法 ──
 *   node tools/e2e-real-experience.mjs --selfcheck     # 确定性自检（不调模型）
 *   node tools/e2e-real-experience.mjs --plan          # 只说明会怎么做
 *   node tools/e2e-real-experience.mjs --scenario A    # 真跑一个场景
 *   node tools/e2e-real-experience.mjs --scenario all  # 真跑 A/B/C/D
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const ROOT = resolve(import.meta.dirname, '..')
const judge = require(resolve(ROOT, 'tools', 'real-experience-scenarios.cjs'))
const harness = require(resolve(ROOT, 'tools', 'real-experience-harness.cjs'))
const { LEVEL } = judge

const ARGS = process.argv.slice(2)
const SELFCHECK = ARGS.includes('--selfcheck')
const PLAN_ONLY = ARGS.includes('--plan')
const WANT = (() => {
  const i = ARGS.indexOf('--scenario')
  return i >= 0 && ARGS[i + 1] ? String(ARGS[i + 1]) : 'all'
})()

/** 环境变量（只在内存里，绝不打印内容） */
const ENV = {
  key: String(process.env.HARBOR_E2E_API_KEY ?? ''),
  baseUrl: String(process.env.HARBOR_E2E_BASE_URL ?? 'https://api.deepseek.com/v1').trim(),
  model: String(process.env.HARBOR_E2E_MODEL ?? 'deepseek-chat').trim(),
  provider: String(process.env.HARBOR_E2E_PROVIDER ?? 'DeepSeek').trim(),
}

/**
 * 前置检查。★ 不看任何 Harbor 配置文件：没设就是没设，不许回退读用户真实凭证库。
 * @returns {{ ok: boolean, level: string, reason: string }}
 */
function preflight() {
  if (!ENV.key) {
    return { ok: false, level: LEVEL.NOT_RUN, reason: '缺少临时环境变量 HARBOR_E2E_API_KEY（本工具不读任何 Harbor 凭证文件）' }
  }
  if (!ENV.baseUrl) return { ok: false, level: LEVEL.BLOCKED, reason: 'HARBOR_E2E_BASE_URL 为空' }
  let host = ''
  try {
    host = new URL(ENV.baseUrl).hostname
  } catch {
    return { ok: false, level: LEVEL.BLOCKED, reason: 'HARBOR_E2E_BASE_URL 不是合法 URL' }
  }
  if (['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(host)) {
    return { ok: false, level: LEVEL.BLOCKED, reason: `baseUrl 指向本机（${host}）—— 那是假上游，不能当真实模型` }
  }
  return { ok: true, level: '', reason: '' }
}

/** 打印场景结论（只写等级 / 计数 / 路径，绝不写请求正文或凭证） */
function printReport(reports, note) {
  const sum = judge.summarize(reports)
  console.log('\n══════════ 真实模型经验闭环验收 ══════════')
  for (const one of reports) {
    console.log(`\n【场景 ${one.id}】${one.title}`)
    console.log(`  等级 = ${one.level}${one.ceiling === LEVEL.SCRIPT ? '（上限 SCRIPT_ONLY_PASS）' : ''}`)
    if (one.blocked) console.log(`  阻断 = ${one.blocked}`)
    for (const c of one.checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}${c.detail ? ` —— ${c.detail}` : ''}`)
  }
  console.log('\n────────── 汇总 ──────────')
  console.log(`  REAL_MODEL_PASS=${sum.real}  SCRIPT_ONLY_PASS=${sum.script}  NOT_RUN=${sum.notRun}  BLOCKED=${sum.blocked}  FAIL=${sum.failed}`)
  if (note) console.log(`  说明 = ${note}`)
  console.log('════════════════════════════════════════\n')
}

/* ══════════════════════════════════════════════════════════════
   --selfcheck：确定性自检（不调模型、不要凭证）
   ══════════════════════════════════════════════════════════════ */
function selfcheck() {
  const results = []
  const rec = (name, pass, detail) => results.push({ name, pass: pass === true, detail: String(detail ?? '') })
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8')
  const harnessSrc = readFileSync(resolve(ROOT, 'tools', 'real-experience-harness.cjs'), 'utf8')
  const judgeSrc = readFileSync(resolve(ROOT, 'tools', 'real-experience-scenarios.cjs'), 'utf8')

  /* ① 凭证卫生（静态） */
  rec('harness 不写 credentials.json', !/writeFileSync\([^)]*credential/i.test(harnessSrc))
  rec('Key 不进命令行参数（只走 env）', !/spawn\([^)]*\.key\b/.test(harnessSrc))
  rec('主入口不打印 Key', !/console\.log\([^)]*ENV\.key\b/.test(selfSrc))
  rec('判据模块与磁盘/进程无关（纯计算）', !/require\(['"]node:fs/.test(judgeSrc) && !/process\.env/.test(judgeSrc))

  /* ② 场景 C 判据：脏证据必须 FAIL，且精确定位到「B 收到了 A 的经验」 */
  const failA = { failureId: 'f-A', tool: 'read_file', target: 'missing-a.txt', toolCallId: 'call-A', fixToolCallId: 'fix-A', verifyToolCallId: 'ver-A' }
  const failB = { failureId: 'f-B', tool: 'run_shell', target: 'no-such-b.txt', toolCallId: 'call-B', fixToolCallId: '', verifyToolCallId: '' }
  const badC = judge.judgeC({
    ran: true,
    evidenceTaken: 1,
    failures: [failA, failB],
    failureIdA: 'f-A',
    failureIdB: 'f-B',
    toolCallIdA: 'call-A',
    toolCallIdB: 'call-B',
    experienceIdA: 'expA',
    experienceIdB: 'expB',
    postFailureBindings: [{ failureId: 'f-A', experienceId: 'expA' }],
    delivery: [
      { source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A' },
      { source: 'pre_request', experienceId: 'expA', failureId: 'f-B', target: 'missing-b.txt', toolCallId: 'call-B' },
    ],
    deliveredToA: ['expA'],
    deliveredToB: ['expA'],
    deliveredPreRequest: ['expA'],
    unboundPostFailure: 0,
    endReason: 'completed',
    countersBeforeCleanup: { delivery: 2 },
    verificationsOfA: 0,
    activeTurnsAfter: 0,
    pendingAfter: 0,
  })
  rec('★★ 场景 C 判据抓得住「B 收到了 A 的经验」', badC.level === LEVEL.FAIL, badC.level)
  const leak = badC.checks.find((one) => one.name.includes('没有 A 的那条'))
  rec('★★ 它精确定位到那条泄漏', leak?.pass === false, leak?.detail ?? '')

  /* ③ 干净证据必须 PASS（证明判据不是「一律红」） */
  const goodC = judge.judgeC({
    ran: true,
    evidenceTaken: 1,
    failures: [failA, failB],
    failureIdA: 'f-A',
    failureIdB: 'f-B',
    toolCallIdA: 'call-A',
    toolCallIdB: 'call-B',
    experienceIdA: 'expA',
    experienceIdB: 'expB',
    postFailureBindings: [
      { failureId: 'f-A', experienceId: 'expA' },
      { failureId: 'f-B', experienceId: 'expB' },
    ],
    delivery: [
      { source: 'post_failure', experienceId: 'expA', failureId: 'f-A', target: 'missing-a.txt', toolCallId: 'call-A' },
      { source: 'post_failure', experienceId: 'expB', failureId: 'f-B', target: 'missing-b.txt', toolCallId: 'call-B' },
    ],
    deliveredToA: ['expA'],
    deliveredToB: ['expB'],
    deliveredPreRequest: [],
    unboundPostFailure: 0,
    endReason: 'completed',
    countersBeforeCleanup: { delivery: 2 },
    verificationsOfA: 0,
    activeTurnsAfter: 0,
    pendingAfter: 0,
  })
  rec('★★ 同一组证据干净时判为 REAL_MODEL_PASS', goodC.level === LEVEL.REAL, goodC.level)

  /* ④ 无归属绑定必须被抓出来 */
  const orphan = judge.judgeC({
    ran: true,
    evidenceTaken: 1,
    failures: [failA, failB],
    failureIdA: 'f-A',
    failureIdB: 'f-B',
    toolCallIdA: 'call-A',
    toolCallIdB: 'call-B',
    experienceIdA: 'expA',
    experienceIdB: 'expB',
    postFailureBindings: [{ failureId: '', experienceId: 'expX' }],
    delivery: [],
    deliveredToA: [],
    deliveredToB: [],
    deliveredPreRequest: [],
    unboundPostFailure: 1,
    endReason: 'completed',
    countersBeforeCleanup: { delivery: 0 },
    verificationsOfA: 0,
    activeTurnsAfter: 0,
    pendingAfter: 0,
  })
  rec('★ 无归属的失败后注入会被判红', orphan.level === LEVEL.FAIL, orphan.level)

  /* ⑤ 场景 D 的天花板必须是 SCRIPT —— 不许被读成真模型通过 */
  const d = judge.judgeD({ ran: true, candidateId: 'c', suspendedId: 's', staleId: 'st', liveId: 'lv', injectedIds: ['lv'] })
  rec('★★ 场景 D 再干净也只到 SCRIPT_ONLY_PASS', d.level === LEVEL.SCRIPT, d.level)

  /* ⑥ 前置闸 */
  const saved = { ...ENV }
  ENV.key = ''
  rec('没设 Key → NOT_RUN', preflight().level === LEVEL.NOT_RUN)
  ENV.key = 'placeholder-not-a-real-key'
  ENV.baseUrl = 'http://127.0.0.1:9981/v1'
  rec('★ baseUrl 指向本机 → BLOCKED（假上游不算真模型）', preflight().level === LEVEL.BLOCKED)
  Object.assign(ENV, saved)

  const failed = results.filter((one) => !one.pass).length
  console.log('\n──── 自检 ────')
  for (const one of results) console.log(`  ${one.pass ? '✓' : '✗'} ${one.name}${one.detail ? ` —— ${one.detail}` : ''}`)
  console.log(`\n通过 ${results.length - failed} 项，失败 ${failed} 项`)
  return failed === 0
}

/* ══════════════════════════════════════════════════════════════
   真跑（本轮不执行）
   ══════════════════════════════════════════════════════════════ */
async function runScenarios() {
  const pre = preflight()
  if (!pre.ok) {
    console.log('\nREAL_MODEL_NOT_RUN')
    console.log(`  等级 = ${pre.level}`)
    console.log(`  原因 = ${pre.reason}`)
    console.log(`  模型 = ${ENV.model}（provider=${ENV.provider}）`)
    console.log('  未读取任何 Harbor 凭证文件。')
    return pre.level === LEVEL.BLOCKED ? 3 : 2
  }

  const cfg = harness.settingsOf(ENV)
  const wanted = WANT === 'all' ? ['A', 'B', 'C', 'D'] : [WANT]
  const reports = []
  const created = []
  let cleanupFailed = false

  try {
    for (const key of wanted) {
      const dir = harness.makeRunDir(key)
      created.push(dir)
      const { credentialRef } = harness.seedConfig(dir, cfg)
      const { code, result, stderr } = await harness.runBootstrap(dir, { scenario: key, credentialRef, model: cfg.model, provider: cfg.provider }, cfg)
      if (!result) {
        reports.push(judge.reportOf(key, { ran: false, blocked: `子进程没返回结果（exit=${code}）${stderr ? `：${stderr}` : ''}` }))
        continue
      }
      const fn = { A: judge.judgeA, B: judge.judgeB, C: judge.judgeC, D: judge.judgeD }[key]
      reports.push(fn(result))
    }
  } finally {
    /* ★ 成功 / 判据失败 / 抛异常，三路都走这里 */
    const leftover = harness.cleanup(created)
    cleanupFailed = leftover.length > 0
    printReport(reports, cleanupFailed ? `清理失败，残留：${leftover.join('；')}` : '隔离数据已清理')
  }

  if (cleanupFailed) return 4
  /*
   * ★ 退出码优先级（第三阶段补正，实测缺陷：子进程 BLOCKED 时顶层曾返回 0）：
   *   4 清理失败 → 3 任一 BLOCKED → 2 全部 NOT_RUN → 1 任一已执行 FAIL → 0 达各自等级
   *   混合结果里**只要有一个 BLOCKED，就不许退 0**。
   */
  const levels = reports.map((one) => one.level)
  if (levels.includes(LEVEL.BLOCKED)) return 3
  if (levels.length > 0 && levels.every((one) => one === LEVEL.NOT_RUN)) return 2
  if (levels.includes(LEVEL.NOT_RUN)) return 3
  if (levels.includes(LEVEL.FAIL)) return 1
  return 0
}

/* ── 入口 ──
 * ★ 退出码是**唯一可编程判据**（报告是给人看的，退出码是给脚本看的）：
 *   0 = 全部通过（含 REAL_MODEL_PASS / SCRIPT_ONLY_PASS）
 *   1 = 跑了但判据 FAIL
 *   2 = NOT_RUN（没设环境变量 —— 不代表失败）
 *   3 = BLOCKED（凭证被挡：baseUrl 指向本机等）
 *   4 = 清理失败（隔离目录残留，必须让人知道）
 */
if (PLAN_ONLY) {
  /* ★ 先把「有没有 Key」算成布尔再打印：正文里不出现 ENV.key，将来误改成插值也漏不出去 */
  const hasKey = Boolean(ENV.key)
  console.log('\n── 计划（不执行）──')
  console.log(`  场景 = ${WANT}`)
  console.log(`  模型 = ${ENV.model}  provider = ${ENV.provider}  baseUrl = ${ENV.baseUrl}`)
  console.log(`  凭证 = ${hasKey ? '已从环境变量读到（内容不打印）' : '未设置 → 会报 REAL_MODEL_NOT_RUN'}`)
  console.log(`  数据根 = ${harness.RUNS}\\real-exp-<时间戳>-<场景>（每场景独立，跑完删除）`)
  console.log('  链路：隔离 config → bootstrap 子进程（进程内凭证）→ 真 loop.run → 真工具执行')
  console.log('        → 判据读结构化证据 → finally 清理')
  process.exit(0)
}

if (SELFCHECK) process.exit(selfcheck() ? 0 : 1)
/* ★ 真跑：直接把 `runScenarios` 的退出码透出去（2=NOT_RUN / 3=BLOCKED / 4=清理失败 / 1=FAIL） */
process.exit(await runScenarios())
