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
      /*
       * ★ **动作归因记录**（第三阶段收口）：生产归因时 `injectedCandidates()` 到底
       *   把某条经验认成了什么来源（`pre_request` / `post_failure`）。
       *
       *   为什么必须有这一份：`delivery` 只证明「提示里交付了什么」，证明不了
       *   「后续动作归因时它被当成哪个 failureId 的候选」。而串账恰恰发生在**归因**那一步 ——
       *   旧缺陷就是 A 的失败后经验被当成 B 的 `pre_request`。
       *
       *   只记结构事实，随账本一起清理；正式 Harbor 不开快照门禁时既不落盘也不外传。
       */
      attribution: [],
      /*
       * ★ **实际交付记录**（第三阶段补正）：提示装配那一刻「这批经验真的交给模型了」。
       *   与上面两个 Map 的区别：那两个回答「谁被选中过」，这里回答「谁真的进了这一轮上下文」。
       *   只在测试证据快照里被读（`experience-evidence`），随账本一起清掉。
       */
      delivery: [],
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

/**
 * 记一条**实际交付**：提示装配时「这批经验真的进了这一轮上下文」。
 *
 * ★ 与 `noteInjected` / `notePostFailureInjected` 的分工：
 *   · `injected`  = 请求开始前被选中的（采用判定的依据）
 *   · `postFailure` = 某次失败后被选中的（绑定 failureId）
 *   · `delivery`  = **这两类里，真正写进提示正文、交给模型的那批**
 *   前两者回答「候选是谁」，这里回答「模型实际收到了谁」——场景 C 要的证据是后者。
 *
 * @param {object} turn
 * @param {{ source?: string, experienceId?: string, at?: number, failureId?: string,
 *           target?: string, toolCallId?: string, reasons?: string[] }[]} entries
 * @returns {number} 记了几条
 */
function noteDelivery(turn, entries = []) {
  if (!turn) return 0
  turn.delivery = Array.isArray(turn.delivery) ? turn.delivery : []
  const at = Date.now()
  let n = 0
  for (const one of Array.isArray(entries) ? entries : []) {
    const id = String(one?.experienceId ?? '')
    const source = String(one?.source ?? '')
    if (!id || !source) continue
    turn.delivery.push({
      source,
      experienceId: id,
      at: Number(one?.at ?? at),
      /* 只有 post_failure 才带（pre_request 没有对应失败） */
      failureId: String(one?.failureId ?? ''),
      target: String(one?.target ?? ''),
      toolCallId: String(one?.toolCallId ?? ''),
      reasons: Array.isArray(one?.reasons) ? one.reasons.map(String) : [],
    })
    n += 1
  }
  return n
}

/**
 * 记一条**动作归因**：生产里 `injectedCandidates()` 对某个动作给出的候选及其来源。
 *
 * ★ 为什么 `delivery` 不够（第三阶段收口的核心）：
 *   `delivery` 记的是「提示里交付了什么」，而串账发生在**归因**那一步 ——
 *   后续动作去问「这条失败该用哪些经验」时，`injectedCandidates()` 把
 *   A 的失败后经验当成 B 的 `pre_request` 返回。那是另一个函数、另一个时刻，
 *   只有在这里记下来才可能被判据抓到。
 *
 * ★ 只记结构事实（谁 / 什么来源 / 什么时刻 / 归到哪条失败 / 哪个动作），
 *   不记正文、不记参数、不记输出。
 *
 * @param {object} turn
 * @param {{ failureId?: string, toolCallId?: string, tool?: string, target?: string, at?: number,
 *           adopted?: boolean, candidates?: Array<{ id?: string, source?: string, at?: number }> }} input
 * @returns {object|null} 记下来的那条
 */
function noteAttribution(turn, input = {}) {
  if (!turn) return null
  turn.attribution = Array.isArray(turn.attribution) ? turn.attribution : []
  const candidates = Array.isArray(input.candidates) ? input.candidates : []
  const entry = {
    failureId: String(input.failureId ?? ''),
    toolCallId: String(input.toolCallId ?? ''),
    tool: String(input.tool ?? ''),
    target: String(input.target ?? ''),
    at: Number(input.at ?? Date.now()),
    /* 这次动作最终有没有进 adopted / repair 判定（只记结论，不记算法） */
    adopted: input.adopted === true,
    candidates: candidates
      .map((one) => ({
        experienceId: String(one?.id ?? ''),
        /* ★ 这一条就是 `injectedCandidates()` **真实返回**的来源，不是调用方重新猜的 */
        source: String(one?.source ?? ''),
        at: Number(one?.at ?? 0),
      }))
      .filter((one) => one.experienceId !== ''),
  }
  turn.attribution.push(entry)
  return entry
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
  noteDelivery,
  noteAttribution,
  resetAll,
}
