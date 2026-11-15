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
 * 这个动作算不算在**修**这条轨迹。
 *
 * 三种成立方式（任一）：
 *   ① 它的类别是修复类（建文件 / 改内容 / 改目录 / 改脚本）
 *   ② 它是 shell，且**命令形状变了**（`npm test` → `pnpm test`）——
 *      同一条命令原样重跑不算（那是环境自己好了）
 *   ③ 它是**写**到失败的那个目标上（哪怕做法标签与之前相同）
 *
 * @param {object} trace 失败轨迹
 * @param {{ recipeKey?: string, tool?: string, target?: string, targetChanged?: boolean }} action
 * @returns {{ repair: boolean, why: string }}
 */
function isRepair(trace, action = {}) {
  const key = String(action.recipeKey ?? '')
  if (!key) return { repair: false, why: 'no_recipe' }
  if (isRepairKind(key)) return { repair: true, why: `repair_kind:${kindOf(key)}` }

  /* ② shell：形状变了才算修（同一条原样重跑 = 环境自己好了） */
  if (/^run_shell\|/.test(key)) {
    const changed = key !== String(trace?.failRecipe ?? '')
    return changed ? { repair: true, why: 'command_shape_changed' } : { repair: false, why: 'same_command' }
  }

  /*
   * ③ 文件类：**修法标签相同也可能是在修** ——
   *    `read_file` 失败后「把文件建出来再读」是真实修法，而两边的标签都是
   *    `inspect_first`。所以这里不能只看标签。
   *    判据改成「这个动作**动过**失败的那个目标」：写它、或它现在存在而失败时不存在。
   *    （`targetChanged` 由调用方根据验证器看到的事实给 —— 本模块不读盘）
   */
  const target = String(action.target ?? '')
  const sameTarget = Boolean(target) && target === String(trace?.target ?? '')
  if (sameTarget && action.targetChanged === true) return { repair: true, why: 'failed_target_changed' }
  if (isInspectKind(key)) return { repair: false, why: 'inspect_only' }
  return { repair: false, why: 'not_a_repair_action' }
}

/**
 * 记一个动作到轨迹上（**顺序就是发生顺序**）。
 *
 * @param {object} trace
 * @param {{ tool?: string, target?: string, argsShape?: string, recipeKey?: string,
 *           toolCallId?: string, at?: number, targetChanged?: boolean }} input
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
  isRepair,
  noteAction,
  pickRepair,
  targetOfAction,
  fingerprintOf: recipe.fingerprintOf,
}
