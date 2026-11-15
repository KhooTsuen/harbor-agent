/**
 * 经验的两个键 —— **回答两个不同问题，所以必须分开定义**（第二阶段验收）
 *
 * ── 为什么要拆 ───────────────────────────────────────────────────
 *
 * 第一阶段把「写入去重」和「界面归组」共用一个宽松键（`triage.groupKeyOf`），
 * 它只吃 scope + tool + category + reasonCode + target。后果是真实的：
 *
 *     同一个 `npm test`，A 测试失败和 B 测试失败 → 同一个键 → 被当成「同一根因」
 *     → 合并进同一条经验 → 复现次数虚高、证据混在一起、注入的建议可能对不上。
 *
 * 归并降噪和破坏性合并是两件事：前者只影响**看**，后者会**动数据**。
 *
 * ── 两个键 ────────────────────────────────────────────────────
 *
 *   identityKey  **写入去重 / 迁移合并 / 真正合并**用。要严格：
 *                在 clusterKey 的基础上再带上「结构化错误指纹」—— 失败断言、
 *                测试名、错误类型、诊断的关键片段（都先归一化去掉时间/随机 ID/
 *                临时路径/行号）。**不确定时宁可不合并**（少合并不丢信息，
 *                错合并会把两条不同的事永久混成一条）。
 *
 *   clusterKey   **界面降噪 / 相近问题分组**用。可以宽松：
 *                工具 + 类别 + 原因码 + 归一目标，只影响展示与排序，
 *                **绝不据此破坏性合并证据**。
 *
 * 这不是「两处真相源」：它们回答的是不同问题，所以**在同一个模块里分别定义**，
 * 各有一处。`clusterKey` 由 `identityKey` 的输入派生，逻辑仍然只有一个入口。
 *
 * ⚠️ 不 require electron、不读盘 —— 纯函数。
 * ⚠️ 不引入向量库 / 外部依赖 / 模型判断：只用现有文本归一化。
 */
const text = require('./experience-text.cjs')

/** 临时目录段的起点（与 triage 同一判据，避免两处各写一份正则） */
const TEMP_AT = /[\\/](?:tmp|temp|\.tmp)[\\/]|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i

/** 路径 → 归并形态：统一分隔符、小写、抹掉临时段之后的部分 */
function normTarget(target) {
  const raw = String(target ?? '')
    .replace(/\\/g, '/')
    .trim()
    .toLowerCase()
  if (!raw) return ''
  const hit = raw.search(TEMP_AT)
  return hit >= 0 ? `${raw.slice(0, hit)}/<tmp>` : raw
}

/** 作用域键：甲项目的 `npm test` 与乙项目的不是一件事 */
function scopeKeyOf(item) {
  const scope = String(item?.scope ?? 'global')
  if (scope === 'project') return `project:${String(item?.projectId ?? '')}`
  if (scope === 'session') return `session:${String(item?.sessionId ?? '')}`
  return 'global'
}

/**
 * 从失败输出里抠**结构化指纹**：只留能区分「哪个测试失败」的稳定片段。
 *
 * 为什么不能直接用整段文本当身份：它是「输出的前 240 字」，日志前缀、堆栈里的
 * 时间戳、临时路径一变就换一个身份 —— 那正是 643 条候选彼此独立的原因。
 * 反过来也不能一概丢掉文本：同一条 `npm test` 里两个不同用例失败，靠的
 * 恰恰是文本里的用例名。
 *
 * 做法：先把易变部分抹成占位符（复用 `experience-text.sanitize` 的时间/id/数字
 * 归一），再抽出**像用例名 / 错误类型 / 断言**的片段拼成短指纹。
 *
 * @param {string} raw 失败原文（已脱敏的最佳，未脱敏也安全 —— 这里只做归一，不落盘）
 * @returns {string} 短指纹；抽不到稳定片段时返回空串（调用方据此把身份放宽/收紧）
 */
function fingerprintOf(raw) {
  const source = String(raw ?? '').trim()
  if (!source) return ''
  /* 归一：时间戳 / 十六进制 id / 纯数字全部抹平（`experience-text` 是唯一那份口径），
     再抹掉 `foo.js:12:3` 这类**行号列号**（归一后已变成 `:<n>:<n>`，同一断言换行仍是同一件事） */
  const norm = text
    .normalizeText(source)
    .replace(/:\s*<n>\s*:\s*<n>/g, '')
    .replace(/:\s*<n>\b/g, '')
    .replace(/:\d+:\d+/g, '')
    .replace(/:\d+\b(?!\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return ''
  const picks = []
  /*
   * ① 用例 / 测试名：`xxx.test.ts > 用例名`、`it('...')`、`describe('...')`、
   *    `● 用例名`（jest 风格）。取最长的一段名字，只留 48 字。
   */
  const named = norm.match(/(?:>\s*)([^>]{3,80})$/)?.[1] ?? norm.match(/(?:●\s*)(.{3,80})/)?.[1]
  if (named) picks.push(named.trim().slice(0, 48))
  /*
   * ② 错误类型 / 断言短语：`AssertionError`、`TypeError`、`expect(...)`、
   *    `expected ... to ...`、`Exit code`、`ENOENT` 这类。
   */
  const kinds = norm.match(
    /(assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|enoent|eacces|econnrefused|etimedout|expect\b|expected\b[^.]{0,60}|exit code\s*\S*)/gi,
  )
  if (kinds) picks.push(...kinds.slice(0, 3).map((one) => one.toLowerCase().trim()))
  /*
   * ③ 都没有 → 用归一后文本的前 40 字当指纹。**不是整段**：长度可控，
   *    且已经抹掉了时间/id/数字，稳定性足够区分「不同的事」。
   */
  if (picks.length === 0) picks.push(norm.slice(0, 40))
  return picks.join(' ¦ ').slice(0, 120)
}

/**
 * **聚类键**（界面降噪用，宽松）。只影响展示与分组，**不得据此合并数据**。
 *
 * @param {object} item 经验条目或失败特征
 * @returns {string}
 */
function clusterKeyOf(item) {
  const tool = String(item?.tool ?? '')
  const target = normTarget(item?.target)
  const parts = [
    scopeKeyOf(item),
    tool,
    String(item?.category ?? ''),
    String(item?.reasonCode ?? ''),
    target,
  ]
  /*
   * 特征不足时退回吃归一化文本：`user_correction` 没有 tool、target 也可能相同，
   * 几条不同的事全靠文本区分 —— 无条件丢文本会把它们误归成一组。
   * （与 triage 的既有行为一致；聚类本来就允许宽松，这里只为别把无关的并到一起）
   */
  if (!tool || !target) parts.push(text.normalizeText(String(item?.text ?? item?.triggerText ?? '')))
  return parts.join('|')
}

/**
 * **身份键**（写入去重 / 迁移合并用，严格）。**不确定时宁可不合并**。
 *
 * = 聚类键 + 结构化错误指纹。指纹抽不出来时**不加**（此时身份退化成聚类键）——
 * 这是刻意的：抽不出可区分片段，说明本来就只有「同一件事」这一种解释。
 *
 * ★ 但 `verified` 条目要更严：它有做法，误合并会把做法混掉。所以带做法时把
 *   `recipe.key` 一起进身份 —— 两套不同修法永远不同身份（`conflictOf` 之外的第二道）。
 *
 * @param {object} item
 * @returns {string}
 */
function identityKeyOf(item) {
  const base = clusterKeyOf(item)
  const parts = [base]
  const fp = String(item?.fingerprint ?? '') || fingerprintOf(item?.text ?? item?.triggerText ?? '')
  if (fp) parts.push(`fp:${fp}`)
  const recipe = String(item?.recipe?.key ?? '')
  if (recipe) parts.push(`recipe:${recipe}`)
  return parts.join('|')
}

/**
 * 两条条目**能不能安全合并**（做法是否互斥）。
 *
 * 第二阶段验收要求：做法（recipe / recommendedAction / approval）不同的条目
 * **不得静默合并** —— 那是把两套互斥做法说成一套，注入哪一条全凭运气。
 * 只判三条明确冲突；说不清的一律算冲突（宁可留两条，不做破坏性合并）。
 *
 * @returns {string} 空串 = 可以合并；非空 = 不能合并的原因（人话）
 */
function conflictOf(a, b) {
  const howA = String(a?.recommendedAction ?? '').trim()
  const howB = String(b?.recommendedAction ?? '').trim()
  if (howA && howB && howA !== howB) return '两条记录的做法不一样'
  const recipeA = String(a?.recipe?.key ?? '')
  const recipeB = String(b?.recipe?.key ?? '')
  if (recipeA && recipeB && recipeA !== recipeB) return '两条记录认下的修法不一样'
  const textA = String(a?.approval?.actionText ?? '').trim()
  const textB = String(b?.approval?.actionText ?? '').trim()
  if (textA && textB && textA !== textB) return '两次人工批准写的做法不一样'
  return ''
}

module.exports = {
  normTarget,
  scopeKeyOf,
  fingerprintOf,
  clusterKeyOf,
  identityKeyOf,
  conflictOf,
  TEMP_AT,
}
