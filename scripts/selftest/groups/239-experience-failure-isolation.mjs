/**
 * 自检 / 失败后注入的 **failureId 隔离**（第四轮验收缺口①②）
 *
 * ── 这一组治的是什么 ─────────────────────────────────────────────
 *
 * 旧实现把「失败后注入」同时写进两个地方：`turn.postFailure`（按 failureId 绑）
 * 和请求级公共的 `turn.injected`（它的语义是「**请求开始前**注入」）。
 * 查询逻辑靠 `postFailure.get(failureId|id)` 来排除后者，可那批的键是 `A|id`：
 * 查 failure B 时键不存在 → 排除失效 → **属于 A 的建议被当成 `pre_request` 给了 B**。
 *
 * 本轮把两个来源彻底分开（失败后注入只写 `postFailure`），这一组钉住它。
 *
 * ── 为什么旧用例是假绿 ────────────────────────────────────────────
 *
 * 它只调 `loop.noteForFailure()`（返回一段文本，**从不登记**），随后对可能为空的
 * 集合写 `bound.every(...)` —— 空数组的 `every()` 恒为 true，于是「一条都没登记」
 * 也判通过。这里因此坚持两条：**走真实登记入口** + **每条集合判据都同时钉数量与 ID**。
 *
 * ⚠️ 只走公开生产入口（`observeRun` / `afterRun` / `notePostFailureInjected`），
 *    不手改 `turn.injected` / `turn.postFailure` / `trace.adopted`。
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join as nodeJoin } from 'node:path'

import { check, group } from '../harness.mjs'
import { join, require, ROOT, SANDBOX } from '../env.mjs'

const DIR = 'selftest-239'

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
  const failOf = (tool, out) => failure.of({ toolName: tool, ok: false, output: out })

  /** 造一条已生效经验（真入口：观察失败 → 人工批准） */
  const mkVerified = (sid, rid, tool, args, out, how) => {
    const born = loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failOf(tool, out),
      text: out,
      workdir: SANDBOX,
      projectId: 'p239',
      sessionId: sid,
      requestId: rid,
    })
    store.review(born.item.id, { action: 'approve', actionText: how })
    return born.item.id
  }

  /** 走**真实入口**制造一次失败，返回它的 failureId（由 observeRun 记在轨迹上） */
  const failWith = (sid, rid, ob, tool, args, out) => {
    const r = loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failOf(tool, out),
      text: out,
      workdir: SANDBOX,
      projectId: 'p239',
      sessionId: sid,
      requestId: rid,
      opportunityId: ob,
    })
    return r
  }

  const ids = (list) => list.map((one) => one.id)
  const sources = (list) => list.map((one) => `${one.source}:${one.id}`)

  /* ══════════════════════════════════════════════════════════
     ① 两条失败的失败后注入互不串账
     ══════════════════════════════════════════════════════════ */
  group('失败隔离 / ① A 的建议不能被 B 认领')
  clean()
  {
    const sid = 's239-a'
    const rid = 'r239-a'
    const expA = mkVerified(sid, rid, 'read_file', { path: `${DIR}/ga.txt` }, `错误：文件不存在：${DIR}/ga.txt`, '先建 ga.txt 再读')
    const expB = mkVerified(sid, rid, 'list_dir', { dir: `${DIR}/gb` }, '错误：目录不存在', '先建 gb 目录再列')
    check('（铺数据）两条经验都已生效', store.get(expA)?.status === 'verified' && store.get(expB)?.status === 'verified')

    /* 同一请求里先后两次失败 */
    const r1 = failWith(sid, rid, 'a1', 'read_file', { path: `${DIR}/ga.txt` }, `错误：文件不存在：${DIR}/ga.txt`)
    const r2 = failWith(sid, rid, 'a2', 'list_dir', { dir: `${DIR}/gb` }, '错误：目录不存在')
    const fA = String(r1.failureId ?? '')
    const fB = String(r2.failureId ?? '')
    /* 前置：两条失败真的都在、ID 不同 */
    check('★★ 两条失败都真实存在', fA !== '' && fB !== '', `${fA} / ${fB}`)
    check('★★ 两条失败的 failureId 不同', fA !== fB)

    const turn = causal.turnOf({ requestId: rid, sessionId: sid })
    /*
     * 账本里会有 4 条轨迹：`mkVerified` 那两次观察失败各建了一条，
     * 后面的 `failWith` 又各建一条。这里只关心后两条 —— 用 ID 精确取，
     * 不靠「总条数」这种一改就飘的断言。
     */
    check('★★ 账本里确实有这两条轨迹', turn.failures.has(fA) && turn.failures.has(fB), `${turn.failures.size} 条`)

    /*
     * 走**真实登记入口**：A 只绑 A 的建议，B 只绑 B 的建议。
     * （生产里这一步由 `afterRun` 在确认提示交给模型后调，同一个函数。）
     */
    const recA = causal.notePostFailureInjected(turn, { ids: [expA], reasons: ['同工具'], failureId: fA })
    const recB = causal.notePostFailureInjected(turn, { ids: [expB], reasons: ['同工具'], failureId: fB })
    check('★★★ 登记确实发生了（不是空跑）', recA.recorded === 1 && recB.recorded === 1, JSON.stringify([recA, recB]))

    const post = causal.postFailureInjectedOf(turn)
    check('★★★ postFailure 里正好 2 条绑定', post.length === 2, JSON.stringify(post))
    check(
      '★★★ 绑定目标 ID 精确对得上',
      post.filter((one) => one.failureId === fA).map((one) => one.id).join(',') === expA &&
        post.filter((one) => one.failureId === fB).map((one) => one.id).join(',') === expB,
      JSON.stringify(post),
    )
    /* ★ 请求级公共集合**没有被污染**（这就是串账的源头） */
    check('★★★ 失败后注入不写请求级公共集合', turn.injected.size === 0, String(turn.injected.size))

    const args = { path: `${DIR}/ga.txt` }
    const gotA = causal.injectedCandidates(turn, args, { failureId: fA, at: Date.now() })
    const gotB = causal.injectedCandidates(turn, args, { failureId: fB, at: Date.now() })
    check('★★★ 查询结果非空（证明真的查到了东西）', gotA.length === 1 && gotB.length === 1, `${gotA.length} / ${gotB.length}`)
    check('★★★ A 只拿到绑自己的那条', ids(gotA).join(',') === expA, JSON.stringify(sources(gotA)))
    check('★★★ B 只拿到绑自己的那条', ids(gotB).join(',') === expB, JSON.stringify(sources(gotB)))
    check('★★★ A 的结果里不含 B 的经验', !ids(gotA).includes(expB))
    check('★★★ B 的结果里不含 A 的经验', !ids(gotB).includes(expA))

    /* 本次缺陷的**直接回归**：只给 A 登记，查 B → 必须为空，尤其不能是 pre_request */
    clean()
    const sid2 = 's239-a2'
    const rid2 = 'r239-a2'
    const onlyA = mkVerified(sid2, rid2, 'read_file', { path: `${DIR}/oa.txt` }, `错误：文件不存在：${DIR}/oa.txt`, '先建 oa.txt')
    const g1 = failWith(sid2, rid2, 'b1', 'read_file', { path: `${DIR}/oa.txt` }, `错误：文件不存在：${DIR}/oa.txt`)
    const g2 = failWith(sid2, rid2, 'b2', 'run_shell', { command: 'npm test' }, '错误：退出码 1')
    const gA = String(g1.failureId ?? '')
    const gB = String(g2.failureId ?? '')
    const turn2 = causal.turnOf({ requestId: rid2, sessionId: sid2 })
    causal.notePostFailureInjected(turn2, { ids: [onlyA], reasons: ['同工具'], failureId: gA })
    check('（前置）只给 A 登记了 1 条', causal.postFailureInjectedOf(turn2).length === 1)

    const cross = causal.injectedCandidates(turn2, { path: `${DIR}/oa.txt` }, { failureId: gB, at: Date.now() })
    check('★★★ 查 B 拿不到 A 的失败后经验（空集合）', cross.length === 0, JSON.stringify(sources(cross)))
    check(
      '★★★ 尤其不能出现 source=pre_request（旧实现就错在这里）',
      !sources(cross).some((one) => one.startsWith('pre_request')),
      JSON.stringify(sources(cross)),
    )
    const named = causal.injectedCandidates(turn2, { path: `${DIR}/oa.txt` }, {})
    check('★★★ 不传 failureId 也一条都拿不到', named.length === 0, JSON.stringify(sources(named)))
    const mine = causal.injectedCandidates(turn2, { path: `${DIR}/oa.txt` }, { failureId: gA, at: Date.now() })
    check('★★ A 自己仍然拿得到（不是把功能关掉了）', ids(mine).join(',') === onlyA, JSON.stringify(sources(mine)))
  }

  /* ══════════════════════════════════════════════════════════
     ② 同一经验绑两个 failure：按每条绑定独立判断
     ══════════════════════════════════════════════════════════ */
  group('失败隔离 / ② 同一经验绑两条失败')
  clean()
  {
    const sid = 's239-b'
    const rid = 'r239-b'
    const exp = mkVerified(sid, rid, 'read_file', { path: `${DIR}/c.txt` }, `错误：文件不存在：${DIR}/c.txt`, '先建 c.txt')
    const x = failWith(sid, rid, 'c1', 'read_file', { path: `${DIR}/c.txt` }, `错误：文件不存在：${DIR}/c.txt`)
    const y = failWith(sid, rid, 'c2', 'read_file', { path: `${DIR}/c.txt` }, `错误：文件不存在：${DIR}/c.txt`)
    const fx = String(x.failureId ?? '')
    const fy = String(y.failureId ?? '')
    const turn = causal.turnOf({ requestId: rid, sessionId: sid })

    /* 只绑 x */
    causal.notePostFailureInjected(turn, { ids: [exp], reasons: ['x'], failureId: fx })
    const qy = causal.injectedCandidates(turn, { path: `${DIR}/c.txt` }, { failureId: fy, at: Date.now() })
    check('★★★ 经验属于 x 时，y 认领不到（按绑定判断，不按经验 ID 猜）', qy.length === 0, JSON.stringify(sources(qy)))

    /* 再绑 y —— 两条绑定各自独立成立 */
    causal.notePostFailureInjected(turn, { ids: [exp], reasons: ['y'], failureId: fy })
    const qx = causal.injectedCandidates(turn, { path: `${DIR}/c.txt` }, { failureId: fx, at: Date.now() })
    const qy2 = causal.injectedCandidates(turn, { path: `${DIR}/c.txt` }, { failureId: fy, at: Date.now() })
    check('★★★ 绑上之后 x、y 各拿各的', ids(qx).join(',') === exp && ids(qy2).join(',') === exp, `${ids(qx)} / ${ids(qy2)}`)
    check('★★ 两条绑定都在账本里（数量对）', causal.postFailureInjectedOf(turn).length === 2, String(causal.postFailureInjectedOf(turn).length))
  }

  /* ══════════════════════════════════════════════════════════
     ③ 请求开始前注入的仍按作用域参与；时间顺序不能倒推
     ══════════════════════════════════════════════════════════ */
  group('失败隔离 / ③ 请求前注入与时间顺序')
  clean()
  {
    const sid = 's239-c'
    const rid = 'r239-c'
    const exp = mkVerified(sid, rid, 'read_file', { path: `${DIR}/d.txt` }, `错误：文件不存在：${DIR}/d.txt`, '先建 d.txt')
    /*
     * 请求开始前注入：走真实生产入口 `sectionFor`（`loop-prompt` 每轮就调它）。
     * 命中要求 userText 像一次真实复述，所以文本取得足够贴近。
     */
    loop.sectionFor({
      userText: `错误：文件不存在：${DIR}/d.txt`,
      projectId: 'p239',
      sessionId: sid,
      messageId: 'm239-c1',
    })
    /*
     * ★ 生产路径就是这么对齐的：`sectionFor` 以「最后一条用户消息 id」定请求标识，
     *   `afterRun` 用 `currentRequest(sessionId)` 取回同一个（见 experience-causal 文件头）。
     *   测试也照这个取 —— 自己另编一个 requestId 会落到另一本账上（我第一版就错在这）。
     */
    const liveRid = causal.currentRequest(sid)
    check('（前置）sectionFor 建立了当前请求', liveRid !== '', liveRid)
    const turn = causal.turnOf({ requestId: liveRid, sessionId: sid })
    check('★★★ 请求前注入真的进了公共集合', turn.injected.size >= 1, String(turn.injected.size))
    check('★★★ 它不是失败后注入', causal.postFailureInjectedOf(turn).length === 0)

    const f = failWith(sid, liveRid, 'd1', 'read_file', { path: `${DIR}/d.txt` }, `错误：文件不存在：${DIR}/d.txt`)
    const turn2 = causal.turnOf({ requestId: liveRid, sessionId: sid })
    const q = causal.injectedCandidates(turn2, { path: `${DIR}/d.txt` }, { failureId: String(f.failureId ?? ''), at: Date.now() })
    check('★★★ 请求前注入的能被本请求内的失败使用', ids(q).includes(exp), JSON.stringify(sources(q)))
    check('★★ 它的来源标成 pre_request', q.every((one) => one.source === 'pre_request'), JSON.stringify(sources(q)))
  }

  /* ══════════════════════════════════════════════════════════
     ④ 生产守卫：dependsOn 是**未接线能力**（宁可不算，也不猜）
     ══════════════════════════════════════════════════════════ */
  group('失败隔离 / ④ 生产路径拿不到 dependsOn → 保守拒绝')
  clean()
  {
    /*
     * 真实的「命令失败 → 改依赖配置 → 原命令通过」：
     * 生产入口是 `afterRun(run, ctx)`，`run` 记录只有
     * id/name/args/ok/output/ms/parallel/facts/error —— **没有任何依赖字段**。
     *
     * 所以这里照生产的样子调 `afterRun`：写配置文件与 `npm test` 的 target 不同，
     * 系统认不出「这个配置是那条命令的依赖」，于是**保守拒绝**（不记成修复）。
     * 这一条同时是「不许从错误文本 / 时间邻近 / 最近一次写操作猜依赖」的守卫：
     * 哪天有人偷偷加了猜测逻辑，它会红。
     */
    const sid = 's239-d'
    const rid = 'r239-d'
    const exp = mkVerified(sid, rid, 'run_shell', { command: 'npm test' }, '错误：退出码 1', '先补上 vitest 配置再跑')

    /* 失败：npm test 退出码 1（真入口 afterRun） */
    const f1 = loop.afterRun(
      { id: 'p239-d1', name: 'run_shell', args: { command: 'npm test' }, ok: false, output: '错误：退出码 1', facts: { exitCode: 1 } },
      { projectId: 'p239', sessionId: sid, workdir: SANDBOX },
    )
    check('（铺数据）失败经 afterRun 建出候选 / 复现', f1.action === 'candidate' || f1.action === 'reproduced', String(f1.action))

    /* 修复动作：写一个「看起来相关」的配置文件（target 与 npm test 不同） */
    loop.afterRun(
      {
        id: 'p239-d2',
        name: 'write_file',
        args: { path: `${DIR}/vitest.config.mjs`, content: 'export default {}' },
        ok: true,
        output: '已写入',
      },
      { projectId: 'p239', sessionId: sid, workdir: SANDBOX },
    )

    /* 验收：原命令通过 */
    const okRun = loop.afterRun(
      { id: 'p239-d3', name: 'run_shell', args: { command: 'npm test' }, ok: true, output: '[退出码 0]', facts: { exitCode: 0 } },
      { projectId: 'p239', sessionId: sid, workdir: SANDBOX },
    )
    check(
      '★★★ 生产路径认不出跨目标的依赖 → 不许计成修复（保守拒绝）',
      okRun.action !== 'verified' && okRun.action !== 'adopted',
      JSON.stringify({ action: okRun.action, reason: okRun.reason }),
    )
    check(
      '★★★ 验证次数没有偷偷涨（没把写配置文件当成修复）',
      (store.get(exp)?.verifications ?? []).length === 0,
      String((store.get(exp)?.verifications ?? []).length),
    )
  }

  clean()
  rmSync(workdir, { recursive: true, force: true })
}
