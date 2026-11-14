/**
 * 经验归档：**写进去的契约** + **读出来的索引**（`data/experiences-archive.jsonl`）
 *
 * ── 为什么从 store-file 拆出来 ───────────────────────────────────
 *
 * 第二阶段验收要求两件事，原来都不成立：
 *
 *   ① **归档失败必须能看出来**。旧 `archive()` 内部 catch 后返回空串，调用方
 *      （迁移 / 容量淘汰）把它当成「没东西要归档」，于是**条目被移出活跃库、
 *      归档里却一条都没有** —— 正是「函数内部吞异常、外层以为成功」的形状。
 *      现在返回 `{ ok, file, count, skipped, error }`，失败即 `ok:false`，
 *      调用方一个字都不许动。
 *
 *   ② **重试不得重复追加同一批**。迁移可能中途失败再重试，如果不能识别
 *      「这批已经写过了」，每重试一次就多一份重复记录。每行带确定性 `batchId`，
 *      写前扫一遍已写过的批次，命中即跳过（`skipped:true`）。
 *
 *   ③ 设置页的「已归档」要给**真实数字**。旧实现统计的是活跃库里 stale+duplicate
 *      的条数（那是「该归档的」，不是「已归档的」）。这里读归档文件本身。
 *
 * ⚠️ 索引只回**元信息 + 截断的代表文本**，不回整条正文 —— 归档文件在盘上很长，
 *   整份送到渲染层既慢又没必要（正文可能带路径 / 命令）。
 *
 * ⚠️ 不 require electron。
 */
const fs = require('node:fs')
const path = require('node:path')
const log = require('./log.cjs')
const { DIRS } = require('./paths.cjs')

const FILE_NAME = 'experiences-archive.jsonl'

/** 索引里给界面看的代表文本最多多少字（脱敏已在落盘前做过，这里只控长度） */
const REPR_TEXT = 60

function filePath() {
  return path.join(DIRS.data, FILE_NAME)
}

/** 这一批是否已经写进归档了（按行内的 `"batchId":"<id>"` 精确比对） */
function alreadyArchived(batchId, dest = filePath()) {
  const id = String(batchId ?? '')
  if (!id) return false
  try {
    return fs.readFileSync(dest, 'utf8').includes(`"batchId":${JSON.stringify(id)}`)
  } catch {
    /* 文件还不存在 / 读不动 —— 都按「没写过」处理（下面写的时候会真失败） */
    return false
  }
}

/**
 * 归档一批条目。
 *
 * @param {object[]} items
 * @param {string} reason 归档原因（`trim-over-capacity` / `stage1-stale-candidate` …）
 * @param {string} [batchId] 确定性批次 id；给了就能识别重试（同一批只写一次）
 * @returns {{ ok: boolean, file: string, count: number, skipped: boolean, error: string }}
 */
function archive(items, reason = '', batchId = '') {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const dest = filePath()
  if (list.length === 0) return { ok: true, file: '', count: 0, skipped: true, error: '' }
  if (batchId && alreadyArchived(batchId, dest)) {
    return { ok: true, file: dest, count: 0, skipped: true, error: '' }
  }
  const at = Date.now()
  const lines = list.map((item) => JSON.stringify({ archivedAt: at, reason, batchId, item }))
  try {
    fs.mkdirSync(DIRS.data, { recursive: true })
    fs.appendFileSync(dest, `${lines.join('\n')}\n`, 'utf8')
    return { ok: true, file: dest, count: list.length, skipped: false, error: '' }
  } catch (error) {
    /* ★ 不吞：调用方必须看见失败，否则就是「删了没留档」 */
    const message = String(error?.message ?? error)
    log.warn(`经验归档写入失败（${list.length} 条仍留在库里）：${message}`)
    return { ok: false, file: '', count: 0, skipped: false, error: message }
  }
}

/**
 * 归档索引（给设置页「已归档」用）。
 *
 * @param {{ limit?: number }} [options] `limit` = 最多回多少条代表（默认 50）
 * @returns {{ total: number, byReason: Record<string, number>, recent: object[], file: string }}
 */
function index(options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 50))
  const dest = filePath()
  const out = { total: 0, byReason: {}, recent: [], file: dest }
  let raw = ''
  try {
    raw = fs.readFileSync(dest, 'utf8')
  } catch {
    return out /* 还没归档过 = 空，不是错 */
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue /* 坏行跳过，不因为一行坏了整个索引都读不出来 */
    }
    const item = row?.item ?? {}
    const reason = String(row?.reason ?? '')
    out.total += 1
    out.byReason[reason || '(未标注)'] = (out.byReason[reason || '(未标注)'] ?? 0) + 1
    out.recent.push({
      id: String(item.id ?? ''),
      archivedAt: Number(row?.archivedAt) || 0,
      reason,
      batchId: String(row?.batchId ?? ''),
      status: String(item.status ?? ''),
      tool: String(item.tool ?? ''),
      category: String(item.category ?? ''),
      reasonCode: String(item.reasonCode ?? ''),
      /* 代表信息**截断**：够认出是哪件事，又不至于把长路径 / 命令整段送出去 */
      text: String(item.triggerText ?? '').slice(0, REPR_TEXT),
    })
  }
  /* recent 只留最后 N 条（文件是追加写，靠后的最新） */
  out.recent = out.recent.slice(-limit).reverse()
  return out
}

module.exports = { FILE_NAME, filePath, alreadyArchived, archive, index }
