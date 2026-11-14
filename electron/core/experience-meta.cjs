/**
 * 经验库文件的**顶层元数据**（迁移标记等）—— 形状与读写**只有这一处**
 *
 * ── 为什么单列一个模块 ───────────────────────────────────────────
 *
 * 第二阶段验收抓到的真实缺陷：`experience-store-file.load()` 只返回
 * `{ version, items }`，把顶层 `migration` 丢掉了。于是这条序列会**永远重迁**：
 *
 *     迁移成功（写了 migration）→ 新增一条候选（load 丢掉 migration，回写时它没了）
 *     → 重启 → migrate.run() 读文件发现没有标记 → 再迁一遍
 *
 * 上一轮之所以没发现，是因为只测了「连续迁移两次」，中间没有正常写入。
 *
 * ── 为什么不是「无条件透传未知字段」────────────────────────────
 *
 * 顶层是**文件的属性**，不是某一版写死的样子；但也不能什么字段都往盘上带 ——
 * 一个拼错的键、一段外部塞进来的东西会被当成真元数据一直留着。
 * 所以这里有**白名单 + 形状校验**：认识才留，形状不对就当没有（宁可重迁一次，
 * 也不把一坨不明结构当真状态）。
 *
 * ⚠️ 不 require electron、不读盘 —— 纯函数，自检与迁移都能直接用。
 */

/** 迁移标记的顶层键（`experience-migrate` 写它，`store-file` 读它 —— 同一个常量） */
const MARK_KEY = 'migration'

/** 允许出现在顶层的元数据键。**加字段先加进来**，别指望透传 */
const META_KEYS = [MARK_KEY]

/** 迁移标记的合法形状（版本号必须是个正整数；其余字段只做类型兜底） */
function markOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const version = Number(raw.version)
  if (!Number.isFinite(version) || version < 1) return null
  const pick = (value, fallback) => (value === undefined || value === null ? fallback : value)
  return {
    version,
    at: Number(raw.at) || 0,
    stamp: String(raw.stamp ?? ''),
    before: Number(raw.before) || 0,
    after: Number(raw.after) || 0,
    merged: Number(raw.merged) || 0,
    archived: Number(raw.archived) || 0,
    mergedInto: raw.mergedInto && typeof raw.mergedInto === 'object' ? raw.mergedInto : {},
    backup: String(raw.backup ?? ''),
    archiveFile: String(raw.archiveFile ?? ''),
    batchId: String(pick(raw.batchId, '')),
  }
}

/**
 * 从一份解析好的文件内容里取出**认识的**顶层元数据。
 *
 * @param {object|null|undefined} source `JSON.parse` 的结果（或已在内存里的同形状对象）
 * @returns {Record<string, object>} 只含白名单里的键；形状不对的整个丢掉
 */
function metaOf(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
  const out = {}
  const mark = markOf(source[MARK_KEY])
  if (mark) out[MARK_KEY] = mark
  return out
}

/** 迁移标记（没有 / 形状不对都返回 null） */
function readMark(source) {
  return metaOf(source)[MARK_KEY] ?? null
}

/**
 * 迁移是否已经跑过。
 *
 * 判据只有「标记版本 ≥ 期望版本」这一条 —— 别在别处再写一遍
 * （迁移与「要不要跳过」必须是同一个判断，否则会出现「跳过但没迁」）。
 *
 * @param {object|null|undefined} source
 * @param {number} wanted 期望的迁移版本
 */
function isMigrated(source, wanted) {
  const mark = readMark(source)
  return Boolean(mark) && mark.version >= Number(wanted)
}

module.exports = { MARK_KEY, META_KEYS, markOf, metaOf, readMark, isMigrated }
