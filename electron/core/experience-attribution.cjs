/**
 * 因果归因的**派生量**（从 `experience-causal.cjs` 拆出来，那边顶到行数红线）
 *
 * 这一层只回答三个「算出来是什么」的问题，**不做任何结算**（结算是 `experience-causal`）：
 *
 *   · `fingerprintOfFailure` —— 一次失败的**结构化指纹**
 *   · `injectedCandidates`  —— 本轮注入过的经验及其「这次动作对应的修法指纹」
 *   · `turnOf`              —— 这次调用属于哪一轮账本
 *
 * 为什么单独一个文件而不是塞回 `experience-trace`：那边是**账本本体**（谁在什么时候
 * 记了什么），这里是**从账本和库里派生出来的可比对值**（指纹 / 修法 / 轮次）。
 * 两者变更理由不同：改比对口径不动账本结构，改账本结构不动比对口径。
 *
 * ⚠️ 不 require electron、不读盘细节（`store.get` 是唯一的外部读取，且只取 id 与 tool）。
 */
const store = require('./experience-store.cjs')
const trace = require('./experience-trace.cjs')
const recipe = require('./experience-recipe.cjs')
const identity = require('./experience-identity.cjs')
const request = require('./experience-request.cjs')

/**
 * 一次失败的**结构化指纹**：工具 + 原因码 + 文本指纹。
 *
 * ★ 缺口①的根因（第二轮验收）：旧实现只读 `feature.text`，而**持久化条目里叫
 *   `triggerText`**。同一件事「写进去时」和「拿出来比时」算出两个值，候选永远认不回来。
 *   现在两处都读同一对字段别名 —— **只此一处认别名**，别在调用方再写一份。
 */
function fingerprintOfFailure(feature) {
  try {
    const code = String(feature?.reasonCode ?? '')
    const rawText = String(feature?.text ?? feature?.triggerText ?? '')
    const fp = identity.fingerprintOf(rawText)
    if (!code && !fp) return ''
    return `${String(feature?.tool ?? '')}|${code}|${fp}`
  } catch {
    /* 抽不出来就不给指纹 —— 调用方据此收紧反例判据（不猜） */
    return ''
  }
}

/**
 * 本轮注入过的经验及其修法指纹（只回 id 与指纹，不回正文）。
 *
 * ★ 用**当前算法 + 本次动作**重算，不直接读 `item.recipe.key`：老数据里那个值是
 *   旧算法写下的（`read_file`），与现在的指纹（`read_file|inspect_first`）对不上，
 *   直接读会让「采用」永远匹配不上（第二阶段实测踩到）。
 *
 * ── 第三轮验收缺口⑤：按 failureId 隔离 ────────────────────────────
 *
 * 旧实现只返回「请求级公共注入集合」里的全部条目，于是两种账会串：
 *   · 为 failure A 注入的建议，被 failure B 的动作认领；
 *   · 两条经验 recipe 恰好相同，谁的都算「被采用」。
 *
 * 现在只返回两类（别的都不算）：
 *   ① **请求开始前**注入的（`turn.injected`）—— 对本请求内任何符合条件的失败都可用
 *   ② **绑定当前 `failureId`** 的失败后注入（`turn.postFailure`）
 *
 * 给了 `failureId` 却没绑到它 → 那条失败后注入的经验**不参与**这次判定。
 * 没给 `failureId`（老调用方 / 纯函数自检）→ 只按①走，失败后的注入一律不认领。
 *
 * @param {object} turn
 * @param {object|null} args 本次动作的参数（用来重算目标侧指纹）
 * @param {{ failureId?: string, at?: number }} [scope]
 * @returns {Array<{ id: string, recipeKey: string, source: string }>}
 */
function injectedCandidates(turn, args = null, scope = {}) {
  if (!turn) return []
  const failureId = String(scope.failureId ?? '')
  const now = Number(scope.at ?? Date.now())
  const out = []
  const push = (id, source, at) => {
    const item = store.get(id)
    if (!item) return
    out.push({ id, recipeKey: recipe.fingerprintOf({ tool: item.tool, args }), source, at: Number(at ?? 0) })
  }
  /*
   * ① 请求开始前注入的：对本请求内任何失败都有效。
   *    ★ 这里**不需要**再排掉失败后注入 —— 那批现在只进 `postFailure`（见
   *    `notePostFailureInjected`）。旧实现要靠 `postFailure.get(failureId|id)`
   *    排除，而查询别的 failureId 时那个键根本不存在 → 排除失效 → 串账。
   */
  for (const [id, entry] of turn.injected) {
    const at = Number(entry?.at ?? 0)
    if (!at) continue
    push(id, 'pre_request', at)
  }
  /*
   * ② 绑定**当前失败**的失败后注入 —— 只在这一条失败上算。
   *    `failureId` 为空时一条都不给：失败后的建议不能被冒充成请求前注入。
   */
  if (!failureId || !(turn.postFailure instanceof Map)) return out
  for (const one of turn.postFailure.values()) {
    if (String(one?.failureId ?? '') !== failureId) continue
    /* 注入必须早于动作（倒推不算） */
    if (Number(one?.at ?? 0) > now) continue
    const id = String(one?.id ?? '')
    if (!id) continue
    if (out.some((x) => x.id === id && x.source === 'post_failure')) continue
    push(id, 'post_failure', one?.at)
  }
  return out
}

/** 解析「这一次调用属于哪一轮」（显式给优先，其次按会话推导，最后自动分配） */
function turnOf(input = {}) {
  const sessionId = String(input.sessionId ?? '')
  const requestId =
    String(input.requestId ?? '') || request.currentRequest(sessionId) || request.markRequest({ sessionId })
  return trace.beginTurn({
    requestId,
    phaseKey: String(input.phaseKey ?? ''),
    sessionId,
    taskId: String(input.taskId ?? ''),
  })
}

module.exports = { fingerprintOfFailure, injectedCandidates, turnOf }
