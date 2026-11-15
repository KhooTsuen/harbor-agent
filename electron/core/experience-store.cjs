/**
 * 经验存储的**对外门面**（落盘 `data/experiences.json`）
 *
 * 三个文件各管一段，别在别处再写第四份：
 *   · `experience-store-file.cjs`  —— 读 / 原子写 / 容量 / 注入账 / 落盘前扫密钥
 *   · `experience-store-write.cjs` —— 三个写口（建候选 / 记验证 / 记反例）
 *   · 本文件                        —— 可见性过滤 + 把上面两段合成一个形状
 *
 * 形状 / 状态机 / 阈值全部来自 `experience-schema.cjs`（唯一真相源）；
 * 三道闸（作用域 / 修法 / 文本）在 `experience-guard.cjs`。
 *
 * 为什么可见性走 `memory-scope.filterVisible`：经验的范围语义和记忆一样
 * （global / project / session），自己再写一套 `scope === 'project' && ...`
 * 就是两个会漂的真相源。**但写入侧另有一条**（`guard.scopeAllows`）：
 * 那边判「能不能写」，语义对齐、用途不同，两边都只有一处实现。
 */
const { filterVisible } = require('./memory-scope.cjs')
const schema = require('./experience-schema.cjs')
const file = require('./experience-store-file.cjs')
const write = require('./experience-store-write.cjs')
const approve = require('./experience-approve.cjs')
const triage = require('./experience-triage.cjs')
const archive = require('./experience-archive.cjs')

/**
 * 列出经验。`projectId` / `sessionId` 的键在不在，语义与记忆完全一样
 * （见 `memory-scope.cjs` 文件头）：不传 = 管理视图，传空串 = 这个上下文没有该项目。
 */
function list(options = {}) {
  const data = file.load()
  let items = data.items
  if (options.status) items = items.filter((item) => item.status === options.status)
  if (options.includeClosed !== true) {
    items = items.filter((item) => item.status !== schema.STATUS.REJECTED)
  }
  items = filterVisible(items, {
    ...(options.projectId !== undefined ? { projectId: String(options.projectId) } : {}),
    ...(options.sessionId !== undefined ? { sessionId: String(options.sessionId) } : {}),
  })
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * 单条经验在设置页里长什么样（列表和「刚批完那一条」用同一个形状）。
 * 判据仍然只有 `schema.injectable` 与 `approve.blockReason` 两处。
 *
 * ★ `triage` 在 `listForReview` 里统一算（要整库才能判重复），这里不带。
 */
function describeForReview(item) {
  if (!item) return null
  return {
    ...item,
    injectable: schema.injectable(item),
    /* ★ 验证器换代后「verified 但已不作数」—— 界面据此显示「待重新验证」 */
    needsReverify: schema.needsReverify(item),
    pending: item.status === schema.STATUS.CANDIDATE || item.status === schema.STATUS.SUSPENDED,
    blockedReason: approve.blockReason(item, approve.ACTION.APPROVE),
  }
}

/**
 * 设置页列表 + **分流**（第一阶段：候选归并与人工待办降噪）。
 *
 * 每条多带一个 `triage`：`{ cls, why, groupKey, groupSize, lead }`。
 * 分类判据全在 `experience-triage.cjs`（唯一真相源），这里只负责把整库喂给它 ——
 * 重复判定需要看**全库**，所以不能逐条算。
 *
 * ★ `pending`（状态层）与 `triage.cls === 'needs_user'`（管理视图层）是两件事：
 *   前者说「这条状态还能被人动」，后者说「这条真的需要用户做决定」。
 *   界面角标只能认后者 —— 否则 643 条候选全被说成「等你处理」。
 */
function listForReview(options = {}) {
  const items = list({ ...options, projectId: undefined, includeClosed: options.includeClosed === true })
  const { items: withTriage } = triage.triage(items)
  return withTriage.map(describeForReview)
}

/**
 * 分档汇总（含 needsUser —— 角标只认这个数）。
 *
 * ★ 「已归档」必须来自**真实归档索引**（第二阶段验收第 6 条）：
 *   旧实现统计的是活跃库里 `stale + duplicate` 的条数 —— 那是「该归档的」，
 *   不是「已归档的」。两个数字意义完全不同：一个说「还有多少要处理」，
 *   一个说「已经出去多少」，混用会让历史入口永远对不上账。
 *
 * 这里把 `archive.index()` 的真实计数并进来：`archived` = 归档文件里的总条数。
 * 活跃库里的 stale/duplicate 另开两个字段，界面要能分开说。
 */
function summary() {
  const { summary: view } = triage.triage(list({ projectId: undefined, includeClosed: true }))
  const arch = archive.index({ limit: 0 })
  return {
    ...view,
    /** 归档文件里的真实总条数（历史入口显示它） */
    archived: arch.total,
    /** 按归档原因分（可展开看） */
    archivedByReason: arch.byReason,
    /** 活跃库里「该归档但还没归档」的：过期 + 重复（与上面是两个数） */
    pendingArchive: view.archived,
  }
}

module.exports = {
  filePath: file.filePath,
  exists: file.exists,
  load: file.load,
  get: file.get,
  stats: file.stats,
  clear: file.clear,
  touchInjected: file.touchInjected,
  candidateKey: write.candidateKey,
  addCandidate: write.addCandidate,
  recordVerification: write.recordVerification,
  recordContradiction: write.recordContradiction,
  /* 审批（人动手的那一步）在 experience-approve.cjs —— 对外仍走这一个门面 */
  review: approve.review,
  list,
  listForReview,
  describeForReview,
  summary,
}
