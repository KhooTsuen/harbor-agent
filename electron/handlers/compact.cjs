/**
 * 上下文压缩（`chat:compact`）
 *
 * 从 handlers/chat.cjs 拆出来的 —— 那边加完日志就贴 300 行了。
 * 它和对话循环没有关系：自己挑一个（可以更便宜的）模型，把长内容揉成摘要。
 */

const config = require('../core/config.cjs')
const compact = require('../core/compact.cjs')
const { resolveAux } = require('../core/aux-model.cjs')
const { withRequestedModel } = require('../core/model-select.cjs')
const { boundProvider } = require('../core/loop-route.cjs')

function register({ ipcMain }) {
  ipcMain.handle('chat:compact', async (_event, payload) => {
    const cfg = config.get()
    const model = (typeof payload?.model === 'string' ? payload.model.trim() : '') || cfg.assistant.model
    const { config: effective } = withRequestedModel(cfg, model, payload?.modelProviderId)
    const provider = effective._modelProviderId ? boundProvider(effective) : config.providerForModel(model, cfg)
    if (effective._modelProviderId && !provider)
      return { ok: false, error: '当前对话绑定的供应商不可用，未改用其他供应商压缩' }
    const picked = resolveAux(cfg, { scene: 'compact', provider, model })
    if (!picked) return { ok: false, error: '当前模型无法压缩对话，请在「模型与服务商 → 场景模型」指定可用的压缩模型' }

    try {
      const { provider, model } = picked
      /*
       * ★ 2026-10-20：必须把「这个模型能吃多少」传下去。
       *   不给的话内核只会把**整段历史**一次发出去 —— 用户实测 150 万 token 的会话
       *   压缩请求本身就超了上游 104 万上限，回 400「maximum context length」。
       *   传了之后内核会按窗口分块摘要（map-reduce），调用次数有硬上限。
       */
      /* 窗口解析只有一处（compact.windowOf）—— 自动压缩那条入口也用同一个 */
      const maxInputTokens = compact.windowOf(provider, model)
      const summary = await compact.summarize({
        baseUrl: provider.baseUrl,
        apiKey: config.providerKey(provider),
        chatPath: provider.chatPath,
        model,
        messages: Array.isArray(payload?.messages) ? payload.messages : [],
        maxInputTokens,
      })
      return { ok: true, summary }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

module.exports = { register }
