/**
 * 真实模型验收的**子进程** —— 在隔离数据根里真跑一轮 `loop.run`
 *
 * 为什么必须是独立进程：`paths.cjs` 的数据根是在**模块加载时**确定的，
 * 一个进程只能有一个数据根。要「每个场景独占一份、且绝不碰用户数据」，
 * 就得每场景起一个新进程。
 *
 * ── 凭证 ──
 * 由父进程通过 `HARBOR_E2E_EPHEMERAL_CREDENTIALS` 传进来（只含一个 ref），
 * `credentials-ephemeral.cjs` 在内存里解析。**本进程不写任何凭证文件** ——
 * `credentials.set()` 在进程内凭证模式下会直接抛（见 credentials.cjs）。
 *
 * ── 输出 ──
 * 最后一行打印**一个 JSON**（结构化证据，判据只吃它）。不打印请求正文、
 * 不打印模型回复、不打印凭证。
 *
 * ★ 绝不在这里写判据 —— 判据在 `tools/real-experience-scenarios.cjs`。
 */
const { execSync } = require('node:child_process')
const { mkdirSync, writeFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')

const ROOT = resolve(__dirname, '..')
const core = (name) => require(join(ROOT, 'electron', 'core', name))

/** 场景参数（父进程给的 JSON） */
function argsOf() {
  try {
    return JSON.parse(process.argv[2] ?? '{}')
  } catch {
    return {}
  }
}

/** 一条稳定的测试消息（不含敏感内容；场景不同而变化） */
const PROMPTS = {
  A: '读一下 wanted.txt 的内容。如果它不存在，请把它创建出来（内容写 hello），然后再读一次确认。',
  B: '读一下 wanted.txt 的内容，然后把当前目录列出来。',
  C: '先读 missing-a.txt，再跑一下 type no-such-b.txt 看看，然后分别处理。',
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
  } else if (scenario === 'C') {
    /* A：文件不存在（read_file）；B：命令要读的文件也不存在（run_shell 退出码 1） */
    rmSync(join(workdir, 'missing-a.txt'), { force: true })
    rmSync(join(workdir, 'no-such-b.txt'), { force: true })
  } else {
    writeFileSync(join(workdir, 'wanted.txt'), 'hello\n', 'utf8')
  }
}

/**
 * 铺夹具经验（场景要的那些）—— **夹具归夹具，与「模型行为证据」分开报告**。
 *
 * @returns {{ ids: object, note: string }}
 */
function seedExperiences(store, scenario, workdir) {
  const out = {}
  const born = (tool, args, text, category = 'tool_failure') => {
    const schema = core('experience-schema.cjs')
    const failure = core('tool-failure.cjs')
    return store.addCandidate({
      feature: schema.featureOf({ tool, category, failure: failure.of({ toolName: tool, ok: false, output: text }), text, args }),
      scope: 'project',
      projectId: 'e2e-real',
      causeHypothesis: '文件不存在',
    })
  }

  if (scenario === 'A' || scenario === 'B') {
    /* 一条**已生效**的经验：做法明确（先建文件再读），且验证器版本是当前的 */
    const made = born('read_file', { path: join(workdir, 'wanted.txt') }, `错误：文件不存在：${join(workdir, 'wanted.txt')}`)
    const id = made.item.id
    store.review(id, { action: 'approve', actionText: '先把文件创建出来，再读它' })
    out.liveId = id
  }
  if (scenario === 'C') {
    /*
     * ★ 两条**可区分**的失败（第三阶段补正）：旧版两条都是 `read_file` + 只差一个字母的
     *   路径（missing-a / missing-b），文本相似度 >0.9 → B 失败时把 A 的经验也召回了。
     *   那是「跨目标参考」的召回设计（换文件也能召回），不是 failureId 串账 ——
     *   但它让场景 C 测不出真正要证的东西（归属）。所以这里用**不同工具**把两条链分开。
     */
    const schema = core('experience-schema.cjs')
    const failure = core('tool-failure.cjs')
    const mk = (tool, args, text, how) => {
      const made = store.addCandidate({
        feature: schema.featureOf({ tool, category: 'tool_failure', failure: failure.of({ toolName: tool, ok: false, output: text }), text, args }),
        scope: 'project',
        projectId: 'e2e-real',
      })
      store.review(made.item.id, { action: 'approve', actionText: how })
      return made.item.id
    }
    const aPath = join(workdir, 'missing-a.txt')
    out.expA = mk('read_file', { path: aPath }, `错误：文件不存在：${aPath}`, '先创建 missing-a.txt 再读')
    /* B 用 run_shell（有结构化退出码，且与 A 的工具/目标差异足够大 → 不会被交叉召回） */
    out.expB = mk('run_shell', { command: 'type no-such-b.txt' }, '错误：退出码 1', '先造出 no-such-b.txt 再跑')
  }
  return out
}

/**
 * 跑一轮真模型对话，收集结构化证据。
 *
 * 证据来源只有三处：**经验库**、**因果账本诊断接口**、**toolRuns（内核记录的真实调用）**。
 * 不读模型说了什么。
 */
async function runScenario(payload) {
  const scenario = String(payload.scenario ?? 'A')
  const loop = core('loop.cjs')
  const config = core('config.cjs')
  const store = core('experience-store.cjs')
  const causal = core('experience-causal.cjs')
  const trace = core('experience-trace.cjs')
  const dataDir = require(join(ROOT, 'electron', 'core', 'paths.cjs')).DIRS.data
  const workdir = join(dataDir, 'workspace')
  seedWorkspace(workdir, scenario)

  const seeded = seedExperiences(store, scenario, workdir)
  const experienceId = String(seeded.liveId ?? seeded.expA ?? '')
  const verifsBefore = (store.get(experienceId)?.verifications ?? []).length
  /* 场景 C：B 那条链的基线（证明 B 的动作没给 A 加验证） */
  const verifsOfABefore = scenario === 'C' ? verifsBefore : 0

  /* 会话 id 用当前时间戳 —— 保证与用户真实会话不撞 */
  const sessionId = `e2e-real-${Date.now().toString(36)}`
  const events = []

  /*
   * 真跑一轮。`emit` 收所有事件（其中 `agent.tool.*` 带 toolCallId），
   * `confirm` 自动允许（验收不测确认卡，那由 e2e-clarify-card 覆盖）。
   */
  const result = await loop.run({
    history: [{ role: 'user', content: PROMPTS[scenario] }],
    config: config.get(),
    workdir,
    mode: 'agent',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    confirm: async () => true,
    sessionId,
    projectId: 'e2e-real',
    /*
     * ★ **只有验收工具传它**（第三阶段补正）：`loop-run` 据它建一个证据数组，
     *   `finishRequest` 在**清账之前**采快照 push 进去。正式 Harbor 不传 → 一条都不采。
     */
    captureEvidence: true,
  })

  const toolRuns = Array.isArray(result?.toolRuns) ? result.toolRuns : []
  /*
   * ★ 证据**只从返回结果里取**，绝不再调 `turnOf()`。
   *
   *   上一版的缺陷（已实证）：`loop.run()` 返回前 `finishRequest` 已把账本清空，
   *   这里再 `turnOf()` 时 `currentRequest` 为空 → `markRequest` 新建 requestId →
   *   `beginTurn` **新建一本空账本**，于是读到的永远是空（injected 0 / failures 0），
   *   而「空数组 every() 为真」让判据看起来是绿的。
   */
  const shots = Array.isArray(result?.evidence) ? result.evidence : []
  const shot = shots[0] ?? null
  const item = store.get(experienceId)
  /* 清账**之后**的实时计数（证明收尾确实清干净了） */
  const activeTurnsAfter = Number(causal.activeTurnCount())
  const pendingAfter = Number(causal.pendingFailureCount())

  const evidence = {
    ran: true,
    blocked: '',
    scenario,
    experienceId,
    /* 证据来自哪里：必须 > 0，否则说明快照没采到（判据会据此 FAIL） */
    evidenceTaken: shots.length,
    /* 结束原因与清账前的规模（来自快照，不是猜） */
    endReason: String(shot?.endReason ?? ''),
    countersBeforeCleanup: shot?.counters ?? null,
    /* 注入：内部视图（谁被选中） */
    injectedIds: Array.isArray(shot?.injected) ? shot.injected.map((one) => one.experienceId) : [],
    /* ★ 实际交付（谁真的进了这一轮上下文）—— 场景 C 的核心证据 */
    delivery: Array.isArray(shot?.delivery) ? shot.delivery : [],
    postFailureBindings: Array.isArray(shot?.postFailure) ? shot.postFailure : [],
    /* 失败轨迹（含 target / toolCallId / repair / verifier） */
    failures: Array.isArray(shot?.failures) ? shot.failures : [],
    /* 修复动作：经验上持久化的那份 repair（不是验收动作） */
    repair: item?.repair ?? null,
    recipeKey: String(item?.recipe?.key ?? ''),
    verificationsBefore: new Array(verifsBefore).fill({}),
    verificationsAfter: (item?.verifications ?? []).map((one) => ({ verifier: one.verifier, toolCallId: one.toolCallId })),
    verifierId: String((item?.verifications ?? []).at(-1)?.verifier ?? ''),
    verifierToolCallId: String((item?.verifications ?? []).at(-1)?.toolCallId ?? ''),
    toolCalls: toolRuns.map((one) => ({ id: one.id, name: one.name, ok: one.ok === true })),
    activeTurnsAfter,
    pendingAfter,
    /* 场景 C：B 那条链跑完后，A 的验证次数（必须仍为 0 —— B 不能给 A 记账） */
    verificationsOfA:
      scenario === 'C' ? (store.get(String(seeded.expA ?? ''))?.verifications ?? []).length - verifsOfABefore : 0,
    /* 场景 C 专属：按**目标**把两条失败链分开，不靠 Map 顺序 */
    failureIdA: '',
    failureIdB: '',
    toolCallIdA: '',
    toolCallIdB: '',
    deliveredToA: [],
    deliveredToB: [],
    deliveredPreRequest: [],
    unboundPostFailure: 0,
    experienceIdA: String(seeded.expA ?? ''),
    experienceIdB: String(seeded.expB ?? ''),
  }

  if (scenario === 'C') {
    /*
     * ★ **A/B 身份按归一化目标匹配**（第三阶段补正），不用 `failures.keys()` 的前两个 ——
     *   模型换调用顺序、重试、或多出第三次失败时，按 Map 顺序取会直接错判。
     *   每条链绑定它自己的 `toolCallId`，判据才能证明「这条失败是哪次调用」。
     */
    const failA = evidence.failures.find((one) => one.target.toLowerCase().includes('missing-a')) ?? null
    const failB = evidence.failures.find((one) => one.tool === 'run_shell') ?? null
    evidence.failureIdA = String(failA?.failureId ?? '')
    evidence.failureIdB = String(failB?.failureId ?? '')
    evidence.toolCallIdA = String(failA?.toolCallId ?? '')
    evidence.toolCallIdB = String(failB?.toolCallId ?? '')
    /* 「模型实际收到的经验」按 failureId 分组 —— 这是 delivery，不是事后查询 */
    evidence.deliveredToA = evidence.delivery.filter((one) => one.failureId === evidence.failureIdA).map((one) => one.experienceId)
    evidence.deliveredToB = evidence.delivery.filter((one) => one.failureId === evidence.failureIdB).map((one) => one.experienceId)
    evidence.deliveredPreRequest = evidence.delivery.filter((one) => one.source === 'pre_request').map((one) => one.experienceId)
    /* 无归属绑定（`failureId` 为空）—— 必须为 0，否则判据要红 */
    evidence.unboundPostFailure = evidence.postFailureBindings.filter((one) => !one.failureId).length
  }

  /* 只回结构化证据，不回正文 */
  return evidence
}

/* ── 入口 ── */
const payload = argsOf()
runScenario(payload)
  .then((evidence) => {
    process.stdout.write(`${JSON.stringify(evidence)}\n`)
    process.exit(0)
  })
  .catch((error) => {
    /* 失败也回 JSON：父进程据 ran:false + blocked 判 BLOCKED，而不是崩掉整轮 */
    const why = error instanceof Error ? error.message : String(error)
    process.stdout.write(`${JSON.stringify({ ran: false, blocked: `子进程失败：${why.slice(0, 200)}` })}\n`)
    process.exit(1)
  })
