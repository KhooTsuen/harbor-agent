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
 */
function injectedCandidates(turn, args = null) {
  if (!turn) return []
  const out = []
  for (const id of turn.injected.keys()) {
    const item = store.get(id)
    if (!item) continue
    out.push({ id, recipeKey: recipe.fingerprintOf({ tool: item.tool, args }) })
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
