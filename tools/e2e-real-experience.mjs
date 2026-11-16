/**
 * 真实模型经验闭环验收 —— **主入口**
 *
 * 跑真实模型，证明「经验进了提示 → 模型据此改了动作 → 独立验证器确认有效 → 记回原经验」。
 *
 * ── 凭证只在进程内（硬要求）────────────────────────────────────
 * 只从**当前进程的环境变量**读：`HARBOR_E2E_API_KEY`（必填）/ `HARBOR_E2E_BASE_URL` /
 * `HARBOR_E2E_MODEL` / `HARBOR_E2E_PROVIDER`。
 * ★ 绝不读任何 `credentials.json`、绝不写凭证；缺环境变量就 `REAL_MODEL_NOT_RUN`。
 *
 * ── 用法 ──
 *   --selfcheck   确定性自检（不调模型）      --plan   只说明会怎么做
 *   --scenario A  真跑一个场景（A/B/C1/C2）   --scenario all  真跑 A/B/C1/C2 + D（D 不调模型）
 *
 * ── 退出码 ── 0 通过 / 1 FAIL / 2 NOT_RUN / 3 BLOCKED / 4 清理失败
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

/* ── --selfcheck：确定性自检（实现见 real-experience-selfcheck.cjs）── */
function selfcheck() {
  const out = require('./real-experience-selfcheck.cjs').selfcheck({ ROOT, judge, LEVEL, preflight, env: ENV })
  console.log('\n──── 自检 ────')
  for (const one of out.results) console.log(`  ${one.pass ? '✓' : '✗'} ${one.name}${one.detail ? ` —— ${one.detail}` : ''}`)
  const failed = out.results.filter((one) => !one.pass).length
  console.log(`\n通过 ${out.results.length - failed} 项，失败 ${failed} 项`)
  return out.ok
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
  /*
   * ★ **真实模型循环只跑 A / B / C1 / C2**（第三阶段最终补正）：
   *   D 验的是**提示装配**，模型根本没被调用 —— 放进真实循环等于白花 token，
   *   还会让报告里多一个「看起来是真模型验过」的场景。D 在下面单独按确定性方式跑。
   *
   *   C 拆成两层：C1（不同工具，基础隔离）与 C2（同工具，危险形状）。
   */
  const MODEL_SCENARIOS = ['A', 'B', 'C1', 'C2']
  const wanted = WANT === 'all' ? MODEL_SCENARIOS : [WANT]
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
      const fn = { A: judge.judgeA, B: judge.judgeB, C: judge.judgeC, C1: judge.judgeC1, C2: judge.judgeC2, D: judge.judgeD }[key]
      reports.push(fn(result))
    }
    /*
     * ★ 场景 D 单独跑（`--scenario all` 时）：**不调模型、零 token**，只验提示装配。
     *   它读的是「哪些经验会被注入」这个纯函数结果，与模型无关 ——
     *   所以它的等级天花板是 SCRIPT_ONLY_PASS，也不进上面的真实模型循环。
     */
    if (WANT === 'all') {
      const d = await require('./real-experience-scenario-d.cjs').runScenarioD(harness, ENV)
      reports.push(d.report)
      /* D 自己的隔离目录也要清理干净；残留同样算清理失败（不许静默） */
      if (d.leftover.length > 0) cleanupFailed = true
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

/**
 * 场景 D 由 `real-experience-scenario-d.cjs` 负责（不调模型、零 token、天花板脚本级）。
 * 调用点在上面 `runScenarios` 里，这里不重复实现。
 */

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
