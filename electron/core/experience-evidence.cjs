/**
 * **测试证据快照** —— 「这一轮到底发生了什么」的结构化事实，只在 `finishRequest()` 清账前采一次
 *
 * ── 为什么必须有它（实测缺陷） ────────────────────────────────────
 *
 * `loop.run()` 返回之前，`loop-run.cjs` 的 `finally` 已经把 `finishRequest()` 调了 ——
 * 原始因果账本**已经被清掉**。以前 bootstrap 在 `loop.run()` 之后才调 `turnOf()` 取证，
 * 而 `turnOf` 里 `currentRequest(sessionId)` 返回空 → `markRequest` **新建一个 requestId**
 * → `beginTurn` **新建一本空账本**。于是它读到的永远是「空账本」，
 * `injected.keys()` 为空、`failures` 为空 —— 证据链在取证那一刻就已经断了，
 * 判据却因为「空数组 every() 为真」看起来是绿的。
 *
 * 所以快照**必须在清账之前**取（`finishRequest` 内部第一件事），随返回值交给调用方。
 *
 * ── 三重门禁（正式 Harbor 一个字节都不生成） ──────────────────────
 *
 *   ① `HARBOR_UNIT_TEST === '1'`
 *   ② 数据根落在 `data/harbor-test/runs/<...>` 内（**结构化路径段判断**，不是前缀字符串）
 *   ③ 调用方显式提供了 sink（`loop-run` 的 `options.evidenceSink` 是数组）
 *
 * ── 禁区（快照里绝不能有） ────────────────────────────────────────
 *
 *   用户正文 / 模型回复 / API Key / 完整工具输出 / 文件内容 / 未脱敏命令 / 请求头。
 *   只留**结构事实**：id、工具名、归一化目标、来源枚举、时刻、计数、结局枚举。
 *
 * ⚠️ 不 require electron；只懒 require `paths.cjs`（它不依赖 electron）。
 */
const path = require('node:path')

/** 允许的测试运行根（`data/harbor-test/runs`）—— 与 `paths.cjs` 的校验同一口径 */
const TEST_ROOT = ['harbor-test', 'runs']

/**
 * 数据根是不是落在 `data/harbor-test/runs/<...>` 内。
 *
 * ★ 用**路径段**判断，不用 `startsWith`：`...\runs-evil\x` 这种前缀绕不过去。
 * ★ 还要求 `HARBOR_UNIT_TEST_DATA_DIR` 解析后与 `DIRS.data` **完全相等** ——
 *   `paths.cjs` 已经校验过那个变量在 runs 内，这里再独立复核一遍路径段。
 */
function insideRuns() {
  const raw = String(process.env.HARBOR_UNIT_TEST_DATA_DIR ?? '')
  if (!raw) return false
  let resolved
  let dataDir
  try {
    resolved = path.resolve(raw)
    dataDir = path.resolve(require('./paths.cjs').DIRS.data)
  } catch {
    /* paths 自己挂了（配置坏了）→ 当成「不在测试根内」，宁可不给证据 */
    return false
  }
  if (resolved !== dataDir) return false
  const segs = resolved
    .split(path.sep)
    .filter(Boolean)
    .map((one) => one.toLowerCase())
  const at = segs.lastIndexOf(TEST_ROOT[1])
  return at > 0 && segs[at - 1] === TEST_ROOT[0]
}

/** 三重门禁的前两条（第三条「调用方请求」由 `loop-run` 的 sink 决定） */
function gateOpen() {
  return process.env.HARBOR_UNIT_TEST === '1' && insideRuns()
}

const arr = (value) => (Array.isArray(value) ? value : [])
const str = (value) => String(value ?? '')
const num = (value) => Number(value ?? 0) || 0

/** 一条失败轨迹 → 结构化事实（不含正文、不含命令原文） */
function failureOf(one) {
  return {
    failureId: str(one.failureId),
    tool: str(one.tool),
    /* 归一化目标（允许项）：`experience-schema.featureOf` 归一化过，不含原始命令全文 */
    target: str(one.target),
    /* 失败那一次的工具调用 id —— 场景 C 靠它把「哪次调用失败」钉死 */
    toolCallId: str(one.toolCallId),
    outcome: str(one.outcome),
    endReason: str(one.endReason),
    failedAt: num(one.failedAt),
    experienceId: str(one.experienceId),
    adopted: one.adopted === true,
    fixToolCallId: str(one.fixToolCallId),
    fixRecipe: str(one.fixRecipe),
    verifyToolCallId: str(one.verifyToolCallId),
    independentlyVerified: one.independentlyVerified === true,
    actionsAfter: num(one.actionsAfter),
    /* 动作序列：工具 / 目标 / 修法指纹 / 调用 id / 是否改变了失败目标 */
    actions: arr(one.actions).map((a) => ({
      seq: num(a.seq),
      tool: str(a.tool),
      target: str(a.target),
      recipeKey: str(a.recipeKey),
      toolCallId: str(a.toolCallId),
      at: num(a.at),
      targetChanged: a.targetChanged === true,
    })),
  }
}

/**
 * 采一份快照。
 *
 * @param {object|null} turn 本轮账本（可能为 null：这一轮根本没建账本）
 * @param {{ sessionId?: string, requestId?: string, phaseKey?: string, taskId?: string,
 *           reason?: string, activeTurns?: number, pendingFailures?: number }} [meta]
 * @returns {object} 结构事实（永远返回对象，空账本也是一份合法快照）
 */
function snapshotFor(turn, meta = {}) {
  const failures = turn && turn.failures instanceof Map ? [...turn.failures.values()] : []
  return {
    /* 门禁标记：调用方据此确认「这份快照不是伪造的」 */
    gate: gateOpen(),
    sessionId: str(turn?.sessionId ?? meta.sessionId),
    requestId: str(turn?.requestId ?? meta.requestId),
    phaseKey: str(turn?.phaseKey ?? meta.phaseKey),
    taskId: str(turn?.taskId ?? meta.taskId),
    /* 清账时的结束原因（`completed` / `aborted` / `timeout` / `turn_limit` …） */
    endReason: str(meta.reason),
    counters: {
      /* 取快照这一刻的全局账本情况（清账前） */
      activeTurns: num(meta.activeTurns),
      pendingFailures: num(meta.pendingFailures),
      /* 本轮自己的规模 */
      failures: failures.length,
      injected: turn && turn.injected instanceof Map ? turn.injected.size : 0,
      postFailure: turn && turn.postFailure instanceof Map ? turn.postFailure.size : 0,
      delivery: arr(turn?.delivery).length,
      denied: turn && turn.denied instanceof Set ? turn.denied.size : 0,
    },
    /* 请求开始前注入（内部视图，id + 时刻 + 命中理由） */
    injected: turn && turn.injected instanceof Map
      ? [...turn.injected.entries()].map(([id, entry]) => ({
          experienceId: str(id),
          at: num(entry?.at),
          reasons: arr(entry?.reasons).map(str),
        }))
      : [],
    /* 绑定到具体失败上的失败后注入 */
    postFailure: turn && turn.postFailure instanceof Map
      ? [...turn.postFailure.values()].map((one) => ({
          failureId: str(one?.failureId),
          experienceId: str(one?.id),
          at: num(one?.at),
        }))
      : [],
    /*
     * ★ **实际交付记录**：提示装配那一刻「这批经验真的交给模型了」，不是事后查询的推算。
     *   `source` 只有 `pre_request` / `post_failure` 两种。
     */
    delivery: arr(turn?.delivery).map((one) => ({
      source: str(one.source),
      experienceId: str(one.experienceId),
      at: num(one.at),
      failureId: str(one.failureId),
      target: str(one.target),
      toolCallId: str(one.toolCallId),
      reasons: arr(one.reasons).map(str),
    })),
    /*
     * ★ **动作归因记录**（第三阶段收口）：每个动作归因时，`injectedCandidates()`
     *   对每条候选给出的真实来源。这是「串账」唯一能被抓到的地方 ——
     *   `delivery` 只看交付，看不到后续归因把 A 的经验算成了 B 的候选。
     */
    attribution: arr(turn?.attribution).map((one) => ({
      failureId: str(one.failureId),
      toolCallId: str(one.toolCallId),
      tool: str(one.tool),
      target: str(one.target),
      at: num(one.at),
      adopted: one.adopted === true,
      candidates: arr(one.candidates).map((c) => ({
        experienceId: str(c.experienceId),
        source: str(c.source),
        at: num(c.at),
      })),
    })),
    failures: failures.map(failureOf),
    /* 本轮已经计过次数的经验（防刷那道闸的证据） */
    counted: turn && turn.counted instanceof Set ? [...turn.counted].map(str) : [],
    deniedRecipes: turn && turn.denied instanceof Set ? [...turn.denied].map(str) : [],
  }
}

module.exports = { gateOpen, insideRuns, snapshotFor }
