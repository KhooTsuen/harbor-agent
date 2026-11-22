/**
 * IPC：供应商
 *
 * 处理连接测试、模型清单、余额和已配置模型的独立能力实测。
 */

const { createHash } = require('node:crypto')
const config = require('../core/config.cjs')
const log = require('../core/log.cjs')
const { canHttp, needsKey } = require('../core/provider-kinds.cjs')
const { redact } = require('../core/redact.cjs')
const { isNonChatModel } = require('../core/model-list-metadata.cjs')
const CATALOG_VALID_MS = 24 * 60 * 60 * 1000

function inspectAddress(baseUrl) {
  try {
    const url = new URL(baseUrl)
    const authority = /^https?:\/\/([^/?#\\]*)/i.exec(baseUrl.trim())?.[1] ?? ''
    return {
      hasCredentials: Boolean(url.username || url.password || authority.includes('@')),
      // 同时查原始主机，避免 URL 将 127.1、十六进制等别名规范化后放行。
      loopback: /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority),
    }
  } catch {
    return { hasCredentials: false, loopback: false }
  }
}

function catalogScope(target, apiKey) {
  return createHash('sha256').update(JSON.stringify([target.baseUrl, target.chatPath, target.credentialRef, apiKey])).digest('hex')
}

function register({ ipcMain }) {
  const probing = new Set()
  // 只用显式刷新取回的证据，能力实测本身不重复拉清单。
  const catalogEvidence = new Map()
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
    if (needsKey(target) && !config.hasKey(target)) return { ok: false, error: '这个供应商还没填 API Key' }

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
    const address = inspectAddress(target.baseUrl)
    if (address.hasCredentials) return { ok: false, error: '接口地址不能包含用户名或密码' }
    try {
      const apiKey = config.providerKey(target)
      if (!apiKey && !address.loopback) return { ok: false, error: `${target.name} 还没填 API Key` }
      const evidence = { scope: catalogScope(target, apiKey), nonChat: new Set(), at: 0 }
      // 新刷新开始时清除旧证据，较早的并发返回不能覆盖较新的结果。
      catalogEvidence.set(target.id, evidence)
      const result = await llm.listModels({ baseUrl: target.baseUrl, chatPath: target.chatPath, apiKey })
      if (result.ok) {
        evidence.at = Date.now()
        for (const [id, item] of Object.entries(result.metadata ?? {})) {
          if (isNonChatModel(item.kind)) evidence.nonChat.add(id)
        }
        log.info(`拉取模型清单：${target.id} 得到 ${result.models.length} 个`)
      }
      return result
    } catch {
      return { ok: false, error: '无法读取模型清单，请检查接口地址和网络连接' }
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
   * （工具调用 / 图片 / 流式 / usage）。
   *
   * 只回**实测**结果，不掺「声明与预设」—— 声明在 `config.capabilities` 里，
   * 界面自己两边都拿得到，让它们并排显示、不一致时指出矛盾才是这个功能的用处。
   */
  ipcMain.handle('provider:probe', async (_event, payload) => {
    const { probeModel, PROBE_MODES } = require('../core/model-probe.cjs')
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId : ''
    const model = typeof payload?.model === 'string' ? payload.model : ''
    const fail = (error) => ({ ok: false, providerId, model, at: Date.now(), results: {}, notes: {}, error })
    const target = config.get().providers.find((p) => p.id === providerId)
    if (!target || target.enabled === false) return fail('服务商已停用或不存在')
    const address = inspectAddress(target.baseUrl)
    if (address.hasCredentials) return fail('接口地址不能包含用户名或密码')
    if (!canHttp(target, (provider) => address.loopback || config.hasKey(provider))) {
      return fail('能力检测需要可用的 HTTP 接口地址和 API Key')
    }
    if (!model || !target.models.includes(model)) return fail('这个模型已不在此服务商的列表中')
    if (probing.has(providerId)) return fail('这个服务商已有正在检测的模型')

    probing.add(providerId)
    try {
      const apiKey = config.providerKey(target)
      if (!apiKey && !address.loopback) return fail('能力检测需要可用的 HTTP 接口地址和 API Key')
      const evidence = catalogEvidence.get(providerId)
      const age = evidence ? Date.now() - evidence.at : Infinity
      if (age >= 0 && age < CATALOG_VALID_MS && evidence?.nonChat.has(model) && evidence.scope === catalogScope(target, apiKey)) {
        return fail('模型清单标明这是非聊天模型，已跳过聊天能力检测')
      }
      const mode = payload?.mode
      if (mode !== undefined && !PROBE_MODES.includes(mode)) {
        return fail('未知的模型能力检测模式')
      }
      const result = await probeModel({ provider: target, model, apiKey, ...(mode === undefined ? {} : { mode }) })
      const details = ['tool_call', 'vision', 'streaming'].map((dim) => {
        const value = result.results[dim]
        const label = value === true ? '支持' : value === false ? '不支持' : '未确认'
        const note = value !== true ? result.notes[dim] : ''
        return `${dim}=${label}${note ? `（${note}）` : ''}`
      })
      if (result.error) details.push(result.error)
      log.info(redact(`能力探测：${target.id} / ${model} → ${result.ok ? '完成' : '未完成'} | ${details.join('；')}`))
      return result
    } catch (error) {
      return fail(redact(error instanceof Error ? error.message : String(error)))
    } finally {
      probing.delete(providerId)
    }
  })
}

module.exports = { register }
