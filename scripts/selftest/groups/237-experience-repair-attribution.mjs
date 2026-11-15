/**
 * 自检 237：**修复动作归因**（第三轮验收缺口①②⑤）
 *
 * 每条都先复现旧行为（同一份输入、同一组参数），再钉住现在对了。
 * 全部走生产入口（`loop.observeRun` / `loop.sectionFor` / `causal.finishRequest`），
 * **不直接改** `trace.adopted` / `trace.actions` / `turn.injected` / 验证数组。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join as nodeJoin } from 'node:path'

import { check, group } from '../harness.mjs'
import { join, require, ROOT, SANDBOX } from '../env.mjs'

const DIR = 'selftest-237'

export async function run() {
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))

  const workdir = nodeJoin(SANDBOX, DIR)
  mkdirSync(workdir, { recursive: true })
  const abs = (name) => nodeJoin(workdir, name)

  const clean = () => {
    store.clear()
    trace.resetAll()
    causal.resetRequests()
    rmSync(workdir, { recursive: true, force: true })
    mkdirSync(workdir, { recursive: true })
  }
  const failOf = (tool, out, extra) => failure.of({ toolName: tool, ok: false, output: out, ...(extra ?? {}) })
  const verifs = (id) => (store.get(id)?.verifications ?? []).length

  /* 一次失败（真入口） */
  const doFail = (sid, rid, ob, tool, args, out, extra) =>
    loop.observeRun({
      toolName: tool,
      args,
      ok: false,
      failure: failOf(tool, out, extra),
      text: out,
      workdir: SANDBOX,
      projectId: 'p237',
      sessionId: sid,
      requestId: rid,
      opportunityId: ob,
    })
  /* 一次成功（真入口） */
  const doOk = (sid, rid, ob, tool, args, text, facts) =>
    loop.observeRun({
      toolName: tool,
      args,
      ok: true,
      text,
      workdir: SANDBOX,
      facts: facts ?? {},
      projectId: 'p237',
      sessionId: sid,
      requestId: rid,
      opportunityId: ob,
    })

  /* ══════════════════════════════════════════════════════════
     ① 无关写操作不得冒充修复
     ══════════════════════════════════════════════════════════ */
  group('修复归因 / ① 无关写操作不算修复')

  /* 反例 1：wanted.txt 失败 → 创建 other.txt → wanted.txt 成功 */
  clean()
  {
    const sid = 's237-a'
    const rid = 'r237-a'
    rmSync(abs('wanted.txt'), { force: true })
    const born = doFail(sid, rid, 'a1', 'read_file', { path: `${DIR}/wanted.txt` }, `错误：文件不存在：${DIR}/wanted.txt`)
    check('（铺数据）候选建出来', born.action === 'candidate', String(born.action))
    /* 无关写：写的是另一个文件 */
    writeFileSync(abs('other.txt'), 'x\n', 'utf8')
    doOk(sid, rid, 'a2', 'write_file', { path: `${DIR}/other.txt`, content: 'x\n' }, '已写入')
    /* 现在 wanted.txt 出现了（环境变了），再读成功 */
    writeFileSync(abs('wanted.txt'), 'content\n', 'utf8')
    const ok = doOk(sid, rid, 'a3', 'read_file', { path: `${DIR}/wanted.txt` }, 'content')
    check(
      '★★★ 写无关文件 ≠ 修复（不计数）',
      ok.action !== 'verified' && ok.action !== 'adopted' && ok.action !== 'promoted',
      JSON.stringify({ action: ok.action, reason: ok.reason }),
    )
    check('★★ 验证次数没涨', verifs(born.item.id) === 0, String(verifs(born.item.id)))
  }

  /* 反例 2：npm test 失败 → 写 README → 测试成功 */
  clean()
  {
    const sid = 's237-b'
    const rid = 'r237-b'
    const born = doFail(sid, rid, 'b1', 'run_shell', { command: 'npm test' }, '错误：退出码 1', { exitCode: 1 })
    check('（铺数据）shell 失败建候选', born.action === 'candidate', String(born.action))
    doOk(sid, rid, 'b2', 'write_file', { path: `${DIR}/README.md`, content: 'doc\n' }, '已写入')
    const ok = doOk(sid, rid, 'b3', 'run_shell', { command: 'npm test' }, '[退出码 0]', { exitCode: 0 })
    check(
      '★★★ 写 README 再跑测试成功 ≠ 修复（不计数）',
      ok.action !== 'verified' && ok.action !== 'adopted' && ok.action !== 'promoted',
      JSON.stringify({ action: ok.action, reason: ok.reason }),
    )
    check('★★ 验证次数没涨', verifs(born.item.id) === 0, String(verifs(born.item.id)))
  }

  /* 反例 3：两条 pending 失败后一个写操作 → 无法唯一归属 → 都不计数 */
  clean()
  {
    const sid = 's237-c'
    const rid = 'r237-c'
    rmSync(abs('x.txt'), { force: true })
    rmSync(abs('y.txt'), { force: true })
    doFail(sid, rid, 'c1', 'read_file', { path: `${DIR}/x.txt` }, `错误：文件不存在：${DIR}/x.txt`)
    doFail(sid, rid, 'c2', 'read_file', { path: `${DIR}/y.txt` }, `错误：文件不存在：${DIR}/y.txt`)
    /* 只写 x.txt：它只与 c1 有关，必须唯一归属 c1（不能挂到最近的 c2） */
    writeFileSync(abs('x.txt'), 'content\n', 'utf8')
    doOk(sid, rid, 'c3', 'write_file', { path: `${DIR}/x.txt`, content: 'content\n' }, '已写入')
    const turn = causal.turnOf({ requestId: rid, sessionId: sid })
    const list = [...turn.failures.values()]
    /* 动作只记在**它真修的那条**轨迹上（c3 写的是 x.txt → 只能进 x.txt 那条） */
    const onX = list.filter((one) => (one.actions ?? []).some((a) => a.toolCallId === 'c3'))
    check('★★★ 写 x.txt 只归属 x.txt 那条失败（不挂到最近的另一条）', onX.length === 1, String(onX.length))
    check('★★ 归属的正是 x.txt 那条（不是 y.txt）', String(onX[0]?.target ?? '').endsWith('x.txt'), String(onX[0]?.target ?? ''))
    check('★★ 另一个文件的那条仍待结算', list.filter((one) => one.outcome === 'pending').length >= 1)
  }

  /* 正例 4：失败事实明确指出的缺失目标 → 写入它 → 独立验收 → 计数 */
  clean()
  {
    const sid = 's237-d'
    const rid = 'r237-d'
    rmSync(abs('wanted.txt'), { force: true })
    const born = doFail(
      sid,
      rid,
      'd1',
      'read_file',
      { path: `${DIR}/wanted.txt` },
      `错误：文件不存在：${DIR}/wanted.txt`,
    )
    /* 写的就是失败指出的那个目标 */
    writeFileSync(abs('wanted.txt'), 'content\n', 'utf8')
    doOk(sid, rid, 'd2', 'write_file', { path: `${DIR}/wanted.txt`, content: 'content\n' }, '已写入')
    const ok = doOk(sid, rid, 'd3', 'read_file', { path: `${DIR}/wanted.txt` }, 'content')
    check(
      '★★★ 写入失败指出的目标 + 独立验收 → 计数',
      ok.action === 'adopted' || ok.action === 'verified' || ok.action === 'promoted',
      JSON.stringify({ action: ok.action, reason: ok.reason }),
    )
    check('★★ 验证次数 +1', verifs(born.item.id) === 1, String(verifs(born.item.id)))
  }

  /* 反例 5：目标相同但项目不同 → 不计数 */
  clean()
  {
    rmSync(abs('wanted.txt'), { force: true })
    loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/wanted.txt` },
      ok: false,
      failure: failOf('read_file', `错误：文件不存在：${DIR}/wanted.txt`),
      text: `错误：文件不存在：${DIR}/wanted.txt`,
      workdir: SANDBOX,
      projectId: 'p237',
      sessionId: 's237-e1',
      requestId: 'r237-e1',
      opportunityId: 'e1',
    })
    const born = store.list({ includeClosed: true })[0]
    writeFileSync(abs('wanted.txt'), 'content\n', 'utf8')
    /* 换一个项目做修复 + 验收 */
    loop.observeRun({
      toolName: 'write_file',
      args: { path: `${DIR}/wanted.txt`, content: 'content\n' },
      ok: true,
      text: '已写入',
      workdir: SANDBOX,
      projectId: 'p237-other',
      sessionId: 's237-e2',
      requestId: 'r237-e2',
      opportunityId: 'e2',
    })
    loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/wanted.txt` },
      ok: true,
      text: 'content',
      workdir: SANDBOX,
      projectId: 'p237-other',
      sessionId: 's237-e2',
      requestId: 'r237-e2',
      opportunityId: 'e3',
    })
    check('★★★ 换项目做修复 → 不计数', verifs(born.id) === 0, String(verifs(born.id)))
  }

  /* ══════════════════════════════════════════════════════════
     ② 持久化的是 repair（不是 verifier）
     ══════════════════════════════════════════════════════════ */
  group('修复归因 / ② repair 与 verifier 是两份事实')
  clean()
  {
    const sid = 's237-f'
    const rid = 'r237-f'
    rmSync(abs('cfg.json'), { force: true })
    const born = doFail(sid, rid, 'f1', 'read_file', { path: `${DIR}/cfg.json` }, `错误：文件不存在：${DIR}/cfg.json`)
    writeFileSync(abs('cfg.json'), '{}\n', 'utf8')
    doOk(sid, rid, 'f2', 'write_file', { path: `${DIR}/cfg.json`, content: '{}\n' }, '已写入')
    const ok = doOk(sid, rid, 'f3', 'read_file', { path: `${DIR}/cfg.json` }, '{}')
    check('（铺数据）走通了修复链', ok.action === 'adopted' || ok.action === 'verified', String(ok.action))

    const item = store.get(born.item.id)
    check('★★★ 经验里存了 repair 这一份事实', Boolean(item?.repair?.recipeKey), JSON.stringify(item?.repair ?? null))
    check(
      '★★★ repair 记的是**修**（write_file），不是验收（read_file）',
      String(item?.repair?.tool ?? '') === 'write_file' && String(item?.repair?.recipeKey ?? '').startsWith('write_file'),
      JSON.stringify(item?.repair ?? null),
    )
    check('★★ repair 带 toolCallId（哪个动作真修的）', String(item?.repair?.toolCallId ?? '') === 'f2', String(item?.repair?.toolCallId ?? ''))
    check('★★ repair 带规范化目标', String(item?.repair?.target ?? '') !== '', String(item?.repair?.target ?? ''))
    const v = (item?.verifications ?? [])[0] ?? {}
    check('★★★ 验证记录带 verifier（谁确认的）', String(v.verifier ?? '').startsWith('file_present@'), String(v.verifier ?? ''))
    check('★★ 验证记录带 toolCallId（验收那一次）', String(v.toolCallId ?? '') === 'f3', String(v.toolCallId ?? ''))
    check('★★★ repair 与 verifier 不是同一次调用', String(item?.repair?.toolCallId ?? '') !== String(v.toolCallId ?? ''))
    check(
      '★★ 推荐做法描述的是**修复动作**',
      /* 升级时 recommendedAction 取自 repair.evidence；未升级时看 repair.evidence 本身 */
      /cfg\.json/.test(String(item?.recommendedAction || item?.repair?.evidence || '')) &&
        !/read_file 成功/.test(String(item?.recommendedAction || item?.repair?.evidence || '')),
      JSON.stringify({ recommended: item?.recommendedAction, repairEvidence: item?.repair?.evidence }),
    )
  }

  /* ══════════════════════════════════════════════════════════
     ⑤ 失败后注入严格绑定 failureId
     ══════════════════════════════════════════════════════════ */
  group('修复归因 / ⑤ 失败后注入按 failureId 隔离')
  clean()
  {
    const sid = 's237-g'
    const rid = 'r237-g'
    /* 先造两条候选（两种不同失败），都人工批准成 verified */
    const mk = (tool, args, out) =>
      loop.observeRun({
        toolName: tool,
        args,
        ok: false,
        failure: failOf(tool, out),
        text: out,
        workdir: SANDBOX,
        projectId: 'p237',
        sessionId: sid,
        requestId: rid,
      })
    const a = mk('read_file', { path: `${DIR}/ga.txt` }, `错误：文件不存在：${DIR}/ga.txt`)
    const b = mk('list_dir', { dir: `${DIR}/gb` }, '错误：目录不存在')
    store.review(a.item.id, { action: 'approve', actionText: '先建 ga.txt 再读' })
    store.review(b.item.id, { action: 'approve', actionText: '先建 gb 目录再列' })
    check('（铺数据）两条都成了 verified', store.get(a.item.id)?.status === 'verified' && store.get(b.item.id)?.status === 'verified')

    /* 让 gb 的失败后提示只绑到 gb 那条失败 */
    const rid2 = 'r237-g2'
    const f1 = doFail(sid, rid2, 'g1', 'list_dir', { dir: `${DIR}/gb` }, '错误：目录不存在')
    check('（铺数据）建立一条待结算失败', f1.action === 'candidate' || f1.action === 'reproduced', String(f1.action))
    const outs = loop.noteForFailure({
      toolName: 'list_dir',
      args: { dir: `${DIR}/gb` },
      failure: failOf('list_dir', '错误：目录不存在'),
      text: '错误：目录不存在',
      projectId: 'p237',
      sessionId: sid,
    })
    check('（铺数据）失败后给了提示', typeof outs === 'string')
    const turn = causal.turnOf({ requestId: rid2, sessionId: sid })
    const one = [...turn.failures.values()][0]
    const bound = causal.injectedCandidates(turn, { failureId: String(one?.failureId ?? ''), at: Date.now() })
    check(
      '★★★ 这条失败只能认领它自己的那条经验（不串另一条）',
      bound.every((x) => x.id !== a.item.id),
      JSON.stringify(bound.map((x) => x.id)),
    )
  }

  rmSync(workdir, { recursive: true, force: true })
  store.clear()
  trace.resetAll()
  causal.resetRequests()
  void schema
}
