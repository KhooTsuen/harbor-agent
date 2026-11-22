const config = require('../core/config.cjs')
const { isCodexCli } = require('../core/provider-kinds.cjs')

const OPERATIONS = new Set(['transcribe', 'speech', 'video', 'embedding', 'rerank', 'image'])
const fail = (error) => ({ ok: false, status: 'failed', error })

function register({ ipcMain }) {
  const running = new Set()
  ipcMain.handle('provider:specialModelOperations', (_event, providerId) => {
    if (typeof providerId !== 'string') return []
    const provider = config.get().providers.find((item) => item.id === providerId)
    if (!provider) return []
    const { getSpecialModelOperations } = require('../core/special-model.cjs')
    return getSpecialModelOperations(provider)
  })
  ipcMain.handle('provider:specialModel', async (_event, payload) => {
    const { providerId, model, operation, input } = payload ?? {}
    if (typeof providerId !== 'string' || typeof model !== 'string' || !OPERATIONS.has(operation) ||
      !input || typeof input !== 'object' || Array.isArray(input)) return fail('非聊天模型请求参数无效')
    const provider = config.get().providers.find((item) => item.id === providerId)
    if (!provider || !provider.enabled || isCodexCli(provider) || !provider.models.includes(model)) {
      return fail('请先启用服务商并配置该模型')
    }
    let direct
    try { direct = new URL(provider.baseUrl) } catch { return fail('接口地址无效') }
    const loopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(provider.baseUrl)
    if (!['http:', 'https:'].includes(direct.protocol) || direct.username || direct.password || direct.search || direct.hash) {
      return fail('接口地址必须为无用户名、密码、查询参数和片段的 HTTP(S) URL')
    }
    const apiKey = config.providerKey(provider)
    if (!apiKey && !loopback) return fail('请为此服务商配置 API Key')
    if (running.has(providerId)) return fail('此服务商已有非聊天任务在运行')
    running.add(providerId)
    try {
      const { runSpecialModel } = require('../core/special-model.cjs')
      return await runSpecialModel({ provider, model, operation, input, apiKey })
    } catch {
      return fail('非聊天模型请求失败，请检查接口配置')
    } finally {
      running.delete(providerId)
    }
  })
}

module.exports = { register }
