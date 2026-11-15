/**
 * 自检 / 失败后注入的**时间顺序**与**空归属**边界（第五轮验收）
 *
 * 这一组只钉两件事，都是「不该被认领」的那一侧：
 *
 *   ① **时间反例**：注入发生在待判断动作**之后** → 一条都不能返回。
 *      因果不能倒推：动作已经做完了，之后才给的建议没可能影响它。
 *   ② **空 `failureId`**：公开入口确实可能收到空值（账本建不起来时就是这样）。
 *      这条记录一旦写下去键是 `|exp_xxx` —— 谁也不属于，查询端因为
 *      `failureId` 为空早就 `return` 了，于是「反正查不到」把脏账掩盖掉。
 *      现在**保守拒绝**：宁可一条不记，也不留无法归属的记录。
 *
 * ⚠️ 断言全部读**数量**，不用 `every()`/`some()` 那种空集合恒真的形状
 *   （第四轮验收正是栽在空数组的 `every()` 恒返回 true 上）。
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join as nodeJoin } from 'node:path'

import { check, group } from '../harness.mjs'
import { ROOT, SANDBOX, join, require } from '../env.mjs'

const DIR = 'selftest-240'

export async function run() {
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))

  const workdir = nodeJoin(SANDBOX, DIR)
  const clean = () => {
    store.clear()
    trace.resetAll()
    causal.resetRequests()
    rmSync(workdir, { recursive: true, force: true })
    mkdirSync(workdir, { recursive: true })
  }
  const failOf = (tool, out) => failure.of({ toolName: tool, ok: false, output: out })
  const ids = (list) => list.map((one) => one.id)
  const sources = (list) => list.map((one) => `${one.source}:${one.id}`)

  /** 造一条真正生效的经验（走生产入口：失败 → 人工批准） */
  const mkVerified = (sid, rid, tool, args, out, how) => {
    const born = loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failOf(tool, out),
      text: out,
      workdir: SANDBOX,
      projectId: 'p240',
      sessionId: sid,
      requestId: rid,
      opportunityId: `mk_${tool}_${Math.random().toString(36).slice(2, 7)}`,
    })
    store.review(born.item.id, { action: 'approve', actionText: how })
    return born.item.id
  }

  /** 造一条待结算失败（真入口） */
  const failWith = (sid, rid, ob, tool, args, out) =>
    loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failOf(tool, out),
      text: out,
      workdir: SANDBOX,
      projectId: 'p240',
      sessionId: sid,
      requestId: rid,
      opportunityId: ob,
    })

  clean()

  /* ══════════════════════════════════════════════════════════
     ① 时间反例：注入晚于动作 → 倒推不算
     ══════════════════════════════════════════════════════════ */
  group('注入时间 / ① 注入晚于动作时不可认领')
  {
    const sid = 's240-a'
    const rid = 'r240-a'
    const exp = mkVerified(
      sid,
      rid,
      'read_file',
      { path: `${DIR}/t.txt` },
      `错误：文件不存在：${DIR}/t.txt`,
      '先建 t.txt 再读',
    )
    check('（铺数据）经验已生效', store.get(exp)?.status === 'verified', String(store.get(exp)?.status))

    const r = failWith(sid, rid, 'a1', 'read_file', { path: `${DIR}/t.txt` }, `错误：文件不存在：${DIR}/t.txt`)
    const f = String(r.failureId ?? '')
    check('（铺数据）失败轨迹真的建了', f !== '', f)

    const turn = causal.turnOf({ requestId: rid, sessionId: sid })
    const INJECTED_AT = 1_700_000_000_000
    const rec = causal.notePostFailureInjected(turn, { ids: [exp], reasons: ['同工具'], failureId: f, at: INJECTED_AT })
    check('（铺数据）登记确实发生', rec.recorded === 1, JSON.stringify(rec))
    check('（前置）账本里正好 1 条绑定', causal.postFailureInjectedOf(turn).length === 1)

    const args = { path: `${DIR}/t.txt` }
    /* 动作发生在注入之前 1 秒 → 这条建议当时还不存在，不可能被采用 */
    const early = causal.injectedCandidates(turn, args, { failureId: f, at: INJECTED_AT - 1000 })
    check('★★★ 动作早于注入 → 数量为 0（不许倒推）', early.length === 0, JSON.stringify(sources(early)))

    /* 正对照：动作晚于注入 → 必须拿得到，且是精确那一条 */
    const late = causal.injectedCandidates(turn, args, { failureId: f, at: INJECTED_AT + 1000 })
    check('★★★ 动作晚于注入 → 正好 1 条', late.length === 1, JSON.stringify(sources(late)))
    check('★★★ 拿到的就是那条经验（精确 ID）', ids(late).join(',') === exp, JSON.stringify(sources(late)))
    check('★★ 来源标成 post_failure', late[0]?.source === 'post_failure', String(late[0]?.source))
  }

  /* ══════════════════════════════════════════════════════════
     ② 空 failureId → 保守拒绝，不留脏账
     ══════════════════════════════════════════════════════════ */
  group('注入时间 / ② 空 failureId 保守拒绝')
  {
    const sid = 's240-b'
    const rid = 'r240-b'
    const exp = mkVerified(
      sid,
      rid,
      'read_file',
      { path: `${DIR}/u.txt` },
      `错误：文件不存在：${DIR}/u.txt`,
      '先建 u.txt 再读',
    )
    const r = failWith(sid, rid, 'b1', 'read_file', { path: `${DIR}/u.txt` }, `错误：文件不存在：${DIR}/u.txt`)
    const turn = causal.turnOf({ requestId: rid, sessionId: sid })
    check('（前置）失败存在', String(r.failureId ?? '') !== '', String(r.failureId))
    check('（前置）还没有任何失败后注入', causal.postFailureInjectedOf(turn).length === 0)

    /* 公开入口收到空 failureId —— 生产里账本建不起来时就是这个形状 */
    const rec = causal.notePostFailureInjected(turn, { ids: [exp], reasons: ['同工具'], failureId: '' })
    check('★★★ 空 failureId → 拒绝登记（recorded 为 0）', rec.recorded === 0, JSON.stringify(rec))
    check('★★ 明确给出拒绝原因', rec.rejected === 'no_failure_id', String(rec.rejected))
    check('★★★ 账本里一条都没多（不留脏账）', causal.postFailureInjectedOf(turn).length === 0)

    /* 也不许写成 `|exp_xxx` 这种无归属键 */
    const keys = turn.postFailure instanceof Map ? [...turn.postFailure.keys()] : []
    check('★★★ 没有生成无归属的键', keys.length === 0, JSON.stringify(keys))

    /* 查询侧：不传 failureId 拿不到，传了也拿不到（因为压根没记） */
    const args = { path: `${DIR}/u.txt` }
    const noId = causal.injectedCandidates(turn, args, {})
    check('★★ 不传 failureId → 0 条', noId.length === 0, JSON.stringify(sources(noId)))
    const withId = causal.injectedCandidates(turn, args, { failureId: String(r.failureId ?? ''), at: Date.now() })
    check('★★ 传 failureId 也 0 条（不是靠查询端掩盖）', withId.length === 0, JSON.stringify(sources(withId)))

    /* 对照：给了 failureId 就能正常登记 —— 证明拒绝的是「空」，不是把功能关掉了 */
    const ok = causal.notePostFailureInjected(turn, { ids: [exp], reasons: ['同工具'], failureId: String(r.failureId ?? '') })
    check('★★★ 给了 failureId 就正常登记', ok.recorded === 1, JSON.stringify(ok))
    check('★★ 此时账本里正好 1 条', causal.postFailureInjectedOf(turn).length === 1)
  }

  clean()
  rmSync(workdir, { recursive: true, force: true })
}
