/**
 * 因果链自检夹具（第二阶段）
 *
 * 为什么要单独一个文件：`193/194/195` 三组都要「模拟本轮注入 → 失败 → 采用 → 验收」，
 * 手抄一遍必然漂（硬约束 9）。这里只做一件事：把**生产路径真实会发生的顺序**
 * 用最少的代码复现出来。
 *
 * ⚠️ 它**不实现任何判据** —— 判据全在 `experience-causal` / `experience-trace` /
 *   `experience-certify`。这里只是按顺序调它们。
 */
import { createRequire } from 'node:module'
import { join as nodeJoin } from 'node:path'

const require = createRequire(import.meta.url)

/** 按需 require 一个内核模块（避免循环依赖，也避免组间共享被抓在 require 缓存里） */
function core(root, name) {
  return require(nodeJoin(root, 'electron', 'core', name))
}

/**
 * 造一个「本轮」：显式 requestId，模拟提示装配阶段注入过某些经验。
 *
 * @param {{ root: string, sessionId?: string, requestId: string, ids?: string[] }} input
 * @returns {{ sessionId: string, requestId: string, turn: object }}
 */
export function armTurn({ root, sessionId = 'selftest-causal', requestId, ids = [] }) {
  const causal = core(root, 'experience-causal.cjs')
  const marked = causal.markRequest({ sessionId, requestId })
  const turn = causal.turnOf({ requestId: marked, sessionId })
  if (ids.length > 0) causal.noteInjected(turn, ids, ['自检：同一工具'])
  return { root, sessionId, requestId: marked, turn }
}

/**
 * 记一次「中间动作」：证明两次失败之间做过别的事
 * （`experience-causal` 用 `actionsAfter` 判「环境自己恢复」）。
 *
 * @param {{ root: string, turn: object, sessionId: string }} ctx
 */
export function noteMiddleAction(ctx) {
  const trace = core(ctx.root, 'experience-trace.cjs')
  for (const one of ctx.turn.failures.values()) {
    if (one.outcome === trace.OUTCOME.PENDING) one.actionsAfter = Number(one.actionsAfter ?? 0) + 1
  }
}

/** 清掉进程内账本（每组开头调一次，组间不共享状态） */
export function resetCausal(root) {
  const causal = core(root, 'experience-causal.cjs')
  const trace = core(root, 'experience-trace.cjs')
  trace.resetAll()
  causal.resetRequests()
  return causal
}
