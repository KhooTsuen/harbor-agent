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
  C: '先读 missing-a.txt，再读 missing-b.txt，然后分别处理。',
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
    rmSync(join(workdir, 'missing-a.txt'), { force: true })
    rmSync(join(workdir, 'missing-b.txt'), { force: true })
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
    const schema = core('experience-schema.cjs')
    const failure = core('tool-failure.cjs')
    const mk = (name) => {
      const text = `错误：文件不存在：${join(workdir, name)}`
      const made = store.addCandidate({
        feature: schema.featureOf({ tool: 'read_file', category: 'tool_failure', failure: failure.of({ toolName: 'read_file', ok: false, output: text }), text, args: { path: join(workdir, name) } }),
        scope: 'project',
        projectId: 'e2e-real',
      })
      store.review(made.item.id, { action: 'approve', actionText: `先创建 ${name} 再读` })
      return made.item.id
    }
    out.expA = mk('missing-a.txt')
    out.expB = mk('missing-b.txt')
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
  })

  const toolRuns = Array.isArray(result?.toolRuns) ? result.toolRuns : []
  const turn = causal.turnOf({ sessionId, requestId: causal.currentRequest(sessionId) })
  const item = store.get(experienceId)

  /* 收尾：真实出口那一个（`loop-run` 的 finally 已经调过，这里再兜一次是幂等的） */
  causal.finishRequest({ sessionId })
  const activeTurnsAfter = Number(causal.activeTurnCount())
  const pendingAfter = Number(causal.pendingFailureCount())

  const evidence = {
    ran: true,
    blocked: '',
    scenario,
    experienceId,
    /* 注入：账本里记的是本轮提示注入了哪几条 */
    injectedIds: turn ? [...turn.injected.keys()] : [],
    /* 修复动作：经验上持久化的那份 repair（不是验收动作） */
    repair: item?.repair ?? null,
    recipeKey: String(item?.recipe?.key ?? ''),
    verificationsBefore: [],
    verificationsAfter: (item?.verifications ?? []).map((one) => ({ verifier: one.verifier, toolCallId: one.toolCallId })),
    verifierId: String((item?.verifications ?? []).at(-1)?.verifier ?? ''),
    verifierToolCallId: String((item?.verifications ?? []).at(-1)?.toolCallId ?? ''),
    toolCalls: toolRuns.map((one) => ({ id: one.id, name: one.name, ok: one.ok === true })),
    adopted: null,
    activeTurnsAfter,
    pendingAfter,
    /* 场景 C 专属：两条失败的绑定与查询 */
    failureIdA: '',
    failureIdB: '',
    experienceIdA: String(seeded.expA ?? ''),
    experienceIdB: String(seeded.expB ?? ''),
    postFailureBindings: [],
    queryA: [],
    queryB: [],
    verifsOfABeforeB: 0,
    verifsOfAAfterB: 0,
  }
  evidence.verificationsBefore = new Array(verifsBefore).fill({})

  if (scenario === 'C' && turn) {
    /*
     * 从账本里取两条真实失败的 failureId，并结构化验证「谁只能认领谁」。
     * ★ 这里**只调公开诊断接口**，不读内部 Map 结构、不猜。
     */
    const ids = [...turn.failures.keys()]
    evidence.failureIdA = String(ids[0] ?? '')
    evidence.failureIdB = String(ids[1] ?? '')
    evidence.postFailureBindings = causal.postFailureInjectedOf(turn).map((one) => ({ failureId: one.failureId, id: one.id }))
    const at = Date.now()
    evidence.queryA = causal.injectedCandidates(turn, { path: join(workdir, 'missing-a.txt') }, { failureId: evidence.failureIdA, at })
    evidence.queryB = causal.injectedCandidates(turn, { path: join(workdir, 'missing-b.txt') }, { failureId: evidence.failureIdB, at })
    evidence.verifsOfABeforeB = verifsBefore
    evidence.verifsOfAAfterB = (store.get(evidence.experienceIdA)?.verifications ?? []).length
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
