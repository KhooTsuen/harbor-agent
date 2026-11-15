/**
 * 自检 238：**账本收尾与结束原因**（第三轮验收缺口③④）
 *
 * 两个曾经真实发生的缺陷：
 *   ③ 建账本时没有 `taskId`、收尾时传了真实 `taskId` —— `turnKeyOf` 把 `taskId`
 *      放进 key，于是创建与删除算出**两个不同的键**，账本永远残留。
 *   ④ `finally` 里不带结束原因，把所有 pending 一律标成 `interrupted` ——
 *      「正常完成但没修完」被冒充成「被中断」。
 *
 * ★ 全部用**生产同款参数**调用：`sectionFor` / `afterRun` / `finishRequest({ taskId })`。
 *   禁止只用正则检查源码里出现过 `finishRequest`。
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join as nodeJoin } from 'node:path'

import { check, group } from '../harness.mjs'
import { join, require, ROOT, SANDBOX } from '../env.mjs'

const DIR = 'selftest-238'

export async function run() {
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))

  const workdir = nodeJoin(SANDBOX, DIR)
  mkdirSync(workdir, { recursive: true })

  const clean = () => {
    store.clear()
    trace.resetAll()
    causal.resetRequests()
  }
  /** 一次真实失败（生产入口） */
  const oneFail = (sid, ob, tool, args, out) =>
    loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failure.of({ toolName: tool, ok: false, output: out }),
      text: out,
      workdir: SANDBOX,
      projectId: 'p238',
      sessionId: sid,
      opportunityId: ob,
    })

  /* ══════════════════════════════════════════════════════════
     ③ 收尾键必须与建账本时算出的键一致（真实 taskId）
     ══════════════════════════════════════════════════════════ */
  group('账本收尾 / ③ taskId 不参与主键（生产同款参数）')
  clean()
  {
    const sid = 's238-a'
    /* 建账本：只走 sectionFor / afterRun，两者都不传 taskId（真实生产就是这样） */
    loop.sectionFor({ userText: '随便看看', projectId: 'p238', sessionId: sid, messageId: 'm238-a' })
    oneFail(sid, 'a1', 'read_file', { path: `${DIR}/a.txt` }, `错误：文件不存在：${DIR}/a.txt`)
    check('（铺数据）收尾前有 1 个活跃账本', causal.activeTurnCount() === 1, String(causal.activeTurnCount()))

    /* 收尾：传**真实 taskId**（这正是旧实现算错键的地方） */
    const fin = causal.finishRequest({ sessionId: sid, taskId: 'task_real_238a' })
    check('★★★ 收尾真的清掉了账本（cleared）', fin.cleared === true, JSON.stringify(fin))
    check('★★★ 收尾后活跃账本为 0（不残留）', causal.activeTurnCount() === 0, String(causal.activeTurnCount()))
    check('★★ 收尾后没有 pending 失败', causal.pendingFailureCount() === 0, String(causal.pendingFailureCount()))
    check('★★ 当前请求映射也清掉了', causal.currentRequest(sid) === '', causal.currentRequest(sid))
  }

  /* 同一会话的多个 phase 必须一起清掉 */
  clean()
  {
    const sid = 's238-b'
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: sid, messageId: 'm238-b' })
    oneFail(sid, 'b1', 'read_file', { path: `${DIR}/b1.txt` }, '错误：文件不存在：b1.txt')
    /* 另一个 phase 的账本（并行工具 / 子步骤） */
    causal.turnOf({ sessionId: sid, phaseKey: 'sub-1' })
    check('（铺数据）两个 phase 各一个账本', causal.activeTurnCount() === 2, String(causal.activeTurnCount()))
    causal.finishRequest({ sessionId: sid, taskId: 'task_real_238b' })
    check('★★★ 收尾把该会话的**全部 phase** 都清掉', causal.activeTurnCount() === 0, String(causal.activeTurnCount()))
  }

  /* 别的会话不受影响 */
  clean()
  {
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: 's238-c1', messageId: 'm238-c1' })
    oneFail('s238-c1', 'c1', 'read_file', { path: `${DIR}/c1.txt` }, '错误：文件不存在：c1.txt')
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: 's238-c2', messageId: 'm238-c2' })
    oneFail('s238-c2', 'c2', 'read_file', { path: `${DIR}/c2.txt` }, '错误：文件不存在：c2.txt')
    causal.finishRequest({ sessionId: 's238-c1', taskId: 'task_real_238c' })
    check('★★★ 只清自己的会话', causal.activeTurnCount() === 1, String(causal.activeTurnCount()))
    check('★★ 另一个会话的账本还在', causal.currentRequest('s238-c2') !== '', causal.currentRequest('s238-c2'))
    causal.finishRequest({ sessionId: 's238-c2', taskId: 'task_real_238c2' })
    check('★★ 第二个会话也能清掉', causal.activeTurnCount() === 0, String(causal.activeTurnCount()))
  }

  /* 已经 recovered 的轨迹不得被收尾改写 */
  clean()
  {
    const sid = 's238-d'
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: sid, messageId: 'm238-d' })
    const born = oneFail(sid, 'd1', 'read_file', { path: `${DIR}/d.txt` }, `错误：文件不存在：${DIR}/d.txt`)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(nodeJoin(workdir, 'd.txt'), 'content\n', 'utf8')
    loop.observeRun({
      toolName: 'write_file',
      args: { path: `${DIR}/d.txt`, content: 'content\n' },
      ok: true,
      text: '已写入',
      workdir: SANDBOX,
      projectId: 'p238',
      sessionId: sid,
      opportunityId: 'd2',
    })
    const okRun = loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/d.txt` },
      ok: true,
      text: 'content',
      workdir: SANDBOX,
      projectId: 'p238',
      sessionId: sid,
      opportunityId: 'd3',
    })
    check('（铺数据）已结算为 recovered', okRun.action === 'adopted' || okRun.action === 'verified', String(okRun.action))
    const before = (store.get(born.item.id)?.verifications ?? []).length
    causal.finishRequest({ sessionId: sid, taskId: 'task_real_238d', reason: 'aborted' })
    const after = (store.get(born.item.id)?.verifications ?? []).length
    check('★★★ 收尾不改写已结算的验证（中断不能倒扣）', after === before, `${before} → ${after}`)
  }

  /* ══════════════════════════════════════════════════════════
     ④ 结束原因要分五类，不能一律 interrupted
     ══════════════════════════════════════════════════════════ */
  group('账本收尾 / ④ 结束原因分开记')

  const finishCase = (sid, reason) => {
    clean()
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: sid, messageId: `m-${sid}` })
    oneFail(sid, `${sid}-f1`, 'read_file', { path: `${DIR}/${sid}.txt` }, `错误：文件不存在：${DIR}/${sid}.txt`)
    const fin = causal.finishRequest({ sessionId: sid, taskId: `task_${sid}`, reason })
    return fin
  }

  {
    const completed = finishCase('s238-e1', 'completed')
    check(
      '★★★ 正常完成 → 未解决的标 unresolved（不冒充被中断）',
      completed.interrupted === 0 && completed.unresolved === 1,
      JSON.stringify(completed),
    )
    const aborted = finishCase('s238-e2', 'aborted')
    check('★★★ 用户停止 → 标 interrupted', aborted.interrupted === 1, JSON.stringify(aborted))
    const timeout = finishCase('s238-e3', 'timeout')
    check('★★ 超时 → 标 interrupted', timeout.interrupted === 1, JSON.stringify(timeout))
    const truncated = finishCase('s238-e4', 'truncated')
    check('★★ 截断 → 标 interrupted', truncated.interrupted === 1, JSON.stringify(truncated))
    const limit = finishCase('s238-e5', 'turn_limit')
    check('★★ 轮数耗尽 → 标 interrupted', limit.interrupted === 1, JSON.stringify(limit))
    const failed = finishCase('s238-e6', 'failed')
    check(
      '★★★ 异常失败与用户停止分开（不算 interrupted）',
      failed.interrupted === 0 && failed.failed === 1,
      JSON.stringify(failed),
    )
    const budget = finishCase('s238-e7', 'budget_exhausted')
    check('★★ 预算耗尽 → 标 interrupted', budget.interrupted === 1, JSON.stringify(budget))
  }

  /* 五类结束之后都必须清干净 */
  clean()
  {
    for (const reason of ['completed', 'aborted', 'paused', 'timeout', 'truncated', 'failed', 'turn_limit']) {
      const sid = `s238-z-${reason}`
      loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: sid, messageId: `m-z-${reason}` })
      oneFail(sid, `z-${reason}`, 'read_file', { path: `${DIR}/z.txt` }, '错误：文件不存在：z.txt')
      causal.finishRequest({ sessionId: sid, taskId: `task_z_${reason}`, reason })
    }
    check('★★★ 七种结束原因之后账本全部清空', causal.activeTurnCount() === 0, String(causal.activeTurnCount()))
    check('★★ 没有 pending 失败残留', causal.pendingFailureCount() === 0, String(causal.pendingFailureCount()))
  }

  /* 收尾摘要不含正文与参数 */
  group('账本收尾 / ⑤ 收尾摘要不带正文')
  clean()
  {
    const sid = 's238-sum'
    loop.sectionFor({ userText: '看看', projectId: 'p238', sessionId: sid, messageId: 'm238-sum' })
    oneFail(sid, 'sum1', 'read_file', { path: `${DIR}/secret-path.txt` }, `错误：文件不存在：${DIR}/secret-path.txt`)
    const fin = causal.finishRequest({ sessionId: sid, taskId: 'task_sum', reason: 'aborted' })
    const dump = JSON.stringify(fin)
    check('★★ 收尾结果里没有文件路径原文', !dump.includes('secret-path'), dump)
    check('★★ 收尾结果里有计数字段', typeof fin.interrupted === 'number' && typeof fin.turns === 'number', dump)
  }

  rmSync(workdir, { recursive: true, force: true })
  store.clear()
  trace.resetAll()
  causal.resetRequests()
}
