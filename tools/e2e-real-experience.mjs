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
 * ── 退出码 ── 0 通过 / 1 FAIL / 2 NOT_RUN / 3 BLOCKED / 4 清理失败 / 5 参数错误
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
const CLEANUP_CONTROL = ARGS.includes('--cleanup-control') && process.env.HARBOR_UNIT_TEST === '1'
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
   真跑
   ══════════════════════════════════════════════════════════════ */

/** 场景名白名单（`C` 是旧名，等价于 C1）—— 未知名字在**创建目录 / 调模型之前**就拒绝 */
const SCENARIO_ALIAS = { C: 'C1' }
const MODEL_SCENARIOS = ['A', 'B', 'C1', 'C2']
const ALL_SCENARIOS = new Set([...MODEL_SCENARIOS, 'D', 'all'])

/** 通过清单：**只有列在这里的等级才算成功**（D 的天花板是脚本级） */
const PASS_LEVELS = new Set([LEVEL.REAL, LEVEL.SCRIPT])

/** 把用户写的场景名规范化；不认识返回空串（调用方据此拒绝） */
function normalizeWant(raw) {
  const key = String(raw ?? '').trim()
  if (!key) return 'all'
  const upper = SCENARIO_ALIAS[key.toUpperCase()] ?? key.toUpperCase()
  return ALL_SCENARIOS.has(upper) || ALL_SCENARIOS.has(key) ? (ALL_SCENARIOS.has(key) ? key : upper) : ''
}

/**
 * 只跑确定性场景 D：**不要 Key、不过 preflight、不建真实模型子进程**。
 *
 * ★ 为什么单独一条路（第三阶段收口）：D 验的是「哪些经验能进提示」，那发生在
 *   提示装配阶段 —— 模型根本没被调用。旧实现把 D 塞进真实模型循环，于是
 *   `--scenario D` 也会先去 `preflight()` 要 API Key，没 Key 就报 NOT_RUN 退 2，
 *   明明它一个 token 都不花。
 */
async function runOnlyD() {
  const d = await require('./real-experience-scenario-d.cjs').runScenarioD(harness, ENV, {
    simulateCleanupFailure: CLEANUP_CONTROL,
  })
  const note = d.leftover.length > 0 ? `清理失败，残留：${d.leftover.join('；')}` : '隔离数据已清理（D 不调模型）'
  printReport([d.report], note)
  if (d.leftover.length > 0) return 4
  if (!PASS_LEVELS.has(d.report.level)) return d.report.level === LEVEL.BLOCKED ? 3 : 1
  return 0
}

async function runScenarios() {
  /*
   * ① **未知场景名先拒绝**（第三阶段收口）：旧实现在 `fn` 映射里取不到函数，
   *    一路跑到 KPI 之后才在运行时崩 —— 既没明确退出码，也已经白建了目录。
   */
  const wanted = normalizeWant(WANT)
  if (!wanted) {
    console.log(`\n未知场景：${WANT}`)
    console.log(`  可用：${[...ALL_SCENARIOS].join(' / ')}（C 等价于 C1）`)
    console.log('  未创建任何目录、未发起任何请求。')
    return 5
  }

  /* ② D 走确定性路径：不需要 Key，也不进真实模型循环 */
  if (wanted === 'D') return runOnlyD()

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
   * ★ **真实模型循环只跑 A / B / C1 / C2**：D 验的是**提示装配**，模型没被调用 ——
   *   放进真实循环等于白花 token，还会让报告里多一个「看起来是真模型验过」的场景。
   */
  const list = wanted === 'all' ? MODEL_SCENARIOS : [wanted]
  const reports = []
  const created = []
  /* ★ **累积**清理失败：D 的残留不许被后面的成功清理覆盖掉 */
  let cleanupFailed = false
  const leftoverNotes = []

  try {
    for (const key of list) {
      const dir = harness.makeRunDir(key)
      created.push(dir)
      const { credentialRef } = harness.seedConfig(dir, cfg)
      const { code, result, stderr } = await harness.runBootstrap(dir, { scenario: key, credentialRef, model: cfg.model, provider: cfg.provider }, cfg)
      if (!result) {
        reports.push(judge.reportOf(key, { ran: false, blocked: `子进程没返回结果（exit=${code}）${stderr ? `：${stderr}` : ''}` }))
        continue
      }
      const fn = { A: judge.judgeA, B: judge.judgeB, C1: judge.judgeC1, C2: judge.judgeC2 }[key]
      reports.push(fn(result))
    }
    /* D 单独按确定性方式跑（`all` 时）；它的残留单独记，不与上面的互相覆盖 */
    if (wanted === 'all') {
      const d = await require('./real-experience-scenario-d.cjs').runScenarioD(harness, ENV, {
        simulateCleanupFailure: CLEANUP_CONTROL,
      })
      reports.push(d.report)
      if (d.leftover.length > 0) {
        cleanupFailed = true
        leftoverNotes.push(...d.leftover)
      }
    }
  } finally {
    /* ★ 成功 / 判据失败 / 抛异常，三路都走这里 */
    const leftover = harness.cleanup(created)
    /* ★ **累积**，不是覆盖 —— 旧实现这一行把 D 的失败直接抹掉了 */
    cleanupFailed = cleanupFailed || leftover.length > 0
    leftoverNotes.push(...leftover)
    printReport(reports, cleanupFailed ? `清理失败，残留：${leftoverNotes.join('；')}` : '隔离数据已清理')
  }

  if (cleanupFailed) return 4
  /*
   * 退出码优先级：4 清理失败 → 3 任一 BLOCKED → 2 全部 NOT_RUN → 1 任一 FAIL → 0 达各自等级
   * 混合结果里**只要有一个 BLOCKED / NOT_RUN，就不许退 0**。
   */
  const levels = reports.map((one) => one.level)
  if (levels.includes(LEVEL.BLOCKED)) return 3
  if (levels.length === 0 || levels.every((one) => one === LEVEL.NOT_RUN)) return 2
  if (levels.includes(LEVEL.NOT_RUN)) return 3
  if (levels.includes(LEVEL.FAIL)) return 1
  /* ★ 成功白名单：不在清单里的等级（例如漏压的 REAL）也不算过 */
  if (!levels.every((one) => PASS_LEVELS.has(one))) return 1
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
 *   5 = 参数错误（未知场景；在建目录 / 发请求之前拒绝）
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
