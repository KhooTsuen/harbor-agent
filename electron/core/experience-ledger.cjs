/**
 * 执行期账本的**本体**：一个进程内的 Map，按「请求身份」隔离。
 *
 * 从 `experience-trace.cjs` 拆出来（那边顶到行数红线）。拆的边界：
 *   · **这里** = 账本存在哪、键怎么算、什么时候清、只读诊断（`activeTurnCount` 等）
 *   · `experience-trace.cjs` = 往账本里记什么（注入 / 失败 / 动作 / 结算）
 *
 * ── 账本身份的唯一规则（第三轮验收缺口③）─────────────────────
 *
 * 主键 = `requestId | phaseKey | sessionId`，**`taskId` 不进主键**。
 *
 * 为什么：生产里建账本时（`sectionFor` / `afterRun` 只带 sessionId）拿不到 taskId，
 * 而收尾时（`loop-run` 手里有真实 taskId）又传了进来 —— 创建与删除算出**两个
 * 不同的键**，账本永远删不掉（实测残留 1 条 pending、`cleared:false`）。
 * `taskId` 现在只当元数据，供诊断显示。
 *
 * ⚠️ 不落盘：这是**执行期**的临时事实，请求结束就该丢。落盘会变成第二份
 *   「经验状态」。需要留痕的部分（谁验证了、什么证据）已在 `item.verifications` 里。
 */
const OUTCOME = {
  RECOVERED: 'recovered', /* 采用 + 独立验收通过 */
  FAILED_AGAIN: 'failed_again', /* 采用之后同一指纹又失败（反例候选） */
  ABANDONED: 'abandoned', /* 没修成 / 换了别的做法 / 用户否定 */
  UNRESOLVED: 'unresolved', /* 本轮正常结束了，但这条失败没被解决（不冒充被中断） */
  INTERRUPTED: 'interrupted', /* 中断 / 取消 / 超时 / 截断 / 轮数或预算耗尽 —— 一律不结算 */
  FAILED: 'failed', /* 执行本身异常退出 */
  PENDING: 'pending', /* 还在等 */
}

/** 不结算的结束原因（这几种绝不能算恢复成功） */
const NON_SETTLE = new Set([OUTCOME.INTERRUPTED, OUTCOME.UNRESOLVED, OUTCOME.FAILED])

const ledger = new Map()

/** 账本主键：只有「请求身份」，不含 taskId（见文件头） */
function turnKeyOf({ requestId = '', phaseKey = '', sessionId = '' } = {}) {
  const main = String(requestId || phaseKey || '')
  if (!main) return ''
  return `${main}|${String(phaseKey ?? '')}|${String(sessionId ?? '')}`
}

/** 开（或取）一轮的账本 —— 同一请求身份多次调用拿到同一份 */
function beginTurn(ids = {}) {
  const key = turnKeyOf(ids)
  if (!key) return null
  if (!ledger.has(key)) {
    ledger.set(key, {
      key,
      requestId: String(ids.requestId ?? ''),
      phaseKey: String(ids.phaseKey ?? ''),
      sessionId: String(ids.sessionId ?? ''),
      /* 元数据，不参与身份 */
      taskId: String(ids.taskId ?? ''),
      turn: Number(ids.turn ?? 0) || 0,
      /* 本轮注入了哪几条（id → { at, reasons }） */
      injected: new Map(),
      /* 失败后才注入的（`failureId|id` → { at, failureId }），与上面刻意分开 */
      postFailure: new Map(),
      /* 失败轨迹：failureId → 轨迹 */
      failures: new Map(),
      /* 用户否定过哪些做法（按指纹） */
      denied: new Set(),
      seq: 0,
    })
  }
  return ledger.get(key)
}

/** 只读拿一轮（不存在返回 null） */
function getTurn(ids = {}) {
  return ledger.get(turnKeyOf(ids)) ?? null
}

/** 清掉一轮 */
function endTurn(ids = {}) {
  const key = turnKeyOf(ids)
  if (!key) return false
  return ledger.delete(key)
}

/**
 * 清掉**某会话的全部账本**（含它的所有 phase）。
 *
 * ★ 缺口③：只删主键那一条时，并行工具 / 子步骤留下的 phase 账本会残留。
 *   这里按 sessionId 扫 —— 「一个会话结束 = 它的执行期账本全没了」。
 */
function endTurnsBySession(sessionId) {
  const sid = String(sessionId ?? '')
  let n = 0
  for (const [key, turn] of [...ledger]) {
    if (String(turn.sessionId ?? '') !== sid) continue
    ledger.delete(key)
    n += 1
  }
  return n
}

/** 当前活跃账本数（只读诊断 —— 自检不许猜 Map 内部状态） */
function activeTurnCount() {
  return ledger.size
}

/** 所有账本里还没结算的失败数（只读诊断） */
function pendingFailureCount() {
  let n = 0
  for (const turn of ledger.values()) {
    for (const one of turn.failures.values()) if (one.outcome === OUTCOME.PENDING) n += 1
  }
  return n
}

/** 某会话名下还有几个账本（只读诊断） */
function turnCountOfSession(sessionId) {
  const sid = String(sessionId ?? '')
  let n = 0
  for (const turn of ledger.values()) if (String(turn.sessionId ?? '') === sid) n += 1
  return n
}

/** 某会话名下的全部账本（收尾结算用；只读引用，不复制） */
function turnsOfSession(sessionId) {
  const sid = String(sessionId ?? '')
  const out = []
  for (const turn of ledger.values()) if (String(turn.sessionId ?? '') === sid) out.push(turn)
  return out
}

/** 仅供自检：清空全部账本 */
function resetAll() {
  ledger.clear()
}

module.exports = {
  OUTCOME,
  NON_SETTLE,
  turnKeyOf,
  beginTurn,
  getTurn,
  endTurn,
  endTurnsBySession,
  turnsOfSession,
  activeTurnCount,
  pendingFailureCount,
  turnCountOfSession,
  resetAll,
}
