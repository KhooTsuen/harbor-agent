/**
 * 自检 / 因果归因（第二阶段）—— 「这次成功算不算修好了那条经验」
 *
 * ── 这一组的纪律（第二轮验收要求）──────────────────────────────
 *
 * **全部通过公开生产入口驱动**：`loop.observeRun` / `loop.sectionFor`（生产路径
 * 就是这两个入口，一个来自 `tool-runner`、一个来自 `loop-prompt`）。
 *
 * 直接改内部字段的写法（`turn.injected` / `trace.adopted` / `actionsAfter`）**一律不许**：
 * 那样测的是「判据函数对不对」，测不出「接线通不通」—— 而第二批缺口恰恰全在接线上。
 *
 * 真实链路的形状（每一组都照这个来）：
 *   ① `sectionFor` 让提示真的带上某条经验（注入账本记下它）
 *   ② 工具失败 → 轨迹
 *   ③ 修复动作（写文件 / 换命令）→ 动作序列
 *   ④ 同工具同目标成功 → 验证器确认 → 结算
 *
 * 纯函数判据（指纹粒度、验证器版本、Shell 形状）仍直接调模块 —— 它们没有接线。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'

import { check, group } from '../harness.mjs'
import { ROOT, SANDBOX, join, require } from '../env.mjs'
import { join as nodeJoin } from 'node:path'

const DIR = 'selftest-234'

export async function run() {
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const recipe = require(join(ROOT, 'electron/core/experience-recipe.cjs'))
  const triage = require(join(ROOT, 'electron/core/experience-triage.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))

  const FILE = `${DIR}/target.txt`
  const ABS = nodeJoin(SANDBOX, FILE)
  /** 用户复述那句话（归一化之后与经验 triggerText 一致 → 真能命中注入） */
  const SAY = `错误：文件不存在：${FILE}`
  const failFact = () => failure.of({ toolName: 'read_file', ok: false, output: SAY })

  const clean = () => {
    store.clear()
    trace.resetAll()
    causal.resetRequests()
  }
  const verifs = (id) => (store.get(id)?.verifications ?? []).length

  /** 一套「失败」的完整参数（同一个 session 就是同一轮） */
  const argsOf = (sid, ob, extra = {}) => ({
    toolName: 'read_file',
    args: { path: FILE },
    text: SAY,
    workdir: SANDBOX,
    sessionId: sid,
    opportunityId: ob,
    ...extra,
  })
  const readFail = (sid, ob) => loop.observeRun(argsOf(sid, ob, { ok: false, failure: failFact() }))
  const readOk = (sid, ob) => loop.observeRun(argsOf(sid, ob, { ok: true }))
  /**
   * 修复动作：**真的把文件写出来** + 记进动作序列。
   * ★ 只调 `observeRun` 是不够的 —— 那是「观察」，不执行工具，验证器就看不到文件。
   *   真实链路里 `write_file` 会真写盘，这里必须照做，否则测的是假场景。
   */
  const repair = (sid, ob) => {
    writeFileSync(ABS, 'ok\n', 'utf8')
    return loop.observeRun({
      toolName: 'write_file',
      args: { path: FILE, content: 'ok\n' },
      ok: true,
      text: '已写入',
      workdir: SANDBOX,
      sessionId: sid,
      opportunityId: ob,
    })
  }
  /** 一段「注入 → 失败 → 修复 → 验收」的完整回合（返回验收那一步的结果） */
  const round = (sid, msgId, pre = '') => {
    loop.sectionFor({ userText: SAY, sessionId: sid, messageId: msgId })
    rmSync(ABS, { force: true })
    readFail(sid, `${pre}f`)
    repair(sid, `${pre}fix`)
    return readOk(sid, `${pre}o`)
  }
  /** 造一条已生效的经验 —— 同样只走真实链路（三个独立回合各采用一次） */
  const seedVerified = () => {
    const born = loop.observeRun({ toolName: 'read_file', args: { path: FILE }, ok: false, failure: failFact(), text: SAY, workdir: SANDBOX, sessionId: 's234-seed', opportunityId: 'seed0' })
    for (const n of [1, 2, 3]) round(`s234-seed-r${n}`, `seed${n}`, `v${n}`)
    return born.item?.id ?? ''
  }

  mkdirSync(nodeJoin(SANDBOX, DIR), { recursive: true })

  /* ① 同工具同目标后来成功，但**没采用经验** → 不计数 */
  group('因果归因 / ① 没采用就不计数')
  clean()
  {
    const id = seedVerified()
    const before = verifs(id)
    /* 故意**不调 sectionFor**：这一轮没注入那条经验 */
    rmSync(ABS, { force: true })
    readFail('s234-a', 'a1')
    repair('s234-a', 'a2')
    const ok = readOk('s234-a', 'a3')
    check('★★ 没注入过 → 不算采用（不计数）', ok.action !== 'verified' && ok.action !== 'adopted', String(ok.action))
    check('★ 验证次数没涨', verifs(id) === before, `${before} → ${verifs(id)}`)
  }

  /* ② 环境自己恢复（文件自己出现、没有任何修复动作）→ 不计数 */
  group('因果归因 / ② 环境自己恢复不算修好')
  clean()
  {
    const id = seedVerified()
    const before = verifs(id)
    loop.sectionFor({ userText: SAY, sessionId: 's234-b', messageId: 'm234-b' })
    rmSync(ABS, { force: true })
    readFail('s234-b', 'b1')
    /* 文件自己出现了 —— 中间**没有任何工具动作**（没有 repair()） */
    writeFileSync(ABS, 'ok\n', 'utf8')
    const ok = readOk('s234-b', 'b2')
    check('★★ 注入过但没做任何修复动作 + 原样重跑 → 不计数', ok.action !== 'verified' && ok.action !== 'adopted', String(ok.action))
    check('★ 验证次数没涨', verifs(id) === before, `${before} → ${verifs(id)}`)
  }

  /* ③ 同一请求连做三次 → 最多算一次 */
  group('因果归因 / ③ 同一请求不能刷满三次')
  clean()
  {
    const id = seedVerified()
    const before = verifs(id)
    /* 同一个 requestId（同一条用户消息）= 同一次请求 */
    loop.sectionFor({ userText: SAY, sessionId: 's234-c', messageId: 'm234-c' })
    for (const n of [1, 2, 3]) {
      rmSync(ABS, { force: true })
      readFail('s234-c', `c${n}f`)
      repair('s234-c', `c${n}fix`)
      readOk('s234-c', `c${n}o`)
    }
    check('★★ 同一请求内连成功三次 → 最多算一次', verifs(id) - before <= 1, `${before} → ${verifs(id)}`)
  }

  /* ④ 三个**独立请求**各采用一次 → 累计到升级门槛 */
  group('因果归因 / ④ 独立请求才累计')
  clean()
  {
    const born = loop.observeRun({ toolName: 'read_file', args: { path: FILE }, ok: false, failure: failFact(), text: SAY, workdir: SANDBOX, sessionId: 's234-d', opportunityId: 'd0' })
    const id = born.item?.id ?? ''
    for (const n of [1, 2, 3]) round(`s234-d-r${n}`, `d${n}`, `d${n}`)
    check('★★★ 三个独立请求各采用一次 + 各自独立验收 → verified', store.get(id)?.status === 'verified', String(store.get(id)?.status))
    check('★★ 候选全程没被当成「注入过」', Number(store.get(id)?.injectedCount ?? 0) === 0, String(store.get(id)?.injectedCount))
  }

  /* ⑤ Shell 恢复序列：前置 cd 剥掉、改参数不算换做法、改成脚本被认出来 */
  group('因果归因 / ⑤ Shell 恢复序列')
  {
    check('★★ 前置 cd 被剥掉（形状是验收命令本身）', recipe.shellShape('cd /d E:\\proj && npm test') === 'npm test', recipe.shellShape('cd /d E:\\proj && npm test'))
    check('★ 改参数不算换做法', recipe.shellShape('npm test -- --watch') === recipe.shellShape('npm test -- --silent'))
    check('★ 换可执行文件算换做法', recipe.shellShape('pnpm test') !== recipe.shellShape('npm test'))
    check('★★ 带 cwd 被认成「改工作目录」修法', recipe.shellKind({ command: 'npm test', cwd: 'E:\\x' }) === 'cwd')
    check('★★ 改成脚本文件被认出来', recipe.shellKind({ command: 'node fix.mjs' }) === 'script', recipe.shellKind({ command: 'node fix.mjs' }))
  }

  /* ⑥ 文件类修法细分（不能「edit 成功三次 = 三次同一修法」） */
  group('因果归因 / ⑥ 文件类修法不是只有一种')
  {
    const create = recipe.fileKind({ tool: 'write_file', targetExistsBefore: false })
    const overwrite = recipe.fileKind({ tool: 'write_file', targetExistsBefore: true })
    const retry = recipe.fileKind({ tool: 'edit_file', priorFailed: true })
    const precise = recipe.fileKind({ tool: 'edit_file', priorFailed: false })
    check('★★ 创建缺失文件 ≠ 覆盖已有文件', create !== overwrite, `${create} / ${overwrite}`)
    check('★★ 精确替换 ≠ 失败后换当前内容重试', retry !== precise, `${retry} / ${precise}`)
    check('★ 四种文件修法互不相同', new Set([create, overwrite, retry, precise]).size === 4)
  }

  /* ⑦ 中断 / 取消 / 超时 / 截断 → 不结算 */
  group('因果归因 / ⑦ 中断不结算')
  clean()
  {
    loop.sectionFor({ userText: SAY, sessionId: 's234-e', messageId: 'm234-e' })
    rmSync(ABS, { force: true })
    readFail('s234-e', 'e1')
    repair('s234-e', 'e2')
    const turn = causal.turnOf({ sessionId: 's234-e' })
    const one = [...(turn?.failures.values() ?? [])][0]
    const denied = trace.settle(turn, one, { interrupted: true })
    check('★★★ 中断 → 不结算（不能算恢复成功）', denied.settle === false && denied.outcome === 'interrupted', JSON.stringify(denied))
  }

  /* ⑧ 两个会话 / 并行工具不串账 */
  group('因果归因 / ⑧ 不串账')
  clean()
  {
    loop.sectionFor({ userText: SAY, sessionId: 's234-fa', messageId: 'fa' })
    loop.sectionFor({ userText: SAY, sessionId: 's234-fb', messageId: 'fb' })
    rmSync(ABS, { force: true })
    readFail('s234-fa', 'fa1')
    readFail('s234-fa', 'fa2')
    const a = causal.turnOf({ sessionId: 's234-fa' })
    const b = causal.turnOf({ sessionId: 's234-fb' })
    check('★★ 同一轮两条失败 → 两个不同 failureId', a.failures.size === 2, String(a.failures.size))
    check('★★★ 两个会话的账本互不可见', b.failures.size === 0, String(b.failures.size))
    const ids = [...a.failures.values()].map((one) => one.failureId)
    check('★★ failureId 不重复（并行工具不撞号）', new Set(ids).size === ids.length)
  }

  /* ⑨ 反例只认「采用过 + 已验收 + 同指纹」 */
  group('因果归因 / ⑨ 精确反例')
  clean()
  {
    const id = seedVerified()
    const okRound = round('s234-g', 'm234-g', 'g')
    check('（铺数据）真实链路走出 recovered', okRound.action === 'verified' || okRound.action === 'adopted' || okRound.action === 'promoted', String(okRound.action))
    const turn = causal.turnOf({ sessionId: 's234-g' })
    const one = [...(turn?.failures.values() ?? [])][0]
    const fp = String(one?.fingerprint ?? '')
    check('★★ 采用 + 验收过的轨迹能被同指纹找到', trace.findAdoptedTrace(turn, { fingerprint: fp }) === one, JSON.stringify({ fp, o: one?.outcome }))
    check('★★★ 不同指纹找不到（不算反例）', trace.findAdoptedTrace(turn, { fingerprint: 'fp-other' }) === null)
    check('★★ 指纹缺失时宁可找不到（不回退原因码）', trace.findAdoptedTrace(turn, { fingerprint: '' }) === null)
    void id
  }

  /* ⑩ 注入边界不变（candidate 永不注入） */
  group('因果归因 / ⑩ 注入边界不变')
  {
    check('★★★ candidate 仍不可注入', schema.injectable({ status: 'candidate' }) === false)
    check('★★ 只有 verified 在 INJECTABLE 里', schema.INJECTABLE.has('verified') && schema.INJECTABLE.size === 1)
    check('★ 自动升级白名单仍只有两类', [...schema.AUTO_PROMOTE_CATEGORIES].sort().join(',') === 'assertion_failed,tool_failure')
  }

  /* ⑪ 结构化指纹：同一条测试里不同用例不能混 */
  group('因果归因 / ⑪ 指纹粒度')
  {
    const a = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js' })
    const b = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 权限校验用例 期望 true 得到 false at bar.js' })
    check('★★★ 同一命令不同用例 → 不同指纹（不破坏性合并）', a !== b, `${a} / ${b}`)
    const c = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js:12:3' })
    check('★★ 只差行号 → 同指纹', a === c, `${a} / ${c}`)
    const d = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'TIMEOUT', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js' })
    check('★★ 不同原因码 → 不同指纹', a !== d)
  }

  /* ⑫ 验证器版本升级：旧系统验证不再注入，人工批准仍有效 */
  group('因果归因 / ⑫ 验证器版本升级')
  {
    check('★ 当前验证器版本是 2（因果口径变过，必须升）', schema.VALIDATOR.version === 2, String(schema.VALIDATOR.version))
    const oldAuto = { status: 'verified', validatorId: 'tool_outcome', validatorVersion: 1, approval: null }
    check('★★★ 旧版自动验证的经验**不再注入**', schema.injectable(oldAuto) === false)
    check('★★ 它被标成「待重新验证」', schema.needsReverify(oldAuto) === true)
    const oldManual = { status: 'verified', validatorId: 'tool_outcome', validatorVersion: 1, approval: { by: 'user', at: 1, action: 'approve', note: '', actionText: 'x', validatorVersion: 1 } }
    check('★★★ 人工批准的经验**保持有效**', schema.injectable(oldManual) === true)
    check('★★ 它不算「待重新验证」', schema.needsReverify(oldManual) === false)
    const fresh = { status: 'verified', validatorId: 'tool_outcome', validatorVersion: 2, approval: null }
    check('★★ 新版验证的经验正常生效', schema.injectable(fresh) === true && schema.needsReverify(fresh) === false)
    const view = triage.summaryOf([oldAuto, oldManual, fresh].map((one) => ({ ...one, triage: { cls: '' } })))
    check('★★★ 摘要里「生效中」只算 2 条', view.verified === 2, String(view.verified))
    check('★★ 它单列进「待重新验证」= 1', view.reverify === 1, String(view.reverify))
  }

  rmSync(nodeJoin(SANDBOX, DIR), { recursive: true, force: true })
  clean()
}
