/**
 * 经验的**请求标识推导**（第二阶段）
 *
 * ── 它解决什么 ─────────────────────────────────────────────────
 *
 * 因果归因要「按请求隔离」，但生产路径的 `sectionFor` / `afterRun` 只传
 * `sessionId`（`loop-prompt` 与 `tool-runner` 都如此），而 `experience-trace`
 * 要求 requestId/phaseKey。这里补一层**推导**，不改任何调用方：
 *   · 提示装配时 `markRequest()` —— 以「最后一条用户消息 id」为本轮标识，
 *     同一轮多次装配拿到同一个（不分裂），用户发下一句就换（新的一次机会）。
 *   · 工具执行时 `currentRequest(sessionId)` 取回同一个 —— 两侧天然对齐。
 *
 * 这也直接实现「同一请求只算一次」：连调三次同一工具都属一轮，只有第一次能结算；
 * 「三个独立请求各采用一次」才是三次 —— 正是用户要的独立性。
 *
 * ⚠️ 进程内状态，不落盘、不 require electron。
 */

/** 会话 → 当前请求标识（按会话隔离：两个会话不串账） */
const currents = new Map()
/** 没有 messageId 时的递增序号（只用于「同一会话的多轮」区分） */
let seq = 0

/**
 * 标记「这一轮开始了」，返回本轮请求标识。
 *
 * @param {{ sessionId?: string, messageId?: string, requestId?: string }} input
 * @returns {string} 本轮标识
 */
function markRequest(input = {}) {
  const sid = String(input.sessionId ?? '')
  const explicit = String(input.requestId ?? '')
  if (explicit) {
    currents.set(sid, explicit)
    return explicit
  }
  const mid = String(input.messageId ?? '')
  if (mid) {
    const id = `msg:${mid}`
    currents.set(sid, id)
    return id
  }
  /*
   * 没有 messageId（老调用方 / 自检）：同一会话**沿用**当前请求 ——
   * 提示装配在一次请求里会被调好几次，每次都换 id 会让注入与执行对不上。
   */
  const kept = currents.get(sid)
  if (kept) return kept
  seq += 1
  const id = `sess:${sid || 'anon'}#${seq}`
  currents.set(sid, id)
  return id
}

/**
 * 取某会话当前的请求标识（没有就空串）。
 * `sessionId` 为空时用匿名槽：自检与老调用方不传会话，但它们仍是顺序单线程执行，
 * 同一个匿名槽就是「同一个执行环境」；生产路径一定带 sessionId，所以不串账。
 */
function currentRequest(sessionId = '') {
  return currents.get(String(sessionId ?? '')) || ''
}

/** 清掉某会话的当前请求（自检 / 请求结束时用） */
function endRequest(sessionId = '') {
  currents.delete(String(sessionId ?? ''))
}

/** 仅供自检 */
function resetRequests() {
  currents.clear()
  seq = 0
}

module.exports = { markRequest, currentRequest, endRequest, resetRequests }
