/**
 * IPC：供应商
 *
 * 从 main.cjs 拆出来的（那边过 300 行了）。两个通道：
 *   · 测连接 —— 设置页点「测试」时用
 *   · 拉模型清单 —— 让用户从下拉里挑，而不是手打模型名
 *
 * 两个都必须先确认「有供应商、填了 baseUrl、有 Key」，否则报出来的
 * 全是 fetch failed 之类看不懂的东西。
 */

const config = require('../core/config.cjs')
const log = require('../core/log.cjs')

function register({ ipcMain }) {
  /* ── 供应商测连接 ───────────────────────────────────────── */
  ipcMain.handle('provider:ping', async (_event, providerId) => {
    const llm = require('../core/llm.cjs')
    const all = config.get().providers
    const target = providerId ? all.find((p) => p.id === providerId) : config.activeProvider()
    if (!target) return { ok: false, error: '没有可用的供应商' }
    if (target.kind === 'codex-cli') {
      return require('../core/codex-status.cjs').checkCodex(target)
    }
    if (!target.baseUrl) return { ok: false, error: '这个供应商还没填接口地址' }
    if (!config.hasKey(target)) return { ok: false, error: '这个供应商还没填 API Key' }

    try {
      const result = await llm.ping({
        baseUrl: target.baseUrl,
        apiKey: config.providerKey(target),
        chatPath: target.chatPath,
        model: target.models[0] ?? config.get().assistant.model,
        provider: target,
      })
      return result
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  /* ── 拉取供应商的模型清单 ───────────────────────────────── */

  ipcMain.handle('provider:listModels', async (_event, providerId) => {
    const llm = require('../core/llm.cjs')
    const all = config.get().providers
    const target = providerId ? all.find((p) => p.id === providerId) : config.activeProvider()
    if (!target) return { ok: false, error: '没有可用的供应商' }
    if (!target.baseUrl) return { ok: false, error: '这个供应商还没填接口地址' }
    if (!config.hasKey(target)) return { ok: false, error: `${target.name} 还没填 API Key` }

    try {
      const result = await llm.listModels({
        baseUrl: target.baseUrl,
        apiKey: config.providerKey(target),
      })
      if (result.ok) log.info(`拉取模型清单：${target.id} 得到 ${result.models.length} 个`)
      return result
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  /* ── 查账户余额（DeepSeek 专有）────────────────────────────
   *
   * 和上面两个的区别：它读的是**账户**信息，不是模型信息 —— 端点也不在
   * `/v1` 下（见 core/llm-probe.cjs 的 getBalance）。**只由用户点击触发**，
   * 这里不做任何缓存与轮询（每次点击就是一次真实请求）。
   */
  ipcMain.handle('provider:balance', async (_event, providerId) => {
    const llm = require('../core/llm.cjs')
    const all = config.get().providers
    const target = providerId ? all.find((p) => p.id === providerId) : config.activeProvider()
    if (!target) return { ok: false, error: '没有可用的供应商' }
    if (!config.hasKey(target)) return { ok: false, error: `${target.name} 还没填 API Key` }

    try {
      const result = await llm.getBalance({
        baseUrl: target.baseUrl,
        apiKey: config.providerKey(target),
      })
      /* 余额是账户隐私，日志里只说成败，不写数字 */
      log.info(`查余额：${target.id} → ${result.ok ? '成功' : '失败'}`)
      return { ...result, at: Date.now() }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  /*
   * ── 实测一个模型会什么（能力探测，2026-10-06）──
   *
   * 和 `provider:ping` 的区别：ping 只问「网通不通」，这个问「**实际**会什么」
   * （工具调用 / 图片 / 流式 / usage / 名字在不在清单里）。
   *
   * 只回**实测**结果，不掺「声明与预设」—— 声明在 `config.capabilities` 里，
   * 界面自己两边都拿得到，让它们并排显示、不一致时指出矛盾才是这个功能的用处。
   */
  ipcMain.handle('provider:probe', async (_event, payload) => {
    const { probeModel } = require('../core/model-probe.cjs')
    const all = config.get().providers
    const target = payload?.providerId
      ? all.find((p) => p.id === payload.providerId)
      : config.activeProvider()
    if (!target) return { ok: false, error: '没有可用的供应商' }
    if (!config.hasKey(target)) return { ok: false, error: '这个供应商还没填 API Key' }

    const model = String(payload?.model ?? target.models[0] ?? config.get().assistant.model)
    if (!model) return { ok: false, error: '没说要测哪个模型' }

    try {
      const result = await probeModel({
        provider: target,
        model,
        apiKey: config.providerKey(target),
      })
      log.info(`能力探测：${target.id} / ${model} → ${result.ok ? '完成' : '未完成'}`)
      return result
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

module.exports = { register }
