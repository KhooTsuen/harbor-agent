/**
 * 诊断包
 *
 * 一键把「排查问题需要的东西」打包成一份文本，用户复制给开发者看。
 *
 * 为什么要做这个：出问题时最怕「信息不够」—— 开发者要来回问
 * 「你配的什么模型」「日志说什么」「有没有报错」，几轮下来用户就烦了。
 * 一次导出全部，一眼定位。
 *
 * **脱敏是硬要求**：API Key 绝不能出现在诊断包里。
 * 不导出正文、自由文本日志或本地路径；最终报告统一走 redact.cjs。
 */

const fs = require('node:fs')
const path = require('node:path')
const { DIRS } = require('./paths.cjs')
const config = require('./config.cjs')
const session = require('./session.cjs')
const stats = require('./stats.cjs')
const scene = require('./scene.cjs')
const log = require('./log.cjs')
/* 脱敏只走这一个入口 —— 这里不再自己写「像不像密钥」的正则 */
const redact = require('./redact.cjs')
const fileCache = require('./file-cache.cjs')
const searchCache = require('./search-cache.cjs')
const { countImages } = require('./message-text.cjs')

/** 只统计最近这些日志行的级别，不导出原文。 */
const LOG_LINES = 120

function readTailLines(file, count) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return text.split('\n').filter(Boolean).slice(-count)
  } catch {
    return []
  }
}

function logFile() {
  /*
   * ★ 日期口径**必须和应用写日志时一致**（`log.dayStamp()` = **本地**日期）。
   * 这里原来用 `toISOString().slice(0,10)` —— 那是 **UTC** 日期：东八区凌晨 8 点
   * 之前导出的诊断包读的是**前一天**的日志文件（排查时看错日志会误导人）。
   * 不要再自己拼日期：一个口径两处实现，迟早再漂一次。
   */
  return path.join(DIRS.logs, `${log.dayStamp()}.log`)
}

/** 配置摘要：只报「配了什么」，不报密钥 */
function configSummary() {
  const cfg = config.get()
  const lines = []

  lines.push('### 供应商')
  for (const p of cfg.providers) {
    lines.push(
      `- ${p.name}（${p.id}）${p.enabled ? '' : ' [已停用]'}\n` +
        `  - 接口地址: ${p.baseUrl ? '已配置' : '未配置'}\n` +
        `  - apiKey: ${config.hasKey(p) ? '***已配置（存在凭证库）***' : '（未配置）'}\n` +
        `  - 模型: ${p.models.length > 0 ? p.models.join(', ') : '（空）'}`,
    )
  }

  lines.push('', '### 助手')
  lines.push(`- 名字: ${cfg.assistant.name}`)
  lines.push(`- 模型: ${cfg.assistant.model}`)
  lines.push(
    `- 温度/topP/maxTokens: ${cfg.assistant.temperature} / ${cfg.assistant.topP} / ${cfg.assistant.maxTokens}`,
  )
  lines.push(`- 历史轮数: ${cfg.assistant.historyLimit}`)
  lines.push(`- 自定义人设: ${cfg.assistant.systemPrompt ? '有' : '（空，用内置）'}`)

  lines.push('', '### 场景模型')
  for (const item of scene.snapshot()) {
    const configured =
      item.providerId && item.model ? `${item.providerId}/${item.model}` : '（用默认）'
    lines.push(
      `- ${item.id}: ${configured}` +
        (item.fallback ? ` → 实际用 ${item.effectiveProviderName}/${item.effectiveModel}` : ''),
    )
  }

  lines.push('', '### 其他开关')
  lines.push(`- 权限档位: ${cfg.tools.permission}`)
  lines.push(`- 工作目录: ${cfg.general.workdir ? '自定义' : '默认'}`)
  lines.push(
    `- 主题/玻璃/字号: ${cfg.general.theme} / ${cfg.general.glassmorphism} / ${cfg.general.fontScale}`,
  )
  lines.push(
    `- 联网搜索: ${cfg.search.provider}${config.searchKey() ? '（有 Key）' : '（无 Key）'}`,
  )
  lines.push(`- 文件访问范围: ${cfg.tools.fileScope}`)
  lines.push(
    `- Shell 风险策略: 中=${cfg.tools.shellPolicy.medium} 高=${cfg.tools.shellPolicy.high} 危急=${cfg.tools.shellPolicy.critical}`,
  )
  lines.push(`- 审计日志: ${cfg.audit.enabled ? '开' : '关'}（保留 ${cfg.audit.retentionDays} 天）`)
  lines.push(`- 记忆自动写入: ${cfg.memory.autoWrite}`)
  const cred = config.credentialsStatus()
  lines.push(
    `- 凭证库: ${cred.backend}${cred.encryptionAvailable ? '（系统加密可用）' : '（⚠️ 未加密）'} · ${cred.count} 条`,
  )
  lines.push(`- MCP 服务器: ${cfg.mcp.servers.length} 个`)
  lines.push(`- 关窗口最小化到托盘: ${cfg.general.minimizeToTray !== false}`)

  return lines.join('\n')
}

/** 会话概览：只列结构，不贴内容 */
function sessionSummary(list) {
  const lines = [`共 ${list.length} 个对话`, '']

  for (const item of list.slice(0, 15)) {
    lines.push(
      `- ${item.messageCount} 条消息 · 模式 ${item.mode} · 模型 ${item.model || '（未记）'}`,
    )
  }
  if (list.length > 15) lines.push(`… 还有 ${list.length - 15} 个`)

  return lines.join('\n')
}

/**
 * 最近一个对话的结构（不含标题、正文或错误文本）。
 *
 * 排查「图片有没有发出去」这类问题时，看结构就够了：
 * 这条消息带没带图、工具调了哪些、有没有报错。
 */
function lastTurnStructure(latest) {
  if (!latest) return '（没有对话）'

  const detail = session.load(latest.id)
  if (!detail) return '（读不到）'

  const lines = ['最近几条消息：', '']
  for (const m of detail.messages.slice(-8)) {
    const bits = [`[${m.role}]`]
    if (m.toolName) bits.push('工具消息')
    if (m.toolRuns?.length) bits.push(`工具记录=${m.toolRuns.length}`)
    if (m.error) bits.push('有错误')
    if (m.usage) {
      /* 同样是上游的 total_tokens（见 budget.usageTotal 的注释） */
      const tokens = m.usage.total_tokens ?? m.usage.total
      bits.push(`用量=${Number.isFinite(tokens) ? tokens : '?'}`)
    }

    const images = countImages(m.content)
    if (images > 0) bits.push(`图片=${images}`)
    lines.push(bits.join(' '))
  }

  return lines.join('\n')
}

/**
 * 缓存现状。
 *
 * 为什么要放进诊断包：AG-020 的 TTL / 上限一堆数字都是**拍的**，而
 * 「命中率多少」「现在占了多少字节」是唯一能拿来校准它们的依据。
 * 以前这些数字只活在内存里，没人看得到 —— 也就永远调不准。
 */
function cacheSummary() {
  const rows = [fileCache.stats(), searchCache.stats()]
  /* 小到 1 KB 以下时显示「0 KB」看着像坏了，所以再分一档 */
  const human = (bytes) =>
    bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : bytes >= 1024
        ? `${Math.round(bytes / 1024)} KB`
        : `${Math.round(bytes)} B`
  return rows
    .map((s) => {
      const total = s.hits + s.misses
      const rate = total > 0 ? `${Math.round((s.hits / total) * 100)}%` : '（还没用过）'
      const skip = s.skipped > 0 ? ` · 因单条过大跳过 ${s.skipped} 次` : ''
      return `- ${s.name}: ${s.size}/${s.max} 条 · ${human(s.bytes)}/${human(s.maxBytes)} · 命中率 ${rate}${skip}`
    })
    .join('\n')
}

/**
 * 生成完整诊断包。
 *
 * @returns {{ text: string, file: string }}
 */
function build() {
  const now = new Date()
  const usage = stats.summary()
  const sessions = session.list()

  const logLines = readTailLines(logFile(), LOG_LINES)
  const errorCount = logLines.filter((l) => l.includes('[ERROR]') || l.includes('[WARN]')).length

  const sections = [
    `# ${config.BRAND.name} 诊断包`,
    '',
    `生成时间：${now.toLocaleString('zh-CN')}`,
    '',
    '## 环境',
    `- Electron: ${process.versions.electron}`,
    `- Node: ${process.versions.node}`,
    `- Chrome: ${process.versions.chrome}`,
    `- 平台: ${process.platform} ${process.arch}`,
    `- 是否打包版: ${(() => {
      try {
        return require('electron').app.isPackaged ? '是' : '否（开发模式）'
      } catch {
        return '（非 Electron 环境）'
      }
    })()}`,
    '',
    '## 配置',
    configSummary(),
    '',
    '## 会话',
    sessionSummary(sessions),
    '',
    '## 最近一个对话的结构',
    lastTurnStructure(sessions[0]),
    '',
    '## 用量',
    `- 累计调用 ${usage.total.calls} 次 · 共 ${usage.total.total} token`,
    '',
    '## 缓存',
    cacheSummary(),
    '',
    `## 日志摘要（最近 ${logLines.length} 行，不含原文）`,
    `- ERROR/WARN: ${errorCount} 条`,
    '',
    '---',
    '（不含消息正文、日志原文和本地路径；报告经全局脱敏，分享前仍请核对配置等信息。）',
  ]

  const text = redact.redact(sections.join('\n'))
  const file = path.join(DIRS.data, `diagnostics-${Date.now()}.md`)
  try {
    fs.writeFileSync(file, text, 'utf8')
  } catch (error) {
    log.warn(`诊断包写文件失败：${error instanceof Error ? error.message : error}`)
  }

  log.info('已生成诊断包')
  return { text, file, errorCount, logLines: logLines.length }
}

module.exports = { build }
