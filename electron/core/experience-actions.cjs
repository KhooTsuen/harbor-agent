/**
 * 恢复链的**动作序列**（第二阶段第二轮验收）—— 谁才是「真正的修复动作」
 *
 * ── 它治的是什么 ───────────────────────────────────────────────
 *
 * 旧实现只有两条信息：`actionsAfter`（计数）+ 最后一次成功的 recipe。于是
 * 「随便读一个文件、列一个目录、运行无关命令，然后原调用成功」会被当成采用了
 * 经验 —— 因为**最后一次成功同时冒充了 repair action 和 verifier**。
 *
 * 现在每个动作都被记下来（工具 / 目标 / 参数形状 / recipe / toolCallId / 顺序），
 * 再按**动作类别**判它够不够格当修复动作：
 *
 *   · `inspect_first`（read_file / list_dir）—— **侦察**，不是修复。
 *     它能让模型看清现场，但它本身没有改变任何东西。
 *   · `command`（同一条 shell 命令原样再跑一次）—— 不是修复，
 *     那是「环境自己好了」。
 *   · `create_missing` / `overwrite` / `precise_replace` / `retry_with_current`
 *     / `cwd` / `script` —— 这些**改变了环境或命令形状**，才是修复动作。
 *
 * ── 为什么 repair 与 verifier 必须分开 ──
 *
 * 一次调用不能既改东西又当「独立验收」——那不是独立。所以最后一个成功的调用
 * 只能放在 `verifyToolCallId`，修复动作必须是**它之前**的另一个动作。
 *
 * ⚠️ 不 require electron、不读盘（纯函数 + 账本写入）。
 */
const recipe = require('./experience-recipe.cjs')

/** 动作类别：够格当修复动作的那些（别在别处写字面量） */
const REPAIR_KINDS = new Set([
  'create_missing', /* 建出缺失的文件 */
  'overwrite', /* 覆盖写 */
  'precise_replace', /* 精确替换 */
  'retry_with_current', /* 换成当前内容再替换 */
  'cwd', /* 改工作目录 */
  'script', /* 改成脚本文件再跑 */
])

/** 只看一眼的动作 —— 侦察，不算修复 */
const INSPECT_KINDS = new Set(['inspect_first'])

/**
 * 从一条修法指纹里取它的「动作类别」。
 *
 * 指纹形状：`<tool>|<kind>` 或 `run_shell|<shape>|<kind>`，所以类别永远在最后一段。
 *
 * @param {string} recipeKey
 * @returns {string}
 */
function kindOf(recipeKey) {
  const raw = String(recipeKey ?? '')
  if (!raw) return ''
  const parts = raw.split('|')
  return String(parts[parts.length - 1] ?? '')
}

/** 这个动作够不够格当「修复动作」 */
function isRepairKind(recipeKey) {
  return REPAIR_KINDS.has(kindOf(recipeKey))
}

/** 这个动作只是「看一眼现场」 */
function isInspectKind(recipeKey) {
  return INSPECT_KINDS.has(kindOf(recipeKey))
}

/**
 * 这个动作与这条失败**是否相关**（决定「动作该挂到哪条失败」）。
 *
 * 判据全部是结构化事实，任一成立即可：
 *   ① `sameResource`：两边都给出资源标识且相等（调用方传，缺省看 target）
 *   ② 目标相同，且工具相同 —— 就是它自己那次调用的重试
 *   ③ 目标被失败事实点名 —— 动的是失败指名要的那个资源（工具可以不同）
 *   ④ **显式声明的依赖**：调用方给出 `dependsOn`（动作改的是失败所依赖的对象，
 *      如「这个配置文件是那条命令的输入」）—— 只有**明确声明**才算，绝不猜
 *
 * ⚠️ ④ 是**未接线能力**（第四轮验收据实核实）：生产 `afterRun` 拿到的 `run` 记录
 *   里没有依赖字段（`facts` 也只有 exitCode/timedOut/aborted/systemCode），所以
 *   「命令失败 → 改依赖配置 → 原命令通过」在生产里**认不出来 → 保守拒绝**。
 *   接通它必须先有可信的结构化来源，不许从错误文本、时间邻近或模型自述反推。
 *   判据本身由自检 236 ④ 测；生产「拿不到 → 拒绝」由 239 ④ 守卫。
 *
 * ★ 刻意**不看**：同项目、时间紧邻、是不是写工具、是不是最近一次。
 *   那几条曾被用来「猜归属」，结果是无关写操作冒充了修复。
 *
 * @param {object} trace
 * @param {{ tool?: string, target?: string, resourceId?: string, dependsOn?: string[] }} action
 * @returns {boolean}
 */
function relatesTo(trace, action = {}) {
  if (!trace) return false
  const actionTarget = String(action.target ?? '')
  const failTarget = String(trace.target ?? '')
  const sameTool = String(action.tool ?? '') === String(trace.tool ?? '')
  const named = Array.isArray(trace.failureTargets) ? trace.failureTargets : []

  /* 资源标识相同（两边都有才算） */
  const actionRes = String(action.resourceId ?? '')
  const failRes = String(trace.resourceId ?? '')
  if (actionRes && failRes && actionRes === failRes) return true

  /* 同工具同目标 */
  if (sameTool && actionTarget && actionTarget === failTarget) return true

  /* 都写不出目标（ask_user 这类）：只认同工具 */
  if (sameTool && !actionTarget && !failTarget) return true

  /* 动的是失败点名的资源（工具可以不同 —— 「read 失败 → write 补上」） */
  if (actionTarget && named.includes(actionTarget)) return true

  /*
   * ④ 显式声明「我改的正是这次失败所依赖的对象」。
   *   典型：`npm test` 失败 → 写 `vitest.config.mjs`（它是那条命令的输入）。
   *   这层关系只有调用方知道，**必须明说**；不声明就不绑定（宁可不计数，不猜）。
   */
  const depends = Array.isArray(action.dependsOn) ? action.dependsOn.filter(Boolean) : []
  if (depends.length > 0 && depends.includes(failTarget)) return true

  return false
}

/**
 * 这个动作算不算在**修**这条轨迹。
 *
 * ── 第三轮验收的核心修正 ──────────────────────────────────────
 *
 * 旧实现在这里**只**看动作类别：只要 recipe 是 `create_missing` / `overwrite` /
 * `precise_replace` 就返回「是修复」。于是这组真实序列被算成了「修好了」：
 *
 *     读 wanted.txt 失败 → write_file 创建 other.txt → wanted.txt 成功
 *
 * 类别只说明「它有修改能力」，**不说明它修的是这次失败**。所以现在要求
 * 「有修改能力」+「与这次失败有**结构化关联**」，两者都成立才算修复。
 *
 * 可信关联（任一成立即可，全部是可核对的结构化事实，不猜）：
 *   ① **同一规范化目标** —— 动作的目标就是失败的目标（写它 / 改它）
 *   ② **失败事实指出的目标** —— 失败文本里点名的那个路径/资源（`file_missing`
 *      会带出来），动作动的正是它
 *   ③ **相同结构化资源标识** —— 两边都有 `resourceId` 且相等（供以后接入）
 *   ④ **Shell 命令形状变化** —— `npm test` → `pnpm test`，这是换了做法
 *   ⑤ **验证器确认目标状态变了** —— `targetChanged`，且目标一致（见①）
 *
 * 明确**不**成立的理由（这些曾被当成关联，全被否掉）：
 *   · 同一项目 / 时间上紧邻 / 是写工具 / 是最近一次动作 / 最终原调用成功
 *
 * @param {object} trace 失败轨迹
 * @param {{ recipeKey?: string, tool?: string, target?: string, targetChanged?: boolean,
 *           dependsOn?: string[] }} action
 * @returns {{ repair: boolean, why: string }}
 */
function isRepair(trace, action = {}) {
  const key = String(action.recipeKey ?? '')
  if (!key) return { repair: false, why: 'no_recipe' }

  const actionTarget = String(action.target ?? '')
  const failTarget = String(trace?.target ?? '')
  const sameTarget = Boolean(actionTarget) && actionTarget === failTarget
  const capable = isRepairKind(key)

  /* ④ shell：形状变了才算修（同一条原样重跑 = 环境自己好了） */
  if (/^run_shell\|/.test(key)) {
    const changed = key !== String(trace?.failRecipe ?? '')
    if (changed && capable) return { repair: true, why: 'command_shape_changed' }
    return { repair: false, why: changed ? 'capability_unknown' : 'same_command' }
  }

  /* ① ③ ⑤ 动作动的就是失败的那个目标，且目标确实变好了 */
  if (sameTarget && action.targetChanged === true) return { repair: true, why: 'failed_target_changed' }

  /* ② 失败事实点名的目标 —— 由 `trace.failureTargets` 给出（结构化，不解析模型话） */
  const named = Array.isArray(trace?.failureTargets) ? trace.failureTargets : []
  const hitsNamed = Boolean(actionTarget) && named.includes(actionTarget)
  if (capable && hitsNamed) return { repair: true, why: 'touches_failed_resource' }

  /*
   * ④ **显式声明的依赖**：调用方说「我改的就是这次失败所依赖的对象」
   *    （`npm test` 失败 → 写 `vitest.config.mjs`）。只有明说才算，绝不猜。
   */
  const depends = Array.isArray(action.dependsOn) ? action.dependsOn.filter(Boolean) : []
  if (capable && depends.includes(failTarget)) return { repair: true, why: 'fixes_dependency' }

  /*
   * ★ 关键的一条：**有修改能力，但动的不是这次失败的资源 → 不算修复**。
   *   这里曾经直接放行（`repair_kind:create_missing`），于是「写无关文件」
   *   冒充了修复。现在只回报「有能力但没关联」，不算。
   */
  if (capable && !sameTarget && !hitsNamed) {
    return { repair: false, why: 'capable_but_unrelated' }
  }
  if (isInspectKind(key)) return { repair: false, why: 'inspect_only' }
  return { repair: false, why: 'not_a_repair_action' }
}

/**
 * 记一个动作到轨迹上（**顺序就是发生顺序**）。
 *
 * @param {object} trace
 * @param {{ tool?: string, target?: string, argsShape?: string, recipeKey?: string,
 *           toolCallId?: string, at?: number, targetChanged?: boolean,
 *           dependsOn?: string[] }} input
 * @returns {object} 记下来的那个动作
 */
function noteAction(trace, input = {}) {
  if (!trace) return null
  trace.actions = Array.isArray(trace.actions) ? trace.actions : []
  const action = {
    seq: trace.actions.length + 1,
    tool: String(input.tool ?? ''),
    /* 目标与参数形状只留「可比对的指纹」，不留原文（可能带路径 / 命令） */
    target: String(input.target ?? ''),
    argsShape: String(input.argsShape ?? ''),
    recipeKey: String(input.recipeKey ?? ''),
    toolCallId: String(input.toolCallId ?? ''),
    at: Number(input.at ?? Date.now()),
    /* 这个动作之后，失败的那个目标是否真的变了（由验证器看到的事实给，见 isRepair） */
    targetChanged: input.targetChanged === true,
    /* ★ 显式声明的依赖（「我改的是那次失败所依赖的对象」）—— 只有明说才有 */
    dependsOn: Array.isArray(input.dependsOn) ? input.dependsOn.filter(Boolean) : [],
  }
  trace.actions.push(action)
  return action
}

/**
 * 从已记下的动作里挑出**真正的修复动作**（最后一个够格的）。
 *
 * ★ 必须排除「正在做验收的那一次」：调用方把它的 `toolCallId` 传进来，
 *   这里跳过 —— 一次调用不能既改东西又当独立验收。
 *
 * @param {object} trace
 * @param {{ excludeToolCallId?: string, experienceRecipe?: string }} [options]
 *   `experienceRecipe` 给了就只认与它一致的动作（verified 的「采用」路径）
 * @returns {{ action: object|null, why: string }}
 */
/**
 * 从已记下的动作里挑出**真正的修复动作**（最后一次够格的）。
 *
 * ★ 必须排除「正在做验收的那一次」：调用方把它的 `toolCallId` 传进来，
 *   这里跳过 —— 一次调用不能既改东西又当独立验收。
 *
 * ★ 但如果**排除之后一个都不剩**，而账本里确实有「目标真的变了」的证据
 *   （`targetChanged`），那说明修复发生在验收之前、由别处完成（用户把文件建出来了 /
 *   另一个工具写进去了 / 环境被改好了）。这时**认这个证据**，不认那次调用：
 *   返回 `source:'environment'`，`toolCallId` 留空 —— 它明确不是「这次调用改的」。
 *
 * @param {object} trace
 * @param {{ excludeToolCallId?: string, experienceRecipe?: string }} [options]
 * @returns {{ action: object|null, why: string, source: string }}
 */
function pickRepair(trace, options = {}) {
  if (!trace) return { action: null, why: 'no_trace', source: '' }
  const list = Array.isArray(trace.actions) ? trace.actions : []
  const exclude = String(options.excludeToolCallId ?? '')
  const want = String(options.experienceRecipe ?? '')
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const one = list[i]
    if (exclude && one.toolCallId && one.toolCallId === exclude) continue
    if (want && String(one.recipeKey ?? '') !== want) continue
    const verdict = isRepair(trace, one)
    if (verdict.repair) return { action: one, why: verdict.why, source: 'action' }
  }
  /*
   * 排除之后没有可用的动作 → **没有独立的修复事件**，不能计数。
   *
   * ★ 这正是用户第 4 条：「最后一次成功调用只能是 verifier，不得同时冒充 repair action」。
   *   「换了命令直接跑通」是一次调用同时做了两件事 —— 那不叫独立核实。
   *
   * ★★ 第二轮验收又推进一步：**「目标真的变了」也不够**。
   *   文件后来出现了（用户手动建的 / 环境自己好的）确实让目标变了，但那时
   *   账本里**根本没有第二个动作** —— 没有任何工具参与过这次修复。
   *   旧写法在那种情况下返回 `source:'environment'` 并让调用方计数，
   *   于是「注入过 + 什么都没做 + 原样重跑成功」被算成了「这条经验有效」。
   *   现在要求：必须存在**至少一个 toolCallId 不同的动作**才算独立修复事件。
   */
  const others = list.filter((one) => !exclude || !one.toolCallId || one.toolCallId !== exclude)
  if (others.length === 0) {
    return { action: null, why: want ? 'no_recipe_matched_action' : 'no_separate_repair_action', source: '' }
  }
  return { action: null, why: want ? 'no_recipe_matched_action' : 'no_qualifying_repair', source: '' }
}

/** 某个修法指纹对应的「目标」（从 args 里取，复用 recipe 之外不再造一份） */
function targetOfAction(tool, args) {
  return String(require('./experience-text.cjs').targetOf(tool, args) ?? '')
}

module.exports = {
  REPAIR_KINDS,
  INSPECT_KINDS,
  kindOf,
  isRepairKind,
  isInspectKind,
  relatesTo,
  isRepair,
  noteAction,
  pickRepair,
  targetOfAction,
  fingerprintOf: recipe.fingerprintOf,
}
