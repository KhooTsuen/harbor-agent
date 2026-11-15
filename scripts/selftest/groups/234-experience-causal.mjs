/**
 * 自检 / **因果归因**（第二阶段）—— 什么时候一次成功才算「这条经验被验证了」
 *
 * 北极星：只有系统能证明「经验被实际采用 + 独立验收确认解决」才 +1 验证次数。
 * 同工具同目标后来成功、环境自己恢复、自动重试、同一任务连刷三次 —— 都不算。
 *
 * 这一组钉的是**判据本身**（`experience-causal` / `experience-trace` / `experience-recipe`）；
 * 真机端到端在 `tools/e2e-experience-causal.mjs`。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join as nodeJoin } from 'node:path'

import { check, group } from '../harness.mjs'
import { join, require, ROOT, SANDBOX } from '../env.mjs'
import { armTurn, noteMiddleAction, resetCausal } from '../lib/experience-causal-kit.mjs'

const DIR = 'selftest-234'

export async function run() {
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const recipe = require(join(ROOT, 'electron/core/experience-recipe.cjs'))
  /* ⑫ 节要验「摘要里生效中只算真能注入的」—— 判据在 triage，这里只调它 */
  const triage = require(join(ROOT, 'electron/core/experience-triage.cjs'))

  const FILE = `${DIR}/target.txt`
  const failOf = () =>
    failure.of({ toolName: 'read_file', ok: false, output: `错误：文件不存在：${FILE}` })
  /** 造一条「已生效」的经验（走真入口，不手写 JSON） */
  const seedVerified = () => {
    const born = loop.observeRun({
      toolName: 'read_file',
      args: { path: FILE },
      ok: false,
      failure: failOf(),
      text: `错误：文件不存在：${FILE}`,
    })
    for (const n of [1, 2, 3]) {
      store.recordVerification(born.item.id, { opportunityId: `seed_${n}`, evidence: 'ok', recipeKey: 'read_file' })
    }
    return born.item.id
  }
  const readFail = (ctx, ob) =>
    loop.observeRun({
      toolName: 'read_file',
      args: { path: FILE },
      ok: false,
      failure: failOf(),
      text: `错误：文件不存在：${FILE}`,
      workdir: SANDBOX,
      sessionId: ctx?.sessionId ?? '',
      requestId: ctx?.requestId ?? '',
      opportunityId: ob,
    })
  const readOk = (ctx, ob) =>
    loop.observeRun({
      toolName: 'read_file',
      args: { path: FILE },
      ok: true,
      text: '内容',
      workdir: SANDBOX,
      sessionId: ctx?.sessionId ?? '',
      requestId: ctx?.requestId ?? '',
      opportunityId: ob,
    })
  const verifs = (id) => (store.get(id)?.verifications ?? []).length

  mkdirSync(nodeJoin(SANDBOX, DIR), { recursive: true })

  /* ══════════════════════════════════════════════════════════
     ① 同工具同目标后来成功，但没采用经验 → 不计数
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ① 没采用就不计数')
  store.clear()
  resetCausal(ROOT)
  {
    const id = seedVerified()
    const before = verifs(id)
    /* 本轮**没注入**这条经验，只是恰好同工具同目标成功 */
    const ctx = armTurn({ root: ROOT, requestId: 'req234_a', ids: [] })
    writeFileSync(nodeJoin(SANDBOX, FILE), 'ok\n', 'utf8')
    readFail(ctx, 'a1')
    noteMiddleAction(ctx)
    const ok = readOk(ctx, 'a2')
    check('★★ 没注入过 → 不算采用（不计数）', ok.action !== 'verified' && ok.action !== 'adopted', String(ok.action))
    check('★ 验证次数没涨', verifs(id) === before, `${before} → ${verifs(id)}`)
  }

  /* ══════════════════════════════════════════════════════════
     ② 环境自己恢复 → 不计数
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ② 环境自己恢复不算修好')
  store.clear()
  resetCausal(ROOT)
  {
    const id = seedVerified()
    const before = verifs(id)
    const ctx = armTurn({ root: ROOT, requestId: 'req234_b', ids: [id] })
    rmSync(nodeJoin(SANDBOX, FILE), { force: true })
    readFail(ctx, 'b1')
    /* 文件自己出现了 —— 中间没有任何动作 */
    writeFileSync(nodeJoin(SANDBOX, FILE), 'ok\n', 'utf8')
    const ok = readOk(ctx, 'b2')
    check('★★ 注入过但没做任何修复动作 + 原样重跑 → 不计数', ok.action !== 'verified' && ok.action !== 'adopted', String(ok.action))
    check('★ 验证次数没涨', verifs(id) === before, `${before} → ${verifs(id)}`)
  }

  /* ══════════════════════════════════════════════════════════
     ③ 同一请求连刷三次 → 只算一次
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ③ 同一请求不能刷满三次')
  store.clear()
  resetCausal(ROOT)
  {
    const id = seedVerified()
    const before = verifs(id)
    const ctx = armTurn({ root: ROOT, requestId: 'req234_c', ids: [id] })
    writeFileSync(nodeJoin(SANDBOX, FILE), 'ok\n', 'utf8')
    for (const n of [1, 2, 3]) {
      rmSync(nodeJoin(SANDBOX, FILE), { force: true })
      readFail(ctx, `c${n}f`)
      writeFileSync(nodeJoin(SANDBOX, FILE), 'ok\n', 'utf8')
      noteMiddleAction(ctx)
      readOk(ctx, `c${n}o`)
    }
    check('★★ 同一请求内连成功三次 → 最多算一次', verifs(id) - before <= 1, `${before} → ${verifs(id)}`)
  }

  /* ══════════════════════════════════════════════════════════
     ④ 三个独立请求各采用一次 → 可以计数到门槛
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ④ 独立请求才累计')
  store.clear()
  resetCausal(ROOT)
  {
    /* 用候选起步：三个独立回合都采用同一修法 → 可以升 verified */
    const born = loop.observeRun({
      toolName: 'read_file',
      args: { path: FILE },
      ok: false,
      failure: failOf(),
      text: `错误：文件不存在：${FILE}`,
    })
    for (const n of [1, 2, 3]) {
      const ctx = armTurn({ root: ROOT, requestId: `req234_d${n}`, ids: [born.item.id] })
      rmSync(nodeJoin(SANDBOX, FILE), { force: true })
      readFail(ctx, `d${n}f`)
      writeFileSync(nodeJoin(SANDBOX, FILE), 'ok\n', 'utf8')
      noteMiddleAction(ctx)
      readOk(ctx, `d${n}o`)
    }
    check('★★★ 三个独立请求各采用一次 + 各自独立验收 → verified', store.get(born.item.id)?.status === 'verified', String(store.get(born.item.id)?.status))
  }

  /* ══════════════════════════════════════════════════════════
     ⑤ Shell 恢复序列：改工作目录 / 改成脚本文件都算同一条修法链
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑤ Shell 恢复序列')
  {
    const shape = recipe.shellShape('cd /d E:\\proj && npm test')
    check('★★ 前置 cd 被剥掉（形状是验收命令本身）', shape === 'npm test', shape)
    check('★ 改参数不算换做法', recipe.shellShape('npm test -- --watch') === recipe.shellShape('npm test -- --silent'))
    check('★ 换可执行文件算换做法', recipe.shellShape('pnpm test') !== recipe.shellShape('npm test'))
    const cwdKind = recipe.shellKind({ command: 'npm test', cwd: 'E:\\x' })
    check('★★ 带 cwd 被认成「改工作目录」修法', cwdKind === 'cwd', cwdKind)
    const scriptKind = recipe.shellKind({ command: 'node fix.mjs' })
    check('★★ 改成脚本文件被认出来', scriptKind === 'script', scriptKind)
  }

  /* ══════════════════════════════════════════════════════════
     ⑥ 文件类修法细分（不能「edit 成功三次 = 三次同一修法」）
     ══════════════════════════════════════════════════════════ */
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

  /* ══════════════════════════════════════════════════════════
     ⑦ 中断 / 取消 / 超时 / 截断 → 不结算
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑦ 中断不结算')
  {
    resetCausal(ROOT)
    const ctx = armTurn({ root: ROOT, requestId: 'req234_e', ids: ['exp_x'] })
    const one = trace.noteFailure(ctx.turn, { tool: 'read_file', fingerprint: 'fp1' })
    one.adopted = true
    const denied = trace.settle(ctx.turn, one, { interrupted: true })
    check('★★★ 中断 → 不结算（不能算恢复成功）', denied.settle === false && denied.outcome === 'interrupted', JSON.stringify(denied))
  }

  /* ══════════════════════════════════════════════════════════
     ⑧ 并行工具 / 两个会话不串账
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑧ 不串账')
  {
    resetCausal(ROOT)
    const a = armTurn({ root: ROOT, sessionId: 'sess-A', requestId: 'req234_fa' })
    const b = armTurn({ root: ROOT, sessionId: 'sess-B', requestId: 'req234_fb' })
    trace.noteFailure(a.turn, { tool: 'read_file', fingerprint: 'fpA' })
    trace.noteFailure(a.turn, { tool: 'read_file', fingerprint: 'fpA' })
    check('★★ 同一轮两条失败 → 两个不同 failureId', a.turn.failures.size === 2)
    check('★★★ 两个会话的账本互不可见', b.turn.failures.size === 0, String(b.turn.failures.size))
    const ids = [...a.turn.failures.values()].map((one) => one.failureId)
    check('★★ failureId 不重复（并行工具不撞号）', new Set(ids).size === ids.length)
  }

  /* ══════════════════════════════════════════════════════════
     ⑨ 反例只认「采用过 + 同指纹」
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑨ 精确反例')
  {
    resetCausal(ROOT)
    const ctx = armTurn({ root: ROOT, requestId: 'req234_g', ids: ['exp_g'] })
    const first = trace.noteFailure(ctx.turn, { tool: 'read_file', fingerprint: 'fp-same' })
    first.adopted = true
    trace.settle(ctx.turn, first, { verified: true })
    check('★★ 采用 + 验收过的轨迹能被同指纹找到', trace.findAdoptedTrace(ctx.turn, { fingerprint: 'fp-same' }) === first)
    check('★★★ 不同指纹找不到（不算反例）', trace.findAdoptedTrace(ctx.turn, { fingerprint: 'fp-other' }) === null)
    check('★★ 指纹缺失时宁可找不到（不回退原因码）', trace.findAdoptedTrace(ctx.turn, { fingerprint: '' }) === null)
  }

  /* ══════════════════════════════════════════════════════════
     ⑩ 注入边界不变（candidate 永不注入）
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑩ 注入边界不变')
  {
    check('★★★ candidate 仍不可注入', schema.injectable({ status: 'candidate' }) === false)
    check('★★ 只有 verified 在 INJECTABLE 里', schema.INJECTABLE.has('verified') && schema.INJECTABLE.size === 1)
    check('★ 自动升级白名单仍只有两类', [...schema.AUTO_PROMOTE_CATEGORIES].sort().join(',') === 'assertion_failed,tool_failure')
  }

  /* ══════════════════════════════════════════════════════════
     ⑪ 结构化指纹：同一条测试里不同用例不能混
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑪ 指纹粒度')
  {
    const a = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js' })
    const b = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 权限校验用例 期望 true 得到 false at bar.js' })
    check('★★★ 同一命令不同用例 → 不同指纹（不破坏性合并）', a !== b, `${a} / ${b}`)
    const c = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'EXIT_CODE', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js:12:3' })
    check('★★ 只差行号 → 同指纹', a === c)
    const d = causal.fingerprintOfFailure({ tool: 'run_shell', reasonCode: 'TIMEOUT', text: '✗ 用户登录用例 期望 1 得到 2 at foo.js' })
    check('★★ 不同原因码 → 不同指纹', a !== d)
  }

  /* ══════════════════════════════════════════════════════════
     ⑫ 验证器版本升级：旧系统验证不再注入，人工批准仍有效
     ══════════════════════════════════════════════════════════ */
  group('因果归因 / ⑫ 验证器版本升级')
  {
    check('★ 当前验证器版本是 2（因果口径变过，必须升）', schema.VALIDATOR.version === 2, String(schema.VALIDATOR.version))

    /* 旧版系统自动验证的：verified 但 validatorVersion=1 → 不进提示 */
    const oldAuto = { status: 'verified', validatorId: 'tool_outcome', validatorVersion: 1, approval: null }
    check('★★★ 旧版自动验证的经验**不再注入**', schema.injectable(oldAuto) === false)
    check('★★ 它被标成「待重新验证」（不是悄悄失效）', schema.needsReverify(oldAuto) === true)

    /* 人工批准的：继续有效，不因验证器换代失效 */
    const oldManual = {
      status: 'verified',
      validatorId: 'tool_outcome',
      validatorVersion: 1,
      approval: { by: 'user', at: 1, action: 'approve', note: '', actionText: 'x', validatorVersion: 1 },
    }
    check('★★★ 人工批准的经验**保持有效**', schema.injectable(oldManual) === true)
    check('★★ 它不算「待重新验证」', schema.needsReverify(oldManual) === false)

    /* 新版系统验证的：正常生效 */
    const fresh = { status: 'verified', validatorId: 'tool_outcome', validatorVersion: 2, approval: null }
    check('★★ 新版验证的经验正常生效', schema.injectable(fresh) === true && schema.needsReverify(fresh) === false)

    /* 摘要口径：「已验证并生效」只数真能注入的 */
    const view = triage.summaryOf([
      { ...oldAuto, triage: { cls: '' } },
      { ...oldManual, triage: { cls: '' } },
      { ...fresh, triage: { cls: '' } },
    ])
    check('★★★ 摘要里「生效中」只算 2 条（旧的系统验证不算）', view.verified === 2, String(view.verified))
    check('★★ 它单列进「待重新验证」= 1', view.reverify === 1, String(view.reverify))
  }

  rmSync(nodeJoin(SANDBOX, DIR), { recursive: true, force: true })
}
