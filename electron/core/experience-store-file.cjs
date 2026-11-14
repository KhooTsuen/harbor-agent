/**
 * 经验库的**读与落盘**（`data/experiences.json`）：路径、加载、原子写、容量、注入账
 *
 * 三个写口（建条目 / 记验证 / 记反例）在 `experience-store-write.cjs` —— 那个文件
 * 贴 300 行红线后拆出来的，拆的边界是「读一次盘 / 写一次盘」的机制 vs「一次执行
 * 该怎么落成记录」的判据。`experience-store.cjs` 把两者合成一个对外门面。
 *
 * 三条纪律（记忆那边踩过，这里不重踩）：
 * ① **原子写**（`safe-write.writeAtomic`）：写一半崩了不能让用户丢一整份经验。
 * ② **解不开就另存一份再当空**（`keepCorruptCopy`）：否则下一次写盘把坏文件盖掉。
 * ③ **落盘前再扫一遍密钥**（`experience-guard.splitSafe`）：脱敏规则以后会加，
 *    但已经写进磁盘的明文不会自己消失 —— 宁可少存一条。
 */
const fs = require('node:fs')
const path = require('node:path')
const { DIRS } = require('./paths.cjs')
const log = require('./log.cjs')
const { writeAtomic, keepCorruptCopy } = require('./safe-write.cjs')
const redact = require('./redact.cjs')
const schema = require('./experience-schema.cjs')
const guard = require('./experience-guard.cjs')
const meta = require('./experience-meta.cjs')
const archiver = require('./experience-archive.cjs')

function filePath() {
  return path.join(DIRS.data, 'experiences.json')
}

/** 库还没建过（绝大多数会话从没踩过要学的东西）—— 成功路径靠它少读一次盘 */
function exists() {
  try {
    return fs.statSync(filePath()).size > 2
  } catch {
    return false
  }
}

/**
 * 读盘缓存：**只缓存原始文本**，每次仍然重新 `JSON.parse`。
 *
 * 为什么值得加：`observeRun` 每次工具调用都会读一次本文件（成功且库非空时），
 * 一次对话几十次工具调用就是几十次 `readFileSync` —— 而库最多 200 条、
 * 99% 的调用里它**一个字都没变**。真正的开销是「打开 + 读」这一次 IO，不是解析。
 *
 * 为什么缓存的是文本而不是解析后的对象：`load()` 的返回值会被调用方
 * **就地改**（`recordMove` 改 status / history，`persist` 再写盘）。
 * 缓存对象就等于把「某次调用的临时修改」泄漏进下一次读 —— 那是个只有
 * 崩溃之后才看得见的 bug。缓存文本则每次都是新对象，语义与不加缓存完全一致。
 *
 * 失效判据是 `mtimeMs:size` 两个一起比对：只看 mtime 会在「同一时间段内
 * 被换成同样大小」时漏掉（实测 NTFS 的 mtime 精度足够，但不值得赌）；
 * 只看 size 则同长度改写会漏。写盘时（`persist`）顺手把新文本塞进缓存 ——
 * 我们自己刚写的内容不需要再从盘上读回来。
 */
let cache = { key: '', raw: '' }

/** 真的发生了几次「打开并读文件」（自检用它证明缓存生效，别拿日志猜） */
let reads = 0

function readCount() {
  return reads
}

/** 读原始文本；文件不存在 / 读不动都返回 `null`（调用方按「空库」处理） */
function readRaw() {
  let stat
  try {
    stat = fs.statSync(filePath())
  } catch {
    cache = { key: '', raw: '' }
    return null
  }
  const key = `${stat.mtimeMs}:${stat.size}`
  if (cache.key === key && cache.raw) return cache.raw
  let raw = ''
  try {
    reads += 1
    raw = fs.readFileSync(filePath(), 'utf8')
  } catch {
    return null
  }
  cache = { key, raw }
  return raw
}

function load() {
  const raw = readRaw()
  if (raw === null) return { version: 1, items: [] } /* 还没建过 = 空，不是错 */
  try {
    const parsed = JSON.parse(raw)
    const items = Array.isArray(parsed.items)
      ? parsed.items.filter((item) => item && typeof item.triggerText === 'string')
      : []
    /* ★ 顶层元数据跟着回来（缺陷：写死 `{version,items}` 会把 migration 读丢，
       「迁移→新增候选→重启」后必然重迁）。形状白名单见 experience-meta.cjs */
    return { version: 1, ...meta.metaOf(parsed), items }
  } catch (error) {
    log.error(
      `经验文件解不开（已另存 ${keepCorruptCopy(filePath())}）：${error instanceof Error ? error.message : error}`,
    )
    /* 坏文件的原文不能再留在缓存里 —— 否则下一次 load 还是那一份烂内容 */
    cache = { key: '', raw: '' }
    return { version: 1, items: [] }
  }
}

function persist(data) {
  fs.mkdirSync(DIRS.data, { recursive: true })
  const { kept, dropped } = guard.splitSafe(data.items, redact.looksSecret)
  if (dropped.length > 0) {
    /* 诊断只说「丢弃了几条、哪几个 id」，**不含原文** */
    log.warn(`经验落盘前拦下 ${dropped.length} 条（文本仍像密钥）：${dropped.join(',')}`)
  }
  /*
   * ★ 保留 `data` 里除 `items` 外的**其它顶层字段**（第 19 项迁移标记踩到）：
   *   以前这里硬编码 `{ version: 1, items: kept }`，于是 `migration` 这类记账字段
   *   一写盘就被吞掉 —— 迁移标记没了，下一次启动会**再迁一遍**（幂等失效）。
   *   顶层是「文件的属性」，不是某一版写死的样子，写盘不该替调用方决定去留。
   */
  const { items: _ignored, version, ...rest } = data ?? {}
  /* 只留**认识**的元数据（白名单在 experience-meta）—— 拼错的键不该永久留在盘上 */
  const body = JSON.stringify({ version: version ?? 1, ...meta.metaOf(rest), items: kept }, null, 2)
  writeAtomic(filePath(), body)
  /* 刚写下去的这份就是最新内容：把缓存对齐，省掉下一次 load 的读盘 */
  try {
    const stat = fs.statSync(filePath())
    cache = { key: `${stat.mtimeMs}:${stat.size}`, raw: body }
  } catch {
    cache = { key: '', raw: '' }
  }
}

/** 历史留痕：谁把它从什么改成了什么（「为什么不注入了」要能查） */
function recordMove(item, from, to, why) {
  item.status = to
  item.updatedAt = Date.now()
  item.history = Array.isArray(item.history) ? item.history : []
  item.history.push({ at: item.updatedAt, from, to, why: String(why ?? '').slice(0, 120) })
}

/**
 * 归档 —— **实现在 `experience-archive.cjs`**（那边是唯一格式与成功/失败契约）。
 *
 * 这里保留一个同形转发，是因为历史调用方（迁移 / 容量淘汰 / 自检）都写着
 * `file.archive(...)`；但**返回值是同一条契约** `{ ok, file, count, skipped, error }`，
 * 不再有「失败返回空串」那种吞异常的形状（第二阶段验收要求）。
 *
 * @param {object[]} items 要归档的条目
 * @param {string} reason 归档原因（诊断 / 事后追溯用）
 * @param {string} [batchId] 确定性批次 id（重试不重复追加同一批）
 */
function archive(items, reason = '', batchId = '') {
  return archiver.archive(items, reason, batchId)
}

/**
 * 容量控制：超出上限时按「最没用」的顺序淘汰，**淘汰的先进归档**。
 *
 * ★ 旧实现把 `candidate` 排除在淘汰之外（`&& status !== CANDIDATE`），于是
 *   候选可以无限增长 —— Dev 库实测 660 条、库里上限是 200。候选**不是特权阶层**：
 *   它们既没被验证、也不会被注入，恰恰是最该先走的一批。
 *
 * 淘汰优先级（同优先级内 `updatedAt` 最旧的先走）：
 *   0  rejected / deprecated —— 已明确没用的
 *   1  candidate            —— 没验证、不注入的观察记录
 *   2  suspended            —— 被反例打停的（保留价值高于候选）
 *   verified **永不淘汰**（正在生效的建议，清掉就是凭空丢知识）
 *
 * @returns {{ dropped: number, archiveFile: string, error?: string }}
 *   `error` 非空 = 归档失败，此时**一条都没删**（宁可超限，不丢数据）
 */
function trim(data) {
  if (!Array.isArray(data?.items) || data.items.length <= schema.MAX_ITEMS) {
    return { dropped: 0, archiveFile: '' }
  }
  const rank = (item) => {
    if (item.status === schema.STATUS.REJECTED || item.status === schema.STATUS.DEPRECATED) return 0
    if (item.status === schema.STATUS.CANDIDATE) return 1
    if (item.status === schema.STATUS.SUSPENDED) return 2
    return 9 /* verified / 未知状态：不淘汰 */
  }
  const removable = data.items
    .filter((item) => rank(item) < 9)
    .sort((a, b) => rank(a) - rank(b) || Number(a.updatedAt ?? 0) - Number(b.updatedAt ?? 0))

  const victims = []
  let excess = data.items.length - schema.MAX_ITEMS
  for (const item of removable) {
    if (excess <= 0) break
    victims.push(item)
    excess -= 1
  }
  if (victims.length === 0) return { dropped: 0, archiveFile: '' }

  /* 先归档、再移出：归档写不进去就**不删**（宁超上限，不丢数据） */
  const res = archive(victims, 'trim-over-capacity')
  if (!res.ok) return { dropped: 0, archiveFile: '', error: res.error }
  if (res.skipped) return { dropped: 0, archiveFile: '', error: '' }
  const gone = new Set(victims.map((item) => item.id))
  data.items = data.items.filter((item) => !gone.has(item.id))
  log.info(`经验库超上限：已归档并移出 ${victims.length} 条（现状 ${data.items.length} 条）`)
  return { dropped: victims.length, archiveFile: res.file, error: '' }
}

/** 注入账：记住「这条被注进过提示」—— 反例判定要用它区分「用过才坏」 */
function touchInjected(ids) {
  const list = Array.isArray(ids) ? ids : [ids]
  if (list.length === 0) return { ok: true, touched: 0 }
  const data = load()
  const now = Date.now()
  let touched = 0
  for (const item of data.items) {
    if (!list.includes(item.id)) continue
    item.injectedCount = (item.injectedCount ?? 0) + 1
    item.lastInjectedAt = now
    touched += 1
  }
  if (touched > 0) persist(data)
  return { ok: true, touched }
}

function get(id) {
  return load().items.find((item) => item.id === id) ?? null
}

function stats() {
  const items = load().items
  const byStatus = {}
  for (const item of items) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1
  return { total: items.length, byStatus, verified: byStatus[schema.STATUS.VERIFIED] ?? 0 }
}

function clear() {
  persist({ items: [] })
  return { ok: true }
}

module.exports = {
  filePath,
  exists,
  load,
  persist,
  recordMove,
  trim,
  archive,
  touchInjected,
  get,
  stats,
  clear,
  readCount,
}
