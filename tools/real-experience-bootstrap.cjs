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

/* ★ 测试消息与夹具铺设搬到了 real-experience-seed.cjs（那边加 C2 之后这里贴行数红线） */
const { PROMPTS, seedWorkspace, seedExperiences, seedFourTiers } = require('./real-experience-seed.cjs')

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
  /* 场景 C：C1 / C2 两层都要「B 之前 vs B 之后」的验证数（见下面按时间戳切分的算法） */
  const isLayeredC = scenario === 'C' || scenario === 'C1' || scenario === 'C2'
  /* ★ 旧口径（已废）用「场景开始前」当 B 的基线 —— A 自己那次合法 +1 会被误算成 B 加的 */
  void verifsBefore

  /* 会话 id 用当前时间戳 —— 保证与用户真实会话不撞 */
  const sessionId = `e2e-real-${Date.now().toString(36)}`
  const events = []

  /*
   * ★ **场景 D 不调模型**（第三阶段最终补正）：它验的是「哪些经验能进提示」，
   *   那发生在**提示装配**阶段 —— 模型根本不需要被调用，也就零 token。
   *
   *   旧实现在 `--scenario all` 里让 D 也走一遍 `loop.run`：既白花 token，
   *   又让报告里多一个「看起来被真模型验过」的场景。现在它只问装配函数。
   */
  if (scenario === 'D') {
    const inject = core('experience-inject.cjs')
    const tiers = seedFourTiers(store, workdir)
    const built = inject.buildSectionWithIds({ userText: PROMPTS.D, projectId: 'e2e-real', sessionId })
    return {
      ran: true,
      blocked: '',
      scenario: 'D',
      /* 确定性装配：没有任何模型调用，所以这里显式记 0 */
      modelCalls: 0,
      injectedIds: built.ids,
      ...tiers,
    }
  }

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
    /*
     * ★ **动作归因记录**（第三阶段收口）：归因时 `injectedCandidates()` 给每条候选的
     *   真实来源。C2 的判据读它 —— 因为串账发生在归因，不在交付。
     */
    attribution: Array.isArray(shot?.attribution) ? shot.attribution : [],
    /* 失败轨迹（含 target / toolCallId / repair / verifier） */
    failures: Array.isArray(shot?.failures) ? shot.failures : [],
    /* 修复动作：经验上持久化的那份 repair（不是验收动作） */
    repair: item?.repair ?? null,
    recipeKey: String(item?.recipe?.key ?? ''),
    verificationsBefore: new Array(verifsBefore).fill({}),
    verificationsAfter: (item?.verifications ?? []).map((one) => ({ verifier: one.verifier, toolCallId: one.toolCallId })),
    verifierId: String((item?.verifications ?? []).at(-1)?.verifier ?? ''),
    verifierToolCallId: String((item?.verifications ?? []).at(-1)?.toolCallId ?? ''),
    /*
     * 每个调用的**极简结论**：只留前 120 字符（`write_file` 会回「新建 <路径>（字节数）」，
     * 那是定位「ok=true 却看不到产出」的唯一线索）。内核已先过一遍脱敏。
     */
    toolCalls: toolRuns.map((one) => ({
      id: one.id,
      name: one.name,
      ok: one.ok === true,
      brief: String(one.output ?? '').replace(/\s+/g, ' ').slice(0, 120),
    })),
    activeTurnsAfter,
    pendingAfter,
    /* 场景 C（两层）：B 之前 / B 之后的 A 验证数（见下面按时间戳切分） */
    verificationsOfABeforeB: isLayeredC ? 0 : 0,
    verificationsOfAAfterB: isLayeredC ? 0 : 0,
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

  if (isLayeredC) {
    /*
     * ★ **A/B 身份按归一化目标匹配**，不用 `failures.keys()` 的前两个 ——
     *   模型换调用顺序、重试、或多出第三次失败时，按 Map 顺序取会直接错判。
     *   每条链绑定它自己的 `toolCallId`，判据才能证明「这条失败是哪次调用」。
     *
     * ★ 两层的差别只有一处：**B 用哪个工具**。
     *   · C1（基础冒烟）B 用 run_shell —— 与 A 差得远，不串账几乎是白送的
     *   · C2（危险形状）B 用 read_file、目标 missing-b —— 同工具、只差目标
     */
    const isC2 = scenario === 'C2'
    evidence.layer = isC2 ? 'C2' : 'C1'
    const failA = evidence.failures.find((one) => one.target.toLowerCase().includes('missing-a')) ?? null
    const failB = isC2
      ? (evidence.failures.find((one) => one.target.toLowerCase().includes('missing-b')) ?? null)
      : (evidence.failures.find((one) => one.tool === 'run_shell') ?? null)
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

    /*
     * ★ **验证数的时间边界**（第三阶段最终补正）：旧口径拿「场景开始前」当 B 的基线，
     *   于是 A 自己那次合法的 +1 会被误算成「B 给 A 加了验证」。
     *   正确做法是按**时间戳**切：B 的失败时刻**之前**的验证 = 基线，
     *   全部验证 = 结果。两者相等才说明 B 没给 A 记账。
     *
     *   时间戳全部来自结构化事实（`failures[].failedAt` 与 `verifications[].at`），
     *   不解析模型正文、不在中途插 hook。
     */
    const failBAt = Number(failB?.failedAt ?? 0)
    const verifsA = store.get(String(seeded.expA ?? ''))?.verifications ?? []
    evidence.verificationsOfABeforeB = failBAt > 0 ? verifsA.filter((one) => Number(one.at ?? 0) < failBAt).length : verifsA.length
    evidence.verificationsOfAAfterB = verifsA.length
    evidence.failBAt = failBAt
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
