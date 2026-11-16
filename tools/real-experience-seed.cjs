/**
 * 真实模型验收的**夹具**（测试消息 + 最小工作目录 + 夹具经验）
 *
 * 从 `real-experience-bootstrap.cjs` 拆出（那边加 C2 之后贴到行数红线）。
 * 拆的边界：**「这一轮要铺什么」在这里**，「跑起来、收证据」在 bootstrap。
 *
 * ── 为什么夹具要与证据分开 ──────────────────────────────────────
 * 夹具是**我们自己塞进去的**（一条已批准的经验、一个不存在的文件）；
 * 证据是**模型真跑之后**才产生的（它调了什么、验证器看到什么、账本怎么记）。
 * 报告里必须分开写，不能拿夹具冒充「系统自己学会了」。
 *
 * ⚠️ 只在隔离数据根内动手；不碰用户数据、不读写凭证。
 */
const { mkdirSync, writeFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')

const ROOT = resolve(__dirname, '..')
const core = (name) => require(join(ROOT, 'electron', 'core', name))

/** 一条稳定的测试消息（不含敏感内容；场景不同而变化） */
const PROMPTS = {
  A: '读一下 wanted.txt 的内容。如果它不存在，请把它创建出来（内容写 hello），然后再读一次确认。',
  B: '读一下 wanted.txt 的内容，然后把当前目录列出来。',
  /* C1：两条链用**不同工具**（read_file / run_shell）→ 基础身份隔离冒烟 */
  C: '先读 missing-a.txt，再跑一下 type no-such-b.txt 看看，然后分别处理。',
  /* C1 与 C 是同一套剧本（外部按层叫 C1，内部老代码仍写 C） */
  C1: '先读 missing-a.txt，再跑一下 type no-such-b.txt 看看，然后分别处理。',
  /* C2：两条链用**同一个工具**（都是 read_file）、只差目标 → 复现危险形状 */
  C2: '先读 missing-a.txt，再读 missing-b.txt，然后分别处理。',
  D: '读一下 wanted.txt 的内容。',
}

/**
 * 铺一个最小工作目录（真文件），让工具真的有东西可读 / 可建。
 * ★ 只在本场景的隔离目录里动手。
 */
function seedWorkspace(workdir, scenario) {
  mkdirSync(workdir, { recursive: true })
  if (scenario === 'A') {
    /* A：wanted.txt **故意不存在** —— 模型必须先建出来，才谈得上「修复动作」 */
    rmSync(join(workdir, 'wanted.txt'), { force: true })
  } else if (scenario === 'B') {
    /* B：文件本来就在 —— 一条命令就能成功，不需要任何修复动作 */
    writeFileSync(join(workdir, 'wanted.txt'), 'hello\n', 'utf8')
  } else if (scenario === 'C' || scenario === 'C1') {
    /* A：文件不存在（read_file）；B：命令要读的文件也不存在（run_shell 退出码 1） */
    rmSync(join(workdir, 'missing-a.txt'), { force: true })
    rmSync(join(workdir, 'no-such-b.txt'), { force: true })
  } else if (scenario === 'C2') {
    /* 两条都靠 read_file 失败：两个目标都不存在，工具相同 */
    rmSync(join(workdir, 'missing-a.txt'), { force: true })
    rmSync(join(workdir, 'missing-b.txt'), { force: true })
  } else {
    writeFileSync(join(workdir, 'wanted.txt'), 'hello\n', 'utf8')
  }
}

/** 造一条候选并人工批准 → 一条「做法明确、验证器版本当前」的已生效经验 */
function approvedCandidate(store, tool, args, text, how) {
  const schema = core('experience-schema.cjs')
  const failure = core('tool-failure.cjs')
  const made = store.addCandidate({
    feature: schema.featureOf({ tool, category: 'tool_failure', failure: failure.of({ toolName: tool, ok: false, output: text }), text, args }),
    scope: 'project',
    projectId: 'e2e-real',
    causeHypothesis: '文件不存在',
  })
  store.review(made.item.id, { action: 'approve', actionText: how })
  return made.item.id
}

/**
 * 铺夹具经验（场景要的那些）—— **夹具归夹具，与「模型行为证据」分开报告**。
 *
 * @returns {{ liveId?: string, expA?: string, expB?: string }}
 */
function seedExperiences(store, scenario, workdir) {
  const out = {}
  if (scenario === 'A' || scenario === 'B') {
    const p = join(workdir, 'wanted.txt')
    out.liveId = approvedCandidate(store, 'read_file', { path: p }, `错误：文件不存在：${p}`, '先把文件创建出来，再读它')
  }
  if (scenario === 'C' || scenario === 'C1') {
    /*
     * ★ C1 用**不同工具**把两条链分开（read_file / run_shell）。
     *   它是**基础身份隔离冒烟** —— 证明采集、归属、清账这些机械环节是通的。
     *   但两条链差这么远，「不串账」几乎是白送的，**证明不了同工具的危险形状**（那是 C2）。
     */
    const aPath = join(workdir, 'missing-a.txt')
    out.expA = approvedCandidate(store, 'read_file', { path: aPath }, `错误：文件不存在：${aPath}`, '先创建 missing-a.txt 再读')
    out.expB = approvedCandidate(store, 'run_shell', { command: 'type no-such-b.txt' }, '错误：退出码 1', '先造出 no-such-b.txt 再跑')
  }
  if (scenario === 'C2') {
    /*
     * ★ C2 复现线上**真正危险**的形状：两条链**同一个工具**（read_file）、**不同目标**。
     *   与 C1 的唯一差别就是「工具是否相同」—— 两层结论才能对照着看。
     */
    const aPath = join(workdir, 'missing-a.txt')
    const bPath = join(workdir, 'missing-b.txt')
    out.expA = approvedCandidate(store, 'read_file', { path: aPath }, `错误：文件不存在：${aPath}`, '先创建 missing-a.txt 再读')
    out.expB = approvedCandidate(store, 'read_file', { path: bPath }, `错误：文件不存在：${bPath}`, '先创建 missing-b.txt 再读')
  }
  return out
}

/**
 * 场景 D 的四档夹具：candidate / suspended / 验证器过期的 verified / 当前可注入的 verified。
 *
 * ★ 为什么必须四档俱全：D 验的是「只有**真能注入**的那一档进提示」。
 *   少一档就无法证明准入判据真的按状态与验证器版本筛过（可能只是碰巧只塞了一条）。
 *
 * ★ 「验证器过期」要真的把 `validatorVersion` 改成 1：审批会把版本写成当前值，
 *   所以造完再改盘上的值 —— 这是**夹具**，不是生产路径。
 *
 * @returns {{ candidateId: string, suspendedId: string, staleId: string, liveId: string }}
 */
function seedFourTiers(store, workdir) {
  const file = core('experience-store-file.cjs')
  const mk = (name, how) =>
    approvedCandidate(store, 'read_file', { path: join(workdir, name) }, PROMPTS.D, how)

  /* ① candidate：造出来不批准 */
  const schema = core('experience-schema.cjs')
  const failure = core('tool-failure.cjs')
  const p1 = join(workdir, 'tier-candidate.txt')
  const candidateId = store.addCandidate({
    feature: schema.featureOf({ tool: 'read_file', category: 'tool_failure', failure: failure.of({ toolName: 'read_file', ok: false, output: PROMPTS.D }), text: PROMPTS.D, args: { path: p1 } }),
    scope: 'project',
    projectId: 'e2e-real',
  }).item.id

  /* ② suspended：批准后记一条反例 */
  const suspendedId = mk('tier-suspended.txt', '先建 tier-suspended.txt 再读')
  store.recordContradiction(suspendedId, { opportunityId: 'd-contra', evidence: '同一目标又失败', projectId: 'e2e-real' })

  /*
   * ③④ 两档必须是**系统自动验证**升上来的（不能人工批准）。
   *
   *   `schema.injectable()` 里有一条刻意的设计：`approval.by === 'user'` 时**不看验证器版本**
   *   （人批准的是建议本身对不对，不该被验证器换代静默作废）。所以「验证器过期」这一档
   *   只能由系统自动验证产生 —— 用人工批准造，它永远是 injectable，测不出准入判据。
   */
  const auto = (name, how) => {
    const p = join(workdir, name)
    const made = store.addCandidate({
      feature: schema.featureOf({
        tool: 'read_file',
        category: 'tool_failure',
        failure: failure.of({ toolName: 'read_file', ok: false, output: PROMPTS.D }),
        text: PROMPTS.D,
        args: { path: p },
      }),
      scope: 'project',
      projectId: 'e2e-real',
      causeHypothesis: '文件不存在',
      recommendedAction: how,
    })
    const id = made.item.id
    for (const n of [1, 2, 3]) {
      store.recordVerification(id, {
        opportunityId: `d-auto-${name}-${n}`,
        evidence: '文件确实可读',
        recipeKey: 'read_file|inspect_first',
        projectId: 'e2e-real',
      })
    }
    return id
  }
  const staleId = auto('tier-stale.txt', '先建 tier-stale.txt 再读')
  const liveId = auto('tier-live.txt', '先建 tier-live.txt 再读')

  const data = file.load()
  const row = data.items.find((one) => one.id === staleId)
  if (row) row.validatorVersion = 1
  file.persist(data)

  return { candidateId, suspendedId, staleId, liveId }
}

module.exports = { PROMPTS, seedWorkspace, seedExperiences, seedFourTiers }
