/**
 * **辅助任务**该用哪个模型（2026-10-17）
 *
 * ── 什么是「辅助任务」─────────────────────────────────────────
 *
 * 起标题 / 翻译 / 建议 / 压缩摘要 / 自检复核 —— 这些是**顺手活**，
 * 它们一律调 `llm.chatStream`（HTTP/SSE），**需要** baseUrl + 一个能用的 Key。
 *
 * ── ★ 为什么不能复用主任务的 provider（真机病）────────────────
 *
 * 主任务可以选 `codex-cli`（本机 CLI 子进程后端，`baseUrl` 是**空串**）。
 * 那时若辅助任务**沿用主任务的 provider**，就会拿空 baseUrl 去 `buildUrl()` ——
 * 请求必失败。实测过的那条：长对话触发压缩 → 压缩用空 baseUrl → 失败 →
 * 用户看到「上下文超限」却不知道是后端的锅。
 *
 * 只有显式配置场景才允许改用另一家。没有配置时，只沿用当前请求本身；
 * 当前是 CLI，或显式配置已经不可用，则跳过，不把会话内容自动交给别家。
 *
 * ⚠️ 本模块**不 require electron**（自检要能在纯 Node 里直接跑它）。
 */

const kinds = require('./provider-kinds.cjs')
const configCore = require('./config.cjs')

/**
 * 挑一个能跑辅助任务的 HTTP 后端。
 *
 * @param {object} config 主进程配置
 * @param {{ scene?: string, provider?: { id?: string }, model?: string, hasKey?: (p: object) => boolean }} [options]
 *   `scene`：场景 id（'compact' / 'title' / …）—— 只看它有没有显式配置
 *   `hasKey`：注入判据（不传就用 `config.hasKey`；测试可以喂假的）
 * @returns {{ provider: object, model: string, source: string } | null}
 *          拿不到就是 `null`（**不是**回退到主任务那个）
 */
function resolveAux(config, options = {}) {
  const scene = String(options.scene ?? '')
  const hasKey = typeof options.hasKey === 'function' ? options.hasKey : configCore.hasKey
  const providers = Array.isArray(config?.providers) ? config.providers : []

  /* ① 候选：启用的 + 真的能走 HTTP 的 */
  const pool = providers.filter((p) => p?.enabled !== false && kinds.canHttp(p, hasKey))
  if (pool.length === 0) return null

  const conf = scene ? config?.scenes?.[scene] : null
  if (conf?.providerId || conf?.model) {
    const hit = pool.find((p) => p.id === conf.providerId)
    return hit && conf.model ? { provider: hit, model: String(conf.model), source: `scenes.${scene}` } : null
  }

  const provider = pool.find((p) => p.id === options.provider?.id)
  const model = String(options.model ?? '').trim()
  return provider && model ? { provider, model, source: 'main-request' } : null
}

module.exports = { resolveAux }
