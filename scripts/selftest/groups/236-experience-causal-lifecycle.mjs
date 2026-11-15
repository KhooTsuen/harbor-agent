/**
 * 自检 / 因果归因**第二轮验收缺口** · 后半（④⑤⑥）
 *
 *   ④ 迁移时 verified 可能被 candidate 吞掉
 *   ⑤ 请求结束 / 中断 / 清理生命周期没接生产出口
 *   ⑥ 「归档」按钮实际发的是 reject
 *
 * 前半（①②③）在 `235-experience-causal-acceptance.mjs`。
 * 三条都**先把旧行为复现出来**（旧行为不成立时那条断言就是红的），再验证修好。
 */
import { check, group } from '../harness.mjs'
import { ROOT, join, readFileSync, require } from '../env.mjs'

/** 造一条可迁移的经验（形状与生产方一致，字段取自 schema 的真实条目） */
function mkItem(over) {
  return {
    scope: 'project',
    projectId: 'p236',
    sessionId: '',
    tool: 'run_shell',
    domain: 'shell',
    category: 'tool_failure',
    reasonCode: 'EXIT_CODE',
    target: 'npm test',
    triggerText: '命令失败：npm test',
    causeHypothesis: '',
    recommendedAction: '',
    risk: 'low',
    reproductions: 1,
    verifications: [],
    contradictions: [],
    history: [],
    injectedCount: 0,
    lastInjectedAt: 0,
    updatedAt: 1,
    ...over,
  }
}

export async function run() {
  const store = require(join(ROOT, 'electron/core/experience-store.cjs'))
  const storeFile = require(join(ROOT, 'electron/core/experience-store-file.cjs'))
  const migrate = require(join(ROOT, 'electron/core/experience-migrate.cjs'))
  const archive = require(join(ROOT, 'electron/core/experience-archive.cjs'))
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const causal = require(join(ROOT, 'electron/core/experience-causal.cjs'))
  const trace = require(join(ROOT, 'electron/core/experience-trace.cjs'))

  /* ══════════════════════════════════════════════════════════
     ④ 迁移不能让 candidate 吞掉 verified
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ④ 迁移不吞 verified')
  trace.resetAll()
  causal.resetRequests()
  {
    const older = mkItem({ id: 'exp_236_old', key: 'k1', status: 'candidate', createdAt: 1000 })
    const newer = mkItem({
      id: 'exp_236_new',
      key: 'k1',
      status: 'verified',
      createdAt: 2000,
      /* ★ 人工批准但 **没有 recipe.key** —— 正是会被吞掉的那一种 */
      approval: { by: 'user', at: 2000, action: 'approve', note: '', actionText: '改用 pnpm test', validatorVersion: 1 },
      recommendedAction: '改用 pnpm test',
    })
    storeFile.persist({ version: 1, items: [older, newer] })
    const r = migrate.run({ force: true, now: Date.now() })
    check('（铺数据）迁移跑完', r.ok === true, String(r.error))

    const left = store.list({ includeClosed: true })
    const v = left.find((one) => one.id === 'exp_236_new')
    check('★★★ 人工批准的 verified 仍在库里', Boolean(v), left.map((one) => one.id).join(','))
    check('★★★ 它没有被降级', v?.status === 'verified', String(v?.status))
    check('★★ 人工批准没丢', v?.approval?.by === 'user', JSON.stringify(v?.approval))
    check('★★ 做法没丢', String(v?.recommendedAction ?? '') === '改用 pnpm test', String(v?.recommendedAction))
    check(
      '★★ verified 不能被并进 candidate（反向也不行）',
      !left.some((one) => one.status === 'candidate' && String(one.id) === 'exp_236_new'),
      JSON.stringify(left.map((one) => ({ id: one.id, status: one.status }))),
    )
  }

  /* 两条 verified 做法冲突 → 都保留 */
  {
    const a = mkItem({ id: 'exp_236_v1', key: 'k2', status: 'verified', createdAt: 1000, recommendedAction: '改用 pnpm test', recipe: { key: 'run_shell|pnpm test|command', evidence: '', adoptedAt: 1 } })
    const b = mkItem({ id: 'exp_236_v2', key: 'k2', status: 'verified', createdAt: 2000, recommendedAction: '改用 yarn test', recipe: { key: 'run_shell|yarn test|command', evidence: '', adoptedAt: 2 } })
    storeFile.persist({ version: 1, items: [a, b] })
    migrate.run({ force: true, now: Date.now() })
    const ids = store.list({ includeClosed: true }).filter((one) => one.id.startsWith('exp_236_v')).map((one) => one.id)
    check('★★★ 两条做法冲突的 verified 都保留（不静默合并）', ids.length === 2, ids.join(','))
  }

  /* ══════════════════════════════════════════════════════════
     ⑤ 结束与中断：账本必须清、中断不结算
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ⑤ 结束与中断')
  trace.resetAll()
  causal.resetRequests()
  {
    const turn = causal.turnOf({ requestId: 'r236-e', sessionId: 's236-e' })
    const one = trace.noteFailure(turn, { tool: 'read_file', fingerprint: 'fp-e' })
    const settled = trace.settle(turn, one, { interrupted: true })
    check(
      '★★★ 中断 → interrupted，不结算',
      settled.outcome === trace.OUTCOME.INTERRUPTED && settled.settle === false,
      JSON.stringify(settled),
    )
    check('★★ 中断不影响「已经结算过」的历史（只改这一条）', one.outcome === trace.OUTCOME.INTERRUPTED, String(one.outcome))
  }

  {
    /* 接线契约：生产出口必须真的调清理（不能只导出不用） */
    const src = ['electron/core/loop-run.cjs', 'electron/core/loop.cjs', 'electron/core/chat-run.cjs']
      .map((rel) => {
        try {
          return readFileSync(join(ROOT, rel), 'utf8')
        } catch {
          return ''
        }
      })
      .join('\n')
    check(
      '★★★ 生产出口调用了账本清理（endTurn / endRequest / finishRequest 至少一处）',
      /endTurn|endRequest|finishRequest/.test(src),
      'loop-run / loop / chat-run 里都没调用',
    )
    check(
      '★★ 内核提供「请求收尾」的公开入口（中断先结算再清理）',
      typeof causal.finishRequest === 'function',
      typeof causal.finishRequest,
    )
    /* 两个会话互不串账 */
    causal.markRequest({ sessionId: 's236-x', requestId: 'r236-x' })
    causal.markRequest({ sessionId: 's236-y', requestId: 'r236-y' })
    check(
      '★★ 两个会话的当前请求各自独立',
      causal.currentRequest('s236-x') === 'r236-x' && causal.currentRequest('s236-y') === 'r236-y',
      `${causal.currentRequest('s236-x')} / ${causal.currentRequest('s236-y')}`,
    )
    causal.endRequest('s236-x')
    check('★★ 收尾后该会话的当前请求被清掉', causal.currentRequest('s236-x') === '', causal.currentRequest('s236-x'))
    check('★★ 不影响别的会话', causal.currentRequest('s236-y') === 'r236-y', causal.currentRequest('s236-y'))
    causal.endRequest('s236-y')
  }

  /* ══════════════════════════════════════════════════════════
     ⑥ 「归档」必须是真归档，不是 reject
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ⑥ 归档语义')
  store.clear()
  {
    const before = archive.index({ limit: 0 }).total
    const made = store.addCandidate({
      feature: schema.featureOf({
        tool: 'edge_tabs',
        category: 'tool_failure',
        failure: { reasonCode: 'TOOL_ERROR' },
        text: '浏览器标签操作失败',
        args: {},
      }),
      scope: 'project',
      projectId: 'p236',
    })
    check('（铺数据）候选建好（无验证器 → 只是观察）', store.get(made.item.id)?.status === 'candidate')

    const r = store.review(made.item.id, { action: 'archive' })
    check('★★★ 有「归档」这个动作且成功', r.ok === true, String(r.error ?? r.reason))
    check('★★★ 归档后从活跃库移除', store.get(made.item.id) === null, String(store.get(made.item.id)?.status))
    check(
      '★★★ 归档文件里真的多了一条',
      archive.index({ limit: 0 }).total === before + 1,
      `${before} → ${archive.index({ limit: 0 }).total}`,
    )
    check(
      '★★ 它不是被标成 rejected（不冒充归档）',
      !store.list({ includeClosed: true }).some((one) => one.id === made.item.id && one.status === 'rejected'),
    )
  }

  {
    /* 界面契约：按钮显示的、发出去的、审计记的，三处必须是同一个东西 */
    const display = readFileSync(join(ROOT, 'src/lib/experienceDisplay.ts'), 'utf8')
    const row = readFileSync(join(ROOT, 'src/components/settings/tabs/ExperienceRow.tsx'), 'utf8')
    check('★★ 前端动作类型里有 archive', /'archive'/.test(display), '没有 archive')
    check('★★ 界面的「归档」按钮发的是 archive（不是 reject）', /onAct\('archive'\)/.test(row), '仍发 reject')
  }

  /* ══════════════════════════════════════════════════════════
     ② 匹配 recipe 的修复 vs 独立验收（场景 C）
     ══════════════════════════════════════════════════════════ */
  group('因果验收 / ② 修复动作与验收是两个事件')
  store.clear()
  trace.resetAll()
  causal.resetRequests()
  {
    const loop = require(join(ROOT, 'electron/core/experience-loop.cjs'))
    const failure = require(join(ROOT, 'electron/core/tool-failure.cjs'))
    const made = store.addCandidate({
      feature: schema.featureOf({
        tool: 'run_shell',
        category: 'tool_failure',
        failure: { reasonCode: 'EXIT_CODE' },
        text: '命令失败：npm test',
        args: { command: 'npm test' },
      }),
      scope: 'project',
      projectId: 'p236',
      sessionId: 's236-c',
    })
    store.review(made.item.id, { action: 'approve', actionText: '改用 pnpm test' })
    loop.sectionFor({ userText: '命令失败：npm test', projectId: 'p236', sessionId: 's236-c', messageId: 'm236-c1' })
    loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'npm test' },
      ok: false,
      failure: failure.of({ toolName: 'run_shell', ok: false, output: '错误：退出码 1', exitCode: 1 }),
      text: '错误：退出码 1',
      workdir: ROOT,
      projectId: 'p236',
      sessionId: 's236-c',
      opportunityId: 'call_236_c1',
    })
    /*
     * ① 只有一次调用（换命令直接跑通）→ **不计数**。
     *   用户第 4 条：最后一次成功只能是 verifier，不得同时冒充 repair action。
     */
    const single = loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'pnpm test' },
      ok: true,
      text: '[退出码 0]',
      workdir: ROOT,
      facts: { exitCode: 0 },
      projectId: 'p236',
      sessionId: 's236-c',
      opportunityId: 'call_236_c2',
    })
    check(
      '★★★ 一次调用同时当修复与验收 → 不计数',
      single.action !== 'verified' && single.action !== 'adopted' && single.action !== 'promoted',
      JSON.stringify({ action: single.action, reason: single.reason }),
    )

    /* ② 真实修法链：写配置（修复动作）→ 再跑同一命令（verifier），两个不同事件。
     * ★ 用**独立 session**：唯一归属要求「这次失败只可能是一条」；复用前面用例的
     *   session 会留下目标相同的另一条 pending 轨迹 → 归属有歧义 → 按规则不猜。 */
    const CHAIN = 's236-chain'
    loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'npm test -- --ci' },
      ok: false,
      failure: failure.of({ toolName: 'run_shell', ok: false, output: '错误：退出码 1', exitCode: 1 }),
      text: '错误：退出码 1',
      workdir: ROOT,
      projectId: 'p236',
      sessionId: CHAIN,
      opportunityId: 'call_236_c3',
    })
    loop.observeRun({
      toolName: 'write_file',
      args: { path: 'data/selftest-data/selftest-workspace/selftest-236/vitest.config.mjs', content: 'export default {}' },
      ok: true,
      text: '已写入',
      workdir: ROOT,
      projectId: 'p236',
      sessionId: CHAIN,
      opportunityId: 'call_236_c4',
      /* ★ 显式声明「这个配置就是那条命令失败的依赖」：写配置文件与 `npm test` 的
       * target 本来不同，只有这里明说才绑得上；不说就不算（不猜）。 */
      dependsOn: ['npm test --', 'npm test -- --ci'],
    })
    loop.observeRun({
      toolName: 'run_shell',
      args: { command: 'npm test -- --ci' },
      ok: true,
      text: '[退出码 0]',
      workdir: ROOT,
      facts: { exitCode: 0 },
      projectId: 'p236',
      sessionId: CHAIN,
      opportunityId: 'call_236_c5',
    })
    const turnC = causal.turnOf({ requestId: causal.currentRequest(CHAIN), sessionId: CHAIN })
    const own = [...turnC.failures.values()]
    const withFix = own.filter((one) => String(one.fixToolCallId ?? '') !== '')
    check('★★★ 有独立修复动作的轨迹记下了 fixToolCallId', withFix.length === 1, JSON.stringify(own.map((one) => one.fixToolCallId)))
    check(
      '★★ repair action 与 verifier 是两个不同事件',
      withFix.every((one) => String(one.fixToolCallId) !== String(one.verifyToolCallId)),
      JSON.stringify(withFix.map((one) => ({ fix: one.fixToolCallId, verify: one.verifyToolCallId }))),
    )
  }

  store.clear()
  trace.resetAll()
  causal.resetRequests()
}
