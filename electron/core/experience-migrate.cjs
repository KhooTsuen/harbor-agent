/**
 * 经验库**一次性迁移**（第一阶段：候选归并与人工待办降噪）
 *
 * ── 它治的是什么 ───────────────────────────────────────────────
 *
 * 旧口径的去重键把「整份输出前 240 字」也算进去，于是同一个根因每出现一次就多
 * 一条候选。Dev 库实测：**660 条里 643 条是候选，其中 590 条已过 48 小时验证窗口**，
 * 而 138 条其实是同一件事（`run_shell` + `EXIT_CODE` + 同一条命令）。
 *
 * 迁移做三件事，**顺序不可换**：
 *   ① **归并** —— 同组只留最早那条当代表，其余合并进它（复现次数累加、
 *      验证/反例/历史全部并过去，一条都不丢）
 *   ② **归档** —— 代表里超过验证窗口、且没有任何验证证据的，退出活跃库，
 *      整条写进 `experiences-archive.jsonl`（历史证据可恢复、可追溯）
 *   ③ **记账** —— 在文件头写 `migration` 标记，**幂等**：再跑一次是空操作
 *
 * ── 六条硬纪律 ─────────────────────────────────────────────────
 *
 *   ① **先备份**：迁移前把原文件整份复制成 `experiences.bak-<时间戳>.json`，
 *      备份失败就**中止**（没有退路不动数据，与 backup.cjs 同一条底线）。
 *   ② **绝不丢 verified**：已验证条目不仅原样保留，若同组里有候选，那些候选
 *      合并进 verified 条目（候选的复现计数并过去），不会因归并而消失。
 *   ③ **人工批准、验证证据、反例、history 全部保留**：合并时数组拼接、去重、
 *      按时间排序，不覆盖不截断。
 *   ④ **失败不动原文件**：任何一步抛错都返回 `ok:false` 并保留原文件，
 *      绝不用空库覆盖（`persist` 只在全部成功后才调一次）。
 *   ⑤ **幂等**：`migration.stage1` 已存在且版本够 → 直接返回 `skipped`。
 *   ⑥ **可追溯**：被归并/归档的 id 全部记进 `migration.mergedInto` 与归档文件。
 *
 * ⚠️ 不 require electron；由 `experience-store.cjs` 在加载后调，不自带启动钩子。
 */
const fs = require('node:fs')
const path = require('node:path')
const log = require('./log.cjs')
const schema = require('./experience-schema.cjs')
const triage = require('./experience-triage.cjs')
const storeFile = require('./experience-store-file.cjs')

/** 迁移版本 —— 加一条新规矩就 +1，旧版本会再跑一次增量 */
const MIGRATION_VERSION = 1
/** 标记写在经验库文件头（与 items 同级，不污染条目形状） */
const MARK_KEY = 'migration'

function archivePath() {
  return path.join(require('./paths.cjs').DIRS.data, 'experiences-archive.jsonl')
}

/** 备份原文件（返回备份路径；原文件不存在返回空串，不算失败） */
function backup(file, stamp) {
  if (!fs.existsSync(file)) return ''
  const dest = `${file}.bak-${stamp}`
  fs.copyFileSync(file, dest)
  /* 复核：大小必须一致，否则等于没有退路 */
  if (fs.statSync(dest).size !== fs.statSync(file).size) {
    throw new Error(`备份大小不一致：${dest}`)
  }
  return dest
}

/** 归档：**复用 store-file 那一份**（归档格式只有一处真相源） */
function archive(items, reason, stamp) {
  return storeFile.archive(items, reason)
}

/** 合并两条：留 `lead`，把 `other` 的证据并进去。**不丢任何数组** */
function merge(lead, other) {
  const drain = (key) => {
    const bag = [...(lead[key] ?? []), ...(other[key] ?? [])]
    /* 按 opportunityId + at 去重（同一件事被记两遍时不重复计数） */
    const seen = new Set()
    const kept = []
    for (const entry of bag) {
      const id = `${entry?.opportunityId ?? ''}@${entry?.at ?? 0}`
      if (seen.has(id)) continue
      seen.add(id)
      kept.push(entry)
    }
    return kept.sort((a, b) => Number(a?.at ?? 0) - Number(b?.at ?? 0))
  }

  lead.verifications = drain('verifications')
  lead.contradictions = drain('contradictions')
  lead.history = drain('history')
  /* 复现次数：两条各记了若干次，合计（减 1 因为代表自己那次已算过） */
  lead.reproductions = Math.max(1, Number(lead.reproductions ?? 1)) + Math.max(0, Number(other.reproductions ?? 1) - 1)
  lead.createdAt = Math.min(Number(lead.createdAt ?? 0) || Infinity, Number(other.createdAt ?? 0) || Infinity)
  /* 做法 / 原因假设：代表没有才补，**不覆盖**已有的 */
  if (!lead.recommendedAction && other.recommendedAction) lead.recommendedAction = other.recommendedAction
  if (!lead.causeHypothesis && other.causeHypothesis) lead.causeHypothesis = other.causeHypothesis
  /* 人工批准：任一方有就保留（批准过的事实不能被归并抹掉） */
  if (!lead.approval && other.approval) lead.approval = other.approval
  /* 注入账：取大的那个 */
  lead.injectedCount = Math.max(Number(lead.injectedCount ?? 0), Number(other.injectedCount ?? 0))
  if (other.lastInjectedAt) {
    lead.lastInjectedAt = Math.max(Number(lead.lastInjectedAt ?? 0), Number(other.lastInjectedAt ?? 0))
  }
  lead.updatedAt = Math.max(Number(lead.updatedAt ?? 0), Number(other.updatedAt ?? 0))
  return lead
}

/** 归档用的「没有任何验证证据」判据 */
function noEvidence(item) {
  const verify = Array.isArray(item.verifications) ? item.verifications.length : 0
  const bad = Array.isArray(item.contradictions) ? item.contradictions.length : 0
  return verify === 0 && bad === 0 && !item.approval
}

/**
 * 跑一次迁移。**幂等**：已迁移过就返回 `skipped`。
 *
 * @param {{ now?: number, force?: boolean }} [options]
 * @returns {{ ok: boolean, skipped?: boolean, error?: string, backup?: string,
 *             merged: number, archived: number, before: number, after: number,
 *             archiveFile?: string }}
 */
function run(options = {}) {
  const now = Number(options.now ?? Date.now())
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = storeFile.filePath()
  const result = { ok: false, merged: 0, archived: 0, before: 0, after: 0 }

  if (!fs.existsSync(file)) return { ...result, ok: true, skipped: true, error: '' }

  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    /* 解不开就**不动**（experience-store-file 的 load 已会把坏文件另存一份） */
    return { ...result, ok: false, error: `原文件解不开（${error?.message ?? error}），未改动` }
  }
  const items = Array.isArray(data.items) ? data.items : []
  result.before = items.length

  const mark = data[MARK_KEY]
  if (!options.force && mark && Number(mark.version ?? 0) >= MIGRATION_VERSION) {
    return { ...result, ok: true, skipped: true, after: items.length, backup: '' }
  }

  /* ① 备份 —— 失败即中止 */
  let backupFile = ''
  try {
    backupFile = backup(file, stamp)
  } catch (error) {
    return { ...result, ok: false, error: `备份失败，已中止（原文件未改动）：${error?.message ?? error}` }
  }

  try {
    /* ② 归并：同组只留代表 */
    const groups = new Map()
    for (const item of items) {
      const key = triage.groupKeyOf(item)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(item)
    }

    const kept = []
    const mergedInto = {}
    for (const [, members] of groups) {
      if (members.length === 1) {
        kept.push(members[0])
        continue
      }
      /*
       * 代表的选择（顺序不可换）：
       *   ① 有 verified 的组 → 代表必须是 verified 那条（绝不让候选吃掉已验证）
       *   ② 否则取最早的那条（`createdAt` 最小，同刻按 id）
       */
      const sorted = [...members].sort(
        (a, b) => Number(a?.createdAt ?? 0) - Number(b?.createdAt ?? 0) || String(a?.id).localeCompare(String(b?.id)),
      )
      const lead = sorted.find((item) => item.status === schema.STATUS.VERIFIED) ?? sorted[0]
      for (const other of sorted) {
        if (other === lead) continue
        merge(lead, other)
        mergedInto[String(other.id)] = String(lead.id)
        result.merged += 1
      }
      kept.push(lead)
    }

    /* ③ 归档：候选、代表、超窗、无证据 —— 整条移出活跃库 */
    const windowMs = Number(schema.VERIFY_WINDOW_MS)
    const toArchive = []
    const active = []
    for (const item of kept) {
      const isStale =
        item.status === schema.STATUS.CANDIDATE && now - Number(item.createdAt ?? 0) > windowMs
      if (isStale && noEvidence(item)) {
        toArchive.push(item)
        continue
      }
      active.push(item)
    }
    if (toArchive.length > 0) {
      try {
        result.archiveFile = archive(toArchive, 'stage1-stale-candidate', stamp)
        result.archived = toArchive.length
      } catch (error) {
        /* 归档写不进去 → **中止**，不做「删了却没留档」的事 */
        return { ...result, ok: false, error: `归档写入失败，已中止（原文件未改动）：${error?.message ?? error}` }
      }
    }

    /* ④ 记账 + 落盘（只在全部成功之后写一次） */
    const next = {
      ...data,
      version: Number(data.version) || 1,
      items: active,
      [MARK_KEY]: {
        version: MIGRATION_VERSION,
        at: now,
        stamp,
        before: result.before,
        after: active.length,
        merged: result.merged,
        archived: result.archived,
        mergedInto,
        backup: backupFile,
        archiveFile: result.archiveFile ?? '',
      },
    }
    storeFile.persist(next)
    result.ok = true
    result.after = active.length
    result.backup = backupFile
    log.info(
      `经验迁移完成：${result.before} → ${active.length} 条（归并 ${result.merged}、归档 ${result.archived}）；备份 ${path.basename(backupFile || '无')}`,
    )
    return result
  } catch (error) {
    /* 任一步失败：原文件**一个字节都没动**（persist 还没调） */
    return { ...result, ok: false, error: `迁移失败，原文件未改动：${error?.message ?? error}` }
  }
}

module.exports = { MIGRATION_VERSION, MARK_KEY, run, archivePath, merge, noEvidence }
