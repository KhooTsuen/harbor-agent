/**
 * 工具公用：路径解析与文本工具
 *
 * 路径规则变了（以前是「绝对路径原样用」—— 等于没有边界）：
 * 一律先过 `capability.check`，只允许在工作目录里自由读写，
 * 出去要用户授权；敏感文件即便在目录里也要单独批。
 *
 * 拒绝时抛 `PermissionRequiredError`，让上层（tools/index.cjs）
 * 能识别出这是「需要授权」而不是「碰错了」，进而去问用户。
 */

const fs = require('node:fs')
const path = require('node:path')

/** 需要用户授权才能访问（可被上层捕获并弹确认框） */
class PermissionRequiredError extends Error {
  constructor(target, reason, sensitive) {
    super(`需要授权才能访问：${target}\n${reason}`)
    this.name = 'PermissionRequiredError'
    this.code = 'PERMISSION_REQUIRED'
    this.target = target
    this.reason = reason
    this.sensitive = sensitive ?? ''
  }
}

/**
 * 把用户/模型给的路径变成绝对路径，并检查是否允许。
 *
 * @param {string} input
 * @param {string} workdir
 * @param {{ sessionId?: string, threadId?: string, approvedPaths?: string[], approvedWriteTarget?: string, consumeOnce?: boolean }} [ctx]
 */
function resolvePath(input, workdir, ctx) {
  if (!input) throw new Error('缺少路径参数')

  const capability = require('../capability.cjs')
  const raw = String(input)

  /* 相对路径先按工作目录展开 —— 否则 capability 会拿 process.cwd() 去比，全都不在工作目录里 */
  const absolute = path.isAbsolute(raw) ? raw : path.resolve(workdir || process.cwd(), raw)

  const decision = capability.check(absolute, {
    workdir,
    /* 「这次是谁」只有一处算法：`capability.sessionKey`（别在这再写一遍表达式） */
    sessionId: capability.sessionKey(ctx),
    /*
     * 无会话身份时，用户刚批准的路径只在**本次调用内**有效（不落盘）。
     * 名单由 `tools/permission.cjs` 在重试前后成对加删，这里只负责透传。
     */
    approvedPaths: ctx?.approvedPaths,
    consumeOnce: ctx?.consumeOnce,
  })

  if (!decision.ok) {
    throw new PermissionRequiredError(absolute, decision.reason, decision.sensitive)
  }

  if (ctx?.approvedWriteTarget && !require('../capability-rules.cjs').pathsEqual(ctx.approvedWriteTarget, decision.absolute)) {
    throw new Error('文件目标在批准后已变化；未执行写入')
  }

  /* 用 realpath 之后的结果继续操作 —— 防止「先过检查、后换软链接」那条路 */
  return decision.absolute
}

/**
 * 写文件**之前**留一份快照（改动事务）。
 *
 * 必须在真正写之前调 —— 事务的价值全在「拿到原始内容」这一步。
 * 写失败、事务没开、文件太大，都不应该让写入本身失败，
 * 所以这里吞掉异常，只记一条日志。
 *
 * @param {{ changeSetId?: string, log?: object, beforeFileWrite?: (file: string) => void }} ctx
 * @param {string} file 已解析过的绝对路径
 */
function snapshotBefore(ctx, file) {
  ctx?.beforeFileWrite?.(file)
  if (!ctx?.changeSetId) return
  try {
    require('../changeset.cjs').record(ctx.changeSetId, file)
  } catch (error) {
    ctx.log?.warn?.(`记文件快照失败：${error instanceof Error ? error.message : error}`)
  }
}

/** 文件太大就别整个读进来 */
const MAX_READ_BYTES = 512 * 1024

function readTextFile(file, maxBytes = MAX_READ_BYTES) {
  const stat = fs.statSync(file)
  if (stat.isDirectory()) throw new Error(`${file} 是目录，不是文件`)
  if (stat.size > maxBytes) {
    throw new Error(
      `文件太大（${Math.round(stat.size / 1024)} KB），上限 ${Math.round(maxBytes / 1024)} KB`,
    )
  }
  return fs.readFileSync(file, 'utf8')
}

/** 给每行加上行号，方便模型定位 */
function withLineNumbers(text, startLine = 1) {
  return text
    .split('\n')
    .map((line, i) => `${String(startLine + i).padStart(4, ' ')}| ${line}`)
    .join('\n')
}

/** 统一换行符，避免 CRLF 把精确匹配搞崩 */
function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n')
}

/** 把过长的输出截断，保留头尾 —— 截断处带标准标记（token 优化 §三） */
function truncateMiddle(text, maxChars = 12000, reason = '超出单次输出上限') {
  const src = String(text ?? '')
  if (src.length <= maxChars) return src
  const head = Math.floor(maxChars * 0.6)
  const tail = maxChars - head
  const omittedChars = src.length - maxChars
  const originalBytes = Buffer.byteLength(src, 'utf8')
  return `${src.slice(0, head)}\n\n[截断] omitted_chars=${omittedChars} · original_bytes=${originalBytes} · reason=${reason}\n\n${src.slice(-tail)}`
}

/**
 * 截断 + 完整输出落盘（token 优化 §三：命令输出要保原始日志路径）。
 * 落盘失败不影响截断本身。
 *
 * ★ 落盘前过一遍全局脱敏：命令输出里完全可能出现密钥（`type config.json`、
 *   `echo %API_KEY%`、API 响应里带 token…），而这份文件在 `data/logs` 下、会被诊断包读走、
 *   也会跟着用户拷 data/ 走。**发给模型的那份不脱敏**（模型要的就是真实输出），
 *   脱敏的只是盘上这份。
 */
function truncateWithLog(text, maxChars = 8000, reason = '超出上限') {
  const src = String(text ?? '')
  if (src.length <= maxChars) return src
  let file = ''
  try {
    const fs = require('node:fs')
    const path = require('node:path')
    const { DIRS } = require('../paths.cjs')
    const { redact } = require('../redact.cjs')
    fs.mkdirSync(DIRS.logs, { recursive: true })
    file = path.join(DIRS.logs, `tool-output-${Date.now()}.log`)
    fs.writeFileSync(file, redact(src), 'utf8')
  } catch {
    file = ''
  }
  return truncateMiddle(src, maxChars, `${reason}${file ? `（完整输出：${file}）` : ''}`)
}

/**
 * 网络策略说「先问」之后怎么落地 —— `run_shell` 与 `browse` 共用这一条判据。
 *
 * 为什么需要它：**确认界面不在工具层**（在 `tools/index.cjs` 的 approval 流程），
 * 所以「先问」只有两种安全落地：
 *   · 上层这一档**真的会弹确认框** → 放行，让上层问；
 *   · 上层不问（完全访问档 / 静默放行）→ **拒**。
 *
 * ★ 绝没有第三种「放行 + 记一条日志」——那等于没问（审计问题 20 收尾：
 *   `browse` 一开始就是那么写的，2026-10-04 用户拍板统一到「转授权请求」这一套）。
 *
 * @param {{ action: 'allow'|'ask'|'deny' }} decided
 * @param {boolean} upperWillAsk 上层这一档会不会真的弹确认框
 * @returns {{ pass: boolean, byPolicy?: boolean }}
 *   `pass: false` + `byPolicy: true` = 策略直接禁；`byPolicy: false` = 策略要问但没人问
 */
function decideNetAsk(decided, upperWillAsk) {
  if (decided?.action === 'allow') return { pass: true }
  if (decided?.action === 'deny') return { pass: false, byPolicy: true }
  return upperWillAsk === true ? { pass: true } : { pass: false, byPolicy: false }
}

module.exports = {
  PermissionRequiredError,
  resolvePath,
  decideNetAsk,
  snapshotBefore,
  readTextFile,
  withLineNumbers,
  normalizeNewlines,
  truncateMiddle,
  truncateWithLog,
  MAX_READ_BYTES,
}
