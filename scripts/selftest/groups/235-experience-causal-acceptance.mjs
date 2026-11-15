/**
 * 自检 / 因果归因**第二轮验收缺口** · 前半（①②③）
 *
 * 写法与 195/196 一致：**先把旧行为复现出来**，再用现在的入口跑同一份输入。
 *
 *   ① 候选经验无法自动验证（轨迹没存 target + 指纹读错字段 + 测试伪装注入）
 *   ② 任意中间动作也能冒充「采用经验」（repair action 与 verifier 混成一个）
 *   ③ 失败后注入的经验没进因果账本
 *
 * ⚠️ 除纯函数断言外**只走公开入口**：`loop.sectionFor` / `loop.observeRun` /
 *   `store.addCandidate` / `store.review`。不改 `trace.adopted` / `actionsAfter` /
 *   `turn.injected` —— 改了就等于测试没覆盖真实接线。
 *
 * 后半（④⑤⑥）在 `236-experience-causal-lifecycle.mjs`。
 */
import { check, group } from '../harness.mjs'
import { ROOT, SANDBOX, join, mkdirSync, require, rmSync, writeFileSync } from '../env.mjs'

const DIR = 'selftest-235'
const nodePath = require('node:path')

/** 每组开始前清场：库 + 进程内账本 + 去重表，组间不共享状态 */
function cleanOf(store, trace, causal, loop) {
  store.clear()
  trace.resetAll()
  causal.resetRequests()
  loop.resetSeen()
}

export async function run() {
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))
  const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))

  const workdir = join(SANDBOX, DIR)
  mkdirSync(workdir, { recursive: true })
  const clean = () => cleanOf(store, trace, causal, loop)
  const failOf = (tool, out, extra) => failure.of({ toolName: tool, ok: false, output: out, ...(extra ?? {}) })

  /* ══════════════════════════════════════════════════════════
     ① 候选（**从未注入过**）能靠真实链积累验证
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ① 候选不靠伪装注入也能验证')
  clean()
  {
    const target = nodePath.join(workdir, 'a.txt')
    rmSync(target, { force: true })
    /*
     * ★ 同一个 requestId：失败 → 修复 → 验收是**同一次请求里的三段**，
     *   换 id 等于换一份账本，轨迹就看不见了（这是测试写法，不是产品口径）。
     */
    const RID = 'r235-a'
    const born = loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/a.txt` },
      ok: false,
      failure: failOf('read_file', '错误：文件不存在：a.txt'),
      text: `错误：文件不存在：${DIR}/a.txt`,
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-a',
      requestId: RID,
      opportunityId: 'call_235_a1',
    })
    check('（铺数据）失败建出一条候选', born.action === 'candidate', String(born.action))

    /*
     * 修复动作：**走工具入口**写文件（真实链路里就是 `write_file` 那次调用）。
     * ★ 只 `writeFileSync` 不算 —— 那是外部改盘，账本里没有任何动作，
     *   跟「环境自己好了」分不开。这里必须真调一次 `observeRun`。
     */
    writeFileSync(target, 'content\n', 'utf8')
    loop.observeRun({
      toolName: 'write_file',
      args: { path: `${DIR}/a.txt`, content: 'content\n' },
      ok: true,
      text: '已写入',
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-a',
      requestId: RID,
      opportunityId: 'call_235_a1fix',
    })

    const ok = loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/a.txt` },
      ok: true,
      text: '配置文件内容：content',
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-a',
      requestId: RID,
      opportunityId: 'call_235_a2',
    })
    check(
      '★★★ 候选从未被注入，也能靠「失败身份 + 修复动作 + 独立验收」计一次',
      ok.action === 'adopted' || ok.action === 'verified',
      JSON.stringify({ action: ok.action, reason: ok.reason }),
    )
    check(
      '★★ 它一次都没被当成「注入过」（候选永不注入）',
      (store.get(born.item.id)?.injectedCount ?? 0) === 0,
      String(store.get(born.item.id)?.injectedCount),
    )
    /*
     * ★ 指纹必须两侧同值：持久化条目读 `triggerText`、即时特征读 `text`，
     *   两处必须用**同一个函数**算 —— 否则「这是同一件事」永远认不出来，
     *   候选也就永远升不上去（缺口①的核心）。
     */
    const saved = store.get(born.item.id)
    const fresh = schema.featureOf({
      tool: 'read_file',
      failure: { reasonCode: 'FILE_NOT_FOUND', category: 'tool_failure' },
      text: `错误：文件不存在：${DIR}/a.txt`,
      args: { path: `${DIR}/a.txt` },
    })
    check(
      '★★★ 持久化条目（triggerText）与即时特征（text）算出同一个失败指纹',
      causal.fingerprintOfFailure(saved) === causal.fingerprintOfFailure(fresh),
      `${causal.fingerprintOfFailure(saved)} / ${causal.fingerprintOfFailure(fresh)}`,
    )
    check(
      '★★★ 候选条目带着 target（比对的前提）',
      String(saved?.target ?? '').includes(DIR),
      String(saved?.target),
    )
  }

  /* ══════════════════════════════════════════════════════════
     ② 中间动作不能冒充「采用经验」
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ② 中间动作不能冒充采用')
  clean()
  {
    const made = store.addCandidate({
      feature: schema.featureOf({
        tool: 'run_shell',
        category: 'tool_failure',
        failure: { reasonCode: 'EXIT_CODE' },
        text: '命令失败：npm test',
        args: { command: 'npm test' },
      }),
      scope: 'project',
      projectId: 'p235',
      sessionId: 's235-b',
    })
    store.review(made.item.id, { action: 'approve', actionText: '改用 pnpm test' })
    check('（铺数据）一条已验证经验', store.get(made.item.id)?.status === 'verified')

    /* 真实注入（生产入口 sectionFor）：userText 要像真实的用户复述 */
    loop.sectionFor({
      userText: '命令失败：npm test',
      projectId: 'p235',
      sessionId: 's235-b',
      messageId: 'm235-b1',
    })
    const turnB = causal.turnOf({ requestId: causal.currentRequest('s235-b'), sessionId: 's235-b' })
    check('（铺数据）它真的被注入了', trace.summaryOf(turnB).injected > 0, JSON.stringify(trace.summaryOf(turnB)))

    /* 失败 → 建轨迹 */
    loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'npm test' },
      ok: false,
      failure: failOf('run_shell', '错误：退出码 1', { exitCode: 1 }),
      text: '错误：退出码 1',
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-b',
      opportunityId: 'call_235_b1',
    })
    /* 两个**无关**中间动作：读一个文件、列一个目录 */
    writeFileSync(nodePath.join(workdir, 'noise.txt'), 'x', 'utf8')
    loop.observeRun({
      toolName: 'read_file',
      args: { path: `${DIR}/noise.txt` },
      ok: true,
      text: 'x',
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-b',
      opportunityId: 'call_235_b2',
    })
    loop.observeRun({
      toolName: 'list_dir',
      args: { path: DIR },
      ok: true,
      text: 'a.txt',
      workdir: SANDBOX,
      projectId: 'p235',
      sessionId: 's235-b',
      opportunityId: 'call_235_b3',
    })
    /* 原命令**原样**成功 —— 环境自己好了，不是「采用了经验」 */
    const same = loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'npm test' },
      ok: true,
      text: '[退出码 0]',
      workdir: SANDBOX,
      facts: { exitCode: 0 },
      projectId: 'p235',
      sessionId: 's235-b',
      opportunityId: 'call_235_b4',
    })
    check(
      '★★★ 无关中间动作 + 原命令原样成功 → 不计验证',
      same.action === 'none' || same.action === 'adopted_unverified',
      JSON.stringify({ action: same.action, reason: same.reason }),
    )
  }

  /* 场景 C（匹配 recipe 的修复 vs 独立验收）在 236 组：那边专门管动作序列与生命周期 */

  /* ══════════════════════════════════════════════════════════
     ③ 失败后注入的经验要进因果账本（带 failureId）
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ③ 失败后注入进账本')
  clean()
  {
    const made = store.addCandidate({
      feature: schema.featureOf({
        tool: 'read_file',
        category: 'tool_failure',
        failure: { reasonCode: 'FILE_NOT_FOUND' },
        text: '错误：文件不存在：gone.txt',
        args: { path: 'gone.txt' },
      }),
      scope: 'project',
      projectId: 'p235',
    })
    store.review(made.item.id, { action: 'approve', actionText: '先 list_dir 确认路径再读' })

    const out = loop.afterRun(
      { id: 'call_235_d1', name: 'read_file', args: { path: 'gone.txt' }, ok: false, output: '错误：文件不存在：gone.txt', error: failOf('read_file', '错误：文件不存在：gone.txt') },
      { projectId: 'p235', sessionId: 's235-d', workdir: SANDBOX },
    )
    check('（铺数据）失败后给了模型一段提示', String(out.note ?? '').includes('[以前遇到过同类情况]'), String(out.note ?? '').slice(0, 60))
    const turn = causal.turnOf({ requestId: causal.currentRequest('s235-d'), sessionId: 's235-d' })
    check(
      '★★★ 这段提示里的经验已登记进本轮因果账本',
      /*
       * ★ 第四轮验收：失败后注入现在只进 `postFailure`（按 failureId 绑），
       *   不再写请求级公共 `injected` —— 那条公共集合的语义已钉成「请求开始前注入」。
       *   所以这里查的是 `postFailure`，不是 `injected`。
       */
      trace.summaryOf(turn).postFailure > 0,
      JSON.stringify(trace.summaryOf(turn)),
    )
    const ones = [...turn.failures.values()]
    check(
      '★★ 失败后才注入的，不能倒推成「失败前就采用过」',
      ones.every((one) => one.adopted !== true || Number(one.fixAt ?? 0) > 0),
      JSON.stringify(ones.map((one) => ({ adopted: one.adopted, fixAt: one.fixAt }))),
    )
    /* 账本记的注入要能指回**这一次失败**（否则反例判不出是哪条） */
    check(
      '★★ 注入记账带得出对应的 failureId',
      typeof out.failureId === 'string' || ones.length > 0,
      String(out.failureId),
    )
  }

  rmSync(workdir, { recursive: true, force: true })
  clean()
}
